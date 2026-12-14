'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === '@azure/functions') {
    return { app: { http() {}, timer() {} } };
  }
  return origLoad.apply(this, arguments);
};
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const {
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
  markFollowupWakePending,
  wakeWorkOrderFollowup,
  reconcileFollowupTurnCompleted,
  reconcileWorkOrderFollowup,
  resolveFollowupOwnerSession,
  summarizeFollowupHook,
} = require('../src/lib/workOrderFollowup');
const { LEAD_TRIAGE, LEAD_TRIAGE_INCOMPLETE } = require('../src/lib/leadTriage');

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
  await store.upsertHost({ hostId: sm.hostId, adapterType: 'copilot-cli', targetModelPreflight: true });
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

test('single wake binds before enqueue and keeps a pollable authorization refusal pinned across host switch', async (t) => {
  for (const pollable of [true, false]) await t.test(pollable ? 'pollable' : 'definite refusal', async () => {
    const { store, sm, order } = await seedFixture();
    await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
      precondition: { kind: 'verified' }, nextGoal: 'Reconcile once',
      ownerMemberId: sm.memberId, ownerSuperMasterSessionId: sm.sessionId,
    });
    await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({
      patch: { status: 'completed', verificationStatus: 'verified', verificationRunId: 'v1' },
    }));
    const marked = await markFollowupWakePending(store, sm.sessionId, order.workOrderId, {});
    let delivery;
    const options = { store, order: marked.workOrder, authorizeRunner: async () => true, buildRunnerContext: makeRunnerContext(sm),
      dispatch: async (s, hostId, envelope, opts) => {
        assert.equal(await opts.authorizeDispatch(), true);
        const hook = (await store.getWorkOrder(sm.sessionId, order.workOrderId)).followupHook;
        if (pollable) {
          delivery = hook;
          await s.enqueuePendingTurn(hostId, envelope.turnId, envelope);
          await s.updateSession(sm.sessionId, { hostId: 'other' });
          assert.equal(await opts.authorizeDispatch(), false);
          return { sent: false, reason: 'already_delivered', pollable: true };
        }
        return { sent: false, reason: 'already_delivered', definiteNoSend: true };
      },
    };
    const current = await wakeWorkOrderFollowup(options);
    if (pollable) {
      assert.equal(delivery.wakeAttempts, 1);
      assert.equal(current.followupHook.wakeHostId, sm.hostId);
      assert.equal(current.followupHook.wakeTurnId, delivery.wakeTurnId);
      assert.equal((await store.listPendingTurns(sm.hostId)).length, 1);
      await store.upsertHost({ hostId: 'other', targetModelPreflight: true });
      await wakeWorkOrderFollowup({ ...options, order: current, dispatch: () => assert.fail('Must not reissue a pollable wake') });
      assert.deepEqual(await store.listPendingTurns('other'), []);
    } else {
      assert.equal(current.followupHook.status, FOLLOWUP_STATUSES.WAKE_PENDING);
      assert.equal(current.followupHook.wakeAttempts, 0);
      assert.equal(current.followupHook.wakeTurnId, '');
    }
  });
});

test('model preflight rejection parks only the bound wake and refunds it exactly once across recovery', async () => {
  const { store, sm, order } = await seedFixture();
  await store.mutateWorkOrder(sm.sessionId, order.workOrderId, () => ({
    patch: { status: 'completed', verificationStatus: 'verified', verificationRunId: 'vr_model', verificationAttempts: 1 },
  }));
  await registerWorkOrderFollowup(store, sm.sessionId, order.workOrderId, {
    precondition: { kind: 'verified' }, nextGoal: 'Run after model capability verification',
    ownerMemberId: sm.memberId, ownerSuperMasterSessionId: sm.sessionId,
  });
  const eventKey = 'verified:vr_model:1:0';
  const marked = await markFollowupWakePending(store, sm.sessionId, order.workOrderId, { eventKey });
  const sends = [];
  const dispatch = makeFakeDispatch(store, sends);
  const authorizeRunner = async () => true;
  const buildRunnerContext = makeRunnerContext(sm);
  const choice = 'specimen-provider/opaque-id';
  await store.updateSession(sm.sessionId, { preferredModel: choice, modelLocked: true });
  await store.upsertHost({ hostId: sm.hostId, targetModelPreflight: false });
  const unsupported = await wakeWorkOrderFollowup({ store, order: marked.workOrder, dispatch, authorizeRunner, buildRunnerContext });
  assert.equal(sends.length, 0);
  assert.equal(unsupported.followupHook.wakeAttempts, 0);
  assert.equal(unsupported.followupHook.modelRouting.code, 'TARGET_PREFLIGHT_UNSUPPORTED');
  await store.upsertHost({ hostId: sm.hostId, targetModelPreflight: true });
  const woken = await wakeWorkOrderFollowup({ store, order: marked.workOrder, dispatch, authorizeRunner, buildRunnerContext });
  const hook = woken.followupHook;
  assert.equal(sends[0].envelope.payload.model, choice);
  assert.equal(sends[0].envelope.payload.roleModelIntent, 'strong');
  assert.equal(sends[0].envelope.payload.autoWakeModelRouting.requestedModel, choice);
  const meta = { roomId: sm.sessionId, workOrderId: order.workOrderId, followupId: hook.followupId };
  const receipt = { messageId: 'm_model_denied', role: 'assistant', status: 'failed', failurePhase: 'model_pending', zeroSideEffect: true };

  await reconcileFollowupTurnCompleted(store, meta, sm.sessionId, 'other-turn', receipt, sm.hostId);
  await reconcileFollowupTurnCompleted(store, meta, 'other-session', hook.wakeTurnId, receipt, sm.hostId);
  await reconcileFollowupTurnCompleted(store, meta, sm.sessionId, hook.wakeTurnId, receipt, 'wrong-host');
  assert.equal((await store.getWorkOrder(sm.sessionId, order.workOrderId)).followupHook.wakeAttempts, 1);

  await store.appendMessage(sm.sessionId, { ...receipt, turnId: hook.wakeTurnId, content: 'No verified model' });
  await store.updateSession(sm.sessionId, {
    superMasterCompletedTurns: { [hook.wakeTurnId]: { messageId: receipt.messageId, hostId: sm.hostId } },
  });
  await store.ackPendingTurn(sm.hostId, hook.wakeTurnId);
  const parked = await reconcileWorkOrderFollowup({
    store, order: woken, nowMs: Date.now() + FOLLOWUP_MISSED_CHECK_MS * 2, dispatch, authorizeRunner, buildRunnerContext,
  });
  assert.equal(parked.followupHook.status, 'model_pending');
  assert.equal(parked.followupHook.wakeAttempts, 0);
  assert.equal(parked.followupHook.wakeTurnId, hook.wakeTurnId);
  await Promise.all([1, 2].map(() => reconcileFollowupTurnCompleted(store, meta, sm.sessionId, hook.wakeTurnId, receipt, sm.hostId)));
  const staleRecovery = await markFollowupWakePending(store, sm.sessionId, order.workOrderId, {
    eventKey: `${eventKey}:retry`, trigger: 'missed_enqueue_recovery',
  });
  assert.equal(staleRecovery.triggered, false);
  const repeated = await markFollowupWakePending(store, sm.sessionId, order.workOrderId, { eventKey });
  assert.equal(repeated.triggered, false);
  assert.equal(repeated.followup.wakeAttempts, 0);
  assert.equal(sends.length, 1);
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
  await store.upsertHost({ hostId: sm2.hostId, adapterType: 'dsh', targetModelPreflight: true });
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
      targetModelPreflight: true,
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
