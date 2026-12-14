'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const Module = require('node:module');
const origLoad = Module._load;
const timers = new Map();
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === '@azure/functions') {
    return { app: { http() {}, timer(name, options) { timers.set(name, options.handler); } } };
  }
  return origLoad.apply(this, arguments);
};
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const {
  handleAppendMessage,
  handleCreateWorkOrder,
  handleGetWorkOrderFollowup,
  handleUpsertWorkOrderFollowup,
  handleCancelWorkOrderFollowup,
  handleStopWorkOrder,
  handleVerifyWorkOrder,
  reconcileAllExpiredRoomBatches,
} = require('../src/functions/sessions');
const {
  FOLLOWUP_STATUSES,
  FOLLOWUP_MESSAGE_KIND,
  FOLLOWUP_MISSED_CHECK_MS,
  MAX_FOLLOWUP_WAKE_ATTEMPTS,
  normalizeFollowupSpec,
  hasTrustedPrMergedEvidence,
  registerWorkOrderFollowup,
  cancelWorkOrderFollowup,
  disposeWorkOrderFollowup,
  reserveFollowupSuccessor,
  markFollowupWakePending,
  wakeWorkOrderFollowup,
  reconcileFollowupTurnCompleted,
  reconcileWorkOrderFollowup,
  resolveFollowupOwnerSession,
  summarizeFollowupHook,
} = require('../src/lib/workOrderFollowup');
const { LEAD_TRIAGE, LEAD_TRIAGE_INCOMPLETE } = require('../src/lib/leadTriage');
const { FOLLOWUP_REDELIVERY_COOLDOWN_MS } = require('../src/lib/workOrderFollowupBatch');
const { handleListPendingTurns } = require('../src/functions/hosts');

async function sweepFixture(t, adapterType, model = 'fixture-model') {
  const env = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'isolated-followup-sweep-fixture';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'owner', allowedHosts: ['*'] }]);
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => { process.env = env; resetStoreForTest(null); });
  t.mock.timers.enable({ apis: ['Date'], now: 1_797_300_000_000 });
  const starts = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).hostname, 'pubsub.example.test');
    const envelope = JSON.parse(options.body);
    if (envelope.type === 'turn.start') starts.push(envelope);
    return { ok: true, status: 202, async text() { return ''; } };
  });
  const token = 'fixture-followup-host-token';
  const hostId = 'owner-host';
  await store.saveAgentNode({
    agentId: hostId, allowedMembers: ['owner'], adapterType,
    tokenHash: `sha256:${createHash('sha256').update(token).digest('hex')}`,
  });
  await store.upsertHost({ hostId, adapterType, models: [model], modelsSource: 'live' });
  const sm = await store.createSession({
    sessionId: 'sm_sweep', isSuperMaster: true, memberId: 'owner', hostId,
    preferredModel: model,
  });
  await store.updateSession(sm.sessionId, { modelLocked: true, superMasterCadence: {
    tasks: { daily_proactive: { enabled: false }, weekly_dreaming: { enabled: false } },
  } });
  const makeOrder = async (id, wakeOnTerminal, precondition = { kind: 'verified' }) => {
    await store.createWorkOrder(sm.sessionId, {
      workOrderId: id, roomId: sm.sessionId, ownerKind: 'super_master', status: 'completed',
      verificationStatus: 'verified', verificationRunId: `verification_${id}`,
      verificationAttempts: 2, createdBy: { memberId: 'owner' }, targetHostIds: [hostId],
      configSnapshot: { projectRepo: { repo: 'example/project' } },
    });
    return (await registerWorkOrderFollowup(store, sm.sessionId, id, {
      precondition, nextGoal: 'Check an independent follow-up',
      ownerMemberId: 'owner', ownerSuperMasterSessionId: sm.sessionId, wakeOnTerminal,
    })).workOrder;
  };
  const logs = [];
  const sweep = () => timers.get('roomBatchTimeoutSweep')({}, { log: (_message, stats) => logs.push(stats) });
  const read = (id) => store.getWorkOrder(sm.sessionId, id);
  const headers = { authorization: `Bearer ${token}`, 'x-hub-host-id': hostId };
  const poll = async () => (await handleListPendingTurns({ headers })).jsonBody.pendingTurns;
  const complete = async (turnId, overrides = {}, sessionId = sm.sessionId) => {
    const body = { turnId, role: 'assistant', status: 'completed', content: 'Checked; no disposition.', ...overrides };
    const result = await handleAppendMessage({
      params: { sessionId }, headers,
      async json() { return body; },
    });
    assert.equal(result.status, 201);
    return result.jsonBody.message;
  };
  return { store, sm, hostId, starts, logs, makeOrder, sweep, read, poll, complete };
}

test('registered followup sweep does not replace a still pending batch after its cooldown', async (t) => {
  const f = await sweepFixture(t, 'dsh');
  await f.makeOrder('batch', true);
  t.mock.timers.tick(60_000);
  await f.sweep();
  const first = (await f.read('batch')).followupHook;
  assert.equal(first.status, 'enqueued');
  assert.equal(f.starts.length, 1);
  t.mock.timers.tick(FOLLOWUP_REDELIVERY_COOLDOWN_MS + 60_000);
  await f.store.enqueuePendingTurn(f.hostId, first.wakeTurnId, f.starts[0]);
  await f.sweep();
  const after = (await f.read('batch')).followupHook;
  assert.equal(after.wakeTurnId, first.wakeTurnId);
  assert.equal(after.wakeAttempts, 1);
  assert.equal(after.recoveryWaitReason, 'turn_active_or_pending');
  assert.ok(await f.store.getPendingTurn(f.hostId, first.wakeTurnId));
  assert.equal(f.starts.length, 1);
});

test('registered followup sweep does not relaunch a model rejected by the bound turn', async (t) => {
  const f = await sweepFixture(t, 'copilot-cli', 'gemini-4-neon');
  await f.makeOrder('single', false);
  await f.sweep();
  const first = (await f.read('single')).followupHook;
  assert.equal(first.status, 'enqueued');
  await f.complete(first.wakeTurnId, {
    role: 'system', status: 'failed', content: 'Model gemini-4-neon is temporarily unavailable (HTTP 503)',
    failurePhase: 'pre_start', zeroSideEffect: true, requestedModel: 'gemini-4-neon', modelConfirmed: false,
  });
  assert.equal((await f.read('single')).followupHook.status, 'received');
  t.mock.timers.tick(FOLLOWUP_MISSED_CHECK_MS + 60_000);
  await f.sweep();
  const result = await f.read('single');
  assert.equal(result.followupHook.status, 'received');
  assert.equal(result.followupHook.recoveryWaitReason, 'model_unavailable');
  assert.equal(result.followupHook.wakeAttempts, 1);
  assert.equal(result.verificationStatus, 'verified');
  assert.equal(f.starts[0].payload.model, 'gemini-4-neon');
  assert.equal(f.starts.length, 1);
});

