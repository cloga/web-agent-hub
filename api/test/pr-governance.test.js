'use strict';

const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const Module = require('node:module');
const { createHash } = require('node:crypto');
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

test('external commit status failure overrides green check runs for the exact head', async () => {
  const reader = createPullInventory(repo, async input => {
    const path = new URL(input).pathname;
    if (path.endsWith('/pulls/7')) return Response.json({ ...pull(7, true), mergeable: true });
    if (path.endsWith('/check-runs')) {
      return Response.json({ check_runs: [{ head_sha: sha, status: 'completed', conclusion: 'success' }], total_count: 1 });
    }
    assert.ok(path.endsWith(`/commits/${sha}/status`));
    return Response.json({ sha, repository: { full_name: repo, private: false }, state: 'failure',
      statuses: [{ state: 'failure' }], total_count: 1 });
  });
  const result = await reader.gates(pr, t0);
  assert.equal(result.ci, 'failed');
  assert.equal(result.branchPolicy, 'unknown');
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

test('a cooling repository and a spent sweep budget do not consume other repositories in the same slot', async () => {
  const store = { workOrderIssueLinks: new Map() };
  const repos = [repo, 'other/project', 'third/project'];
  const scope = async () => ({ repos: new Set(repos) });
  const called = [];
  let time = 0;
  const cooling = repositoryState(store, repo);
  await cooling.save({ retryAt: t0 + hour }, null);
  const options = { scope, clock: () => time, readerFor: name => ({
    async isPublic() { called.push(name); return { public: true }; },
    async page() { time += 7000; return { pulls: [], next: null }; },
  }) };
  await runPrGovernanceSweep(store, t0, options);
  await runPrGovernanceSweep(store, t0 + 300000, options);
  assert.deepEqual(called, repos.slice(1));
});

test('a stalled Azure snapshot read is cancelled without blocking another repository', { timeout: 4000 }, async () => {
  const slowKey = createHash('sha256').update(repo).digest('hex');
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  let cancelled = false;
  const missing = () => Object.assign(new Error('BlobNotFound'), { statusCode: 404, code: 'BlobNotFound' });
  const store = {
    _ensureInit: async () => {}, workOrderIssueLinks: new Map(),
    blobContainer: { getBlockBlobClient: name => ({
      async download(offset, count, { abortSignal } = {}) {
        if (name.includes(slowKey)) {
          abortSignal?.addEventListener('abort', () => { cancelled = true; release(); }, { once: true });
          await slow;
        }
        throw missing();
      },
      async uploadData() { return { etag: '"fenced"' }; },
    }) },
  };
  const observed = [];
  const tick = runPrGovernanceSweep(store, t0, {
    scope: async () => ({ repos: new Set([repo, 'next/project']) }),
    readerFor: name => ({
      async isPublic() { observed.push(name); return { public: true }; },
      async page() { return { pulls: [], next: null }; },
    }),
  });
  let cleanup;
  try {
    await Promise.race([tick, new Promise((_, reject) => {
      cleanup = setTimeout(() => reject(new Error('Stalled read prevented sweep completion')), 2500);
    })]);
  } finally { clearTimeout(cleanup); release(); }
  assert.deepEqual(observed, ['next/project']);
  assert.equal(cancelled, true);
});

test('regular partial inventory reads recheck custody; a gap does not extend an existing clock', async () => {
  const { reader } = fixture();
  const storage = repositoryState({}, repo);
  const scan = (now, pageBudget) => advanceRepository({
    storage, reader, loadEvidence: async () => ({ byNumber: new Map([[7, lost]]) }), now, pageBudget, gateBudget: 0,
  });
  await scan(t0, 4);
  for (let slot = 1; slot <= 192; slot++) await scan(t0 + slot * INTERVAL, 2);
  let { value } = await storage.load();
  assert.equal(value.pulls[0].lostSince, t0);
  assert.ok(['check_handoff', 'review_continuation', 'disposition_overdue'].every(flag => value.pulls[0].flags.includes(flag)));
  await scan(t0 + 194 * INTERVAL, 4);
  ({ value } = await storage.load());
  assert.equal(value.pulls[0].lostSince, t0 + 194 * INTERVAL);
});

test('rotating GitHub probes do not starve a previously proven exact-SHA Ready candidate', async () => {
  const inventory = [1, 2, 3].map(number => ({ number, draft: false, sha }));
  let branchPolicy = 'satisfied';
  const reader = { isPublic: async () => ({ public: true }), page: async () => ({ pulls: inventory, next: null }),
    gates: async () => ({ sha, ci: 'observed_pass', conflict: false, branchPolicy }) };
  const storage = repositoryState({}, repo);
  const scan = now => advanceRepository({ storage, reader, now, gateBudget: 1,
    loadEvidence: async () => ({ byNumber: new Map([[1, { ...lost, mergeEvidence: 'review_and_approval' }]]) }),
  });
  await scan(t0);
  await scan(t0 + INTERVAL);
  const final = await scan(t0 + 2 * INTERVAL);
  assert.equal(final.pulls[0].readySince, t0);
  assert.ok(final.pulls[0].flags.includes('ready_overdue'));
  branchPolicy = 'unknown';
  const unavailable = await scan(t0 + 3 * INTERVAL);
  assert.equal(unavailable.pulls[0].gateStatus, 'unknown');
  assert.equal(unavailable.pulls[0].readySince, null);
  assert.ok(!unavailable.pulls[0].flags.includes('ready_overdue'));
});

test('snapshot read strips cached source findings and reverse links when source access changes', async () => {
  const cached = { status: 'complete', lastCompleteAt: t0, missingFromList: [44], pulls: [
    { ...pr, state: 'lost', issues: [4], flags: ['handoff_missing', 'critic_blocked', 'ci_failed'], lostSince: t0, ci: 'failed' },
  ] };
  const view = projectSnapshot(cached, t0, 1, new Map([[7, { state: 'unknown' }], [44, { state: 'unknown' }]]));
  assert.equal(view.pulls.length, 1);
  assert.deepEqual(view.pulls[0].flags, ['ci_failed', 'source_unknown']);
  assert.equal(view.pulls[0].lostSince, null);
  assert.equal(view.pulls[0].issues, undefined);
});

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
  let allowed = true;
  const scan = (now, pageBudget) => advanceRepository({
    storage, reader, loadEvidence: async () => allowed ? { byNumber: new Map() } : { reason: 'permission' }, now, pageBudget,
  });
  await scan(t0, 3);
  secondPage({ pulls: [], next: null });
  const changed = await scan(t0 + INTERVAL, 1);
  assert.equal(changed.reason, 'inventory_changed');
  assert.equal(changed.lastCompleteAt, undefined);
  allowed = false;
  const denied = await scan(t0 + 2 * INTERVAL, 5);
  assert.equal(denied.status, 'permission');
  assert.equal(denied.cursor, null);
  assert.equal(denied.lastCompleteAt, undefined);
});

