'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { createHash } = require('node:crypto');

const originalLoad = Module._load;
Module._load = function loadWithAzureStub(request) {
  if (request === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
let storeModule, auth, verifier, sessions;
try {
  storeModule = require('../src/lib/store');
  auth = require('../src/lib/auth');
  verifier = require('../src/lib/superMasterVerifier');
  sessions = require('../src/functions/sessions');
  require('../src/functions/sessionQueue');
} finally {
  Module._load = originalLoad;
}

const {
  MAX_PROGRESS_CHECKPOINTS,
  DEFAULT_BACKGROUND_WAIT_MAX_MS,
  classifyTrustedDeliveryState,
  evaluateCriticSeverity,
  evaluateProgressCheckpoint,
  computeCriteriaDigest,
  evaluateTrustedCriticEvidenceReuse,
  isEligibleIsolatedBottleneckBlockedDelivery,
} = require('../src/lib/criticAcceptance');
const { readInternalDesignReview } = require('../src/lib/superMaster');

const SHA_A = '1111111111111111111111111111111111111111';
const SHA_B = '2222222222222222222222222222222222222222';
const HOST_TOKEN = 'wave2-critic-test-host-token';

function makeReq({ headers = {}, body = {}, params = {}, url = 'http://localhost/api/test' } = {}) {
  return { headers, params, url, query: {}, async json() { return body; } };
}

function ownerCookie() {
  return auth.buildSessionCookie(auth.signSessionToken('owner'), { secure: false }).split(';')[0];
}

async function createIntegrationFixture(t) {
  const prevEnv = { ...process.env };
  process.env.NODE_ENV = 'test';
  process.env.HUB_SESSION_SECRET = 'wave2-critic-test-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{
    memberId: 'owner', displayName: 'Owner', role: 'owner',
    allowedHosts: ['*'],
  }]);
  const store = new storeModule.MemoryStore();
  storeModule.resetStoreForTest(store);
  t.after(() => {
    storeModule.resetStoreForTest(null);
    process.env = prevEnv;
  });
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202, async text() { return ''; } }));

  const nowIso = new Date().toISOString();
  const tokenHash = `sha256:${createHash('sha256').update(HOST_TOKEN).digest('hex')}`;
  for (const hostId of ['worker', 'reviewer']) {
    await store.saveAgentNode({ agentId: hostId, displayName: hostId, adapterType: 'copilot-cli', allowedMembers: ['owner'], tokenHash });
    await store.upsertHost({
      hostId, displayName: hostId, adapterType: 'copilot-cli',
      online: true, lastSeenAt: nowIso, capabilities: { readonly: true, github: true, superMaster: true },
    });
  }
  const smSession = await store.createSession({
    sessionId: 'sm_wave2', hostId: 'reviewer', memberId: 'owner', isSuperMaster: true, title: 'Super Master',
  });
  const execSession = await store.createSession({
    sessionId: 'exec_wave2', hostId: 'worker', memberId: 'owner',
    workOrderRoomId: smSession.sessionId, workOrderId: 'wo_wave2',
  });
  const workOrder = await store.createWorkOrder(smSession.sessionId, {
    workOrderId: 'wo_wave2',
    roomId: smSession.sessionId,
    title: 'Wave 2 test order',
    prompt: 'Implement Critic severity and progress awareness.',
    acceptanceCriteria: ['Prevent premature acceptance', 'Classify P0/P1/P2 severity'],
    status: 'running',
    targetHostIds: ['worker'],
    batchAttempt: 1,
    dispatchedBySuperMasterSessionId: smSession.sessionId,
    ownerKind: 'super_master',
    verificationStatus: 'pending_delivery',
    nodes: {
      worker: {
        hostId: 'worker',
        displayName: 'Worker',
        status: 'running',
        turnId: 't_exec_1',
        execSessionId: execSession.sessionId,
        startedAt: nowIso,
      },
    },
  });
  return { store, smSession, execSession, workOrder };
}

test('trusted delivery state: structured in_flight wait is recognized, prose-only wait is not', () => {
  const nowMs = Date.parse('2026-12-14T02:00:00Z');
  const trusted = classifyTrustedDeliveryState({
    role: 'assistant',
    status: 'completed',
    turnId: 't_1',
    content: 'Waiting for background Critic subagent to finish.',
    deliveryState: 'in_flight',
    backgroundWait: {
      kind: 'critic',
      ref: 'critic-run-42',
      status: 'in_progress',
      eventId: 'evt-wait-1',
    },
  }, { nowMs });

  assert.equal(trusted.phase, 'in_flight');
  assert.equal(trusted.isDuplicate, false);
  assert.equal(trusted.backgroundWait.kind, 'critic');
  assert.equal(trusted.backgroundWait.ref, 'critic-run-42');
  assert.equal(trusted.backgroundWait.heartbeatCount, 1);
  assert.equal(Date.parse(trusted.backgroundWait.deadlineAt), nowMs + DEFAULT_BACKGROUND_WAIT_MAX_MS);

  const proseOnly = classifyTrustedDeliveryState({
    role: 'assistant',
    status: 'completed',
    turnId: 't_1',
    content: 'Still waiting for background Critic and CI checks to complete, please do not verify yet.',
  }, { nowMs });
  assert.equal(proseOnly.phase, 'has_result');
  assert.equal(proseOnly.backgroundWait, null);
});

test('trusted delivery state: duplicate wait events do not double-count and hard cap blocks unlimited heartbeats', () => {
  const t0 = Date.parse('2026-12-14T02:00:00Z');
  const first = classifyTrustedDeliveryState({
    role: 'assistant',
    turnId: 't_1',
    deliveryState: 'in_flight',
    backgroundWait: { kind: 'ci', ref: 'run-999', status: 'in_progress', eventId: 'evt-ci-1' },
  }, { nowMs: t0 });

  const duplicate = classifyTrustedDeliveryState({
    role: 'assistant',
    turnId: 't_1',
    deliveryState: 'in_flight',
    backgroundWait: { kind: 'ci', ref: 'run-999', status: 'in_progress', eventId: 'evt-ci-1' },
  }, { nowMs: t0 + 15000, priorWaitState: first.backgroundWait, seenEventIds: first.seenEventIds });

  assert.equal(duplicate.phase, 'in_flight');
  assert.equal(duplicate.isDuplicate, true);
  assert.equal(duplicate.backgroundWait.heartbeatCount, 1);
  assert.equal(duplicate.backgroundWait.deadlineAt, first.backgroundWait.deadlineAt);

  const second = classifyTrustedDeliveryState({
    role: 'assistant',
    turnId: 't_1',
    deliveryState: 'in_flight',
    backgroundWait: { kind: 'ci', ref: 'run-999', status: 'in_progress', eventId: 'evt-ci-2' },
  }, { nowMs: t0 + 60000, priorWaitState: first.backgroundWait, seenEventIds: first.seenEventIds });

  assert.equal(second.phase, 'in_flight');
  assert.equal(second.isDuplicate, false);
  assert.equal(second.backgroundWait.heartbeatCount, 2);
  assert.equal(second.backgroundWait.deadlineAt, first.backgroundWait.deadlineAt);

  const expired = classifyTrustedDeliveryState({
    role: 'assistant',
    turnId: 't_1',
    deliveryState: 'in_flight',
    backgroundWait: { kind: 'ci', ref: 'run-999', status: 'in_progress', eventId: 'evt-ci-3' },
  }, {
    nowMs: t0 + DEFAULT_BACKGROUND_WAIT_MAX_MS + 1000,
    priorWaitState: second.backgroundWait,
    seenEventIds: second.seenEventIds,
  });

  assert.equal(expired.phase, 'failed_or_timed_out');
  assert.equal(expired.reason, 'background_wait_deadline_exceeded');
});

test('critic severity: P0/P1 blocks verified, pure P2 does not hard-block or auto-approve, explicit requirement/gate failure never downgrades', () => {
  const completedOrder = {
    status: 'completed',
    acceptanceCriteria: ['All unit tests pass', 'Preserve ACL boundaries'],
    verificationPrecheck: { passed: true, blockers: [] },
  };

  const p1OnVerified = evaluateCriticSeverity({
    verdict: 'verified',
    evidence: `Commit ${SHA_A}; verify:fast passed.`,
    findings: [{ severity: 'P1', message: 'Missing error handling on timeout path' }],
    workOrder: completedOrder,
  });
  assert.equal(p1OnVerified.allowed, false);
  assert.equal(p1OnVerified.code, 'CRITIC_BLOCKING_SEVERITY');
  assert.equal(p1OnVerified.effectiveSeverity, 'P1');

  const p2OnVerified = evaluateCriticSeverity({
    verdict: 'verified',
    evidence: `Commit ${SHA_A}; verify:fast 826 passed.`,
    findings: [{ severity: 'P2', category: 'style', advisory: true, message: 'Consider renaming helper variable for readability' }],
    workOrder: completedOrder,
  });
  assert.equal(p2OnVerified.allowed, true);
  assert.equal(p2OnVerified.effectiveSeverity, 'P2');
  assert.equal(p2OnVerified.blocking, false);
  assert.equal(p2OnVerified.advisoryFindings.length, 1);
  const declaredBlocker = evaluateCriticSeverity({
    verdict: 'verified', severity: 'P1', evidence: `Commit ${SHA_A}.`,
    findings: [{ severity: 'P2', category: 'style', message: 'Optional cleanup' }],
    workOrder: completedOrder,
  });
  assert.equal(declaredBlocker.code, 'CRITIC_BLOCKING_SEVERITY');
  assert.equal(declaredBlocker.effectiveSeverity, 'P1');

  const p2OnRejected = evaluateCriticSeverity({
    verdict: 'rejected',
    evidence: `Commit ${SHA_A}; minor naming suggestion only.`,
    findings: [{ severity: 'P2', category: 'style', advisory: true, message: 'Rename local variable foo to bar' }],
    workOrder: completedOrder,
  });
  assert.equal(p2OnRejected.allowed, false);
  assert.equal(p2OnRejected.code, 'ADVISORY_P2_NON_BLOCKING');
  assert.equal(p2OnRejected.consumesRejectionBudget, false);

  const explicitReqDowngradeAttempt = evaluateCriticSeverity({
    verdict: 'rejected',
    evidence: `Commit ${SHA_A}; acceptance criterion #2 not implemented.`,
    findings: [{ severity: 'P2', explicitRequirement: true, message: 'Criterion #2 ACL check missing' }],
    workOrder: completedOrder,
  });
  assert.equal(explicitReqDowngradeAttempt.allowed, true);
  assert.equal(explicitReqDowngradeAttempt.effectiveSeverity, 'P1');
  assert.equal(explicitReqDowngradeAttempt.blocking, true);
  assert.equal(explicitReqDowngradeAttempt.consumesRejectionBudget, true);

  const gateFailDowngradeAttempt = evaluateCriticSeverity({
    verdict: 'verified',
    evidence: `Commit ${SHA_A}; 1 test failed in CI.`,
    findings: [{ severity: 'P2', gateFailure: true, message: 'CI api-unit failed' }],
    workOrder: completedOrder,
  });
  assert.equal(gateFailDowngradeAttempt.allowed, false);
  assert.equal(gateFailDowngradeAttempt.code, 'CRITIC_BLOCKING_SEVERITY');
  assert.equal(gateFailDowngradeAttempt.effectiveSeverity, 'P0');
});

