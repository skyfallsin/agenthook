import assert from 'node:assert/strict';
import test from 'node:test';
import { createFanout, reasonFor, TERMINAL } from '../examples/deploy-fanout.mjs';

// A tiny fake GitHub + agenthook server. `routes` maps a matcher to a response
// so each test declares exactly the API shape it needs. Captures every request
// so tests can assert what was (or was not) published.
function makeFetch(handlers) {
  const calls = [];
  const fetchImpl = async (reqUrl, opts = {}) => {
    calls.push({ url: reqUrl, opts });
    for (const h of handlers) {
      if (h.match(reqUrl, opts)) return h.respond(reqUrl, opts);
    }
    return { ok: false, status: 404, statusText: 'not found', json: async () => ({}) };
  };
  return { fetchImpl, calls };
}

function jsonOk(body) {
  return { ok: true, status: 200, statusText: 'OK', json: async () => body };
}

const AGENTHOOK = 'http://agenthook.test';

function baseDeps(fetchImpl, overrides = {}) {
  const published = [];
  const logs = [];
  const warns = [];
  const deps = {
    url: AGENTHOOK,
    token: 'ah-token',
    repo: 'owner/repo',
    ghToken: 'gh-token',
    fetchImpl,
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
    now: () => Date.parse('2026-12-01T04:00:00Z'),
    ...overrides,
  };
  return { deps, published, logs, warns };
}

function deployEvent({ sha, status = 'success', branch = 'main' }) {
  return { topic: 't', payload: { kind: 'deployment', sha, status, branch } };
}

test('squash-merged PR: a watch on the PR branch-head sha fires when the squash commit deploys', async (t) => {
  // This is the regression: the watched branch-head sha is NOT an ancestor of
  // the squash commit (compare => "diverged"), but the PR's merge_commit_sha IS
  // the deployed squash commit. The fallback must resolve it and forward.
  const watched = '1111111111111111111111111111111111111111';
  const deployed = '2222222222222222222222222222222222222222';

  const published = [];
  const { fetchImpl } = makeFetch([
    // direct ancestry: diverged (squash merge discarded branch history)
    { match: (u) => u.includes(`/compare/${deployed}...${watched}`), respond: () => jsonOk({ status: 'diverged' }) },
    // branch-head sha -> the merged PR whose squash commit is the deployed sha
    { match: (u) => u.includes(`/commits/${watched}/pulls`),
      respond: () => jsonOk([{ number: 7, merged_at: '2026-12-01T01:00:06Z', merge_commit_sha: deployed }]) },
    // publish to the session's private topic succeeds
    { match: (u, o) => u.startsWith(`${AGENTHOOK}/v1/webhooks/`) && o.method === 'POST',
      respond: (u, o) => { published.push({ url: u, body: JSON.parse(o.body) }); return { ok: true, status: 202, json: async () => ({}) }; } },
  ]);

  const { deps, warns } = baseDeps(fetchImpl);
  const save = (entries) => { save.last = entries; };
  const fanout = createFanout({
    ...deps,
    load: () => [{ sha: watched, forward_topic: 'deploy.pi.example', note: 'example change', registered_at: '2026-12-01T00:49:50Z' }],
    save,
  });

  await fanout.onDeploy(deployEvent({ sha: deployed }));

  assert.equal(published.length, 1, 'the watch should have been forwarded');
  assert.equal(published[0].url, `${AGENTHOOK}/v1/webhooks/deploy.pi.example`);
  assert.equal(published[0].body.terminal, true);
  assert.equal(published[0].body.deployed, true);
  assert.equal(published[0].body.watched_sha, watched);
  assert.deepEqual(save.last, [], 'the matched watch should be dropped after a successful forward');
  assert.ok(!warns.some((w) => w.includes('matched NO watch')), 'should not log a no-match warning');
});

