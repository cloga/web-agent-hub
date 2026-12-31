'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { signSessionToken } = require('../src/lib/auth');
const {
  DURABLE_EVENT_TYPES,
  ORCHESTRATION_ENGINES,
  getDurableWorkflowConfig,
  isDurableManagedWorkOrder,
  resolveWorkOrderOrchestration,
  verifySignedEventEnvelope,
} = require('../src/lib/durableWorkflowBridge');
const {
  emitWorkOrderCreatedLifecycle,
  handleWorkOrderFallbackLegacy,
  stampWorkOrderOrchestration,
} = require('../src/lib/durableWorkOrderCutover');
const {
  collectDuePriorityCandidates,
  reconcileInconclusiveWorkOrder,
  reconcileSlaOverdueWorkOrder,
} = require('../src/lib/dueWorkOrderSweep/reconcile');
const {
  reconcileMergeReceipt,
  reconcileRunningMergedOrder,
  runningMergeScope,
} = require('../src/lib/workOrderMergeReconciliation');
const { createRoomBatchReconciler } = require('../src/lib/roomBatchReconciler');

const TEST_SECRET = 'durable-cutover-test-secret-v1';
const AUTH_SECRET = 'test-session-secret-0123456789abcdef';

function makeAuthEnv(extra = {}) {
  return {
    HUB_SESSION_SECRET: AUTH_SECRET,
    HUB_OWNER_ID: 'owner-1',
    HUB_MEMBERS_JSON: JSON.stringify([
      { memberId: 'owner-1', displayName: 'Owner', role: 'owner' },
      { memberId: 'member-2', displayName: 'Member', role: 'member' },
    ]),
    ...extra,
  };
}

function makeAuthRequest({ roomId = 'room-1', workOrderId = 'wo-1', memberId = 'owner-1', body = {}, env }) {
  const token = memberId ? signSessionToken(memberId, env) : '';
  return {
    params: { roomId, workOrderId },
    headers: {
      get(name) {
        if (String(name).toLowerCase() === 'cookie' && token) {
          return `hub_session=${token}`;
        }
        return '';
      },
    },
    async json() {
      return body;
    },
  };
}

function createMemoryOrderStore(initialOrder) {
  let current = initialOrder ? structuredClone(initialOrder) : null;
  let mutateCalls = 0;
  return {
    get mutateCalls() {
      return mutateCalls;
    },
    get current() {
      return current;
    },
    async getWorkOrder(roomId, workOrderId) {
      if (!current || current.roomId !== roomId || current.workOrderId !== workOrderId) return null;
      return structuredClone(current);
    },
    async mutateWorkOrder(roomId, workOrderId, mutator) {
      mutateCalls += 1;
      if (!current || current.roomId !== roomId || current.workOrderId !== workOrderId) {
        return { workOrder: null, result: null };
      }
      const outcome = await mutator(structuredClone(current));
      if (!outcome || outcome.abort) {
        return { workOrder: structuredClone(current), result: outcome?.result };
      }
      current = { ...current, ...(outcome.patch || {}) };
      return { workOrder: structuredClone(current), result: outcome.result };
    },
  };
}