test('verified reports: structured gaps and actual omissions block; examples and negative findings do not', async (t) => {
  const { store, smSession, workOrder } = await createIntegrationFixture(t);
  await store.saveSuperMasterPolicy('owner', { parallelVerification: false, verificationMode: 'strict' });
  const params = { sessionId: smSession.sessionId, workOrderId: workOrder.workOrderId };
  await store.mutateWorkOrder(params.sessionId, params.workOrderId, () => ({ patch: { status: 'completed' } }));
  const anchor = `Reviewed ${SHA_A}; 5/5 checks passed.`;
  const verify = (evidence, fields = {}) => sessions.handleVerifyWorkOrder(makeReq({
    params, headers: { cookie: ownerCookie() }, body: { verdict: 'verified', evidence, ...fields },
  }));
  for (const [evidence, fields, missing] of [
    [anchor, { evidenceComplete: true, missingEvidence: ['diff', 'ci'] }, ['diff', 'ci']],
    [anchor, { evidenceComplete: false }, ['evidenceComplete']],
    [anchor, { missingEvidence: 'diff' }, ['missingEvidence']],
    [`VERDICT: PASS\nreviewEvidence: {"missingEvidence":["job log"]}\n${anchor}`, {}, ['job log']],
    [`VERDICT: PASS\n\nreviewEvidence: {"missingEvidence":["diff"]}\n${anchor}`, {}, ['diff']],
    [`reviewEvidence: {bad json}\n${anchor}`, {}, ['reviewEvidence']],
    [`${anchor} Missing diff.`, {}, ['diff']],
    [`${anchor} I could not inspect the actual diff.`, {}, ['diff']],
    [`${anchor} 未核验 CI。`, { evidenceComplete: true }, ['ci']],
    [`${anchor} Example: "missing diff"; CI was not verified.`, {}, ['ci']],
  ]) {
    const res = await verify(evidence, fields);
    assert.equal(res.status, 409, evidence);
    assert.equal(res.jsonBody.code, 'CRITIC_EVIDENCE_INCOMPLETE');
    assert.deepEqual(res.jsonBody.missingEvidence, missing);
  }
  assert.equal((await verify('Reviewed without an independently checkable reference')).jsonBody.code,
    'STRICT_VERIFICATION_EVIDENCE_INSUFFICIENT');
  assert.equal((await verify('VERDICT: PASS\nreviewEvidence: {"evidenceComplete":true}\nNo supporting references provided')).jsonBody.code,
    'STRICT_VERIFICATION_EVIDENCE_INSUFFICIENT');
  assert.equal((await verify(`${anchor} Example: "CI failed"; CI failed on api-unit.`)).jsonBody.effectiveSeverity, 'P0');
  const ok = await verify(`VERDICT: PASS\n${anchor} 未发现缺失，无需补充。反例：“missing diff”；example: \`CI failed\`.`,
    { missingEvidence: [], evidenceComplete: true });
  assert.equal(ok.status, 200);

  // Light verification mode must not be forced into strict anchor/status checks by a VERDICT: PASS header.
  await store.saveSuperMasterPolicy('owner', { parallelVerification: false, verificationMode: 'light' });
  await store.mutateWorkOrder(params.sessionId, params.workOrderId, () => ({ patch: { status: 'running', verificationStatus: 'pending' } }));
  const lightOk = await verify('VERDICT: PASS\nLooks good.', { missingEvidence: [], evidenceComplete: true });
  assert.equal(lightOk.status, 200);
});

test('a quoted failure example is not an observed gate failure', () => {
  assert.equal(evaluateCriticSeverity({ verdict: 'verified',
    evidence: `VERDICT: PASS\n${SHA_A}; 5/5 passed. 反例：\`CI failed\`。无需补充。`,
  }).allowed, true);
});

test('a trusted PASS cannot be reused when the report declares missing evidence', () => {
  const candidateEvidence = { trusted: true, isolatedReadonly: true, verdict: 'PASS', headSha: SHA_A,
    criteriaDigest: computeCriteriaDigest([]), coveredPaths: ['api/test/'], missingEvidence: ['diff'] };
  const result = evaluateTrustedCriticEvidenceReuse({ candidateEvidence, workOrder: {}, currentHeadSha: SHA_A,
    changedFiles: ['api/test/example.js'] });
  assert.equal(result.reusable, false);
  assert.deepEqual(result.missingEvidence, ['diff']);
});

test('progress-aware budget: max 5 non-rejection checkpoints with new objective evidence, dedupes repeats, rejects no-progress', () => {
  assert.equal(MAX_PROGRESS_CHECKPOINTS, 5);
  let state = null;
  for (let i = 1; i <= 5; i += 1) {
    const res = evaluateProgressCheckpoint({
      priorState: state,
      eventId: `prog-${i}`,
      objectiveEvidence: { headSha: `${String(i).repeat(40)}`, runId: `run-${i}` },
      nowMs: Date.parse('2026-12-14T02:00:00Z') + i * 60000,
    });
    assert.equal(res.accepted, true);
    assert.equal(res.state.count, i);
    state = res.state;
  }

  const dup = evaluateProgressCheckpoint({
    priorState: state,
    eventId: 'prog-5',
    objectiveEvidence: { headSha: '5'.repeat(40), runId: 'run-5' },
    nowMs: Date.parse('2026-12-14T02:06:00Z'),
  });
  assert.equal(dup.accepted, true);
  assert.equal(dup.isDuplicate, true);
  assert.equal(dup.state.count, 5);

  const sixth = evaluateProgressCheckpoint({
    priorState: state,
    eventId: 'prog-6',
    objectiveEvidence: { headSha: '6'.repeat(40), runId: 'run-6' },
    nowMs: Date.parse('2026-12-14T02:07:00Z'),
  });
  assert.equal(sixth.accepted, false);
  assert.equal(sixth.code, 'PROGRESS_BUDGET_EXHAUSTED');
  assert.equal(sixth.state.count, 5);

  const first = evaluateProgressCheckpoint({
    priorState: null,
    eventId: 'np-1',
    objectiveEvidence: { headSha: SHA_A },
    nowMs: Date.parse('2026-12-14T02:00:00Z'),
  });
  const noProgress = evaluateProgressCheckpoint({
    priorState: first.state,
    eventId: 'np-2',
    objectiveEvidence: { headSha: SHA_A },
    nowMs: Date.parse('2026-12-14T02:01:00Z'),
  });
  assert.equal(noProgress.accepted, false);
  assert.equal(noProgress.code, 'NO_OBJECTIVE_PROGRESS');
  assert.equal(noProgress.state.count, 1);
  assert.equal(noProgress.state.noProgressCount, 1);
  const second = evaluateProgressCheckpoint({ priorState: first.state, objectiveEvidence: { headSha: SHA_B } });
  const replay = evaluateProgressCheckpoint({ priorState: second.state, objectiveEvidence: { headSha: SHA_A } });
  assert.equal(replay.code, 'NO_OBJECTIVE_PROGRESS');
  assert.equal(replay.state.count, 2);
});

test('trusted Critic evidence reuse: requires exact SHA, criteria digest, scope coverage, no conflict, non-L3, and never auto-approves', () => {
  const criteria = ['Prevent premature acceptance', 'Classify P0/P1/P2 severity'];
  const criteriaDigest = computeCriteriaDigest(criteria);
  const workOrder = {
    acceptanceCriteria: criteria,
    verificationPrecheck: { passed: true, blockers: [] },
    verificationHistory: [],
  };
  const validCandidate = {
    trusted: true,
    isolatedReadonly: true,
    verdict: 'PASS',
    headSha: SHA_A,
    criteriaDigest,
    coveredPaths: ['api/src/lib/criticAcceptance.js', 'api/test/'],
  };

  const ok = evaluateTrustedCriticEvidenceReuse({
    workOrder,
    candidateEvidence: validCandidate,
    currentHeadSha: SHA_A,
    changedFiles: ['api/src/lib/criticAcceptance.js', 'api/test/critic-severity-progress.test.js'],
    riskTier: 'L2',
  });
  assert.equal(ok.reusable, true);
  assert.equal(ok.autoApprove, false);
  assert.equal(ok.requiresIndependentAcceptance, true);

  assert.equal(evaluateTrustedCriticEvidenceReuse({
    workOrder, candidateEvidence: validCandidate, currentHeadSha: SHA_B,
    changedFiles: ['api/src/lib/criticAcceptance.js'], riskTier: 'L2',
  }).reason, 'HEAD_SHA_MISMATCH');

  assert.equal(evaluateTrustedCriticEvidenceReuse({
    workOrder: { ...workOrder, acceptanceCriteria: [...criteria, 'Extra criterion'] },
    candidateEvidence: validCandidate, currentHeadSha: SHA_A,
    changedFiles: ['api/src/lib/criticAcceptance.js'], riskTier: 'L2',
  }).reason, 'CRITERIA_MISMATCH');

  assert.equal(evaluateTrustedCriticEvidenceReuse({
    workOrder, candidateEvidence: validCandidate, currentHeadSha: SHA_A,
    changedFiles: ['api/src/lib/criticAcceptance.js', 'api/src/functions/sessions.js'], riskTier: 'L2',
  }).reason, 'SCOPE_UNCOVERED');

  assert.equal(evaluateTrustedCriticEvidenceReuse({
    workOrder, candidateEvidence: validCandidate, currentHeadSha: SHA_A,
    changedFiles: ['api/src/lib/criticAcceptance.js'], riskTier: 'L3',
  }).reason, 'HIGH_RISK_INDEPENDENT_REQUIRED');

  assert.equal(evaluateTrustedCriticEvidenceReuse({
    workOrder,
    candidateEvidence: { ...validCandidate, coveredPaths: ['.github/workflows/ci.yml'] },
    currentHeadSha: SHA_A,
    changedFiles: ['.github/workflows/ci.yml'],
    riskTier: 'L2',
  }).reason, 'HIGH_RISK_INDEPENDENT_REQUIRED');

  assert.equal(evaluateTrustedCriticEvidenceReuse({
    workOrder: {
      ...workOrder,
      verificationHistory: [{ verdict: 'rejected', headSha: SHA_A, effectiveSeverity: 'P1' }],
    },
    candidateEvidence: validCandidate, currentHeadSha: SHA_A,
    changedFiles: ['api/src/lib/criticAcceptance.js'], riskTier: 'L2',
  }).reason, 'CONFLICTING_FINDINGS');

  assert.equal(evaluateTrustedCriticEvidenceReuse({
    workOrder,
    candidateEvidence: { ...validCandidate, trusted: false },
    currentHeadSha: SHA_A,
    changedFiles: ['api/src/lib/criticAcceptance.js'],
    riskTier: 'L2',
  }).reason, 'UNTRUSTED_EVIDENCE');
});

