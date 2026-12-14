'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore } = require('../src/lib/store');
const { dispatchTurnStartReliably } = require('../src/functions/sessions');
const {
  FOLLOWUP_STATUSES,
  registerWorkOrderFollowup,
  markFollowupWakePending,
  reconcileFollowupTurnCompleted,
  disposeWorkOrderFollowup,
} = require('../src/lib/workOrderFollowup');
const {
  FOLLOWUP_BATCH_WINDOW_MS,
  FOLLOWUP_REDELIVERY_COOLDOWN_MS,
  isUrgentFollowupTrigger,
  resolveAutoWakeModelRouting,
  flushCoalescedFollowupBatches,
  detectAndRedeliverMissedFollowups,
  computeFollowupQuietNotificationPolicy,
} = require('../src/lib/workOrderFollowupBatch');

async function seedMultiOrderFixture(count = 6) {
  const store = new MemoryStore();
  const sm = await store.createSession({
    sessionId: 'sm_batch_1',
    hostId: 'host_sm_live',
    memberId: 'owner',
    isSuperMaster: true,
    agentType: 'dsh',
    preferredModel: 'auto',
    title: 'Super Master',
  });
  await store.upsertHost({
    hostId: 'host_sm_live',
    displayName: 'Live SM Host',
    adapterType: 'dsh',
    online: true,
    lastSeenAt: new Date().toISOString(),
    models: [],
    modelsSource: 'fallback',
    targetModelPreflight: true,
  });
  const orders = [];
  for (let i = 1; i <= count; i += 1) {
    const order = await store.createWorkOrder(sm.sessionId, {
      workOrderId: `wo_batch_${i}`,
      roomId: sm.sessionId,
      ownerKind: 'super_master',
      dispatchedBySuperMasterSessionId: sm.sessionId,
      status: 'completed',
      verificationStatus: 'verified',
      verificationRunId: `vr_${i}`,
      verifiedAt: new Date().toISOString(),
      title: `Batch Order ${i}`,
      targetHostIds: ['host_w'],
      configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
      nodes: { host_w: { hostId: 'host_w', status: 'completed' } },
      createdBy: { memberId: 'owner', displayName: 'Owner', role: 'owner' },
    });
    orders.push(order);
  }
  return { store, sm, orders };
}

function makeDispatchRecorder(store, sent = []) {
  return async (s, hostId, envelope, opts = {}) => {
    if (opts.authorizeDispatch && !(await opts.authorizeDispatch())) {
      return { delivered: false, reason: 'unauthorized' };
    }
    const pending = await s.enqueuePendingTurn(hostId, envelope.turnId, envelope);
    if (opts.beforeSend) {
      const ok = await opts.beforeSend();
      if (ok === false) return { delivered: false, reason: 'before_send_aborted' };
    }
    sent.push({ hostId, envelope, pending });
    return { delivered: true, pending };
  };
}