test('resolveWorkOrderOrchestration handles off, shadow, canary (repo & room), on, and excludes 1:1 direct chat', () => {
  const off = resolveWorkOrderOrchestration({
    roomId: 'room-1',
    workOrderId: 'wo-1',
    repo: 'cloga/web-agent-hub',
    env: {},
  });
  assert.equal(off.orchestrationEngine, ORCHESTRATION_ENGINES.LEGACY_SWEEP);
  assert.equal(off.durableInstanceId, '');
  assert.equal(off.durableShadowMode, false);
  assert.equal(off.shouldEmit, false);

  const shadow = resolveWorkOrderOrchestration({
    roomId: 'room-1',
    workOrderId: 'wo-1',
    repo: 'cloga/web-agent-hub',
    env: { HUB_DURABLE_WORKFLOW_MODE: 'shadow' },
  });
  assert.equal(shadow.orchestrationEngine, ORCHESTRATION_ENGINES.LEGACY_SWEEP);
  assert.equal(shadow.durableInstanceId, 'wo:room-1:wo-1');
  assert.equal(shadow.durableShadowMode, true);
  assert.equal(shadow.shouldEmit, true);

  const canaryRepoEnv = {
    HUB_DURABLE_WORKFLOW_MODE: 'canary',
    HUB_DURABLE_WORKFLOW_CANARY_REPOS: 'Cloga/Web-Agent-Hub, octo/demo',
    HUB_DURABLE_WORKFLOW_CANARY_ROOMS: 'room-canary',
  };
  const cfg = getDurableWorkflowConfig(canaryRepoEnv);
  assert.deepEqual(cfg.canaryRepos, ['cloga/web-agent-hub', 'octo/demo']);
  assert.deepEqual(cfg.canaryRooms, ['room-canary']);

  const canaryMatchedByRepo = resolveWorkOrderOrchestration({
    roomId: 'room-other',
    workOrderId: 'wo-2',
    repo: 'cloga/web-agent-hub',
    env: canaryRepoEnv,
  });
  assert.equal(canaryMatchedByRepo.orchestrationEngine, ORCHESTRATION_ENGINES.DURABLE_V1);
  assert.equal(canaryMatchedByRepo.durableInstanceId, 'wo:room-other:wo-2');
  assert.equal(canaryMatchedByRepo.durableShadowMode, false);
  assert.equal(canaryMatchedByRepo.shouldEmit, true);

  const canaryMatchedByRoom = resolveWorkOrderOrchestration({
    roomId: 'room-canary',
    workOrderId: 'wo-3',
    repo: 'other/repo',
    env: canaryRepoEnv,
  });
  assert.equal(canaryMatchedByRoom.orchestrationEngine, ORCHESTRATION_ENGINES.DURABLE_V1);
  assert.equal(canaryMatchedByRoom.shouldEmit, true);

  const canaryUnmatched = resolveWorkOrderOrchestration({
    roomId: 'room-other',
    workOrderId: 'wo-4',
    repo: 'other/repo',
    env: canaryRepoEnv,
  });
  assert.equal(canaryUnmatched.orchestrationEngine, ORCHESTRATION_ENGINES.LEGACY_SWEEP);
  assert.equal(canaryUnmatched.durableInstanceId, '');
  assert.equal(canaryUnmatched.shouldEmit, false);

  // RFC alias env vars also work
  const canaryAlias = resolveWorkOrderOrchestration({
    roomId: 'room-alias',
    workOrderId: 'wo-5',
    env: {
      HUB_DURABLE_WORKFLOW_MODE: 'canary',
      HUB_DURABLE_CANARY_ROOMS: 'room-alias',
    },
  });
  assert.equal(canaryAlias.orchestrationEngine, ORCHESTRATION_ENGINES.DURABLE_V1);

  // Mode = on routes all non-direct work orders to durable_v1
  const on = resolveWorkOrderOrchestration({
    roomId: 'room-any',
    workOrderId: 'wo-6',
    env: { HUB_DURABLE_WORKFLOW_MODE: 'on' },
  });
  assert.equal(on.orchestrationEngine, ORCHESTRATION_ENGINES.DURABLE_V1);
  assert.equal(on.durableShadowMode, false);
  assert.equal(on.shouldEmit, true);

  // 1:1 direct chat is always excluded even when mode=on
  const direct = resolveWorkOrderOrchestration({
    roomId: 'direct-1',
    workOrderId: 'wo-7',
    sessionType: 'direct',
    env: { HUB_DURABLE_WORKFLOW_MODE: 'on' },
  });
  assert.equal(direct.orchestrationEngine, ORCHESTRATION_ENGINES.LEGACY_SWEEP);
  assert.equal(direct.shouldEmit, false);
  assert.equal(direct.reason, 'direct_chat_excluded');
});

test('stampWorkOrderOrchestration and emitWorkOrderCreatedLifecycle respect canary scope and fail-open non-blocking delivery', async () => {
  const sent = [];
  const env = {
    HUB_DURABLE_WORKFLOW_MODE: 'canary',
    HUB_DURABLE_WORKFLOW_CANARY_REPOS: 'cloga/web-agent-hub',
    HUB_DURABLE_BRIDGE_SECRET: TEST_SECRET,
  };

  const canaryOrder = stampWorkOrderOrchestration({
    roomId: 'room-1',
    workOrderId: 'wo-canary',
    status: 'running',
    batchAttempt: 1,
    configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
  }, { env });
  assert.equal(canaryOrder.orchestrationEngine, ORCHESTRATION_ENGINES.DURABLE_V1);
  assert.equal(canaryOrder.durableInstanceId, 'wo:room-1:wo-canary');
  assert.equal(canaryOrder.durableShadowMode, false);
  assert.equal(isDurableManagedWorkOrder(canaryOrder), true);

  const scheduledCanary = emitWorkOrderCreatedLifecycle(canaryOrder, {
    env,
    queueSender: async (item) => sent.push(item),
  });
  assert.equal(scheduledCanary.scheduled, true);
  const outcome = await scheduledCanary.promise;
  assert.equal(outcome.emitted, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].envelope.eventType, DURABLE_EVENT_TYPES.WORK_ORDER_CREATED);
  assert.equal(sent[0].envelope.shadowMode, false);
  assert.equal(sent[0].envelope.payload.orchestrationEngine, ORCHESTRATION_ENGINES.DURABLE_V1);

  const nonCanaryOrder = stampWorkOrderOrchestration({
    roomId: 'room-1',
    workOrderId: 'wo-legacy',
    status: 'running',
    configSnapshot: { projectRepo: { repo: 'other/repo' } },
  }, { env });
  assert.equal(nonCanaryOrder.orchestrationEngine, ORCHESTRATION_ENGINES.LEGACY_SWEEP);
  assert.equal(isDurableManagedWorkOrder(nonCanaryOrder), false);

  const skippedNonCanary = emitWorkOrderCreatedLifecycle(nonCanaryOrder, {
    env,
    queueSender: async (item) => sent.push(item),
  });
  assert.equal(skippedNonCanary.scheduled, false);
  assert.equal(skippedNonCanary.skippedReason, 'canary_not_matched');
  assert.equal(sent.length, 1);
});

