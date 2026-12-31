'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore } = require('../src/lib/store');
const { createRoomBatchReconciler } = require('../src/lib/roomBatchReconciler');
const { applyProjectInput } = require('../src/lib/projects');
const { notifyProjectFollowup, registerWorkOrderFollowup } = require('../src/lib/workOrderFollowup');
const {
  INCONCLUSIVE_STATUSES,
  WORK_ORDER_SWEEP_STATES,
  classifyDueWorkOrder,
  classifyWorkOrderSweepState,
  currentInconclusiveState,
  currentSlaRecovery,
  enterInconclusiveState,
  recordIncomingWorkOrderReceipt,
  reconcileInconclusiveWorkOrder,
  reconcileSlaOverdueWorkOrder,
  validateReceiptGeneration,
  workOrderGeneration,
} = require('../src/lib/dueWorkOrderSweep');
const { reserveAppendRecovery, settleAppend } = require('../src/lib/workOrderAppendLifecycle');

const SHA_1 = '1111111111111111111111111111111111111111';
const SHA_2 = '2222222222222222222222222222222222222222';
const OWNER = { memberId: 'owner', displayName: 'Owner', role: 'owner', allowedHosts: ['*'] };

function withOwnerMembers(t) {
  const prev = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_MEMBERS_JSON = JSON.stringify([OWNER]);
  t.after(() => {
    if (prev === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prev;
  });
}

function cloneStoreForColdRestart(source) {
  const cold = new MemoryStore();
  cold.sessions = structuredClone(source.sessions);
  cold.workOrders = structuredClone(source.workOrders);
  cold.messages = structuredClone(source.messages);
  cold.pendingTurns = structuredClone(source.pendingTurns);
  cold.hosts = structuredClone(source.hosts);
  cold.agentNodes = structuredClone(source.agentNodes);
  cold.roomBatchSweepCursor = structuredClone(source.roomBatchSweepCursor);
  cold.roomBatchSweepNotBefore = 0;
  return cold;
}

function makeReconciler(store, {
  hosts = [],
  onlineHostIds = null,
  onLiveness = null,
  onPromote = null,
  onWakeTriage = null,
  onVerify = null,
  onModelCall = null,
  reconcileFollowup = null,
  flushFollowupBatches = null,
  dueSweep = null,
} = {}) {
  const hostMap = new Map(hosts.map((h) => [h.hostId, h]));
  const isHostOnline = (host) => {
    if (!host) return false;
    if (onlineHostIds) return onlineHostIds.has(host.hostId);
    return host.online === true || host.status === 'online';
  };
  return createRoomBatchReconciler({
    getStore: () => store,
    sendToGroup: async () => ({ sent: true }),
    loadNodeAndHostMaps: async (s) => {
      const nodes = typeof s?.listAgentNodes === 'function' ? await s.listAgentNodes() : [];
      return { hostMap, nodeMap: new Map(nodes.map((n) => [n.agentId, n])) };
    },
    isHostOnline,
    canMemberDispatchHost: () => ({ allowed: true }),
    buildParticipantInfos: (pids) => pids.map((pid) => ({ participantId: pid, hostId: pid, displayName: pid })),
    buildGroupTimelinePayload: () => ({}),
    checkParticipantRepoDispatchReady: () => ({ ready: true }),
    dispatchTurnStartReliably: async (...args) => {
      onModelCall?.(...args);
      return { sent: true };
    },
    reconcileWorkOrderLiveness: async (s, rid, wo, nowMs, opts) => {
      if (onLiveness) return onLiveness(s, rid, wo, nowMs, opts);
      return wo;
    },
    promoteQueuedBlockedWorkOrder: async (s, rid, wid, opts) => {
      if (onPromote) return onPromote(s, rid, wid, opts);
      return { changed: false };
    },
    triggerSuperMasterWorkOrderVerification: async (...args) => {
      if (onVerify) return onVerify(...args);
    },
    returnVerifierRework: async () => {},
    wakeTriage: async (...args) => {
      if (onWakeTriage) return onWakeTriage(...args);
    },
    reconcileFollowup,
    flushFollowupBatches,
    dueSweep,
  });
}

test('Project follow-up sweep flushes Project hooks through the real Project Lead wake pipeline without waking Chief', async (t) => {
  const store = new MemoryStore();
  const nowMs = Date.now();
  const repo = 'example/project';
  const projectId = 'proj_sweep';
  const room = await store.createSession({
    memberId: OWNER.memberId, kind: 'direct', hostId: 'host',
    sessionRole: 'project_coordinator', projectId, projectRepo: { repo },
  });
  const roomId = room.sessionId;
  await store.saveProject(OWNER.memberId, {
    ...applyProjectInput({ name: 'Project', slug: 'sweep', primaryRepo: repo }, { ownerMemberId: OWNER.memberId, projectId, nowMs }),
    coordinatorSessionId: roomId,
  });
  for (const [workOrderId, precondition] of [
    ['wo_verified', undefined],
    ['wo_merge', { kind: 'pr_merged', repo, prNumber: 14 }],
  ]) {
    await store.createWorkOrder(roomId, {
      workOrderId, projectId, status: 'running', createdBy: { memberId: OWNER.memberId },
      targetHostIds: ['host'],
      configSnapshot: { projectRepo: { repo } },
    });
    const registration = await registerWorkOrderFollowup(store, roomId, workOrderId, {
      ownerMemberId: OWNER.memberId, nextGoal: 'Review the receipt', precondition, wakeOnTerminal: true, nowMs,
    });
    assert.equal(registration.ok, true);
    await store.mutateWorkOrder(roomId, workOrderId, () => ({
      patch: { status: 'completed', verificationStatus: 'verified', verificationRunId: 'run_first' },
    }));
  }
  const flushed = [];
  const patrol = makeReconciler(store, {
    reconcileFollowup: async () => assert.fail('wakeOnTerminal Project hooks must flow through flushFollowupBatches'),
    flushFollowupBatches: async (_target, orders) => {
      flushed.push(orders.map((o) => ({ workOrderId: o.workOrderId, projectId: o.projectId })));
    },
  });
  await patrol.reconcileAllExpiredRoomBatches(store, nowMs);
  assert.equal(flushed.length, 1);
  assert.deepEqual(
    flushed[0].sort((a, b) => a.workOrderId.localeCompare(b.workOrderId)),
    [
      { workOrderId: 'wo_merge', projectId },
      { workOrderId: 'wo_verified', projectId },
    ],
  );
});

test('regular patrol repairs archived historical gates without dispatching or reopening them', async () => {
  const store = new MemoryStore();
  const nowMs = Date.now();
  const room = await store.createSession({ sessionId: 'old-phase', memberId: 'owner', hostId: 'host', isSuperMaster: true });
  await store.mutateSession(room.sessionId, () => ({ patch: { archivedAt: new Date(nowMs).toISOString() } }));
  const old = await store.createWorkOrder(room.sessionId, {
    workOrderId: 'dirty', status: 'blocked', verificationStatus: 'superseded', archivedAt: new Date(nowMs).toISOString(),
    escalationTier: 'needs_human_decision', pendingHumanApproval: true,
    blockedAsWork: { state: 'awaiting_human_decision', history: [{ event: 'critic_verdict_recorded' }] },
  });
  const checkNoDispatch = () => assert.fail('patrol must not dispatch retired work');
  const patrol = makeReconciler(store, { onModelCall: checkNoDispatch, onVerify: checkNoDispatch, onWakeTriage: checkNoDispatch });
  await patrol.reconcileAllExpiredRoomBatches(store, nowMs);
  const saved = await store.getWorkOrder(room.sessionId, old.workOrderId);
  assert.equal(saved.pendingHumanApproval, false);
  assert.equal(saved.blockedAsWork.state, 'resolved');
  assert.deepEqual(saved.blockedAsWork.history, old.blockedAsWork.history);
  assert.equal(saved.updatedAt, old.updatedAt);
});

test('a due base retry beyond the priority discovery window uses the regular sweep budget', async () => {
  const store = new MemoryStore();
  const nowMs = Date.now();
  const room = await store.createSession({ sessionId: 'sm', memberId: 'owner', hostId: 'host', isSuperMaster: true });
  await store.createWorkOrder(room.sessionId, { workOrderId: 'a', status: 'completed', verificationStatus: 'verified' });
  await store.createWorkOrder(room.sessionId, {
    workOrderId: 'z', status: 'completed', verificationStatus: 'pending_verification',
    dispatchedBySuperMasterSessionId: room.sessionId, verificationBaseRetry: { notBefore: nowMs, forceFull: true },
  });
  const triggered = [];
  const reconciler = makeReconciler(store, {
    dueSweep: { maxDiscoveryPages: 1, discoveryPageSize: 1 },
    onVerify: (_store, _roomId, order) => triggered.push(order.workOrderId),
  });
  await reconciler.runRoomBatchSweepTick(store, nowMs);
  assert.deepEqual(triggered, ['z']);
});

test('priority discovery reaches a tail base retry when regular reconciliation repeatedly stalls', async (t) => {
  const { roomSweepSignal } = require('../src/lib/roomSweepDeadline');
  const store = new MemoryStore();
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const room = await store.createSession({ sessionId: 'sm', memberId: 'owner', hostId: 'host', isSuperMaster: true });
  for (let i = 0; i < 160; i += 1) {
    await store.createWorkOrder(room.sessionId, { workOrderId: `a_${String(i).padStart(3, '0')}`, status: 'completed' });
  }
  await store.createWorkOrder(room.sessionId, {
    workOrderId: 'z', status: 'completed', verificationStatus: 'pending_verification', ownerKind: 'super_master',
    verificationBaseRetry: { notBefore: now, forceFull: true },
  });
  const list = store.listWorkOrders.bind(store);
  t.mock.method(store, 'listWorkOrders', async (id, limit, options) => {
    if (limit === 16) {
      const signal = roomSweepSignal();
      signal.throwIfAborted();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    return list(id, limit, options);
  });
  const triggered = [];
  const reconciler = makeReconciler(store, {
    dueSweep: { maxDiscoveryPages: 1, discoveryPageSize: 160 },
    onVerify: (_store, _roomId, order) => triggered.push(order.workOrderId),
  });
  let cursor = null;
  for (let i = 0; i < 2; i += 1) {
    const pending = reconciler.reconcileAllExpiredRoomBatches(store, Date.now(), { cursor, deadlineAtMs: Date.now() + 200 });
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(200);
    ({ cursor } = await pending);
  }
  assert.deepEqual(triggered, ['z']);
});

test('a complete priority scan checkpoints new retry IDs before reconciliation can stall', async (t) => {
  const { roomSweepSignal } = require('../src/lib/roomSweepDeadline');
  const store = new MemoryStore();
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const { sessionId } = await store.createSession({
    sessionId: 'sm', memberId: 'owner', hostId: 'host', isSuperMaster: true,
  });
  const notBefore = now + 1_000;
  await store.createWorkOrder(sessionId, {
    workOrderId: 'a_slow', status: 'completed', verificationStatus: 'pending_verification',
    ownerKind: 'super_master', verificationBaseRetry: { notBefore: now },
  });
  await store.createWorkOrder(sessionId, {
    workOrderId: 'z_retry', status: 'completed', verificationStatus: 'pending_verification',
    ownerKind: 'super_master', verificationBaseRetry: { notBefore, forceFull: true },
  });
  const triggered = [];
  const onVerify = (_store, _roomId, order) => triggered.push(order.workOrderId);
  const reconciler = makeReconciler(store, {
    onVerify: async (_store, _roomId, order) => {
      assert.equal(order.workOrderId, 'a_slow');
      const signal = roomSweepSignal();
      signal.throwIfAborted();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  let cursor = null;
  for (let i = 0; i < 2; i += 1) {
    const pending = reconciler.reconcileAllExpiredRoomBatches(store, Date.now(), { cursor, deadlineAtMs: Date.now() + 200 });
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(200);
    const result = await pending;
    assert.equal(result.interrupted, true);
    cursor = result.cursor;
  }
  assert.deepEqual(triggered, []);
  assert.ok(cursor.slowRooms[0].retryAtMs > notBefore);

  const cold = cloneStoreForColdRestart(store);
  t.mock.timers.setTime(notBefore);
  const result = await makeReconciler(cold, { onVerify }).reconcileAllExpiredRoomBatches(cold, notBefore, {
    cursor: { slowRooms: cursor.slowRooms },
  });
  assert.deepEqual(triggered, ['a_slow', 'z_retry']);
  const { dueSweep } = await cold.getSession(sessionId);
  assert.equal(dueSweep.discoveryAfterOrderId, '');
  assert.deepEqual(dueSweep.trackedDueIds, ['a_slow', 'z_retry']);
  assert.equal(result.interrupted, false);
  assert.deepEqual(result.cursor.slowRooms, cursor.slowRooms);
});

test('follow-up failure does not prevent a same-room base retry or turn into room backoff', async (t) => {
  const store = new MemoryStore();
  const now = Date.now();
  const room = await store.createSession({ sessionId: 'sm', memberId: 'owner', hostId: 'host', isSuperMaster: true });
  const followup = await store.createWorkOrder(room.sessionId, {
    workOrderId: 'followup', status: 'completed',
    followupHook: { wakeOnTerminal: true, status: 'wake_pending', wakeQueuedAtMs: now - 60_000 },
  });
  await store.createWorkOrder(room.sessionId, {
    workOrderId: 'retry', status: 'completed', verificationStatus: 'pending_verification', ownerKind: 'super_master',
    verificationBaseRetry: { notBefore: now },
  });
  const triggered = [];
  const flush = t.mock.fn(async () => { throw new Error('follow-up routing failed'); });
  const reconciler = makeReconciler(store, { flushFollowupBatches: flush,
    onVerify: (_store, _roomId, order) => triggered.push(order.workOrderId) });
  const result = await reconciler.reconcileAllExpiredRoomBatches(store, now, {
    cursor: { followups: [[room.sessionId, followup.workOrderId]],
      slowRooms: [{ roomId: room.sessionId, stage: 'followups', timeouts: 3, retryAtMs: now + 60_000 }] },
  });
  assert.deepEqual(triggered, ['retry']);
  assert.equal(flush.mock.callCount(), 1);
  assert.equal(result.interrupted, false);
  assert.equal(result.cursor?.slowRooms?.length || 0, 0);
  assert.equal((await store.getWorkOrder(room.sessionId, followup.workOrderId)).followupHook.status, 'wake_pending');
});

test('runRoomBatchSweepTick applies bounded minimum backoff on interrupted sweep instead of tight re-entry', async (t) => {
  const { roomSweepSignal } = require('../src/lib/roomSweepDeadline');
  const store = new MemoryStore();
  const baseNow = Date.UTC(2026, 11, 20, 12, 0, 0);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: baseNow });
  await store.createSession({ sessionId: 'sm-int', memberId: 'owner', hostId: 'host', isSuperMaster: true });
  await store.createWorkOrder('sm-int', { workOrderId: 'wo-1', status: 'running' });

  t.mock.method(store, 'listWorkOrders', async () => {
    const signal = roomSweepSignal();
    signal.throwIfAborted();
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });

  let recordedNextScanAt = 0;
  const origFinish = store.finishRoomBatchSweep.bind(store);
  t.mock.method(store, 'finishRoomBatchSweep', async (leaseUntil, nextScanAt, cursor) => {
    recordedNextScanAt = nextScanAt;
    return origFinish(leaseUntil, nextScanAt, cursor);
  });

  const reconciler = makeReconciler(store);
  const pending = reconciler.runRoomBatchSweepTick(store, baseNow, { deadlineAtMs: baseNow + 200 });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(200);
  await pending;

  const afterInterruptNow = Date.now();
  assert.ok(recordedNextScanAt >= afterInterruptNow + 5_000, `expected >= 5000ms backoff, got ${recordedNextScanAt - afterInterruptNow}ms`);
  assert.ok(recordedNextScanAt <= baseNow + 60_000, 'backoff must stay bounded below full sweep interval');

  // Immediate re-entry within backoff window is skipped without claiming the sweep again.
  let claimCalls = 0;
  const origClaim = store.claimRoomBatchSweep.bind(store);
  t.mock.method(store, 'claimRoomBatchSweep', async (...args) => {
    claimCalls += 1;
    return origClaim(...args);
  });
  await reconciler.runRoomBatchSweepTick(store, afterInterruptNow + 1_000, { deadlineAtMs: afterInterruptNow + 2_000 });
  assert.equal(claimCalls, 0, 'must not immediately re-enter sweep during interrupted backoff');
});

test('append generation tracks hot resume without changing on dispatch acknowledgement', () => {
  const order = {
    roomId: 'room', workOrderId: 'order', status: 'running',
    appends: [
      { appendId: 'first', turnId: 't_first', status: 'running' },
      { appendId: 'second', turnId: 't_second', status: 'queued' },
    ],
  };
  const original = workOrderGeneration(order);
  const now = Date.now();
  const resumed = { ...order, ...reserveAppendRecovery(order, order.appends[0], 1, 'host_restart', now) };
  const recovery = workOrderGeneration(resumed);
  assert.notEqual(recovery.key, original.key);
  assert.equal(recovery.latestAppendId, original.latestAppendId, 'the last enqueue has not changed');
  assert.equal(recovery.appendCount, original.appendCount);
  assert.equal(validateReceiptGeneration(resumed, { generationKey: original.key }, now).reason, 'wrong_generation_key');
  assert.equal(workOrderGeneration({
    ...resumed, appends: [{ ...resumed.appends[0], dispatchStatus: 'queued' }, resumed.appends[1]],
  }).key, recovery.key);
});

test('settling the final append cannot reactivate legacy recovery records', () => {
  const base = { roomId: 'room', workOrderId: 'order', status: 'running' };
  const original = {
    ...base, appends: [{ appendId: 'first', turnId: 't_first', status: 'running' }],
  };
  const settled = { ...original, status: 'failed', appends: [{ ...original.appends[0], status: 'failed' }] };
  assert.equal(workOrderGeneration(base).key, 'room|order|b1|a0:|v0:|t0');
  assert.notEqual(workOrderGeneration(settled).key, workOrderGeneration(original).key);
  const legacyKey = 'room|order|b1|a1:first|v0:|t0';
  assert.equal(currentInconclusiveState({ ...settled, inconclusiveState: { generationKey: legacyKey } }), null);
  assert.equal(currentSlaRecovery({ ...settled, slaRecovery: { generationKey: legacyKey } }), null);
});

test('room sweep counts append recovery and promotion without using the old SLA or inconclusive state', async (t) => {
  withOwnerMembers(t);
  const now = Date.UTC(2026, 11, 15, 10, 0, 0);
  const old = new Date(now - 120_000).toISOString();
  const later = new Date(now + 120_000).toISOString();
  const done = new Date(now).toISOString();
  const host = { hostId: 'append_host', adapterType: 'copilot-cli', online: true };
  const sessionId = 'append_exec';
  const transitions = {
    'hot resume': (order) => reserveAppendRecovery(order, order.appends[0], 1, 'host_restart', now),
    'receipt promotes the next append': (order) => settleAppend(order, order.appends[0], {
      turnId: order.appends[0].turnId, role: 'assistant', status: 'completed', content: 'Done.', createdAt: done,
    }, host.hostId, sessionId).patch,
  };
  for (const [name, transition] of Object.entries(transitions)) {
    for (const pass of ['due', 'paused regular', 'regular']) {
      await t.test(`${pass}: ${name}`, async (t) => {
        t.mock.timers.enable({ apis: ['Date'], now });
        const store = new MemoryStore();
        await store.upsertHost(host);
        await store.saveAgentNode({ agentId: host.hostId, allowedMembers: [OWNER.memberId] });
        const room = await store.createSession({
          sessionId: 'append_room', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true,
        });
        const order = await store.createWorkOrder(room.sessionId, {
          workOrderId: 'append_order', roomId: room.sessionId, priority: 'P0', status: 'running',
          slaDueAt: pass === 'due' ? old : later,
          targetHostIds: [host.hostId],
          nodes: { [host.hostId]: { status: 'completed', execSessionId: sessionId, turnId: 't_main' } },
          appends: ['first', 'second'].map((appendId, index) => ({
            appendId, turnId: `t_${appendId}`, execSessionId: sessionId, targetHostId: host.hostId,
            status: index === 0 ? 'running' : 'queued', createdAt: old, startedAt: index === 0 ? old : '',
          })),
        });
        const generationKey = workOrderGeneration(order).key;
        if (pass !== 'regular') {
          await store.mutateWorkOrder(room.sessionId, order.workOrderId, () => ({
            patch: {
              inconclusiveState: {
                generationKey, status: INCONCLUSIVE_STATUSES.INCONCLUSIVE,
                nextCheckAt: pass === 'due' ? old : later, deadlineAt: later,
              },
              slaRecovery: {
                generationKey, actionId: 'old_recovery', status: 'probing', deadlineAt: later,
              },
            },
          }));
        }
        const before = await store.getWorkOrder(room.sessionId, order.workOrderId);
        assert.equal(classifyDueWorkOrder(before, now).isPriorityDue, pass === 'due');
        const liveness = [];
        const probe = t.mock.fn(async () => ({ status: 'ok', signal: 'in_flight' }));
        const reconciler = makeReconciler(store, {
          hosts: [host],
          onLiveness: async (s, rid, wo, _now, options) => {
            liveness.push(Boolean(options.appendOnly));
            const { workOrder } = await s.mutateWorkOrder(rid, wo.workOrderId, (latest) => ({ patch: transition(latest) }));
            return workOrder;
          },
          dueSweep: { evidenceReaders: { readDispatchEvidence: probe } },
        });

        const result = await reconciler.reconcileAllExpiredRoomBatches(store, now);
        const after = await store.getWorkOrder(room.sessionId, order.workOrderId);
        assert.deepEqual(result.workOrderErrors, []);
        assert.equal(result.dueProcessed, pass === 'due' ? 1 : 0);
        assert.deepEqual(liveness, [pass !== 'regular'], 'do not fall through to a second liveness pass');
        assert.equal(probe.mock.callCount(), 0, 'do not probe the SLA in the same tick after append progress');
        assert.equal(result.workOrdersReconciled, 1, 'count append progress even when updatedAt shares the same millisecond');
        assert.equal(result.slaRecoveriesCreated, 0);
        assert.equal(result.inconclusiveUpdated, 0);
        assert.notEqual(workOrderGeneration(after).key, generationKey);
        assert.equal(currentInconclusiveState(after), null);
        assert.equal(currentSlaRecovery(after), null);
        if (name === 'hot resume') {
          assert.equal(after.appends[0].orphanRecoveryAttempts, 1);
          assert.notEqual(after.appends[0].turnId, before.appends[0].turnId);
        } else {
          assert.deepEqual(after.appends.map(({ status }) => status), ['completed', 'running']);
        }
      });
    }
  }
});

test('Issue #129: due P0 on tail page (>2 pages of 32) is discovered <=5m and disposed <=15m despite continuous front inserts, distinguishing all 4 states with 0 LLM calls', async () => {
  const store = new MemoryStore();
  const baseMs = Date.UTC(2026, 11, 15, 10, 0, 0);
  let clockMs = baseMs;
  const host = { hostId: 'host-copilot-1', adapterType: 'copilot-cli', online: true };
  await store.upsertHost(host);
  const room = await store.createSession({
    sessionId: 'sm_due_starve',
    hostId: host.hostId,
    memberId: OWNER.memberId,
    isSuperMaster: true,
    title: 'Due Sweep Room',
  });

  // Seed 72 (>2 pages of 32) active ordinary items across running, queued, retrying, blocked.
  const statuses = ['running', 'queued', 'retrying', 'blocked'];
  for (let i = 0; i < 72; i += 1) {
    const id = `wo_01_${String(i).padStart(3, '0')}`;
    const status = statuses[i % statuses.length];
    await store.createWorkOrder(room.sessionId, {
      workOrderId: id,
      roomId: room.sessionId,
      title: `Ordinary order ${i}`,
      status: status === 'queued' && i % 8 === 1 ? 'queued_blocked' : status,
      targetHostIds: [host.hostId],
      dispatchedBySuperMasterSessionId: room.sessionId,
      createdAt: new Date(baseMs - 10 * 60_000).toISOString(),
      nodes: { [host.hostId]: { hostId: host.hostId, status: status === 'running' ? 'running' : 'blocked', turnId: `t_${id}` } },
    });
  }

  // Place due P0 on the tail page (item #73, past 2 full 32-item pages).
  const p0Id = 'wo_zz_p0_tail';
  await store.createWorkOrder(room.sessionId, {
    workOrderId: p0Id,
    roomId: room.sessionId,
    title: 'Tail-page P0 due order',
    priority: 'P0',
    status: 'running',
    batchAttempt: 1,
    slaDueAt: new Date(baseMs).toISOString(),
    targetHostIds: [host.hostId],
    dispatchedBySuperMasterSessionId: room.sessionId,
    startedAt: new Date(baseMs - 15 * 60_000).toISOString(),
    createdAt: new Date(baseMs - 15 * 60_000).toISOString(),
    nodes: { [host.hostId]: { hostId: host.hostId, status: 'running', turnId: 't_p0_tail', startedAt: new Date(baseMs - 15 * 60_000).toISOString() } },
  });

  const regularVisited = [];
  let modelCalls = 0;
  let compensationCalls = 0;
  const reconciler = makeReconciler(store, {
    hosts: [host],
    onLiveness: async (_s, _rid, wo) => {
      regularVisited.push(wo.workOrderId);
      return wo;
    },
    onModelCall: () => { modelCalls += 1; },
    dueSweep: {
      reservedDueCapacity: 8,
      regularActiveBudget: 32,
      evidenceReaders: {
        readDispatchEvidence: async () => ({ status: 'ok', signal: 'in_flight', detail: 'turn_active_in_queue' }),
        readHostEvidence: async () => ({ status: 'ok', signal: 'in_flight', adapterType: 'copilot-cli', detail: 'turn_active' }),
      },
      executeSafeCompensation: async () => { compensationCalls += 1; },
    },
  });

  // Tick 1 at T+1m (with continuous front ordinary insertions before every tick).
  for (let k = 0; k < 4; k += 1) {
    await store.createWorkOrder(room.sessionId, {
      workOrderId: `wo_00_front_1_${k}`,
      roomId: room.sessionId,
      status: 'running',
      targetHostIds: [host.hostId],
      nodes: { [host.hostId]: { hostId: host.hostId, status: 'running', turnId: `t_f1_${k}` } },
    });
  }
  clockMs = baseMs + 60_000;
  const tick1 = await reconciler.reconcileAllExpiredRoomBatches(store, clockMs);

  // State classification must explicitly distinguish all 4 non-terminal states.
  assert.equal(tick1.stateCounts[WORK_ORDER_SWEEP_STATES.RUNNING], 23); // 18 base + 4 front + 1 P0
  assert.equal(tick1.stateCounts[WORK_ORDER_SWEEP_STATES.QUEUED], 18);
  assert.equal(tick1.stateCounts[WORK_ORDER_SWEEP_STATES.RETRYING], 18);
  assert.equal(tick1.stateCounts[WORK_ORDER_SWEEP_STATES.BLOCKED], 18);

  // Tail-page P0 must be discovered <=5m and receive first auditable disposition <=15m on Tick 1.
  assert.equal(tick1.dueDiscovered, 1);
  assert.equal(tick1.dueProcessed, 1);
  assert.equal(tick1.slaRecoveriesCreated, 1);
  const p0AfterTick1 = await store.getWorkOrder(room.sessionId, p0Id);
  assert.ok(p0AfterTick1.attentionSince, 'attentionSince must be recorded');
  assert.ok(p0AfterTick1.slaRecovery?.actionId, 'owned SLA recovery action must be created');
  assert.equal(p0AfterTick1.slaRecovery.ownerSessionId, room.sessionId);
  assert.equal(p0AfterTick1.slaRecovery.mode, 'readonly_probe');
  assert.equal(p0AfterTick1.inconclusiveState.status, INCONCLUSIVE_STATUSES.INCONCLUSIVE);
  assert.equal(p0AfterTick1.inconclusiveState.disposition, 'converged_in_flight');
  const discoveryDelayMs = Date.parse(p0AfterTick1.slaRecovery.createdAt) - baseMs;
  assert.ok(discoveryDelayMs <= 5 * 60_000, `P0 discovery delay ${discoveryDelayMs}ms must be <= 5 min`);
  assert.ok(Date.parse(p0AfterTick1.inconclusiveState.lastCheckedAt) - baseMs <= 15 * 60_000);
  assert.equal(compensationCalls, 0, 'in-flight P0 must trigger 0 side-effect compensations');
  assert.equal(modelCalls, 0, 'normal patrol must make 0 LLM/model calls');

  // Resumable regular cursor advances across ticks despite continuous Page-1 ordinary inserts.
  const afterTick1Session = await store.getSession(room.sessionId);
  const cursor1 = afterTick1Session.dueSweep?.regularAfterOrderId;
  assert.ok(cursor1, 'regular sweep must persist resumable keyset cursor after hitting 32-item active budget');

  for (let tick = 2; tick <= 4; tick += 1) {
    // Continuously insert new ordinary orders ahead of Page 1 before every tick.
    await store.createWorkOrder(room.sessionId, {
      workOrderId: `wo_00_front_${tick}_a`,
      roomId: room.sessionId,
      status: 'running',
      targetHostIds: [host.hostId],
      nodes: { [host.hostId]: { hostId: host.hostId, status: 'running', turnId: `t_f${tick}` } },
    });
    clockMs += 60_000;
    await reconciler.reconcileAllExpiredRoomBatches(store, clockMs);
  }

  // Ordinary tail items (Page 3: wo_01_068 is running) were reached via resumable paging, not starved by front inserts.
  assert.ok(regularVisited.includes('wo_01_068'), 'resumable regular pass must reach Page 3 ordinary items despite front inserts');
  assert.equal(modelCalls, 0, 'normal patrol across all ticks must keep model calls at 0');
});

test('Issue #129: single-item read/list/reconcile failures, concurrency, and cold restart never drop tail-page due P0', async (t) => {
  const store = new MemoryStore();
  const baseMs = Date.UTC(2026, 11, 15, 11, 0, 0);
  const host = { hostId: 'host-dsh-1', adapterType: 'dsh', online: true };
  await store.upsertHost(host);
  const room = await store.createSession({
    sessionId: 'sm_fault_iso',
    hostId: host.hostId,
    memberId: OWNER.memberId,
    isSuperMaster: true,
    title: 'Fault Isolation Room',
  });

  // 66 ordinary items (>2 pages of 32), with poison items on Page 1.
  for (let i = 0; i < 66; i += 1) {
    await store.createWorkOrder(room.sessionId, {
      workOrderId: `wo_01_${String(i).padStart(3, '0')}`,
      roomId: room.sessionId,
      status: 'running',
      targetHostIds: [host.hostId],
      nodes: { [host.hostId]: { hostId: host.hostId, status: 'running', turnId: `t_${i}` } },
    });
  }
  const p0Id = 'wo_zz_p0_survives_faults';
  await store.createWorkOrder(room.sessionId, {
    workOrderId: p0Id,
    roomId: room.sessionId,
    priority: 'P0',
    status: 'running',
    slaDueAt: new Date(baseMs).toISOString(),
    targetHostIds: [host.hostId],
    dispatchedBySuperMasterSessionId: room.sessionId,
    startedAt: new Date(baseMs - 10 * 60_000).toISOString(),
    nodes: { [host.hostId]: { hostId: host.hostId, status: 'running', turnId: 't_p0_survive', startedAt: new Date(baseMs - 10 * 60_000).toISOString() } },
  });

  // Simulate Page-1 single-item blob read failure + getWorkOrder failure on wo_01_003.
  const origList = store.listWorkOrders.bind(store);
  const origGet = store.getWorkOrder.bind(store);
  t.mock.method(store, 'listWorkOrders', async (roomId, limit, opts = {}) => {
    if (opts.sweepAfterId === '' && opts.projection !== 'summary') {
      throw new Error('Blob read failed for wo_01_003 Bearer synthetic-secret-xyz');
    }
    return origList(roomId, limit, opts);
  });
  t.mock.method(store, 'getWorkOrder', async (roomId, wid) => {
    if (wid === 'wo_01_003') {
      throw new Error('Corrupt payload Bearer synthetic-secret-xyz');
    }
    return origGet(roomId, wid);
  });

  let probeReads = 0;
  const reconciler = makeReconciler(store, {
    hosts: [host],
    onLiveness: async (_s, _rid, wo) => {
      if (wo.workOrderId === 'wo_01_005') throw new Error('Single-order liveness failure');
      return wo;
    },
    dueSweep: {
      evidenceReaders: {
        readDispatchEvidence: async () => {
          probeReads += 1;
          return { status: 'missing', signal: 'unknown', detail: 'no_receipt_yet' };
        },
        readHostEvidence: async () => ({ status: 'ok', signal: 'unknown', adapterType: 'dsh', detail: 'host_online_turn_absent' }),
      },
    },
  });

  // Concurrent sweeps at T+1m must isolate poison reads and still discover/probe tail-page P0 once.
  const results = await Promise.all([
    reconciler.reconcileAllExpiredRoomBatches(store, baseMs + 60_000),
    reconciler.reconcileAllExpiredRoomBatches(store, baseMs + 60_000),
  ]);
  assert.ok(results.some((r) => r.workOrderErrors.some((e) => e.workOrderId === 'wo_01_003')));
  assert.ok(results.every((r) => r.workOrderErrors.every((e) => !/synthetic-secret-xyz/.test(e.error))), 'errors must be redacted');
  const p0 = await store.getWorkOrder(room.sessionId, p0Id);
  assert.ok(p0.slaRecovery?.actionId, 'tail-page P0 must not be starved by Page-1 read/reconcile failures');
  assert.equal(p0.inconclusiveState.attempts, 1, 'concurrent sweeps must reserve only 1 read probe');
  assert.equal(probeReads, 1);

  // Cold restart into fresh MemoryStore preserves tracked due IDs, cursor, inconclusive deadline, and SLA recovery.
  const cold = cloneStoreForColdRestart(store);
  const coldRoom = await cold.getSession(room.sessionId);
  assert.ok(coldRoom.dueSweep.trackedDueIds.includes(p0Id));
  assert.ok(coldRoom.dueSweep.regularAfterOrderId);
  const coldReconciler = makeReconciler(cold, {
    hosts: [host],
    dueSweep: {
      evidenceReaders: {
        readDispatchEvidence: async () => {
          probeReads += 1;
          return {
            status: 'ok',
            receipt: {
              roomId: room.sessionId,
              workOrderId: p0Id,
              batchAttempt: 1,
              turnId: 't_p0_survive',
              hostId: host.hostId,
              status: 'completed',
              observedAt: new Date(baseMs + 2 * 60_000).toISOString(),
            },
          };
        },
        readHostEvidence: async () => ({ status: 'ok', signal: 'unknown', adapterType: 'dsh' }),
      },
    },
  });

  const nextCheckMs = Date.parse(p0.inconclusiveState.nextCheckAt);
  await coldReconciler.reconcileAllExpiredRoomBatches(cold, nextCheckMs - 1);
  assert.equal(probeReads, 1, 'must respect persisted nextCheckAt across cold restart');
  await coldReconciler.reconcileAllExpiredRoomBatches(cold, nextCheckMs);
  assert.equal(probeReads, 2);
  const converged = await cold.getWorkOrder(room.sessionId, p0Id);
  assert.equal(converged.status, 'completed');
  assert.equal(converged.inconclusiveState.status, INCONCLUSIVE_STATUSES.RESOLVED_COMPLETED);
  assert.equal(converged.inconclusiveState.deadlineAt, p0.inconclusiveState.deadlineAt);
  assert.equal(converged.slaRecovery.status, 'resolved_completed');
});

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`Issue #129 (${adapterType}): host disconnect without terminal callback enters persistent Inconclusive, probes read-only with 0 side effects, and converges on trusted CI/deployment proof`, async () => {
    const store = new MemoryStore();
    const baseMs = Date.UTC(2026, 11, 15, 12, 0, 0);
    const hostId = `host-${adapterType}`;
    const offlineHost = { hostId, adapterType, online: false };
    await store.upsertHost(offlineHost);
    const room = await store.createSession({
      sessionId: `sm_disc_${adapterType}`,
      hostId,
      memberId: OWNER.memberId,
      isSuperMaster: true,
    });
    const order = await store.createWorkOrder(room.sessionId, {
      workOrderId: `wo_disc_${adapterType}`,
      roomId: room.sessionId,
      priority: 'P0',
      status: 'running',
      batchAttempt: 1,
      headSha: SHA_2,
      targetHostIds: [hostId],
      dispatchedBySuperMasterSessionId: room.sessionId,
      startedAt: new Date(baseMs - 2 * 60_000).toISOString(),
      createdAt: new Date(baseMs - 2 * 60_000).toISOString(),
      nodes: { [hostId]: { hostId, adapterType, status: 'running', turnId: 't_disc_1', startedAt: new Date(baseMs - 2 * 60_000).toISOString() } },
    });

    let phase = 'ci_pending';
    let livenessCalls = 0;
    let modelCalls = 0;
    let compensationCalls = 0;
    const reconciler = makeReconciler(store, {
      hosts: [offlineHost],
      onLiveness: async (_s, _rid, wo) => { livenessCalls += 1; return wo; },
      onModelCall: () => { modelCalls += 1; },
      dueSweep: {
        evidenceReaders: {
          readDispatchEvidence: async () => ({ status: 'missing', signal: 'unknown', detail: 'no_terminal_callback' }),
          readHostEvidence: async () => ({ status: 'unreadable', signal: 'unknown', adapterType, detail: `${adapterType}_disconnected` }),
          readCiEvidence: async () => (phase === 'ci_pending'
            ? { status: 'ok', signal: 'in_flight', detail: 'ci_checks_running' }
            : { status: 'ok', signal: 'ci_passed', detail: 'ci_checks_green' }),
          readDeploymentEvidence: async () => (phase === 'deploy_done'
            ? {
              status: 'ok',
              receipt: {
                roomId: room.sessionId,
                workOrderId: order.workOrderId,
                batchAttempt: 1,
                headSha: SHA_2,
                deploymentSha: SHA_2,
                outcome: 'completed',
                observedAt: new Date(baseMs + 2 * 60_000).toISOString(),
              },
              detail: 'deployment_verified',
            }
            : { status: 'missing', signal: 'unknown', detail: 'deploy_not_started' }),
        },
        executeSafeCompensation: async () => { compensationCalls += 1; },
      },
    });

    // Sweep 1: host offline + CI pending -> persistent Inconclusive, 0 side effects, 0 liveness guesses.
    await reconciler.reconcileAllExpiredRoomBatches(store, baseMs);
    const first = await store.getWorkOrder(room.sessionId, order.workOrderId);
    assert.equal(first.status, 'running', 'must not guess failed while host disconnected and CI in-flight');
    assert.equal(first.inconclusiveState.status, INCONCLUSIVE_STATUSES.INCONCLUSIVE);
    assert.equal(first.inconclusiveState.reason, 'host_disconnected');
    assert.equal(first.inconclusiveState.adapterType, adapterType);
    assert.equal(first.inconclusiveState.ownerSessionId, room.sessionId);
    assert.ok(first.inconclusiveState.evidenceGaps.length > 0);
    assert.ok(first.inconclusiveState.nextCheckAt);
    assert.ok(first.inconclusiveState.deadlineAt);
    assert.equal(first.inconclusiveState.disposition, 'converged_in_flight');
    assert.equal(livenessCalls, 0, 'side-effecting liveness failure must be paused while Inconclusive');
    assert.equal(compensationCalls, 0);
    assert.equal(modelCalls, 0);

    // Sweep 2 at nextCheckAt: deployment evidence proves exact SHA completed -> converges goal!
    phase = 'deploy_done';
    await reconciler.reconcileAllExpiredRoomBatches(store, Date.parse(first.inconclusiveState.nextCheckAt));
    const converged = await store.getWorkOrder(room.sessionId, order.workOrderId);
    assert.equal(converged.status, 'completed');
    assert.equal(converged.inconclusiveState.status, INCONCLUSIVE_STATUSES.RESOLVED_COMPLETED);
    assert.equal(converged.inconclusiveState.disposition, 'converged_completed');
    assert.deepEqual(converged.inconclusiveState.evidenceGaps, []);
    assert.equal(converged.inconclusiveState.nextCheckAt, '');
    assert.equal(compensationCalls, 0);
    assert.equal(modelCalls, 0);
  });
}

test('Issue #129: permission/read failures exhaust bounded window across cold restart into owned unconfirmed handoff without guessing', async () => {
  const store = new MemoryStore();
  const baseMs = Date.UTC(2026, 11, 15, 13, 0, 0);
  const host = { hostId: 'host-perm', adapterType: 'copilot-cli', online: false };
  await store.upsertHost(host);
  const room = await store.createSession({
    sessionId: 'sm_perm_fail',
    hostId: host.hostId,
    memberId: OWNER.memberId,
    isSuperMaster: true,
  });
  const order = await store.createWorkOrder(room.sessionId, {
    workOrderId: 'wo_perm_fail',
    roomId: room.sessionId,
    priority: 'P0',
    status: 'running',
    batchAttempt: 1,
    slaDueAt: new Date(baseMs).toISOString(),
    targetHostIds: [host.hostId],
    dispatchedBySuperMasterSessionId: room.sessionId,
    startedAt: new Date(baseMs - 5 * 60_000).toISOString(),
    nodes: { [host.hostId]: { hostId: host.hostId, status: 'running', turnId: 't_perm', startedAt: new Date(baseMs - 5 * 60_000).toISOString() } },
  });

  let readCalls = 0;
  let compensations = 0;
  const readers = {
    readDispatchEvidence: async () => {
      readCalls += 1;
      const err = new Error('Forbidden: token lacks dispatch read scope');
      err.status = 403;
      throw err;
    },
    readHostEvidence: async () => ({ status: 'unreadable', detail: 'host_unreachable' }),
    readCiEvidence: async () => ({ status: 'permission_denied', detail: 'github_403_private_repo' }),
    readDeploymentEvidence: async () => ({ status: 'unreadable', detail: 'deploy_api_503' }),
  };

  const r1 = makeReconciler(store, {
    hosts: [host],
    dueSweep: {
      evidenceReaders: readers,
      executeSafeCompensation: async () => { compensations += 1; },
    },
  });
  await r1.reconcileAllExpiredRoomBatches(store, baseMs);
  const s1 = await store.getWorkOrder(room.sessionId, order.workOrderId);
  assert.equal(s1.inconclusiveState.status, INCONCLUSIVE_STATUSES.INCONCLUSIVE);
  assert.equal(s1.inconclusiveState.reason, 'permission_denied');
  assert.equal(s1.inconclusiveState.attempts, 1);
  assert.ok(s1.inconclusiveState.evidenceGaps.some((g) => g.includes('permission_denied')));

  // Cold restart before attempt 2 and attempt 3.
  const cold = cloneStoreForColdRestart(store);
  const r2 = makeReconciler(cold, {
    hosts: [host],
    dueSweep: {
      evidenceReaders: readers,
      executeSafeCompensation: async () => { compensations += 1; },
    },
  });
  await r2.reconcileAllExpiredRoomBatches(cold, Date.parse(s1.inconclusiveState.nextCheckAt));
  const s2 = await cold.getWorkOrder(room.sessionId, order.workOrderId);
  assert.equal(s2.inconclusiveState.attempts, 2);
  assert.equal(s2.inconclusiveState.deadlineAt, s1.inconclusiveState.deadlineAt, 'deadline must not slide across restart');

  await r2.reconcileAllExpiredRoomBatches(cold, Date.parse(s2.inconclusiveState.nextCheckAt));
  const s3 = await cold.getWorkOrder(room.sessionId, order.workOrderId);
  assert.equal(s3.inconclusiveState.status, INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED);
  assert.equal(s3.inconclusiveState.disposition, 'unconfirmed_bounded_handoff');
  assert.equal(s3.inconclusiveState.nextAction, 'inspect_unconfirmed_evidence');
  assert.equal(s3.inconclusiveState.ownerSessionId, room.sessionId);
  assert.ok(s3.inconclusiveState.exhaustedAt);
  assert.equal(s3.inconclusiveState.nextCheckAt, '');
  assert.equal(s3.slaRecovery.status, 'bounded_handoff');
  assert.equal(s3.slaRecovery.disposition, 'unconfirmed_bounded_handoff');
  assert.equal(s3.status, 'running', 'must never guess completed or failed on exhaustion');
  assert.equal(compensations, 0, 'exhausted unconfirmed state must never trigger side effects');

  // Sweeping far past deadline must not reopen the window or issue more reads.
  await r2.reconcileAllExpiredRoomBatches(cold, Date.parse(s1.inconclusiveState.deadlineAt) + 3_600_000);
  assert.equal(readCalls, 3, 'bounded read attempts must never reopen after exhaustion');
});

test('Issue #129: out-of-order and wrong-generation receipts are rejected without advancing goal; only trusted matching evidence converges', async () => {
  const store = new MemoryStore();
  const baseMs = Date.UTC(2026, 11, 15, 14, 0, 0);
  const room = await store.createSession({
    sessionId: 'sm_gen_guard',
    hostId: 'host-a',
    memberId: OWNER.memberId,
    isSuperMaster: true,
  });
  let order = await store.createWorkOrder(room.sessionId, {
    workOrderId: 'wo_gen_2',
    roomId: room.sessionId,
    priority: 'P0',
    status: 'running',
    batchAttempt: 2,
    verificationRunId: 'vr_2',
    headSha: SHA_2,
    targetHostIds: ['host-a'],
    dispatchedBySuperMasterSessionId: room.sessionId,
    generationStartedAt: new Date(baseMs).toISOString(),
    nodes: { 'host-a': { hostId: 'host-a', status: 'running', turnId: 't_gen2', startedAt: new Date(baseMs).toISOString() } },
  });

  // Establish an authoritative watermark at T+2m, seq=5 (in-flight).
  const wm = await recordIncomingWorkOrderReceipt({
    store,
    room,
    order,
    nowMs: baseMs + 2 * 60_000,
    receipt: {
      roomId: room.sessionId,
      workOrderId: order.workOrderId,
      batchAttempt: 2,
      turnId: 't_gen2',
      hostId: 'host-a',
      status: 'in_flight',
      seq: 5,
      observedAt: new Date(baseMs + 2 * 60_000).toISOString(),
    },
  });
  assert.equal(wm.accepted, true);
  // Enter inconclusive with that watermark so out-of-order checks compare against it.
  order = (await enterInconclusiveState({
    store,
    room,
    order: wm.workOrder,
    reason: 'missing_terminal_callback',
    evidenceGaps: ['current_generation_terminal_proof'],
    nowMs: baseMs + 2 * 60_000,
  })).workOrder;
  // Record the in-flight watermark on inconclusiveState directly via a trusted receipt.
  order = (await recordIncomingWorkOrderReceipt({
    store,
    room,
    order,
    nowMs: baseMs + 2 * 60_000,
    receipt: {
      roomId: room.sessionId,
      workOrderId: order.workOrderId,
      batchAttempt: 2,
      turnId: 't_gen2',
      hostId: 'host-a',
      status: 'in_flight',
      seq: 5,
      observedAt: new Date(baseMs + 2 * 60_000).toISOString(),
    },
  })).workOrder;

  const badReceipts = [
    { name: 'wrong_batch', receipt: { roomId: room.sessionId, workOrderId: order.workOrderId, batchAttempt: 1, turnId: 't_gen2', status: 'completed' }, expected: 'wrong_generation_batch' },
    { name: 'wrong_turn', receipt: { roomId: room.sessionId, workOrderId: order.workOrderId, batchAttempt: 2, turnId: 't_gen1', status: 'completed' }, expected: 'wrong_generation_turn' },
    { name: 'wrong_verifier_run', receipt: { roomId: room.sessionId, workOrderId: order.workOrderId, batchAttempt: 2, turnId: 't_gen2', verificationRunId: 'vr_1', status: 'completed' }, expected: 'wrong_generation_verification_run' },
    { name: 'wrong_head_sha', receipt: { roomId: room.sessionId, workOrderId: order.workOrderId, batchAttempt: 2, turnId: 't_gen2', headSha: SHA_1, status: 'completed' }, expected: 'head_sha_mismatch' },
    { name: 'out_of_order_time', receipt: { roomId: room.sessionId, workOrderId: order.workOrderId, batchAttempt: 2, turnId: 't_gen2', observedAt: new Date(baseMs + 60_000).toISOString(), status: 'completed' }, expected: 'out_of_order_receipt' },
    { name: 'out_of_order_seq', receipt: { roomId: room.sessionId, workOrderId: order.workOrderId, batchAttempt: 2, turnId: 't_gen2', seq: 3, observedAt: new Date(baseMs + 3 * 60_000).toISOString(), status: 'completed' }, expected: 'out_of_order_seq' },
    { name: 'missing_provenance', receipt: { status: 'completed' }, expected: 'missing_generation_provenance' },
  ];

  for (const item of badReceipts) {
    const check = validateReceiptGeneration(order, item.receipt, baseMs + 3 * 60_000);
    assert.equal(check.trusted, false, `${item.name} must be rejected`);
    assert.equal(check.reason, item.expected);
    const res = await recordIncomingWorkOrderReceipt({
      store,
      room,
      order,
      receipt: item.receipt,
      nowMs: baseMs + 3 * 60_000,
    });
    assert.equal(res.accepted, false, `${item.name} must not advance goal`);
    order = res.workOrder;
    assert.equal(order.status, 'running');
  }
  assert.ok(order.inconclusiveState.rejectedReceipts.length > 0, 'rejected receipts must be durably audited');

  // Trusted current-generation matching receipt advances goal cleanly.
  const good = await recordIncomingWorkOrderReceipt({
    store,
    room,
    order,
    nowMs: baseMs + 4 * 60_000,
    receipt: {
      roomId: room.sessionId,
      workOrderId: order.workOrderId,
      batchAttempt: 2,
      turnId: 't_gen2',
      verificationRunId: 'vr_2',
      headSha: SHA_2,
      hostId: 'host-a',
      seq: 6,
      status: 'completed',
      observedAt: new Date(baseMs + 4 * 60_000).toISOString(),
    },
  });
  assert.equal(good.accepted, true);
  assert.equal(good.workOrder.status, 'completed');
  assert.equal(good.workOrder.inconclusiveState.status, INCONCLUSIVE_STATUSES.RESOLVED_COMPLETED);
});

test('Issue #129: SLA breach upgrades attentionSince into owned recovery inheriting identity/generation/budget across restart; concurrent sweeps execute at most 1 safe compensation after confirmed non-execution', async (t) => {
  withOwnerMembers(t);
  const store = new MemoryStore();
  const baseMs = Date.UTC(2026, 11, 15, 15, 0, 0);
  const host = { hostId: 'host-sla', adapterType: 'copilot-cli', online: true };
  await store.saveAgentNode({ agentId: host.hostId, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await store.upsertHost(host);
  const room = await store.createSession({
    sessionId: 'sm_sla',
    hostId: host.hostId,
    memberId: OWNER.memberId,
    isSuperMaster: true,
  });

  // Order starts with a #31-style attentionSince reminder only, and an explicit recovery budget of 2.
  const order = await store.createWorkOrder(room.sessionId, {
    workOrderId: 'wo_sla_comp',
    roomId: room.sessionId,
    priority: 'P0',
    status: 'queued',
    batchAttempt: 2,
    attentionSince: new Date(baseMs - 60_000).toISOString(),
    recoveryBudget: { maxAttempts: 2, usedAttempts: 0 },
    targetHostIds: [host.hostId],
    dispatchedBySuperMasterSessionId: room.sessionId,
    createdAt: new Date(baseMs - 20 * 60_000).toISOString(),
    nodes: { [host.hostId]: { hostId: host.hostId, status: 'running', turnId: 't_sla_gen2' } },
  });
  const expectedGen = workOrderGeneration(order).key;

  let confirmedNotExecuted = false;
  const compensationCalls = [];
  const readers = {
    readDispatchEvidence: async () => (confirmedNotExecuted
      ? { status: 'ok', signal: 'not_executed', zeroSideEffect: true, detail: 'confirmed_never_dispatched' }
      : { status: 'missing', signal: 'unknown', detail: 'dispatch_state_unknown' }),
    readHostEvidence: async () => (confirmedNotExecuted
      ? { status: 'ok', signal: 'not_executed', adapterType: 'copilot-cli', detail: 'host_confirmed_turn_never_started' }
      : { status: 'unreadable', signal: 'unknown', adapterType: 'copilot-cli', detail: 'host_telemetry_delayed' }),
  };

  // Phase A: While unknown -> upgrades attentionSince into owned recovery action, strictly readonly (0 compensations).
  const r1 = makeReconciler(store, {
    hosts: [host],
    dueSweep: {
      evidenceReaders: readers,
      executeSafeCompensation: async (ctx) => {
        compensationCalls.push(ctx.compensationKey);
        return { detail: 're_dispatched_once' };
      },
    },
  });
  await r1.reconcileAllExpiredRoomBatches(store, baseMs);
  const afterProbe = await store.getWorkOrder(room.sessionId, order.workOrderId);
  assert.equal(afterProbe.attentionSince, order.attentionSince, 'must preserve original attentionSince');
  assert.ok(afterProbe.slaRecovery, 'must not leave attentionSince without a claimable recovery action');
  assert.equal(afterProbe.slaRecovery.workOrderId, order.workOrderId);
  assert.equal(afterProbe.slaRecovery.roomId, room.sessionId);
  assert.equal(afterProbe.slaRecovery.generationKey, expectedGen);
  assert.equal(afterProbe.slaRecovery.ownerSessionId, room.sessionId);
  assert.equal(afterProbe.slaRecovery.mode, 'readonly_probe');
  assert.deepEqual(
    {
      maxAttempts: afterProbe.slaRecovery.budget.maxAttempts,
      usedAttempts: afterProbe.slaRecovery.budget.usedAttempts,
      remainingAttempts: afterProbe.slaRecovery.budget.remainingAttempts,
    },
    { maxAttempts: 2, usedAttempts: 0, remainingAttempts: 2 },
  );
  assert.equal(compensationCalls.length, 0, 'unknown state must execute 0 side-effect compensations');

  // Phase B: Cold restart preserves actionId, generation, deadline, and budget.
  const cold = cloneStoreForColdRestart(store);
  confirmedNotExecuted = true;
  const r2 = makeReconciler(cold, {
    hosts: [host],
    dueSweep: {
      evidenceReaders: readers,
      executeSafeCompensation: async (ctx) => {
        compensationCalls.push(ctx.compensationKey);
        return { detail: 're_dispatched_once' };
      },
    },
  });

  // 4 concurrent sweeps after non-execution is confirmed -> AT MOST ONE effective compensation!
  const nextCheckMs = Date.parse(afterProbe.inconclusiveState.nextCheckAt);
  await Promise.all([
    r2.reconcileAllExpiredRoomBatches(cold, nextCheckMs),
    r2.reconcileAllExpiredRoomBatches(cold, nextCheckMs),
    r2.reconcileAllExpiredRoomBatches(cold, nextCheckMs),
    r2.reconcileAllExpiredRoomBatches(cold, nextCheckMs),
  ]);
  assert.equal(compensationCalls.length, 1, 'concurrent sweeps must produce at most 1 effective compensation');

  // Additional sweep later must not re-compensate the same generation.
  await r2.reconcileAllExpiredRoomBatches(cold, nextCheckMs + 60_000);
  assert.equal(compensationCalls.length, 1);

  const finalOrder = await cold.getWorkOrder(room.sessionId, order.workOrderId);
  assert.equal(finalOrder.slaRecovery.actionId, afterProbe.slaRecovery.actionId);
  assert.equal(finalOrder.slaRecovery.deadlineAt, afterProbe.slaRecovery.deadlineAt);
  assert.equal(finalOrder.slaRecovery.status, 'compensated');
  assert.equal(finalOrder.slaRecovery.budget.usedAttempts, 1);
  assert.equal(finalOrder.slaRecovery.budget.remainingAttempts, 1);
  assert.equal(finalOrder.recoveryBudget.usedAttempts, 1, 'persisted order recoveryBudget must carry across restarts/generations');
});

test('Issue #129: safety gates block compensation for L3 human approval, revoked ACL, and exhausted inherited budget', async () => {
  const baseMs = Date.UTC(2026, 11, 15, 16, 0, 0);
  const confirmedReaders = {
    readDispatchEvidence: async () => ({ status: 'ok', signal: 'not_executed', zeroSideEffect: true }),
    readHostEvidence: async () => ({ status: 'ok', signal: 'not_executed' }),
  };

  for (const scenario of ['l3_approval', 'revoked_acl', 'budget_exhausted']) {
    const store = new MemoryStore();
    const room = await store.createSession({
      sessionId: `sm_gate_${scenario}`,
      hostId: 'host-g',
      memberId: OWNER.memberId,
      isSuperMaster: true,
    });
    const order = await store.createWorkOrder(room.sessionId, {
      workOrderId: `wo_gate_${scenario}`,
      roomId: room.sessionId,
      priority: 'P0',
      status: 'blocked',
      slaDueAt: new Date(baseMs).toISOString(),
      targetHostIds: ['host-g'],
      dispatchedBySuperMasterSessionId: room.sessionId,
      ...(scenario === 'l3_approval' ? { pendingHumanApproval: true, escalationTier: 'needs_human_decision' } : {}),
      ...(scenario === 'budget_exhausted' ? { recoveryBudget: { maxAttempts: 2, usedAttempts: 2 } } : {}),
    });

    let compensations = 0;
    const res = await reconcileSlaOverdueWorkOrder({
      store,
      room,
      order,
      hostMap: new Map([['host-g', { hostId: 'host-g', online: true }]]),
      isHostOnline: () => true,
      evidenceReaders: confirmedReaders,
      authorizeOwner: scenario === 'revoked_acl' ? async () => false : async () => true,
      executeSafeCompensation: async () => { compensations += 1; },
      nowMs: baseMs,
    });

    assert.equal(compensations, 0, `${scenario} must execute 0 compensations`);
    assert.equal(res.mode, 'blocked_by_gate');
    assert.equal(res.workOrder.slaRecovery.status, 'blocked_by_gate');
    assert.ok(res.workOrder.slaRecovery.ownerSessionId, 'blocked recovery must still retain owner');
  }
});

test('Issue #129: tail-page P0 missed verifier handoff is recovered immediately without 15-min/32-item page starvation, and read errors enter Inconclusive', async (t) => {
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_MEMBERS_JSON = JSON.stringify([OWNER]);
  try {
    const store = new MemoryStore();
    const baseMs = Date.UTC(2026, 11, 15, 17, 0, 0);
    const host = { hostId: 'host-v', adapterType: 'dsh', online: true };
    await store.saveAgentNode({ agentId: host.hostId, adapterType: 'dsh', allowedMembers: [OWNER.memberId] });
    await store.upsertHost(host);
    const sm = await store.createSession({
      sessionId: 'sm_handoff_p0',
      hostId: host.hostId,
      memberId: OWNER.memberId,
      isSuperMaster: true,
    });
    const verifier = await store.createSession({
      sessionId: 'sm_verifier_child',
      hostId: host.hostId,
      memberId: OWNER.memberId,
      isSuperMaster: true,
      sessionRole: 'super_master_verifier',
      parentSuperMasterSessionId: sm.sessionId,
      targetWorkOrderRoomId: sm.sessionId,
      targetWorkOrderId: 'wo_zz_p0_handoff',
      verificationRunId: 'vrun_1',
    });
    await store.appendMessage(verifier.sessionId, {
      turnId: 't_vrun_1',
      role: 'assistant',
      status: 'completed',
      durationMs: 1000,
      content: 'Finished without verdict tag',
    });

    // 68 ordinary completed items (>2 pages of 32) precede the tail-page P0.
    for (let i = 0; i < 68; i += 1) {
      await store.createWorkOrder(sm.sessionId, {
        workOrderId: `done_${String(i).padStart(2, '0')}`,
        roomId: sm.sessionId,
        status: 'completed',
        verificationStatus: 'verified',
      });
    }
    await store.createWorkOrder(sm.sessionId, {
      workOrderId: 'wo_zz_p0_handoff',
      roomId: sm.sessionId,
      priority: 'P0',
      status: 'completed',
      verificationStatus: 'verifying',
      verificationRunId: 'vrun_1',
      verifierSessionId: verifier.sessionId,
      verifierHostId: host.hostId,
      verificationDeliveryKey: '1:0',
      verificationLeaseUntil: new Date(baseMs - 60_000).toISOString(),
      createdAt: new Date(baseMs - 5 * 60_000).toISOString(),
      targetHostIds: [host.hostId],
      dispatchedBySuperMasterSessionId: sm.sessionId,
    });

    // Case A: Read failure inside missed-handoff inspection enters persistent Inconclusive instead of silent drop.
    const origListMsg = store.listMessagePage.bind(store);
    let failRead = true;
    t.mock.method(store, 'listMessagePage', async (sid, opts) => {
      if (failRead && sid === verifier.sessionId) throw new Error('Storage read timeout');
      return origListMsg(sid, opts);
    });

    let triageWakes = 0;
    const reconciler = makeReconciler(store, {
      hosts: [host],
      onWakeTriage: async () => { triageWakes += 1; },
    });
    await reconciler.reconcileAllExpiredRoomBatches(store, baseMs);
    const afterReadFail = await store.getWorkOrder(sm.sessionId, 'wo_zz_p0_handoff');
    assert.equal(afterReadFail.inconclusiveState.status, INCONCLUSIVE_STATUSES.INCONCLUSIVE);
    assert.equal(afterReadFail.inconclusiveState.reason, 'source_unreadable');
    assert.ok(afterReadFail.inconclusiveState.evidenceGaps.includes('handoff_exit_or_receipt'));
    assert.equal(triageWakes, 0);

    // Case B: After transient read error clears, tail-page P0 missed handoff recovers automatically
    // on the next bounded retry tick without any manual reset.
    failRead = false;
    const retryAtMs = Date.parse(afterReadFail.inconclusiveState.nextCheckAt);
    assert.ok(Number.isFinite(retryAtMs) && retryAtMs > baseMs, 'transient handoff read error must schedule bounded retry');
    await reconciler.reconcileAllExpiredRoomBatches(store, retryAtMs);
    const recovered = await store.getWorkOrder(sm.sessionId, 'wo_zz_p0_handoff');
    assert.equal(recovered.triageAttempts, 1, 'tail-page P0 missed handoff must recover automatically after transient read error');
    assert.equal(recovered.inconclusiveState.status, INCONCLUSIVE_STATUSES.RESOLVED_COMPLETED, 'recovered handoff must resolve prior inconclusiveState rather than reopening one on the new generation');
    assert.equal(triageWakes, 1);
  } finally {
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
  }
});

test('Issue #129: classifyWorkOrderSweepState cleanly separates running, queued, retrying, blocked, and terminal', () => {
  assert.equal(classifyWorkOrderSweepState({ status: 'running' }), WORK_ORDER_SWEEP_STATES.RUNNING);
  assert.equal(classifyWorkOrderSweepState({ status: 'queued' }), WORK_ORDER_SWEEP_STATES.QUEUED);
  assert.equal(classifyWorkOrderSweepState({ status: 'queued_blocked' }), WORK_ORDER_SWEEP_STATES.QUEUED);
  assert.equal(classifyWorkOrderSweepState({ status: 'retrying' }), WORK_ORDER_SWEEP_STATES.RETRYING);
  assert.equal(classifyWorkOrderSweepState({ status: 'completed', verificationReworkPending: true }), WORK_ORDER_SWEEP_STATES.RETRYING);
  assert.equal(classifyWorkOrderSweepState({ status: 'blocked' }), WORK_ORDER_SWEEP_STATES.BLOCKED);
  assert.equal(classifyWorkOrderSweepState({ status: 'queued_blocked', dependencyState: 'permanently_blocked' }), WORK_ORDER_SWEEP_STATES.BLOCKED);
  assert.equal(classifyWorkOrderSweepState({ status: 'completed', verificationStatus: 'verified' }), WORK_ORDER_SWEEP_STATES.TERMINAL);
  assert.equal(classifyWorkOrderSweepState({ status: 'completed', inconclusiveState: { status: INCONCLUSIVE_STATUSES.RESOLVED_COMPLETED } }), WORK_ORDER_SWEEP_STATES.TERMINAL);
  assert.equal(classifyWorkOrderSweepState({ status: 'running', stoppedAt: '2026-12-15T00:00:00Z' }), WORK_ORDER_SWEEP_STATES.TERMINAL);
});

test('Critic P0 regressions: blocked_by_gate never falls through to reconcileOrder, concurrent queued_blocked compensates once, and overflow P0s never bypass Inconclusive in Phase 2', async (t) => {
  withOwnerMembers(t);
  const baseMs = Date.UTC(2026, 11, 15, 18, 0, 0);
  const confirmedReaders = {
    readDispatchEvidence: async () => ({ status: 'ok', signal: 'not_executed', zeroSideEffect: true }),
    readHostEvidence: async () => ({ status: 'ok', signal: 'not_executed' }),
  };

  // 1) blocked_by_gate must NOT fall through to promoteQueuedBlockedWorkOrder
  const store1 = new MemoryStore();
  const host = { hostId: 'host-c1', adapterType: 'copilot-cli', online: true };
  await store1.saveAgentNode({ agentId: host.hostId, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await store1.upsertHost(host);
  const room1 = await store1.createSession({ sessionId: 'sm_c1', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await store1.createWorkOrder(room1.sessionId, {
    workOrderId: 'wo_gate_qb',
    roomId: room1.sessionId,
    priority: 'P0',
    status: 'queued_blocked',
    slaDueAt: new Date(baseMs).toISOString(),
    pendingHumanApproval: true,
    escalationTier: 'needs_human_decision',
    targetHostIds: [host.hostId],
    dispatchedBySuperMasterSessionId: room1.sessionId,
  });
  let promoted1 = 0;
  const r1 = makeReconciler(store1, {
    hosts: [host],
    onPromote: async () => { promoted1 += 1; return { changed: true }; },
    dueSweep: { evidenceReaders: confirmedReaders, authorizeOwner: async () => false },
  });
  await r1.reconcileAllExpiredRoomBatches(store1, baseMs);
  assert.equal(promoted1, 0, 'blocked_by_gate must never fall through to promoteQueuedBlockedWorkOrder');
  assert.equal((await store1.getWorkOrder(room1.sessionId, 'wo_gate_qb')).slaRecovery.status, 'blocked_by_gate');

  // 2) 3 concurrent sweeps on confirmed-not-executed queued_blocked P0 execute default compensation at most once
  const store2 = new MemoryStore();
  await store2.saveAgentNode({ agentId: host.hostId, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await store2.upsertHost(host);
  const room2 = await store2.createSession({ sessionId: 'sm_c2', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await store2.createWorkOrder(room2.sessionId, {
    workOrderId: 'wo_conc_qb',
    roomId: room2.sessionId,
    priority: 'P0',
    status: 'queued_blocked',
    slaDueAt: new Date(baseMs).toISOString(),
    targetHostIds: [host.hostId],
    dispatchedBySuperMasterSessionId: room2.sessionId,
  });
  let promoted2 = 0;
  const r2 = makeReconciler(store2, {
    hosts: [host],
    onPromote: async () => {
      promoted2 += 1;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { changed: true };
    },
    dueSweep: { evidenceReaders: confirmedReaders },
  });
  await Promise.all([
    r2.reconcileAllExpiredRoomBatches(store2, baseMs),
    r2.reconcileAllExpiredRoomBatches(store2, baseMs),
    r2.reconcileAllExpiredRoomBatches(store2, baseMs),
  ]);
  assert.equal(promoted2, 1, 'concurrent sweeps must invoke promoteQueuedBlockedWorkOrder at most once');
  assert.equal((await store2.getWorkOrder(room2.sessionId, 'wo_conc_qb')).slaRecovery.status, 'compensated');

  // 3) 18 host-disconnected P0s (overflow past maxDuePerTick=16) must NOT trigger reconcileWorkOrderLiveness in Phase 2
  const store3 = new MemoryStore();
  const offHost = { hostId: 'host-off', adapterType: 'dsh', online: false };
  await store3.saveAgentNode({ agentId: offHost.hostId, adapterType: 'dsh', allowedMembers: [OWNER.memberId] });
  await store3.upsertHost(offHost);
  const room3 = await store3.createSession({ sessionId: 'sm_c3', hostId: offHost.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  for (let i = 0; i < 18; i += 1) {
    await store3.createWorkOrder(room3.sessionId, {
      workOrderId: `wo_p0_${String(i).padStart(2, '0')}`,
      roomId: room3.sessionId,
      priority: 'P0',
      status: 'running',
      targetHostIds: [offHost.hostId],
      dispatchedBySuperMasterSessionId: room3.sessionId,
      createdAt: new Date(baseMs - 60_000).toISOString(),
      nodes: { [offHost.hostId]: { hostId: offHost.hostId, status: 'running', turnId: `t_ov_${i}` } },
    });
  }
  const livenessIds = [];
  const r3 = makeReconciler(store3, {
    hosts: [offHost],
    onLiveness: async (_s, _rid, wo) => { livenessIds.push(wo.workOrderId); return wo; },
  });
  await r3.reconcileAllExpiredRoomBatches(store3, baseMs);
  assert.deepEqual(livenessIds, [], 'overflow host-disconnected P0s must wait for Phase 1 instead of bypassing Inconclusive in Phase 2');
});

test('Critic P0 regressions: resolveWorkOrderOwner fails closed on removed member, revoked host node, and storage ACL error; CAS re-verifies mid-probe ACL revocation', async (t) => {
  withOwnerMembers(t);
  const { resolveWorkOrderOwner } = require('../src/lib/dueWorkOrderSweep');
  const baseMs = Date.UTC(2026, 11, 15, 19, 0, 0);
  const store = new MemoryStore();
  const room = await store.createSession({ sessionId: 'sm_acl', hostId: 'host-revoked', memberId: 'removed-member', isSuperMaster: true });
  const order = await store.createWorkOrder(room.sessionId, {
    workOrderId: 'wo_acl_1',
    roomId: room.sessionId,
    priority: 'P0',
    status: 'queued',
    slaDueAt: new Date(baseMs).toISOString(),
    dispatchedBySuperMasterSessionId: room.sessionId,
    targetHostIds: ['host-revoked'],
  });
  assert.equal((await resolveWorkOrderOwner(store, room, order)).ok, false, 'removed member must fail closed');

  const roomOwner = await store.createSession({ sessionId: 'sm_acl_owner', hostId: 'host-revoked', memberId: OWNER.memberId, isSuperMaster: true });
  const orderOwner = await store.createWorkOrder(roomOwner.sessionId, {
    workOrderId: 'wo_acl_2',
    roomId: roomOwner.sessionId,
    priority: 'P0',
    status: 'queued',
    slaDueAt: new Date(baseMs).toISOString(),
    dispatchedBySuperMasterSessionId: roomOwner.sessionId,
    targetHostIds: ['host-revoked'],
  });
  assert.equal((await resolveWorkOrderOwner(store, roomOwner, orderOwner)).ok, false, 'deleted/revoked host node must fail closed');

  await store.saveAgentNode({ agentId: 'host-revoked', adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  assert.equal((await resolveWorkOrderOwner(store, roomOwner, orderOwner)).ok, true);

  // Mid-probe ACL revocation must block compensation inside the CAS claim!
  let compensations = 0;
  const res = await reconcileSlaOverdueWorkOrder({
    store,
    room: roomOwner,
    order: orderOwner,
    hostMap: new Map([['host-revoked', { hostId: 'host-revoked', online: true }]]),
    isHostOnline: () => true,
    evidenceReaders: {
      readDispatchEvidence: async () => {
        await store.deleteAgentNode('host-revoked');
        return { status: 'ok', signal: 'not_executed', zeroSideEffect: true };
      },
      readHostEvidence: async () => ({ status: 'ok', signal: 'not_executed' }),
    },
    executeSafeCompensation: async () => { compensations += 1; },
    nowMs: baseMs,
  });
  assert.equal(compensations, 0, 'mid-probe host ACL revocation must block compensation');
  assert.equal(res.mode, 'blocked_by_gate');

  // Storage failure on listAgentNodes must fail closed
  t.mock.method(store, 'listAgentNodes', async () => { throw new Error('Table unavailable'); });
  assert.equal((await resolveWorkOrderOwner(store, roomOwner, orderOwner)).ok, false, 'ACL read error must fail closed');
});

test('Critic P0 regressions: 16 exhausted/backed-off/converged P0s never starve a fresh tail-page P0', async () => {
  const store = new MemoryStore();
  const baseMs = Date.UTC(2026, 11, 15, 20, 0, 0);
  const host = { hostId: 'host-starve-fix', adapterType: 'copilot-cli', online: true };
  await store.saveAgentNode({ agentId: host.hostId, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await store.upsertHost(host);
  const room = await store.createSession({ sessionId: 'sm_no_starve', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });

  // Create 16 older already-exhausted P0s + 16 older backed-off P0s + 4 converged-completed P0s.
  for (let i = 0; i < 16; i += 1) {
    const wid = `wo_00_exh_${String(i).padStart(2, '0')}`;
    const order = await store.createWorkOrder(room.sessionId, {
      workOrderId: wid,
      roomId: room.sessionId,
      priority: 'P0',
      status: 'running',
      slaDueAt: new Date(baseMs - 30 * 60_000).toISOString(),
      targetHostIds: [host.hostId],
      dispatchedBySuperMasterSessionId: room.sessionId,
    });
    const genKey = workOrderGeneration(order).key;
    await store.mutateWorkOrder(room.sessionId, wid, () => ({
      patch: {
        inconclusiveState: { status: INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED, generationKey: genKey, exhaustedAt: new Date(baseMs - 5 * 60_000).toISOString(), nextCheckAt: '' },
        slaRecovery: { actionId: `a_${i}`, status: 'bounded_handoff', generationKey: genKey, nextCheckAt: '' },
      },
    }));
  }
  for (let i = 0; i < 16; i += 1) {
    const wid = `wo_01_backoff_${String(i).padStart(2, '0')}`;
    const order = await store.createWorkOrder(room.sessionId, {
      workOrderId: wid,
      roomId: room.sessionId,
      priority: 'P0',
      status: 'running',
      slaDueAt: new Date(baseMs - 20 * 60_000).toISOString(),
      targetHostIds: [host.hostId],
      dispatchedBySuperMasterSessionId: room.sessionId,
    });
    const genKey = workOrderGeneration(order).key;
    await store.mutateWorkOrder(room.sessionId, wid, () => ({
      patch: {
        inconclusiveState: {
          status: INCONCLUSIVE_STATUSES.INCONCLUSIVE, generationKey: genKey,
          nextCheckAt: new Date(baseMs + 5 * 60_000).toISOString(), deadlineAt: new Date(baseMs + 15 * 60_000).toISOString(),
        },
        slaRecovery: { actionId: `b_${i}`, status: 'probing', generationKey: genKey, nextCheckAt: new Date(baseMs + 5 * 60_000).toISOString() },
      },
    }));
  }

  // Fresh tail-page P0 due now!
  await store.createWorkOrder(room.sessionId, {
    workOrderId: 'wo_zz_fresh_p0',
    roomId: room.sessionId,
    priority: 'P0',
    status: 'running',
    slaDueAt: new Date(baseMs).toISOString(),
    targetHostIds: [host.hostId],
    dispatchedBySuperMasterSessionId: room.sessionId,
    nodes: { [host.hostId]: { hostId: host.hostId, status: 'running', turnId: 't_fresh' } },
  });

  const reconciler = makeReconciler(store, {
    hosts: [host],
    dueSweep: {
      maxDuePerTick: 16,
      evidenceReaders: {
        readDispatchEvidence: async () => ({ status: 'ok', signal: 'in_flight' }),
        readHostEvidence: async () => ({ status: 'ok', signal: 'in_flight' }),
      },
    },
  });
  const res = await reconciler.reconcileAllExpiredRoomBatches(store, baseMs);
  assert.equal(res.dueDiscovered, 1, 'exhausted and backed-off P0s must not occupy due execution slots');
  const fresh = await store.getWorkOrder(room.sessionId, 'wo_zz_fresh_p0');
  assert.ok(fresh.slaRecovery?.actionId, 'fresh tail-page P0 must be discovered on Tick 1');
  assert.ok(fresh.inconclusiveState?.status === INCONCLUSIVE_STATUSES.INCONCLUSIVE);
});

test('Critic P1/P2 regressions: stage-scoped receipts, strict confirmed_not_executed, handoff cursor drift, isolated merge error, closed boundaries, trackedDueIds retention, and per-probe timeout', async (t) => {
  withOwnerMembers(t);
  const { isClosedForSweep, probeWorkOrderEvidence, collectDuePriorityCandidates } = require('../src/lib/dueWorkOrderSweep');
  const baseMs = Date.UTC(2026, 11, 15, 21, 0, 0);

  // 1) Stage-scoped receipts: verifying order must NOT falsely resolve from prior worker main receipt;
  // active append must reject old main node turnId; blocked/system receipts must not resolve as completed.
  const storeStage = new MemoryStore();
  const host = { hostId: 'host-st', adapterType: 'copilot-cli', online: true };
  await storeStage.saveAgentNode({ agentId: host.hostId, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storeStage.upsertHost(host);
  const room = await storeStage.createSession({ sessionId: 'sm_st', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  const execSession = await storeStage.createSession({ sessionId: 'exec_st', hostId: host.hostId, memberId: OWNER.memberId });
  const { createHash } = require('node:crypto');
  const mainReceiptId = `m_wm_${createHash('sha256').update('t_main_old').digest('hex').slice(0, 40)}`;
  await storeStage.appendMessage(execSession.sessionId, {
    messageId: mainReceiptId,
    turnId: 't_main_old',
    role: 'assistant',
    status: 'completed',
    content: 'Worker finished',
  }, { insertOnly: true });

  const verifyingOrder = await storeStage.createWorkOrder(room.sessionId, {
    workOrderId: 'wo_verifying',
    roomId: room.sessionId,
    priority: 'P0',
    status: 'completed',
    verificationStatus: 'verifying',
    verificationRunId: 'vr_live',
    verifierHostId: host.hostId,
    targetHostIds: [host.hostId],
    dispatchedBySuperMasterSessionId: room.sessionId,
    nodes: { [host.hostId]: { hostId: host.hostId, execSessionId: execSession.sessionId, status: 'completed', turnId: 't_main_old' } },
  });
  const verProbe = await reconcileInconclusiveWorkOrder({
    store: storeStage,
    room,
    order: verifyingOrder,
    hostMap: new Map([[host.hostId, host]]),
    isHostOnline: () => true,
    nowMs: baseMs,
  });
  assert.notEqual(verProbe.verdict, 'confirmed_completed', 'prior worker receipt must not falsely complete a verifying order');

  const appendOrder = {
    roomId: room.sessionId,
    workOrderId: 'wo_app',
    batchAttempt: 1,
    status: 'running',
    nodes: { [host.hostId]: { hostId: host.hostId, status: 'completed', turnId: 't_main_old' } },
    appends: [{ appendId: 'app_2', status: 'running', turnId: 't_app_2' }],
  };
  assert.equal(validateReceiptGeneration(appendOrder, {
    roomId: room.sessionId, workOrderId: 'wo_app', batchAttempt: 1, turnId: 't_main_old', status: 'completed',
  }, baseMs).trusted, false, 'old main turnId must be rejected while append app_2 is active');
  assert.equal(validateReceiptGeneration(appendOrder, {
    roomId: room.sessionId, workOrderId: 'wo_app', batchAttempt: 1, turnId: 't_app_2', role: 'system', status: 'completed', executionError: 'crashed',
  }, baseMs).outcome, 'failed_or_interrupted');
  assert.equal(validateReceiptGeneration(appendOrder, {
    roomId: room.sessionId, workOrderId: 'wo_app', batchAttempt: 1, turnId: 't_app_2', role: 'assistant', status: 'completed', content: '[WORK_ORDER_BLOCKED] needs token',
  }, baseMs).outcome, 'failed_or_interrupted');
  assert.equal(validateReceiptGeneration({ roomId: room.sessionId, workOrderId: 'wo_empty_turns', batchAttempt: 1, verificationRunId: 'vr_2' }, {
    verificationRunId: 'vr_2', status: 'completed',
  }, baseMs).trusted, false, 'omitted workOrderId/batchAttempt must be rejected');

  // 2) Conflicting failed dispatch receipt + not_executed host signal must NOT return confirmed_not_executed
  const conflictObs = await probeWorkOrderEvidence({
    store: storeStage,
    room,
    order: { roomId: room.sessionId, workOrderId: 'wo_conf', batchAttempt: 1, nodes: { [host.hostId]: { hostId: host.hostId, turnId: 't_c' } } },
    generation: workOrderGeneration({ roomId: room.sessionId, workOrderId: 'wo_conf', batchAttempt: 1, nodes: { [host.hostId]: { hostId: host.hostId, turnId: 't_c' } } }),
    hostMap: new Map([[host.hostId, host]]),
    isHostOnline: () => true,
    evidenceReaders: {
      readDispatchEvidence: async () => ({
        status: 'ok',
        receipt: { roomId: room.sessionId, workOrderId: 'wo_conf', batchAttempt: 1, turnId: 't_c', status: 'failed' },
      }),
      readHostEvidence: async () => ({ status: 'ok', signal: 'not_executed' }),
    },
    nowMs: baseMs,
  });
  assert.equal(conflictObs.verdict, 'inconclusive', 'conflicting failed receipt must block confirmed_not_executed');

  // 3) Per-probe timeout must record probe_timeout and persist checkedSources instead of aborting sweep
  const timeoutObs = await probeWorkOrderEvidence({
    store: storeStage,
    room,
    order: { roomId: room.sessionId, workOrderId: 'wo_to', batchAttempt: 1 },
    generation: workOrderGeneration({ roomId: room.sessionId, workOrderId: 'wo_to', batchAttempt: 1 }),
    hostMap: new Map(),
    isHostOnline: () => false,
    signal: AbortSignal.timeout(5),
    evidenceReaders: {
      readDispatchEvidence: async () => { throw new DOMException('timed out', 'TimeoutError'); },
      readHostEvidence: async () => ({ status: 'unreadable', detail: 'offline' }),
    },
    nowMs: baseMs,
  });
  assert.equal(timeoutObs.verdict, 'inconclusive');
  assert.ok(timeoutObs.checkedSources.some((s) => s.detail === 'probe_timeout'));

  // 4) Closed boundaries & pending humanDecisions
  for (const patch of [
    { supersededByWorkOrderId: 'wo_next' },
    { continuationReservation: { key: 'k' } },
    { archivedAt: new Date(baseMs).toISOString() },
    { cancelledAt: new Date(baseMs).toISOString() },
    { revokedAt: new Date(baseMs).toISOString() },
  ]) {
    assert.equal(isClosedForSweep({ status: 'running', ...patch }), true);
  }
  const pendingHumanOrder = await storeStage.createWorkOrder(room.sessionId, {
    workOrderId: 'wo_pending_hd',
    roomId: room.sessionId,
    priority: 'P0',
    status: 'blocked',
    slaDueAt: new Date(baseMs).toISOString(),
    targetHostIds: [host.hostId],
    dispatchedBySuperMasterSessionId: room.sessionId,
    humanDecisions: [{ id: 'hd_1', status: 'pending' }],
  });
  let hdCompensations = 0;
  const hdRes = await reconcileSlaOverdueWorkOrder({
    store: storeStage,
    room,
    order: pendingHumanOrder,
    hostMap: new Map([[host.hostId, host]]),
    isHostOnline: () => true,
    evidenceReaders: {
      readDispatchEvidence: async () => ({ status: 'ok', signal: 'not_executed', zeroSideEffect: true }),
      readHostEvidence: async () => ({ status: 'ok', signal: 'not_executed' }),
    },
    executeSafeCompensation: async () => { hdCompensations += 1; },
    nowMs: baseMs,
  });
  assert.equal(hdCompensations, 0);
  assert.equal(hdRes.mode, 'blocked_by_gate');

  // 5) Transiently unreadable trackedDueIds must be retained instead of wiped
  const storeTrack = new MemoryStore();
  const trackRoom = await storeTrack.createSession({ sessionId: 'sm_tr', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await storeTrack.mutateSession(trackRoom.sessionId, () => ({ patch: { dueSweep: { trackedDueIds: ['wo_p0_known'] } } }));
  t.mock.method(storeTrack, 'getWorkOrder', async () => { throw new Error('transient get error'); });
  t.mock.method(storeTrack, 'listWorkOrders', async () => { throw new Error('transient list error'); });
  const disc = await collectDuePriorityCandidates({
    store: storeTrack,
    room: await storeTrack.getSession(trackRoom.sessionId),
    nowMs: baseMs,
    isHostOnline: () => true,
  });
  assert.deepEqual(disc.nextTrackedIds, ['wo_p0_known'], 'transiently unreadable trackedDueIds must not be wiped');

  // 6) 15-minute missedHandoffs cursor does NOT skip middle pages (wo_032..wo_095) when regularAfterOrderId advances faster
  const storeDrift = new MemoryStore();
  await storeDrift.saveAgentNode({ agentId: host.hostId, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storeDrift.upsertHost(host);
  const driftRoom = await storeDrift.createSession({ sessionId: 'sm_drift', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  for (let i = 0; i < 100; i += 1) {
    await storeDrift.createWorkOrder(driftRoom.sessionId, {
      workOrderId: `wo_${String(i).padStart(3, '0')}`,
      roomId: driftRoom.sessionId,
      status: 'running',
      targetHostIds: [host.hostId],
      nodes: { [host.hostId]: { hostId: host.hostId, status: 'running', turnId: `t_${i}` } },
    });
  }
  const driftReconciler = makeReconciler(storeDrift, { hosts: [host] });
  await driftReconciler.reconcileAllExpiredRoomBatches(storeDrift, baseMs);
  assert.equal((await storeDrift.getSession(driftRoom.sessionId)).handoffSweep.afterOrderId, 'wo_031');
  // Advance regular cursor to wo_095 before T+15m
  await driftReconciler.reconcileAllExpiredRoomBatches(storeDrift, baseMs + 60_000);
  await driftReconciler.reconcileAllExpiredRoomBatches(storeDrift, baseMs + 120_000);
  assert.equal((await storeDrift.getSession(driftRoom.sessionId)).dueSweep.regularAfterOrderId, 'wo_095');
  // At T+15m, handoffSweep must advance to wo_063 (NOT skip wo_032..wo_095 and reset to '')!
  await driftReconciler.reconcileAllExpiredRoomBatches(storeDrift, baseMs + 15 * 60_000);
  assert.equal((await storeDrift.getSession(driftRoom.sessionId)).handoffSweep.afterOrderId, 'wo_063');

  // 7) Single-item error in Phase-2 reconcileMergeReceipt on an inconclusive order must be isolated
  const storeMergeErr = new MemoryStore();
  await storeMergeErr.saveAgentNode({ agentId: host.hostId, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storeMergeErr.upsertHost(host);
  const mRoom = await storeMergeErr.createSession({ sessionId: 'sm_merr', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  const mOrder = await storeMergeErr.createWorkOrder(mRoom.sessionId, {
    workOrderId: 'wo_merr',
    roomId: mRoom.sessionId,
    status: 'completed',
    verificationStatus: 'verified',
    verificationStrategy: 'hub_unified_premerge',
    dispatchedBySuperMasterSessionId: mRoom.sessionId,
    mergeState: {
      status: 'merging',
      repo: 'org/repo',
      prNumber: 1,
      headSha: SHA_2,
      dispatchedAt: new Date(baseMs - 120_000).toISOString(),
      leaseUntil: new Date(baseMs - 60_000).toISOString(),
    },
  });
  const mGen = workOrderGeneration(mOrder).key;
  await storeMergeErr.mutateWorkOrder(mRoom.sessionId, mOrder.workOrderId, () => ({
    patch: {
      inconclusiveState: {
        status: INCONCLUSIVE_STATUSES.INCONCLUSIVE,
        generationKey: mGen,
        nextCheckAt: new Date(baseMs + 5 * 60_000).toISOString(),
        deadlineAt: new Date(baseMs + 15 * 60_000).toISOString(),
      },
    },
  }));
  t.mock.method(storeMergeErr, 'mutateWorkOrder', async () => { throw new Error('Transient table write 503'); });
  const mReconciler = makeReconciler(storeMergeErr, { hosts: [host] });
  const mRes = await mReconciler.reconcileAllExpiredRoomBatches(storeMergeErr, baseMs);
  assert.ok(mRes.workOrderErrors.some((e) => e.workOrderId === 'wo_merr'), 'merge receipt failure must be isolated into workOrderErrors');

  // 8) Concurrent sweep arriving while compensation is in-flight ('compensating') must NEVER overwrite status to 'blocked_by_gate' or 'probing'
  const storeCompRace = new MemoryStore();
  await storeCompRace.saveAgentNode({ agentId: host.hostId, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storeCompRace.upsertHost(host);
  const cRoom = await storeCompRace.createSession({ sessionId: 'sm_crace', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  const cOrder = await storeCompRace.createWorkOrder(cRoom.sessionId, {
    workOrderId: 'wo_crace',
    roomId: cRoom.sessionId,
    priority: 'P0',
    status: 'queued',
    slaDueAt: new Date(baseMs).toISOString(),
    targetHostIds: [host.hostId],
    dispatchedBySuperMasterSessionId: cRoom.sessionId,
  });
  let releaseComp;
  const compEntered = new Promise((resolve) => { releaseComp = resolve; });
  let finishComp;
  const holdComp = new Promise((resolve) => { finishComp = resolve; });
  let compCount = 0;
  const sweepA = reconcileSlaOverdueWorkOrder({
    store: storeCompRace,
    room: cRoom,
    order: cOrder,
    hostMap: new Map([[host.hostId, host]]),
    isHostOnline: () => true,
    evidenceReaders: {
      readDispatchEvidence: async () => ({ status: 'ok', signal: 'not_executed', zeroSideEffect: true }),
      readHostEvidence: async () => ({ status: 'ok', signal: 'not_executed' }),
    },
    executeSafeCompensation: async () => {
      compCount += 1;
      releaseComp();
      await holdComp;
      return { detail: 'ok' };
    },
    nowMs: baseMs,
  });
  const enteredOrDone = await Promise.race([
    compEntered.then(() => 'entered'),
    sweepA.then((res) => `exited:${res.mode}`),
  ]);
  assert.equal(enteredOrDone, 'entered', 'Sweep A must enter executeSafeCompensation');
  // While Sweep A holds status === 'compensating', Sweep B arrives and must NOT clobber status to 'blocked_by_gate'!
  const midOrder = await storeCompRace.getWorkOrder(cRoom.sessionId, cOrder.workOrderId);
  assert.equal(midOrder.slaRecovery.status, 'compensating');
  const sweepB = await reconcileSlaOverdueWorkOrder({
    store: storeCompRace,
    room: cRoom,
    order: midOrder,
    hostMap: new Map([[host.hostId, host]]),
    isHostOnline: () => true,
    evidenceReaders: {
      readDispatchEvidence: async () => ({ status: 'ok', signal: 'not_executed', zeroSideEffect: true }),
      readHostEvidence: async () => ({ status: 'ok', signal: 'not_executed' }),
    },
    executeSafeCompensation: async () => { compCount += 1; },
    nowMs: baseMs,
  });
  assert.equal(sweepB.mode, 'already_claimed');
  assert.equal((await storeCompRace.getWorkOrder(cRoom.sessionId, cOrder.workOrderId)).slaRecovery.status, 'compensating');
  finishComp();
  await sweepA;
  assert.equal(compCount, 1);
  assert.equal((await storeCompRace.getWorkOrder(cRoom.sessionId, cOrder.workOrderId)).slaRecovery.status, 'compensated');
});

test('Critic Round-2 regressions: enabled=false & room archive fail closed, stale verificationLeaseUntil does not trap rework, generation-scoped inconclusive/slaRecovery never poison newer generations, checkpoint.handoff obeys pause gates, promoted queued_blocked is not orphaned, and object dependencyState is blocked', async (t) => {
  withOwnerMembers(t);
  const { resolveWorkOrderOwner, isInconclusiveDue } = require('../src/lib/dueWorkOrderSweep');
  const baseMs = Date.UTC(2026, 11, 15, 22, 0, 0);

  // 1) Non-SuperMaster room: enabled=false host node & mid-probe room archival fail closed
  const storeAcl = new MemoryStore();
  await storeAcl.saveAgentNode({ agentId: 'host-dis', enabled: false, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  const grpRoom = await storeAcl.createSession({
    sessionId: 'room_dis', kind: 'room', memberId: OWNER.memberId, leadHostId: 'host-dis', participants: ['host-dis'],
  });
  const grpOrder = await storeAcl.createWorkOrder(grpRoom.sessionId, {
    workOrderId: 'wo_dis', roomId: grpRoom.sessionId, status: 'queued', targetHostIds: ['host-dis'],
  });
  assert.equal((await resolveWorkOrderOwner(storeAcl, grpRoom, grpOrder)).ok, false, 'enabled: false node must fail closed');
  await storeAcl.saveAgentNode({ agentId: 'host-dis', enabled: true, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  assert.equal((await resolveWorkOrderOwner(storeAcl, grpRoom, grpOrder)).ok, true);
  await storeAcl.mutateSession(grpRoom.sessionId, () => ({ patch: { archivedAt: new Date(baseMs).toISOString() } }));
  assert.equal((await resolveWorkOrderOwner(storeAcl, grpRoom, grpOrder)).ok, false, 'mid-probe room archive must fail closed even with stale room snapshot');

  // 2) Stale verificationLeaseUntil from an earlier verification must NOT trap rework in Inconclusive
  const storeRework = new MemoryStore();
  const host = { hostId: 'host-rw', adapterType: 'copilot-cli', online: true };
  await storeRework.saveAgentNode({ agentId: host.hostId, enabled: true, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storeRework.upsertHost(host);
  const rwRoom = await storeRework.createSession({ sessionId: 'sm_rw', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await storeRework.createWorkOrder(rwRoom.sessionId, {
    workOrderId: 'wo_rw',
    roomId: rwRoom.sessionId,
    priority: 'P0',
    status: 'completed',
    verificationStatus: 'reworking',
    verificationReworkPending: true,
    verificationLeaseUntil: new Date(baseMs - 5 * 60_000).toISOString(),
    createdAt: new Date(baseMs - 4 * 60_000).toISOString(),
    targetHostIds: [host.hostId],
    dispatchedBySuperMasterSessionId: rwRoom.sessionId,
  });
  let reworkCalls = 0;
  const rwReconciler = createRoomBatchReconciler({
    getStore: () => storeRework,
    sendToGroup: async () => ({ sent: true }),
    loadNodeAndHostMaps: async () => ({ hostMap: new Map([[host.hostId, host]]), nodeMap: new Map() }),
    isHostOnline: () => true,
    canMemberDispatchHost: () => ({ allowed: true }),
    buildParticipantInfos: () => [],
    buildGroupTimelinePayload: () => ({}),
    checkParticipantRepoDispatchReady: () => ({ ready: true }),
    dispatchTurnStartReliably: async () => ({ sent: true }),
    reconcileWorkOrderLiveness: async (_s, _r, wo) => wo,
    triggerSuperMasterWorkOrderVerification: async () => {},
    returnVerifierRework: async () => { reworkCalls += 1; },
    wakeTriage: async () => {},
  });
  await rwReconciler.reconcileAllExpiredRoomBatches(storeRework, baseMs);
  assert.equal(reworkCalls, 1, 'stale verificationLeaseUntil must not trap verificationReworkPending in Inconclusive');
  assert.equal((await storeRework.getWorkOrder(rwRoom.sessionId, 'wo_rw')).inconclusiveState, undefined);

  // 3) Stale Gen-1 inconclusiveState / slaRecovery must NOT poison completed+verified or healthy Gen-2 orders
  const staleVerified = {
    roomId: 'sm_sg', workOrderId: 'wo_sg', priority: 'P0', status: 'completed',
    verificationStatus: 'verified', verificationRunId: 'vr_done', batchAttempt: 1,
    inconclusiveState: { status: INCONCLUSIVE_STATUSES.INCONCLUSIVE, generationKey: 'sm_sg|wo_sg|b1|a0:|v0:|t0', nextCheckAt: new Date(baseMs - 1000).toISOString() },
  };
  assert.equal(classifyWorkOrderSweepState(staleVerified), WORK_ORDER_SWEEP_STATES.TERMINAL);
  assert.equal(isInconclusiveDue(staleVerified, baseMs), false);

  const storeGen2 = new MemoryStore();
  await storeGen2.saveAgentNode({ agentId: host.hostId, enabled: true, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storeGen2.upsertHost(host);
  const g2Room = await storeGen2.createSession({ sessionId: 'sm_g2', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await storeGen2.createWorkOrder(g2Room.sessionId, {
    workOrderId: 'wo_g2',
    roomId: g2Room.sessionId,
    priority: 'P0',
    status: 'retrying',
    batchAttempt: 2,
    slaDueAt: new Date(baseMs + 60 * 60_000).toISOString(),
    targetHostIds: [host.hostId],
    dispatchedBySuperMasterSessionId: g2Room.sessionId,
    slaRecovery: { actionId: 'old_gen1', generationKey: 'sm_g2|wo_g2|b1|a0:|v0:|t0', status: 'probing' },
  });
  const g2Res = await makeReconciler(storeGen2, { hosts: [host] }).reconcileAllExpiredRoomBatches(storeGen2, baseMs);
  assert.equal(g2Res.slaRecoveriesCreated, 0, 'Gen-1 slaRecovery must not falsely breach Gen-2 before Gen-2 slaDueAt');

  // 4) 15-min checkpoint.handoff must NOT bypass exhausted_unconfirmed / blocked_by_gate pause
  const storeHoGate = new MemoryStore();
  await storeHoGate.saveAgentNode({ agentId: host.hostId, enabled: true, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storeHoGate.upsertHost(host);
  const hoRoom = await storeHoGate.createSession({ sessionId: 'sm_hog', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  const hoVer = await storeHoGate.createSession({
    sessionId: 'sm_hog_v', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true,
    sessionRole: 'super_master_verifier', parentSuperMasterSessionId: hoRoom.sessionId,
    targetWorkOrderRoomId: hoRoom.sessionId, targetWorkOrderId: 'wo_hog', verificationRunId: 'vr_hog',
  });
  await storeHoGate.appendMessage(hoVer.sessionId, { turnId: 't_vr_hog', role: 'assistant', status: 'completed', durationMs: 500, content: 'Done' });
  const hoOrder = await storeHoGate.createWorkOrder(hoRoom.sessionId, {
    workOrderId: 'wo_hog', roomId: hoRoom.sessionId, priority: 'P0', status: 'completed',
    verificationStatus: 'verifying', verificationRunId: 'vr_hog', verifierSessionId: hoVer.sessionId,
    verifierHostId: host.hostId, verificationDeliveryKey: '1:0',
    verificationLeaseUntil: new Date(baseMs - 60_000).toISOString(),
    createdAt: new Date(baseMs - 5 * 60_000).toISOString(),
    targetHostIds: [host.hostId], dispatchedBySuperMasterSessionId: hoRoom.sessionId,
  });
  const hoGen = workOrderGeneration(hoOrder).key;
  await storeHoGate.mutateWorkOrder(hoRoom.sessionId, 'wo_hog', () => ({
    patch: {
      inconclusiveState: { status: INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED, generationKey: hoGen, exhaustedAt: new Date(baseMs - 1000).toISOString(), nextCheckAt: '' },
      slaRecovery: { actionId: 'a_hog', status: 'blocked_by_gate', generationKey: hoGen, nextCheckAt: '' },
    },
  }));
  let hoWakes = 0;
  await makeReconciler(storeHoGate, { hosts: [host], onWakeTriage: async () => { hoWakes += 1; } })
    .reconcileAllExpiredRoomBatches(storeHoGate, baseMs);
  assert.equal(hoWakes, 0, 'checkpoint.handoff must obey exhausted_unconfirmed / blocked_by_gate pause');

  // 5) Promoted queued_blocked -> running via defaultSafeCompensationExecutor is NOT orphaned on later ticks
  const storePromo = new MemoryStore();
  await storePromo.saveAgentNode({ agentId: host.hostId, enabled: true, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storePromo.upsertHost(host);
  const pRoom = await storePromo.createSession({ sessionId: 'sm_promo', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await storePromo.createWorkOrder(pRoom.sessionId, {
    workOrderId: 'wo_promo', roomId: pRoom.sessionId, priority: 'P0', status: 'queued_blocked',
    slaDueAt: new Date(baseMs).toISOString(), targetHostIds: [host.hostId], dispatchedBySuperMasterSessionId: pRoom.sessionId,
  });
  let promoLiveness = 0;
  let promoVerify = 0;
  const pReconciler = makeReconciler(storePromo, {
    hosts: [host],
    onPromote: async (s, rid, wid) => {
      await s.mutateWorkOrder(rid, wid, () => ({
        patch: { status: 'running', dequeuedAt: new Date(baseMs).toISOString(), nodes: { [host.hostId]: { hostId: host.hostId, status: 'running', turnId: 't_promo' } } },
      }));
      return { changed: true };
    },
    onLiveness: async (_s, _r, wo) => { promoLiveness += 1; return wo; },
    onVerify: async () => { promoVerify += 1; },
    dueSweep: {
      evidenceReaders: {
        readDispatchEvidence: async () => ({ status: 'ok', signal: 'not_executed', zeroSideEffect: true }),
        readHostEvidence: async () => ({ status: 'ok', signal: 'not_executed' }),
      },
    },
  });
  await pReconciler.reconcileAllExpiredRoomBatches(storePromo, baseMs);
  assert.equal((await storePromo.getWorkOrder(pRoom.sessionId, 'wo_promo')).status, 'running');
  // Next tick: promoted running order must be monitored by reconcileWorkOrderLiveness!
  await pReconciler.reconcileAllExpiredRoomBatches(storePromo, baseMs + 60_000);
  assert.ok(promoLiveness >= 1, 'promoted queued_blocked -> running order must not be orphaned from liveness reconciliation');
  // Once worker finishes with pending_verification, verifier must be triggered!
  await storePromo.mutateWorkOrder(pRoom.sessionId, 'wo_promo', () => ({
    patch: { status: 'completed', verificationStatus: 'pending_verification', nodes: { [host.hostId]: { hostId: host.hostId, status: 'completed', turnId: 't_promo' } } },
  }));
  await pReconciler.reconcileAllExpiredRoomBatches(storePromo, baseMs + 120_000);
  assert.ok(promoVerify >= 1, 'promoted completed order must not be orphaned from verification');

  // 6) Object-shaped production dependencyState { status: 'permanently_blocked' } is classified as BLOCKED
  assert.equal(
    classifyWorkOrderSweepState({ status: 'queued_blocked', dependencyState: { status: 'permanently_blocked' } }),
    WORK_ORDER_SWEEP_STATES.BLOCKED,
  );
});

test('Critic Round-3 regressions: default production readers promote SLA-breached queued_blocked & allow retries after non-dispatch state updates, in-place preparing->verifying handoff clears inconclusiveState, rolled-over Super Master stays authorized, verifying with verificationDeadlineAt discovers missed handoff <=5m, and Gen-1 seq watermark does not block Gen-2', async (t) => {
  withOwnerMembers(t);
  const { classifyDueWorkOrder, resolveWorkOrderOwner } = require('../src/lib/dueWorkOrderSweep');
  const baseMs = Date.UTC(2026, 11, 15, 23, 0, 0);
  const host = { hostId: 'host-r3', adapterType: 'copilot-cli', online: true };

  // 1) Default production readers (no custom evidenceReaders) promote SLA-breached queued_blocked,
  // and non-dispatch state update ({ changed: true, state: 'no_healthy_host' }) does NOT permanently deadlock promotion.
  const storeQb = new MemoryStore();
  await storeQb.saveAgentNode({ agentId: host.hostId, enabled: true, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storeQb.upsertHost(host);
  const qbRoom = await storeQb.createSession({ sessionId: 'sm_qb_prod', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await storeQb.createWorkOrder(qbRoom.sessionId, {
    workOrderId: 'wo_qb_prod',
    roomId: qbRoom.sessionId,
    priority: 'P0',
    status: 'queued_blocked',
    slaDueAt: new Date(baseMs).toISOString(),
    targetHostIds: [host.hostId],
    dispatchedBySuperMasterSessionId: qbRoom.sessionId,
  });
  let qbPromoteCalls = 0;
  let hostReady = false;
  const qbReconciler = makeReconciler(storeQb, {
    hosts: [host],
    onPromote: async (s, rid, wid) => {
      qbPromoteCalls += 1;
      if (!hostReady) return { changed: true, state: 'no_healthy_host' };
      await s.mutateWorkOrder(rid, wid, () => ({
        patch: { status: 'running', dequeuedAt: new Date(baseMs + 60_000).toISOString(), nodes: { [host.hostId]: { hostId: host.hostId, status: 'running', turnId: 't_qb_run' } } },
      }));
      return { changed: true, state: 'dispatched' };
    },
  });
  await qbReconciler.reconcileAllExpiredRoomBatches(storeQb, baseMs);
  assert.equal(qbPromoteCalls, 1, 'default readers must confirm queued_blocked not_executed and attempt promotion');
  const afterWait = await storeQb.getWorkOrder(qbRoom.sessionId, 'wo_qb_prod');
  assert.equal(afterWait.slaRecovery.compensationDetail, 'dependencies_waiting');
  hostReady = true;
  await qbReconciler.reconcileAllExpiredRoomBatches(storeQb, baseMs + 60_000);
  assert.equal(qbPromoteCalls, 2, 'Phase 2 must retry promotion after non-dispatched state update');
  assert.equal((await storeQb.getWorkOrder(qbRoom.sessionId, 'wo_qb_prod')).status, 'running');

  // 2) In-place preparing -> verifying handoff recovery clears transient inconclusiveState instead of stamping RESOLVED_COMPLETED
  const storePrep = new MemoryStore();
  await storePrep.saveAgentNode({ agentId: host.hostId, enabled: true, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storePrep.upsertHost(host);
  const prepRoom = await storePrep.createSession({ sessionId: 'sm_prep', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  const prepVer = await storePrep.createSession({
    sessionId: 'sm_prep_v', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true,
    sessionRole: 'super_master_verifier', parentSuperMasterSessionId: prepRoom.sessionId,
    targetWorkOrderRoomId: prepRoom.sessionId, targetWorkOrderId: 'wo_prep', verificationRunId: 'vr_prep',
  });
  await storePrep.createWorkOrder(prepRoom.sessionId, {
    workOrderId: 'wo_prep', roomId: prepRoom.sessionId, priority: 'P0', status: 'completed',
    verificationStatus: 'preparing', verificationRunId: 'vr_prep', verifierSessionId: prepVer.sessionId,
    verifierHostId: host.hostId, verificationDeliveryKey: '1:0',
    verificationLeaseUntil: new Date(baseMs - 60_000).toISOString(),
    createdAt: new Date(baseMs - 3 * 60_000).toISOString(),
    targetHostIds: [host.hostId], dispatchedBySuperMasterSessionId: prepRoom.sessionId,
  });
  const origListPage = storePrep.listMessagePage.bind(storePrep);
  let failPrepRead = true;
  t.mock.method(storePrep, 'listMessagePage', async (sid, opts) => {
    if (failPrepRead && sid === prepVer.sessionId) throw new Error('Transient prep read error');
    return origListPage(sid, opts);
  });
  const prepReconciler = makeReconciler(storePrep, {
    hosts: [host],
    onVerify: async (s, rid, wo) => {
      await s.mutateWorkOrder(rid, wo.workOrderId, () => ({
        patch: { verificationStatus: 'verifying', verificationLeaseUntil: new Date(baseMs + 10 * 60_000).toISOString() },
      }));
    },
  });
  await prepReconciler.reconcileAllExpiredRoomBatches(storePrep, baseMs);
  const prepErr = await storePrep.getWorkOrder(prepRoom.sessionId, 'wo_prep');
  assert.equal(prepErr.inconclusiveState.status, INCONCLUSIVE_STATUSES.INCONCLUSIVE);
  failPrepRead = false;
  await prepReconciler.reconcileAllExpiredRoomBatches(storePrep, Date.parse(prepErr.inconclusiveState.nextCheckAt));
  const prepRecovered = await storePrep.getWorkOrder(prepRoom.sessionId, 'wo_prep');
  assert.equal(prepRecovered.verificationStatus, 'verifying');
  assert.equal(prepRecovered.inconclusiveState, null, 'in-place same-generation recovery must clear transient inconclusiveState');
  assert.equal(
    classifyDueWorkOrder(prepRecovered, baseMs + 20 * 60_000, new Map([[host.hostId, { ...host, online: false }]]), () => false).isPriorityDue,
    true,
    'subsequent SLA breach / host offline on resumed verifying order must remain discoverable',
  );

  // 3) Rolled-over Super Master session remains authorized via active successor
  const storeRoll = new MemoryStore();
  await storeRoll.saveAgentNode({ agentId: host.hostId, enabled: true, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  const smOld = await storeRoll.createSession({ sessionId: 'sm_roll_old', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  const smNew = await storeRoll.createSession({ sessionId: 'sm_roll_new', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await storeRoll.mutateSession(smOld.sessionId, () => ({
    patch: { archivedAt: new Date(baseMs - 60_000).toISOString(), nextSessionId: smNew.sessionId },
  }));
  const rollOrder = await storeRoll.createWorkOrder(smOld.sessionId, {
    workOrderId: 'wo_roll', roomId: smOld.sessionId, status: 'queued',
    dispatchedBySuperMasterSessionId: smOld.sessionId, targetHostIds: [host.hostId],
  });
  const rollOwner = await resolveWorkOrderOwner(storeRoll, await storeRoll.getSession(smOld.sessionId), rollOrder);
  assert.equal(rollOwner.ok, true, 'rolled-over Super Master work order must resolve active successor');
  assert.equal(rollOwner.ownerSessionId, smNew.sessionId);

  // 4) Production verifying P0 with verificationDeadlineAt (+30m) and expired verificationLeaseUntil (-1m) is due immediately (<=5m)
  const prodVerifying = {
    roomId: 'sm_v', workOrderId: 'wo_v_p0', priority: 'P0', status: 'completed',
    verificationStatus: 'verifying', verificationRunId: 'vr_1', verifierSessionId: 'sv_1',
    verificationDeliveryKey: '1:0',
    verificationLeaseUntil: new Date(baseMs - 60_000).toISOString(),
    verificationDeadlineAt: new Date(baseMs + 27 * 60_000).toISOString(),
    createdAt: new Date(baseMs - 3 * 60_000).toISOString(),
  };
  const verDue = classifyDueWorkOrder(prodVerifying, baseMs);
  assert.equal(verDue.isPriorityDue, true, 'expired verificationLeaseUntil on verifying P0 must trigger priority_missed_handoff even when verificationDeadlineAt is +27m');
  assert.ok(verDue.reasons.includes('priority_missed_handoff'));

  // 5) Stale Gen-1 lastAuthoritativeSeq watermark must NOT reject valid Gen-2 receipt with lower seq
  const gen2Order = {
    roomId: 'sm_w', workOrderId: 'wo_w', batchAttempt: 2, status: 'running',
    nodes: { [host.hostId]: { hostId: host.hostId, status: 'running', turnId: 't_g2', startedAt: new Date(baseMs).toISOString() } },
    inconclusiveState: {
      status: INCONCLUSIVE_STATUSES.INCONCLUSIVE,
      generationKey: 'sm_w|wo_w|b1|a0:|v0:|t0',
      lastAuthoritativeSeq: 10,
      lastAuthoritativeEventAt: new Date(baseMs + 10_000).toISOString(),
    },
  };
  const g2Check = validateReceiptGeneration(gen2Order, {
    roomId: 'sm_w', workOrderId: 'wo_w', batchAttempt: 2, turnId: 't_g2', seq: 2,
    status: 'completed', observedAt: new Date(baseMs + 5_000).toISOString(),
  }, baseMs + 20_000);
  assert.equal(g2Check.trusted, true, 'Gen-1 watermark must not reject valid Gen-2 receipt');
  assert.equal(g2Check.outcome, 'completed');
});

test('Critic Round-4 regressions: long-running P0 completing >=18m still triggers verification & follow-up, transient read error on active verifying P0 clears on healthy read without wedging, verifying P0 probes verifier host/session and honors verificationDeadlineAt, and late LEAD_TRIAGE wakes cleanly', async (t) => {
  withOwnerMembers(t);
  const { probeWorkOrderEvidence } = require('../src/lib/dueWorkOrderSweep');
  const baseMs = Date.UTC(2026, 11, 16, 0, 0, 0);
  const workerHost = { hostId: 'host-worker', adapterType: 'copilot-cli', online: true };
  const verifierHost = { hostId: 'host-verifier', adapterType: 'dsh', online: true };

  // 1) Long-running P0 (>=18m) exhausts exec-stage probes, then completes normally -> verification & follow-up MUST fire!
  const storeLong = new MemoryStore();
  await storeLong.saveAgentNode({ agentId: workerHost.hostId, enabled: true, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storeLong.upsertHost(workerHost);
  const longRoom = await storeLong.createSession({ sessionId: 'sm_long', hostId: workerHost.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await storeLong.createWorkOrder(longRoom.sessionId, {
    workOrderId: 'wo_long_p0',
    roomId: longRoom.sessionId,
    priority: 'P0',
    status: 'running',
    batchAttempt: 1,
    startedAt: new Date(baseMs).toISOString(),
    createdAt: new Date(baseMs).toISOString(),
    targetHostIds: [workerHost.hostId],
    dispatchedBySuperMasterSessionId: longRoom.sessionId,
    nodes: { [workerHost.hostId]: { hostId: workerHost.hostId, status: 'running', turnId: 't_long', startedAt: new Date(baseMs).toISOString() } },
  });
  let longVerifyCalls = 0;
  let longFollowupCalls = 0;
  const longReconciler = createRoomBatchReconciler({
    getStore: () => storeLong,
    sendToGroup: async () => ({ sent: true }),
    loadNodeAndHostMaps: async (s) => {
      const nodes = await s.listAgentNodes();
      return { hostMap: new Map([[workerHost.hostId, workerHost]]), nodeMap: new Map(nodes.map((n) => [n.agentId, n])) };
    },
    isHostOnline: () => true,
    canMemberDispatchHost: () => ({ allowed: true }),
    buildParticipantInfos: () => [],
    buildGroupTimelinePayload: () => ({}),
    checkParticipantRepoDispatchReady: () => ({ ready: true }),
    dispatchTurnStartReliably: async () => ({ sent: true }),
    reconcileWorkOrderLiveness: async (_s, _r, wo) => wo,
    triggerSuperMasterWorkOrderVerification: async () => { longVerifyCalls += 1; },
    returnVerifierRework: async () => {},
    wakeTriage: async () => {},
    flushFollowupBatches: async () => { longFollowupCalls += 1; },
  });
  await longReconciler.reconcileAllExpiredRoomBatches(storeLong, baseMs + 15 * 60_000);
  await longReconciler.reconcileAllExpiredRoomBatches(storeLong, baseMs + 16 * 60_000);
  await longReconciler.reconcileAllExpiredRoomBatches(storeLong, baseMs + 18 * 60_000);
  const exhaustedExec = await storeLong.getWorkOrder(longRoom.sessionId, 'wo_long_p0');
  assert.equal(exhaustedExec.inconclusiveState.status, INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED);
  assert.equal(exhaustedExec.slaRecovery.status, 'bounded_handoff');

  // Worker completes cleanly at T+19m -> phase advances to pending_verif; verification & follow-up MUST run!
  await storeLong.mutateWorkOrder(longRoom.sessionId, 'wo_long_p0', () => ({
    patch: {
      status: 'completed',
      completedAt: new Date(baseMs + 19 * 60_000).toISOString(),
      verificationStatus: 'pending_verification',
      nodes: { [workerHost.hostId]: { hostId: workerHost.hostId, status: 'completed', turnId: 't_long', completedAt: new Date(baseMs + 19 * 60_000).toISOString() } },
      followupHook: { status: 'registered', wakeOnTerminal: true },
    },
  }));
  await longReconciler.reconcileAllExpiredRoomBatches(storeLong, baseMs + 20 * 60_000);
  assert.equal(longVerifyCalls, 1, 'completed long-running P0 must trigger verification');
  assert.equal(longFollowupCalls, 1, 'completed long-running P0 must flush pending follow-ups');

  // 2) Single transient listMessagePage error while verifier is still running clears on healthy read and recovers when verifier later exits
  const storeTrans = new MemoryStore();
  await storeTrans.saveAgentNode({ agentId: workerHost.hostId, enabled: true, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storeTrans.saveAgentNode({ agentId: verifierHost.hostId, enabled: true, adapterType: 'dsh', allowedMembers: [OWNER.memberId] });
  await storeTrans.upsertHost(workerHost);
  await storeTrans.upsertHost(verifierHost);
  const trRoom = await storeTrans.createSession({ sessionId: 'sm_trv', hostId: workerHost.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  const trVer = await storeTrans.createSession({
    sessionId: 'sm_trv_child', hostId: verifierHost.hostId, memberId: OWNER.memberId, isSuperMaster: true,
    sessionRole: 'super_master_verifier', parentSuperMasterSessionId: trRoom.sessionId,
    targetWorkOrderRoomId: trRoom.sessionId, targetWorkOrderId: 'wo_trv', verificationRunId: 'vr_trv',
  });
  await storeTrans.mutateSession(trVer.sessionId, () => ({ patch: { queueActiveTurns: { t_vr_trv: { startedAt: new Date(baseMs).toISOString() } } } }));
  const trOrder = await storeTrans.createWorkOrder(trRoom.sessionId, {
    workOrderId: 'wo_trv', roomId: trRoom.sessionId, priority: 'P0', status: 'completed',
    verificationStatus: 'verifying', verificationRunId: 'vr_trv', verifierSessionId: trVer.sessionId,
    verifierHostId: verifierHost.hostId, verificationDeliveryKey: '1:0',
    verificationStartedAt: new Date(baseMs + 12 * 60_000).toISOString(),
    verificationLeaseUntil: new Date(baseMs + 14 * 60_000).toISOString(),
    verificationDeadlineAt: new Date(baseMs + 42 * 60_000).toISOString(),
    createdAt: new Date(baseMs).toISOString(),
    targetHostIds: [workerHost.hostId], dispatchedBySuperMasterSessionId: trRoom.sessionId,
  });

  // Verify defaultReadHostEvidence probes verifierHostId / verifierSessionId (sees active turn as in_flight)
  const verHostObs = await probeWorkOrderEvidence({
    store: storeTrans,
    room: trRoom,
    order: trOrder,
    generation: workOrderGeneration(trOrder),
    hostMap: new Map([[workerHost.hostId, workerHost], [verifierHost.hostId, verifierHost]]),
    isHostOnline: () => true,
    nowMs: baseMs + 15 * 60_000,
  });
  assert.equal(verHostObs.verdict, 'confirmed_in_flight', 'defaultReadHostEvidence must probe verifierSessionId/verifierHostId during verifying');

  const origTrList = storeTrans.listMessagePage.bind(storeTrans);
  let failOnce = true;
  t.mock.method(storeTrans, 'listMessagePage', async (sid, opts) => {
    if (failOnce && sid === trVer.sessionId) {
      failOnce = false;
      throw new Error('Transient 503');
    }
    return origTrList(sid, opts);
  });
  let trWakes = 0;
  const trReconciler = makeReconciler(storeTrans, {
    hosts: [workerHost, verifierHost],
    onWakeTriage: async () => { trWakes += 1; },
  });
  // T+15m: single transient error -> enters Inconclusive (attempts: 1)
  await trReconciler.reconcileAllExpiredRoomBatches(storeTrans, baseMs + 15 * 60_000);
  assert.equal((await storeTrans.getWorkOrder(trRoom.sessionId, 'wo_trv')).inconclusiveState.status, INCONCLUSIVE_STATUSES.INCONCLUSIVE);
  // T+16m & T+18m: healthy reads while verifier is still running -> clears inconclusiveState cleanly, does NOT burn attempts or wedge!
  await trReconciler.reconcileAllExpiredRoomBatches(storeTrans, baseMs + 16 * 60_000);
  assert.equal((await storeTrans.getWorkOrder(trRoom.sessionId, 'wo_trv')).inconclusiveState, null);
  await trReconciler.reconcileAllExpiredRoomBatches(storeTrans, baseMs + 18 * 60_000);
  assert.equal((await storeTrans.getWorkOrder(trRoom.sessionId, 'wo_trv')).inconclusiveState, null);
  // T+19m: verifier exits without verdict -> T+20m recovers immediately!
  await storeTrans.appendMessage(trVer.sessionId, { turnId: 't_vr_trv', role: 'assistant', status: 'completed', durationMs: 1200, content: 'Done without verdict' });
  await trReconciler.reconcileAllExpiredRoomBatches(storeTrans, baseMs + 20 * 60_000);
  assert.equal(trWakes, 1, 'verifier exit after earlier transient read error must recover immediately');
  assert.equal((await storeTrans.getWorkOrder(trRoom.sessionId, 'wo_trv')).triageAttempts, 1);

  // 3) Un-woken LEAD_TRIAGE P0 entering triage past createdAt + 15m wakes cleanly (both default SLA & explicit past slaDueAt)
  const storeTriage = new MemoryStore();
  await storeTriage.saveAgentNode({ agentId: workerHost.hostId, enabled: true, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storeTriage.upsertHost(workerHost);
  const tgRoom = await storeTriage.createSession({ sessionId: 'sm_tg', hostId: workerHost.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await storeTriage.createWorkOrder(tgRoom.sessionId, {
    workOrderId: 'wo_tg_default', roomId: tgRoom.sessionId, priority: 'P0', status: 'failed',
    triageState: 'needs_lead_triage', verificationStatus: 'needs_lead_triage', triageAttempts: 1,
    createdAt: new Date(baseMs).toISOString(), lastTriagedAt: new Date(baseMs + 16 * 60_000).toISOString(),
    targetHostIds: [workerHost.hostId], dispatchedBySuperMasterSessionId: tgRoom.sessionId,
  });
  await storeTriage.createWorkOrder(tgRoom.sessionId, {
    workOrderId: 'wo_tg_explicit_sla', roomId: tgRoom.sessionId, priority: 'P0', status: 'failed',
    triageState: 'needs_lead_triage', verificationStatus: 'needs_lead_triage', triageAttempts: 1,
    slaDueAt: new Date(baseMs + 15 * 60_000).toISOString(),
    createdAt: new Date(baseMs).toISOString(), lastTriagedAt: new Date(baseMs + 16 * 60_000).toISOString(),
    targetHostIds: [workerHost.hostId], dispatchedBySuperMasterSessionId: tgRoom.sessionId,
  });
  const wokenIds = [];
  const tgReconciler = makeReconciler(storeTriage, {
    hosts: [workerHost],
    onWakeTriage: async (_s, wo) => { wokenIds.push(wo.workOrderId); },
  });
  await tgReconciler.reconcileAllExpiredRoomBatches(storeTriage, baseMs + 17 * 60_000);
  assert.ok(wokenIds.includes('wo_tg_default'), 'late LEAD_TRIAGE P0 with default SLA must wake immediately');
  assert.ok(wokenIds.includes('wo_tg_explicit_sla'), 'late un-dispatched LEAD_TRIAGE P0 with explicit breached slaDueAt must wake once via safe compensation');
});

test('Critic Round-5 regressions: triage checks SM host & TRIAGE_DEADLINE_MS, deferred dueHandback survives parent busy, distinct triage/triage_handback/rework_pending phases prevent collisions, verifying deadline beats 60s jitter, SLA-breached rework_pending & pending_verif recover cleanly, and node completedAt/inconclusive-only attentionSince are respected', async (t) => {
  withOwnerMembers(t);
  const { resolveSlaDeadlineMs } = require('../src/lib/dueWorkOrderSweep');
  const baseMs = Date.UTC(2026, 11, 16, 1, 0, 0);
  const offlineWorker = { hostId: 'host-w-off', adapterType: 'copilot-cli', online: false };
  const smHost = { hostId: 'host-sm-on', adapterType: 'dsh', online: true };

  // 1) Dispatched LEAD_TRIAGE on online SM host with offline worker host must NOT enter host_disconnected Inconclusive
  // and must run wakeTriage at lastTriagedAt + 15m (TRIAGE_DEADLINE_MS).
  const storeT1 = new MemoryStore();
  await storeT1.saveAgentNode({ agentId: smHost.hostId, enabled: true, adapterType: 'dsh', allowedMembers: [OWNER.memberId] });
  await storeT1.saveAgentNode({ agentId: offlineWorker.hostId, enabled: true, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storeT1.upsertHost(smHost);
  await storeT1.upsertHost(offlineWorker);
  const sm1 = await storeT1.createSession({ sessionId: 'sm_r5_t1', hostId: smHost.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await storeT1.createWorkOrder(sm1.sessionId, {
    workOrderId: 'wo_r5_triage_disp', roomId: sm1.sessionId, priority: 'P0', status: 'offline',
    triageState: 'needs_lead_triage', verificationStatus: 'needs_lead_triage',
    triageAttempts: 1, triageWakeSessionId: 'child_triage_1',
    lastTriagedAt: new Date(baseMs).toISOString(), createdAt: new Date(baseMs - 2 * 60_000).toISOString(),
    targetHostIds: [offlineWorker.hostId], dispatchedBySuperMasterSessionId: sm1.sessionId,
  });
  let triageWakes1 = 0;
  const rT1 = makeReconciler(storeT1, {
    hosts: [smHost, offlineWorker],
    onWakeTriage: async () => { triageWakes1 += 1; },
  });
  await rT1.reconcileAllExpiredRoomBatches(storeT1, baseMs + 2 * 60_000);
  await rT1.reconcileAllExpiredRoomBatches(storeT1, baseMs + 15 * 60_000);
  assert.ok(triageWakes1 >= 2, 'dispatched LEAD_TRIAGE on online SM host must invoke wakeTriage through TRIAGE_DEADLINE_MS');
  assert.equal((await storeT1.getWorkOrder(sm1.sessionId, 'wo_r5_triage_disp')).inconclusiveState, undefined);

  // 2) Deferred dueHandback (parent busy at T+15m..18m, idle at T+19m) must NOT be trapped by SLA probing
  const storeHb = new MemoryStore();
  await storeHb.saveAgentNode({ agentId: smHost.hostId, enabled: true, adapterType: 'dsh', allowedMembers: [OWNER.memberId] });
  await storeHb.upsertHost(smHost);
  const smHb = await storeHb.createSession({ sessionId: 'sm_r5_hb', hostId: smHost.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await storeHb.mutateSession(smHb.sessionId, () => ({ patch: { queuePaused: true } })); // parent busy / user recovery
  await storeHb.createWorkOrder(smHb.sessionId, {
    workOrderId: 'wo_r5_hb', roomId: smHb.sessionId, priority: 'P0', status: 'failed',
    verificationStatus: 'lead_triage_incomplete', triageState: '', triageAttempts: 1,
    triageParentHandbackAttempt: 0, triageParentHandbackLeaseUntil: 0,
    lastTriagedAt: new Date(baseMs).toISOString(), createdAt: new Date(baseMs - 60_000).toISOString(),
    targetHostIds: [smHost.hostId], dispatchedBySuperMasterSessionId: smHb.sessionId,
  });
  let hbWakes = 0;
  const rHb = makeReconciler(storeHb, { hosts: [smHost], onWakeTriage: async () => { hbWakes += 1; } });
  await rHb.reconcileAllExpiredRoomBatches(storeHb, baseMs + 15 * 60_000);
  await rHb.reconcileAllExpiredRoomBatches(storeHb, baseMs + 18 * 60_000);
  await storeHb.mutateSession(smHb.sessionId, () => ({ patch: { queuePaused: false } })); // parent idle at T+19m
  await rHb.reconcileAllExpiredRoomBatches(storeHb, baseMs + 20 * 60_000);
  assert.ok(hbWakes >= 1, 'deferred dueHandback must recover once parent becomes idle');

  // 3) Distinct lifecycle phases: LEAD_TRIAGE vs LEAD_TRIAGE_INCOMPLETE, verifying vs verificationReworkPending
  const baseObj = { roomId: 'r', workOrderId: 'w', batchAttempt: 1, triageAttempts: 1, verificationRunId: 'vr1' };
  assert.notEqual(
    workOrderGeneration({ ...baseObj, triageState: 'needs_lead_triage', verificationStatus: 'needs_lead_triage' }).key,
    workOrderGeneration({ ...baseObj, triageState: '', verificationStatus: 'lead_triage_incomplete' }).key,
  );
  assert.notEqual(
    workOrderGeneration({ ...baseObj, verificationStatus: 'verifying' }).key,
    workOrderGeneration({ ...baseObj, verificationStatus: 'rejected', verificationReworkPending: true }).key,
  );

  // 4) SLA-breached verificationReworkPending and SLA-breached pending_verif after rework append / failed delivery recover cleanly
  const storeRwSla = new MemoryStore();
  await storeRwSla.saveAgentNode({ agentId: smHost.hostId, enabled: true, adapterType: 'dsh', allowedMembers: [OWNER.memberId] });
  await storeRwSla.upsertHost(smHost);
  const smRw = await storeRwSla.createSession({ sessionId: 'sm_r5_rw', hostId: smHost.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await storeRwSla.createWorkOrder(smRw.sessionId, {
    workOrderId: 'wo_r5_rework', roomId: smRw.sessionId, priority: 'P0', status: 'completed',
    verificationStatus: 'rejected', verificationReworkPending: true,
    slaDueAt: new Date(baseMs).toISOString(),
    verifiedAt: new Date(baseMs - 60_000).toISOString(),
    targetHostIds: [smHost.hostId], dispatchedBySuperMasterSessionId: smRw.sessionId,
    appends: [{ appendId: 'app_1', status: 'completed', startedAt: new Date(baseMs - 5 * 60_000).toISOString(), completedAt: new Date(baseMs - 2 * 60_000).toISOString() }],
  });
  await storeRwSla.createWorkOrder(smRw.sessionId, {
    workOrderId: 'wo_r5_pending_verif', roomId: smRw.sessionId, priority: 'P0', status: 'failed',
    verificationStatus: 'pending_delivery', slaDueAt: new Date(baseMs).toISOString(),
    targetHostIds: [smHost.hostId], dispatchedBySuperMasterSessionId: smRw.sessionId,
    nodes: { [smHost.hostId]: { hostId: smHost.hostId, status: 'failed', completedAt: new Date(baseMs - 2 * 60_000).toISOString() } },
  });
  let r5ReworkCalls = 0;
  let r5VerifyCalls = 0;
  const rRw = createRoomBatchReconciler({
    getStore: () => storeRwSla,
    sendToGroup: async () => ({ sent: true }),
    loadNodeAndHostMaps: async (s) => ({ hostMap: new Map([[smHost.hostId, smHost]]), nodeMap: new Map((await s.listAgentNodes()).map((n) => [n.agentId, n])) }),
    isHostOnline: () => true,
    canMemberDispatchHost: () => ({ allowed: true }),
    buildParticipantInfos: () => [],
    buildGroupTimelinePayload: () => ({}),
    checkParticipantRepoDispatchReady: () => ({ ready: true }),
    dispatchTurnStartReliably: async () => ({ sent: true }),
    reconcileWorkOrderLiveness: async (_s, _r, wo) => wo,
    triggerSuperMasterWorkOrderVerification: async () => { r5VerifyCalls += 1; },
    returnVerifierRework: async () => { r5ReworkCalls += 1; },
    wakeTriage: async () => {},
  });
  await rRw.reconcileAllExpiredRoomBatches(storeRwSla, baseMs + 60_000);
  assert.equal(r5ReworkCalls, 1, 'SLA-breached verificationReworkPending must execute returnVerifierRework via safe compensation');
  assert.equal(r5VerifyCalls, 1, 'SLA-breached pending_delivery/pending_verification must execute verification via safe compensation');

  // 5) Verifying P0 crossing verificationDeadlineAt with 60s+ sweep jitter still triggers deterministic timeout recovery
  const storeJit = new MemoryStore();
  await storeJit.saveAgentNode({ agentId: smHost.hostId, enabled: true, adapterType: 'dsh', allowedMembers: [OWNER.memberId] });
  await storeJit.upsertHost(smHost);
  const smJit = await storeJit.createSession({ sessionId: 'sm_r5_jit', hostId: smHost.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await storeJit.createWorkOrder(smJit.sessionId, {
    workOrderId: 'wo_r5_jit', roomId: smJit.sessionId, priority: 'P0', status: 'completed',
    verificationStatus: 'verifying', verificationRunId: 'vr_jit', verifierHostId: smHost.hostId,
    verificationDeadlineAt: new Date(baseMs + 40 * 60_000).toISOString(),
    createdAt: new Date(baseMs).toISOString(),
    targetHostIds: [smHost.hostId], dispatchedBySuperMasterSessionId: smJit.sessionId,
  });
  let jitWakes = 0;
  const rJit = makeReconciler(storeJit, { hosts: [smHost], onWakeTriage: async () => { jitWakes += 1; } });
  await rJit.reconcileAllExpiredRoomBatches(storeJit, baseMs + 41 * 60_000 + 1000);
  assert.equal(jitWakes, 1, 'verifying P0 crossing verificationDeadlineAt + 61s jitter must still trigger deterministic timeout recovery');

  // 6) pending_verif anchor uses production nodes[].completedAt and ignores prior-gen inconclusive-only attentionSince
  const nodeDoneMs = baseMs + 20 * 60_000;
  const prodPending = {
    roomId: 'sm_p', workOrderId: 'wo_p', priority: 'P0', status: 'completed',
    verificationStatus: 'pending_verification',
    attentionSince: new Date(baseMs + 15 * 60_000).toISOString(),
    inconclusiveState: { status: INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED, generationKey: 'sm_p|wo_p|b1|a0:|v0:|t0' },
    updatedAt: new Date(baseMs + 25 * 60_000).toISOString(),
    nodes: { h1: { hostId: 'h1', status: 'completed', completedAt: new Date(nodeDoneMs).toISOString() } },
  };
  assert.equal(resolveSlaDeadlineMs(prodPending), nodeDoneMs + 15 * 60_000);
});

test('Critic Round-6 regressions: CI-in-flight pending_verif & host_restart grace retry via waiting details, serial verification honors verificationSerial.deadlineAt, triage_pending->triage advances generation, append/retry startedAt anchors SLA, and LEAD_TRIAGE_INCOMPLETE reads triageParentSessionId & accepts triageParentHostId', async (t) => {
  withOwnerMembers(t);
  const { probeWorkOrderEvidence, resolveSlaDeadlineMs } = require('../src/lib/dueWorkOrderSweep');
  const baseMs = Date.UTC(2026, 11, 16, 2, 0, 0);
  const host = { hostId: 'host-r6', adapterType: 'copilot-cli', online: true };
  const smHost = { hostId: 'host-r6-sm', adapterType: 'dsh', online: true };

  // 1) pending_verif with CI in-flight: stays verification_waiting and starts verification once CI passes!
  const storeCi = new MemoryStore();
  await storeCi.saveAgentNode({ agentId: host.hostId, enabled: true, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storeCi.upsertHost(host);
  const ciRoom = await storeCi.createSession({ sessionId: 'sm_r6_ci', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await storeCi.createWorkOrder(ciRoom.sessionId, {
    workOrderId: 'wo_r6_ci', roomId: ciRoom.sessionId, priority: 'P0', status: 'completed',
    verificationStatus: 'pending_delivery', completedAt: new Date(baseMs).toISOString(),
    targetHostIds: [host.hostId], dispatchedBySuperMasterSessionId: ciRoom.sessionId,
  });
  let ciPassed = false;
  let verifyStarted = 0;
  const ciReconciler = makeReconciler(storeCi, {
    hosts: [host],
    onVerify: async (s, rid, wo) => {
      if (!ciPassed) return null; // simulates CI still pending
      verifyStarted += 1;
      await s.mutateWorkOrder(rid, wo.workOrderId, () => ({
        patch: { verificationStatus: 'verifying', verificationRunId: 'vr_ci_1' },
      }));
      return wo;
    },
  });
  await ciReconciler.reconcileAllExpiredRoomBatches(storeCi, baseMs + 15 * 60_000);
  assert.equal((await storeCi.getWorkOrder(ciRoom.sessionId, 'wo_r6_ci')).slaRecovery.compensationDetail, 'verification_waiting');
  ciPassed = true;
  await ciReconciler.reconcileAllExpiredRoomBatches(storeCi, baseMs + 16 * 60_000);
  assert.equal(verifyStarted, 1, 'pending_verif must start verification once CI passes');
  assert.equal((await storeCi.getWorkOrder(ciRoom.sessionId, 'wo_r6_ci')).verificationStatus, 'verifying');

  // 2) Serial verification: stale 1:0 verificationSerial does NOT deadlock 1:1 rework delivery;
  // active matching serial verification honors deadlineAt (+5m), ignores prior pending_verif attentionSince, and reconciles past deadlineAt+5m.
  const serialOrder = {
    roomId: 'sm_ser', workOrderId: 'wo_ser', priority: 'P0', status: 'completed', batchAttempt: 1,
    verificationStatus: 'pending_verification', completedAt: new Date(baseMs).toISOString(),
    verificationSerial: { sessionId: 'sm_ser', turnId: 't_ser', deliveryKey: '1:0', deadlineAt: new Date(baseMs + 30 * 60_000).toISOString() },
  };
  assert.equal(resolveSlaDeadlineMs(serialOrder), baseMs + 35 * 60_000);

  // Prior pending_verif attentionSince (T+15m) must NOT prematurely breach a 1-min-old verifying_serial (started T+16m, deadline T+46m)
  const serialFromPending = {
    roomId: 'sm_ser', workOrderId: 'wo_ser_from_p', priority: 'P0', status: 'completed', batchAttempt: 1,
    verificationStatus: 'pending_verification', completedAt: new Date(baseMs).toISOString(),
    attentionSince: new Date(baseMs + 15 * 60_000).toISOString(),
    slaRecovery: { actionId: 'a_pv', status: 'compensated', generationKey: 'sm_ser|wo_ser_from_p|b1|a0:|v0:|t0|ppending_verif:' },
    verificationSerial: { sessionId: 'sm_ser', turnId: 't_ser_2', deliveryKey: '1:0', deadlineAt: new Date(baseMs + 46 * 60_000).toISOString() },
  };
  assert.equal(resolveSlaDeadlineMs(serialFromPending), baseMs + 51 * 60_000);

  // Stale 1:0 verificationSerial on a completed 1:1 rework delivery must classify as pending_verif and trigger verification!
  const storeSer = new MemoryStore();
  await storeSer.saveAgentNode({ agentId: host.hostId, enabled: true, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storeSer.upsertHost(host);
  const serRoom = await storeSer.createSession({ sessionId: 'sm_r6_ser', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await storeSer.createWorkOrder(serRoom.sessionId, {
    workOrderId: 'wo_ser_rework', roomId: serRoom.sessionId, priority: 'P0', status: 'completed', batchAttempt: 1,
    verificationStatus: 'pending_delivery',
    appends: [{ appendId: 'app_1', status: 'completed', startedAt: new Date(baseMs + 35 * 60_000).toISOString(), completedAt: new Date(baseMs + 39 * 60_000).toISOString() }],
    verificationSerial: { sessionId: serRoom.sessionId, turnId: 't_old', deliveryKey: '1:0', deadlineAt: new Date(baseMs + 30 * 60_000).toISOString() },
    targetHostIds: [host.hostId], dispatchedBySuperMasterSessionId: serRoom.sessionId,
  });
  await storeSer.createWorkOrder(serRoom.sessionId, {
    workOrderId: 'wo_ser_late_timeout', roomId: serRoom.sessionId, priority: 'P0', status: 'completed', batchAttempt: 1,
    verificationStatus: 'pending_verification',
    appends: [{ appendId: 'app_1', status: 'completed', completedAt: new Date(baseMs).toISOString() }],
    verificationSerial: { sessionId: serRoom.sessionId, turnId: 't_ser_active', deliveryKey: '1:1', deadlineAt: new Date(baseMs + 30 * 60_000).toISOString() },
    targetHostIds: [host.hostId], dispatchedBySuperMasterSessionId: serRoom.sessionId,
  });
  const serVerifiedIds = [];
  const serReconciler = makeReconciler(storeSer, {
    hosts: [host],
    onVerify: async (s, rid, wo) => {
      serVerifiedIds.push(wo.workOrderId);
      await s.mutateWorkOrder(rid, wo.workOrderId, () => ({
        patch: { triageState: 'needs_lead_triage', verificationStatus: 'needs_lead_triage', triageAttempts: 1 },
      }));
    },
  });
  await serReconciler.reconcileAllExpiredRoomBatches(storeSer, baseMs + 40 * 60_000);
  assert.ok(serVerifiedIds.includes('wo_ser_rework'), 'stale 1:0 verificationSerial must not deadlock 1:1 rework verification');
  assert.ok(serVerifiedIds.includes('wo_ser_late_timeout'), 'active verifying_serial past deadlineAt+5m must still trigger deterministic serial timeout reconciliation');

  // 3) triage_pending -> triage advances generationKey; host_restart waiting_reconnect uses triage_waiting and resumes after 45s grace
  assert.notEqual(
    workOrderGeneration({ roomId: 'r', workOrderId: 'w', triageState: 'needs_lead_triage', triageAttempts: 1 }).key,
    workOrderGeneration({ roomId: 'r', workOrderId: 'w', triageState: 'needs_lead_triage', triageAttempts: 1, triageWakeSessionId: 'child_1' }).key,
  );
  const storeGrace = new MemoryStore();
  await storeGrace.saveAgentNode({ agentId: host.hostId, enabled: true, adapterType: 'copilot-cli', allowedMembers: [OWNER.memberId] });
  await storeGrace.upsertHost(host);
  const gRoom = await storeGrace.createSession({ sessionId: 'sm_r6_grace', hostId: host.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await storeGrace.createWorkOrder(gRoom.sessionId, {
    workOrderId: 'wo_r6_grace', roomId: gRoom.sessionId, priority: 'P0', status: 'failed',
    triageState: 'needs_lead_triage', verificationStatus: 'needs_lead_triage', triageAttempts: 1,
    slaDueAt: new Date(baseMs).toISOString(), targetHostIds: [host.hostId], dispatchedBySuperMasterSessionId: gRoom.sessionId,
  });
  let graceExpired = false;
  let resumedAfterGrace = 0;
  const gReconciler = makeReconciler(storeGrace, {
    hosts: [host],
    onWakeTriage: async (s, wo) => {
      if (!graceExpired) return { outcome: 'waiting_reconnect' };
      resumedAfterGrace += 1;
      await s.mutateWorkOrder(wo.roomId, wo.workOrderId, () => ({ patch: { triageWakeSessionId: 'child_resumed', triageDeliveredAttempt: 1 } }));
      return wo;
    },
  });
  await gReconciler.reconcileAllExpiredRoomBatches(storeGrace, baseMs + 10_000);
  assert.equal((await storeGrace.getWorkOrder(gRoom.sessionId, 'wo_r6_grace')).slaRecovery.compensationDetail, 'triage_waiting');
  graceExpired = true;
  await gReconciler.reconcileAllExpiredRoomBatches(storeGrace, baseMs + 70_000);
  assert.equal(resumedAfterGrace, 1, 'host_restart grace order must resume once 45s grace expires');

  // 4) Active rework append & retryWorkOrder (batchAttempt: 2) anchor SLA on append.startedAt / nodes[].startedAt
  assert.equal(resolveSlaDeadlineMs({
    roomId: 'r', workOrderId: 'w_app', priority: 'P0', status: 'running',
    startedAt: new Date(baseMs).toISOString(),
    appends: [{ appendId: 'a1', status: 'running', startedAt: new Date(baseMs + 18 * 60_000).toISOString() }],
  }), baseMs + 33 * 60_000);
  assert.equal(resolveSlaDeadlineMs({
    roomId: 'r', workOrderId: 'w_ret', priority: 'P0', status: 'running', batchAttempt: 2,
    startedAt: new Date(baseMs).toISOString(),
    nodes: { h1: { hostId: 'h1', status: 'running', startedAt: new Date(baseMs + 20 * 60_000).toISOString() } },
  }), baseMs + 35 * 60_000);

  // 5) LEAD_TRIAGE_INCOMPLETE probes triageParentSessionId (not stale triageWakeSessionId) & accepts triageParentHostId
  const storeHbProbe = new MemoryStore();
  const parentSess = await storeHbProbe.createSession({ sessionId: 'sm_r6_parent', hostId: smHost.hostId, memberId: OWNER.memberId, isSuperMaster: true });
  await storeHbProbe.mutateSession(parentSess.sessionId, () => ({ patch: { superMasterActiveTurns: { t_hb_1: { startedAt: new Date(baseMs).toISOString() } } } }));
  const hbOrder = {
    roomId: parentSess.sessionId, workOrderId: 'wo_r6_hbp', status: 'failed', batchAttempt: 1,
    verificationStatus: 'lead_triage_incomplete', triageState: '', triageAttempts: 1,
    triageWakeSessionId: 'sm_triage_old_closed', triageParentSessionId: parentSess.sessionId,
    triageParentHostId: smHost.hostId, triageParentTurnId: 't_hb_1', triageParentHandbackAttempt: 1,
    targetHostIds: ['host-worker-off'],
  };
  const hbObs = await probeWorkOrderEvidence({
    store: storeHbProbe,
    room: parentSess,
    order: hbOrder,
    generation: workOrderGeneration(hbOrder),
    hostMap: new Map([[smHost.hostId, smHost], ['host-worker-off', { hostId: 'host-worker-off', online: false }]]),
    isHostOnline: (h) => Boolean(h?.online),
    nowMs: baseMs + 60_000,
  });
  assert.equal(hbObs.verdict, 'confirmed_in_flight', 'LEAD_TRIAGE_INCOMPLETE must read triageParentSessionId instead of stale triageWakeSessionId');
  assert.equal(validateReceiptGeneration(hbOrder, {
    roomId: parentSess.sessionId, workOrderId: 'wo_r6_hbp', batchAttempt: 1, turnId: 't_hb_1',
    hostId: smHost.hostId, status: 'in_flight', observedAt: new Date(baseMs + 60_000).toISOString(),
  }, baseMs + 60_000).trusted, true, 'triageParentHostId must be accepted in boundHostIds');
});
