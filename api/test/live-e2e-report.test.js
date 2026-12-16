'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');
const { indexedTable } = require('./helpers/indexed-table');
const { MemoryStore, AzureStorageStore } = require('../src/lib/store');
const { signSessionToken } = require('../src/lib/auth');
const { startProbe, readProbe } = require('../src/lib/protocolLive');
const { runPostMergeDeployCoordinator } = require('../src/lib/postMergeDeployCoordinator');
const { summarizeWorkOrder } = require('../src/lib/workOrders');

const routes = new Map();
const load = Module._load;
let handlePending, handleReport;
try {
  Module._load = function (name) {
    if (name === '@azure/functions') return { app: { http: (id, route) => routes.set(id, route) } };
    return load.apply(this, arguments);
  };
  ({ handlePending, handleReport } = require('../src/functions/liveE2e'));
} finally {
  Module._load = load;
}

const sha = 'a'.repeat(40);
const merge = 'b'.repeat(40);
const checkedAt = new Date().toISOString();
const env = {
  DEPLOY_PROBE_TOKEN: 'fixture-deploy-probe-credential',
  HUB_SESSION_SECRET: 'fixture-live-e2e-session-secret',
  HUB_MEMBERS_JSON: JSON.stringify([{ memberId: 'owner', role: 'owner' }, { memberId: 'reader', role: 'family' }]),
};
const credential = { 'x-hub-deploy-token': env.DEPLOY_PROBE_TOKEN };
const cookie = (member) => ({ cookie: `hub_session=${signSessionToken(member, env)}` });
const get = (headers = credential, commit = sha, cursor) => ({
  headers, query: new URLSearchParams({ deployedCommit: commit, ...(cursor ? { cursor } : {}) }),
});
const post = (body, headers = credential, params = {}) => ({ headers, params, json: async () => body });
const report = (extra = {}) => ({
  roomId: 'room', workOrderId: 'order', deployedCommit: sha, probeTrack: 'api_live',
  outcome: 'live_failed', checkedAt, probeEvidence: 'Authenticated API smoke check failed.', ...extra,
});
const order = (workOrderId, probeTrack = 'api_live', status = 'confirmed', deployedCommit = sha) => ({
  workOrderId, targetHostIds: ['worker'], status: 'completed', verificationStatus: 'verified',
  mergeState: { repo: 'cloga/web-agent-hub', status: 'merged', reviewerVerified: true, headSha: merge,
    reviewedHeadSha: merge, prNumber: 234, mergeCommitSha: merge, mergedAt: checkedAt },
  releaseStatus: { stage: status === 'confirmed' ? 'deployed' : 'merged', liveVerified: false,
    probeTrack, deployedCommit: status === 'confirmed' ? deployedCommit : '',
    merged: { status: 'confirmed', sha: merge, prNumber: 234 },
    deployed: { status, sha: deployedCommit, mergeCommitSha: merge, verifiedAt: checkedAt },
    hostUpdated: { status: 'not_applicable' },
  },
});

function azureStore() {
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  store.sessionsTable = indexedTable({ serverPageSize: 13, emptyPage: true }).table;
  store.hostsTable = indexedTable().table;
  return store;
}

test('Azure discovers the two anonymous transport routes; application auth fails closed', async () => {
  assert.deepEqual([...routes.values()].map(({ methods, route, authLevel }) => [methods[0], route, authLevel]), [
    ['GET', 'live-e2e/pending', 'anonymous'], ['POST', 'live-e2e/report', 'anonymous'],
  ]);
  const store = new MemoryStore();
  for (const headers of [{}, cookie('reader'), { authorization: 'Bearer wrong' }, { 'x-hub-deploy-token': 'wrong' }]) {
    assert.equal((await handlePending(get(headers), { store, env })).status, 403);
    assert.equal((await handleReport(post(report(), headers), { store, env })).status, 403);
  }
  assert.equal((await handlePending(get(), { store, env: { ...env, DEPLOY_PROBE_TOKEN: '' } })).status, 403);
  for (const headers of [cookie('owner'), credential, { authorization: `Bearer ${env.DEPLOY_PROBE_TOKEN}` }]) {
    assert.equal((await handlePending(get(headers), { store, env })).status, 200);
  }
});

