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
  FOLLOWUP_STATUSES,
  FOLLOWUP_MISSED_CHECK_MS,
  MAX_FOLLOWUP_WAKE_ATTEMPTS,
  registerWorkOrderFollowup,
  readVerifiedFollowupReceipt,
  disposeWorkOrderFollowup,
  reconcileFollowupTurnCompleted,
  reconcileWorkOrderFollowup,
} = require('../src/lib/workOrderFollowup');
const {
  handleCreateWorkOrder,
  handleGetWorkOrderFollowup,
  handleUpsertWorkOrderFollowup,
  handleStopWorkOrder,
  handleVerifyWorkOrder,
} = require('../src/functions/sessions');

function makeFakeDispatch(store, dispatched = []) {
  return async (s, hostId, envelope, opts = {}) => {
    if (opts.authorizeDispatch && !(await opts.authorizeDispatch())) {
      return { delivered: false, reason: 'unauthorized' };
    }
    const pending = await s.enqueuePendingTurn(hostId, envelope.turnId, envelope);
    if (opts.beforeSend) {
      const ok = await opts.beforeSend();
      if (ok === false) return { delivered: false, reason: 'before_send_aborted' };
    }
    dispatched.push({ hostId, envelope, pending });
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

test('Append #3 core gap: A finishes & verifies while PR #777 is Draft/OPEN; later (browser closed, no user msg, no 2nd terminal event) PR becomes MERGED -> reconciler re-drives wake, chat-only "将继续" cannot clear, duplicate/restart never double-dispatches, existing independent B links without creating a 2nd B', async () => {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_SESSION_SECRET = 'synthetic-pr-merge-gap-secret-12345';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', displayName: 'Owner', role: 'owner', workspaceKey: 'owner' },
  ]);
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    const cookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
    const makeReq = (params, body = null) => ({
      params,
      headers: new Map([['cookie', cookie]]),
      query: new URLSearchParams(),
      json: async () => body ?? {},
    });

    const t0 = Date.now();
    const nowIso = new Date(t0).toISOString();
    await store.upsertHost({
      hostId: 'host_sm',
      displayName: 'SM Host',
      adapterType: 'dsh',
      online: true,
      lastSeenAt: nowIso,
      models: ['google/gemini-4-neon', 'openai/gpt-6.3-astra'],
      modelsSource: 'live',
      capabilities: { github: true, scopedTools: true },
      workspaceTree: [{ workspaceId: 'ws_syn', title: 'syn', path: '/tmp/syn', git: { repo: 'cloga/synthetic-repo', pushHealth: 'healthy', canCreatePr: true, canGitPush: true } }],
    });
    await store.upsertHost({
      hostId: 'host_worker',
      displayName: 'Worker Host',
      adapterType: 'copilot-cli',
      online: true,
      lastSeenAt: nowIso,
      capabilities: { github: true, sdkAvailable: true },
      workspaceTree: [{ workspaceId: 'ws_syn', title: 'syn', path: '/tmp/syn', git: { repo: 'cloga/synthetic-repo', pushHealth: 'healthy', canCreatePr: true, canGitPush: true } }],
    });
    await store.saveSuperMasterPolicy('owner', { parallelVerification: true, verificationMode: 'light', delegationMode: 'strict' });
    const sm = await store.createSession({
      sessionId: 'sm_syn_1',
      hostId: 'host_sm',
      memberId: 'owner',
      isSuperMaster: true,
      agentType: 'dsh',
      title: 'Super Master Synthetic',
    });

    // 1. Dispatch synthetic work order A with explicit pr_merged follow-up for PR #777
    const dispatchA = {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/synthetic-repo',
      title: 'Synthetic Order A (PR #777)',
      prompt: 'Implement A and open PR #777',
      acceptanceCriteria: ['PR #777 opened and unit tests pass'],
      followup: {
        precondition: { kind: 'pr_merged', prNumber: 777, repo: 'https://github.com/CLOGA/Synthetic-Repo.git/' },
        nextGoal: 'Run Synthetic Order B after PR #777 merges',
        dedupeKey: 'syn-a-pr777-to-b',
      },
    };
    const invalidPrecondition = { ...dispatchA.followup.precondition, repo: 'https://github.com/cloga/synthetic-repo/issues/1' };
    const invalidDispatch = await handleCreateWorkOrder(makeReq({ sessionId: sm.sessionId }, {
      ...dispatchA, followup: { ...dispatchA.followup, precondition: invalidPrecondition },
    }));
    assert.equal(invalidDispatch.status, 400);
    assert.equal(invalidDispatch.jsonBody.code, 'INVALID_FOLLOWUP_REPO');
    const resA = await handleCreateWorkOrder(makeReq({ sessionId: sm.sessionId }, dispatchA));
    assert.equal(resA.status, 201);
    const woAId = resA.jsonBody.workOrder.workOrderId;
    const fuId = resA.jsonBody.workOrder.followupHook.followupId;

    // Verified read-back receipt proves persisted registration
    const receiptA = await readVerifiedFollowupReceipt(store, sm.sessionId, woAId, fuId);
    assert.equal(receiptA.registered, true);
    assert.equal(receiptA.persisted, true);
    assert.equal(receiptA.followupId, fuId);
    assert.equal(resA.jsonBody.workOrder.followupHook.precondition.repo, 'cloga/synthetic-repo');
    const upsert = (precondition) => handleUpsertWorkOrderFollowup(makeReq({ sessionId: sm.sessionId, workOrderId: woAId }, {
      ...dispatchA.followup, precondition,
    }));
    const crossRepo = await upsert({ ...dispatchA.followup.precondition, repo: 'git@github.com:cloga/other.git' });
    assert.equal(crossRepo.status, 400);
    assert.equal(crossRepo.jsonBody.code, 'FOLLOWUP_REPO_MISMATCH');
    const invalidUpsert = await upsert(invalidPrecondition);
    assert.equal(invalidUpsert.status, 400);
    assert.equal(invalidUpsert.jsonBody.code, 'INVALID_FOLLOWUP_REPO');
    const repeated = await upsert({ ...dispatchA.followup.precondition, repo: 'ssh://git@github.com/CLOGA/Synthetic-Repo.git' });
    assert.equal(repeated.status, 200);
    assert.equal(repeated.jsonBody.followup.followupId, fuId);

    // 2. A finishes execution AND verification while PR #777 is STILL Draft
    await store.mutateWorkOrder(sm.sessionId, woAId, () => ({
      patch: { status: 'completed', nodes: { host_worker: { hostId: 'host_worker', status: 'completed', resultPreview: 'PR #777 opened as Draft' } } },
    }));
    const verA = await handleVerifyWorkOrder(makeReq({ sessionId: sm.sessionId, workOrderId: woAId }, {
      verdict: 'verified',
      evidence: 'Tests pass, PR #777 currently Draft.',
    }));
    assert.equal(verA.status, 200);
    assert.equal(verA.jsonBody.workOrder.followupHook.preconditionSatisfied, false);
    assert.equal(verA.jsonBody.workOrder.followupHook.wakeTrigger, 'verified_pr_check');

    // Super Master receives initial wake, sees PR is Draft, replies "收到，等 PR 合并后我将继续" (NO B created) -> stays RECEIVED (NOT disposed!)
    const initialWakeTurnId = verA.jsonBody.workOrder.followupHook.wakeTurnId;
    const afterChatOnly = await reconcileFollowupTurnCompleted(
      store,
      { roomId: sm.sessionId, workOrderId: woAId, followupId: fuId },
      sm.sessionId,
      initialWakeTurnId,
      { messageId: 'm_sm_will_continue', role: 'assistant', status: 'completed', content: '收到，等 PR #777 合并后我将继续创建 B' },
    );
    await store.updateSession(sm.sessionId, { queueActiveTurns: {}, superMasterActiveTurns: {} });
    assert.equal(afterChatOnly.followupHook.status, FOLLOWUP_STATUSES.RECEIVED);
    assert.equal(afterChatOnly.followupHook.successorWorkOrder, null);

    // 3. Controllable PR state = Draft then OPEN: reconciliation keeps pending (preconditionSatisfied: false) & blocks premature B dispatch
    const dispatched = [];
    let currentPrState = { repo: 'cloga/synthetic-repo', prNumber: 777, merged: false, isDraft: true, state: 'open' };
    const probePr = async () => currentPrState;

    const rDraft = await reconcileWorkOrderFollowup({
      store,
      order: await store.getWorkOrder(sm.sessionId, woAId),
      nowMs: t0 + 5 * 60 * 1000,
      dispatch: makeFakeDispatch(store, dispatched),
      authorizeRunner: async () => true,
      buildRunnerContext: makeRunnerContext(sm),
      resolvePrMergedEvidence: probePr,
    });
    assert.equal(rDraft.followupHook.preconditionSatisfied, false);
    assert.equal(dispatched.length, 0);

    // PR moves from Draft -> OPEN (checks green, still not merged)
    currentPrState = { repo: 'cloga/synthetic-repo', prNumber: 777, merged: false, isDraft: false, state: 'open', checksPassed: true };
    const rOpen = await reconcileWorkOrderFollowup({
      store,
      order: await store.getWorkOrder(sm.sessionId, woAId),
      nowMs: t0 + 10 * 60 * 1000,
      dispatch: makeFakeDispatch(store, dispatched),
      authorizeRunner: async () => true,
      buildRunnerContext: makeRunnerContext(sm),
      resolvePrMergedEvidence: probePr,
    });
    assert.equal(rOpen.followupHook.preconditionSatisfied, false);
    assert.equal(dispatched.length, 0);

    // Premature B dispatch while PR is still OPEN is rejected with 409 FOLLOWUP_PRECONDITION_UNMET
    const prematureB = await handleCreateWorkOrder(makeReq({ sessionId: sm.sessionId }, {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/synthetic-repo',
      title: 'Premature B',
      prompt: 'Try B too early',
      acceptanceCriteria: ['Must fail before merge'],
      followupOf: { roomId: sm.sessionId, workOrderId: woAId, followupId: fuId, prMergedEvidence: currentPrState },
    }));
    assert.equal(prematureB.status, 409);
    assert.equal(prematureB.jsonBody.code, 'FOLLOWUP_PRECONDITION_UNMET');

    // 4. Browser closed, zero user messages, NO second work-order terminal event on A -> PR #777 becomes MERGED!
    const mergedEvidence = {
      repo: 'cloga/synthetic-repo',
      prNumber: 777,
      merged: true,
      isDraft: false,
      state: 'merged',
      mergeCommitSha: 'abcdef1234567890',
      mergedAt: new Date(t0 + 12 * 60 * 1000).toISOString(),
    };
    currentPrState = { ...mergedEvidence, repo: 'https://github.com/CLOGA/Synthetic-Repo.git/' };

    const rMerged = await reconcileWorkOrderFollowup({
      store,
      order: await store.getWorkOrder(sm.sessionId, woAId),
      nowMs: t0 + 12 * 60 * 1000,
      dispatch: makeFakeDispatch(store, dispatched),
      authorizeRunner: async () => true,
      buildRunnerContext: makeRunnerContext(sm),
      resolvePrMergedEvidence: probePr,
    });
    assert.equal(rMerged.followupHook.preconditionSatisfied, true);
    assert.equal(rMerged.followupHook.status, FOLLOWUP_STATUSES.ENQUEUED);
    assert.equal(rMerged.followupHook.prMergedEvidence.repo, 'cloga/synthetic-repo');
    assert.equal(dispatched.length, 1, 'PR transition to MERGED must re-drive real Super Master wake with no 2nd terminal event');
    assert.ok(await store.getPendingTurn('host_sm', rMerged.followupHook.wakeTurnId));

    // Duplicate notification / restart replay with same merged evidence does NOT double-wake!
    const rReplay = await reconcileWorkOrderFollowup({
      store,
      order: await store.getWorkOrder(sm.sessionId, woAId),
      nowMs: t0 + 12 * 60 * 1000 + 3000,
      dispatch: makeFakeDispatch(store, dispatched),
      authorizeRunner: async () => true,
      buildRunnerContext: makeRunnerContext(sm),
      resolvePrMergedEvidence: probePr,
    });
    assert.equal(dispatched.length, 1, 'Duplicate notification / restart replay must not double-wake');
    assert.equal(rReplay.followupHook.wakeTurnId, rMerged.followupHook.wakeTurnId);

    const wrongRepoB = await handleCreateWorkOrder(makeReq({ sessionId: sm.sessionId }, {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/synthetic-repo',
      title: 'Successor with mismatched PR evidence',
      prompt: 'Check the successor boundary',
      acceptanceCriteria: ['Reject cross-repo evidence'],
      followupOf: {
        roomId: sm.sessionId, workOrderId: woAId, followupId: fuId,
        prMergedEvidence: { ...mergedEvidence, repo: 'git@github.com:cloga/other.git' },
      },
    }));
    assert.equal(wrongRepoB.status, 409);
    assert.equal(wrongRepoB.jsonBody.code, 'FOLLOWUP_PRECONDITION_UNMET');

    // 5. Suppose B was ALREADY independently dispatched earlier -> link existing B (do NOT create a 2nd B!)
    const independentB = await handleCreateWorkOrder(makeReq({ sessionId: sm.sessionId }, {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/synthetic-repo',
      title: 'Existing Independent B',
      prompt: 'Already running B',
      acceptanceCriteria: ['Existing B succeeds'],
    }));
    assert.equal(independentB.status, 201);
    const existingBId = independentB.jsonBody.workOrder.workOrderId;

    const link = (repo) => handleUpsertWorkOrderFollowup(makeReq({ sessionId: sm.sessionId, workOrderId: woAId }, {
      action: 'dispose',
      disposition: 'dispatched_successor',
      successorWorkOrder: { roomId: sm.sessionId, workOrderId: existingBId },
      prMergedEvidence: { ...mergedEvidence, repo },
      note: 'Linked already-dispatched independent work order B',
    }));
    const invalidLink = await link('https://github.com/cloga/synthetic-repo#');
    assert.equal(invalidLink.status, 409);
    assert.equal(invalidLink.jsonBody.code, 'FOLLOWUP_PRECONDITION_UNMET');
    const linkRes = await link('ssh://git@github.com/CLOGA/Synthetic-Repo.git');
    assert.equal(linkRes.status, 200);
    assert.equal(linkRes.jsonBody.followup.status, FOLLOWUP_STATUSES.DISPOSED);
    assert.equal(linkRes.jsonBody.followup.successorWorkOrder.workOrderId, existingBId);
    assert.equal(linkRes.jsonBody.followup.prMergedEvidence.repo, 'cloga/synthetic-repo');

    // Subsequent dispatch_task(followupOf) returns the SAME existing B (200 deduplicated) -> zero 2nd B created!
    const dupB = await handleCreateWorkOrder(makeReq({ sessionId: sm.sessionId }, {
      targetHostId: 'host_worker',
      projectRepo: 'cloga/synthetic-repo',
      title: 'Duplicate B Attempt',
      prompt: 'Must deduplicate to existing B',
      acceptanceCriteria: ['Should deduplicate'],
      followupOf: { roomId: sm.sessionId, workOrderId: woAId, followupId: fuId, prMergedEvidence: mergedEvidence },
    }));
    assert.equal(dupB.status, 200);
    assert.equal(dupB.jsonBody.deduplicated, true);
    assert.equal(dupB.jsonBody.workOrder.workOrderId, existingBId);

    // Auditable GET /followup returns persisted receipt with single successor ID
    const getA = await handleGetWorkOrderFollowup(makeReq({ sessionId: sm.sessionId, workOrderId: woAId }));
    assert.equal(getA.status, 200);
    assert.equal(getA.jsonBody.receipt.registered, true);
    assert.equal(getA.jsonBody.receipt.successorWorkOrder.workOrderId, existingBId);
  } finally {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
  }
});

