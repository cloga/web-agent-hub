'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore } = require('../src/lib/store');
const {
  FOLLOWUP_STATUSES,
  cancelWorkOrderFollowup,
  registerWorkOrderFollowup,
  markFollowupWakePending,
  reconcileFollowupTurnCompleted,
  disposeWorkOrderFollowup,
} = require('../src/lib/workOrderFollowup');
const {
  FOLLOWUP_BATCH_WINDOW_MS,
  FOLLOWUP_REDELIVERY_COOLDOWN_MS,
  AUTO_WAKE_LOW_RISK_MODEL,
  AUTO_WAKE_HIGH_RISK_MODEL,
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
    preferredModel: 'claude-sonnet-4.5',
    title: 'Super Master',
  });
  await store.upsertHost({
    hostId: 'host_sm_live',
    displayName: 'Live SM Host',
    adapterType: 'dsh',
    online: true,
    lastSeenAt: new Date().toISOString(),
    models: ['gemini-4-neon', 'gpt-6.3-astra', 'claude-sonnet-4.5'],
    modelsSource: 'live',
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
    if (opts.authorizeTransport && !await opts.authorizeTransport()) return { delivered: false, reason: 'already_delivered' };
    sent.push({ hostId, envelope, pending });
    return { delivered: true, pending };
  };
}

test('low-risk terminal wakes prefer an authorized live reroute, then a live fallback, then the session default', async (t) => {
  for (const expectedHost of ['preferred', 'fallback', 'host_sm_live']) await t.test(expectedHost, async (t) => {
    const { store, sm, orders: [order] } = await seedMultiOrderFixture(1);
    const nowMs = Date.now();
    await store.upsertHost({ hostId: sm.hostId, models: [AUTO_WAKE_LOW_RISK_MODEL], modelsSource: 'static' });
    for (const [hostId, adapterType, controlPlane] of [
      ['dsh', 'dsh', { sdkAvailable: true, readonlyCapable: true }],
      ['no-sdk', 'copilot-cli', { sdkAvailable: false }],
      ['unknown-sdk', 'copilot-cli', {}],
      ['no-readonly', 'copilot-cli', { sdkAvailable: true, readonlyCapable: false }],
    ]) {
      await store.upsertHost({ hostId, adapterType, controlPlane,
        modelsSource: 'live', models: [AUTO_WAKE_LOW_RISK_MODEL] });
    }
    for (const hostId of ['fallback', 'unhealthy', 'offline', 'denied', 'preferred']) {
      await store.upsertHost({ hostId, adapterType: 'copilot-cli', modelsSource: 'live',
        controlPlane: { sdkAvailable: true },
        health: hostId === 'unhealthy' ? 'unhealthy' : 'healthy',
        models: [hostId === 'fallback' ? 'vendor/other' : `vendor/${AUTO_WAKE_LOW_RISK_MODEL}`] });
    }
    const listHosts = store.listHosts.bind(store);
    t.mock.method(store, 'listHosts', async () => (await listHosts()).map((host) => host.hostId === 'offline'
      ? { ...host, lastSeenAt: new Date(nowMs - 600_000).toISOString() } : host));
    await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
      precondition: { kind: 'terminal' }, wakeOnTerminal: true, nextGoal: 'Reconcile delivery',
      ownerMemberId: sm.memberId, ownerSuperMasterSessionId: sm.sessionId, nowMs: nowMs - FOLLOWUP_BATCH_WINDOW_MS,
    });
    const read = () => store.getWorkOrder(sm.sessionId, order.workOrderId);
    const sent = [];
    await flushCoalescedFollowupBatches({
      store, orders: [await read()], nowMs, immediateBacklog: true,
      authorizeRunner: async ({ hostId }) => hostId !== 'denied'
        && (hostId !== 'preferred' || expectedHost === 'preferred')
        && (hostId !== 'fallback' || expectedHost !== sm.hostId),
      buildRunnerContext: async () => ({ member: { memberId: sm.memberId, role: 'owner' }, policy: {} }),
      dispatch: makeDispatchRecorder(store, sent),
    });
    assert.equal(sent.length, 1);
    const [{ hostId, envelope }] = sent;
    assert.equal(hostId, expectedHost);
    const hook = (await read()).followupHook;
    assert.equal(hook.status, FOLLOWUP_STATUSES.ENQUEUED);
    assert.equal(hook.wakeAttempts, 1);
    if (hostId === sm.hostId) {
      assert.equal(envelope.sessionId, sm.sessionId);
      assert.equal(Object.hasOwn(envelope.payload, 'model'), false);
      assert.equal(hook.modelRouting.code, 'OK_SESSION_DEFAULT_FALLBACK');
      assert.equal(hook.modelRouting.fallbackToSessionDefault, true);
    } else {
      assert.equal(envelope.payload.model, hostId === 'preferred' ? `vendor/${AUTO_WAKE_LOW_RISK_MODEL}` : 'vendor/other');
      assert.equal(envelope.payload.scopedFollowupRunner, true);
      assert.equal((await store.getSession(envelope.sessionId)).parentSuperMasterSessionId, sm.sessionId);
    }
    assert.equal((await store.getSession(sm.sessionId)).preferredModel, 'claude-sonnet-4.5');
  });
});