test('anti-split-brain guard: roomBatchReconciler skips durable_v1 orders and still processes legacy_sweep & shadow orders', async () => {
  const reconciledIds = [];
  const durableOrder = {
    roomId: 'room-1',
    workOrderId: 'wo-durable',
    status: 'running',
    orchestrationEngine: ORCHESTRATION_ENGINES.DURABLE_V1,
    durableShadowMode: false,
    createdAt: '2026-12-21T07:00:00.000Z',
    updatedAt: '2026-12-21T07:00:00.000Z',
    nodes: { h1: { status: 'running', startedAt: '2026-12-21T07:00:00.000Z' } },
  };
  const shadowOrder = {
    ...durableOrder,
    workOrderId: 'wo-shadow',
    orchestrationEngine: ORCHESTRATION_ENGINES.DURABLE_V1,
    durableShadowMode: true,
  };
  const legacyOrder = {
    ...durableOrder,
    workOrderId: 'wo-legacy',
    orchestrationEngine: ORCHESTRATION_ENGINES.LEGACY_SWEEP,
    durableShadowMode: false,
  };

  const room = { sessionId: 'room-1', kind: 'room', memberId: 'owner-1' };
  const store = {
    async listSessions() { return [room]; },
    async listSessionsForMember() { return [room]; },
    async listHosts() { return []; },
    async listAgentNodes() { return []; },
    async listWorkOrders() { return [durableOrder, shadowOrder, legacyOrder]; },
    async listWorkOrdersPage() { return { orders: [durableOrder, shadowOrder, legacyOrder], hasMore: false, lastId: 'wo-legacy' }; },
    async getSession() { return room; },
    async updateSession() { return room; },
    async mutateSession() { return { session: room, result: null }; },
  };

  const reconciler = createRoomBatchReconciler({
    getStore: () => store,
    loadNodeAndHostMaps: async () => ({ hostMap: new Map(), nodeMap: new Map() }),
    reconcileWorkOrderLiveness: async (_store, _roomId, wo) => {
      reconciledIds.push(wo.workOrderId);
      return wo;
    },
    reconcileWorkOrderTimeout: async (_store, _roomId, wo) => wo,
    triggerSuperMasterWorkOrderVerification: async () => ({}),
    reconcileFollowup: async () => {},
  });

  await reconciler.reconcileAllExpiredRoomBatches(store, Date.parse('2026-12-21T08:00:00.000Z'), {
    allowEmptyCursor: true,
  });

  assert.equal(reconciledIds.includes('wo-durable'), false);
  assert.equal(reconciledIds.includes('wo-shadow'), true);
  assert.equal(reconciledIds.includes('wo-legacy'), true);
});