test('registered followup sweep reaches old receipts past one page under concurrent sweeps and insertions', async (t) => {
  const f = await sweepFixture(t, 'dsh');
  const old = await f.makeOrder('z_old', false);
  await f.sweep();
  const first = (await f.read(old.workOrderId)).followupHook;
  const receipt = await f.complete(first.wakeTurnId);
  t.mock.timers.tick(FOLLOWUP_MISSED_CHECK_MS + 60_000);

  const addUnknown = (id) => f.store.createWorkOrder(f.sm.sessionId, {
    workOrderId: id, status: 'completed', verificationStatus: 'verified',
    followupHook: { followupId: id, status: 'received', receivedAt: new Date().toISOString(), wakeAttempts: 1 },
  });
  for (let i = 0; i < 32; i += 1) await addUnknown(`b_${i.toString().padStart(2, '0')}`);
  for (let i = 0; i < 200; i += 1) {
    await f.store.createWorkOrder(f.sm.sessionId, { workOrderId: `plain_${i}`, status: 'completed', verificationStatus: 'verified' });
  }
  await Promise.all([f.sweep(), f.sweep()]);
  assert.equal((await f.read(old.workOrderId)).followupHook.wakeAttempts, 1);
  assert.equal(f.starts.length, 1);
  assert.equal(f.logs.reduce((total, entry) => total + entry.scanned, 0), 32);
  assert.equal(f.logs.at(-1).outstanding, 33);
  assert.equal(f.logs.at(-1).oldestUndisposedAgeMs, FOLLOWUP_MISSED_CHECK_MS + 60_000);
  assert.ok(f.logs.at(-1).lastSuccessfulSweep);
  const unknown = await f.read('b_00');
  assert.equal(unknown.followupHook.recoveryWaitReason, 'turn_outcome_unknown');

  t.mock.timers.tick(60_000);
  for (let i = 0; i < 32; i += 1) await addUnknown(`zz_${i.toString().padStart(2, '0')}`);
  await Promise.all([f.sweep(), f.sweep()]);
  const resumed = (await f.read(old.workOrderId)).followupHook;
  assert.equal(resumed.wakeAttempts, 2);
  assert.notEqual(resumed.wakeTurnId, first.wakeTurnId);
  assert.equal(f.starts.length, 2);
  await f.complete(first.wakeTurnId, receipt);
  assert.equal((await f.read(old.workOrderId)).followupHook.status, 'enqueued');
  assert.equal((await f.read('b_00')).updatedAt, unknown.updatedAt);
  assert.equal((await f.store.listWorkOrders(f.sm.sessionId, 200, { includeAll: true })).length, 265);
  await f.store.mutateWorkOrder(f.sm.sessionId, 'b_00', (current) => ({
    patch: { followupHook: { ...current.followupHook, recoveryWaitReason: '' } },
  }));
  t.mock.timers.tick(60_000);
  await addUnknown('zzz_later');
  await f.sweep();
  assert.equal((await f.read('b_00')).followupHook.recoveryWaitReason, 'turn_outcome_unknown', 'new higher IDs cannot prolong a cycle');
  assert.equal((await f.store.getSession(f.sm.sessionId)).followupSweep, undefined);
});

test('registered followup sweep reads back only the selected page of a lost batch receipt', async (t) => {
  const f = await sweepFixture(t, 'dsh');
  for (let i = 0; i < 64; i += 1) await f.makeOrder(`batch_${i.toString().padStart(2, '0')}`, true);
  t.mock.timers.tick(60_000);
  await f.sweep();
  assert.equal(f.starts.length, 1);
  const first = (await f.read('batch_00')).followupHook;
  const fault = t.mock.method(f.store, 'mutateWorkOrder', async () => { throw new Error('Lost batch callback'); });
  await assert.rejects(f.complete(first.wakeTurnId), /Lost batch callback/);
  fault.mock.restore();
  await f.sweep();
  const orders = () => f.store.listWorkOrders(f.sm.sessionId, 200, { includeAll: true });
  const receivedCount = async () => (await orders()).filter((entry) => entry.followupHook?.status === 'received').length;
  assert.equal(await receivedCount(), 32);
  assert.equal(f.logs.at(-1).scanned, 32);
  t.mock.timers.tick(60_000);
  await f.sweep();
  assert.equal(await receivedCount(), 64);
  assert.equal(f.starts.length, 1);
});

test('registered followup sweep releases an undispatched partial batch after a crash without charging twice', async (t) => {
  const f = await sweepFixture(t, 'dsh');
  await f.makeOrder('batch_a', true);
  await f.makeOrder('batch_b', true);
  const mutate = f.store.mutateWorkOrder.bind(f.store);
  const fault = t.mock.method(f.store, 'mutateWorkOrder', (room, id, mutation, opts) => mutate(room, id, (latest) => {
    const next = mutation(latest);
    if (id === 'batch_b' && next?.patch?.followupHook?.wakePrepare) throw new Error('Crash during batch prepare');
    return next;
  }, opts));
  t.mock.timers.tick(60_000);
  await assert.rejects(f.sweep(), /Crash during batch prepare/);
  fault.mock.restore();
  assert.ok((await f.read('batch_a')).followupHook.wakePrepare);
  assert.equal((await f.read('batch_a')).followupHook.wakeAttempts, 0);
  assert.equal(f.starts.length, 0);
  await cancelWorkOrderFollowup(f.store, f.sm.sessionId, 'batch_b');
  t.mock.timers.tick(180_000);
  await f.sweep();
  assert.equal((await f.read('batch_a')).followupHook.wakePrepare, undefined);
  t.mock.timers.tick(60_000);
  await f.sweep();
  assert.equal((await f.read('batch_a')).followupHook.wakeAttempts, 1);
  assert.equal(f.starts.length, 1);
});

test('registered followup sweep recovers a lost hook callback and links only its persisted successor', async (t) => {
  const f = await sweepFixture(t, 'copilot-cli');
  const order = await f.makeOrder('source', false);
  await f.sweep();
  const first = (await f.read(order.workOrderId)).followupHook;
  const fault = t.mock.method(f.store, 'mutateWorkOrder', async () => { throw new Error('Lost hook receipt write'); });
  await assert.rejects(f.complete(first.wakeTurnId), /Lost hook receipt write/);
  fault.mock.restore();
  assert.equal((await f.read(order.workOrderId)).followupHook.status, 'enqueued');
  await f.sweep();
  const received = (await f.read(order.workOrderId)).followupHook;
  assert.equal(received.status, 'received');
  assert.equal(received.wakeOutcome, 'completed');
  assert.equal((await disposeWorkOrderFollowup(f.store, order.roomId, order.workOrderId, {
    disposition: 'completed', evidence: 'A round ended; nothing else is known.',
  })).code, 'FOLLOWUP_SUCCESSOR_REQUIRED');

  const reserved = { roomId: f.sm.sessionId, workOrderId: 'successor' };
  assert.ok((await reserveFollowupSuccessor(f.store, order.roomId, order.workOrderId, { successor: reserved })).ok);
  t.mock.timers.tick(FOLLOWUP_MISSED_CHECK_MS + 60_000);
  await f.sweep();
  assert.equal((await f.read(order.workOrderId)).followupHook.recoveryWaitReason, 'successor_needs_reconciliation');
  await f.store.createWorkOrder(f.sm.sessionId, {
    workOrderId: reserved.workOrderId, status: 'running', verificationStatus: 'pending_delivery',
    targetHostIds: [f.hostId],
    configSnapshot: order.configSnapshot,
    followupOf: { roomId: order.roomId, workOrderId: order.workOrderId, followupId: first.followupId },
  });
  await Promise.all([f.sweep(), f.sweep()]);
  const result = await f.read(order.workOrderId);
  assert.equal(result.followupHook.disposition.status, 'dispatched_successor');
  assert.equal(result.followupHook.successorWorkOrder.workOrderId, reserved.workOrderId);
  assert.equal(result.followupHook.wakeAttempts, 1);
  assert.equal(result.verificationAttempts, 2);
  assert.equal((await f.read(reserved.workOrderId)).verificationStatus, 'pending_delivery');
  assert.equal(f.starts.length, 1);
});