for (const [name, makeStore] of [['memory', () => new MemoryStore()], ['azure', azureStore]]) {
  test(`${name}: pending filters by confirmed deployment across rooms and advances through an empty result page`, async () => {
    const store = makeStore();
    const options = { store, env };
    assert.equal((await handlePending(get(credential, `${sha}\n`), options)).status, 400);
    for (let i = 0; i < 50; i++) await store.createWorkOrder('first', order(`exempt-${i}`, 'exempt'));
    await store.createWorkOrder('first', order('wrong-commit', 'api_live', 'confirmed', merge));
    await store.createWorkOrder('room', order('order'));
    await store.createWorkOrder('room', order('unconfirmed', 'web_live', 'pending'));
    const first = (await handlePending(get(), options)).jsonBody;
    assert.deepEqual(first.pending, []);
    assert.ok(first.nextCursor);
    const second = (await handlePending(get(credential, sha.toUpperCase(), first.nextCursor), options)).jsonBody;
    assert.deepEqual(second, { deployedCommit: sha, pending: [{
      roomId: 'room', workOrderId: 'order', prNumber: 234, mergeCommitSha: merge, deployedCommit: sha,
      probeTrack: 'api_live', stage: 'deployed',
    }], nextCursor: null });
  });

  test(`${name}: live E2E cursors page real orders exactly once across shared dispatch storage`, async () => {
    const store = makeStore();
    const options = { store, env };
    // Exercise partition and row ordering as well as a real room named "dispatch".
    const expected = [
      ...Array.from({ length: 49 }, (_, i) => ['a', `item-${String(i).padStart(2, '0')}`]),
      ['a-room', 'last-before'],
      ...Array.from({ length: 50 }, (_, i) => ['dispatch', `item-${String(i).padStart(2, '0')}`]),
      ['dispatch', 'z-last'],
      ['s_room', 'f'.repeat(64)], ['s_room', 'first-after'],
    ];
    for (const [roomId, workOrderId] of expected.slice().reverse()) {
      await store.createWorkOrder(roomId, order(workOrderId));
    }
    // One bad boundary advances using a reservation's payload IDs, not its Table key.
    for (let i = 0; i < 53; i++) {
      const roomId = i % 2 ? 's_room' : 'dispatch';
      const dispatchKey = `non-lease-${i}`;
      await store.reserveWorkOrderDispatch(roomId, dispatchKey,
        { roomId, dispatchKey, workOrderId: `reserved-${i}`, createdAt: checkedAt });
    }
    await store.reserveWorkOrderDispatch('dispatch', 'executor',
      { roomId: 'dispatch', workOrderId: 'executor-reservation', leaseId: 'lease' });

    let cursor;
    for (const offset of [0, 50, 100]) {
      const wanted = expected.slice(offset, offset + 50);
      const page = await handlePending(get(credential, sha, cursor), options);
      assert.equal(page.status, 200);
      assert.deepEqual(page.jsonBody.pending.map(({ roomId, workOrderId }) => [roomId, workOrderId]), wanted);
      assert.equal(page.jsonBody.nextCursor, offset + wanted.length < expected.length ? wanted.at(-1).join(':') : null);
      cursor = page.jsonBody.nextCursor;
    }
    const tail = await handlePending(get(credential, sha, `s_room:${'f'.repeat(64)}`), options);
    assert.deepEqual(tail.jsonBody.pending.map(({ workOrderId }) => workOrderId), ['first-after']);
    assert.equal(tail.jsonBody.nextCursor, null);
  });

  test(`${name}: report validates input, redacts evidence, deduplicates failure and cannot downgrade success`, async () => {
    const store = makeStore();
    const options = { store, env };
    await store.createSession({ sessionId: 'room', hostId: 'worker', memberId: 'owner' });
    await store.createWorkOrder('room', order('order'));
    const send = (body, headers) => handleReport(post(body, headers), options);
    for (const extra of [{ checkedAt: '2026-02-31T12:00:00Z' }, { checkedAt: 'today' }, { probeEvidence: '  ' },
      { probeEvidence: 'x'.repeat(1001) }, { probeTrack: 'exempt' }, { deployedCommit: 'bad' }, { roomId: 'ro/om' }]) {
      assert.equal((await send(report(extra))).status, 400);
    }
    assert.equal((await send({ results: Array.from({ length: 26 }, (_, index) => report({ workOrderId: `order-${index}` })) })).status, 400);
    const rejected = await send({ results: [report({ deployedCommit: merge }),
      report({ workOrderId: 'missing' })] });
    assert.deepEqual(rejected.jsonBody.results.map(({ status }) => status), [409, 404]);
    assert.equal((await send(report({ probeTrack: 'web_live' }))).status, 409);

    const failure = report({ probeEvidence: `HTTP 503; ${env.DEPLOY_PROBE_TOKEN}; token=private-key` });
    assert.equal((await send(failure)).jsonBody.results[0].updated, true);
    let saved = await store.getWorkOrder('room', 'order');
    assert.equal(saved.releaseStatus.stage, 'live_failed');
    assert.equal(saved.releaseStatus.probeEvidence, 'HTTP 503; [redacted]; token=[redacted]');
    assert.equal((await send(failure)).jsonBody.results[0].updated, false);
    assert.deepEqual(await store.getWorkOrder('room', 'order'), saved);
    assert.equal((await handlePending(get(), options)).jsonBody.pending[0].stage, 'live_failed');
    const anomalies = await store.listAnomalies();
    assert.deepEqual(anomalies.map(({ category, memberId, message, occurrences }) => [category, memberId, message, occurrences]),
      [['silent_degradation', 'owner', 'LIVE_PROBE_FAILED', 1]]);

    const passing = report({ outcome: 'live_verified', probeEvidence: 'Authenticated API and anonymous access checks passed.' });
    assert.equal((await send(passing, cookie('owner'))).jsonBody.results[0].updated, true);
    saved = await store.getWorkOrder('room', 'order');
    assert.equal(summarizeWorkOrder(saved).liveRelease.stage, 'live_verified');
    const late = await send(report({ checkedAt: new Date(Date.parse(checkedAt) + 60000).toISOString() }));
    assert.deepEqual(late.jsonBody.results[0], { roomId: 'room', workOrderId: 'order', status: 200, stage: 'live_verified', updated: false });
    assert.deepEqual(await store.getWorkOrder('room', 'order'), saved);
    assert.deepEqual((await handlePending(get(), options)).jsonBody.pending, []);

    await store.createWorkOrder('room', order('race'));
    await Promise.all([
      send({ ...failure, workOrderId: 'race' }),
      send({ ...passing, workOrderId: 'race' }),
      send({ ...failure, workOrderId: 'race' }),
    ]);
    assert.equal((await store.getWorkOrder('room', 'race')).releaseStatus.stage, 'live_verified');
    assert.ok((await store.listAnomalies()).every((item) => item.occurrences === 1));
  });

  test(`${name}: confirmed, host-final canary orders graduate only from matching observations`, async () => {
    const store = makeStore();
    const tick = async (stored) => runPostMergeDeployCoordinator({
      store, orders: [await store.getWorkOrder('room', stored.workOrderId)],
      nowMs: Date.parse(checkedAt) + 1,
      reader: { enabled: true, merge: () => assert.fail('Host-final canaries need no GitHub request') },
    });
    for (const [index, status] of ['passed', 'failed'].entries()) {
      const deploySha = String(index + 1).repeat(40);
      const candidate = await store.createWorkOrder('room', order(`canary-${index}`, 'canary_observation', 'confirmed', deploySha));
      const key = `!post-deploy-canary:${deploySha}`;
      const observation = { status, releaseSha: merge, workOrderId: 'handoff', observedAt: checkedAt,
        expectedStrategy: 'hub_unified_premerge', actualStrategy: index ? 'legacy_dual' : 'hub_unified_premerge' };
      await store.saveProtocolProbe(key, undefined, observation);
      await tick(candidate);
      assert.equal((await store.getWorkOrder('room', candidate.workOrderId)).releaseStatus.stage, 'deployed');
      await store.saveProtocolProbe(key, (await store.getProtocolProbe(key)).etag, { ...observation, releaseSha: deploySha });
      await tick(candidate);
      const saved = await store.getWorkOrder('room', candidate.workOrderId);
      assert.equal(saved.releaseStatus.stage, index ? 'live_failed' : 'live_verified');
      assert.equal(saved.releaseStatus.liveVerified, !index);
      assert.equal(saved.releaseStatus.checkedAt, checkedAt);
      assert.ok(saved.releaseStatus.probeEvidence.includes(`${deploySha}; observed work order handoff`));
      await tick(candidate);
      assert.deepEqual(await store.getWorkOrder('room', candidate.workOrderId), saved);
    }
    assert.deepEqual((await store.listAnomalies()).map((item) => item.occurrences), [1]);
  });
}