test('anti-split-brain guard: roomBatchReconciler skips durable_v1 in processHandoff and neither mutates closed human boundary nor consumes regularActiveBudget', async () => {
  const reconciledIds = [];
  const handoffTouchedIds = [];
  let mutateCalls = 0;

  const durableOrder = {
    roomId: 'room-1',
    workOrderId: 'wo-001-durable',
    status: 'completed',
    orchestrationEngine: ORCHESTRATION_ENGINES.DURABLE_V1,
    durableShadowMode: false,
    verificationStatus: 'lead_triage',
    triageState: 'lead_triage',
    humanApprovalStatus: 'pending',
    stoppedAt: '2026-12-21T07:30:00.000Z',
    createdAt: '2026-12-21T07:00:00.000Z',
    updatedAt: '2026-12-21T07:30:00.000Z',
    nodes: { h1: { status: 'completed', completedAt: '2026-12-21T07:30:00.000Z' } },
  };
  const durableRunning = {
    roomId: 'room-1',
    workOrderId: 'wo-002-durable-running',
    status: 'running',
    orchestrationEngine: ORCHESTRATION_ENGINES.DURABLE_V1,
    durableShadowMode: false,
    createdAt: '2026-12-21T07:00:00.000Z',
    updatedAt: '2026-12-21T07:00:00.000Z',
    nodes: { h1: { status: 'running', startedAt: '2026-12-21T07:00:00.000Z' } },
  };
  const legacyOrder = {
    roomId: 'room-1',
    workOrderId: 'wo-003-legacy',
    status: 'running',
    orchestrationEngine: ORCHESTRATION_ENGINES.LEGACY_SWEEP,
    durableShadowMode: false,
    createdAt: '2026-12-21T07:00:00.000Z',
    updatedAt: '2026-12-21T07:00:00.000Z',
    nodes: { h1: { status: 'running', startedAt: '2026-12-21T07:00:00.000Z' } },
  };

  const room = {
    sessionId: 'room-1',
    kind: 'room',
    memberId: 'owner-1',
    dueSweep: { lastHandoffSweepAt: '2026-12-21T07:00:00.000Z' },
  };
  const orders = [durableOrder, durableRunning, legacyOrder];
  const store = {
    async listSessions() { return [room]; },
    async listSessionsForMember() { return [room]; },
    async listHosts() { return []; },
    async listAgentNodes() { return []; },
    async listWorkOrders() { return orders; },
    async getSession() { return room; },
    async updateSession() { return room; },
    async mutateSession() { return { session: room, result: null }; },
    async mutateWorkOrder(_roomId, workOrderId) {
      mutateCalls += 1;
      handoffTouchedIds.push(workOrderId);
      return { workOrder: orders.find((o) => o.workOrderId === workOrderId), result: null };
    },
  };

  const reconciler = createRoomBatchReconciler({
    getStore: () => store,
    loadNodeAndHostMaps: async () => ({ hostMap: new Map(), nodeMap: new Map() }),
    reconcileWorkOrderLiveness: async (_store, _roomId, wo) => {
      reconciledIds.push(wo.workOrderId);
      return wo;
    },
    reconcileWorkOrderTimeout: async (_store, _roomId, wo) => wo,
    triggerSuperMasterWorkOrderVerification: async (_store, _roomId, wo) => {
      handoffTouchedIds.push(wo.workOrderId);
      return {};
    },
    wakeTriage: async (_store, wo) => {
      handoffTouchedIds.push(wo.workOrderId);
    },
    reconcileFollowup: async () => {},
  });

  await reconciler.reconcileAllExpiredRoomBatches(store, Date.parse('2026-12-21T08:00:00.000Z'), {
    allowEmptyCursor: true,
    dueSweep: { regularActiveBudget: 1 },
  });

  assert.equal(mutateCalls, 0);
  assert.deepEqual(handoffTouchedIds, []);
  // Even with regularActiveBudget=1, skipped durable_v1 orders must not starve wo-003-legacy
  assert.deepEqual(reconciledIds, ['wo-003-legacy']);
});

test('anti-split-brain guard: dueWorkOrderSweep/reconcile skips durable_v1 orders across discovery, inconclusive, and SLA reconciliation', async () => {
  const nowMs = Date.parse('2026-12-21T08:00:00.000Z');
  const durableOrder = {
    roomId: 'room-1',
    workOrderId: 'wo-durable-p0',
    status: 'running',
    priority: 'P0',
    orchestrationEngine: ORCHESTRATION_ENGINES.DURABLE_V1,
    durableShadowMode: false,
    createdAt: '2026-12-21T06:00:00.000Z',
    updatedAt: '2026-12-21T06:00:00.000Z',
    slaDueAt: '2026-12-21T07:00:00.000Z',
    nodes: { h1: { status: 'running', startedAt: '2026-12-21T06:00:00.000Z', execSessionId: 's1', turnId: 't1' } },
  };
  const legacyOrder = {
    ...durableOrder,
    workOrderId: 'wo-legacy-p0',
    orchestrationEngine: ORCHESTRATION_ENGINES.LEGACY_SWEEP,
  };

  const orderStore = createMemoryOrderStore(durableOrder);
  const incRes = await reconcileInconclusiveWorkOrder({
    store: orderStore,
    room: { sessionId: 'room-1', memberId: 'owner-1' },
    order: durableOrder,
    hostMap: new Map(),
    isHostOnline: () => false,
    nowMs,
  });
  assert.equal(incRes.changed, false);
  assert.equal(incRes.verdict, 'closed');
  assert.equal(orderStore.mutateCalls, 0);

  const slaRes = await reconcileSlaOverdueWorkOrder({
    store: orderStore,
    room: { sessionId: 'room-1', memberId: 'owner-1' },
    order: durableOrder,
    hostMap: new Map(),
    isHostOnline: () => false,
    nowMs,
  });
  assert.equal(slaRes.created, false);
  assert.equal(slaRes.mode, 'none');
  assert.equal(orderStore.mutateCalls, 0);

  const discovery = await collectDuePriorityCandidates({
    store: {
      async listWorkOrders() {
        return [durableOrder, legacyOrder];
      },
    },
    room: { sessionId: 'room-1', memberId: 'owner-1' },
    nowMs,
    hostMap: new Map(),
    isHostOnline: () => false,
  });
  const discoveredIds = discovery.dueCandidates.map((entry) => entry.order.workOrderId);
  assert.equal(discoveredIds.includes('wo-durable-p0'), false);
  assert.equal(discoveredIds.includes('wo-legacy-p0'), true);
});