test('stable paginated membership publishes the latest metadata despite intervening head and draft changes', async () => {
  const { reader, secondPage } = fixture();
  const storage = repositoryState({}, repo);
  const scan = now => advanceRepository({ storage, reader, now, pageBudget: 2, gateBudget: 0,
    loadEvidence: async () => ({ byNumber: new Map() }) });
  assert.equal((await scan(t0)).status, 'partial');
  const latest = { number: 12, draft: false, sha: 'b'.repeat(40), priority: 'P0' };
  secondPage({ pulls: [latest], next: null });
  const result = await scan(t0 + INTERVAL);
  assert.equal(result.status, 'complete');
  assert.equal(result.pulls[1].sha, latest.sha);
  assert.equal(result.pulls[1].draft, false);
  assert.ok(result.pulls[1].flags.includes('p0'));
});

test('a same-PR head change during the gate probe invalidates old signals without discarding the inventory', async () => {
  const updated = { ...pull(7), head: { sha: 'b'.repeat(40) } };
  const reader = createPullInventory(repo, async url => {
    const path = new URL(url).pathname;
    if (path === `/repos/${repo}`) return Response.json({ full_name: repo, private: false, visibility: 'public' });
    if (path.endsWith('/pulls')) return Response.json([pull(7)]);
    assert.ok(path.endsWith('/pulls/7'), 'Old head checks must not be read');
    return Response.json(updated);
  });
  const result = await advanceRepository({
    storage: repositoryState({}, repo), reader, now: t0,
    loadEvidence: async () => ({ byNumber: new Map([[7, { ...lost, criticBlocked: true }]]) }),
  });
  assert.equal(result.status, 'complete');
  assert.equal(result.pulls[0].sha, updated.head.sha);
  assert.equal(result.pulls[0].ci, 'unknown');
  assert.ok(!result.pulls[0].flags.includes('critic_blocked'));
  assert.equal(result.pulls[0].lostSince, t0);
});