test('Azure pending refuses to paginate on a payload identity that disagrees with its Table address', async () => {
  const store = azureStore();
  await store.sessionsTable.createEntity({
    partitionKey: 'wo_a', rowKey: 'actual-key', roomId: 'a',
    payloadJson: JSON.stringify({ ...order('advertised-key'), roomId: 's_unrelated' }),
  });
  await assert.rejects(handlePending(get(), { store, env }), /work-order row identity/i);
});

test('Azure pending carries the page deadline into blob-backed work-order reads without returning a partial page', async () => {
  const store = azureStore();
  const controller = new AbortController();
  await store.sessionsTable.createEntity({
    partitionKey: 'wo_a', rowKey: 'blob-order', roomId: 'a', payloadBlobKey: 'fixture-blob',
  });
  store.blobContainer = {
    getBlockBlobClient: () => ({
      downloadToBuffer: async (_offset, _size, { abortSignal }) => {
        assert.equal(abortSignal, controller.signal);
        controller.abort();
        abortSignal.throwIfAborted();
      },
    }),
  };
  await assert.rejects(store.listLiveE2eWorkOrderPage(undefined, 51, controller.signal), { name: 'AbortError' });
});

test('pending rejects a non-advancing page rather than returning a looping cursor', async () => {
  const repeated = { ...order('work'), roomId: 'room' };
  const store = { listLiveE2eWorkOrderPage: async () => Array(51).fill(repeated) };
  await assert.rejects(handlePending(get(credential, sha, 'room:work'), { store, env }), /live E2E page.*out of order/i);
});