test('high-risk coalesced wakes dispatch through the authorized live model host without changing the owner session', async () => {
  const { store, sm, orders } = await seedMultiOrderFixture(2);
  const nowMs = Date.now();
  await store.upsertHost({ hostId: sm.hostId, models: [AUTO_WAKE_LOW_RISK_MODEL], modelsSource: 'live' });
  for (const hostId of ['host_acl_denied', 'host_live_candidate']) {
    await store.upsertHost({ hostId, adapterType: 'copilot-cli', lastSeenAt: new Date(nowMs).toISOString(),
      controlPlane: { sdkAvailable: true }, modelsSource: 'live', models: [AUTO_WAKE_HIGH_RISK_MODEL] });
  }
  for (const order of orders) {
    await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
      precondition: { kind: 'verified' }, nextGoal: 'Reconcile verification', wakeOnTerminal: true,
      ownerMemberId: sm.memberId, ownerSuperMasterSessionId: sm.sessionId, nowMs: nowMs - FOLLOWUP_BATCH_WINDOW_MS,
    });
    await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({ patch: { verificationAttempts: 1 } }));
  }
  const currentOrders = () => Promise.all(orders.map((order) => store.getWorkOrder(sm.sessionId, order.workOrderId)));
  const sent = [];
  const result = await flushCoalescedFollowupBatches({
    store, orders: await currentOrders(), nowMs, immediateBacklog: true,
    authorizeRunner: async (runner, order) => runner.hostId !== 'host_acl_denied' || order.workOrderId === orders[0].workOrderId,
    buildRunnerContext: async () => ({ member: { memberId: sm.memberId, role: 'owner' }, policy: {} }),
    dispatch: makeDispatchRecorder(store, sent),
  });
  assert.equal(result.dispatchedItems, 2);
  assert.equal(sent.length, 1);
  const [{ hostId, envelope }] = sent;
  assert.equal(hostId, 'host_live_candidate');
  assert.equal(envelope.payload.model, AUTO_WAKE_HIGH_RISK_MODEL);
  assert.equal(envelope.payload.autoWakeModelRouting.rerouteHostId, hostId);
  const runner = await store.getSession(envelope.sessionId);
  assert.equal(runner.hidden, true);
  assert.equal(runner.parentSuperMasterSessionId, sm.sessionId);
  for (const { followupHook } of await currentOrders()) {
    assert.equal(followupHook.status, FOLLOWUP_STATUSES.ENQUEUED);
    assert.equal(followupHook.wakeSessionId, runner.sessionId);
    assert.equal(followupHook.wakeHostId, hostId);
  }
  const owner = await store.getSession(sm.sessionId);
  assert.equal(owner.hostId, sm.hostId);
  assert.equal(owner.preferredModel, sm.preferredModel);
});