test('anti-split-brain guard: workOrderMergeReconciliation skips durable_v1 orders and processes legacy_sweep orders', async () => {
  const nowMs = Date.parse('2026-12-21T08:00:00.000Z');
  const durableMergeOrder = {
    roomId: 'room-1',
    workOrderId: 'wo-merge-durable',
    status: 'running',
    orchestrationEngine: ORCHESTRATION_ENGINES.DURABLE_V1,
    durableShadowMode: false,
    createdAt: '2026-12-21T07:00:00.000Z',
    projectRepo: { repo: 'cloga/web-agent-hub' },
    nodes: { h1: { status: 'running', execSessionId: 's1', turnId: 't1', startedAt: '2026-12-21T07:00:00.000Z' } },
    mergeState: {
      status: 'merging',
      repo: 'cloga/web-agent-hub',
      prNumber: 99,
      headSha: 'a'.repeat(40),
      dispatchedAt: '2026-12-21T07:00:00.000Z',
      leaseUntil: '2026-12-21T07:05:00.000Z',
    },
  };

  const store = createMemoryOrderStore(durableMergeOrder);
  const receiptResult = await reconcileMergeReceipt({ store, order: durableMergeOrder, nowMs });
  assert.equal(receiptResult, durableMergeOrder);
  assert.equal(store.mutateCalls, 0);

  assert.equal(runningMergeScope({ ...durableMergeOrder, mergeState: null }, nowMs), null);
  const runningResult = await reconcileRunningMergedOrder({
    store,
    order: { ...durableMergeOrder, mergeState: null },
    reader: { readMergeReceipt: () => { throw new Error('must not be called'); } },
    nowMs,
    openNumbers: new Set(),
    ownsLease: async () => true,
  });
  assert.equal(runningResult, null);

  // Flipping to legacy_sweep immediately re-enables runningMergeScope
  const legacyCandidate = {
    ...durableMergeOrder,
    orchestrationEngine: ORCHESTRATION_ENGINES.LEGACY_SWEEP,
    mergeState: null,
  };
  const scope = runningMergeScope(legacyCandidate, nowMs);
  assert.ok(scope);
  assert.equal(scope.repo, 'cloga/web-agent-hub');
});

test('fallback-legacy endpoint enforces owner auth, flips durable_v1 to legacy_sweep, emits StopOrSupersede even when mode=off, and is idempotent', async () => {
  const env = makeAuthEnv({
    HUB_DURABLE_WORKFLOW_MODE: 'off',
    HUB_DURABLE_BRIDGE_SECRET: TEST_SECRET,
  });
  const nowMs = Date.parse('2026-12-21T09:00:00.000Z');
  const initialOrder = {
    roomId: 'room-1',
    workOrderId: 'wo-rb-1',
    status: 'running',
    orchestrationEngine: ORCHESTRATION_ENGINES.DURABLE_V1,
    durableInstanceId: 'wo:room-1:wo-rb-1',
    durableShadowMode: false,
    configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
    createdAt: '2026-12-21T08:00:00.000Z',
    updatedAt: '2026-12-21T08:00:00.000Z',
    nodes: { h1: { status: 'running', execSessionId: 's1', turnId: 't1', startedAt: '2026-12-21T08:00:00.000Z' } },
  };
  const store = createMemoryOrderStore(initialOrder);

  // 1. Unauthenticated -> 401
  const unauth = await handleWorkOrderFallbackLegacy(
    makeAuthRequest({ memberId: '', env }),
    { store, env, nowMs },
  );
  assert.equal(unauth.status, 401);

  // 2. Non-owner -> 403
  const nonOwner = await handleWorkOrderFallbackLegacy(
    makeAuthRequest({ memberId: 'member-2', env }),
    { store, env, nowMs },
  );
  assert.equal(nonOwner.status, 403);

  // 3. Missing work order -> 404
  const notFound = await handleWorkOrderFallbackLegacy(
    makeAuthRequest({ workOrderId: 'wo-missing', env }),
    { store, env, nowMs },
  );
  assert.equal(notFound.status, 404);

  // 4. Owner rollback -> flips to legacy_sweep & emits signed StopOrSupersede(terminate: true) even while mode=off
  const sent = [];
  const res = await handleWorkOrderFallbackLegacy(
    makeAuthRequest({ workOrderId: 'wo-rb-1', body: { reason: 'drill_rollback' }, env }),
    {
      store,
      env,
      nowMs,
      queueSender: async (item) => sent.push(item),
    },
  );
  assert.equal(res.status, 200);
  assert.equal(res.jsonBody.ok, true);
  assert.equal(res.jsonBody.flipped, true);
  assert.equal(res.jsonBody.alreadyLegacy, false);
  assert.equal(res.jsonBody.orchestrationEngine, ORCHESTRATION_ENGINES.LEGACY_SWEEP);
  assert.equal(res.jsonBody.terminateSignal.emitted, true);
  assert.equal(store.current.orchestrationEngine, ORCHESTRATION_ENGINES.LEGACY_SWEEP);
  assert.equal(store.current.durableFallbackBy, 'owner-1');
  assert.equal(store.current.durableFallbackReason, 'drill_rollback');
  assert.equal(isDurableManagedWorkOrder(store.current), false);

  assert.equal(sent.length, 1);
  assert.equal(sent[0].envelope.eventType, DURABLE_EVENT_TYPES.STOP_OR_SUPERSEDE);
  assert.equal(sent[0].envelope.payload.terminate, true);
  assert.equal(sent[0].envelope.payload.action, 'fallback_legacy');
  assert.equal(verifySignedEventEnvelope(sent[0].envelope, { secret: TEST_SECRET, nowMs }).valid, true);

  // 5. Idempotent second call -> alreadyLegacy: true, flipped: false
  const second = await handleWorkOrderFallbackLegacy(
    makeAuthRequest({ workOrderId: 'wo-rb-1', env }),
    {
      store,
      env,
      nowMs,
      queueSender: async (item) => sent.push(item),
    },
  );
  assert.equal(second.status, 200);
  assert.equal(second.jsonBody.flipped, false);
  assert.equal(second.jsonBody.alreadyLegacy, true);

  // 6. Fail-open when queue sender throws: rollback still flips Table Storage row and returns 200
  const store2 = createMemoryOrderStore(initialOrder);
  const failOpen = await handleWorkOrderFallbackLegacy(
    makeAuthRequest({ workOrderId: 'wo-rb-1', env }),
    {
      store: store2,
      env,
      nowMs,
      queueSender: async () => { throw new Error('queue down'); },
    },
  );
  assert.equal(failOpen.status, 200);
  assert.equal(failOpen.jsonBody.flipped, true);
  assert.equal(failOpen.jsonBody.terminateSignal.emitted, false);
  assert.equal(failOpen.jsonBody.terminateSignal.skippedReason, 'enqueue_failed');
  assert.equal(store2.current.orchestrationEngine, ORCHESTRATION_ENGINES.LEGACY_SWEEP);
});