test('registered followup sweep retains reserved merge evidence and rejects a second successor after rollover', async (t) => {
  const f = await sweepFixture(t, 'copilot-cli');
  const order = await f.makeOrder('merge_source', false, { kind: 'pr_merged', prNumber: 7, repo: 'example/project' });
  await f.sweep();
  const hook = (await f.read(order.workOrderId)).followupHook;
  await f.complete(hook.wakeTurnId);
  const reserved = { roomId: f.sm.sessionId, workOrderId: 'already_persisted' };
  const prMergedEvidence = { repo: 'example/project', prNumber: 7, state: 'merged', merged: true, mergeCommitSha: '1234567890abcdef' };
  assert.ok((await reserveFollowupSuccessor(f.store, order.roomId, order.workOrderId, { successor: reserved, prMergedEvidence })).ok);
  await f.store.createWorkOrder(f.sm.sessionId, {
    workOrderId: reserved.workOrderId, status: 'running', verificationStatus: 'pending_delivery',
    configSnapshot: order.configSnapshot, targetHostIds: [f.hostId],
    followupOf: { roomId: order.roomId, workOrderId: order.workOrderId, followupId: hook.followupId },
  });
  t.mock.timers.tick(FOLLOWUP_MISSED_CHECK_MS + 60_000);
  const next = await f.store.createSession({ sessionId: 'sm_merge_next', isSuperMaster: true, memberId: 'owner', hostId: f.hostId });
  await f.store.updateSession(f.sm.sessionId, { archivedAt: new Date().toISOString(), nextSessionId: next.sessionId });
  const duplicate = await reserveFollowupSuccessor(f.store, order.roomId, order.workOrderId, {
    successor: { roomId: next.sessionId, workOrderId: 'second_successor' }, prMergedEvidence,
  });
  assert.equal(duplicate.code, 'FOLLOWUP_IN_PROGRESS');
  await f.sweep();
  const source = await f.read(order.workOrderId);
  assert.equal(source.followupHook.successorWorkOrder.workOrderId, reserved.workOrderId);
  assert.equal(source.followupHook.wakeAttempts, 1);
  assert.equal(f.starts.length, 1);
});

test('registered followup sweep fences a crashed enqueue across owner generation and revoked access', async (t) => {
  const f = await sweepFixture(t, 'dsh');
  await f.makeOrder('crashed', false);
  const enqueue = f.store.enqueuePendingTurn.bind(f.store);
  const fault = t.mock.method(f.store, 'enqueuePendingTurn', async (...args) => {
    await enqueue(...args);
    throw new Error('Crash after durable enqueue');
  });
  await assert.rejects(f.sweep(), /Crash after durable enqueue/);
  fault.mock.restore();
  const crashed = (await f.read('crashed')).followupHook;
  assert.equal(crashed.wakeAttempts, 0);
  assert.ok(await f.store.getPendingTurn(f.hostId, crashed.wakePrepare.wakeTurnId));
  assert.deepEqual(await f.poll(), [], 'Host polling must not see a pending row before the hook is bound');

  const next = await f.store.createSession({ sessionId: 'sm_next', isSuperMaster: true, memberId: 'owner', hostId: f.hostId });
  await f.store.updateSession(next.sessionId, { superMasterCadence: (await f.store.getSession(f.sm.sessionId)).superMasterCadence });
  await f.store.updateSession(f.sm.sessionId, {
    archivedAt: new Date().toISOString(), nextSessionId: next.sessionId, superMasterActiveTurns: {}, queueActiveTurns: {},
  });
  t.mock.timers.tick(FOLLOWUP_MISSED_CHECK_MS + 60_000);
  await f.sweep();
  assert.equal((await f.read('crashed')).followupHook.recoveryWaitReason, 'wake_intent_unknown');
  assert.equal((await f.read('crashed')).followupHook.wakePrepare.wakeSessionId, f.sm.sessionId);

  // A different pre-start failure with proven zero side effects still needs current ACL.
  const order = await f.makeOrder('revoked', false);
  await f.sweep();
  const bound = (await f.read(order.workOrderId)).followupHook;
  assert.equal(bound.wakeSessionId, next.sessionId);
  await f.complete(bound.wakeTurnId, {
    role: 'system', status: 'failed', content: 'Runner initialization timed out.', failurePhase: 'pre_start', zeroSideEffect: true,
  }, next.sessionId);
  await f.store.saveAgentNode({ ...(await f.store.getAgentNode(f.hostId)), enabled: false });
  t.mock.timers.tick(FOLLOWUP_MISSED_CHECK_MS + 60_000);
  await f.sweep();
  assert.equal((await f.read('revoked')).followupHook.recoveryWaitReason, 'owner_or_access_unavailable');
  assert.equal((await f.read('revoked')).followupHook.wakeAttempts, 1);
  assert.equal(f.starts.length, 1);
});

test('registered followup sweep resumes the same staged turn after failures before and after queue durability', async (t) => {
  const f = await sweepFixture(t, 'dsh');
  await f.makeOrder('batch_a', true);
  await f.makeOrder('batch_b', true);
  const enqueue = f.store.enqueuePendingTurn.bind(f.store);
  const firstFault = t.mock.method(f.store, 'enqueuePendingTurn', async () => { throw new Error('Before queue write'); });
  t.mock.timers.tick(60_000);
  await assert.rejects(f.sweep(), /Before queue write/);
  firstFault.mock.restore();
  const intent = (await f.read('batch_a')).followupHook.wakePrepare;
  assert.equal((await f.read('batch_a')).followupHook.wakeAttempts, 0);
  assert.deepEqual(await f.poll(), []);
  t.mock.timers.tick(180_000);
  await f.sweep();
  assert.equal((await f.read('batch_a')).followupHook.wakePrepare, undefined);
  const secondFault = t.mock.method(f.store, 'enqueuePendingTurn', async (...args) => {
    await enqueue(...args);
    throw new Error('After queue write');
  });
  t.mock.timers.tick(60_000);
  await assert.rejects(f.sweep(), /After queue write/);
  secondFault.mock.restore();
  assert.equal((await f.read('batch_a')).followupHook.wakePrepare.wakeTurnId, intent.wakeTurnId);
  assert.deepEqual(await f.poll(), []);
  assert.ok(await f.store.getPendingTurn(f.hostId, intent.wakeTurnId));
  t.mock.timers.tick(180_000);
  await Promise.all([f.sweep(), f.sweep()]);
  assert.deepEqual((await f.poll()).map((record) => record.turnId), [intent.wakeTurnId]);
  for (const id of ['batch_a', 'batch_b']) assert.equal((await f.read(id)).followupHook.wakeAttempts, 1);
  assert.equal(f.starts.length, 0, 'Resuming a durable staged row uses normal host polling, not another PubSub push');
});