test('integration: in_flight background wait prevents premature acceptance, blocks budget burn, dedupes repeats, and recovers on disconnect/deadline', async (t) => {
  const { store, smSession, execSession, workOrder } = await createIntegrationFixture(t);
  const hostHeaders = { authorization: `Bearer ${HOST_TOKEN}`, 'x-hub-host-id': 'worker' };

  // 1. Host ends turn with trusted in_flight wait for background Critic
  const waitRes = await sessions.handleAppendMessage(makeReq({
    headers: hostHeaders,
    params: { sessionId: execSession.sessionId },
    body: {
      turnId: 't_exec_1',
      role: 'assistant',
      status: 'completed',
      content: 'Waiting for background Critic subagent.',
      deliveryState: 'in_flight',
      backgroundWait: { kind: 'critic', ref: 'critic-101', status: 'in_progress', eventId: 'evt-w1' },
    },
  }));
  assert.equal(waitRes.status, 201);
  let order = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
  assert.equal(order.status, 'running');
  assert.equal(order.verificationStatus, 'pending_delivery');
  assert.equal(order.nodes.worker.deliveryPhase, 'in_flight');
  assert.equal(order.nodes.worker.backgroundWait.heartbeatCount, 1);

  // 2. Duplicate wait event does not double-count heartbeatCount
  await sessions.handleAppendMessage(makeReq({
    headers: hostHeaders,
    params: { sessionId: execSession.sessionId },
    body: {
      turnId: 't_exec_1',
      role: 'assistant',
      status: 'completed',
      content: 'Waiting for background Critic subagent.',
      deliveryState: 'in_flight',
      backgroundWait: { kind: 'critic', ref: 'critic-101', status: 'in_progress', eventId: 'evt-w1' },
    },
  }));
  order = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
  assert.equal(order.nodes.worker.backgroundWait.heartbeatCount, 1);

  // 3. Premature verify_task(rejected) while in_flight is blocked and does NOT deduct verificationAttempts
  const prematureReject = await sessions.handleVerifyWorkOrder(makeReq({
    headers: { cookie: ownerCookie() },
    params: { sessionId: smSession.sessionId, workOrderId: workOrder.workOrderId },
    body: { verdict: 'rejected', evidence: `Premature rejection while Critic is still running at ${SHA_A}.` },
  }));
  assert.equal(prematureReject.status, 409);
  assert.equal(prematureReject.jsonBody.code, 'DELIVERY_IN_FLIGHT');
  order = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
  assert.equal(Number(order.verificationAttempts || 0), 0);

  // 4. Bounded recovery when wait exceeds absolute deadline even if host is still online
  const deadlineMs = Date.parse(order.nodes.worker.backgroundWait.deadlineAt);
  const hostMap = new Map([['worker', { hostId: 'worker', online: true, lastSeenAt: new Date(deadlineMs + 500).toISOString() }]]);
  const recovered = await sessions.reconcileWorkOrderLiveness(store, smSession.sessionId, order, deadlineMs + 1000, { hostMap });
  assert.equal(recovered.status, 'timed_out');
  assert.equal(recovered.nodes.worker.status, 'timed_out');
  assert.equal(recovered.nodes.worker.deliveryPhase, 'failed_or_timed_out');
  assert.equal(recovered.nodes.worker.backgroundWait, null);
});

test('integration: disconnect during in_flight recovers to offline within grace', async (t) => {
  const { store, smSession, execSession, workOrder } = await createIntegrationFixture(t);
  const hostHeaders = { authorization: `Bearer ${HOST_TOKEN}`, 'x-hub-host-id': 'worker' };
  await sessions.handleAppendMessage(makeReq({
    headers: hostHeaders,
    params: { sessionId: execSession.sessionId },
    body: {
      turnId: 't_exec_1',
      role: 'assistant',
      status: 'completed',
      content: 'Waiting for background CI.',
      deliveryState: 'in_flight',
      backgroundWait: { kind: 'ci', ref: 'run-55', status: 'in_progress', eventId: 'evt-disc-1' },
    },
  }));
  const order = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
  const startedMs = Date.parse(order.nodes.worker.backgroundWait.startedAt);
  const offlineHostMap = new Map([['worker', { hostId: 'worker', online: false, lastSeenAt: new Date(startedMs).toISOString() }]]);
  const recovered = await sessions.reconcileWorkOrderLiveness(store, smSession.sessionId, order, startedMs + 10 * 60000, { hostMap: offlineHostMap });
  assert.equal(recovered.status, 'offline');
  assert.equal(recovered.nodes.worker.status, 'offline');
  assert.equal(recovered.nodes.worker.deliveryPhase, 'failed_or_timed_out');
});

test('integration: handleVerifyWorkOrder enforces severity P0/P1/P2, progress cap 5 without rework, event dedupe, and packet evidence reuse', async (t) => {
  const { store, smSession, execSession, workOrder } = await createIntegrationFixture(t);
  await store.saveSuperMasterPolicy('owner', { parallelVerification: false, verificationMode: 'strict' });
  const hostHeaders = { authorization: `Bearer ${HOST_TOKEN}`, 'x-hub-host-id': 'worker' };

  // Complete delivery with real anchors
  const doneRes = await sessions.handleAppendMessage(makeReq({
    headers: hostHeaders,
    params: { sessionId: execSession.sessionId },
    body: {
      turnId: 't_exec_1',
      role: 'assistant',
      status: 'completed',
      content: `Implemented Wave 2 at commit ${SHA_A}; api/src/lib/criticAcceptance.js PASSED 10/10.`,
    },
  }));
  assert.equal(doneRes.status, 201);

  // Progress-aware non-rejection checkpoints: up to 5 with new objective evidence, zero rejection budget consumed
  for (let i = 1; i <= 5; i += 1) {
    const res = await sessions.handleVerifyWorkOrder(makeReq({
      headers: { cookie: ownerCookie() },
      params: { sessionId: smSession.sessionId, workOrderId: workOrder.workOrderId },
      body: {
        verdict: 'in_progress',
        evidence: `Observed CI progress #${i} at commit ${String(i).repeat(40)}`,
        eventId: `prog-int-${i}`,
        objectiveEvidence: { headSha: String(i).repeat(40), runId: `ci-${i}` },
      },
    }));
    assert.equal(res.status, 200);
    assert.equal(res.jsonBody.progressAwareness.count, i);
    assert.equal(res.jsonBody.verificationAttempts, 0);
  }
  // 6th progress checkpoint -> 409 PROGRESS_BUDGET_EXHAUSTED, still 0 rejection attempts
  const sixth = await sessions.handleVerifyWorkOrder(makeReq({
    headers: { cookie: ownerCookie() },
    params: { sessionId: smSession.sessionId, workOrderId: workOrder.workOrderId },
    body: {
      verdict: 'in_progress',
      evidence: `Observed CI progress #6 at commit ${'6'.repeat(40)}`,
      eventId: 'prog-int-6',
      objectiveEvidence: { headSha: '6'.repeat(40), runId: 'ci-6' },
    },
  }));
  assert.equal(sixth.status, 409);
  assert.equal(sixth.jsonBody.code, 'PROGRESS_BUDGET_EXHAUSTED');

  // Pure advisory P2 with rejected -> 409 ADVISORY_P2_NON_BLOCKING (no rejection budget spent, no auto-approve)
  const p2Reject = await sessions.handleVerifyWorkOrder(makeReq({
    headers: { cookie: ownerCookie() },
    params: { sessionId: smSession.sessionId, workOrderId: workOrder.workOrderId },
    body: {
      verdict: 'rejected',
      evidence: `Commit ${SHA_A}; minor style nit only.`,
      findings: [{ severity: 'P2', category: 'style', advisory: true, message: 'Prefer const over let' }],
    },
  }));
  assert.equal(p2Reject.status, 409);
  assert.equal(p2Reject.jsonBody.code, 'ADVISORY_P2_NON_BLOCKING');
  assert.equal(Number((await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId)).verificationAttempts || 0), 0);

  // Explicit requirement tagged as P2 with verified -> blocked (never downgraded!)
  const p2ExplicitVerified = await sessions.handleVerifyWorkOrder(makeReq({
    headers: { cookie: ownerCookie() },
    params: { sessionId: smSession.sessionId, workOrderId: workOrder.workOrderId },
    body: {
      verdict: 'verified',
      evidence: `Commit ${SHA_A}; tests PASSED.`,
      findings: [{ severity: 'P2', explicitRequirement: true, message: 'Missing DoD #2 check' }],
    },
  }));
  assert.equal(p2ExplicitVerified.status, 409);
  assert.equal(p2ExplicitVerified.jsonBody.code, 'CRITIC_BLOCKING_SEVERITY');

  // Pure advisory P2 with verified -> succeeds and preserves advisoryFindings; duplicate eventId is idempotent
  const verifiedRes = await sessions.handleVerifyWorkOrder(makeReq({
    headers: { cookie: ownerCookie() },
    params: { sessionId: smSession.sessionId, workOrderId: workOrder.workOrderId },
    body: {
      verdict: 'verified',
      eventId: 'verify-final-1',
      evidence: `Independently verified commit ${SHA_A}; api/test/critic-severity-progress.test.js PASSED.`,
      findings: [{ severity: 'P2', category: 'style', advisory: true, message: 'Optional comment cleanup' }],
    },
  }));
  assert.equal(verifiedRes.status, 200);
  assert.equal(verifiedRes.jsonBody.verdict, 'verified');
  assert.equal(verifiedRes.jsonBody.workOrder.verificationAdvisoryFindings.length, 1);

  const duplicateVerify = await sessions.handleVerifyWorkOrder(makeReq({
    headers: { cookie: ownerCookie() },
    params: { sessionId: smSession.sessionId, workOrderId: workOrder.workOrderId },
    body: {
      verdict: 'verified',
      eventId: 'verify-final-1',
      evidence: `Independently verified commit ${SHA_A}; api/test/critic-severity-progress.test.js PASSED.`,
    },
  }));
  assert.equal(duplicateVerify.status, 200);
  assert.equal(duplicateVerify.jsonBody.verificationAttempts, 0);

  // Packet builds criticEvidenceReuse with autoApprove: false
  const orderWithEvidence = {
    ...(await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId)),
    changedFiles: ['api/src/lib/criticAcceptance.js'],
    trustedCriticEvidence: {
      trusted: true,
      isolatedReadonly: true,
      verdict: 'PASS',
      headSha: SHA_A,
      criteriaDigest: computeCriteriaDigest(['Prevent premature acceptance', 'Classify P0/P1/P2 severity']),
      coveredPaths: ['api/src/lib/criticAcceptance.js'],
    },
  };
  const packet = verifier.buildVerificationPacket({ workOrder: orderWithEvidence });
  assert.equal(packet.criticEvidenceReuse.reusable, true);
  assert.equal(packet.criticEvidenceReuse.autoApprove, false);
  assert.equal(packet.criticEvidenceReuse.requiresIndependentAcceptance, true);
  assert.equal(packet.progressAwareness.count, 5);
});