function ledgerFixture() {
  const member = { memberId: 'member', role: 'member', allowedHosts: [] };
  const node = { agentId: 'host', allowedMembers: [member.memberId] };
  const room = { memberId: member.memberId, sessionId: 'room', kind: 'room', projectRepo: { repo }, participants: ['host'] };
  const anchor = { ...room, sessionId: 'anchor', participants: [] };
  const orders = new Map();
  const store = {
    workOrderIssueLinks: new Map(),
    listSessionsForMember: async () => [room, anchor],
    listAgentNodes: async () => [structuredClone(node)],
    getSession: async () => room,
    getWorkOrder: async (roomId, id) => roomId === room.sessionId ? orders.get(id) : null,
  };
  const scope = () => scopeFor(store, [member]);
  async function add(id, number, patch = {}) {
    const order = { roomId: room.sessionId, workOrderId: id, createdAt: new Date(t0).toISOString(),
      configSnapshot: { projectRepo: { repo } }, targetHostIds: ['host'], status: 'completed', ...patch };
    orders.set(id, order);
    if (number) await saveMemoryLink(store.workOrderIssueLinks, {
      roomId: room.sessionId, workOrderId: id, sourceCreatedAt: order.createdAt, prNumbers: [number],
      issue: { repo, number, key: `${repo}#${number}` },
    }, async () => true);
    return order;
  }
  return { store, scope, add, node };
}

test('a partial listing cannot treat a no-longer-observed cached successor as a replacement', async () => {
  const { store, scope, add } = ledgerFixture();
  const original = await add('original', 7);
  await add('successor', 12, { continuationOf: { roomId: 'room', workOrderId: 'original' } });
  const { reader, secondPage } = fixture();
  const storage = repositoryState(store, repo);
  const scan = (now, pageBudget) => advanceRepository({
    storage, reader, now, pageBudget, gateBudget: 0,
    loadEvidence: (pulls, at, options) => repositoryEvidence(store, repo, pulls, at, scope, options),
  });
  assert.equal((await scan(t0, 4)).pulls[0].lostSince, t0);
  original.supersededAt = new Date(t0 + INTERVAL).toISOString();
  original.supersededBy = { roomId: 'room', workOrderId: 'successor' };
  secondPage({ pulls: [], next: null });
  const partial = await scan(t0 + INTERVAL, 1);
  assert.equal(partial.custody[0].state, 'lost');
  assert.equal(partial.custody[0].lostSince, t0);
  const complete = await scan(t0 + 2 * INTERVAL, 3);
  assert.equal(complete.pulls[0].lostSince, t0);
});