test('registered followup sweep resumes a partially bound batch without charging its first item twice', async (t) => {
  const f = await sweepFixture(t, 'dsh');
  await f.makeOrder('batch_a', true);
  await f.makeOrder('batch_b', true);
  const mutate = f.store.mutateWorkOrder.bind(f.store);
  const fault = t.mock.method(f.store, 'mutateWorkOrder', (room, id, mutation, opts) => mutate(room, id, (latest) => {
    const next = mutation(latest);
    if (id === 'batch_b' && next?.patch?.followupHook?.status === 'enqueued') throw new Error('Crash during batch bind');
    return next;
  }, opts));
  t.mock.timers.tick(60_000);
  await assert.rejects(f.sweep(), /Crash during batch bind/);
  fault.mock.restore();
  const bound = (await f.read('batch_a')).followupHook;
  assert.equal(bound.wakeAttempts, 1);
  assert.equal((await f.read('batch_b')).followupHook.wakeAttempts, 0);
  assert.deepEqual(await f.poll(), []);
  t.mock.timers.tick(180_000);
  await Promise.all([f.sweep(), f.sweep()]);
  assert.deepEqual((await f.poll()).map((record) => record.turnId), [bound.wakeTurnId]);
  for (const id of ['batch_a', 'batch_b']) assert.equal((await f.read(id)).followupHook.wakeAttempts, 1);
});

test('registered followup sweep does not charge a single wake before its pending write or bypass a changed model lock', async (t) => {
  const f = await sweepFixture(t, 'copilot-cli');
  await f.makeOrder('single', false);
  const enqueue = f.store.enqueuePendingTurn.bind(f.store);
  const firstFault = t.mock.method(f.store, 'enqueuePendingTurn', async () => { throw new Error('Before single queue write'); });
  await assert.rejects(f.sweep(), /Before single queue write/);
  firstFault.mock.restore();
  const intent = (await f.read('single')).followupHook.wakePrepare;
  assert.equal((await f.read('single')).followupHook.wakeAttempts, 0);
  t.mock.timers.tick(180_000);
  await f.sweep();
  const lockChange = t.mock.method(f.store, 'enqueuePendingTurn', async (...args) => {
    const pending = await enqueue(...args);
    await f.store.updateSession(f.sm.sessionId, { preferredModel: 'other-locked-model', modelLocked: true });
    return pending;
  });
  await f.sweep();
  lockChange.mock.restore();
  t.mock.timers.tick(180_000);
  await f.sweep();
  const waiting = (await f.read('single')).followupHook;
  assert.equal(waiting.wakePrepare.wakeTurnId, intent.wakeTurnId);
  assert.equal(waiting.wakeAttempts, 0);
  assert.equal(waiting.recoveryWaitReason, 'wake_publication_pending');
  assert.deepEqual(await f.poll(), []);
  assert.equal(f.starts.length, 0);
});

for (const wakeOnTerminal of [false, true]) {
  test(`registered followup sweep fences a superseded source round during ${wakeOnTerminal ? 'batch' : 'single'} publication`, async (t) => {
    const f = await sweepFixture(t, wakeOnTerminal ? 'dsh' : 'copilot-cli');
    await f.makeOrder('source_round', wakeOnTerminal);
    t.mock.timers.tick(60_000);
    await f.sweep();
    await f.complete((await f.read('source_round')).followupHook.wakeTurnId);
    const enqueue = f.store.enqueuePendingTurn.bind(f.store);
    t.mock.method(f.store, 'enqueuePendingTurn', async (...args) => {
      const pending = await enqueue(...args);
      await f.store.mutateWorkOrder(f.sm.sessionId, 'source_round', () => ({ patch: { batchAttempt: 2 } }));
      return pending;
    });
    t.mock.timers.tick((wakeOnTerminal ? FOLLOWUP_REDELIVERY_COOLDOWN_MS : FOLLOWUP_MISSED_CHECK_MS) + 60_000);
    await f.sweep();
    t.mock.timers.tick(180_000);
    await f.sweep();
    const result = await f.read('source_round');
    assert.equal(result.followupHook.recoveryWaitReason, 'source_round_changed');
    assert.equal(result.followupHook.wakeAttempts, 1);
    assert.equal(f.starts.length, 1);
    assert.deepEqual(await f.poll(), []);
  });
}

async function seedFixture() {
  const store = new MemoryStore();
  const sm = await store.createSession({
    sessionId: 'sm_lead_1',
    hostId: 'host_sm',
    memberId: 'owner',
    isSuperMaster: true,
    agentType: 'copilot',
    title: 'Super Master',
  });
  const order = await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_a_1',
    roomId: sm.sessionId,
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: sm.sessionId,
    status: 'running',
    verificationStatus: 'pending_delivery',
    title: 'Work Order A',
    prompt: 'Implement A and open PR #42',
    targetHostIds: ['host_worker'],
    configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
    nodes: { host_worker: { hostId: 'host_worker', status: 'running' } },
    createdBy: { memberId: 'owner', displayName: 'Owner', role: 'owner' },
  });
  return { store, sm, order };
}

function makeFakeDispatch(store, dispatchedEnvelopes = []) {
  return async (s, hostId, envelope, opts = {}) => {
    if (opts.authorizeDispatch && !(await opts.authorizeDispatch())) {
      return { delivered: false, reason: 'unauthorized' };
    }
    const pending = await s.enqueuePendingTurn(hostId, envelope.turnId, envelope);
    if (opts.beforeSend) {
      const ok = await opts.beforeSend();
      if (ok === false) return { delivered: false, reason: 'before_send_aborted' };
    }
    dispatchedEnvelopes.push({ hostId, envelope, pending });
    return { delivered: true, pending };
  };
}

function makeRunnerContext(sm) {
  return async () => ({
    member: { memberId: sm.memberId, displayName: 'Owner', role: 'owner' },
    policy: { localEditPolicy: 'orchestrate_only' },
    superMasterSystemPrompt: '[Super Master]',
    handoverContext: '',
  });
}