test('integration: bound append in_flight wait does not persist a premature terminal receipt and settles cleanly on has_result', async (t) => {
  const { store, smSession, execSession, workOrder } = await createIntegrationFixture(t);
  await store.saveSuperMasterPolicy('owner', { parallelVerification: false, verificationMode: 'strict' });
  const hostHeaders = { authorization: `Bearer ${HOST_TOKEN}`, 'x-hub-host-id': 'worker' };

  // First complete and verify original delivery
  await sessions.handleAppendMessage(makeReq({
    headers: hostHeaders,
    params: { sessionId: execSession.sessionId },
    body: { turnId: 't_exec_1', role: 'assistant', status: 'completed', content: `Commit ${SHA_A}; tests PASSED.` },
  }));
  await store.mutateWorkOrder(smSession.sessionId, workOrder.workOrderId, () => ({
    patch: { verificationStatus: 'verified', headSha: SHA_A, verificationEvidence: `Verified ${SHA_A}` },
  }));

  // Append a new requirement
  const appended = await sessions.handleAppendWorkOrder(makeReq({
    headers: { cookie: ownerCookie() },
    params: { sessionId: smSession.sessionId, workOrderId: workOrder.workOrderId },
    body: { content: 'Add follow-up check.', idempotencyKey: 'append-wait-1' },
  }));
  assert.equal(appended.status, 200);
  const appendTurnId = appended.jsonBody.append.turnId;

  // Host sends in_flight wait for the bound append
  const waitRes = await sessions.handleAppendMessage(makeReq({
    headers: hostHeaders,
    params: { sessionId: execSession.sessionId },
    body: {
      turnId: appendTurnId,
      role: 'assistant',
      status: 'completed',
      content: 'Waiting for background CI on append.',
      deliveryState: 'in_flight',
      backgroundWait: { kind: 'ci', ref: 'run-append-1', status: 'in_progress', eventId: 'evt-app-w1' },
    },
  }));
  assert.equal(waitRes.status, 201);
  let order = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
  assert.equal(order.status, 'running');
  assert.equal(order.appends.at(-1).status, 'running');
  assert.equal(order.appends.at(-1).deliveryPhase, 'in_flight');
  assert.equal(order.acceptedDelivery.headSha, SHA_A);

  // Subsequent terminal has_result settles the append cleanly
  const doneRes = await sessions.handleAppendMessage(makeReq({
    headers: hostHeaders,
    params: { sessionId: execSession.sessionId },
    body: {
      turnId: appendTurnId,
      role: 'assistant',
      status: 'completed',
      content: `Follow-up commit ${SHA_B}; tests PASSED.`,
      eventId: 'evt-app-done-1',
    },
  }));
  assert.equal(doneRes.status, 201);
  order = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
  assert.equal(order.status, 'completed');
  assert.equal(order.appends.at(-1).status, 'completed');
  assert.equal(order.appends.at(-1).deliveryPhase, 'has_result');
  assert.equal(order.appends.at(-1).backgroundWait, null);
});

const BOTTLENECK_EVIDENCE = [
  `[WORK_ORDER_BLOCKED] Same internal row-capacity bottleneck reproduced at commit ${SHA_A}.`,
  'reviewFinding: internal_design_bottleneck',
  'internalDesign: single-table-row-v1',
  'alternativeArchitecture: Move immutable historical payloads to existing blob storage and atomically CAS only a bounded index pointer.',
  'losslessBoundary: no_new_cost, external_contracts_preserved, durable_history_preserved, security_privacy_science_preserved, full_tests_and_critic_required',
].join('\n');

test('progress cannot mutate a superseded or terminal delivery', async (t) => {
  const { store, smSession, workOrder } = await createIntegrationFixture(t);
  const { sessionId } = smSession;
  const { workOrderId } = workOrder;
  for (const [patch, code] of [
    [{ supersededBy: 'wo_replacement' }, 'WORK_ORDER_SUPERSEDED'],
    [{ supersededBy: '', verificationStatus: 'verified' }, 'WORK_ORDER_VERIFICATION_FINAL'],
    [{ verificationStatus: 'escalated' }, 'WORK_ORDER_VERIFICATION_FINAL'],
  ]) {
    await store.mutateWorkOrder(sessionId, workOrderId, () => ({ patch }));
    const res = await sessions.handleVerifyWorkOrder(makeReq({
      headers: { cookie: ownerCookie() },
      params: { sessionId, workOrderId },
      body: { verdict: 'in_progress', evidence: 'CI check started.', objectiveEvidence: { headSha: SHA_A } },
    }));
    assert.equal(res.status, 409);
    assert.equal(res.jsonBody.code, code);
    assert.equal((await store.getWorkOrder(sessionId, workOrderId)).progressAwareness, undefined);
  }
});

test('progress is fenced by isolated verifier ownership and rechecked inside the mutation', async (t) => {
  const { store, smSession, workOrder } = await createIntegrationFixture(t);
  const { sessionId } = smSession;
  const { workOrderId } = workOrder;
  await store.saveSuperMasterPolicy('owner', { parallelVerification: true, verificationMode: 'strict' });
  const { workOrder: delivered } = await store.mutateWorkOrder(sessionId, workOrderId, (latest) => ({
    patch: {
      status: 'completed',
      nodes: { worker: { ...latest.nodes.worker, status: 'completed', resultPreview: `Commit ${SHA_A}; 12/12 tests passed.` } },
    },
  }));
  const routed = await sessions.triggerSuperMasterWorkOrderVerification(store, sessionId, delivered);
  assert.ok(routed.verifierSession);
  const humanSource = await store.appendMessage(sessionId, { role: 'user', content: 'Check CI.' });
  const request = (sourceSession, sourceMessageId) => makeReq({
    headers: { authorization: `Bearer ${HOST_TOKEN}`, 'x-hub-host-id': 'reviewer' },
    params: { sessionId, workOrderId },
    body: {
      superMasterSessionId: sourceSession, sourceMessageId, verdict: 'in_progress',
      evidence: 'CI check started.', objectiveEvidence: { headSha: SHA_A },
    },
  });
  const parent = await sessions.handleVerifyWorkOrder(request(sessionId, humanSource.messageId));
  assert.equal(parent.status, 409);
  assert.equal(parent.jsonBody.code, 'VERIFICATION_IN_FLIGHT');
  await store.saveSuperMasterPolicy('owner', { parallelVerification: false, verificationMode: 'strict' });
  const parentAfterPolicyChange = await sessions.handleVerifyWorkOrder(request(sessionId, humanSource.messageId));
  assert.equal(parentAfterPolicyChange.status, 409);
  assert.equal(parentAfterPolicyChange.jsonBody.code, 'VERIFICATION_IN_FLIGHT');
  const isolated = request(routed.verifierSession.sessionId, routed.triggerMessageId);
  const active = await sessions.handleVerifyWorkOrder(isolated);
  assert.equal(active.status, 200);
  assert.equal(active.jsonBody.progressAwareness.count, 1);

  const mutate = store.mutateWorkOrder.bind(store);
  for (const patch of [{ verificationRunId: 'vr_replaced' }, { verificationStatus: 'pending_verification' }]) {
    const mock = t.mock.method(store, 'mutateWorkOrder', async (...args) => {
      await mutate(sessionId, workOrderId, () => ({ patch }));
      return mutate(...args);
    });
    const stale = await sessions.handleVerifyWorkOrder(isolated);
    mock.mock.restore();
    assert.equal(stale.status, 409);
    assert.equal(stale.jsonBody.code, 'STALE_VERIFICATION_RUN');
    assert.equal((await store.getWorkOrder(sessionId, workOrderId)).progressAwareness.count, 1);
    await mutate(sessionId, workOrderId, () => ({
      patch: { verificationRunId: routed.workOrder.verificationRunId, verificationStatus: 'verifying' },
    }));
  }
});

test('legacy append reconciliation ignores persisted background waits and keeps the terminal receipt', async (t) => {
  const { store, smSession, execSession, workOrder } = await createIntegrationFixture(t);
  const { sessionId } = smSession;
  const { workOrderId } = workOrder;
  const turnId = 't_legacy_append';
  const { findStoredAppendReceipt } = require('../src/lib/workOrderAppendLifecycle');
  await store.saveSuperMasterPolicy('owner', { parallelVerification: false });
  await store.mutateWorkOrder(sessionId, workOrderId, (latest) => ({
    patch: {
      nodes: { worker: { ...latest.nodes.worker, turnId, activeAppendId: 'legacy' } },
      appends: [{ appendId: 'legacy', turnId, status: 'running', createdAt: new Date().toISOString() }],
    },
  }));
  const append = (body) => sessions.handleAppendMessage(makeReq({
    headers: { authorization: `Bearer ${HOST_TOKEN}`, 'x-hub-host-id': 'worker' },
    params: { sessionId: execSession.sessionId },
    body: { turnId, role: 'assistant', status: 'completed', ...body },
  }));
  const wait = await append({
    content: 'Waiting for CI.',
    deliveryState: 'in_flight',
    backgroundWait: { kind: 'ci', ref: 'ci-legacy', status: 'in_progress', eventId: 'wait-legacy' },
  });
  assert.equal(wait.status, 201);
  const waiting = await store.getWorkOrder(sessionId, workOrderId);
  assert.equal(waiting.appends[0].deliveryPhase, 'in_flight');
  assert.equal(await findStoredAppendReceipt(store, waiting, waiting.appends[0]), null);
  const reconciled = await sessions.reconcileWorkOrderLiveness(store, sessionId, waiting);
  assert.equal(reconciled.appends[0].status, 'running');
  const terminal = await append({ content: `Follow-up commit ${SHA_B}; tests passed.` });
  assert.equal(terminal.status, 201);
  const settled = await store.getWorkOrder(sessionId, workOrderId);
  assert.equal(settled.appends[0].status, 'completed');
  assert.match(settled.appends[0].resultPreview, new RegExp(SHA_B));
});