test('PR2-AC2 synthetic clock: 6 concurrent same-domain work orders coalesce into ONE wake after fixed 60s window (starvation-free), while cross-repo stays isolated', async () => {
  const { store, sm, orders } = await seedMultiOrderFixture(6);
  const t0 = 1_797_300_000_000;
  const sent = [];

  // Register 6 same-repo orders arriving staggered inside the 60s window
  for (let i = 0; i < orders.length; i += 1) {
    await registerWorkOrderFollowup(store, sm.sessionId, orders[i].workOrderId, {
      wakeOnTerminal: true,
      precondition: { kind: 'verified' },
      nextGoal: `Follow up batch order ${i + 1}`,
      ownerMemberId: 'owner',
      ownerSuperMasterSessionId: sm.sessionId,
      nowMs: t0 + i * 8000, // arrives at t0, t0+8s, ..., t0+40s
    });
  }

  // Also add 1 order in a DIFFERENT repo -> must stay in an isolated bucket
  const otherRepoOrder = await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_other_repo',
    roomId: sm.sessionId,
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: sm.sessionId,
    status: 'completed',
    verificationStatus: 'verified',
    verifiedAt: new Date(t0).toISOString(),
    title: 'Other Repo Order',
    targetHostIds: ['host_w'],
    configSnapshot: { projectRepo: { repo: 'cloga/other-repo' } },
    nodes: { host_w: { hostId: 'host_w', status: 'completed' } },
    createdBy: { memberId: 'owner', displayName: 'Owner', role: 'owner' },
  });
  await registerWorkOrderFollowup(store, sm.sessionId, otherRepoOrder.workOrderId, {
    wakeOnTerminal: true,
    precondition: { kind: 'verified' },
    nextGoal: 'Follow up other repo',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
    nowMs: t0,
  });

  await store.updateSession(sm.sessionId, { nativeContextNeedsCheckpoint: true });
  let checkpoints = 0;
  let rotatedBetweenPreviewAndLease = false;
  const runnerCtx = async (session, { prepareCheckpoint = false } = {}) => {
    let runnerSession = session;
    if (prepareCheckpoint) {
      assert.ok(session.superMasterLease?.token, 'Checkpoint preparation must run inside the session lease');
      if (session.nativeContextNeedsCheckpoint) {
        checkpoints += 1;
        runnerSession = await store.updateSession(session.sessionId, { runnerEpoch: 2, nativeContextNeedsCheckpoint: false });
      }
    } else if (session.runnerEpoch === 2) {
      rotatedBetweenPreviewAndLease = true;
      await store.updateSession(session.sessionId, { runnerEpoch: 3 });
    }
    return {
      runnerSession,
      member: { memberId: 'owner', displayName: 'Owner', role: 'owner' },
      policy: { localEditPolicy: 'orchestrate_only' },
      superMasterSystemPrompt: '[SM]',
      handoverContext: '',
    };
  };

  // Before 60s window elapses (t0 + 50s): NO wake yet for non-urgent batches
  const before = await flushCoalescedFollowupBatches({
    store,
    orders: [...(await store.listWorkOrders(sm.sessionId, 50, { includeAll: true }))],
    nowMs: t0 + 50_000,
    dispatch: makeDispatchRecorder(store, sent),
    authorizeRunner: async () => true,
    buildRunnerContext: runnerCtx,
  });
  assert.equal(before.dispatchedBatches, 0);
  assert.equal(sent.length, 0);

  // At t0 + 60_000ms (fixed deadline anchored to first arrival -> starvation-free despite t0+40s arrival!):
  // 6 same-repo orders wake in ONE batch, 1 other-repo order wakes in its own isolated batch -> 2 total wakes!
  const atWindow = await flushCoalescedFollowupBatches({
    store,
    orders: [...(await store.listWorkOrders(sm.sessionId, 50, { includeAll: true }))],
    nowMs: t0 + FOLLOWUP_BATCH_WINDOW_MS,
    dispatch: makeDispatchRecorder(store, sent),
    authorizeRunner: async () => true,
    buildRunnerContext: runnerCtx,
  });
  assert.equal(atWindow.dispatchedBatches, 2);
  assert.equal(sent.length, 2);

  const mainBatch = sent.find((item) => item.envelope.payload.prompt.includes('wo_batch_6'));
  assert.ok(mainBatch, 'All 6 same-repo orders must be in one single wake turn');
  assert.equal(mainBatch.envelope.payload.model, undefined);
  assert.equal(mainBatch.envelope.payload.roleModelIntent, 'routine');
  assert.equal(checkpoints, 1);
  assert.equal(rotatedBetweenPreviewAndLease, true);
  assert.deepEqual(sent.map(({ envelope }) => envelope.payload.runnerEpoch).sort(), [2, 3]);
  assert.ok(sent.every(({ envelope }) => !envelope.payload.nativeContextNeedsCheckpoint));
  const refreshedSm = await store.getSession(sm.sessionId);
  assert.equal(refreshedSm.runnerEpoch, 3);
  assert.equal(refreshedSm.preferredModel, 'auto');

  // Every individual item is trackable as ENQUEUED
  for (let i = 1; i <= 6; i += 1) {
    const wo = await store.getWorkOrder(sm.sessionId, `wo_batch_${i}`);
    assert.equal(wo.followupHook.status, FOLLOWUP_STATUSES.ENQUEUED);
    assert.equal(wo.followupHook.modelRouting.requestedModel, '');
    assert.equal(wo.followupHook.modelRouting.intent, 'routine');
  }
});