test('roomBatchReconciler flushes wake_pending follow-up hooks on durable_v1 orders without running lifecycle reconciliation or registered hooks', async () => {
  const lifecycleReconciled = [];
  const flushedIds = [];
  const nowMs = Date.parse('2026-12-27T12:00:00.000Z');
  const durableWakePending = {
    roomId: 'sm-1',
    workOrderId: 'wo-001-durable-wake',
    status: 'completed',
    verificationStatus: 'verified',
    orchestrationEngine: ORCHESTRATION_ENGINES.DURABLE_V1,
    durableShadowMode: false,
    createdAt: '2026-12-27T11:40:00.000Z',
    updatedAt: '2026-12-27T11:52:40.000Z',
    followupHook: {
      followupId: 'fu-1',
      status: 'wake_pending',
      wakeOnTerminal: true,
      preconditionSatisfied: true,
      ownerMemberId: 'owner-1',
      ownerSuperMasterSessionId: 'sm-1',
      wakeQueuedAtMs: nowMs - 120_000,
      wakeAttempts: 0,
    },
  };
  const durableRegistered = {
    ...durableWakePending,
    workOrderId: 'wo-002-durable-registered',
    status: 'running',
    verificationStatus: 'pending_delivery',
    followupHook: { ...durableWakePending.followupHook, followupId: 'fu-2', status: 'registered' },
  };
  const durableStopped = {
    ...durableWakePending,
    workOrderId: 'wo-003-durable-stopped',
    stoppedAt: '2026-12-27T11:55:00.000Z',
    followupHook: { ...durableWakePending.followupHook, followupId: 'fu-3', status: 'wake_pending' },
  };

  const orders = [durableWakePending, durableRegistered, durableStopped];
  const orderMap = new Map(orders.map((o) => [o.workOrderId, o]));
  const room = { sessionId: 'sm-1', isSuperMaster: true, memberId: 'owner-1' };
  const store = {
    async listSessions() { return [room]; },
    async listSessionsForMember() { return [room]; },
    async listHosts() { return []; },
    async listAgentNodes() { return []; },
    async listWorkOrders() { return orders; },
    async listWorkOrdersPage() { return { orders, hasMore: false, lastId: 'wo-003-durable-stopped' }; },
    async getWorkOrder(_roomId, wid) { return orderMap.get(wid) || null; },
    async getSession() { return room; },
    async updateSession() { return room; },
    async mutateSession() { return { session: room, result: null }; },
  };

  const reconciler = createRoomBatchReconciler({
    getStore: () => store,
    loadNodeAndHostMaps: async () => ({ hostMap: new Map(), nodeMap: new Map() }),
    reconcileWorkOrderLiveness: async (_store, _roomId, wo) => {
      lifecycleReconciled.push(wo.workOrderId);
      return wo;
    },
    reconcileWorkOrderTimeout: async (_store, _roomId, wo) => wo,
    triggerSuperMasterWorkOrderVerification: async (_store, _roomId, wo) => {
      lifecycleReconciled.push(wo.workOrderId);
      return {};
    },
    flushFollowupBatches: async (_store, batchOrders) => {
      flushedIds.push(...batchOrders.map((o) => o.workOrderId));
      return { dispatchedBatches: 1, dispatchedItems: batchOrders.length };
    },
    detectMissedFollowups: async () => ({ scanned: 0, redelivered: 0, exhausted: 0 }),
  });

  await reconciler.reconcileAllExpiredRoomBatches(store, nowMs, { allowEmptyCursor: true });

  assert.deepEqual(lifecycleReconciled, []);
  assert.deepEqual(flushedIds, ['wo-001-durable-wake']);
});