async function orphanAppendFixture(t, { restarted = false, startedAgoMs = 120_000 } = {}) {
  const { store, smSession, execSession, workOrder } = await createIntegrationFixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const originalHostStartedAt = new Date(Date.now() - 600_000).toISOString();
  const hostStartedAt = restarted ? new Date(Date.now() - 20_000).toISOString() : originalHostStartedAt;
  const appends = [1, 2].map((n) => ({
    appendId: `append_${n}`, turnId: `t_append_${n}`, targetHostId: 'worker', execSessionId: execSession.sessionId,
    content: `Follow-up ${n}`, idempotencyKey: `request_${n}`, requestedBy: { memberId: 'owner' },
    status: n === 1 ? 'running' : 'queued', route: n === 1 ? 'resume' : 'queue', dispatchStatus: 'queued',
    createdAt: new Date(Date.now() - startedAgoMs).toISOString(),
    startedAt: n === 1 ? new Date(Date.now() - startedAgoMs).toISOString() : '',
  }));
  await store.mutateWorkOrder(smSession.sessionId, workOrder.workOrderId, (latest) => ({
    patch: {
      nodes: { worker: { ...latest.nodes.worker, status: 'completed' } },
      appends, verificationStatus: '', dispatchedBySuperMasterSessionId: '',
    },
  }));
  const load = () => store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
  const heartbeat = (activeTurnIds = [], patch = {}) => store.upsertHost({
    hostId: 'worker', adapterType: 'copilot-cli', startedAt: hostStartedAt, activeTurnIds, ...patch,
  });
  await heartbeat();
  const reconcile = async () => sessions.reconcileWorkOrderLiveness(store, smSession.sessionId, await load());
  const finish = (turnId) => sessions.handleAppendMessage(makeReq({
    params: { sessionId: execSession.sessionId },
    body: { turnId, role: 'assistant', status: 'completed', content: `Follow-up commit ${SHA_B}; tests passed.` },
  }), { authenticatedHost: { hostId: 'worker' }, store });
  return { store, smSession, execSession, load, heartbeat, reconcile, finish, appends };
}

async function memberOrphanAppendFixture(t) {
  const fixture = await orphanAppendFixture(t, { restarted: true });
  const { store, smSession, load } = fixture;
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    { memberId: 'family', role: 'family', allowedHosts: ['worker', 'reviewer'] },
  ]);
  const allow = (agentId) => store.saveAgentNode({ agentId, allowedMembers: ['owner', 'family'] });
  await allow('worker');
  await allow('reviewer');
  const order = await load();
  await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => ({
    patch: { appends: latest.appends.map((append, index) => index === 0
      ? { ...append, requestedBy: { memberId: 'family' } } : append) },
  }));
  return {
    ...fixture,
    revokeRoom: () => store.saveAgentNode({ agentId: smSession.hostId, allowedMembers: ['owner'] }),
  };
}

test('archived primary phase append recovery keeps the original member and the same execution binding', async (t) => {
  for (const scenario of ['promote', 'retry pending dispatch', 'recover orphan', 'retry reserved orphan',
    'archive replacement before recovery']) {
    await t.test(scenario, async (t) => {
      const { store, smSession, execSession, load, reconcile, finish, appends } = await orphanAppendFixture(t, { restarted: true });
      const { session: current } = await store.rolloverSuperMasterSession(smSession.sessionId, 'Previous phase');
      const { filterQueuePendingTurns } = require('../src/functions/sessionQueue');
      const pending = scenario === 'retry pending dispatch' || scenario === 'archive replacement before recovery';
      const orphanRetry = scenario === 'retry reserved orphan';
      const expected = appends[scenario === 'promote' ? 1 : 0];
      if (pending || orphanRetry || scenario === 'promote') {
        await store.mutateWorkOrder(smSession.sessionId, (await load()).workOrderId, (latest) => ({
          patch: { appends: latest.appends.map((append) => append.appendId !== expected.appendId ? append : {
            ...append, dispatchStatus: 'pending', ...(orphanRetry ? { orphanRecoveryAttempts: 1 } : {}),
          }) },
        }));
      }
      if (scenario === 'archive replacement before recovery') {
        await store.updateSession(current.sessionId, { archivedAt: new Date().toISOString() });
      }

      if (scenario === 'promote') assert.equal((await finish(appends[0].turnId)).status, 201);
      else await reconcile();
      const append = (await load()).appends.find(({ appendId }) => appendId === expected.appendId);
      const turns = await filterQueuePendingTurns(store, await store.listPendingTurns('worker'));
      if (scenario === 'archive replacement before recovery') {
        assert.equal(append.status, 'failed');
        assert.match(append.error, /no longer authorized/);
        assert.deepEqual(turns, []);
        return;
      }
      assert.equal(append.status, 'running', append.error);
      assert.equal(append.dispatchStatus, 'queued');
      if (scenario === 'recover orphan') assert.notEqual(append.turnId, expected.turnId);
      else assert.equal(append.turnId, expected.turnId);
      assert.equal(append.orphanRecoveryAttempts || 0, Number(orphanRetry || scenario === 'recover orphan'));
      assert.deepEqual(turns.map(({ sessionId, turnId, envelope }) => [sessionId, turnId, envelope.payload.member.memberId]),
        [[execSession.sessionId, append.turnId, 'owner']]);
    });
  }
});

test('orphan append cannot resume after its requester loses room access but retains worker access', async (t) => {
  const { store, execSession, revokeRoom, reconcile, appends } = await memberOrphanAppendFixture(t);
  await revokeRoom();
  const result = await reconcile();
  assert.equal(result.appends[0].status, 'failed');
  assert.match(result.appends[0].error, /no longer authorized/);
  assert.equal(result.appends[0].turnId, appends[0].turnId, 'an ACL denial must not reserve a new turn');
  assert.deepEqual(await store.listPendingTurns('worker'), []);
  assert.equal((await store.listMessages(execSession.sessionId)).some((m) => m.role === 'user'), false);
});

test('a recovered append already enqueued is not returned by polling after room access is revoked', async (t) => {
  const { store, revokeRoom, reconcile } = await memberOrphanAppendFixture(t);
  const first = (await reconcile()).appends[0];
  const pending = await store.getPendingTurn('worker', first.turnId);
  assert.equal(pending.envelope.payload.member.memberId, 'family');
  await revokeRoom();
  const { filterQueuePendingTurns } = require('../src/functions/sessionQueue');
  assert.deepEqual(await filterQueuePendingTurns(store, [pending]), []);
  await require('../src/functions/sessionQueue').drainSessionQueue(store, pending.sessionId);
  assert.equal(await store.getPendingTurn('worker', first.turnId), null);
});

test('HTTP-only recovery rechecks the room ACL after durable enqueue', async (t) => {
  const { store, revokeRoom, reconcile } = await memberOrphanAppendFixture(t);
  const enqueue = store.enqueuePendingTurn.bind(store);
  let checkedTransport = false;
  t.mock.method(store, 'enqueuePendingTurn', async (...args) => {
    const pending = await enqueue(...args);
    if (pending?.envelope.payload.workOrderAppendId === 'append_1') {
      await revokeRoom();
      checkedTransport = true;
    }
    return pending;
  });
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202 }));
  const first = (await reconcile()).appends[0];
  assert.equal(checkedTransport, true);
  assert.equal(first.status, 'failed');
  assert.match(first.error, /no longer authorized/);
  assert.equal(await store.getPendingTurn('worker', first.turnId), null);
  assert.ok(fetch.mock.calls.every(({ arguments: [, options] }) => JSON.parse(options.body).payload.workOrderAppendId !== 'append_1'));
});

test('orphan recovery may not write through a read-only watch owner session', async (t) => {
  const { store, smSession, reconcile } = await memberOrphanAppendFixture(t);
  const nativeSessionId = 'copilot-native-watch';
  await store.mutateSession(smSession.sessionId, () => ({ patch: { dshSessionId: nativeSessionId } }));
  await store.upsertHost({
    hostId: smSession.hostId, adapterType: 'copilot-cli',
    workspaceTree: [{ workspaceId: 'ws', path: 'C:\\repo', sessions: [{ sessionId: nativeSessionId }] }],
  });
  assert.equal((await reconcile()).appends[0].status, 'failed');
  assert.deepEqual(await store.listPendingTurns('worker'), []);
});

test('a crash after durable dispatch does not resend a recovery turn that is already active', async (t) => {
  const { store, load, heartbeat, reconcile } = await orphanAppendFixture(t);
  const first = (await reconcile()).appends[0];
  const order = await load();
  await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => ({
    patch: { appends: [{ ...latest.appends[0], dispatchStatus: 'pending' }, latest.appends[1]] },
  }));
  await heartbeat([first.turnId]);
  await store.ackPendingTurn('worker', first.turnId);
  // Some active turns arrive over realtime before the host has recorded delivery in the session index.
  const enqueue = t.mock.method(store, 'enqueuePendingTurn', async () => assert.fail('active recovery must not enqueue again'));
  const result = await reconcile();
  assert.equal(result.appends[0].dispatchStatus, 'queued');
  assert.equal(result.appends[0].orphanRecoveryAttempts, 1);
  assert.equal(enqueue.mock.callCount(), 0);
});

test('host restart replays the running append once and the sweep unblocks a successor whose delivery was also lost', async (t) => {
  const { store, load, heartbeat, finish, appends } = await orphanAppendFixture(t, { restarted: true });
  const stale = await load();
  await Promise.all(Array.from({ length: 4 }, () => sessions.reconcileWorkOrderLiveness(store, stale.roomId, stale)));
  const [first, second] = (await load()).appends;
  assert.equal(first.orphanRecoveryReason, 'host_restart');
  assert.equal(first.orphanRecoveryAttempts, 1);
  assert.equal(first.appendId, appends[0].appendId);
  assert.equal(first.idempotencyKey, appends[0].idempotencyKey);
  assert.notEqual(first.turnId, appends[0].turnId);
  assert.equal(second.status, 'queued');
  const [dispatch] = await store.listPendingTurns('worker');
  assert.equal((await store.listPendingTurns('worker')).length, 1);
  assert.equal(dispatch.turnId, first.turnId);
  assert.equal(dispatch.envelope.sessionId, first.execSessionId);
  assert.match(dispatch.envelope.payload.prompt, /已有成果直接报告/);
  await finish(appends[0].turnId);
  assert.equal((await load()).appends[0].status, 'running', 'a late old-generation receipt cannot settle the replay');
  assert.equal((await finish(first.turnId)).status, 201);
  assert.deepEqual((await load()).appends.map((a) => a.status), ['completed', 'running']);

  t.mock.timers.tick(90_000);
  await heartbeat();
  await sessions.runRoomBatchSweepTick(store);
  const successor = (await load()).appends[1];
  assert.equal(successor.appendId, second.appendId);
  assert.equal((await store.getPendingTurn('worker', successor.turnId)).turnId, successor.turnId);
  assert.equal((await finish(successor.turnId)).status, 201);
  assert.deepEqual((await load()).appends.map((a) => a.status), ['completed', 'completed']);
});

