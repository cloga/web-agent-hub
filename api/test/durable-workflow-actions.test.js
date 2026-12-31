'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  DURABLE_ACTION_SCHEMA_VERSION,
  DURABLE_LIVE_ACTIONS,
  computeDurableActionSignature,
  handleDurableWorkflowAction,
  verifySignedDurableAction,
} = require('../src/lib/durableWorkflowActions');
const { buildWorkOrderInstanceId } = require('../src/lib/durableWorkflowBridge');

const SECRET = 'test-durable-bridge-secret-slice1d';
const NOW_MS = Date.parse('2026-12-21T10:00:00.000Z');

function makeSignedBody({
  action = DURABLE_LIVE_ACTIONS.DISPATCH_ZERO_LLM_MERGE,
  roomId = 'room-1',
  workOrderId = 'wo-1',
  idempotencyKey = 'wo:room-1:wo-1:g1:act:1',
  payload = {},
  emittedAtMs = NOW_MS,
  secret = SECRET,
} = {}) {
  const unsigned = {
    schemaVersion: DURABLE_ACTION_SCHEMA_VERSION,
    action,
    instanceId: buildWorkOrderInstanceId(roomId, workOrderId),
    roomId,
    workOrderId,
    idempotencyKey,
    emittedAt: new Date(emittedAtMs).toISOString(),
    emittedAtMs,
    payload,
  };
  return {
    ...unsigned,
    signature: computeDurableActionSignature(unsigned, secret),
  };
}

function makeRequest(body, headers = {}) {
  return {
    headers,
    async json() {
      return body;
    },
  };
}

function createMemoryStore(initialOrder) {
  let current = structuredClone(initialOrder);
  return {
    getCurrent() {
      return current;
    },
    async getWorkOrder(roomId, workOrderId) {
      if (current && current.roomId === roomId && current.workOrderId === workOrderId) {
        return structuredClone(current);
      }
      return null;
    },
    async mutateWorkOrder(roomId, workOrderId, mutator) {
      if (!current || current.roomId !== roomId || current.workOrderId !== workOrderId) {
        return { workOrder: null, result: null };
      }
      const outcome = await mutator(structuredClone(current));
      if (outcome?.abort) {
        return { workOrder: structuredClone(current), result: outcome.result || null };
      }
      current = { ...current, ...(outcome?.patch || {}) };
      return { workOrder: structuredClone(current), result: outcome?.result || null };
    },
    async getSession(sessionId) {
      return { sessionId, memberId: 'member-owner', hostId: 'host-1', superMasterPolicy: {} };
    },
    async listHosts() {
      return [{ hostId: 'host-1', lastSeenAt: new Date(NOW_MS - 5_000).toISOString() }];
    },
    async listAgentNodes() {
      return [];
    },
  };
}

test('verifySignedDurableAction enforces HMAC signature, replay window, secret presence, and request schema', () => {
  const valid = makeSignedBody();
  assert.equal(verifySignedDurableAction(valid, { secret: SECRET, nowMs: NOW_MS }).valid, true);

  // Missing secret -> 503
  const missingSecret = verifySignedDurableAction(valid, { secret: '', nowMs: NOW_MS });
  assert.equal(missingSecret.valid, false);
  assert.equal(missingSecret.status, 503);

  // Tampered payload -> 401
  const tampered = { ...valid, payload: { prNumber: 999 } };
  const badSig = verifySignedDurableAction(tampered, { secret: SECRET, nowMs: NOW_MS });
  assert.equal(badSig.valid, false);
  assert.equal(badSig.status, 401);
  assert.equal(badSig.reason, 'signature_mismatch');

  // Expired (>5m) -> 401
  const expired = makeSignedBody({ emittedAtMs: NOW_MS - (5 * 60 * 1000 + 1000) });
  const expiredCheck = verifySignedDurableAction(expired, { secret: SECRET, nowMs: NOW_MS });
  assert.equal(expiredCheck.valid, false);
  assert.equal(expiredCheck.status, 401);
  assert.equal(expiredCheck.reason, 'replay_window_exceeded');

  // Unsupported action -> 400
  const unsupported = makeSignedBody({ action: 'UnknownAction' });
  const unsupportedCheck = verifySignedDurableAction(unsupported, { secret: SECRET, nowMs: NOW_MS });
  assert.equal(unsupportedCheck.valid, false);
  assert.equal(unsupportedCheck.status, 400);
  assert.equal(unsupportedCheck.reason, 'unsupported_action');

  // Mismatched instanceId -> 400
  const badInstance = { ...valid, instanceId: 'wo:other:wo-1' };
  const badInstanceCheck = verifySignedDurableAction(badInstance, { secret: SECRET, nowMs: NOW_MS });
  assert.equal(badInstanceCheck.valid, false);
  assert.equal(badInstanceCheck.status, 400);
  assert.equal(badInstanceCheck.reason, 'instance_id_mismatch');
});