test('snapshot route suppresses source evidence revoked during its read even if another binding keeps the repo visible', async t => {
  const { store, scope, add, node } = ledgerFixture();
  await add('original', 7);
  const now = Date.now();
  const scan = await advanceRepository({
    storage: repositoryState(store, repo), reader: fixture().reader, now, gateBudget: 0,
    loadEvidence: (pulls, at) => repositoryEvidence(store, repo, pulls, at, scope),
  });
  assert.deepEqual(scan.pulls[0].issues, [7]);
  const getWorkOrder = store.getWorkOrder;
  store.getWorkOrder = async (...args) => {
    node.allowedMembers = [];
    return getWorkOrder(...args);
  };
  const originalLoad = Module._load;
  const source = require('../src/lib/prGovernanceSources');
  const file = require.resolve('../src/functions/prGovernance');
  Module._load = function (request, parent, ...args) {
    if (parent?.filename === file) {
      if (request === '@azure/functions') return { app: { http() {} } };
      if (request === '../lib/auth') return { authenticateMemberRequest: () => ({ role: 'owner' }) };
      if (request === '../lib/store') return { getStore: () => store };
      if (request === '../lib/prGovernanceSources') return { ...source, scopeFor: scope };
    }
    return originalLoad.call(this, request, parent, ...args);
  };
  let handler;
  try { handler = require(file).handlePrGovernance; }
  finally { Module._load = originalLoad; delete require.cache[file]; }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ full_name: repo, private: false, visibility: 'public' }));
  const response = await handler({ url: `https://example.test/api/governance?repo=${repo}` });
  assert.equal(response.status, 200);
  assert.equal(response.jsonBody.openTotal, 2);
  assert.equal(response.jsonBody.pulls[0].state, 'unknown');
  assert.equal(response.jsonBody.pulls[0].issues, undefined);
});

function isolatedPacket(store, order, headSha) {
  const { roomId, workOrderId, verificationRunId } = order;
  const at = new Date(t0).toISOString();
  const run = { sessionRole: 'super_master_verifier', sessionId: verificationRunId, verificationRunId,
    targetWorkOrderId: workOrderId, targetWorkOrderRoomId: roomId };
  store.getSession = async () => run;
  store.getMessage = async () => ({
    messageId: `packet_${verificationRunId}`, createdAt: at, role: 'system', senderType: 'system',
    superMasterVerificationMeta: { roomId, workOrderId, verificationRunId },
    content: JSON.stringify({ roomId, workOrderId, projectRepo: repo, headSha }),
  });
  return run;
}

test('rework clearing mutable delivery SHA does not hide an isolated rejection for the packet head', async () => {
  const { store, scope, add } = ledgerFixture();
  const at = new Date(t0).toISOString();
  const order = await add('original', 7, { headSha: '', verificationRunId: 'v1', verifierSessionId: 'v1',
    verificationReworkPending: true, verificationHistory: [
      { at, verificationRunId: 'v1', isolatedVerifier: true, verdict: 'rejected' },
    ] });
  const run = isolatedPacket(store, order, sha);
  const inspect = async head => (await repositoryEvidence(store, repo, [{ ...pr, sha: head }], t0, scope)).byNumber.get(7);
  assert.equal((await inspect(sha)).criticBlocked, true);
  assert.equal((await inspect('b'.repeat(40))).criticBlocked, false);
  run.targetWorkOrderId = 'different';
  assert.equal((await inspect(sha)).criticBlocked, false);
});

