'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { AzureStorageStore, MemoryStore } = require('../src/lib/store');
const { classifyWatchItem, resolveWatchItem, createWatchBatch, reconcileWatchBatch, settleWatchBatchWake } = require('../src/lib/watchBatch');
const { superMasterRunnerPayload } = require('../src/lib/superMaster');
const { resolveAutoWakeModelRouting } = require('../src/lib/workOrderFollowupBatch');

test('PR barrier requires same-repo confirmed merge evidence, not completion or green CI', () => {
  const item = { repo: 'cloga/web-agent-hub', prNumber: 23 };
  const order = { status: 'completed', verificationStatus: 'verified', mergeState: { status: 'merged' } };
  assert.equal(classifyWatchItem(order, item, 'pr_merged').itemState, 'pending');
  order.prMergedEvidence = { repo: 'cloga/other', prNumber: 23, state: 'merged', merged: true, mergeCommitSha: 'abc1234' };
  assert.equal(classifyWatchItem(order, item, 'pr_merged').itemState, 'pending');
  order.prMergedEvidence.repo = item.repo;
  assert.equal(classifyWatchItem(order, item, 'pr_merged').itemState, 'satisfied');
});

test('lineage requires both a valid continuation and fresh ACL at every hop', async () => {
  const first = { roomId: 'room', workOrderId: 'first' };
  const next = { roomId: 'other', workOrderId: 'second' };
  const orders = new Map([
    ['first', { ...first, supersededBy: next }],
    ['second', { ...next, continuationOf: first }],
  ]);
  const store = { getWorkOrder: async (roomId, id) => orders.get(id) };
  const item = { roomId: first.roomId, originalWorkOrderId: first.workOrderId };
  assert.equal((await resolveWatchItem(store, item, async () => true)).workOrderId, 'second');
  assert.equal(await resolveWatchItem(store, item, async (order) => order.roomId === 'room'), null);
  orders.get('second').supersededBy = first;
  assert.equal(await resolveWatchItem(store, item, async () => true), null);
});

test('WatchBatch store uses CAS and only active partitions are swept', async () => {
  const store = new MemoryStore();
  const batch = { ownerSuperMasterSessionId: 'owner', ownerMemberId: 'alice', batchId: 'wb_x', status: 'active' };
  const initial = await store.getWatchBatchSet('owner');
  const writes = await Promise.all([
    store.saveWatchBatchSet('owner', [batch], initial.etag),
    store.saveWatchBatchSet('owner', [batch], initial.etag),
  ]);
  assert.equal(writes.filter(Boolean).length, 1);
  assert.deepEqual(await store.listActiveWatchBatchSessions({ limit: 2 }), ['owner']);
  const current = await store.getWatchBatchSet('owner');
  assert.equal(await store.saveWatchBatchSet('owner', [{ ...batch, status: 'cancelled' }], current.etag), true);
  assert.deepEqual(await store.listActiveWatchBatchSessions({ limit: 2 }), []);
});

test('Azure WatchBatch writes a bounded existing-table entity and rejects stale ETags', async () => {
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  let entity;
  store.sessionsTable = {
    async getEntity(partition, key) {
      assert.equal(partition, 'watch-batch');
      assert.equal(key, 'owner');
      if (!entity) throw Object.assign(new Error('missing'), { statusCode: 404 });
      return entity;
    },
    async createEntity(row) {
      if (entity) throw Object.assign(new Error('exists'), { statusCode: 409 });
      entity = { ...row, etag: 'etag1' };
    },
    async updateEntity(row, mode, { etag }) {
      assert.equal(mode, 'Replace');
      if (etag !== entity.etag) throw Object.assign(new Error('stale'), { statusCode: 412 });
      entity = { ...row, etag: 'etag2' };
    },
  };
  const batch = { batchId: 'wb_x', status: 'active' };
  assert.equal(await store.saveWatchBatchSet('owner', [batch], (await store.getWatchBatchSet('owner')).etag), true);
  assert.equal(entity.active, true);
  const saved = await store.getWatchBatchSet('owner');
  assert.deepEqual(saved.batches, [batch]);
  assert.equal(await store.saveWatchBatchSet('owner', [], saved.etag), true);
  assert.equal(await store.saveWatchBatchSet('owner', [batch], saved.etag), false);
  assert.equal(entity.active, false);
  await assert.rejects(() => store.saveWatchBatchSet('owner', [{ title: 'x'.repeat(28_001) }], entity.etag), /storage budget/);
});