test('without the fallback shape, a diverged sha with no merged PR matches nothing and is surfaced', async (t) => {
  const watched = 'bbbbbbbb00000000000000000000000000000000';
  const deployed = 'cccccccc11111111111111111111111111111111';
  const published = [];
  const { fetchImpl } = makeFetch([
    { match: (u) => u.includes(`/compare/${deployed}...${watched}`), respond: () => jsonOk({ status: 'diverged' }) },
    { match: (u) => u.includes(`/commits/${watched}/pulls`), respond: () => jsonOk([]) }, // no PR
    { match: (u, o) => u.startsWith(`${AGENTHOOK}/v1/webhooks/`) && o.method === 'POST',
      respond: (u, o) => { published.push(u); return { ok: true, status: 202, json: async () => ({}) }; } },
  ]);
  const { deps, warns } = baseDeps(fetchImpl);
  const fanout = createFanout({
    ...deps,
    load: () => [{ sha: watched, forward_topic: 'deploy.x.y', registered_at: '2026-12-01T00:49:50Z' }],
    save: () => {},
  });
  await fanout.onDeploy(deployEvent({ sha: deployed }));
  assert.equal(published.length, 0, 'nothing should be forwarded');
  assert.ok(warns.some((w) => w.includes('matched NO watch')), 'a no-match outcome must be visible in logs');
});

test('direct ancestry still fires without any PR lookup (fast path)', async (t) => {
  const watched = 'dddddddd22222222222222222222222222222222';
  const deployed = 'eeeeeeee33333333333333333333333333333333';
  const published = [];
  let pullsLookups = 0;
  const { fetchImpl } = makeFetch([
    { match: (u) => u.includes(`/compare/${deployed}...${watched}`), respond: () => jsonOk({ status: 'behind' }) },
    { match: (u) => u.includes(`/commits/${watched}/pulls`), respond: () => { pullsLookups++; return jsonOk([]); } },
    { match: (u, o) => u.startsWith(`${AGENTHOOK}/v1/webhooks/`) && o.method === 'POST',
      respond: (u) => { published.push(u); return { ok: true, status: 202, json: async () => ({}) }; } },
  ]);
  const { deps } = baseDeps(fetchImpl);
  const fanout = createFanout({
    ...deps,
    load: () => [{ sha: watched, forward_topic: 'deploy.a.b', registered_at: '2026-12-01T00:49:50Z' }],
    save: () => {},
  });
  await fanout.onDeploy(deployEvent({ sha: deployed }));
  assert.equal(published.length, 1, 'ancestor watch should fire');
  assert.equal(pullsLookups, 0, 'no PR fallback needed when ancestry already matches');
});

test('a failed publish keeps the watch and is reported', async (t) => {
  const watched = 'ffffffff44444444444444444444444444444444';
  const deployed = watched; // exact match, no API needed
  const { fetchImpl } = makeFetch([
    { match: (u, o) => u.startsWith(`${AGENTHOOK}/v1/webhooks/`) && o.method === 'POST',
      respond: () => ({ ok: false, status: 503, statusText: 'Service Unavailable', json: async () => ({}) }) },
  ]);
  const { deps, warns } = baseDeps(fetchImpl);
  const save = (entries) => { save.last = entries; };
  const fanout = createFanout({
    ...deps,
    load: () => [{ sha: watched, forward_topic: 'deploy.c.d', registered_at: '2026-12-01T00:49:50Z' }],
    save,
  });
  await fanout.onDeploy(deployEvent({ sha: deployed }));
  // A failed forward leaves the registry unchanged (kept === entries), so the
  // watch persists on disk whether or not save() is re-invoked; it must never
  // be dropped.
  if (save.last !== undefined) assert.equal(save.last.length, 1, 'a watch whose forward failed must be kept for retry');
  assert.ok(warns.some((w) => w.includes('503')), 'publish failure must be surfaced with its status');
});

test('reasonFor and TERMINAL cover all four GitHub deploy results', () => {
  for (const s of ['success', 'failure', 'cancelled', 'skipped']) assert.ok(TERMINAL.has(s));
  assert.match(reasonFor('skipped'), /skipped/);
  assert.match(reasonFor('success'), /succeeded/);
});