test('deploy probe token is scoped to the order, dry-run host and receipt; owner-only slots remain private', async () => {
  const store = new MemoryStore();
  await store.upsertHost({ hostId: 'worker', adapterType: 'dsh' });
  await store.createWorkOrder('room', order('order', 'protocol_live'));
  const options = { store, env, sendToUser: async () => ({ sent: true }) };
  const start = (body, headers = credential, hostId = 'worker') => startProbe(post(body, headers, { hostId }), options);
  const body = { roomId: 'room', workOrderId: 'order', targetDeploymentCommit: sha, dryRun: true };
  const ownerRun = await start(body, cookie('owner'));
  const read = (runId) => readProbe(post({}, credential, { hostId: 'worker', runId }), options);
  assert.equal((await read(ownerRun.jsonBody.runId)).status, 404);
  const previous = await store.getProtocolProbe('worker');
  await store.saveProtocolProbe('worker', previous.etag, { ...previous.value, status: 'send_failed' });
  for (const [patch, hostId, expected] of [[{ dryRun: false }, 'worker', 400], [{ workOrderId: 'else' }, 'worker', 409],
    [{ targetDeploymentCommit: merge }, 'worker', 409], [{}, 'unbound', 409]]) {
    assert.equal((await start({ ...body, ...patch }, credential, hostId)).status, expected);
  }
  const { jsonBody: challenge, status } = await start(body);
  assert.equal(status, 202);
  assert.equal((await read(challenge.runId)).jsonBody.status, 'pending');
  const passing = report({ probeTrack: 'protocol_live', outcome: 'live_verified', probeRunId: challenge.runId });
  assert.equal((await handleReport(post(passing), options)).status, 409);
  const slot = await store.getProtocolProbe('worker');
  await store.saveProtocolProbe('worker', slot.etag, { ...slot.value, status: 'passed', receivedAt: checkedAt });
  assert.equal((await handleReport(post({ ...passing, probeRunId: 'unexpected-run' }), options)).status, 409);
  assert.equal((await handleReport(post(passing), options)).jsonBody.results[0].stage, 'live_verified');
});