test('roomBatchReconciler and dueWorkOrderSweep execute verificationBaseRetry on durable_v1 orders without leaking regular lifecycle sweeps (#1419)', async () => {
  const { createRoomBatchReconciler } = require('../src/lib/roomBatchReconciler');
  const { collectDuePriorityCandidates } = require('../src/lib/dueWorkOrderSweep/reconcile');
  const nowMs = Date.now();
  const room = { sessionId: 'room-durable-base-retry', kind: 'room', memberId: 'owner-1', isSuperMaster: true };
  const orders = [
    {
      workOrderId: 'wo-001-durable-base-retry',
      roomId: room.sessionId,
      orchestrationEngine: 'durable_v1',
      durableShadowMode: false,
      ownerKind: 'super_master',
      dispatchedBySuperMasterSessionId: room.sessionId,
      status: 'completed',
      verificationStatus: 'pending_verification',
      verificationBaseRetry: {
        forceFull: true,
        scopeChanged: false,
        notBefore: nowMs - 60_000,
        previousBase: { repo: 'cloga/web-agent-hub', prNumber: 1376, ref: 'main', sha: 'a'.repeat(40), mergeBaseSha: 'a'.repeat(40) },
      },
      escalationMeta: { blockerCategory: 'l3_human_approval' },
      createdAt: new Date(nowMs - 3600_000).toISOString(),
      updatedAt: new Date(nowMs - 60_000).toISOString(),
      nodes: { 'host-1': { status: 'completed', completedAt: new Date(nowMs - 300_000).toISOString() } },
    },
    {
      workOrderId: 'wo-002-durable-running',
      roomId: room.sessionId,
      orchestrationEngine: 'durable_v1',
      durableShadowMode: false,
      ownerKind: 'super_master',
      dispatchedBySuperMasterSessionId: room.sessionId,
      status: 'running',
      verificationStatus: '',
      createdAt: new Date(nowMs - 120_000).toISOString(),
      updatedAt: new Date(nowMs - 120_000).toISOString(),
      nodes: { 'host-1': { status: 'running', startedAt: new Date(nowMs - 120_000).toISOString() } },
    },
  ];
  const orderMap = new Map(orders.map((o) => [o.workOrderId, o]));
  const store = {
    async listSessions() { return [room]; },
    async listSessionsForMember() { return [room]; },
    async listHosts() { return []; },
    async listAgentNodes() { return []; },
    async listWorkOrders() { return orders; },
    async listWorkOrdersPage() { return { orders, hasMore: false, lastId: 'wo-002-durable-running' }; },
    async getWorkOrder(_roomId, wid) { return orderMap.get(wid) || null; },
    async getSession() { return room; },
    async updateSession() { return room; },
    async mutateSession() { return { session: room, result: null }; },
  };

  // 1. Discovery includes durable_v1 verificationBaseRetry as due while still excluding durable_v1 running orders
  const discovery = await collectDuePriorityCandidates({
    store,
    room,
    nowMs,
    hostMap: new Map(),
    isHostOnline: () => true,
  });
  assert.deepEqual(discovery.dueCandidates.map((item) => item.order.workOrderId), ['wo-001-durable-base-retry']);

  // 2. Reconciler triggers verification only for the baseRetry order, never liveness for durable_v1 running
  const livenessCalls = [];
  const baseRetryTriggers = [];
  const reconciler = createRoomBatchReconciler({
    getStore: () => store,
    loadNodeAndHostMaps: async () => ({ hostMap: new Map(), nodeMap: new Map() }),
    reconcileWorkOrderLiveness: async (_store, _roomId, wo) => {
      livenessCalls.push(wo.workOrderId);
      return wo;
    },
    reconcileWorkOrderTimeout: async (_store, _roomId, wo) => wo,
    triggerSuperMasterWorkOrderVerification: async (_store, _roomId, wo) => {
      baseRetryTriggers.push(wo.workOrderId);
      return { workOrder: { ...wo, verificationStatus: 'verifying', verificationBaseRetry: null } };
    },
    detectMissedFollowups: async () => ({ scanned: 0, redelivered: 0, exhausted: 0 }),
  });

  await reconciler.reconcileAllExpiredRoomBatches(store, nowMs, { allowEmptyCursor: true });
  assert.deepEqual(baseRetryTriggers, ['wo-001-durable-base-retry']);
  assert.deepEqual(livenessCalls, []);

  // 3. P1-1 regression: durable_v1 baseRetry must NEVER flush a registered follow-up hook, and flushes wake_pending at most once
  const flushedHooks = [];
  const hookedOrders = [
    {
      ...orders[0],
      workOrderId: 'wo-dur-reg-hook',
      followupHook: { followupId: 'fu-reg', status: 'registered', precondition: { kind: 'terminal' } },
    },
    {
      ...orders[0],
      workOrderId: 'wo-dur-wake-hook',
      followupHook: { followupId: 'fu-wake', status: 'wake_pending', precondition: { kind: 'terminal' } },
    },
  ];
  const hookedMap = new Map(hookedOrders.map((o) => [o.workOrderId, o]));
  const hookedStore = {
    ...store,
    async listWorkOrders() { return hookedOrders; },
    async listWorkOrdersPage() { return { orders: hookedOrders, hasMore: false, lastId: 'wo-dur-wake-hook' }; },
    async getWorkOrder(_r, wid) { return hookedMap.get(wid) || null; },
  };
  const hookedReconciler = createRoomBatchReconciler({
    getStore: () => hookedStore,
    loadNodeAndHostMaps: async () => ({ hostMap: new Map(), nodeMap: new Map() }),
    reconcileWorkOrderLiveness: async (_s, _r, wo) => wo,
    reconcileWorkOrderTimeout: async (_s, _r, wo) => wo,
    triggerSuperMasterWorkOrderVerification: async (_s, _r, wo) => ({ workOrder: { ...wo, verificationStatus: 'verifying', verificationBaseRetry: null } }),
    flushFollowupBatches: async (_s, batch) => {
      flushedHooks.push(...batch.map((o) => `${o.workOrderId}:${o.followupHook?.status}`));
      return { dispatchedBatches: 1, dispatchedItems: batch.length };
    },
    detectMissedFollowups: async () => ({ scanned: 0, redelivered: 0, exhausted: 0 }),
  });
  await hookedReconciler.reconcileAllExpiredRoomBatches(hookedStore, nowMs, { allowEmptyCursor: true });
  assert.deepEqual(flushedHooks, ['wo-dur-wake-hook:wake_pending']);
});