test('handleDurableWorkflowAction returns 503 when secret unset and 401 on invalid signature', async () => {
  const body = makeSignedBody();
  const res503 = await handleDurableWorkflowAction(makeRequest(body), { env: {}, nowMs: NOW_MS });
  assert.equal(res503.status, 503);
  assert.equal(res503.jsonBody.code, 'BRIDGE_SECRET_UNCONFIGURED');

  const res401 = await handleDurableWorkflowAction(
    makeRequest({ ...body, signature: 'sha256=deadbeef' }),
    { env: { HUB_DURABLE_BRIDGE_SECRET: SECRET }, nowMs: NOW_MS },
  );
  assert.equal(res401.status, 401);
  assert.equal(res401.jsonBody.code, 'INVALID_SIGNATURE');
});

test('side-effecting actions route to canonical Hub services and deduplicate on repeated idempotencyKey', async () => {
  const store = createMemoryStore({
    roomId: 'room-1',
    workOrderId: 'wo-1',
    createdByMemberId: 'member-owner',
    configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
    followupHook: { status: 'registered', precondition: { kind: 'terminal' } },
    verificationReworkPending: true,
  });

  const env = { HUB_DURABLE_BRIDGE_SECRET: SECRET };
  const calls = { critic: 0, rework: 0, merge: 0, blocked: 0, followup: 0 };
  const deps = {
    store,
    env,
    nowMs: NOW_MS,
    loadMembers: () => [{ memberId: 'member-owner', role: 'owner' }],
    startIsolatedVerification: async () => {
      calls.critic += 1;
      return { started: true, verificationRunId: 'vrun-1' };
    },
    returnVerifierRework: async () => {
      calls.rework += 1;
    },
    authorizedMergeOwner: async () => ({ memberId: 'member-owner', sessionId: 'sm-1' }),
    dispatchHostPrMerge: async ({ workOrder }) => {
      calls.merge += 1;
      return { dispatched: true, workOrder: { ...workOrder, mergeState: { status: 'merging' } } };
    },
    notifyVerificationEscalation: async () => {
      calls.blocked += 1;
    },
    markFollowupWakePending: async () => ({ triggered: true, workOrder: store.getCurrent() }),
    wakeWorkOrderFollowup: async () => {
      calls.followup += 1;
    },
  };

  // 1. DispatchCriticTurn + replay deduplication
  const criticReq = makeSignedBody({ action: DURABLE_LIVE_ACTIONS.DISPATCH_CRITIC_TURN, idempotencyKey: 'k-critic-1' });
  const c1 = await handleDurableWorkflowAction(makeRequest(criticReq), deps);
  const c2 = await handleDurableWorkflowAction(makeRequest(criticReq), deps);
  assert.equal(c1.status, 200);
  assert.equal(c1.jsonBody.dispatched, true);
  assert.equal(c1.jsonBody.deduplicated, false);
  assert.equal(c2.status, 200);
  assert.equal(c2.jsonBody.deduplicated, true);
  assert.equal(c2.jsonBody.sideEffectExecuted, false);
  assert.equal(calls.critic, 1);

  // 2. DispatchReworkTurn + replay deduplication
  const reworkReq = makeSignedBody({
    action: DURABLE_LIVE_ACTIONS.DISPATCH_REWORK_TURN,
    idempotencyKey: 'k-rework-1',
    payload: { detail: { reworkAttempt: 1 } },
  });
  const r1 = await handleDurableWorkflowAction(makeRequest(reworkReq), deps);
  const r2 = await handleDurableWorkflowAction(makeRequest(reworkReq), deps);
  assert.equal(r1.status, 200);
  assert.equal(r1.jsonBody.dispatched, true);
  assert.equal(r2.jsonBody.deduplicated, true);
  assert.equal(calls.rework, 1);

  // 3. DispatchZeroLlmMerge + replay deduplication
  const mergeReq = makeSignedBody({ action: DURABLE_LIVE_ACTIONS.DISPATCH_ZERO_LLM_MERGE, idempotencyKey: 'k-merge-1' });
  const m1 = await handleDurableWorkflowAction(makeRequest(mergeReq), deps);
  const m2 = await handleDurableWorkflowAction(makeRequest(mergeReq), deps);
  assert.equal(m1.status, 200);
  assert.equal(m1.jsonBody.dispatched, true);
  assert.equal(m2.jsonBody.deduplicated, true);
  assert.equal(calls.merge, 1);

  // 4. ProjectBlockedHandoff + replay deduplication
  const blockReq = makeSignedBody({
    action: DURABLE_LIVE_ACTIONS.PROJECT_BLOCKED_HANDOFF,
    idempotencyKey: 'k-block-1',
    payload: { detail: { blockedReason: 'merge_reconciliation_exhausted' } },
  });
  const b1 = await handleDurableWorkflowAction(makeRequest(blockReq), deps);
  const b2 = await handleDurableWorkflowAction(makeRequest(blockReq), deps);
  assert.equal(b1.status, 200);
  assert.equal(b1.jsonBody.blockedReason, 'merge_reconciliation_exhausted');
  assert.equal(b2.jsonBody.deduplicated, true);
  assert.equal(calls.blocked, 1);

  // 5. EmitFollowupWake + replay deduplication
  const wakeReq = makeSignedBody({
    action: DURABLE_LIVE_ACTIONS.EMIT_FOLLOWUP_WAKE,
    idempotencyKey: 'k-wake-1',
    payload: { detail: { urgent: true } },
  });
  const w1 = await handleDurableWorkflowAction(makeRequest(wakeReq), deps);
  const w2 = await handleDurableWorkflowAction(makeRequest(wakeReq), deps);
  assert.equal(w1.status, 200);
  assert.equal(w1.jsonBody.wakeupTriggered, true);
  assert.equal(w2.jsonBody.deduplicated, true);
  assert.equal(calls.followup, 1);
});