test('AC1: explicit registration, query, cancel, idempotency, and concurrent terminal registration', async () => {
  const { store, sm, order } = await seedFixture();

  const reg1 = await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    precondition: { kind: 'verified' },
    nextGoal: 'Dispatch work order B after A is verified',
    dedupeKey: 'a-then-b',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
    source: { originKind: 'tool', sourceMessageId: 'msg_1' },
  });
  assert.equal(reg1.ok, true);
  assert.equal(reg1.created, true);
  assert.equal(reg1.followup.status, FOLLOWUP_STATUSES.REGISTERED);
  assert.equal(reg1.followup.projectRepo, 'cloga/web-agent-hub');
  assert.ok(reg1.followup.followupId.startsWith('fu_'));

  // Idempotent repeat with same dedupeKey returns same followupId without duplicating
  const reg2 = await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    precondition: { kind: 'verified' },
    nextGoal: 'Dispatch work order B after A is verified',
    dedupeKey: 'a-then-b',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
    source: { originKind: 'tool', sourceMessageId: 'msg_1' },
  });
  assert.equal(reg2.ok, true);
  assert.equal(reg2.created, false);
  assert.equal(reg2.followup.followupId, reg1.followup.followupId);

  // Cancel prevents future wake and does not revive
  const cancelled = await cancelWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    reason: 'user_cancelled',
  });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.followup.status, FOLLOWUP_STATUSES.CANCELLED);

  const afterVerified = await markFollowupWakePending(store, sm.sessionId, order.workOrderId, {
    trigger: 'verified',
    eventKey: 'verified:1',
  });
  assert.equal(afterVerified.triggered, false);
  assert.equal(afterVerified.followup.status, FOLLOWUP_STATUSES.CANCELLED);

  // Retroactive registration on ALREADY verified work order immediately enters wake_pending (no lost wake)
  const order2 = await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_already_done',
    roomId: sm.sessionId,
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: sm.sessionId,
    status: 'completed',
    verificationStatus: 'verified',
    verifiedAt: new Date().toISOString(),
    title: 'Already Done A',
    targetHostIds: ['host_worker'],
    configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
    nodes: { host_worker: { hostId: 'host_worker', status: 'completed' } },
    createdBy: { memberId: 'owner', displayName: 'Owner', role: 'owner' },
  });
  const retro = await registerWorkOrderFollowup(store, sm.sessionId, order2.workOrderId, {
    precondition: { kind: 'verified' },
    nextGoal: 'Run follow-up B immediately',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
  });
  assert.equal(retro.ok, true);
  assert.equal(retro.shouldWakeNow, true);
  assert.equal(retro.followup.status, FOLLOWUP_STATUSES.WAKE_PENDING);
});

test('AC2: synthetic A->B with no new user message & browser closed wakes Super Master via real pendingTurns and links successor B', async () => {
  const { store, sm, order } = await seedFixture();
  const dispatched = [];

  await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    precondition: { kind: 'verified' },
    nextGoal: 'Dispatch successor B for integration tests',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
  });

  // Authoritative transition: A becomes completed + verified (browser closed, no user message)
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({
    patch: {
      status: 'completed',
      verificationStatus: 'verified',
      verificationRunId: 'vr_1',
      verifiedAt: new Date().toISOString(),
      nodes: { host_worker: { hostId: 'host_worker', status: 'completed', resultPreview: 'Done A' } },
    },
  }));

  const marked = await markFollowupWakePending(store, sm.sessionId, order.workOrderId, {
    trigger: 'verified',
    eventKey: 'verified:vr_1:1:0',
  });
  assert.equal(marked.triggered, true);
  assert.equal(marked.followup.status, FOLLOWUP_STATUSES.WAKE_PENDING);

  // Real queue wake (no WebSocket browser needed)
  const woken = await wakeWorkOrderFollowup({
    store,
    order: marked.workOrder,
    dispatch: makeFakeDispatch(store, dispatched),
    authorizeRunner: async () => true,
    buildRunnerContext: makeRunnerContext(sm),
  });
  assert.equal(dispatched.length, 1);
  assert.equal(woken.followupHook.status, FOLLOWUP_STATUSES.ENQUEUED);
  assert.equal(woken.followupHook.wakeAttempts, 1);
  assert.ok(woken.followupHook.wakeTurnId);

  // Durable pendingTurn exists on Super Master host
  const pendingTurn = await store.getPendingTurn(sm.hostId, woken.followupHook.wakeTurnId);
  assert.ok(pendingTurn, 'Super Master wake turn must be durably stored in pendingTurns');
  assert.equal(pendingTurn.envelope.payload.deliveryMode, 'queue');
  assert.equal(pendingTurn.envelope.payload.queueManaged, true);

  // Trigger message has superMasterVerificationMeta with FOLLOWUP_MESSAGE_KIND
  const triggerMsg = await store.getMessage(sm.sessionId, woken.followupHook.wakeMessageId);
  assert.equal(triggerMsg.superMasterVerificationMeta.kind, FOLLOWUP_MESSAGE_KIND);

  // Super Master completes wake turn -> status becomes RECEIVED (NOT disposed yet!)
  const received = await reconcileFollowupTurnCompleted(
    store,
    triggerMsg.superMasterVerificationMeta,
    sm.sessionId,
    woken.followupHook.wakeTurnId,
    { messageId: 'm_sm_reply_1', role: 'assistant', status: 'completed' },
  );
  assert.equal(received.followupHook.status, FOLLOWUP_STATUSES.RECEIVED);
  assert.equal(received.followupHook.receivedMessageId, 'm_sm_reply_1');

  // Super Master dispatches successor B and links it -> status becomes DISPOSED
  await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_b_1', status: 'queued', configSnapshot: order.configSnapshot,
  });
  const disposed = await disposeWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    disposition: 'dispatched_successor',
    successorWorkOrder: { roomId: sm.sessionId, workOrderId: 'wo_b_1' },
    note: 'Dispatched successor B',
  });
  assert.equal(disposed.ok, true);
  assert.equal(disposed.followup.status, FOLLOWUP_STATUSES.DISPOSED);
  assert.deepEqual(disposed.followup.successorWorkOrder, {
    roomId: sm.sessionId,
    workOrderId: 'wo_b_1',
    linkedAt: disposed.followup.successorWorkOrder.linkedAt,
  });
});

