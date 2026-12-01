#!/usr/bin/env node
// Durable deploy fan-out listener.
//
// Topology:
//   GitHub Actions (jo_bot fly.yml notify-agenthook) --POST--> agenthook topic
//     github.skyfallsin.jo_bot.deploy
//   This process is the ONLY subscriber to that topic (stream mode). It never
//   competes with your herdr sessions. On each terminal deploy event it finds
//   which registered sessions were waiting on a commit that shipped in this
//   deploy, and forwards the event to each session's own private topic. Those
//   sessions subscribe only to their own topic, so they never race each other.
//
// Why a fan-out: jojo now does most jo_bot merges/deploys, and a plain
//   one-shot subscription on the shared deploy topic only ever catches one
//   event and then expires. Sessions instead register "tell me when <sha>
//   deploys" and get forwarded exactly their own result.
//
// Matching a watched sha against the deployed commit (authoritative, via
// GitHub; no local clone, no fetch, no working tree touched):
//   1) Direct ancestry:
//        GET /repos/<repo>/compare/<deployed_sha>...<watched_sha>
//        status "identical" or "behind" => watched_sha shipped in <deployed_sha>.
//   2) Squash/rebase-merge fallback. jojo merges most PRs with "Squash and
//      merge", which writes a BRAND-NEW commit on main. The PR's original
//      branch-head sha (what a session watches) is NOT an ancestor of that
//      squash commit, so step 1 returns "diverged" and a naive listener never
//      fires. So when step 1 fails we resolve the branch-head sha to the PR(s)
//      that contained it:
//        GET /repos/<repo>/commits/<watched_sha>/pulls
//      and for each MERGED pull request we check whether its merge_commit_sha
//      (the squash/rebase/merge commit on the base branch) shipped in this
//      deploy (direct match or ancestry). This makes a watch on a PR head sha
//      fire when the squash-merged commit deploys.
//
// Registry: ~/.agenthook/deploy-watch.json  (array of entries, see deploy-watch).
// Events are untrusted; only status/sha/branch/repository/run_url are read, and
// a watched sha is only ever used in an authenticated API path after a strict
// hex check. Nothing from an event is executed.
//
// Usage:
//   AGENTHOOK_TOKEN="$(./bin/agenthook.js token)" \
//   GITHUB_TOKEN="$(gh auth token)" \
//   node examples/deploy-fanout.mjs github.skyfallsin.jo_bot.deploy skyfallsin/jo_bot

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TOPIC_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/;
const REGISTRY = path.join(os.homedir(), '.agenthook', 'deploy-watch.json');
const DEFAULT_TTL_MS = Number(process.env.DEPLOY_WATCH_TTL_MS) || 24 * 60 * 60 * 1000; // drop stale watches after 24h

export function loadRegistry(file = REGISTRY) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch { return []; }
}

export function saveRegistry(entries, file = REGISTRY) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Which deploy-result statuses are terminal for a watcher. GitHub Actions
// `needs.deploy.result` is one of: success, failure, cancelled, skipped.
// `skipped` means the deploy step never ran (usually tests/preflight failed and
// gated it out); `cancelled` means the run was aborted. All four are terminal:
// a watcher must stop waiting on any of them, not just success/failure, or a
// skipped deploy leaves the session hung forever.
export const TERMINAL = new Set(['success', 'failure', 'cancelled', 'skipped']);

// Human-readable reason a watcher can surface without re-deriving it.
export function reasonFor(status) {
  switch (status) {
    case 'success': return 'deploy succeeded';
    case 'failure': return 'deploy ran and failed';
    case 'cancelled': return 'run was cancelled before deploy';
    case 'skipped': return 'deploy was skipped (tests or preflight did not pass, so nothing deployed)';
    default: return `deploy reported status "${status}"`;
  }
}