test('read/probe actions route cleanly to canonical evidence, GitHub CI/merge, and deploy-proof readers', async () => {
  const headSha = 'a'.repeat(40);
  const mergeSha = 'b'.repeat(40);
  const store = createMemoryStore({
    roomId: 'room-2',
    workOrderId: 'wo-2',
    createdAt: new Date(NOW_MS - 60_000).toISOString(),
    configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
    mergeState: { repo: 'cloga/web-agent-hub', prNumber: 555, headSha, dispatchedAt: new Date(NOW_MS - 30_000).toISOString() },
  });
  const env = { HUB_DURABLE_BRIDGE_SECRET: SECRET, HUB_PUBLIC_URL: 'https://ai.cloga.cc' };

  const deps = {
    store,
    env,
    nowMs: NOW_MS,
    probeWorkOrderEvidence: async () => ({
      verdict: 'confirmed_completed',
      completedReceipt: { prNumber: 555, headSha },
      evidenceGaps: [],
    }),
    createGitHubIssueReader: () => ({
      verifyPremerge: async () => ({ status: 'passed', runId: 12345 }),
      readMergeReceipt: async () => ({ mergeCommitSha: mergeSha, mergedAt: new Date(NOW_MS - 10_000).toISOString() }),
    }),
    createPostMergeDeployReader: () => ({
      enabled: true,
      liveDeployment: async () => ({ sha: mergeSha }),
      compare: async () => 'identical',
    }),
  };

  const probeRes = await handleDurableWorkflowAction(
    makeRequest(makeSignedBody({ roomId: 'room-2', workOrderId: 'wo-2', action: DURABLE_LIVE_ACTIONS.PROBE_EVIDENCE })),
    deps,
  );
  assert.equal(probeRes.status, 200);
  assert.equal(probeRes.jsonBody.outcome, 'confirmed_completed');
  assert.equal(probeRes.jsonBody.receipt.prNumber, 555);

  const ciRes = await handleDurableWorkflowAction(
    makeRequest(makeSignedBody({
      roomId: 'room-2',
      workOrderId: 'wo-2',
      action: DURABLE_LIVE_ACTIONS.CHECK_CI_STATUS,
      payload: { repo: 'cloga/web-agent-hub', prNumber: 555, headSha },
    })),
    deps,
  );
  assert.equal(ciRes.status, 200);
  assert.equal(ciRes.jsonBody.status, 'passed');

  const mergeReadRes = await handleDurableWorkflowAction(
    makeRequest(makeSignedBody({
      roomId: 'room-2',
      workOrderId: 'wo-2',
      action: DURABLE_LIVE_ACTIONS.READ_GITHUB_MERGE,
      payload: { repo: 'cloga/web-agent-hub', prNumber: 555, headSha, attempt: 1 },
    })),
    deps,
  );
  assert.equal(mergeReadRes.status, 200);
  assert.equal(mergeReadRes.jsonBody.merged, true);
  assert.equal(mergeReadRes.jsonBody.mergeCommitSha, mergeSha);

  const deployRes = await handleDurableWorkflowAction(
    makeRequest(makeSignedBody({
      roomId: 'room-2',
      workOrderId: 'wo-2',
      action: DURABLE_LIVE_ACTIONS.VERIFY_DEPLOY_PROOF,
      payload: { repo: 'cloga/web-agent-hub', mergeCommitSha: mergeSha },
    })),
    deps,
  );
  assert.equal(deployRes.status, 200);
  assert.equal(deployRes.jsonBody.status, 'confirmed');
  assert.equal(deployRes.jsonBody.deployCommitSha, mergeSha);
});