test('Append #3 receipt & unresolved boundaries: chat text never creates registered receipt; missing evidence/exhausted retries stay unresolved; stopped/revoked never dispatch', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_797_400_500_000 });
  const store = new MemoryStore();
  const sm = await store.createSession({
    sessionId: 'sm_syn_2',
    hostId: 'host_sm',
    memberId: 'owner',
    isSuperMaster: true,
    agentType: 'dsh',
    title: 'SM Boundary',
  });

  // 1. Free-text chat message alone NEVER yields a registered receipt
  const chatOnlyOrder = await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_chat_only',
    roomId: sm.sessionId,
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: sm.sessionId,
    status: 'running',
    title: 'Chat Only Order',
    prompt: '等 PR #888 合并后我再做 B',
    targetHostIds: ['host_w'],
    configSnapshot: { projectRepo: { repo: 'cloga/synthetic-repo' } },
    nodes: { host_w: { hostId: 'host_w', status: 'running' } },
  });
  const chatReceipt = await readVerifiedFollowupReceipt(store, sm.sessionId, chatOnlyOrder.workOrderId);
  assert.equal(chatReceipt.registered, false);
  assert.equal(chatReceipt.persisted, false);
  assert.equal(chatReceipt.reason, 'not_persisted');

  // Unknown work order receipt -> registered: false
  const missingReceipt = await readVerifiedFollowupReceipt(store, sm.sessionId, 'wo_does_not_exist');
  assert.equal(missingReceipt.registered, false);
  assert.equal(missingReceipt.reason, 'not_persisted');

  // Registration on stopped order fails and receipt stays registered: false
  const stoppedOrder = await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_stopped_1',
    roomId: sm.sessionId,
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: sm.sessionId,
    status: 'stopped',
    stoppedAt: new Date().toISOString(),
    verificationStatus: 'stopped',
    title: 'Stopped Order',
    targetHostIds: ['host_w'],
    configSnapshot: { projectRepo: { repo: 'cloga/synthetic-repo' } },
    nodes: { host_w: { hostId: 'host_w', status: 'failed' } },
  });
  const failedReg = await registerWorkOrderFollowup(store, sm.sessionId, stoppedOrder.workOrderId, {
    precondition: { kind: 'pr_merged', prNumber: 888 },
    nextGoal: 'Should fail on stopped order',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
  });
  assert.equal(failedReg.ok, false);
  assert.equal(failedReg.receipt.registered, false);

  // 2. Missing trusted PR evidence + retry exhaustion -> clearly stays unresolved (BLOCKED) without advancing
  const t0 = Date.now();
  const unresolvedOrder = await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_unmerged_exhaust',
    roomId: sm.sessionId,
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: sm.sessionId,
    status: 'completed',
    verificationStatus: 'verified',
    verifiedAt: new Date(t0).toISOString(),
    title: 'Never Merged PR #889',
    targetHostIds: ['host_w'],
    configSnapshot: { projectRepo: { repo: 'cloga/synthetic-repo' } },
    nodes: { host_w: { hostId: 'host_w', status: 'completed' } },
  });
  await registerWorkOrderFollowup(store, sm.sessionId, unresolvedOrder.workOrderId, {
    precondition: { kind: 'pr_merged', prNumber: 889, repo: 'cloga/synthetic-repo' },
    nextGoal: 'Do B after PR #889 merges',
    ownerMemberId: 'owner',
    ownerSuperMasterSessionId: sm.sessionId,
    nowMs: t0,
  });

  const sent = [];
  let cur = await store.getWorkOrder(sm.sessionId, unresolvedOrder.workOrderId);
  for (let i = 1; i <= MAX_FOLLOWUP_WAKE_ATTEMPTS; i += 1) {
    const nowMs = t0 + i * (FOLLOWUP_MISSED_CHECK_MS + 1000);
    t.mock.timers.setTime(nowMs);
    cur = await reconcileWorkOrderFollowup({
      store,
      order: cur,
      nowMs,
      dispatch: makeFakeDispatch(store, sent),
      authorizeRunner: async () => true,
      buildRunnerContext: makeRunnerContext(sm),
      resolvePrMergedEvidence: async () => ({ repo: 'cloga/synthetic-repo', prNumber: 889, merged: false, state: 'open' }),
    });
    if (cur.followupHook.status === FOLLOWUP_STATUSES.ENQUEUED) {
      cur = await reconcileFollowupTurnCompleted(
        store,
        { roomId: sm.sessionId, workOrderId: unresolvedOrder.workOrderId, followupId: cur.followupHook.followupId },
        sm.sessionId,
        cur.followupHook.wakeTurnId,
        { messageId: `m_unmerged_${i}`, status: 'completed', content: 'PR 仍未合并，将继续等待' },
      );
      await store.updateSession(sm.sessionId, { queueActiveTurns: {}, superMasterActiveTurns: {} });
    }
  }
  const exhausted = await reconcileWorkOrderFollowup({
    store,
    order: cur,
    nowMs: t0 + (MAX_FOLLOWUP_WAKE_ATTEMPTS + 1) * (FOLLOWUP_MISSED_CHECK_MS + 1000),
    dispatch: makeFakeDispatch(store, sent),
    authorizeRunner: async () => true,
    buildRunnerContext: makeRunnerContext(sm),
    resolvePrMergedEvidence: async () => null,
  });
  assert.equal(exhausted.followupHook.status, FOLLOWUP_STATUSES.BLOCKED);
  assert.equal(exhausted.followupHook.preconditionSatisfied, false);
  assert.equal(exhausted.followupHook.successorWorkOrder, null);

  // Linking a non-existent fake successor ID is rejected (404 SUCCESSOR_NOT_FOUND)
  const fakeLink = await disposeWorkOrderFollowup(store, sm.sessionId, unresolvedOrder.workOrderId, {
    disposition: 'dispatched_successor',
    successorWorkOrder: { roomId: sm.sessionId, workOrderId: 'wo_fake_does_not_exist' },
    verifySuccessorExists: true,
  });
  assert.equal(fakeLink.ok, false);
  assert.equal(fakeLink.code, 'SUCCESSOR_NOT_FOUND');
});