test('high-risk coalesced wakes stay pending when only ineligible hosts have the required live model', async () => {
  const { store, sm, orders: [order] } = await seedMultiOrderFixture(1);
  const nowMs = Date.now();
  await store.upsertHost({ hostId: sm.hostId, models: [AUTO_WAKE_LOW_RISK_MODEL], modelsSource: 'live' });
  for (const [hostId, overrides] of [
    ['dsh', { adapterType: 'dsh' }],
    ['no-sdk', { controlPlane: { sdkAvailable: false } }],
    ['unknown-sdk', { controlPlane: {} }],
    ['no-readonly', { controlPlane: { sdkAvailable: true, readonlyCapable: false } }],
    ['error-health', { health: 'error' }],
    ['unreachable-status', { status: 'unreachable' }],
  ]) {
    await store.upsertHost({ hostId, adapterType: 'copilot-cli', controlPlane: { sdkAvailable: true },
      modelsSource: 'live', models: [AUTO_WAKE_HIGH_RISK_MODEL], ...overrides });
  }
  await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    precondition: { kind: 'verified' }, nextGoal: 'Reconcile verification', wakeOnTerminal: true,
    ownerMemberId: sm.memberId, ownerSuperMasterSessionId: sm.sessionId, nowMs: nowMs - FOLLOWUP_BATCH_WINDOW_MS,
  });
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({ patch: { verificationAttempts: 1 } }));
  const read = () => store.getWorkOrder(sm.sessionId, order.workOrderId);
  const sent = [];
  const result = await flushCoalescedFollowupBatches({
    store, orders: [await read()], nowMs, immediateBacklog: true,
    authorizeRunner: async () => true,
    buildRunnerContext: async () => ({ member: { memberId: sm.memberId, role: 'owner' }, policy: {} }),
    dispatch: makeDispatchRecorder(store, sent),
  });
  assert.equal(result.dispatchedBatches, 0);
  assert.equal(sent.length, 0);
  const { followupHook } = await read();
  assert.equal(followupHook.status, FOLLOWUP_STATUSES.WAKE_PENDING);
  assert.equal(followupHook.wakeAttempts, 0);
  assert.equal(followupHook.modelRouting.code, 'HIGH_RISK_MODEL_UNENTITLED_NO_DOWNGRADE');
});

test('high-risk coalesced wakes use a live strong alternative or the SDK default without overriding a lock', async (t) => {
  for (const [label, catalog, session, policy, expectedCode, expectedModel] of [
    ['live strong alternative', { modelsSource: 'live', models: ['gemini-4-neon', 'gpt-6.2-sol'] },
      {}, {}, 'OK', 'gpt-6.2-sol'],
    ['configured strong preference', { modelsSource: 'live', models: [AUTO_WAKE_HIGH_RISK_MODEL, 'gpt-6.2-sol'] },
      { preferredModel: 'gpt-6.2-sol' }, {}, 'OK', 'gpt-6.2-sol'],
    ['no live catalog', { modelsSource: 'fallback', models: [AUTO_WAKE_HIGH_RISK_MODEL] },
      {}, {}, 'OK_HIGH_RISK_SDK_DEFAULT', undefined],
    ['session lock', { modelsSource: 'fallback', models: [AUTO_WAKE_HIGH_RISK_MODEL] },
      { modelLocked: true, preferredModel: AUTO_WAKE_HIGH_RISK_MODEL }, {}, 'MODEL_ENTITLEMENT_UNCONFIRMED', null],
    ['policy lock', { modelsSource: 'fallback', models: [AUTO_WAKE_HIGH_RISK_MODEL] },
      {}, { lockedAutoWakeModel: AUTO_WAKE_HIGH_RISK_MODEL }, 'MODEL_ENTITLEMENT_UNCONFIRMED', null],
    ['incomplete session lock', { modelsSource: 'fallback' },
      { modelLocked: true, preferredModel: '' }, {}, 'EXPLICIT_MODEL_LOCK_MISSING', null],
    ['no SDK', { modelsSource: 'fallback', controlPlane: { sdkAvailable: false } },
      {}, {}, 'MODEL_ENTITLEMENT_UNCONFIRMED', null],
    ['live empty catalog', { modelsSource: 'live', models: [] },
      {}, {}, 'MODEL_ENTITLEMENT_UNCONFIRMED', null],
  ]) await t.test(label, async () => {
    const { store, sm, orders: [order] } = await seedMultiOrderFixture(1);
    const nowMs = Date.now();
    await store.updateSession(sm.sessionId, session);
    await store.upsertHost({ hostId: sm.hostId, adapterType: 'copilot-cli',
      controlPlane: { sdkAvailable: true }, lastSeenAt: new Date(nowMs).toISOString(), ...catalog });
    await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
      precondition: { kind: 'verified' }, wakeOnTerminal: true, nextGoal: 'Reconcile verification',
      ownerMemberId: sm.memberId, ownerSuperMasterSessionId: sm.sessionId, nowMs: nowMs - FOLLOWUP_BATCH_WINDOW_MS,
    });
    await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({ patch: { verificationAttempts: 1 } }));
    const read = () => store.getWorkOrder(sm.sessionId, order.workOrderId);
    const sent = [];
    const flush = async () => flushCoalescedFollowupBatches({
      store, orders: [await read()], nowMs, immediateBacklog: true,
      authorizeRunner: async () => true,
      buildRunnerContext: async () => ({ member: { memberId: sm.memberId, role: 'owner' }, policy }),
      dispatch: makeDispatchRecorder(store, sent),
    });
    await flush();
    await flush();
    const { followupHook } = await read();
    assert.equal(followupHook.modelRouting.code, expectedCode);
    assert.equal(sent.length, expectedModel === null ? 0 : 1);
    if (expectedModel === null) {
      assert.equal(followupHook.status, FOLLOWUP_STATUSES.WAKE_PENDING);
      assert.equal(followupHook.wakeAttempts, 0);
    } else {
      assert.equal(followupHook.status, FOLLOWUP_STATUSES.ENQUEUED);
      assert.equal(sent[0].envelope.payload.model, expectedModel);
      assert.equal(sent[0].envelope.payload.autoApprove, false);
      assert.equal(sent[0].envelope.payload.executionMode, 'readonly');
      assert.equal(followupHook.modelRouting.confirmedModel, expectedModel ?? '');
      if (expectedModel === undefined) assert.ok(followupHook.modelRouting.reason);
    }
  });
});