test('contracts & error recovery: generation object, followup callbacks, host online/agentId, humanBoundary patch, and retry after transient failure', async () => {
  const store = createMemoryStore({
    roomId: 'room-3',
    workOrderId: 'wo-3',
    batchAttempt: 2,
    createdBy: { memberId: 'member-1' },
    nodes: { 'host-1': { turnId: 'turn-42', status: 'running' } },
    followupHook: { status: 'registered', precondition: { kind: 'terminal' } },
  });
  store.getSession = async (sessionId) => ({ sessionId, memberId: 'member-1', hostId: 'host-1', superMasterPolicy: {} });
  store.listAgentNodes = async () => [{ agentId: 'host-1', allowedMembers: ['member-1'] }];
  const env = { HUB_DURABLE_BRIDGE_SECRET: SECRET };

  // 1. ProbeEvidence receives canonical workOrderGeneration object
  let seenGeneration = null;
  const probeRes = await handleDurableWorkflowAction(
    makeRequest(makeSignedBody({ roomId: 'room-3', workOrderId: 'wo-3', action: DURABLE_LIVE_ACTIONS.PROBE_EVIDENCE })),
    {
      store,
      env,
      nowMs: NOW_MS,
      probeWorkOrderEvidence: async ({ generation }) => {
        seenGeneration = generation;
        return { verdict: 'confirmed_not_executed', evidenceGaps: [] };
      },
    },
  );
  assert.equal(probeRes.status, 200);
  assert.equal(probeRes.jsonBody.outcome, 'not_executed');
  assert.equal(typeof seenGeneration, 'object');
  assert.equal(seenGeneration.batchAttempt, 2);
  assert.ok(Array.isArray(seenGeneration.activeTurnIds));

  // 2. DispatchCriticTurn enriches hosts with online=true and releases idempotencyKey on transient failure
  let criticAttempts = 0;
  let seenHosts = null;
  const criticReq = makeSignedBody({
    roomId: 'room-3',
    workOrderId: 'wo-3',
    action: DURABLE_LIVE_ACTIONS.DISPATCH_CRITIC_TURN,
    idempotencyKey: 'k-transient-retry',
  });
  await assert.rejects(
    () => handleDurableWorkflowAction(makeRequest(criticReq), {
      store,
      env,
      nowMs: NOW_MS,
      loadMembers: () => [{ memberId: 'member-1', role: 'member' }],
      startIsolatedVerification: async ({ hosts }) => {
        criticAttempts += 1;
        seenHosts = hosts;
        throw new Error('transient_pubsub_503');
      },
    }),
    /transient_pubsub_503/,
  );
  assert.equal(seenHosts.length, 1);
  assert.equal(seenHosts[0].online, true);
  // Retry with the SAME idempotencyKey must re-execute instead of silently deduplicating
  const retryRes = await handleDurableWorkflowAction(makeRequest(criticReq), {
    store,
    env,
    nowMs: NOW_MS,
    loadMembers: () => [{ memberId: 'member-1', role: 'member' }],
    startIsolatedVerification: async () => {
      criticAttempts += 1;
      return { started: true, verificationRunId: 'vrun-retry' };
    },
  });
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.jsonBody.deduplicated, false);
  assert.equal(retryRes.jsonBody.dispatched, true);
  assert.equal(criticAttempts, 2);

  // 3. ProjectBlockedHandoff sets canonical humanDecisionPatch fields
  const blockRes = await handleDurableWorkflowAction(
    makeRequest(makeSignedBody({
      roomId: 'room-3',
      workOrderId: 'wo-3',
      action: DURABLE_LIVE_ACTIONS.PROJECT_BLOCKED_HANDOFF,
      idempotencyKey: 'k-block-hb',
      payload: { detail: { blockedReason: 'deploy_proof_timeout' } },
    })),
    {
      store,
      env,
      nowMs: NOW_MS,
      notifyVerificationEscalation: async () => {},
    },
  );
  assert.equal(blockRes.status, 200);
  assert.equal(store.getCurrent().verificationStatus, 'escalated');
  assert.equal(store.getCurrent().escalationTier, 'needs_human_decision');

  // 4. EmitFollowupWake supplies dispatch, authorizeRunner, and buildRunnerContext callbacks
  let wakeArgs = null;
  const wakeRes = await handleDurableWorkflowAction(
    makeRequest(makeSignedBody({
      roomId: 'room-3',
      workOrderId: 'wo-3',
      action: DURABLE_LIVE_ACTIONS.EMIT_FOLLOWUP_WAKE,
      idempotencyKey: 'k-wake-cb',
    })),
    {
      store,
      env,
      nowMs: NOW_MS,
      markFollowupWakePending: async () => ({ triggered: true, workOrder: store.getCurrent() }),
      wakeWorkOrderFollowup: async (args) => {
        wakeArgs = args;
      },
    },
  );
  assert.equal(wakeRes.status, 200);
  assert.equal(typeof wakeArgs.dispatch, 'function');
  assert.equal(typeof wakeArgs.authorizeRunner, 'function');
  assert.equal(typeof wakeArgs.buildRunnerContext, 'function');

  // 5. buildRunnerContext redacts member.passcode and emits canonical runnerSession + superMasterSystemPrompt
  store.getHost = async (hostId) => ({ hostId, label: 'h1', secretField: 'internal' });
  const runnerCtx = await wakeArgs.buildRunnerContext({ sessionId: 'sm-1', memberId: 'member-1', hostId: 'host-1' });
  // Without loadMembers override above, test with explicit member containing passcode:
  let redactionCtx = null;
  const store2 = createMemoryStore({
    roomId: 'room-4',
    workOrderId: 'wo-4',
    createdBy: { memberId: 'revoked-user' },
    targetHostIds: ['host-1'],
    followupHook: { status: 'registered', precondition: { kind: 'terminal' } },
  });
  store2.getHost = async (hostId) => ({ hostId, label: 'h1' });
  store2.getSession = async (sessionId) => ({ sessionId, memberId: 'owner-1', hostId: 'host-1', superMasterPolicy: {} });

  // 6. Unauthorized merge owner fails closed and never invokes dispatchHostPrMerge
  let mergeCalled = false;
  const unauthMerge = await handleDurableWorkflowAction(
    makeRequest(makeSignedBody({
      roomId: 'room-4',
      workOrderId: 'wo-4',
      action: DURABLE_LIVE_ACTIONS.DISPATCH_ZERO_LLM_MERGE,
      idempotencyKey: 'k-unauth-merge',
    })),
    {
      store: store2,
      env,
      nowMs: NOW_MS,
      loadMembers: () => [{ memberId: 'owner-1', role: 'owner', passcode: 'super-secret' }],
      authorizedMergeOwner: async () => null,
      dispatchHostPrMerge: async () => {
        mergeCalled = true;
        return { dispatched: true };
      },
    },
  );
  assert.equal(unauthMerge.status, 200);
  assert.equal(unauthMerge.jsonBody.dispatched, false);
  assert.equal(unauthMerge.jsonBody.reason, 'merge_owner_unauthorized');
  assert.equal(mergeCalled, false);

  // 7. Unknown/revoked memberId fails closed (no owner escalation)
  const revokedCritic = await handleDurableWorkflowAction(
    makeRequest(makeSignedBody({
      roomId: 'room-4',
      workOrderId: 'wo-4',
      action: DURABLE_LIVE_ACTIONS.DISPATCH_CRITIC_TURN,
      idempotencyKey: 'k-revoked-critic',
    })),
    {
      store: { ...store2, getSession: async () => ({ sessionId: 'sm-x', memberId: 'revoked-user' }) },
      env,
      nowMs: NOW_MS,
      loadMembers: () => [{ memberId: 'owner-1', role: 'owner', passcode: 'super-secret' }],
      startIsolatedVerification: async () => {
        throw new Error('must not execute for revoked member');
      },
    },
  );
  assert.equal(revokedCritic.status, 200);
  assert.equal(revokedCritic.jsonBody.dispatched, false);
  assert.equal(revokedCritic.jsonBody.reason, 'member_not_found');

  // 8. buildRunnerContext redaction & authorizeRunner fail-closed checks
  let capturedAuthorizeRunner = null;
  await handleDurableWorkflowAction(
    makeRequest(makeSignedBody({
      roomId: 'room-4',
      workOrderId: 'wo-4',
      action: DURABLE_LIVE_ACTIONS.EMIT_FOLLOWUP_WAKE,
      idempotencyKey: 'k-redact-ctx',
    })),
    {
      store: store2,
      env,
      nowMs: NOW_MS,
      loadMembers: () => [
        { memberId: 'owner-1', displayName: 'Owner', role: 'owner', passcode: 'top-secret-pin' },
        { memberId: 'member-2', displayName: 'Member', role: 'member', passcode: 'member-pin' },
      ],
      markFollowupWakePending: async () => ({ triggered: true, workOrder: store2.getCurrent() }),
      wakeWorkOrderFollowup: async ({ authorizeRunner, buildRunnerContext }) => {
        capturedAuthorizeRunner = authorizeRunner;
        redactionCtx = await buildRunnerContext({ sessionId: 'sm-owner', memberId: 'owner-1', hostId: 'host-1' });
      },
    },
  );
  assert.ok(redactionCtx);
  assert.equal(redactionCtx.runnerSession.sessionId, 'sm-owner');
  assert.equal(typeof redactionCtx.superMasterSystemPrompt, 'string');
  assert.equal(redactionCtx.member.memberId, 'owner-1');
  assert.equal(Object.hasOwn(redactionCtx.member, 'passcode'), false);
  assert.equal(Object.hasOwn(redactionCtx, 'session'), false);
  assert.equal(Object.hasOwn(redactionCtx, 'host'), false);
  assert.equal(runnerCtx, null);

  // authorizeRunner denies unknown/revoked member, missing/offline host, and ACL-denied member; approves authorized owner
  assert.equal(await capturedAuthorizeRunner({ sessionId: 'sm-1', memberId: 'revoked-user', hostId: 'host-1' }, store2.getCurrent()), false);
  assert.equal(await capturedAuthorizeRunner({ sessionId: 'sm-1', memberId: 'owner-1', hostId: 'offline-host' }, store2.getCurrent()), false);
  store2.listAgentNodes = async () => [{ agentId: 'host-1', allowedMembers: ['owner-1'] }];
  assert.equal(await capturedAuthorizeRunner({ sessionId: 'sm-1', memberId: 'member-2', hostId: 'host-1' }, store2.getCurrent()), false);
  assert.equal(await capturedAuthorizeRunner({ sessionId: 'sm-1', memberId: 'owner-1', hostId: 'host-1' }, store2.getCurrent()), true);

  // 8b. DispatchReworkTurn fails closed without mutating verificationStatus when member is missing/revoked
  const store3 = createMemoryStore({
    roomId: 'room-5',
    workOrderId: 'wo-5',
    createdBy: { memberId: 'revoked-user' },
    verificationReworkPending: true,
    verificationStatus: 'rejected',
  });
  store3.getSession = async () => ({ sessionId: 'sm-r', memberId: 'revoked-user' });
  const revokedRework = await handleDurableWorkflowAction(
    makeRequest(makeSignedBody({
      roomId: 'room-5',
      workOrderId: 'wo-5',
      action: DURABLE_LIVE_ACTIONS.DISPATCH_REWORK_TURN,
      idempotencyKey: 'k-revoked-rework',
    })),
    {
      store: store3,
      env,
      nowMs: NOW_MS,
      loadMembers: () => [{ memberId: 'owner-1', role: 'owner' }],
      returnVerifierRework: async () => {
        throw new Error('must not dispatch rework for revoked member');
      },
    },
  );
  assert.equal(revokedRework.status, 200);
  assert.equal(revokedRework.jsonBody.dispatched, false);
  assert.equal(revokedRework.jsonBody.sideEffectExecuted, false);
  assert.equal(revokedRework.jsonBody.reason, 'member_not_found');
  assert.equal(store3.getCurrent().verificationStatus, 'rejected');
  assert.equal((store3.getCurrent().durableAppliedActionKeys || []).includes('k-revoked-rework'), false);

  // 9. ReadGitHubMerge handles missing workOrder.mergeState without throwing TypeError
  const noMergeStateRes = await handleDurableWorkflowAction(
    makeRequest(makeSignedBody({
      roomId: 'room-4',
      workOrderId: 'wo-4',
      action: DURABLE_LIVE_ACTIONS.READ_GITHUB_MERGE,
      payload: { repo: 'cloga/web-agent-hub', prNumber: 670, headSha: 'a'.repeat(40), attempt: 1 },
    })),
    {
      store: store2,
      env,
      nowMs: NOW_MS,
      createGitHubIssueReader: () => ({
        readMergeReceipt: async () => ({ mergeCommitSha: 'b'.repeat(40), mergedAt: new Date(NOW_MS).toISOString() }),
      }),
    },
  );
  assert.equal(noMergeStateRes.status, 200);
  assert.equal(noMergeStateRes.jsonBody.merged, true);
  assert.equal(noMergeStateRes.jsonBody.mergeCommitSha, 'b'.repeat(40));
});