test('an orphaned append settles the stored receipt instead of replaying an already completed delivery', async (t) => {
  const { store, load, reconcile, appends, execSession } = await orphanAppendFixture(t, { restarted: true });
  const receiptId = `m_wa_${createHash('sha256').update(appends[0].turnId).digest('hex').slice(0, 40)}`;
  await store.appendMessage(execSession.sessionId, {
    messageId: receiptId, turnId: appends[0].turnId, role: 'assistant', status: 'completed',
    content: `Follow-up commit ${SHA_B}; tests passed.`,
  }, { insertOnly: true });
  await reconcile();
  const [first, second] = (await load()).appends;
  assert.equal(first.status, 'completed');
  assert.equal(first.receiptMessageId, receiptId);
  assert.equal(first.turnId, appends[0].turnId);
  assert.equal(second.status, 'running');
  assert.deepEqual(await store.listPendingTurns('worker'), []);
});

test('absence on an online host only triggers append recovery after grace and with no active evidence', async (t) => {
  const { store, execSession, appends, heartbeat, reconcile } = await orphanAppendFixture(t, { startedAgoMs: 89_999 });
  const { turnId } = appends[0];
  assert.equal((await reconcile()).appends[0].turnId, turnId, 'startup grace');
  t.mock.timers.tick(1);
  await heartbeat([turnId]);
  assert.equal((await reconcile()).appends[0].turnId, turnId, 'host reports the turn active');
  await heartbeat(null);
  assert.equal((await reconcile()).appends[0].turnId, turnId, 'activity evidence is incomplete');
  await heartbeat();
  await store.mutateSession(execSession.sessionId, () => ({
    patch: { queueActiveTurns: { [turnId]: { hostId: 'worker', createdAt: appends[0].startedAt } } },
  }));
  assert.equal((await reconcile()).appends[0].turnId, turnId, 'session still reports the turn active');
  assert.deepEqual(await store.listPendingTurns('worker'), []);
  await require('../src/functions/sessionQueue').recoverHostQueues(store, 'worker', {
    idle: true, activeSessionIds: [], activeTurnIds: [], now: Date.now(),
  });
  const { probeWorkOrderEvidence, workOrderGeneration } = require('../src/lib/dueWorkOrderSweep');
  const order = await store.getWorkOrder(execSession.workOrderRoomId, execSession.workOrderId);
  const observation = await probeWorkOrderEvidence({
    store, order, generation: workOrderGeneration(order), nowMs: Date.now(),
    hostMap: new Map([['worker', await store.getHost('worker')]]), isHostOnline: () => true,
  });
  assert.ok(observation.checkedSources.some((source) => source.detail === 'append_orphaned:host_turn_absent'));
  assert.notEqual(observation.verdict, 'confirmed_not_executed');
  const recovered = (await reconcile()).appends[0];
  assert.equal(recovered.orphanRecoveryReason, 'host_turn_absent');
  assert.notEqual(recovered.turnId, turnId);
  assert.equal(recovered.status, 'running');
});

test('two orphan recoveries are the limit and exhaustion unblocks the next append', async (t) => {
  const { store, load, heartbeat, reconcile } = await orphanAppendFixture(t);
  for (const attempt of [1, 2]) {
    const recovered = (await reconcile()).appends[0];
    assert.equal(recovered.orphanRecoveryAttempts, attempt);
    assert.ok(await store.getPendingTurn('worker', recovered.turnId));
    await store.ackPendingTurn('worker', recovered.turnId);
    await store.mutateSession(recovered.execSessionId, () => ({ patch: { queueActiveTurns: {} } }));
    t.mock.timers.tick(90_000);
    await heartbeat();
  }
  const exhausted = (await reconcile()).appends[0];
  assert.equal(exhausted.status, 'failed');
  assert.match(exhausted.error, /exhausted after 2 retries/);
  assert.equal(exhausted.orphanRecoveryAttempts, 2);
  assert.equal((await load()).appends[1].status, 'running');
  assert.deepEqual(await store.listPendingTurns('worker'), []);
  assert.deepEqual((await reconcile()).appends[0], exhausted);
});

test('failed durable enqueue reuses the reserved append attempt without spending another recovery', async (t) => {
  const { store, load, heartbeat, reconcile } = await orphanAppendFixture(t);
  const enqueue = t.mock.method(store, 'enqueuePendingTurn', async () => { throw new Error('Injected enqueue failure'); });
  await assert.rejects(reconcile(), /Injected enqueue failure/);
  const reserved = (await load()).appends[0];
  assert.equal(reserved.dispatchStatus, 'pending');
  await reconcile();
  assert.equal(enqueue.mock.callCount(), 1, 'do not enqueue while a session registration is still active');
  enqueue.mock.restore();
  t.mock.timers.tick(90_000);
  await heartbeat();
  await require('../src/functions/sessionQueue').recoverHostQueues(store, 'worker', {
    idle: true, activeSessionIds: [], activeTurnIds: [], now: Date.now(),
  });
  const recovered = (await reconcile()).appends[0];
  assert.equal(recovered.turnId, reserved.turnId);
  assert.equal(recovered.orphanRecoveryAttempts, 1);
  assert.ok(await store.getPendingTurn('worker', reserved.turnId));
  const messages = await store.listMessages(reserved.execSessionId);
  assert.equal(messages.filter((m) => m.turnId === reserved.turnId && m.role === 'user').length, 1);
});

test('concurrent sweeps expose only one pending copy of a reserved recovery turn', async (t) => {
  const { store, load, reconcile } = await orphanAppendFixture(t);
  const enqueue = t.mock.method(store, 'enqueuePendingTurn', async () => { throw new Error('Injected enqueue failure'); });
  await assert.rejects(reconcile(), /Injected enqueue failure/);
  enqueue.mock.restore();
  const order = await load();
  const reserved = order.appends[0];
  await store.mutateSession(reserved.execSessionId, () => ({ patch: { queueActiveTurns: {} } }));
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const envelope = JSON.parse(options.body);
    if (envelope.type === 'turn.start') sent.push(envelope.turnId);
    return { ok: true, status: 202 };
  });

  await Promise.all(Array.from({ length: 4 }, () => sessions.reconcileWorkOrderLiveness(store, order.roomId, order)));
  assert.deepEqual(sent, []);
  const { filterQueuePendingTurns } = require('../src/functions/sessionQueue');
  const polled = await filterQueuePendingTurns(store, await store.listPendingTurns('worker'), { forHostPoll: true });
  assert.deepEqual(polled.map(({ turnId }) => turnId), [reserved.turnId]);
  assert.equal((await load()).appends[0].dispatchStatus, 'queued');
});

test('a failed latest delivery append goes to triage even if the original node was blocked', async (t) => {
  const { store, smSession, workOrder } = await createIntegrationFixture(t);
  const { sessionId } = smSession;
  const { workOrderId } = workOrder;
  await store.saveSuperMasterPolicy('owner', { parallelVerification: true, verificationMode: 'strict' });
  const { workOrder: failed } = await store.mutateWorkOrder(sessionId, workOrderId, (latest) => ({
    patch: {
      status: 'blocked',
      verificationAttempts: 1,
      verificationHistory: [{
        verdict: 'rejected', isolatedVerifier: true, internalDesignReview: readInternalDesignReview(BOTTLENECK_EVIDENCE),
      }],
      nodes: { worker: { ...latest.nodes.worker, status: 'blocked', resultPreview: BOTTLENECK_EVIDENCE } },
      appends: [{ appendId: 'failed', content: 'Preserve the accepted scope during rework.', status: 'failed', error: BOTTLENECK_EVIDENCE }],
    },
  }));
  const routed = await sessions.triggerSuperMasterWorkOrderVerification(store, sessionId, failed);
  assert.equal(routed.workOrder.verificationStatus, 'needs_lead_triage');
  assert.equal(routed.verifierSession, undefined);
  assert.equal(routed.workOrder.verificationAttempts, 1);
  assert.equal(routed.workOrder.boundedPivot?.count || 0, 0);
});

test('a disconnected host fails its legacy background wait before the absolute deadline', async (t) => {
  const { store, smSession, execSession, workOrder } = await createIntegrationFixture(t);
  const turnId = 't_legacy_offline';
  await store.mutateWorkOrder(smSession.sessionId, workOrder.workOrderId, (latest) => ({
    patch: {
      nodes: { worker: { ...latest.nodes.worker, turnId } },
      appends: [{ appendId: 'legacy', turnId, status: 'running' }],
    },
  }));
  await sessions.handleAppendMessage(makeReq({
    headers: { authorization: `Bearer ${HOST_TOKEN}`, 'x-hub-host-id': 'worker' },
    params: { sessionId: execSession.sessionId },
    body: {
      turnId, role: 'assistant', content: 'Waiting for CI.', deliveryState: 'in_flight',
      backgroundWait: { kind: 'ci', ref: 'ci-legacy' },
    },
  }));
  const waiting = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
  const hostMap = new Map([['worker', { lastSeenAt: '2000-01-01T00:00:00Z' }]]);
  const reconciled = await sessions.reconcileWorkOrderLiveness(store, smSession.sessionId, waiting, Date.now(), { hostMap });
  assert.equal(reconciled.appends[0].status, 'failed');
  assert.equal(reconciled.appends[0].deliveryPhase, 'failed_or_timed_out');
});

test('a successful rework append is prechecked against the current delivery, not the original error', () => {
  const workOrder = {
    status: 'completed',
    nodes: { worker: { status: 'blocked', execSessionId: 'exec_rework', error: 'Original delivery was blocked' } },
    appends: [{
      status: 'completed', rework: true, targetHostId: 'worker', execSessionId: 'exec_rework',
      resultPreview: `Commit ${SHA_B}; tests passed.`,
    }],
  };
  const verificationPrecheck = verifier.runStage1DeterministicPrecheck(workOrder);
  assert.equal(verificationPrecheck.passed, true);
  assert.equal(evaluateCriticSeverity({
    verdict: 'verified', evidence: `Commit ${SHA_B}; tests passed.`,
    workOrder: { ...workOrder, verificationPrecheck },
  }).allowed, true);
});