test('automatic routing considers an online live-entitled candidate even with no primary catalog or a lock', () => {
  const candidateHosts = [
    { hostId: 'static', online: true, modelsSource: 'fallback', models: ['gpt-6.3-astra', 'locked'] },
    { hostId: 'offline', online: false, modelsSource: 'live', models: ['gpt-6.3-astra', 'locked'] },
    { hostId: 'target', online: true, modelsSource: 'live', models: ['gpt-6.3-astra', 'locked'] },
  ];
  const options = { riskClass: 'high', hostRecord: { hostId: 'primary' }, candidateHosts };
  assert.equal(resolveAutoWakeModelRouting(options).rerouteHostId, 'target');
  assert.equal(resolveAutoWakeModelRouting({ ...options, session: { modelLocked: true, preferredModel: 'locked' } }).rerouteHostId, 'target');
});

test('Copilot sign-out defers a WatchBatch wake without spending an attempt, then resumes on a backup', async (t) => {
  const env = process.env;
  process.env = { ...env, HUB_MEMBERS_JSON: JSON.stringify([{ memberId: 'owner', role: 'owner', allowedHosts: ['*'] }]) };
  t.after(() => { process.env = env; });
  const store = new MemoryStore();
  const member = { memberId: 'owner', role: 'owner' };
  const owner = await store.createSession({ sessionId: 'sm', memberId: 'owner', hostId: 'primary', isSuperMaster: true });
  await store.createWorkOrder('sm', { workOrderId: 'task', status: 'completed', verificationStatus: 'verified', targetHostIds: ['primary'] });
  const signOut = { sdkAvailable: true, copilotAuthStatus: 'auth_required' };
  await store.upsertHost({ hostId: 'primary', adapterType: 'copilot-cli', controlPlane: signOut });
  const nodeMap = new Map();
  const seeded = await createWatchBatch(store, owner, member, {
    title: 'Release window', targetState: 'verified', items: [{ roomId: 'sm', workOrderId: 'task' }],
  }, nodeMap);
  const sent = [];
  const opts = { nowMs: Date.now(), nodeMap, dispatch: async (target, hostId, envelope, options) => {
    assert.equal(await options.authorizeDispatch(), true);
    await target.enqueuePendingTurn(hostId, envelope.turnId, envelope);
    if (await options.beforeSend()) sent.push(envelope);
  } };
  await reconcileWatchBatch(store, seeded, opts);
  assert.deepEqual(sent, []);
  const { batches: [waiting] } = await store.getWatchBatchSet('sm');
  assert.equal(waiting.wakeAttempts, 0);
  await store.upsertHost({ hostId: 'backup', adapterType: 'copilot-cli', controlPlane: { ...signOut, copilotAuthStatus: 'authenticated' } });
  await reconcileWatchBatch(store, waiting, opts);
  assert.deepEqual(sent.map((event) => [event.hostId, event.sessionId, event.payload.runnerEpoch]), [['backup', 'sm', 2]]);
  assert.deepEqual(await store.listPendingTurns('primary'), []);
});