async function assertUnchargedReroute(hostUpdate) {
  const { store, sm, orders: [order] } = await seedMultiOrderFixture(1);
  const nowMs = Date.now();
  await store.upsertHost({ hostId: sm.hostId, modelsSource: 'static' });
  for (const hostId of ['first', 'second']) {
    await store.upsertHost({ hostId, adapterType: 'copilot-cli', controlPlane: { sdkAvailable: true },
      modelsSource: 'live', models: [AUTO_WAKE_LOW_RISK_MODEL] });
  }
  await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    precondition: { kind: 'terminal' }, wakeOnTerminal: true, nextGoal: 'Reconcile delivery',
    ownerMemberId: sm.memberId, ownerSuperMasterSessionId: sm.sessionId, nowMs: nowMs - FOLLOWUP_BATCH_WINDOW_MS,
  });
  const read = () => store.getWorkOrder(sm.sessionId, order.workOrderId);
  const sent = [];
  const dispatch = makeDispatchRecorder(store, sent);
  const flush = async (send) => flushCoalescedFollowupBatches({
    store, orders: [await read()], nowMs, immediateBacklog: true, dispatch: send,
    authorizeRunner: async () => true,
    buildRunnerContext: async () => ({ member: { memberId: sm.memberId, role: 'owner' }, policy: {} }),
  });
  let deniedWake;
  await flush((s, hostId, envelope, opts) => dispatch(s, hostId, envelope, {
    ...opts,
    authorizeTransport: async () => {
      assert.equal(hostId, 'first');
      deniedWake = envelope;
      await s.upsertHost({ hostId, ...hostUpdate });
      return opts.authorizeTransport();
    },
  }));
  assert.ok(deniedWake);
  assert.equal(sent.length, 0);
  assert.equal(await store.getPendingTurn('first', deniedWake.turnId), null);
  const { followupHook } = await read();
  assert.equal(followupHook.status, FOLLOWUP_STATUSES.WAKE_PENDING);
  assert.equal(followupHook.wakeAttempts, 0);

  await flush(dispatch);
  assert.deepEqual(sent.map(({ hostId }) => hostId), ['second']);
  assert.notEqual(sent[0].envelope.sessionId, deniedWake.sessionId);
  assert.equal((await read()).followupHook.wakeAttempts, 1);
}

test('a routed wake loses no attempt when the runner becomes ineligible before transport', async (t) => {
  await t.test('SDK disappears', () => assertUnchargedReroute({ controlPlane: { sdkAvailable: false } }));
  await t.test('status becomes unhealthy', () => assertUnchargedReroute({ status: 'unreachable' }));
});