test('EmitFollowupWake wakes an already wake_pending hook (marked inline by routeVerifiedFollowup) and respects active lease', async () => {
  const env = { HUB_DURABLE_BRIDGE_SECRET: SECRET, HUB_PUBLIC_URL: 'https://ai.cloga.cc' };
  const store = createMemoryStore({
    roomId: 'room-wake',
    workOrderId: 'wo-wake',
    status: 'completed',
    verificationStatus: 'verified',
    followupHook: {
      followupId: 'fu-wake-pending',
      status: 'wake_pending',
      wakeOnTerminal: true,
      preconditionSatisfied: true,
      wakeLeaseUntil: 0,
      fallbackBackoffUntil: 0,
      wakeAttempts: 0,
    },
  });
  let markCalls = 0;
  let wakeCalls = 0;
  const res = await handleDurableWorkflowAction(
    makeRequest(makeSignedBody({
      roomId: 'room-wake',
      workOrderId: 'wo-wake',
      action: DURABLE_LIVE_ACTIONS.EMIT_FOLLOWUP_WAKE,
      idempotencyKey: 'k-wake-pending-1',
    })),
    {
      store,
      env,
      nowMs: NOW_MS,
      markFollowupWakePending: async () => { markCalls += 1; return { triggered: true }; },
      wakeWorkOrderFollowup: async ({ order }) => {
        wakeCalls += 1;
        assert.equal(order.followupHook.status, 'wake_pending');
      },
    },
  );
  assert.equal(res.status, 200);
  assert.equal(res.jsonBody.wakeupTriggered, true);
  assert.equal(markCalls, 0);
  assert.equal(wakeCalls, 1);

  // Active lease prevents duplicate wake
  const leasedStore = createMemoryStore({
    roomId: 'room-wake-2',
    workOrderId: 'wo-wake-2',
    status: 'completed',
    verificationStatus: 'verified',
    followupHook: {
      followupId: 'fu-wake-leased',
      status: 'wake_pending',
      wakeLeaseUntil: NOW_MS + 30_000,
    },
  });
  let leasedWakeCalls = 0;
  const leasedRes = await handleDurableWorkflowAction(
    makeRequest(makeSignedBody({
      roomId: 'room-wake-2',
      workOrderId: 'wo-wake-2',
      action: DURABLE_LIVE_ACTIONS.EMIT_FOLLOWUP_WAKE,
      idempotencyKey: 'k-wake-leased-1',
    })),
    {
      store: leasedStore,
      env,
      nowMs: NOW_MS,
      wakeWorkOrderFollowup: async () => { leasedWakeCalls += 1; },
    },
  );
  assert.equal(leasedRes.status, 200);
  assert.equal(leasedRes.jsonBody.wakeupTriggered, false);
  assert.equal(leasedWakeCalls, 0);
});