test('PR2-AC2 urgent bypass: real L3 human boundary and ledger waves bypass the 60s coalescing window immediately', async () => {
  const { store, sm } = await seedMultiOrderFixture(0);
  const t0 = 1_797_300_100_000;
  const sent = [];

  const l3Order = await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_urgent_l3',
    roomId: sm.sessionId,
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: sm.sessionId,
    status: 'blocked',
    verificationStatus: 'escalated',
    escalationTier: 'needs_human_decision',
    pendingHumanApproval: true,
    title: 'Urgent L3 Order',
    targetHostIds: ['host_w'],
    configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
    nodes: { host_w: { hostId: 'host_w', status: 'blocked' } },
    createdBy: { memberId: 'owner', displayName: 'Owner', role: 'owner' },
  });
  await registerWorkOrderFollowup(store, sm.sessionId, l3Order.workOrderId, {
    wakeOnTerminal: true,
    precondition: { kind: 'verified' },
    nextGoal: 'Escalate L3 boundary',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
    nowMs: t0,
  });

  const latest = await store.getWorkOrder(sm.sessionId, l3Order.workOrderId);
  assert.equal(isUrgentFollowupTrigger(latest, latest.followupHook), true);

  const res = await flushCoalescedFollowupBatches({
    store,
    orders: [latest],
    nowMs: t0 + 100,
    dispatch: makeDispatchRecorder(store, sent),
    authorizeRunner: async () => true,
    buildRunnerContext: async () => ({
      member: { memberId: 'owner', displayName: 'Owner', role: 'owner' },
      policy: { localEditPolicy: 'orchestrate_only' },
      superMasterSystemPrompt: '[SM]',
      handoverContext: '',
    }),
  });
  assert.equal(res.dispatchedBatches, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].envelope.payload.model, undefined);
  assert.equal(sent[0].envelope.payload.roleModelIntent, 'strong');
});

test('PR2-AC3 wake routes requirements to capable hosts without trusting display catalogs or rewriting locks', () => {
  const display = { models: ['wrong-provider/locked'], modelsSource: 'live' };
  assert.equal(resolveAutoWakeModelRouting({ riskClass: 'high', hostRecord: display }).code, 'TARGET_PREFLIGHT_UNSUPPORTED');
  const result = resolveAutoWakeModelRouting({
    riskClass: 'high', hostRecord: { ...display, targetModelPreflight: true },
    session: { preferredModel: 'expected-provider/locked', modelLocked: true },
  });
  assert.equal(result.allowed, true);
  assert.equal(result.requestedModel, 'expected-provider/locked');
  assert.equal(result.intent, 'strong');
  assert.equal(result.confirmedModel, undefined);

  // 4. Quiet / milestone / red-dot policy
  const internalQ = computeFollowupQuietNotificationPolicy({ isRealL3: false, isFullCompletion: false, quietMode: false });
  assert.equal(internalQ.hidden, true);
  assert.equal(internalQ.redDotAllowed, false);

  const completeQ = computeFollowupQuietNotificationPolicy({ isRealL3: false, isFullCompletion: true, quietMode: false });
  assert.equal(completeQ.redDotAllowed, true);
  assert.equal(completeQ.milestoneOneSentence, true);

  const quietPrefQ = computeFollowupQuietNotificationPolicy({ isRealL3: false, isFullCompletion: true, quietMode: true });
  assert.equal(quietPrefQ.redDotAllowed, false);

  const l3Q = computeFollowupQuietNotificationPolicy({ isRealL3: true, isFullCompletion: false, quietMode: true });
  assert.equal(l3Q.redDotAllowed, true);
});