test('a concurrent merge change fences the whole prepared batch, including a non-first item', async (t) => {
  for (const phase of ['context', 'transport', 'confirmed', 'confirmed_after_enqueue', 'cancelled']) await t.test(phase, async () => {
    const { store, sm, orders } = await seedMultiOrderFixture(2);
    const nowMs = Date.now();
    const precondition = { kind: 'pr_merged', repo: 'cloga/web-agent-hub', prNumber: 145 };
    for (const order of orders) await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
      wakeOnTerminal: true, ownerMemberId: 'owner', ownerSuperMasterSessionId: sm.sessionId,
      nextGoal: 'Check deployment', precondition: order === orders[0] ? { kind: 'verified' } : precondition,
      nowMs: nowMs - FOLLOWUP_BATCH_WINDOW_MS,
    });
    const reserve = () => store.mutateWorkOrder(sm.sessionId, orders[1].workOrderId, () => ({ patch: {
      verificationStrategy: 'hub_unified_premerge',
      mergeState: { ...precondition, status: 'merging' },
    } }));
    const lastAttempt = phase === 'cancelled' ? orders[0] : phase === 'confirmed_after_enqueue' ? orders[1] : null;
    if (lastAttempt) await store.mutateWorkOrder(sm.sessionId, lastAttempt.workOrderId, (current) => ({
      patch: { followupHook: { ...current.followupHook, wakeAttempts: 2 } },
    }));
    const confirm = async () => {
      const headSha = 'a'.repeat(40);
      const mergeCommitSha = 'c'.repeat(40);
      await store.mutateWorkOrder(sm.sessionId, orders[1].workOrderId, () => ({ patch: {
        headSha, verificationStrategy: 'hub_unified_premerge',
        mergeState: { ...precondition, status: 'merged', reviewerVerified: true, headSha, reviewedHeadSha: headSha,
          mergeCommitSha, mergedAt: new Date(nowMs).toISOString() },
        releaseStatus: { merged: { status: 'confirmed', prNumber: 145, sha: mergeCommitSha } },
      } }));
      await markFollowupWakePending(store, sm.sessionId, orders[1].workOrderId);
    };
    const sent = [];
    let first = true;
    const dispatch = makeDispatchRecorder(store, sent);
    const flush = async () => flushCoalescedFollowupBatches({
      store, orders: await Promise.all(orders.map(o => store.getWorkOrder(sm.sessionId, o.workOrderId))), nowMs,
      authorizeRunner: async () => true,
      buildRunnerContext: async (_runner, { prepareCheckpoint }) => {
        if (prepareCheckpoint && first && phase === 'context') await reserve();
        if (prepareCheckpoint && first && phase === 'confirmed') await confirm();
        return { member: { memberId: 'owner', role: 'owner' }, policy: {} };
      },
      dispatch: (s, host, envelope, opts) => dispatch(s, host, envelope, {
        ...opts,
        beforeSend: async () => {
          const ok = await opts.beforeSend();
          if (first && phase === 'transport') await reserve();
          if (first && phase === 'confirmed_after_enqueue') await confirm();
          if (first && phase === 'cancelled') await cancelWorkOrderFollowup(store, sm.sessionId, orders[1].workOrderId);
          return ok;
        },
      }),
    });
    assert.equal((await flush()).dispatchedBatches, 0);
    assert.equal(sent.length, 0);
    assert.deepEqual(Object.keys((await store.getSession(sm.sessionId)).queueActiveTurns || {}), []);
    assert.deepEqual(Object.keys((await store.getSession(sm.sessionId)).superMasterActiveTurns || {}), []);
    if (lastAttempt) {
      const pending = (await store.getWorkOrder(sm.sessionId, lastAttempt.workOrderId)).followupHook;
      assert.equal(pending.wakeAttempts, 2, 'the untransmitted batch did not consume the last attempt');
      assert.equal(pending.status, FOLLOWUP_STATUSES.WAKE_PENDING);
      if (phase === 'confirmed_after_enqueue') {
        assert.equal(pending.prMergedEvidence.mergeCommitSha, 'c'.repeat(40));
        assert.match(pending.wakeEventKey, /^pr_merged:/);
      }
    }
    if (phase === 'cancelled') {
      assert.equal((await store.getWorkOrder(sm.sessionId, orders[1].workOrderId)).followupHook.status, FOLLOWUP_STATUSES.CANCELLED);
    }
    first = false;
    await flush();
    assert.equal(sent.length, 1, 'the unaffected item remains eligible');
    if (lastAttempt) assert.equal((await store.getWorkOrder(sm.sessionId, lastAttempt.workOrderId)).followupHook.wakeAttempts, 3);
    if (phase === 'confirmed' || phase === 'confirmed_after_enqueue') {
      assert.match(sent[0].envelope.payload.prompt, /pr_merged_verified/);
      assert.doesNotMatch(sent[0].envelope.payload.prompt, /verified_pr_check/);
    } else {
      assert.doesNotMatch(sent[0].envelope.payload.prompt, /wo_batch_2/);
      assert.equal((await store.getWorkOrder(sm.sessionId, orders[1].workOrderId)).followupHook.wakeAttempts, 0);
    }
  });
});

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
  // Single-flight dispatches the first ready bucket (6 same-repo orders in ONE batch) and defers the isolated cross-repo bucket until the runner is idle.
  const atWindow = await flushCoalescedFollowupBatches({
    store,
    orders: [...(await store.listWorkOrders(sm.sessionId, 50, { includeAll: true }))],
    nowMs: t0 + FOLLOWUP_BATCH_WINDOW_MS,
    dispatch: makeDispatchRecorder(store, sent),
    authorizeRunner: async () => true,
    buildRunnerContext: runnerCtx,
  });
  assert.equal(atWindow.dispatchedBatches, 1);
  assert.equal(sent.length, 1);

  // Once the first batch turn completes, the isolated cross-repo bucket flushes on the next sweep -> 2 total wakes!
  await store.updateSession(sm.sessionId, { queueActiveTurns: {}, superMasterActiveTurns: {} });
  const secondSweep = await flushCoalescedFollowupBatches({
    store,
    orders: [...(await store.listWorkOrders(sm.sessionId, 50, { includeAll: true }))],
    nowMs: t0 + FOLLOWUP_BATCH_WINDOW_MS + 1000,
    dispatch: makeDispatchRecorder(store, sent),
    authorizeRunner: async () => true,
    buildRunnerContext: runnerCtx,
  });
  assert.equal(secondSweep.dispatchedBatches, 1);
  assert.equal(sent.length, 2);

  // Verify the 6-item batch envelope uses low-risk gemini-4-neon without mutating session.preferredModel
  const mainBatch = sent.find((item) => item.envelope.payload.prompt.includes('wo_batch_6'));
  assert.ok(mainBatch, 'All 6 same-repo orders must be in one single wake turn');
  assert.equal(mainBatch.envelope.payload.model, AUTO_WAKE_LOW_RISK_MODEL);
  assert.equal(checkpoints, 1);
  assert.equal(rotatedBetweenPreviewAndLease, true);
  assert.deepEqual(sent.map(({ envelope }) => envelope.payload.runnerEpoch).sort(), [2, 3]);
  assert.ok(sent.every(({ envelope }) => !envelope.payload.nativeContextNeedsCheckpoint));
  const refreshedSm = await store.getSession(sm.sessionId);
  assert.equal(refreshedSm.runnerEpoch, 3);
  assert.equal(refreshedSm.preferredModel, 'claude-sonnet-4.5', 'Main Super Master model must NEVER be polluted');

  // Every individual item is trackable as ENQUEUED
  for (let i = 1; i <= 6; i += 1) {
    const wo = await store.getWorkOrder(sm.sessionId, `wo_batch_${i}`);
    assert.equal(wo.followupHook.status, FOLLOWUP_STATUSES.ENQUEUED);
    assert.equal(wo.followupHook.modelRouting.requestedModel, AUTO_WAKE_LOW_RISK_MODEL);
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

  // Immediately at t0 + 100ms (well before 60s), urgent L3 flushes immediately with high-risk model gpt-6.3-astra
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
  assert.equal(sent[0].envelope.payload.model, AUTO_WAKE_HIGH_RISK_MODEL);
});