test('AC2 strict pr_merged gate: completed, Draft, green CI, verified-only, and cross-repo PR are never treated as merged', async () => {
  const precond = normalizeFollowupSpec({
    precondition: { kind: 'pr_merged', prNumber: 42, repo: 'cloga/web-agent-hub' },
    nextGoal: 'Run post-merge release check',
  }, { boundRepo: 'cloga/web-agent-hub' }).precondition;

  // Draft PR -> false
  assert.equal(hasTrustedPrMergedEvidence({
    repo: 'cloga/web-agent-hub', prNumber: 42, merged: true, isDraft: true, state: 'merged', mergeCommitSha: 'abc1234',
  }, precond), false);

  // Open / CI green but not merged -> false
  assert.equal(hasTrustedPrMergedEvidence({
    repo: 'cloga/web-agent-hub', prNumber: 42, merged: false, isDraft: false, state: 'open', checksPassed: true,
  }, precond), false);

  // Wrong repo -> false
  assert.equal(hasTrustedPrMergedEvidence({
    repo: 'other/repo', prNumber: 42, merged: true, isDraft: false, state: 'merged', mergeCommitSha: 'abc1234',
  }, precond), false);

  // Wrong PR number -> false
  assert.equal(hasTrustedPrMergedEvidence({
    repo: 'cloga/web-agent-hub', prNumber: 99, merged: true, isDraft: false, state: 'merged', mergeCommitSha: 'abc1234',
  }, precond), false);

  // Missing mergeCommitSha and mergedAt -> false
  assert.equal(hasTrustedPrMergedEvidence({
    repo: 'cloga/web-agent-hub', prNumber: 42, merged: true, isDraft: false, state: 'merged',
  }, precond), false);

  // Valid same-repo non-draft merged PR with mergeCommitSha -> true
  assert.equal(hasTrustedPrMergedEvidence({
    repo: 'CLOGA/web-agent-hub', prNumber: 42, merged: true, isDraft: false, state: 'merged', mergeCommitSha: 'deadbeef1234',
  }, precond), true);

  // Trying to dispose with successor before trusted pr_merged evidence is rejected
  const { store, sm, order } = await seedFixture();
  await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    precondition: { kind: 'pr_merged', prNumber: 42 },
    nextGoal: 'Deploy after PR #42 merges',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
  });
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({
    patch: { status: 'completed', verificationStatus: 'verified', verifiedAt: new Date().toISOString() },
  }));
  await store.createWorkOrder(sm.sessionId, { workOrderId: 'wo_b_premature', configSnapshot: order.configSnapshot });
  const rejected = await disposeWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    disposition: 'dispatched_successor',
    successorWorkOrder: { roomId: sm.sessionId, workOrderId: 'wo_b_premature' },
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'FOLLOWUP_PRECONDITION_UNMET');
});

test('AC3: crash recovery, rollover successor following, received-undisposed bounded retry, and zero duplicate wakes', async () => {
  const { store, sm, order } = await seedFixture();
  const dispatched = [];

  await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    precondition: { kind: 'verified' },
    nextGoal: 'Launch B after A',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
  });

  // Simulate session rollover/compaction: sm_lead_1 archived -> sm_lead_2 is legal successor
  const sm2 = await store.createSession({
    sessionId: 'sm_lead_2',
    hostId: 'host_sm_2',
    memberId: 'owner',
    isSuperMaster: true,
    agentType: 'dsh',
    title: 'Super Master (Successor)',
  });
  await store.updateSession(sm.sessionId, {
    archivedAt: new Date().toISOString(),
    nextSessionId: sm2.sessionId,
  });

  const resolved = await resolveFollowupOwnerSession(store, await store.getWorkOrder(sm.sessionId, order.workOrderId));
  assert.equal(resolved.sessionId, sm2.sessionId);

  // Crash scenario: workOrder became verified, callback crashed before markFollowupWakePending!
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({
    patch: { status: 'completed', verificationStatus: 'verified', verifiedAt: new Date().toISOString() },
  }));

  const now0 = Date.now();
  const r1 = await reconcileWorkOrderFollowup({
    store,
    order: await store.getWorkOrder(sm.sessionId, order.workOrderId),
    nowMs: now0,
    dispatch: makeFakeDispatch(store, dispatched),
    authorizeRunner: async () => true,
    buildRunnerContext: makeRunnerContext(sm2),
  });
  assert.equal(r1.followupHook.status, FOLLOWUP_STATUSES.ENQUEUED);
  assert.equal(r1.followupHook.wakeSessionId, sm2.sessionId);
  assert.equal(dispatched.length, 1);

  // Duplicate reconcile within short window coalesces -> zero duplicate wake
  const rDup = await reconcileWorkOrderFollowup({
    store,
    order: r1,
    nowMs: now0 + 5000,
    dispatch: makeFakeDispatch(store, dispatched),
    authorizeRunner: async () => true,
    buildRunnerContext: makeRunnerContext(sm2),
  });
  assert.equal(dispatched.length, 1);
  assert.equal(rDup.followupHook.wakeAttempts, 1);

  // Super Master receives turn but forgets to dispose -> received (undisposed)
  await store.ackPendingTurn(sm2.hostId, r1.followupHook.wakeTurnId);
  await store.updateSession(sm2.sessionId, { superMasterActiveTurns: {} });
  const received = await reconcileFollowupTurnCompleted(
    store,
    { roomId: sm.sessionId, workOrderId: order.workOrderId, followupId: r1.followupHook.followupId },
    sm2.sessionId,
    r1.followupHook.wakeTurnId,
    { messageId: 'm_noop_1', role: 'assistant', status: 'completed' },
  );
  assert.equal(received.followupHook.status, FOLLOWUP_STATUSES.RECEIVED);

  // After 15 min missed-check window, reconciler re-wakes (attempt 2), then attempt 3, then exhausts -> BLOCKED
  let current = received;
  for (let attempt = 2; attempt <= MAX_FOLLOWUP_WAKE_ATTEMPTS; attempt += 1) {
    current = await reconcileWorkOrderFollowup({
      store,
      order: current,
      nowMs: now0 + attempt * (FOLLOWUP_MISSED_CHECK_MS + 1000),
      dispatch: makeFakeDispatch(store, dispatched),
      authorizeRunner: async () => true,
      buildRunnerContext: makeRunnerContext(sm2),
    });
    assert.equal(current.followupHook.status, FOLLOWUP_STATUSES.ENQUEUED);
    assert.equal(current.followupHook.wakeAttempts, attempt);
    await store.ackPendingTurn(sm2.hostId, current.followupHook.wakeTurnId);
    await store.updateSession(sm2.sessionId, { superMasterActiveTurns: {} });
    current = await reconcileFollowupTurnCompleted(
      store,
      { roomId: sm.sessionId, workOrderId: order.workOrderId, followupId: current.followupHook.followupId },
      sm2.sessionId,
      current.followupHook.wakeTurnId,
      { messageId: `m_noop_${attempt}`, role: 'assistant', status: 'completed' },
    );
  }
  const exhausted = await reconcileWorkOrderFollowup({
    store,
    order: current,
    nowMs: now0 + (MAX_FOLLOWUP_WAKE_ATTEMPTS + 1) * (FOLLOWUP_MISSED_CHECK_MS + 1000),
    dispatch: makeFakeDispatch(store, dispatched),
    authorizeRunner: async () => true,
    buildRunnerContext: makeRunnerContext(sm2),
  });
  assert.equal(exhausted.followupHook.status, FOLLOWUP_STATUSES.BLOCKED);
  assert.equal(dispatched.length, MAX_FOLLOWUP_WAKE_ATTEMPTS);
});