test('runRoomBatchSweepTick baseRetryOnly returns verificationBaseRetryPending until all queued retries drain (#1419)', async () => {
  const { createRoomBatchReconciler } = require('../src/lib/roomBatchReconciler');
  const { workOrderGeneration } = require('../src/lib/dueWorkOrderSweep/classify');
  const nowMs = Date.now();
  const makeRetryOrder = (id) => ({
    workOrderId: id,
    roomId: 'room-drain',
    orchestrationEngine: 'durable_v1',
    durableShadowMode: false,
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: 'room-drain',
    status: 'completed',
    verificationStatus: 'pending_verification',
    verificationBaseRetry: { forceFull: true, notBefore: nowMs - 1000 },
    nodes: { 'host-1': { status: 'completed' } },
  });
  const o1 = makeRetryOrder('wo-r1');
  const o2 = makeRetryOrder('wo-r2');
  const orderMap = new Map([
    ['wo-r1', o1],
    ['wo-r2', o2],
  ]);
  let cursor = {
    baseRetries: [
      { roomId: 'room-drain', workOrderId: 'wo-r1', generation: workOrderGeneration(o1).key, notBefore: nowMs - 1000 },
      { roomId: 'room-drain', workOrderId: 'wo-r2', generation: workOrderGeneration(o2).key, notBefore: nowMs - 1000 },
    ],
  };
  const store = {
    async claimRoomBatchSweep() {
      return cursor.baseRetries?.length ? { cursor: structuredClone(cursor), nextScanAt: nowMs + 60_000 } : false;
    },
    async finishRoomBatchSweep(_leaseUntil, _nextScanAt, nextCursor) {
      cursor = nextCursor || {};
      return true;
    },
    async getWorkOrder(_roomId, id) { return orderMap.get(id) || null; },
  };
  const processed = [];
  const reconciler = createRoomBatchReconciler({
    getStore: () => store,
    triggerSuperMasterWorkOrderVerification: async (_store, _roomId, wo) => {
      processed.push(wo.workOrderId);
      const settled = { ...wo, verificationStatus: 'verifying', verificationBaseRetry: null };
      orderMap.set(wo.workOrderId, settled);
      return { workOrder: settled };
    },
  });

  const first = await reconciler.runRoomBatchSweepTick(store, nowMs, {
    deadlineAtMs: nowMs + 15_000,
    baseRetryOnly: true,
  });
  assert.deepEqual(first, { verificationBaseRetryPending: true });
  assert.deepEqual(processed, ['wo-r1']);

  const second = await reconciler.runRoomBatchSweepTick(store, nowMs + 1000, {
    deadlineAtMs: nowMs + 16_000,
    baseRetryOnly: true,
  });
  assert.deepEqual(second, { verificationBaseRetryPending: false });
  assert.deepEqual(processed, ['wo-r1', 'wo-r2']);
});