test('PR2-AC3 auto-wake model routing: rejects static fallback catalog, never silently downgrades high-risk, honors explicit lock', () => {
  // 1. Static fallback catalog is NEVER trusted as live entitlement
  const fallbackHost = {
    hostId: 'h_fallback',
    models: ['gemini-4-neon', 'gpt-6.3-astra'],
    modelsSource: 'fallback',
  };
  const rFallback = resolveAutoWakeModelRouting({
    riskClass: 'high',
    hostRecord: fallbackHost,
    session: {},
    policy: {},
  });

  assert.equal(rFallback.allowed, false);
  assert.equal(rFallback.code, 'MODEL_ENTITLEMENT_UNCONFIRMED');
  assert.equal(rFallback.confirmedModel, '');

  // 2. High-risk with live host lacking gpt-6.3-astra MUST NOT silently downgrade to gemini-4-neon
  const noAstraHost = {
    hostId: 'h_no_astra',
    models: ['gemini-4-neon'],
    modelsSource: 'live',
  };
  const rNoDowngrade = resolveAutoWakeModelRouting({
    riskClass: 'high',
    hostRecord: noAstraHost,
    session: {},
    policy: {},
  });
  assert.equal(rNoDowngrade.allowed, false);
  assert.equal(rNoDowngrade.code, 'HIGH_RISK_MODEL_UNENTITLED_NO_DOWNGRADE');
  assert.equal(rNoDowngrade.requestedModel, AUTO_WAKE_HIGH_RISK_MODEL);

  // 3. Explicit model lock is honored when live-entitled
  const liveHost = {
    hostId: 'h_live',
    models: ['gemini-4-neon', 'gpt-6.3-astra', 'claude-opus-4.5'],
    modelsSource: 'live',
  };
  const rLocked = resolveAutoWakeModelRouting({
    riskClass: 'low',
    hostRecord: liveHost,
    session: { preferredModel: 'claude-opus-4.5', modelLocked: true },
    policy: {},
  });
  assert.equal(rLocked.allowed, true);
  assert.equal(rLocked.requestedModel, 'claude-opus-4.5');
  assert.equal(rLocked.confirmedModel, 'claude-opus-4.5');
  assert.equal(rLocked.source, 'explicit_lock');

  // 3b. DSH provider/model live catalog matches bare target IDs and sets confirmedModel to provider/model
  const dshLiveHost = {
    hostId: 'h_dsh_live',
    models: ['google/gemini-4-neon', 'openai/gpt-6.3-astra'],
    modelsSource: 'live',
  };
  const rDshHigh = resolveAutoWakeModelRouting({ riskClass: 'high', hostRecord: dshLiveHost, session: {}, policy: {} });
  assert.equal(rDshHigh.allowed, true);
  assert.equal(rDshHigh.requestedModel, AUTO_WAKE_HIGH_RISK_MODEL);
  assert.equal(rDshHigh.confirmedModel, 'openai/gpt-6.3-astra');
  const rDshLow = resolveAutoWakeModelRouting({ riskClass: 'low', hostRecord: dshLiveHost, session: {}, policy: {} });
  assert.equal(rDshLow.allowed, true);
  assert.equal(rDshLow.confirmedModel, 'google/gemini-4-neon');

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

  // Mark received without disposition (and clear completed active turn as terminal persistence does)
  const enq = await store.getWorkOrder(sm.sessionId, order.workOrderId);
  await reconcileFollowupTurnCompleted(
    store,
    { roomId: sm.sessionId, workOrderId: order.workOrderId, followupId: enq.followupHook.followupId },
    sm.sessionId,
    enq.followupHook.wakeTurnId,
    { messageId: 'm_r1', status: 'completed' },
  );
  await store.updateSession(sm.sessionId, { queueActiveTurns: {}, superMasterActiveTurns: {} });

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
    await store.updateSession(sm.sessionId, { queueActiveTurns: {}, superMasterActiveTurns: {} });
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

test('issue-262: shouldDeferBackgroundWake enforces single-flight and user FIFO priority without burning retry budgets', async () => {
  const { shouldDeferBackgroundWake } = require('../src/lib/superMaster');
  const { wakeWorkOrderFollowup } = require('../src/lib/workOrderFollowup');
  const { handbackIncompleteLeadTriage, LEAD_TRIAGE_INCOMPLETE } = require('../src/lib/leadTriage');

  assert.equal(shouldDeferBackgroundWake({}), false);
  assert.equal(shouldDeferBackgroundWake({ queuedTurns: [{ itemId: 'u1' }] }), true);
  assert.equal(shouldDeferBackgroundWake({ queueOutbox: [{ turnId: 't_other' }] }), true);
  assert.equal(shouldDeferBackgroundWake({ queueOutbox: [{ turnId: 't_self' }] }, { ignoreTurnId: 't_self' }), false);
  assert.equal(shouldDeferBackgroundWake({ queueDispatch: { turnId: 't_other' } }), true);
  assert.equal(shouldDeferBackgroundWake({ queueDispatch: { turnId: 't_self' } }, { ignoreTurnId: 't_self' }), false);
  assert.equal(shouldDeferBackgroundWake({ queueActiveTurns: { t_a: { hostId: 'h1' } } }), true);
  assert.equal(shouldDeferBackgroundWake({ superMasterActiveTurns: { t_self: { hostId: 'h1' } } }, { ignoreTurnId: 't_self' }), false);

  const { store, sm, orders } = await seedMultiOrderFixture(1);
  const t0 = 1_797_400_000_000;
  await registerWorkOrderFollowup(store, sm.sessionId, orders[0].workOrderId, {
    precondition: { kind: 'verified' },
    nextGoal: 'Deferred follow-up',
    wakeOnTerminal: false,
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
    nowMs: t0,
  });
  // Put a queued user turn in FIFO queue -> background wake must defer without consuming wakeAttempts or backoff.
  await store.updateSession(sm.sessionId, { queuedTurns: [{ itemId: 'user_q1', prompt: 'User priority' }] });
  const sent = [];
  const runnerCtx = async () => ({
    member: { memberId: 'owner', displayName: 'Owner', role: 'owner' },
    policy: { localEditPolicy: 'orchestrate_only' },
    superMasterSystemPrompt: '[SM]',
    handoverContext: '',
  });
  const wo0 = await store.getWorkOrder(sm.sessionId, orders[0].workOrderId);
  const deferred = await wakeWorkOrderFollowup({
    store, order: wo0, nowMs: t0 + 1000,
    dispatch: makeDispatchRecorder(store, sent),
    authorizeRunner: async () => true,
    buildRunnerContext: runnerCtx,
  });
  assert.equal(sent.length, 0);
  assert.equal(deferred.followupHook.status, FOLLOWUP_STATUSES.WAKE_PENDING);
  assert.equal(deferred.followupHook.wakeAttempts, 0);
  assert.equal(Number(deferred.followupHook.fallbackBackoffUntil || 0), 0);

  // Lead triage handback also defers when user queue is non-empty without burning handoffRecovery.retryCount.
  const triageWo = await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_triage_defer',
    roomId: sm.sessionId,
    title: 'Triage defer test',
    status: 'failed',
    verificationStatus: LEAD_TRIAGE_INCOMPLETE,
    triageAttempts: 1,
    dispatchedBySuperMasterSessionId: sm.sessionId,
    ownerKind: 'super_master',
    targetHostIds: ['host_a'],
  });
  const triageDeferred = await handbackIncompleteLeadTriage({
    store, order: triageWo, reason: 'incomplete', nowMs: t0 + 1000,
    dispatch: makeDispatchRecorder(store, sent),
    authorizeRunner: async () => true,
    buildRunnerContext: runnerCtx,
  });
  assert.equal(sent.length, 0);
  assert.equal(Number(triageDeferred.handoffRecovery?.retryCount || 0), 0);
  assert.equal(Number(triageDeferred.triageParentHandbackLeaseUntil || 0), 0);
});