test('PR2-AC4 reusable 15m patrol entry: enforces 30m cooldown and shared max 3 no-progress redeliveries', async () => {
  const { store, sm, orders } = await seedMultiOrderFixture(1);
  const order = orders[0];
  const t0 = 1_797_300_200_000;
  const sent = [];

  await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    wakeOnTerminal: true,
    precondition: { kind: 'verified' },
    nextGoal: 'Patrol redelivery test',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
    nowMs: t0,
  });

  const runnerCtx = async () => ({
    member: { memberId: 'owner', displayName: 'Owner', role: 'owner' },
    policy: { localEditPolicy: 'orchestrate_only' },
    superMasterSystemPrompt: '[SM]',
    handoverContext: '',
  });

  // First wake at t0 + 60s
  await flushCoalescedFollowupBatches({
    store,
    orders: [await store.getWorkOrder(sm.sessionId, order.workOrderId)],
    nowMs: t0 + FOLLOWUP_BATCH_WINDOW_MS,
    dispatch: makeDispatchRecorder(store, sent),
    authorizeRunner: async () => true,
    buildRunnerContext: runnerCtx,
  });
  assert.equal(sent.length, 1);

  // Mark received without disposition
  const enq = await store.getWorkOrder(sm.sessionId, order.workOrderId);
  await reconcileFollowupTurnCompleted(
    store,
    { roomId: sm.sessionId, workOrderId: order.workOrderId, followupId: enq.followupHook.followupId },
    sm.sessionId,
    enq.followupHook.wakeTurnId,
    { messageId: 'm_r1', status: 'completed' },
  );

  // Patrol at +16m (before 30m cooldown elapses) -> skipped by 30m cooldown!
  const pEarly = await detectAndRedeliverMissedFollowups({
    store,
    orders: [await store.getWorkOrder(sm.sessionId, order.workOrderId)],
    nowMs: t0 + FOLLOWUP_BATCH_WINDOW_MS + 16 * 60 * 1000,
    dispatch: makeDispatchRecorder(store, sent),
    authorizeRunner: async () => true,
    buildRunnerContext: runnerCtx,
  });
  assert.equal(pEarly.redelivered, 0);
  assert.equal(sent.length, 1);

  // Patrol after 30m cooldown -> redelivers (attempt 2), then attempt 3, then exhausts -> BLOCKED
  let curTime = t0 + FOLLOWUP_BATCH_WINDOW_MS + FOLLOWUP_REDELIVERY_COOLDOWN_MS + 1000;
  for (let expectedAttempt = 2; expectedAttempt <= 3; expectedAttempt += 1) {
    const pRun = await detectAndRedeliverMissedFollowups({
      store,
      orders: [await store.getWorkOrder(sm.sessionId, order.workOrderId)],
      nowMs: curTime,
      dispatch: makeDispatchRecorder(store, sent),
      authorizeRunner: async () => true,
      buildRunnerContext: runnerCtx,
    });
    assert.equal(pRun.redelivered, 1);
    const cur = await store.getWorkOrder(sm.sessionId, order.workOrderId);
    assert.equal(cur.followupHook.wakeAttempts, expectedAttempt);
    await reconcileFollowupTurnCompleted(
      store,
      { roomId: sm.sessionId, workOrderId: order.workOrderId, followupId: cur.followupHook.followupId },
      sm.sessionId,
      cur.followupHook.wakeTurnId,
      { messageId: `m_r${expectedAttempt}`, status: 'completed' },
    );
    curTime += FOLLOWUP_REDELIVERY_COOLDOWN_MS + 1000;
  }

  const pExhaust = await detectAndRedeliverMissedFollowups({
    store,
    orders: [await store.getWorkOrder(sm.sessionId, order.workOrderId)],
    nowMs: curTime,
    dispatch: makeDispatchRecorder(store, sent),
    authorizeRunner: async () => true,
    buildRunnerContext: runnerCtx,
  });
  assert.equal(pExhaust.exhausted, 1);
  const finalWo = await store.getWorkOrder(sm.sessionId, order.workOrderId);
  assert.equal(finalWo.followupHook.status, FOLLOWUP_STATUSES.BLOCKED);
  assert.equal(sent.length, 3);
});

test('an interrupted batch bind leaves no pollable turn and the next flush sends both items only once', async () => {
  const { store, sm, orders } = await seedMultiOrderFixture(2);
  const now = Date.now();
  const sent = [];
  for (const order of orders) {
    await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
      precondition: { kind: 'verified' }, nextGoal: 'Follow up after durable binding',
      ownerMemberId: sm.memberId, ownerSuperMasterSessionId: sm.sessionId, nowMs: now,
    });
  }
  const opts = {
    store, dispatch: makeDispatchRecorder(store, sent), authorizeRunner: async () => true,
    buildRunnerContext: async () => ({ member: { memberId: 'owner', role: 'owner' }, policy: {} }),
  };
  const current = () => Promise.all(orders.map((order) => store.getWorkOrder(sm.sessionId, order.workOrderId)));
  const mutate = store.mutateWorkOrder.bind(store);
  let bound = 0;
  store.mutateWorkOrder = (roomId, workOrderId, change) => mutate(roomId, workOrderId, (order) => {
    const result = change(order);
    if (result?.patch?.followupHook?.status === FOLLOWUP_STATUSES.ENQUEUED && ++bound === 2) {
      throw new Error('injected batch binding interruption');
    }
    return result;
  });
  const readyAt = now + FOLLOWUP_BATCH_WINDOW_MS;
  try {
    await assert.rejects(flushCoalescedFollowupBatches({ ...opts, orders: await current(), nowMs: readyAt }),
      /injected batch binding interruption/);
  } finally {
    store.mutateWorkOrder = mutate;
  }
  assert.deepEqual(await store.listPendingTurns(sm.hostId), []);
  assert.ok((await current()).every(({ followupHook: hook }) => hook.wakeAttempts === 0));
  await flushCoalescedFollowupBatches({ ...opts, orders: await current(), nowMs: readyAt + 1 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].envelope.payload.prompt.includes('"batchCount":2'), true);
  assert.ok((await current()).every(({ followupHook: hook }) =>
    hook.wakeTurnId === sent[0].envelope.turnId && hook.wakeAttempts === 1));
});

