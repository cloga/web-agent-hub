'use strict';

const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const test = require('node:test');
const { observePull, advanceRepository, INTERVAL } = require('../src/lib/prGovernance');
const { createPullInventory } = require('../src/lib/prGovernanceGitHub');
const { repositoryState } = require('../src/lib/prGovernanceState');
const { orderEvidence, repositoryEvidence, scopeFor } = require('../src/lib/prGovernanceSources');
const { saveMemoryLink } = require('../src/lib/workOrderIssueLinks');
const { projectSnapshot, runPrGovernanceSweep } = require('../src/lib/prGovernanceRuntime');

const repo = 'example/project';
const sha = 'a'.repeat(40);
const t0 = Date.UTC(2026, 11, 14);
const hour = 3600000;
const pr = { number: 7, draft: true, sha };
const lost = { state: 'lost', handoffMissing: true, priority: 'P0' };
const ready = { sha, ready: true, ci: 'observed_pass', conflict: false };

test('lost and Ready use independent evidence clocks, including exact threshold boundaries', () => {
  let state;
  for (let now = t0; now <= t0 + 48 * hour; now += INTERVAL) {
    state = observePull({ ...pr, draft: false }, lost, ready, state, now);
    const elapsed = now - t0;
    assert.equal(state.lostSince, t0);
    assert.equal(state.readySince, t0);
    assert.deepEqual(state.flags, ['p0', 'handoff_missing',
      ...(elapsed >= 30 * 60000 ? ['ready_overdue'] : []),
      ...(elapsed >= 2 * hour ? ['check_handoff'] : []),
      ...(elapsed >= 24 * hour ? ['review_continuation'] : []),
      ...(elapsed >= 48 * hour ? ['disposition_overdue'] : []),
    ]);
  }
});

test('no visible link is review only; an unknown observation breaks continuity and proof of takeover clears it', () => {
  const first = observePull(pr, lost, {}, undefined, t0);
  const unknown = observePull(pr, { state: 'unknown' }, {}, first, t0 + INTERVAL);
  const second = observePull(pr, lost, {}, unknown, t0 + 2 * INTERVAL);
  assert.equal(unknown.lostSince, null);
  assert.equal(second.lostSince, t0 + 2 * INTERVAL);
  assert.equal(observePull(pr, { state: 'active' }, {}, second, t0 + 3 * INTERVAL).lostSince, null);
  assert.equal(observePull(pr, lost, {}, second, t0 + 10 * INTERVAL).lostSince, t0 + 10 * INTERVAL);
  assert.deepEqual(observePull(pr, { state: 'unlinked' }, {}, first, t0 + INTERVAL).flags, ['verify_link']);
  assert.equal(observePull(pr, lost, ready, first, t0 + INTERVAL).readySince, null);
  assert.equal(observePull({ ...pr, draft: false }, lost, { ...ready, conflict: true }, first, t0 + INTERVAL).readySince, null);
  assert.equal(observePull({ ...pr, draft: false }, lost, { ...ready, ready: false }, first, t0 + INTERVAL).readySince, null);
  assert.equal(observePull(pr, { state: 'unconfirmed' }, {}, first, t0 + INTERVAL).lostSince, t0);
  assert.equal(observePull(pr, { state: 'unconfirmed' }, {}, undefined, t0 + INTERVAL).lostSince, null);
});

function pull(number, draft = false, repository = repo) {
  return { number, state: 'open', draft, base: { repo: { full_name: repository, private: false } },
    head: { sha }, html_url: `https://github.com/${repository}/pull/${number}` };
}

test('public REST pagination includes drafts, validates repository identity and rejects untrusted next links', async () => {
  const next = `https://api.github.com/repos/${repo}/pulls?state=open&sort=created&direction=asc&per_page=100&page=2`;
  const response = (rows, link) => Response.json(rows, { headers: link ? { link } : undefined });
  const reader = createPullInventory(repo, async (url) => new URL(url).searchParams.has('page')
    ? response([pull(6)]) : response([pull(2, true)], `<${next}>; rel="next"`));
  assert.deepEqual(await reader.page(1, t0), { pulls: [{ number: 2, draft: true, sha }], next: 2 });
  assert.deepEqual(await reader.page(2, t0), { pulls: [{ number: 6, draft: false, sha }], next: null });
  const foreign = createPullInventory(repo, async () => response([pull(2, false, 'other/project')]));
  assert.equal((await foreign.page(1, t0)).reason, 'invalid_response');
  const unsafe = createPullInventory(repo, async () => response([pull(2)], `<${next.replace('api.github.com', 'example.com')}>; rel="next"`));
  assert.equal((await unsafe.page(1, t0)).reason, 'invalid_response');
});