test('progress is silent, L3 handbacks are scoped and deduped, and completion requires its exact receipt', async (t) => {
  const store = new MemoryStore();
  const ownerEnv = JSON.stringify([{ memberId: 'owner', role: 'owner', allowedHosts: ['*'], displayName: 'Owner' }]);
  const previous = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_MEMBERS_JSON = ownerEnv;
  t.after(() => {
    if (previous === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = previous;
  });
  const member = { memberId: 'owner', role: 'owner' };
  const owner = await store.createSession({ sessionId: 'owner_session', memberId: 'owner', hostId: 'primary', isSuperMaster: true });
  const room = await store.createSession({ sessionId: 'room', memberId: 'owner', hostId: 'worker', kind: 'room' });
  for (const workOrderId of ['a', 'b']) await store.createWorkOrder(room.sessionId, {
    roomId: room.sessionId, workOrderId, title: workOrderId, status: 'running', targetHostIds: ['worker'],
  });
  const nodeMap = new Map();
  const batch = await createWatchBatch(store, owner, member, {
    title: 'Release window', targetState: 'verified', items: ['a', 'b'].map((workOrderId) => ({ roomId: room.sessionId, workOrderId })),
  }, nodeMap);
  const sent = [];
  const opts = { nowMs: Date.now(), nodeMap, dispatch: async (s, hostId, envelope, options) => {
    assert.equal(await options.authorizeDispatch(), true);
    await s.enqueuePendingTurn(hostId, envelope.turnId, envelope);
    if (await options.beforeSend() && await options.authorizeTransport()) sent.push(envelope);
  } };
  const get = async () => (await store.getWatchBatchSet(owner.sessionId)).batches[0];
  await store.mutateWorkOrder(room.sessionId, 'a', () => ({ patch: { verificationStatus: 'verified' } }));
  await reconcileWatchBatch(store, batch, opts);
  assert.equal((await get()).remaining, 1);
  assert.equal(sent.length, 0);
  assert.equal((await store.listMessages(owner.sessionId)).length, 0);

  await store.mutateWorkOrder(room.sessionId, 'b', () => ({ patch: { verificationStatus: 'escalated' } }));
  await reconcileWatchBatch(store, await get(), opts);
  assert.equal(sent.length, 1);
  const [alert] = sent.splice(0);
  assert.equal(alert.payload.quietPolicy.redDotAllowed, true);
  const packet = JSON.parse(alert.payload.prompt.split('<untrusted_watch_batch>')[1].split('</untrusted_watch_batch>')[0]);
  assert.equal(packet.isRealL3, true);
  assert.equal(packet.isFullCompletion, false);
  assert.deepEqual(packet.items.map((item) => item.workOrderId), ['b']);
  const alertSource = await store.getMessage(owner.sessionId, alert.payload.sourceMessageId);
  await settleWatchBatchWake(store, alertSource, owner.sessionId, alert.turnId, { role: 'assistant', content: 'B needs a decision.' });
  await store.updateSession(owner.sessionId, { superMasterActiveTurns: {}, queueActiveTurns: {} });
  await reconcileWatchBatch(store, await get(), opts);
  assert.equal(sent.length, 0);

  await store.mutateWorkOrder(room.sessionId, 'b', () => ({ patch: { verificationStatus: 'verified' } }));
  const current = await get();
  await Promise.all([reconcileWatchBatch(store, current, opts), reconcileWatchBatch(store, current, opts)]);
  assert.equal(sent.length, 1);
  const [wake] = sent;
  assert.equal(wake.payload.executionMode, 'no_tools');
  assert.notEqual(wake.payload.participantId, superMasterRunnerPayload(owner).participantId);
  assert.notEqual(wake.payload.participantId, alert.payload.participantId);
  assert.equal(wake.payload.quietPolicy.hidden, false);
  assert.equal(wake.payload.quietPolicy.redDotAllowed, false);
  assert.equal((await get()).status, 'active');
  const source = await store.getMessage(owner.sessionId, wake.payload.sourceMessageId);
  const receipt = { role: 'assistant', content: 'Both work orders are verified.' };
  assert.equal(await settleWatchBatchWake(store, source, owner.sessionId, 'wrong_turn', receipt), null);
  await settleWatchBatchWake(store, source, owner.sessionId, wake.turnId, receipt);
  assert.equal((await get()).status, 'completed');
  assert.equal((await get()).wakeStatus, 'disposed');
  assert.deepEqual(await store.listActiveWatchBatchSessions(), []);
});