test('batch refunds authorization or lease refusal before enqueue, but not an earlier pollable or completed turn', async (t) => {
  for (const state of ['never_enqueued', 'expired_lease', 'pollable', 'completed', 'revoked_after_enqueue']) {
    await t.test(state, async () => {
      const { store, sm, orders } = await seedMultiOrderFixture(2);
      const nowMs = Date.now();
      for (const order of orders) {
        await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
          precondition: { kind: 'verified' }, nextGoal: 'Follow up after durable admission',
          ownerMemberId: sm.memberId, ownerSuperMasterSessionId: sm.sessionId, nowMs,
        });
      }
      const current = () => Promise.all(orders.map((order) => store.getWorkOrder(sm.sessionId, order.workOrderId)));
      const result = await flushCoalescedFollowupBatches({
        store, orders: await current(), nowMs: nowMs + FOLLOWUP_BATCH_WINDOW_MS,
        authorizeRunner: async () => true,
        buildRunnerContext: async () => ({ member: { memberId: 'owner', role: 'owner' }, policy: {} }),
        dispatch: async (s, hostId, envelope, options) => {
          if (state === 'pollable') await s.enqueuePendingTurn(hostId, envelope.turnId, envelope);
          if (state === 'completed') await s.updateSession(sm.sessionId, {
            superMasterCompletedTurns: { [envelope.turnId]: { hostId } },
          });
          let authorizationChecks = 0;
          return dispatchTurnStartReliably(s, hostId, envelope, { ...options,
            ...(state === 'expired_lease' ? { dispatchLeaseUntil: 1 } : {
              authorizeDispatch: async () => state === 'revoked_after_enqueue' && ++authorizationChecks <= 2,
            }) });
        },
      });
      const refundable = state === 'never_enqueued' || state === 'expired_lease';
      assert.equal(result.dispatchedItems, refundable ? 0 : 2);
      assert.ok((await current()).every(({ followupHook: hook }) =>
        hook.wakeAttempts === (refundable ? 0 : 1) && Boolean(hook.wakeTurnId) !== refundable));
      assert.equal((await store.listPendingTurns(sm.hostId)).length, ['pollable', 'revoked_after_enqueue'].includes(state) ? 1 : 0);
    });
  }
});

test('patrol does not replace a sent batch without a receipt, and reconciles a late model refusal once', async () => {
  const { store, sm, orders } = await seedMultiOrderFixture(2);
  const now = Date.now();
  const sent = [];
  for (const order of orders) {
    await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
      precondition: { kind: 'verified' }, nextGoal: 'Run after model capability verification',
      ownerMemberId: sm.memberId, ownerSuperMasterSessionId: sm.sessionId, nowMs: now,
    });
  }
  const opts = {
    store, dispatch: makeDispatchRecorder(store, sent), authorizeRunner: async () => true,
    buildRunnerContext: async () => ({ member: { memberId: 'owner', role: 'owner' }, policy: {} }),
  };
  const current = () => Promise.all(orders.map((order) => store.getWorkOrder(sm.sessionId, order.workOrderId)));
  await flushCoalescedFollowupBatches({ ...opts, orders: await current(), nowMs: now + FOLLOWUP_BATCH_WINDOW_MS });
  assert.equal(sent.length, 1);
  const turnId = sent[0].envelope.turnId;
  await store.ackPendingTurn(sm.hostId, turnId);
  const patrolTime = now + FOLLOWUP_BATCH_WINDOW_MS + FOLLOWUP_REDELIVERY_COOLDOWN_MS + 1000;
  await detectAndRedeliverMissedFollowups({ ...opts, orders: await current(), nowMs: patrolTime });
  assert.equal(sent.length, 1);
  assert.ok((await current()).every(({ followupHook: h }) => h.wakeTurnId === turnId && h.wakeAttempts === 1));

  const receipt = await store.appendMessage(sm.sessionId, {
    turnId, messageId: 'm_batch_no_send', role: 'system', content: 'No verified model',
    status: 'failed', failurePhase: 'model_pending', zeroSideEffect: true,
  });
  await store.updateSession(sm.sessionId, {
    superMasterCompletedTurns: { [turnId]: { messageId: receipt.messageId, hostId: sm.hostId } },
  });
  const stale = await current();
  await Promise.all([1, 2].map(() => detectAndRedeliverMissedFollowups({ ...opts, orders: stale, nowMs: patrolTime })));
  assert.equal(sent.length, 1);
  assert.ok((await current()).every(({ followupHook: h }) => h.status === 'model_pending' && h.wakeAttempts === 0));
});