test('structured terminal failure is persisted and cannot complete a node or append', async (t) => {
  const { store, smSession, execSession, workOrder } = await createIntegrationFixture(t);
  const submitFailure = (turnId) => sessions.handleAppendMessage(makeReq({
    headers: { authorization: `Bearer ${HOST_TOKEN}`, 'x-hub-host-id': 'worker' },
    params: { sessionId: execSession.sessionId },
    body: {
      turnId, role: 'assistant', status: 'completed', content: 'Background work did not finish.',
      deliveryState: 'failed_or_timed_out',
    },
  }));
  const failed = await submitFailure('t_exec_1');
  assert.equal(failed.jsonBody.message.status, 'failed');
  let order = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
  assert.equal(order.nodes.worker.status, 'failed');
  await store.mutateWorkOrder(smSession.sessionId, workOrder.workOrderId, () => ({
    patch: { appends: [{ appendId: 'legacy', turnId: 't_failed_append', status: 'running' }] },
  }));
  await submitFailure('t_failed_append');
  order = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
  assert.equal(order.appends[0].status, 'failed');
  assert.equal(order.status, 'failed');
});

test('integration: blocked internal_design_bottleneck after persisted isolated rejection routes to isolated verifier (never parent) and preserves bounded pivot gates; untrusted/stock/serial stay on triage', async (t) => {
  const review = readInternalDesignReview(BOTTLENECK_EVIDENCE);
  assert.ok(review);

  // Case 1: Eligible blocked delivery after 1st persisted isolated-verifier rejection -> routes to isolated verifier -> 2nd isolated verdict claims boundedPivot (1/1)
  {
    const { store, smSession, execSession, workOrder } = await createIntegrationFixture(t);
    await store.saveSuperMasterPolicy('owner', { parallelVerification: true, verificationMode: 'strict' });
    await store.mutateWorkOrder(smSession.sessionId, workOrder.workOrderId, () => ({
      patch: {
        status: 'blocked',
        verificationStatus: 'pending_delivery',
        verificationAttempts: 1,
        boundedPivot: { count: 0 },
        verificationHistory: [{
          verdict: 'rejected',
          isolatedVerifier: true,
          attempt: 1,
          evidence: BOTTLENECK_EVIDENCE,
          internalDesignReview: review,
        }],
        nodes: {
          worker: {
            hostId: 'worker', displayName: 'Worker', status: 'blocked',
            turnId: 't_exec_1', execSessionId: execSession.sessionId,
            resultPreview: BOTTLENECK_EVIDENCE, error: 'internal row capacity bottleneck',
          },
        },
      },
    }));

    const latest = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
    assert.equal(isEligibleIsolatedBottleneckBlockedDelivery(latest, { policy: { parallelVerification: true } }), true);
    assert.equal(isEligibleIsolatedBottleneckBlockedDelivery(latest, { policy: { parallelVerification: false } }), false);

    const routed = await sessions.triggerSuperMasterWorkOrderVerification(store, smSession.sessionId, latest);
    assert.ok(routed?.verifierSession, 'Must route to isolated readonly verifier, not routeTriage or parent');
    assert.equal(routed.workOrder.verificationStatus, 'verifying');
    assert.equal(routed.workOrder.triageState, '');
    assert.equal((await store.listMessages(smSession.sessionId, 20)).length, 0, 'Must stay silent in parent session');

    // Isolated verifier independently validates and submits 2nd rejection with matching internalDesignReview -> claims single boundedPivot
    const verifyRes = await sessions.handleVerifyWorkOrder(makeReq({
      headers: { authorization: `Bearer ${HOST_TOKEN}`, 'x-hub-host-id': routed.workOrder.verifierHostId },
      params: { sessionId: smSession.sessionId, workOrderId: workOrder.workOrderId },
      body: {
        superMasterSessionId: routed.verifierSession.sessionId,
        sourceMessageId: routed.triggerMessageId,
        verdict: 'rejected',
        evidence: BOTTLENECK_EVIDENCE,
      },
    }));
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.jsonBody.verdict, 'rejected');
    assert.equal(verifyRes.jsonBody.escalatedByCircuitBreaker, false);
    assert.equal(verifyRes.jsonBody.workOrder.boundedPivot.count, 1);
    assert.equal(verifyRes.jsonBody.workOrder.boundedPivot.design, 'single-table-row-v1');
  }

  // Case 2: Prose-only / stock blocked order WITHOUT prior persisted isolated-verifier rejection stays on routeTriage (never fabricates eligibility)
  {
    const { store, smSession, execSession, workOrder } = await createIntegrationFixture(t);
    await store.saveSuperMasterPolicy('owner', { parallelVerification: true, verificationMode: 'strict' });
    await store.mutateWorkOrder(smSession.sessionId, workOrder.workOrderId, () => ({
      patch: {
        status: 'blocked',
        verificationStatus: 'pending_delivery',
        verificationAttempts: 0,
        verificationHistory: [],
        nodes: {
          worker: {
            hostId: 'worker', displayName: 'Worker', status: 'blocked',
            turnId: 't_exec_1', execSessionId: execSession.sessionId,
            resultPreview: BOTTLENECK_EVIDENCE, error: 'self-claimed bottleneck',
          },
        },
      },
    }));
    const latest = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
    assert.equal(isEligibleIsolatedBottleneckBlockedDelivery(latest, { policy: { parallelVerification: true } }), false);
    const routed = await sessions.triggerSuperMasterWorkOrderVerification(store, smSession.sessionId, latest);
    assert.equal(routed.workOrder.verificationStatus, 'needs_lead_triage');
    assert.equal(Number(routed.workOrder.verificationAttempts || 0), 0);
    assert.equal(routed.workOrder.boundedPivot?.count || 0, 0);
  }

  // Case 3: Serial mode (parallelVerification=false) with blocked bottleneck stays on routeTriage (never lets parent main session sign pivot)
  {
    const { store, smSession, execSession, workOrder } = await createIntegrationFixture(t);
    await store.saveSuperMasterPolicy('owner', { parallelVerification: false, verificationMode: 'strict' });
    await store.mutateWorkOrder(smSession.sessionId, workOrder.workOrderId, () => ({
      patch: {
        status: 'blocked',
        verificationStatus: 'pending_delivery',
        verificationAttempts: 1,
        verificationHistory: [{
          verdict: 'rejected', isolatedVerifier: true, attempt: 1,
          evidence: BOTTLENECK_EVIDENCE, internalDesignReview: review,
        }],
        nodes: {
          worker: {
            hostId: 'worker', displayName: 'Worker', status: 'blocked',
            turnId: 't_exec_1', execSessionId: execSession.sessionId,
            resultPreview: BOTTLENECK_EVIDENCE, error: 'internal row capacity bottleneck',
          },
        },
      },
    }));
    const latest = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
    const routed = await sessions.triggerSuperMasterWorkOrderVerification(store, smSession.sessionId, latest);
    assert.equal(routed.workOrder.verificationStatus, 'needs_lead_triage');
    assert.equal(routed.workOrder.boundedPivot?.count || 0, 0);
  }
});

test('Critic defect 1: delivery-to-PR/head binding enforces exact headSha, prNumber, repo, criteriaDigest and fails closed on untrusted wait source', async (t) => {
  const { store, smSession, execSession, workOrder } = await createIntegrationFixture(t);
  const { sessionId } = smSession;
  const { workOrderId } = workOrder;

  // Non-authoritative display-only backgroundWait source fails closed (treated as terminal, never in_flight)
  const untrustedWait = classifyTrustedDeliveryState({
    turnId: 't_exec_1',
    role: 'assistant',
    status: 'completed',
    content: 'Display-only subagent running.',
    deliveryState: 'in_flight',
    backgroundWait: {
      kind: 'subagent',
      ref: 'agent-1',
      status: 'in_progress',
      source: { adapter: 'copilot-cli', channel: 'subagent_display', authoritative: false, deliveryBound: false },
    },
  }, { expectedBinding: { workOrderId, turnId: 't_exec_1' } });
  assert.equal(untrustedWait.phase, 'has_result');

  // Mismatched deliveryBinding headSha on in_flight wait also fails closed
  const driftedWait = classifyTrustedDeliveryState({
    turnId: 't_exec_1',
    role: 'assistant',
    status: 'completed',
    content: 'Waiting on wrong SHA.',
    deliveryState: 'in_flight',
    backgroundWait: {
      kind: 'ci',
      ref: 'run-99',
      status: 'in_progress',
      source: { adapter: 'copilot-cli', channel: 'ci_hook', authoritative: true, deliveryBound: true, authoritativeCiSource: true },
      deliveryBinding: { workOrderId, turnId: 't_exec_1', headSha: SHA_B },
    },
  }, { expectedBinding: { workOrderId, turnId: 't_exec_1', headSha: SHA_A } });
  assert.equal(driftedWait.phase, 'has_result');

  // Bind PR/head/repo on work order and verify formal acceptance rejects any mismatch
  await store.mutateWorkOrder(sessionId, workOrderId, (latest) => ({
    patch: {
      status: 'completed',
      headSha: SHA_A,
      prNumber: 90,
      configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
      nodes: { worker: { ...latest.nodes.worker, status: 'completed', resultPreview: `PR #90 commit ${SHA_A}; tests passed.` } },
    },
  }));

  const verifyWith = (extra) => sessions.handleVerifyWorkOrder(makeReq({
    headers: { cookie: ownerCookie() },
    params: { sessionId, workOrderId },
    body: {
      verdict: 'verified',
      evidence: `Verified PR #90 at ${SHA_A}; 100/100 tests passed.`,
      ...extra,
    },
  }));

  const badSha = await verifyWith({ headSha: SHA_B });
  assert.equal(badSha.status, 409);
  assert.equal(badSha.jsonBody.code, 'HEAD_SHA_MISMATCH');

  const badPr = await verifyWith({ headSha: SHA_A, prNumber: 91 });
  assert.equal(badPr.status, 409);
  assert.equal(badPr.jsonBody.code, 'PR_BINDING_MISMATCH');

  const badRepo = await verifyWith({ headSha: SHA_A, prNumber: 90, repo: 'other/repo' });
  assert.equal(badRepo.status, 409);
  assert.equal(badRepo.jsonBody.code, 'REPO_BINDING_MISMATCH');

  const badCriteria = await verifyWith({ headSha: SHA_A, prNumber: 90, repo: 'cloga/web-agent-hub', criteriaDigest: 'deadbeef' });
  assert.equal(badCriteria.status, 409);
  assert.equal(badCriteria.jsonBody.code, 'CRITERIA_DIGEST_MISMATCH');

  // Exact binding succeeds
  const exact = await verifyWith({
    headSha: SHA_A,
    prNumber: 90,
    repo: 'cloga/web-agent-hub',
    criteriaDigest: computeCriteriaDigest(workOrder.acceptanceCriteria),
  });
  assert.equal(exact.status, 200);
  assert.equal(exact.jsonBody.verdict, 'verified');

  // Evidence reuse also rejects PR / repo / workOrderId mismatch
  const reuseBadPr = evaluateTrustedCriticEvidenceReuse({
    workOrder: {
      workOrderId,
      headSha: SHA_A,
      prNumber: 90,
      configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
      acceptanceCriteria: workOrder.acceptanceCriteria,
    },
    candidateEvidence: {
      trusted: true,
      isolatedReadonly: true,
      verdict: 'PASS',
      headSha: SHA_A,
      prNumber: 91,
      repo: 'cloga/web-agent-hub',
      criteriaDigest: computeCriteriaDigest(workOrder.acceptanceCriteria),
      coveredPaths: ['api/src/lib/criticAcceptance.js'],
    },
    currentHeadSha: SHA_A,
    changedFiles: ['api/src/lib/criticAcceptance.js'],
  });
  assert.equal(reuseBadPr.reusable, false);
  assert.equal(reuseBadPr.reason, 'PR_MISMATCH');
  assert.ok(execSession.sessionId);
});