test('AC4: no double-wake with #33 leadTriage, ACL revocation blocks wake, and stopped order cancels hook', async () => {
  const { store, sm, order } = await seedFixture();
  const dispatched = [];

  await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    precondition: { kind: 'verified' },
    nextGoal: 'Launch B after A',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
  });

  // Case 1: #33 active triage -> follow-up must NOT wake parent Super Master
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({
    patch: { status: 'failed', triageState: LEAD_TRIAGE, verificationStatus: LEAD_TRIAGE },
  }));
  await reconcileWorkOrderFollowup({
    store,
    order: await store.getWorkOrder(sm.sessionId, order.workOrderId),
    nowMs: Date.now(),
    dispatch: makeFakeDispatch(store, dispatched),
    authorizeRunner: async () => true,
    buildRunnerContext: makeRunnerContext(sm),
  });
  assert.equal(dispatched.length, 0, 'Must not wake parent while #33 triage is active');

  // Case 2: #33 lead_triage_incomplete with active handback intent -> must NOT double-wake parent
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({
    patch: {
      triageState: '',
      verificationStatus: LEAD_TRIAGE_INCOMPLETE,
      triageAttempts: 1,
      triageParentHandbackAttempt: 0,
      triageParentHandbackLeaseUntil: 0,
    },
  }));
  await reconcileWorkOrderFollowup({
    store,
    order: await store.getWorkOrder(sm.sessionId, order.workOrderId),
    nowMs: Date.now(),
    dispatch: makeFakeDispatch(store, dispatched),
    authorizeRunner: async () => true,
    buildRunnerContext: makeRunnerContext(sm),
  });
  assert.equal(dispatched.length, 0, 'Must not double-wake while #33 parent handback is pending');

  // Case 3: ACL revoked -> wake is blocked, nothing dispatched
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({
    patch: { status: 'completed', verificationStatus: 'verified', verifiedAt: new Date().toISOString() },
  }));
  const aclBlocked = await reconcileWorkOrderFollowup({
    store,
    order: await store.getWorkOrder(sm.sessionId, order.workOrderId),
    nowMs: Date.now(),
    dispatch: makeFakeDispatch(store, dispatched),
    authorizeRunner: async () => false,
    buildRunnerContext: makeRunnerContext(sm),
  });
  assert.equal(dispatched.length, 0);
  assert.equal(aclBlocked.followupHook.status, FOLLOWUP_STATUSES.BLOCKED);
  assert.ok(summarizeFollowupHook(aclBlocked.followupHook).followupId);
});