test('rate limit uses Retry-After or reset, and a denied listing is not an empty repository', async () => {
  const reader = (status, headers) => createPullInventory(repo, async () => new Response(null, { status, headers }));
  assert.deepEqual(await reader(429, { 'retry-after': '1900' }).page(1, t0), { reason: 'rate_limit', retryAt: t0 + 1900000 });
  assert.deepEqual(await reader(403, { 'x-ratelimit-remaining': '0',
    'x-ratelimit-reset': String((t0 + hour) / 1000) }).page(1, t0), { reason: 'rate_limit', retryAt: t0 + hour });
  assert.equal((await reader(404).page(1, t0)).reason, 'permission');
  assert.equal((await reader(502).page(1, t0)).reason, 'github_unavailable');
});

function fixture() {
  const calls = [];
  let pageTwo = { pulls: [{ ...pr, number: 12 }], next: null };
  const reader = {
    async isPublic() { return { public: true }; },
    async page(page) {
      calls.push(page);
      return page === 1 ? { pulls: [pr], next: 2 } : pageTwo;
    },
    async gates() { return { sha, ci: 'failed', conflict: true }; },
  };
  return { calls, reader, secondPage(response) { pageTwo = response; } };
}

test('one fenced attempt per slot, restart resumes both traversals, identical numbers in other repos never alias', async () => {
  const { calls, reader } = fixture();
  const store = {};
  const loadEvidence = async () => ({ byNumber: new Map([[7, lost], [29, { state: 'linked' }]]) });
  const scan = (now, repository = repo) => advanceRepository({
    storage: repositoryState(store, repository), reader, loadEvidence, now, pageBudget: 1,
  });
  const parallel = await Promise.all([scan(t0), scan(t0)]);
  assert.equal(parallel.filter(Boolean).length, 1);
  assert.equal(parallel.find(Boolean).lastCompleteAt, undefined);
  assert.deepEqual(calls, [1]);
  assert.equal((await scan(t0 + INTERVAL)).status, 'partial');
  assert.equal((await scan(t0 + 2 * INTERVAL)).status, 'partial');
  const result = await scan(t0 + 3 * INTERVAL);
  assert.deepEqual(calls, [1, 2, 1, 2]);
  assert.equal(result.lastCompleteAt, t0 + 3 * INTERVAL);
  assert.deepEqual(result.pulls.map(pr => [pr.number, pr.state]), [[7, 'lost'], [12, 'unlinked']]);
  assert.deepEqual(result.missingFromList, [29]);
  const snapshot = projectSnapshot(result, result.lastCompleteAt, 1);
  assert.equal(snapshot.openTotal, 2);
  assert.ok(snapshot.pulls[0].flags.includes('ci_failed'));
  assert.ok(snapshot.pulls[0].flags.includes('conflict'));
  assert.equal(snapshot.pulls[0].gateStatus, 'draft');
  assert.deepEqual(snapshot.pulls.at(-1).flags, ['verify_missing']);
  assert.equal((await scan(t0 + 3 * INTERVAL, 'other/project')).status, 'partial');
});

test('a later page failure retains the last complete snapshot and cooldown; recovery starts a new loss clock', async () => {
  const { reader, calls, secondPage } = fixture();
  const storage = repositoryState({}, repo);
  const scan = now => advanceRepository({
    storage, reader, loadEvidence: async () => ({ byNumber: new Map([[7, lost]]) }), now, gateBudget: 0,
  });

  await scan(t0);
  secondPage({ reason: 'rate_limit', retryAt: t0 + 3 * INTERVAL + 5 });
  const retry = await scan(t0 + INTERVAL);
  assert.equal(retry.status, 'unknown');
  assert.equal(retry.lastCompleteAt, t0);
  assert.equal(retry.pulls.length, 2);
  assert.equal(retry.cursor.page, 2);
  assert.deepEqual(projectSnapshot(retry, t0 + INTERVAL, 1).pulls, []);
  const before = calls.length;
  assert.equal(await scan(t0 + 2 * INTERVAL), null);
  assert.equal(calls.length, before);
  secondPage({ pulls: [{ ...pr, number: 12 }], next: null });
  const success = await scan(t0 + 4 * INTERVAL);
  assert.equal(calls[before], 2);
  assert.equal(success.lastCompleteAt, t0 + 4 * INTERVAL);
  assert.equal(success.pulls[0].lostSince, t0 + 4 * INTERVAL);
});