test('Critic defect 2: formal acceptance re-verifies current authority inside the mutation', async (t) => {
  const { store, smSession, workOrder } = await createIntegrationFixture(t);
  const { sessionId } = smSession;
  const { workOrderId } = workOrder;
  await store.saveSuperMasterPolicy('owner', { parallelVerification: true, verificationMode: 'strict' });
  const { workOrder: delivered } = await store.mutateWorkOrder(sessionId, workOrderId, (latest) => ({
    patch: {
      status: 'completed',
      nodes: { worker: { ...latest.nodes.worker, status: 'completed', resultPreview: `Commit ${SHA_A}; 10/10 passed.` } },
    },
  }));
  const routed = await sessions.triggerSuperMasterWorkOrderVerification(store, sessionId, delivered);
  assert.ok(routed.verifierSession);

  // Archive verifier session right before mutateWorkOrder commits (simulating authority revocation mid-flight)
  const origMutate = store.mutateWorkOrder.bind(store);
  const mock = t.mock.method(store, 'mutateWorkOrder', async (...args) => {
    await store.updateSession(routed.verifierSession.sessionId, { archivedAt: new Date().toISOString() });
    return origMutate(...args);
  });
  const res = await sessions.handleVerifyWorkOrder(makeReq({
    headers: { authorization: `Bearer ${HOST_TOKEN}`, 'x-hub-host-id': routed.workOrder.verifierHostId },
    params: { sessionId, workOrderId },
    body: {
      superMasterSessionId: routed.verifierSession.sessionId,
      sourceMessageId: routed.triggerMessageId,
      verdict: 'verified',
      evidence: `Verified commit ${SHA_A}; all checks green.`,
    },
  }));
  mock.mock.restore();
  assert.equal(res.status, 403);
  assert.equal(res.jsonBody.code, 'AUTHORITY_REVOKED');
  assert.equal((await store.getWorkOrder(sessionId, workOrderId)).verificationStatus, 'verifying');
});

test('Critic defect 3: crash-safe settlement marks root wait messages non-terminal and durably fences formal verdict replays without double-counting', async (t) => {
  const { store, smSession, execSession, workOrder } = await createIntegrationFixture(t);
  const { sessionId } = smSession;
  const { workOrderId } = workOrder;

  // Root-node in_flight wait is persisted with workOrderWait: true
  const waitRes = await sessions.handleAppendMessage(makeReq({
    headers: { authorization: `Bearer ${HOST_TOKEN}`, 'x-hub-host-id': 'worker' },
    params: { sessionId: execSession.sessionId },
    body: {
      turnId: 't_exec_1',
      role: 'assistant',
      status: 'completed',
      content: 'Waiting on authoritative CI.',
      deliveryState: 'in_flight',
      backgroundWait: { kind: 'ci', ref: 'run-root-1', status: 'in_progress', eventId: 'ev-root-wait-1' },
    },
  }));
  assert.equal(waitRes.status, 201);
  assert.equal(waitRes.jsonBody.message.workOrderWait, true);

  // Settle terminal delivery
  await sessions.handleAppendMessage(makeReq({
    headers: { authorization: `Bearer ${HOST_TOKEN}`, 'x-hub-host-id': 'worker' },
    params: { sessionId: execSession.sessionId },
    body: {
      turnId: 't_exec_1',
      role: 'assistant',
      status: 'completed',
      content: `Commit ${SHA_A}; tests passed.`,
    },
  }));

  // First rejection (without eventId) consumes 1 rejection attempt
  const rejectBody = { verdict: 'rejected', severity: 'P1', evidence: `Missing test coverage at ${SHA_A}.` };
  const firstReject = await sessions.handleVerifyWorkOrder(makeReq({
    headers: { cookie: ownerCookie() },
    params: { sessionId, workOrderId },
    body: rejectBody,
  }));
  assert.equal(firstReject.status, 200);
  assert.equal(firstReject.jsonBody.verificationAttempts, 1);

  // Crash-retry replay of the exact same rejection WITHOUT eventId is fenced durably and does NOT double-deduct budget
  const replayedReject = await sessions.handleVerifyWorkOrder(makeReq({
    headers: { cookie: ownerCookie() },
    params: { sessionId, workOrderId },
    body: rejectBody,
  }));
  assert.equal(replayedReject.status, 200);
  assert.equal(replayedReject.jsonBody.verificationAttempts, 1);
  assert.equal((await store.getWorkOrder(sessionId, workOrderId)).verificationAttempts, 1);
});

test('Critic defect 4: progress cursor enforces monotonic advancement, does not cache rejected no-progress eventIds, and resets on new deliveryKey', () => {
  const c1 = evaluateProgressCheckpoint({
    priorState: null,
    eventId: 'ev-p1',
    deliveryKey: '1:0',
    expectedCursor: 0,
    objectiveEvidence: { headSha: SHA_A, runId: 'run-1' },
  });
  assert.equal(c1.accepted, true);
  assert.equal(c1.state.cursor, 1);

  // Stale expectedCursor rejected
  const staleCursor = evaluateProgressCheckpoint({
    priorState: c1.state,
    eventId: 'ev-p2',
    deliveryKey: '1:0',
    expectedCursor: 0,
    objectiveEvidence: { headSha: SHA_B, runId: 'run-2' },
  });
  assert.equal(staleCursor.accepted, false);
  assert.equal(staleCursor.code, 'PROGRESS_CURSOR_MISMATCH');

  // Rejected no-progress eventId is NEVER cached as a 200 duplicate on retry
  const noProg1 = evaluateProgressCheckpoint({
    priorState: c1.state,
    eventId: 'ev-noprog',
    deliveryKey: '1:0',
    expectedCursor: 1,
    objectiveEvidence: { headSha: SHA_A, runId: 'run-1' },
  });
  assert.equal(noProg1.accepted, false);
  assert.equal(noProg1.code, 'NO_OBJECTIVE_PROGRESS');

  const noProgRetry = evaluateProgressCheckpoint({
    priorState: noProg1.state,
    eventId: 'ev-noprog',
    deliveryKey: '1:0',
    expectedCursor: 1,
    objectiveEvidence: { headSha: SHA_A, runId: 'run-1' },
  });
  assert.equal(noProgRetry.accepted, false);
  assert.equal(noProgRetry.code, 'NO_OBJECTIVE_PROGRESS');

  // New deliveryKey after rework resets cursor cleanly
  const nextDelivery = evaluateProgressCheckpoint({
    priorState: c1.state,
    eventId: 'ev-d2-p1',
    deliveryKey: '1:1',
    expectedCursor: 0,
    objectiveEvidence: { headSha: SHA_A, runId: 'run-1' },
  });
  assert.equal(nextDelivery.accepted, true);
  assert.equal(nextDelivery.state.cursor, 1);
  assert.equal(nextDelivery.state.count, 1);
});

test('Critic defect 5: diagnostic-only precheck blocker is superseded by new objective evidence while hard gate failures still block as P0', async (t) => {
  const { store, smSession, workOrder } = await createIntegrationFixture(t);
  const { sessionId } = smSession;
  const { workOrderId } = workOrder;

  // Seed a stale diagnostic-only precheck (no hard CI/test failure)
  await store.mutateWorkOrder(sessionId, workOrderId, (latest) => ({
    patch: {
      status: 'completed',
      verificationPrecheck: {
        passed: false,
        diagnosticOnly: true,
        evaluatedAt: '2026-12-14T00:00:00.000Z',
        deliveryKey: '1:0',
        headSha: SHA_A,
        blockers: ['No verifiable commit, PR, URL, test result or file anchor in delivery.'],
      },
      nodes: { worker: { ...latest.nodes.worker, status: 'completed', resultPreview: `Commit ${SHA_B}; 50/50 tests passed.` } },
    },
  }));

  // Record a new objective progress checkpoint with SHA_B -> supersedes diagnostic-only blocker
  const prog = await sessions.handleVerifyWorkOrder(makeReq({
    headers: { cookie: ownerCookie() },
    params: { sessionId, workOrderId },
    body: {
      verdict: 'in_progress',
      eventId: 'ev-fresh-sha',
      evidence: `Pushed fresh commit ${SHA_B} with passing tests.`,
      objectiveEvidence: { headSha: SHA_B, runId: 'ci-555' },
    },
  }));
  assert.equal(prog.status, 200);
  const afterProg = await store.getWorkOrder(sessionId, workOrderId);
  assert.ok(afterProg.verificationPrecheck.supersededAt, 'Diagnostic-only precheck must be marked superseded');

  // Formal verified acceptance now succeeds (diagnostic blocker does not permanently brick order)
  const verifiedRes = await sessions.handleVerifyWorkOrder(makeReq({
    headers: { cookie: ownerCookie() },
    params: { sessionId, workOrderId },
    body: {
      verdict: 'verified',
      headSha: SHA_B,
      evidence: `Independently verified commit ${SHA_B}; 50/50 tests passed.`,
    },
  }));
  assert.equal(verifiedRes.status, 200);
  assert.equal(verifiedRes.jsonBody.verdict, 'verified');

  // Contrast: a REAL current-head hard gate failure (CI check failure) still blocks verified as P0
  const hardGate = evaluateCriticSeverity({
    verdict: 'verified',
    evidence: `Reviewed commit ${SHA_B}.`,
    workOrder: {
      headSha: SHA_B,
      verificationPrecheck: {
        passed: false,
        diagnosticOnly: false,
        headSha: SHA_B,
        blockers: ['CI check test-api completed with conclusion failure.'],
      },
    },
  });
  assert.equal(hardGate.allowed, false);
  assert.equal(hardGate.effectiveSeverity, 'P0');
  assert.equal(hardGate.code, 'CRITIC_BLOCKING_SEVERITY');
});