test('AC1-AC4 HTTP E2E: API register/query/cancel/stop + verified wake + followupOf zero-duplicate successor + unregistered silence', async () => {
  const prevAuth = process.env.HUB_SESSION_SECRET;
  const prevMem = process.env.HUB_ALLOW_MEMORY_STORE;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_SESSION_SECRET = 'test-followup-secret-1234567890';
  process.env.HUB_ALLOW_MEMORY_STORE = '1';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', displayName: 'Owner', role: 'owner', workspaceKey: 'owner' },
  ]);
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    const token = signSessionToken('owner');
    const cookie = buildSessionCookie(token, { secure: false }).split(';')[0];
    const makeReq = (params, body = null) => ({
      params,
      headers: new Map([['cookie', cookie]]),
      query: new URLSearchParams(),
      json: async () => body ?? {},
    });

    const nowIso = new Date().toISOString();
    await store.upsertHost({
      hostId: 'host_sm',
      displayName: 'SM Host',
      adapterType: 'dsh',
      online: true,
      lastSeenAt: nowIso,
      capabilities: { github: true, scopedTools: true },
      workspaceTree: [{ workspaceId: 'ws_1', title: 'wah', path: '/tmp/wah', git: { repo: 'cloga/web-agent-hub', pushHealth: 'healthy', canCreatePr: true, canGitPush: true } }],
    });
    await store.upsertHost({
      hostId: 'host_worker',
      displayName: 'Worker Host',
      adapterType: 'copilot-cli',
      online: true,
      lastSeenAt: nowIso,
      capabilities: { github: true, sdkAvailable: true },
      workspaceTree: [{ workspaceId: 'ws_1', title: 'wah', path: '/tmp/wah', git: { repo: 'cloga/web-agent-hub', pushHealth: 'healthy', canCreatePr: true, canGitPush: true } }],
    });
    await store.saveSuperMasterPolicy('owner', { parallelVerification: true, verificationMode: 'light', delegationMode: 'strict' });
    const sm = await store.createSession({
      sessionId: 'sm_e2e',
      hostId: 'host_sm',
      memberId: 'owner',
      isSuperMaster: true,
      agentType: 'dsh',
      title: 'Super Master E2E',
    });

    // 1. Unregistered work order stays silent after verification (no followup wake enqueued)
    const plainRes = await handleCreateWorkOrder(makeReq({ sessionId: sm.sessionId }, {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/web-agent-hub',
      title: 'Plain Order',
      prompt: 'Do plain work',
      acceptanceCriteria: ['Unit tests pass cleanly'],
    }));
    assert.equal(plainRes.status, 201);
    const plainWoId = plainRes.jsonBody.workOrder.workOrderId;
    await store.mutateWorkOrder(sm.sessionId, plainWoId, () => ({
      patch: { status: 'completed', nodes: { host_worker: { hostId: 'host_worker', status: 'completed', resultPreview: 'ok' } } },
    }));
    const plainVerify = await handleVerifyWorkOrder(makeReq({ sessionId: sm.sessionId, workOrderId: plainWoId }, {
      verdict: 'verified',
      evidence: 'Verified commit abc1234 and tests green.',
    }));
    assert.equal(plainVerify.status, 200);
    assert.equal((await store.listPendingTurns('host_sm')).length, 0, 'Unregistered work order must remain silent');

    // 2. Dispatch work order A with inline followup registration
    const resA = await handleCreateWorkOrder(makeReq({ sessionId: sm.sessionId }, {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/web-agent-hub',
      title: 'Order A',
      prompt: 'Implement A',
      acceptanceCriteria: ['Order A tests pass cleanly'],
      followup: {
        precondition: { kind: 'verified' },
        nextGoal: 'Dispatch Order B once A is verified',
        dedupeKey: 'e2e-a-to-b',
      },
    }));
    assert.equal(resA.status, 201);
    const woAId = resA.jsonBody.workOrder.workOrderId;
    const fuId = resA.jsonBody.workOrder.followupHook.followupId;
    assert.equal(resA.jsonBody.workOrder.followupHook.status, FOLLOWUP_STATUSES.REGISTERED);

    // Query via GET /followup
    const getRes = await handleGetWorkOrderFollowup(makeReq({ sessionId: sm.sessionId, workOrderId: woAId }));
    assert.equal(getRes.status, 200);
    assert.equal(getRes.jsonBody.followup.followupId, fuId);

    // Verify A -> triggers durable pendingTurn wake on host_sm with zero new user message / browser closed
    await store.updateSession(sm.sessionId, { nativeContextNeedsCheckpoint: true });
    await store.mutateWorkOrder(sm.sessionId, woAId, () => ({
      patch: { status: 'completed', nodes: { host_worker: { hostId: 'host_worker', status: 'completed', resultPreview: 'A done' } } },
    }));
    const verifyA = await handleVerifyWorkOrder(makeReq({ sessionId: sm.sessionId, workOrderId: woAId }, {
      verdict: 'verified',
      evidence: 'Order A verified with commit deadbeef.',
    }));
    assert.equal(verifyA.status, 200);
    const pendingOnSm = await store.listPendingTurns('host_sm');
    assert.equal(pendingOnSm.length, 1, 'Verified A must enqueue real Super Master wake turn');
    assert.equal(pendingOnSm[0].envelope.payload.runnerEpoch, 2, 'The wake must use the recovered runner epoch');
    assert.equal((await store.getSession(sm.sessionId)).nativeContextNeedsCheckpoint, false);
    assert.equal(verifyA.jsonBody.workOrder.followupHook.status, FOLLOWUP_STATUSES.ENQUEUED);

    // Reconciler tick during active enqueue produces zero duplicate wakes
    await reconcileAllExpiredRoomBatches(store, Date.now() + 1000);
    assert.equal((await store.listPendingTurns('host_sm')).length, 1);

    // Super Master dispatches successor B with followupOf -> links & disposes A; duplicate call returns existing B (0 dupes)
    const resB1 = await handleCreateWorkOrder(makeReq({ sessionId: sm.sessionId }, {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/web-agent-hub',
      title: 'Order B',
      prompt: 'Run B after A',
      acceptanceCriteria: ['Order B tests pass cleanly'],
      followupOf: { roomId: sm.sessionId, workOrderId: woAId, followupId: fuId },
    }));
    assert.equal(resB1.status, 201);
    assert.deepEqual(resB1.jsonBody.followupDisposition, { followupId: fuId, status: FOLLOWUP_STATUSES.DISPOSED });
    const woBId = resB1.jsonBody.workOrder.workOrderId;

    const resB2 = await handleCreateWorkOrder(makeReq({ sessionId: sm.sessionId }, {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/web-agent-hub',
      title: 'Order B duplicate attempt',
      prompt: 'Run B after A again',
      acceptanceCriteria: ['Order B tests pass cleanly'],
      followupOf: { roomId: sm.sessionId, workOrderId: woAId, followupId: fuId },
    }));
    assert.equal(resB2.status, 200);
    assert.equal(resB2.jsonBody.deduplicated, true);
    assert.equal(resB2.jsonBody.workOrder.workOrderId, woBId);
    assert.deepEqual(resB2.jsonBody.followupDisposition, resB1.jsonBody.followupDisposition);

    const afterGetA = await handleGetWorkOrderFollowup(makeReq({ sessionId: sm.sessionId, workOrderId: woAId }));
    assert.equal(afterGetA.jsonBody.followup.status, FOLLOWUP_STATUSES.DISPOSED);
    assert.equal(afterGetA.jsonBody.followup.successorWorkOrder.workOrderId, woBId);

    // 3. Retroactive register on B + stop B -> cancels hook and never revives
    const retroReg = await handleUpsertWorkOrderFollowup(makeReq({ sessionId: sm.sessionId, workOrderId: woBId }, {
      precondition: { kind: 'verified' },
      nextGoal: 'Order C after B',
    }));
    assert.equal(retroReg.status, 201);
    const stopB = await handleStopWorkOrder(makeReq({ sessionId: sm.sessionId, workOrderId: woBId }, {}));
    assert.equal(stopB.status, 200);
    assert.equal(stopB.jsonBody.workOrder.followupHook.status, FOLLOWUP_STATUSES.CANCELLED);

    // Explicit DELETE cancel on already-cancelled hook is idempotent
    const delB = await handleCancelWorkOrderFollowup(makeReq({ sessionId: sm.sessionId, workOrderId: woBId }, { reason: 'cleanup' }));
    assert.equal(delB.status, 200);
    assert.equal(delB.jsonBody.followup.status, FOLLOWUP_STATUSES.CANCELLED);

    // 4. Rejected verdict (rework) must NOT prematurely wake Super Master as blocked_handback
    const resR = await handleCreateWorkOrder(makeReq({ sessionId: sm.sessionId }, {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/web-agent-hub',
      title: 'Order Rework',
      prompt: 'Implement R',
      acceptanceCriteria: ['Order R tests pass cleanly'],
      followup: { precondition: { kind: 'verified' }, nextGoal: 'Do next after R' },
    }));
    assert.equal(resR.status, 201);
    const woRId = resR.jsonBody.workOrder.workOrderId;
    const pendingBeforeReject = (await store.listPendingTurns('host_sm')).length;
    const rejRes = await handleVerifyWorkOrder(makeReq({ sessionId: sm.sessionId, workOrderId: woRId }, {
      verdict: 'rejected',
      evidence: 'Missing unit test coverage, needs rework.',
    }));
    assert.equal(rejRes.status, 200);
    assert.equal(rejRes.jsonBody.workOrder.followupHook.status, FOLLOWUP_STATUSES.REGISTERED);
    assert.equal((await store.listPendingTurns('host_sm')).length, pendingBeforeReject, 'Rejected verdict must not wake follow-up');

    // 5. Cross-repo followupOf is rejected (FOLLOWUP_REPO_MISMATCH) and terminal-without-successor rejects followupOf
    const crossRepo = await handleCreateWorkOrder(makeReq({ sessionId: sm.sessionId }, {
      targetHostId: 'host_worker',
      projectRepo: 'other/repo',
      title: 'Cross Repo B',
      prompt: 'Wrong repo',
      acceptanceCriteria: ['Should fail repo check'],
      followupOf: { roomId: sm.sessionId, workOrderId: woRId, followupId: resR.jsonBody.workOrder.followupHook.followupId },
    }));
    assert.equal(crossRepo.status, 403);
    assert.equal(crossRepo.jsonBody.code, 'FOLLOWUP_REPO_MISMATCH');

    // Dispose woRId as no_action -> subsequent followupOf must be rejected (409 FOLLOWUP_ALREADY_TERMINAL)
    const dispR = await handleUpsertWorkOrderFollowup(makeReq({ sessionId: sm.sessionId, workOrderId: woRId }, {
      action: 'dispose',
      disposition: 'no_action',
      note: 'No follow-up needed',
    }));
    assert.equal(dispR.status, 200);
    const afterNoAction = await handleCreateWorkOrder(makeReq({ sessionId: sm.sessionId }, {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/web-agent-hub',
      title: 'Orphan Attempt',
      prompt: 'Should reject',
      acceptanceCriteria: ['Should fail terminal check'],
      followupOf: { roomId: sm.sessionId, workOrderId: woRId, followupId: resR.jsonBody.workOrder.followupHook.followupId },
    }));
    assert.equal(afterNoAction.status, 409);
    assert.equal(afterNoAction.jsonBody.code, 'FOLLOWUP_ALREADY_TERMINAL');
  } finally {
    resetStoreForTest(null);
    if (prevAuth === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevAuth;
    if (prevMem === undefined) delete process.env.HUB_ALLOW_MEMORY_STORE;
    else process.env.HUB_ALLOW_MEMORY_STORE = prevMem;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
  }
});