test('a same-repo reciprocal followup counts as a handoff without disposing the open PR', async () => {
  const { store, scope, add, node } = ledgerFixture();
  const at = new Date(t0).toISOString();
  await add('original', 7, { followupHook: { status: 'disposed', followupId: 'fu',
    successorWorkOrder: { roomId: 'room', workOrderId: 'successor' },
    disposition: { status: 'dispatched_successor', at },
  } });
  const successor = await add('successor', null, { targetHostIds: [], followupOf: {
    roomId: 'room', workOrderId: 'original', followupId: 'fu',
  } });
  const inspect = async () => (await repositoryEvidence(store, repo, [pr], t0, scope)).byNumber.get(7);
  const handedOff = await inspect();
  assert.equal(handedOff.handoffMissing, false);
  assert.equal(handedOff.state, 'lost');
  successor.followupOf.followupId = 'other-hook';
  assert.equal((await inspect()).handoffMissing, true);
  successor.followupOf.followupId = 'fu';
  successor.configSnapshot.projectRepo.repo = 'other/project';
  assert.equal((await inspect()).handoffMissing, true);
  successor.configSnapshot.projectRepo.repo = repo;
  node.hiddenWorkspaces = { member: ['hidden'] };
  successor.nodes = { host: { workspaceId: 'hidden' } };
  assert.equal((await inspect()).handoffMissing, true);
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

test('an expired ACK and a non-reciprocal replacement do not hide an exact-head isolated Critic block', async () => {
  const store = { getSession: async () => null, getPendingTurn: async () => null };
  const at = new Date(t0).toISOString();
  const order = { roomId: 'room', workOrderId: 'order', projectRepo: { repo }, status: 'completed',
    headSha: sha, verificationRunId: 'v1', verificationReworkPending: true,
    verificationHistory: [{ at, verificationRunId: 'v1', verdict: 'rejected', isolatedVerifier: true },
      { at, verificationRunId: 'v1', verdict: 'verified', isolatedVerifier: false }],
    supersededBy: { roomId: 'other', workOrderId: 'hypothetical' },
    followupHook: { status: 'received', receivedMessageId: 'receipt', receivedAt: at } };
  isolatedPacket(store, order, sha);
  assert.equal((await orderEvidence(store, order, t0 + 1)).handoffMissing, false);
  const evidence = await orderEvidence(store, order, t0 + INTERVAL);
  assert.equal(evidence.state, 'unknown');
  assert.equal(evidence.handoffMissing, true);
  assert.equal(evidence.verdict, 'rejected');
  assert.equal(evidence.sha, sha);
});

test('only an isolated verdict and an approval for the same head supply ledger merge evidence', async () => {
  const at = new Date(t0).toISOString();
  const order = { roomId: 'room', workOrderId: 'order', projectRepo: { repo }, status: 'completed',
    verificationStatus: 'verified', verifiedAt: at,
    approvedHeadSha: sha, humanApprovedAt: at, headSha: sha, verificationRunId: 'v1',
    verificationHistory: [{ at, verificationRunId: 'v1', verdict: 'verified', isolatedVerifier: true }] };
  const store = {};
  isolatedPacket(store, order, sha);
  assert.equal((await orderEvidence(store, order, t0)).approved, true);
  assert.equal((await orderEvidence(store, { ...order, headSha: 'b'.repeat(40) }, t0)).approved, false);
  const verificationHistory = [{ ...order.verificationHistory[0], isolatedVerifier: false }];
  assert.equal((await orderEvidence(store, { ...order, verificationHistory }, t0)).approved, false);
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
  const { value } = await repositoryState(store, repo).load();
  assert.deepEqual(value.pulls.map(pr => [pr.number, pr.state]),
    [[7, 'lost'], [12, 'unlinked']]);
  const lookup = () => repositoryEvidence(store, repo, value.pulls, t0, scope, { authorizationOnly: true });
  assert.deepEqual(projectSnapshot(value, t0, 1, (await lookup()).byNumber).pulls[0].issues, [1]);
  node.allowedMembers = [];
  assert.equal((await repositoryEvidence(store, repo, [pr], t0 + INTERVAL, scope)).byNumber.get(7).state, 'unknown');
  const hidden = projectSnapshot(value, t0, 1, (await lookup()).byNumber);
  assert.equal(hidden.pulls[0].issues, undefined);
  assert.equal(hidden.pulls[0].lostSince, null);
  assert.equal(hidden.openTotal, 2);
  assert.deepEqual([...(await scopeFor(store, [])).repos], []);
});