test('DispatchZeroLlmMerge exposes stale_review_base reason and triggers immediate bounded re-verification (#1419)', async () => {
  const env = { HUB_DURABLE_BRIDGE_SECRET: SECRET, HUB_PUBLIC_URL: 'https://ai.cloga.cc' };
  const store = createMemoryStore({
    roomId: 'room-stale',
    workOrderId: 'wo-stale',
    status: 'completed',
    verificationStatus: 'verified',
    orchestrationEngine: 'durable_v1',
    durableShadowMode: false,
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: 'room-stale',
    mergeState: { status: 'merge_eligible', repo: 'cloga/web-agent-hub', prNumber: 1376, headSha: 'a'.repeat(40) },
  });
  let triggerCalls = 0;
  const res = await handleDurableWorkflowAction(
    makeRequest(makeSignedBody({
      roomId: 'room-stale',
      workOrderId: 'wo-stale',
      action: DURABLE_LIVE_ACTIONS.DISPATCH_ZERO_LLM_MERGE,
      idempotencyKey: 'k-stale-merge-1',
    })),
    {
      store,
      env,
      nowMs: NOW_MS,
      authorizedMergeOwner: async () => ({ memberId: 'owner-1', sessionId: 'room-stale' }),
      loadMembers: () => [{ memberId: 'owner-1', role: 'owner' }],
      dispatchHostPrMerge: async () => ({
        dispatched: false,
        reason: 'stale_review_base',
        workOrder: {
          ...store.getCurrent(),
          verificationStatus: 'pending_verification',
          mergeState: null,
          verificationBaseRetry: { forceFull: true, scopeChanged: false, notBefore: NOW_MS },
        },
      }),
      triggerSuperMasterWorkOrderVerification: async (_s, _r, wo) => {
        triggerCalls += 1;
        return { workOrder: { ...wo, verificationStatus: 'verifying', verificationBaseRetry: null } };
      },
    },
  );
  assert.equal(res.status, 200);
  assert.equal(res.jsonBody.dispatched, false);
  assert.equal(res.jsonBody.reason, 'stale_review_base');
  assert.equal(res.jsonBody.reverificationTriggered, true);
  assert.equal(res.jsonBody.verificationStatus, 'verifying');
  assert.equal(triggerCalls, 1);

  // P1-2 regression: rejected / needs_lead_triage / Stage-1 auto-rework (pending_delivery or '') must NOT falsely report reverificationTriggered: true
  for (const [label, reverifyOut, expectRework, expectStatus] of [
    ['rejected', { verificationStatus: 'rejected' }, true, 'rejected'],
    ['needs_lead_triage', { verificationStatus: 'needs_lead_triage' }, undefined, 'needs_lead_triage'],
    ['stage1_pending_delivery', { verificationStatus: 'pending_delivery', stage1ShortCircuited: true }, true, 'pending_delivery'],
    ['stage1_empty_status', { verificationStatus: '', stage1ShortCircuited: true }, true, 'rejected'],
  ]) {
    const store2 = createMemoryStore({
      roomId: `room-${label}`,
      workOrderId: `wo-${label}`,
      status: 'completed',
      verificationStatus: 'verified',
      orchestrationEngine: 'durable_v1',
      durableShadowMode: false,
      ownerKind: 'super_master',
      dispatchedBySuperMasterSessionId: `room-${label}`,
      mergeState: { status: 'merge_eligible', repo: 'cloga/web-agent-hub', prNumber: 1376, headSha: 'a'.repeat(40) },
    });
    const r2 = await handleDurableWorkflowAction(
      makeRequest(makeSignedBody({
        roomId: `room-${label}`,
        workOrderId: `wo-${label}`,
        action: DURABLE_LIVE_ACTIONS.DISPATCH_ZERO_LLM_MERGE,
        idempotencyKey: `k-stale-${label}`,
      })),
      {
        store: store2,
        env,
        nowMs: NOW_MS,
        authorizedMergeOwner: async () => ({ memberId: 'owner-1', sessionId: `room-${label}` }),
        loadMembers: () => [{ memberId: 'owner-1', role: 'owner' }],
        dispatchHostPrMerge: async () => ({
          dispatched: false,
          reason: 'stale_review_base',
          workOrder: {
            ...store2.getCurrent(),
            verificationStatus: 'pending_verification',
            mergeState: null,
            verificationBaseRetry: { forceFull: true, scopeChanged: false, notBefore: NOW_MS },
          },
        }),
        triggerSuperMasterWorkOrderVerification: async (_s, _r, wo) => ({
          stage1ShortCircuited: Boolean(reverifyOut.stage1ShortCircuited),
          workOrder: { ...wo, verificationStatus: reverifyOut.verificationStatus, verificationBaseRetry: null },
        }),
      },
    );
    assert.equal(r2.status, 200);
    assert.equal(r2.jsonBody.reason, 'stale_review_base');
    assert.equal(r2.jsonBody.reverificationTriggered, undefined);
    assert.equal(r2.jsonBody.reworkTriggered, expectRework);
    assert.equal(r2.jsonBody.verificationStatus, expectStatus);
  }
});