test('issue-262: room sweep coalesces backlogged legacy wakeOnTerminal=false follow-ups into one batch with session-default model fallback', async () => {
  const { createRoomBatchReconciler } = require('../src/lib/roomBatchReconciler');
  const { store, sm, orders } = await seedMultiOrderFixture(3);
  const t0 = 1_797_500_000_000;
  // Clear host live models so resolveAutoWakeModelRouting returns allowed=false, verifying legacy-only session-default fallback.
  await store.upsertHost({ hostId: 'host_sm_live', online: true, models: [], modelsSource: 'static' });
  for (const wo of orders) {
    await registerWorkOrderFollowup(store, sm.sessionId, wo.workOrderId, {
      precondition: { kind: 'verified' },
      nextGoal: `Legacy follow-up ${wo.workOrderId}`,
      wakeOnTerminal: false,
      ownerMemberId: 'owner',
      ownerSuperMasterSessionId: sm.sessionId,
      nowMs: t0,
    });
  }
  const sent = [];
  const runnerCtx = async () => ({
    member: { memberId: 'owner', displayName: 'Owner', role: 'owner' },
    policy: { localEditPolicy: 'orchestrate_only' },
    superMasterSystemPrompt: '[SM]',
    handoverContext: '',
  });
  let singleReconcileCalls = 0;
  const reconciler = createRoomBatchReconciler({
    loadMembers: () => [{ memberId: 'owner', role: 'owner', displayName: 'Owner' }],
    loadNodeAndHostMaps: async () => ({ hostMap: new Map(), nodeMap: new Map() }),
    isHostOnline: () => true,
    reconcileWorkOrderLiveness: async (_store, _rid, wo) => wo,
    reconcileMergeReceipt: async ({ order }) => order,
    reconcileVerificationRun: async () => {},
    triggerSuperMasterWorkOrderVerification: async () => {},
    notifyVerificationEscalation: async () => {},
    returnVerifierRework: async () => {},
    wakeTriage: async () => {},
    sendToGroup: async () => ({ sent: true }),
    reconcileFollowup: async () => { singleReconcileCalls += 1; },
    flushFollowupBatches: async (s, batchOrders, nowMs) => flushCoalescedFollowupBatches({
      store: s, orders: batchOrders, nowMs,
      dispatch: makeDispatchRecorder(s, sent),
      authorizeRunner: async () => true,
      buildRunnerContext: runnerCtx,
    }),
  });

  await reconciler.reconcileAllExpiredRoomBatches(store, t0 + FOLLOWUP_BATCH_WINDOW_MS + 1000);
  assert.equal(singleReconcileCalls, 0, 'backlogged legacy follow-ups should coalesce rather than firing individually');
  assert.equal(sent.length, 1, '3 same-scope legacy follow-ups should coalesce into 1 batch turn');
  assert.match(sent[0].envelope.turnId, /^t_followup_batch_/);
  assert.equal(sent[0].envelope.payload.model, undefined, 'legacy-only bucket should fall back to session default model');
  assert.equal(sent[0].envelope.payload.autoWakeModelRouting.fallbackToSessionDefault, true);
});