// Build a fan-out with injectable dependencies so the matching/forwarding logic
// is unit-testable without a live agenthook server or real GitHub.
export function createFanout({
  url,
  token,
  repo,
  ghToken,
  fetchImpl = fetch,
  load = loadRegistry,
  save = saveRegistry,
  registryFile = REGISTRY,
  log = console.log,
  warn = console.warn,
  now = () => Date.now(),
  ttlMs = DEFAULT_TTL_MS,
}) {
  const ghHeaders = {
    authorization: `Bearer ${ghToken}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'deploy-fanout',
  };

  // Is `candidate` contained in the deploy at `deployed`, by ancestry? Uses the
  // GitHub compare API. base=deployed, head=candidate: "identical"/"behind"
  // means candidate is an ancestor of (i.e. shipped in) deployed.
  async function compareContains(deployed, candidate) {
    try {
      const res = await fetchImpl(`https://api.github.com/repos/${repo}/compare/${deployed}...${candidate}`, { headers: ghHeaders });
      if (res.ok) {
        const j = await res.json();
        return j.status === 'identical' || j.status === 'behind';
      }
      warn(`compare ${deployed.slice(0, 7)}...${candidate.slice(0, 7)}: HTTP ${res.status}`);
    } catch (e) {
      warn(`compare failed: ${String(e)}`);
    }
    return false;
  }

  // Squash/rebase-merge fallback: resolve the watched branch-head sha to the
  // PR(s) that contained it, and see whether a merged PR's merge commit shipped
  // in this deploy. Handles squash and rebase merges, where the branch head is
  // not an ancestor of the deployed commit.
  async function mergedPrShippedIn(deployed, watched) {
    let pulls;
    try {
      const res = await fetchImpl(`https://api.github.com/repos/${repo}/commits/${watched}/pulls`, { headers: ghHeaders });
      if (!res.ok) { warn(`pulls lookup ${watched.slice(0, 7)}: HTTP ${res.status}`); return false; }
      pulls = await res.json();
    } catch (e) {
      warn(`pulls lookup failed: ${String(e)}`);
      return false;
    }
    if (!Array.isArray(pulls)) return false;
    for (const pr of pulls) {
      if (!pr?.merged_at) continue;                              // only merged PRs
      const mergeSha = String(pr?.merge_commit_sha ?? '').toLowerCase();
      if (!SHA_RE.test(mergeSha)) continue;
      if (deployed === mergeSha || deployed.startsWith(mergeSha) || mergeSha.startsWith(deployed)) return true;
      if (await compareContains(deployed, mergeSha)) return true;
    }
    return false;
  }

  // Did `watched` ship in the deploy at `deployed`? Authoritative, via GitHub.
  async function shippedIn(deployed, watched, cache) {
    if (deployed === watched || deployed.startsWith(watched) || watched.startsWith(deployed)) return true;
    const key = `${deployed}:${watched}`;
    if (cache.has(key)) return cache.get(key);
    let result = await compareContains(deployed, watched);
    if (!result) result = await mergedPrShippedIn(deployed, watched); // squash/rebase-merge fallback
    cache.set(key, result);
    return result;
  }

  async function forward(forwardTopic, event, watched) {
    const status = String(event.payload?.status ?? '').toLowerCase();
    let res;
    try {
      res = await fetchImpl(`${url}/v1/webhooks/${encodeURIComponent(forwardTopic)}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          ...event.payload,
          kind: 'deployment',
          status,
          terminal: true,            // the watcher may stop waiting now
          deployed: status === 'success',
          reason: reasonFor(status), // plain-language explanation, incl. skipped/cancelled
          watched_sha: watched,
          forwarded_by: 'deploy-fanout',
        }),
      });
    } catch (e) {
      warn(`publish to ${forwardTopic} failed: ${String(e)}`);
      return false;
    }
    if (!res.ok) warn(`publish to ${forwardTopic}: HTTP ${res.status} ${res.statusText || ''}`.trim());
    return res.ok;
  }

  async function onDeploy(event) {
    const p = event.payload ?? {};
    const deployed = String(p.sha ?? '').toLowerCase();
    const status = String(p.status ?? '').toLowerCase();
    if (!SHA_RE.test(deployed)) { warn(`deploy event missing a valid sha; ignoring`); return; }
    if (!TERMINAL.has(status)) {
      // Non-terminal (e.g. in-progress/queued): do not forward or drop any watch.
      log(`deploy ${status || '(no status)'} ${deployed.slice(0, 7)}: non-terminal, keeping all watches`);
      return;
    }

    const entries = load(registryFile);
    const current = now();
    const cache = new Map();
    const kept = [];
    let matched = 0;
    let failedForward = 0;

    for (const e of entries) {
      const watched = String(e.sha ?? '').toLowerCase();
      const fwd = String(e.forward_topic ?? '');
      const age = current - Date.parse(e.registered_at ?? 0);
      if (!SHA_RE.test(watched) || !TOPIC_RE.test(fwd)) continue;      // drop malformed
      if (Number.isFinite(age) && age > ttlMs) { log(`drop stale watch ${watched.slice(0, 7)} -> ${fwd}`); continue; }

      if (await shippedIn(deployed, watched, cache)) {
        const ok = await forward(fwd, event, watched);
        log(`${status} ${deployed.slice(0, 7)} contains ${watched.slice(0, 7)} -> ${fwd} (${ok ? 'forwarded' : 'FORWARD FAILED'})${e.note ? ` [${e.note}]` : ''}`);
        // Forwarded a terminal status (success/failure/cancelled/skipped) for this
        // watch: the watcher will stop waiting. Drop it on success; on a failed
        // forward keep it so a retry on a later deploy event can still deliver.
        if (ok) matched++;
        else { failedForward++; kept.push(e); }
        continue;
      }
      kept.push(e); // not in this deploy yet; keep waiting
    }

    if (matched || kept.length !== entries.length) save(kept, registryFile);
    // Make a "nothing matched" outcome visible: when a terminal deploy arrives
    // and there were watches but none matched, that is exactly the silent
    // failure mode (e.g. a squash-merge sha mismatch) we want surfaced in logs.
    if (entries.length > 0 && matched === 0 && failedForward === 0) {
      warn(`deploy ${status} ${deployed.slice(0, 7)} (${p.branch ?? '?'}): matched NO watch out of ${entries.length} pending (nothing forwarded)`);
    }
    log(`deploy ${status} ${deployed.slice(0, 7)} (${p.branch ?? '?'}): ${matched} forwarded, ${failedForward} forward-failed (kept), ${kept.length} still waiting`);
  }

  return { shippedIn, compareContains, mergedPrShippedIn, forward, onDeploy };
}

async function runForever({ url, token, topic, repo, fanout, log = console.log, warn = console.warn, error = console.error }) {
  log(`deploy-fanout: listening on ${topic} for ${repo}; registry ${REGISTRY}`);
  for (;;) {
    let res;
    try {
      res = await fetch(`${url}/v1/wait/${encodeURIComponent(topic)}?timeout=25`, { headers: { authorization: `Bearer ${token}` } });
    } catch (e) {
      error(`inbox unreachable: ${String(e)}`); await new Promise((r) => setTimeout(r, 5000)); continue;
    }
    if (res.status === 408) continue;            // long-poll timeout, re-arm
    if (!res.ok) { error(`inbox ${res.status}`); await new Promise((r) => setTimeout(r, 5000)); continue; }
    const event = await res.json();
    const p = event.payload ?? {};
    if (p.kind === 'deployment') { await fanout.onDeploy(event); }
    else log(`${event.topic}: non-deployment payload (ignored)`);
  }
}

// Entry point: only runs when executed directly, so tests can import the logic.
if (import.meta.url === `file://${process.argv[1]}`) {
  const url = process.env.AGENTHOOK_URL || 'http://127.0.0.1:3210';
  const token = process.env.AGENTHOOK_TOKEN;
  const ghToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const topic = process.argv[2];
  const repo = process.argv[3]; // owner/repo, e.g. skyfallsin/jo_bot

  if (!token || !topic || !repo) {
    console.error('usage: AGENTHOOK_TOKEN=... GITHUB_TOKEN=... node examples/deploy-fanout.mjs <topic> <owner/repo>');
    process.exit(2);
  }
  if (!ghToken) {
    console.error('deploy-fanout: GITHUB_TOKEN (or GH_TOKEN) is required for ancestry checks; set it from `gh auth token`');
    process.exit(2);
  }

  const fanout = createFanout({ url, token, repo, ghToken });
  await runForever({ url, token, topic, repo, fanout });
}