test('Azure storage recreation uses the remote ETag to fence a stale attempt and preserve a committed cursor', async () => {
  let state;
  const azureError = (statusCode, code) => Object.assign(new Error(code), { statusCode, code });
  const createStore = () => ({
    _ensureInit: async () => {},
    blobContainer: { getBlockBlobClient: () => ({
      async download() {
        if (!state) throw azureError(404, 'BlobNotFound');
        return { etag: state.etag, readableStreamBody: Readable.from([state.body]) };
      },
      async uploadData(body, { conditions }) {
        assert.equal(Object.keys(conditions).length, 1);
        if (state ? conditions.ifMatch !== state.etag : conditions.ifNoneMatch !== '*') {
          throw azureError(412, 'ConditionNotMet');
        }
        state = { etag: `"${state ? 2 : 1}"`, body };
        return { etag: state.etag };
      },
    }) },
  });
  const a = repositoryState(createStore(), repo);
  const b = repositoryState(createStore(), repo);
  const old = await a.load();
  const first = await a.save({ slot: 1, cursor: { page: 2 } }, old.tag);
  assert.equal(await b.save({ slot: 1, cursor: { page: 99 } }, old.tag), null);
  assert.deepEqual(await b.load(), { tag: first, value: { slot: 1, cursor: { page: 2 } } });
  await b.save({ slot: 2, cursor: { page: 3 } }, first);
  assert.equal(await a.save({ slot: 1 }, first), null);
  assert.equal((await a.load()).value.cursor.page, 3);
});

test('a shifted page or dropped project permission never publishes an empty or partial success', async () => {
  const { reader, secondPage } = fixture();
  const storage = repositoryState({}, repo);
  const scan = (now, pageBudget) => advanceRepository({
    storage, reader, loadEvidence: async () => ({ reason: 'permission' }), now, pageBudget,
  });
  await scan(t0, 3);
  secondPage({ pulls: [], next: null });
  const changed = await scan(t0 + INTERVAL, 1);
  assert.equal(changed.reason, 'inventory_changed');
  assert.equal(changed.lastCompleteAt, undefined);
  const denied = await scan(t0 + 2 * INTERVAL, 5);
  assert.equal(denied.status, 'permission');
  assert.equal(denied.cursor, null);
  assert.equal(denied.lastCompleteAt, undefined);
});

test('terminal record without handoff is not an empty running label, and takeover requires a bound delivery', async () => {
  const store = { getSession: async () => null, getPendingTurn: async () => null };
  const source = { roomId: 'room', workOrderId: 'order', status: 'completed', updatedAt: new Date(t0).toISOString() };
  assert.equal((await orderEvidence(store, source, t0)).handoffMissing, true);
  const empty = { ...source, status: 'running' };
  assert.equal((await orderEvidence(store, empty, t0)).state, 'unconfirmed');
  const bound = { ...empty, nodes: { host: { status: 'running', execSessionId: 'exec', turnId: 'turn' } } };
  assert.equal((await orderEvidence(store, bound, t0)).state, 'unknown');
  const child = { hostId: 'host', workOrderRoomId: 'room', workOrderId: 'order',
    queueActiveTurns: { turn: { hostId: 'host', deliveredAt: new Date(t0).toISOString() } } };
  store.getSession = async () => child;
  assert.equal((await orderEvidence(store, bound, t0 + INTERVAL)).state, 'active');
  assert.equal((await orderEvidence(store, bound, t0 + 3 * INTERVAL)).state, 'unknown');
});

test('a running sweep uses current owner membership and the published index; withdrawn node access becomes unknown', async () => {
  const member = { memberId: 'member', role: 'member', allowedHosts: [] };
  const room = { memberId: member.memberId, sessionId: 'room', kind: 'room', projectRepo: { repo }, participants: ['host'] };
  const authorizationAnchor = { ...room, sessionId: 'anchor', participants: [] };
  const node = { agentId: 'host', allowedMembers: [member.memberId] };
  const order = { roomId: 'room', workOrderId: 'order', createdAt: new Date(t0).toISOString(), status: 'completed',
    configSnapshot: { projectRepo: { repo } }, targetHostIds: ['host'] };
  const store = {
    workOrderIssueLinks: new Map(),
    listSessionsForMember: async () => [room, authorizationAnchor],
    listAgentNodes: async () => [node],
    getSession: async () => room,
    getWorkOrder: async () => order,
  };
  const scope = () => scopeFor(store, [member]);
  const link = { roomId: 'room', workOrderId: 'order', sourceCreatedAt: order.createdAt, prNumbers: [7],
    issue: { repo, number: 1, key: `${repo}#1` } };
  await saveMemoryLink(store.workOrderIssueLinks, link, async () => true);
  const { calls, reader } = fixture();
  await Promise.all([runPrGovernanceSweep(store, t0, { readerFor: () => reader, scope }),
    runPrGovernanceSweep(store, t0 + 1000, { readerFor: () => reader, scope })]);
  assert.deepEqual(calls, [1, 2, 1, 2]);
  assert.deepEqual((await repositoryState(store, repo).load()).value.pulls.map(pr => [pr.number, pr.state]),
    [[7, 'lost'], [12, 'unlinked']]);
  node.allowedMembers = [];
  assert.equal((await repositoryEvidence(store, repo, [pr], t0 + INTERVAL, scope)).byNumber.get(7).state, 'unknown');
  assert.deepEqual([...(await scopeFor(store, [])).repos], []);
});
