'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { PROJECT_COORDINATOR_ROLE } = require('../src/lib/protocol');
const { registerWorkOrderFollowup } = require('../src/lib/workOrderFollowup');
const { FOLLOWUP_BATCH_WINDOW_MS, FOLLOWUP_REDELIVERY_COOLDOWN_MS } = require('../src/lib/workOrderFollowupBatch');
const { roomSweepSignal, withRoomSweepDeadline } = require('../src/lib/roomSweepDeadline');
const { createGitHubIssueReader, PREMERGE_REQUIRED_CHECKS } = require('../src/lib/githubIssueEvidence');

const originalLoad = Module._load;
Module._load = function loadWithAzureStub(request) {
  if (request === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
let storeModule, auth, verifier, sessions, superMaster, handleHostHeartbeat, flushHeartbeatOrchestrationSweeps, handleListPendingTurns, handleHostVerificationBaseRetry, sessionQueue;
try {
  storeModule = require('../src/lib/store');
  auth = require('../src/lib/auth');
  verifier = require('../src/lib/superMasterVerifier');
  sessions = require('../src/functions/sessions');
  superMaster = require('../src/functions/superMaster');
  ({ handleHostHeartbeat, flushHeartbeatOrchestrationSweeps, handleListPendingTurns, handleHostVerificationBaseRetry } = require('../src/functions/hosts'));
  sessionQueue = require('../src/functions/sessionQueue');
} finally {
  Module._load = originalLoad;
}

const SHA = '1234567890abcdef1234567890abcdef12345678';
const NEXT_SHA = 'abcdef1234567890abcdef1234567890abcdef12';
const PR_BASE = { repo: 'example/project', prNumber: 123, ref: 'main', sha: 'b'.repeat(40), mergeBaseSha: 'c'.repeat(40) };
const EVIDENCE = `Independently checked every acceptance criterion at commit ${SHA}; regression tests PASSED.`;
const PRIVATE_HISTORY = 'PRIVATE_PARENT_CONVERSATION_MUST_NOT_LEAK';
const {
  LOSSLESS_INTERNAL_REFACTOR_POLICY, buildSuperMasterSystemPrompt, readInternalDesignReview, canUseBoundedPivot,
  readWorkOrderContinuation,
} = require('../src/lib/superMaster');
const DESIGN_EVIDENCE = [
  '[WORK_ORDER_BLOCKED] Critic identified the same internal row capacity bottleneck after repair.',
  `Inspected commit ${SHA} and the readonly Critic findings; retain the external contracts.`,
  'reviewFinding: internal_design_bottleneck',
  'internalDesign: single-table-row-v1',
  'alternativeArchitecture: Move immutable historical payloads to existing blob storage and atomically CAS only a bounded index pointer.',
  'losslessBoundary: no_new_cost, external_contracts_preserved, durable_history_preserved, security_privacy_science_preserved, full_tests_and_critic_required',
].join('\n');

function assertLosslessPivotPolicy(prompt) {
  for (const phrase of [
    'Lossless Internal Refactor Boundary', 'L1/L2 internal implementation freedom', 'ALL five invariants',
    'No new cloud resources, paid dependencies or operating costs',
    'external API or interaction contract and user-visible interaction',
    'persistent historical data without corruption',
    'security/ACL/scientific gates or privacy protections',
    'full local AND cloud tests', 'independent readonly Critic re-review', 'VERDICT: PASS',
    'two consecutive Critic-rejected repair attempts', 'SAME internal design',
    'storage row capacity limit', 'concurrent lock contention', 'not requirements or policy disagreement',
    'at most ONE replacement internal architecture', '[WORK_ORDER_BLOCKED]', 'concrete alternative',
    'original repository, permissions, acceptance criteria and pivot count', 'never reset the one-pivot budget',
    'After that pivot, another rejection escalates', 'product-direction choices',
    'interactive OAuth/2FA/login', 'new credentials', 'L3 production/scientific approval',
    'Never disguise an untried lossless redesign as self_heal_exhausted',
  ]) assert.ok(prompt.includes(phrase), phrase);
}

test('dispatch and verifier policy retain all five lossless invariants and the one-pivot contract', () => {
  assertLosslessPivotPolicy(LOSSLESS_INTERNAL_REFACTOR_POLICY);
  for (const verificationMode of ['strict', 'light']) {
    assertLosslessPivotPolicy(buildSuperMasterSystemPrompt({ verificationMode }));
  }
});

test('bounded pivot eligibility is fail-closed, isolated, consecutive, same-design and exactly once', () => {
  const review = readInternalDesignReview(DESIGN_EVIDENCE);
  assert.equal(review.design, 'single-table-row-v1');
  const order = {
    verificationAttempts: 1,
    verificationHistory: [{ verdict: 'rejected', isolatedVerifier: true, internalDesignReview: review }],
  };
  assert.equal(canUseBoundedPivot(order, review, { isolatedVerifier: true }), true);
  for (const [candidate, context] of [
    [order, {}], [{ ...order, verificationAttempts: 0 }, { isolatedVerifier: true }],
    [{ ...order, verificationAttempts: 2 }, { isolatedVerifier: true }],
    [{ ...order, pendingHumanApproval: true }, { isolatedVerifier: true }],
    [{ ...order, boundedPivot: { count: 1 } }, { isolatedVerifier: true }],
    [{ ...order, verificationHistory: [] }, { isolatedVerifier: true }],
    [{ ...order, verificationHistory: [{ verdict: 'verified', isolatedVerifier: true, internalDesignReview: review }] }, { isolatedVerifier: true }],
    [{ ...order, verificationHistory: [{ verdict: 'rejected', internalDesignReview: review }] }, { isolatedVerifier: true }],
    [{ ...order, verificationHistory: [{ verdict: 'rejected', isolatedVerifier: true, internalDesignReview: { ...review, design: 'other' } }] }, { isolatedVerifier: true }],
  ]) assert.equal(canUseBoundedPivot(candidate, review, context), false, JSON.stringify(candidate));
  for (const marker of review.boundary) {
    assert.equal(readInternalDesignReview(DESIGN_EVIDENCE.replace(marker, '')), null, marker);
  }
  for (const text of [
    DESIGN_EVIDENCE.replace('internal_design_bottleneck', 'product_direction'),
    DESIGN_EVIDENCE.replace('single-table-row-v1', '../escape'),
    DESIGN_EVIDENCE.replace(/alternativeArchitecture: .+/, 'alternativeArchitecture: fix it'),
    `${DESIGN_EVIDENCE}\ninternalDesign: conflicting-design`,
  ]) assert.equal(readInternalDesignReview(text), null);
});

test('continuation references are unambiguous and prose cannot supply an unverified pivot budget', () => {
  const ref = { roomId: 'sm_parent', workOrderId: 'wo_delivery' };
  assert.deepEqual(readWorkOrderContinuation({ continuationOf: ref }, 'Continue the original task.'), ref);
  assert.deepEqual(readWorkOrderContinuation({}, 'continuationOf: sm_parent/wo_delivery\nContinue safely.'), ref);
  assert.equal(readWorkOrderContinuation({}, 'Implement an unrelated feature.'), null);
  for (const [body, prompt] of [
    [{ continuationOf: { roomId: '../private', workOrderId: 'order' } }, 'Continue'],
    [{ boundedPivot: { count: 0 } }, 'Continue'],
    [{}, 'Continue with boundedPivot.count=1'],
    [{}, 'continuationOf: missing-ref'],
    [{}, 'continuationOf: sm_parent/wo_delivery\ncontinuationOf: sm_parent/other'],
    [{ continuationOf: ref }, 'continuationOf: sm_parent/wo_delivery'],
  ]) assert.throws(() => readWorkOrderContinuation(body, prompt));
});

function request({ headers = {}, body = {}, params = {}, url = 'http://localhost/api/test' } = {}) {
  return { headers, params, url, query: {}, async json() { return body; } };
}

function cookie(memberId = 'owner') {
  return auth.buildSessionCookie(auth.signSessionToken(memberId), { secure: false }).split(';')[0];
}

function delivery(extra = {}) {
  return {
    workOrderId: 'wo_delivery', roomId: 'sm_parent', title: 'Focused delivery',
    prompt: 'Implement the requested fix.', acceptanceCriteria: ['Regression tests pass'],
    status: 'completed', targetHostIds: ['worker'], batchAttempt: 1,
    resultPreview: `Commit ${SHA}; PR #123 https://github.com/example/project/pull/123; PASSED api/test/fix.test.js`,
    configSnapshot: { projectRepo: { repo: 'example/project' }, executionMode: 'autopilot' },
    ...extra,
  };
}

async function fixture(t, adapterType = 'copilot-cli') {
  const previousEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'isolated-verifier-unit-test-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner', displayName: 'Owner', allowedHosts: ['*'], passcode: 'fixture-only-member-passcode' },
    { memberId: 'reader', role: 'family', displayName: 'Reader', allowedHosts: ['*'] },
  ]);
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
  const store = new storeModule.MemoryStore();
  const pendingWrites = [];
  const enqueue = store.enqueuePendingTurn.bind(store);
  t.mock.method(store, 'enqueuePendingTurn', async (...args) => {
    const record = await enqueue(...args);
    if (record?.envelope?.type === 'turn.start') pendingWrites.push(record);
    return record;
  });
  storeModule.resetStoreForTest(store);
  t.after(() => {
    storeModule.resetStoreForTest(null);
    process.env = previousEnv;
  });
  const network = [];
  let githubHeadSha = SHA;
  let githubMergeReceipt;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const requestUrl = new URL(url);
    if (requestUrl.origin === 'https://api.github.com') {
      const pr = /^\/repos\/example\/project\/pulls\/([1-9]\d*)$/.exec(requestUrl.pathname);
      if (pr) return Response.json({
        number: Number(pr[1]), html_url: `https://github.com/example/project/pull/${pr[1]}`, state: 'open', draft: false,
        head: { sha: githubHeadSha }, base: { ref: PR_BASE.ref, sha: PR_BASE.sha, repo: { full_name: PR_BASE.repo } },
        ...(githubMergeReceipt ? { state: 'closed', merged: true, ...githubMergeReceipt } : {}),
      });
      if (requestUrl.pathname === `/repos/${PR_BASE.repo}/git/ref/heads/${PR_BASE.ref}`) {
        return Response.json({ ref: `refs/heads/${PR_BASE.ref}`, object: { type: 'commit', sha: PR_BASE.sha } });
      }
      if (requestUrl.pathname === `/repos/example/project/compare/${PR_BASE.sha}...${githubHeadSha}`) {
        return Response.json({ merge_base_commit: { sha: PR_BASE.mergeBaseSha } });
      }
      assert.match(requestUrl.pathname, /^\/repos\/example\/project\/compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40}$/);
      return new Response(null, { status: 404 });
    }
    assert.match(String(url), /^https:\/\/pubsub\.example\.test\//, 'No live cloud or host requests');
    network.push({ url: String(url), options, envelope: JSON.parse(options.body) });
    return { ok: true, status: 202, async text() { return ''; } };
  });
  const token = 'isolated-verifier-host-token';
  const tokenHash = `sha256:${createHash('sha256').update(token).digest('hex')}`;
  for (const hostId of ['sm-host', 'worker', 'reviewer']) {
    const hostAdapterType = hostId === 'reviewer' ? 'copilot-cli' : adapterType;
    await store.saveAgentNode({ agentId: hostId, displayName: hostId, adapterType: hostAdapterType, allowedMembers: ['owner'], tokenHash });
    await store.upsertHost({ hostId, displayName: hostId, adapterType: hostAdapterType });
  }
  const smSession = await store.createSession({
    sessionId: 'sm_parent', hostId: 'sm-host', memberId: 'owner', isSuperMaster: true, title: 'Parent',
  });
  await store.appendMessage(smSession.sessionId, { role: 'user', content: PRIVATE_HISTORY });
  const execution = await store.createSession({ sessionId: 'exec_delivery', hostId: 'worker', memberId: 'owner', title: '[派单] Delivery' });
  const workOrder = await store.createWorkOrder(smSession.sessionId, delivery({
    dispatchedBySuperMasterSessionId: smSession.sessionId, ownerKind: 'super_master',
    nodes: { worker: { hostId: 'worker', displayName: 'Worker', status: 'completed', execSessionId: execution.sessionId } },
    verificationStatus: 'pending_verification',
  }));
  const hosts = ['sm-host', 'worker', 'reviewer'].map((hostId) => ({
    hostId, displayName: hostId, adapterType: hostId === 'reviewer' ? 'copilot-cli' : adapterType,
    online: true, activeTurnsCount: hostId === 'sm-host' ? 1 : 0,
  }));
  const dispatched = [], sent = [];
  const start = (overrides = {}) => {
    githubHeadSha = verifier.runStage1DeterministicPrecheck(overrides.workOrder || workOrder).headSha || SHA;
    return verifier.startIsolatedVerification({
      store, roomId: smSession.sessionId, workOrder, smSession, hosts,
      policy: { parallelVerification: true, verificationMode: 'light' },
      member: { memberId: 'owner', role: 'owner' },
      dispatch: async (_store, hostId, envelope) => { dispatched.push({ hostId, envelope }); },
      send: async (message) => { sent.push(message); return { sent: true }; },
      ...overrides,
    });
  };
  const verify = async (started, body = {}, hostId = started.verifierSession.hostId, orderId = workOrder.workOrderId) => sessions.handleVerifyWorkOrder(request({
    headers: { authorization: `Bearer ${token}`, 'x-hub-host-id': hostId },
    params: { sessionId: smSession.sessionId, workOrderId: orderId },
    body: {
      superMasterSessionId: started.verifierSession.sessionId,
      sourceMessageId: started.triggerMessageId,
      verdict: 'verified', evidence: EVIDENCE, ...body,
    },
  }));
  return { store, smSession, workOrder, hosts, execution, network, pendingWrites, dispatched, sent, start, verify,
    setGitHubMergeReceipt: (receipt) => { githubMergeReceipt = receipt; },
  };
}

const ADO_REPO = 'dev.azure.com/example/release%20core/project';
const ADO_URL = 'https://dev.azure.com/example/Release%20Core/_git/Project/pullrequest/123';
const ADO_READY = {
  state: 'pr_ready', provider: 'ado', repo: ADO_REPO, prUrl: ADO_URL, prNumber: 123,
  headSha: SHA, riskTier: 'L2', requiredChecks: ['PR build'],
};
const ADO_OBSERVATION = {
  provider: 'ado', repo: ADO_REPO, prUrl: ADO_URL, prNumber: 123, headSha: SHA,
  status: 'active', isDraft: false, targetRef: 'refs/heads/main',
  targetSha: 'b'.repeat(40), mergeBaseSha: 'c'.repeat(40), mergeSha: 'd'.repeat(40),
  diffReviewed: true, requiredPoliciesReviewed: true, requiredChecks: ['PR build'],
  checkRuns: [{
    name: 'PR build', id: 21, sourceSha: 'd'.repeat(40), sourceRef: 'refs/pull/123/merge',
    status: 'completed', conclusion: 'success',
  }],
};

test('ADO ready evidence extracts supported browser aliases and fails closed on mixed receipts', () => {
  const { extractWorkOrderDeliveryEvidence } = require('../src/lib/workOrderDeliveryEvidence');
  const order = delivery({ configSnapshot: { projectRepo: { repo: ADO_REPO } } });
  const execution = { sessionId: 'exec_delivery', turnId: 'turn_delivery' };
  const extract = (value, extra) => extractWorkOrderDeliveryEvidence({
    role: 'assistant', status: 'completed', turnId: execution.turnId, content: JSON.stringify(value), ...extra,
  }, order, execution);
  for (const prUrl of [
    ADO_URL,
    'https://example.visualstudio.com/Release%20Core/_git/Project/pullrequest/123',
    'https://example.visualstudio.com/DefaultCollection/Release%20Core/_git/Project/pullrequest/123',
  ]) {
    assert.deepEqual(extract({ ...ADO_READY, prUrl, headSha: SHA.toUpperCase() }), {
      ...ADO_READY, prUrl, checkRuns: [],
    });
  }
  for (const changed of [
    { repo: 'dev.azure.com/example/release%20core/other' },
    { provider: 'github' },
    { prNumber: 456 },
    { prUrl: ADO_URL.replace('/Project/', '/Other/') },
    { prUrl: ADO_URL.replace('/example/', '/another/') },
    { prUrl: ADO_URL.replace('/Release%20Core/', '/OtherProject/') },
    { prUrl: 'https://example.visualstudio.com/OtherCollection/Release%20Core/_git/Project/pullrequest/123' },
    { prUrl: ADO_URL.replace('dev.azure.com', 'dev.azure.com.evil.test') },
    { prUrl: ADO_URL.replace('dev.azure.com', 'user@dev.azure.com') },
    { prUrl: `${ADO_URL}?other=ref` },
    { prUrl: ADO_URL.replace('/Project/', '/Project.git/') },
    { prUrl: 'https://github.com/example/project/pull/123' },
    { headSha: SHA.slice(1) },
  ]) {
    assert.deepEqual(extract({ ...ADO_READY, ...changed }, { deliveryEvidence: ADO_READY }), {
      deliveryEvidenceError: 'invalid_ado_pr_ready',
    }, JSON.stringify(changed));
  }
  assert.deepEqual(extract(ADO_READY, { deliveryBinding: { headSha: NEXT_SHA } }), {
    deliveryEvidenceError: 'invalid_ado_pr_ready',
  });
  assert.equal(extract(`PR #123 ${ADO_URL} ${SHA}`), null);
});

test('ADO evidence with no trusted repo binding cannot fall back to another provider', () => {
  const { extractWorkOrderDeliveryEvidence } = require('../src/lib/workOrderDeliveryEvidence');
  const execution = { sessionId: 'exec_delivery', turnId: 'turn_delivery' };
  for (const projectRepo of [undefined, { repo: '' }, { repo: 'dev.azure.com/invalid' }, { repo: 'example/project' }]) {
    const order = delivery({
      configSnapshot: { projectRepo }, verificationStrategy: 'hub_unified_premerge',
      deliveryEvidence: ADO_READY, resultPreview: `PR #123 at ${SHA}. Tests PASSED.`,
    });
    const receipt = { role: 'assistant', status: 'completed', turnId: execution.turnId, content: JSON.stringify(ADO_READY) };
    assert.deepEqual(extractWorkOrderDeliveryEvidence(receipt, order, execution), { deliveryEvidenceError: 'invalid_ado_pr_ready' });
    assert.equal(verifier.runStage1DeterministicPrecheck(order).passed, false);
  }
  const githubPr = { ...ADO_READY, repo: 'example/project', prUrl: `https://github.com/example/project/pull/123` };
  const mismatched = delivery({
    configSnapshot: { projectRepo: { repo: 'example/project' } }, verificationStrategy: 'hub_unified_premerge', deliveryEvidence: githubPr,
  });
  assert.equal(verifier.runStage1DeterministicPrecheck(mismatched).prReady ?? null, null);
});

test('ADO required check names use one case-insensitive, unambiguous binding', () => {
  const { validateAdoReview } = require('../src/lib/adoPremerge');
  const [run] = ADO_OBSERVATION.checkRuns;
  const review = { ...ADO_OBSERVATION, requiredChecks: ['pr BUILD'], checkRuns: [{ ...run, name: 'PR BUILD' }] };
  assert.deepEqual(validateAdoReview(ADO_READY, review, 'main'), {
    ...review, checkRuns: [{ ...run, name: 'pr BUILD' }],
  });
  for (const patch of [
    { checkRuns: [] },
    { checkRuns: [{ ...run, name: 'optional check' }] },
    { checkRuns: [{ ...run, name: 'PR BUILD', conclusion: 'failed' }] },
    { requiredChecks: ['PR BUILD', 'pr build'], checkRuns: [run, { ...run, id: 22 }] },
    { requiredChecks: ['PR build', 'lint'], checkRuns: [run, { ...run, id: 22, name: 'PR BUILD' }] },
    { requiredChecks: ['lint'], checkRuns: [{ ...run, name: 'lint' }] },
  ]) {
    assert.equal(validateAdoReview(ADO_READY, { ...review, ...patch }, 'main'), null, JSON.stringify(patch));
  }
});

test('ADO review accepts legacy receipts and fails closed on incomplete or unresolved opt-in thread review', () => {
  const { validateAdoReview } = require('../src/lib/adoPremerge');
  const review = (patch) => validateAdoReview(ADO_READY, { ...ADO_OBSERVATION, ...patch }, 'main');
  assert.equal(Object.hasOwn(review({}), 'threadsReviewed'), false);
  const threads = { threadsReviewed: true, unresolvedThreadCount: 0 };
  assert.deepEqual(review(threads), { ...ADO_OBSERVATION, ...threads });
  for (const patch of [
    { threadsReviewed: true }, { unresolvedThreadCount: 0 },
    { ...threads, threadsReviewed: false }, { ...threads, unresolvedThreadCount: 1 },
    { ...threads, unresolvedThreadCount: '0' },
  ]) assert.equal(review(patch), null);
});

for (const [adapterType, outcome] of [
  ['copilot-cli', 'approve'], ['dsh', 'approve'], ['dsh', 'reject_rework'],
  ['dsh', 'expired review'], ['dsh', 'lost repo binding'], ['copilot-cli', 'Project owner approval'],
]) {
  test(`ADO Critic uses a capable ${adapterType} host and ${outcome} never dispatches GitHub merge`, async (t) => {
    const f = await fixture(t, adapterType);
    delete process.env.WAH_ADO_PR_NO_APPROVAL_REPOS;
    const { explainVerificationStrategy } = require('../src/lib/workOrders');
    const projectId = outcome === 'Project owner approval' ? 'proj_adoreview' : '';
    const projectRepo = { repo: 'example/primary' };
    let smSession = f.smSession;
    if (projectId) {
      const { applyProjectInput } = require('../src/lib/projects');
      const project = applyProjectInput({ name: 'ADO review', slug: 'ado-review', primaryRepo: projectRepo.repo, additionalRepos: [ADO_REPO] },
        { projectId, ownerMemberId: 'owner', nowMs: Date.now() });
      await f.store.saveProject('owner', { ...project, coordinatorSessionId: smSession.sessionId });
      await f.store.updateSession(smSession.sessionId, { isSuperMaster: false, sessionRole: PROJECT_COORDINATOR_ROLE, projectId, projectRepo });
      smSession = await f.store.getSession(smSession.sessionId);
      const { saveSuperMasterMemory } = require('../src/lib/superMasterMemory');
      await saveSuperMasterMemory(f.store, 'owner', { category: 'preference', title: 'Global memory', content: PRIVATE_HISTORY });
    }
    const strategy = explainVerificationStrategy({ isSuperMasterWorkOrder: true, projectRepo: ADO_REPO });
    assert.equal(strategy.verificationStrategy, 'hub_unified_premerge');
    const { workOrder } = await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({
      patch: {
        ...strategy, configSnapshot: { ...f.workOrder.configSnapshot, projectRepo: { repo: ADO_REPO, ref: 'main' } },
        ...(projectId ? { projectId, createdBy: { memberId: 'owner' } } : {}),
        deliveryEvidence: ADO_READY, resultPreview: `PR #123 ${ADO_URL} at ${SHA}. Regression tests PASSED.`,
      },
    }));
    const mcpServers = [{ serverId: 'ado', status: 'connected', authenticated: true }];
    const hosts = f.hosts.map(host => host.hostId === 'reviewer'
      ? { ...host, adapterType, mcpServers,
        workspaceTree: [{ workspaceId: 'ado-review', path: '/workspace/ado-review', git: { repo: ADO_REPO } }],
        capabilities: { adoReadonlyPrReview: true, superMaster: true, scopedTools: true, github: false } }
      : { ...host, mcpServers, capabilities: { superMaster: true } });
    const precheck = verifier.runStage1DeterministicPrecheck(workOrder);
    assert.equal(precheck.passed, true, JSON.stringify(precheck.blockers));
    assert.equal(verifier.selectVerifierHost({ workOrder: { ...workOrder, verificationPrecheck: precheck },
      hosts: [hosts[0], { ...hosts[2], mcpServers: [], online: true }, { ...hosts[2], online: false }] }), null);
    const started = await f.start({ workOrder, hosts, smSession });
    assert.equal(started.verifierSession.hostId, 'reviewer');
    assert.equal(f.dispatched[0].envelope.payload.executionMode, 'readonly');
    assert.match(f.dispatched[0].envelope.payload.prompt, /Azure Pipelines.*verify_task\.adoReview/s);
    if (projectId) {
      const { projectRepo, workspaceId, superMasterSystemPrompt } = f.dispatched[0].envelope.payload;
      assert.deepEqual(projectRepo, { repo: ADO_REPO });
      assert.equal(workspaceId, 'ado-review');
      assert.match(superMasterSystemPrompt, /Azure DevOps/);
      assert.ok(!superMasterSystemPrompt.includes(PRIVATE_HISTORY));
    }
    const pass = { evidence: `VERDICT: PASS\n${EVIDENCE}` };
    for (const observation of [undefined, { ...ADO_OBSERVATION, prNumber: 456 },
      { ...ADO_OBSERVATION, prUrl: ADO_URL.replace('/Project/', '/Other/') },
      { ...ADO_OBSERVATION, headSha: NEXT_SHA }, { ...ADO_OBSERVATION, diffReviewed: false },
      { ...ADO_OBSERVATION, targetRef: 'refs/heads/another-branch' },
      { ...ADO_OBSERVATION, checkRuns: [] },
      { ...ADO_OBSERVATION, checkRuns: [{ ...ADO_OBSERVATION.checkRuns[0], sourceSha: NEXT_SHA }] },
      { ...ADO_OBSERVATION, checkRuns: [{ ...ADO_OBSERVATION.checkRuns[0], conclusion: 'partiallySucceeded' }] },
    ]) {
      const rejected = await f.verify(started, { ...pass, adoReview: observation });
      assert.equal(rejected.jsonBody.code, 'ADO_PREMERGE_UNVERIFIED', JSON.stringify(rejected.jsonBody));
    }
    const invalidVerifier = await f.verify(started, { ...pass, adoReview: ADO_OBSERVATION }, 'worker');
    assert.ok(invalidVerifier.status >= 400);
    if (outcome === 'expired review') {
      await verifier.reconcileVerificationRun({
        store: f.store, workOrder: started.workOrder, hosts,
        nowMs: Date.parse(started.workOrder.verificationDeadlineAt) + 1,
      });
      assert.ok((await f.store.getSession(started.verifierSession.sessionId)).archivedAt);
      assert.equal((await f.verify(started, { ...pass, adoReview: ADO_OBSERVATION })).status, 403);
      const saved = await f.store.getWorkOrder(workOrder.roomId, workOrder.workOrderId);
      assert.equal(saved.mergeState ?? null, null);
      assert.notEqual(saved.pendingHumanApproval, true);
      assert.equal(f.network.some(({ envelope }) => envelope.type === 'work_order.merge_pr'), false);
      return;
    }
    const verified = await f.verify(started, { ...pass, adoReview: ADO_OBSERVATION });
    assert.equal(verified.status, 200, JSON.stringify(verified.jsonBody));
    const order = await f.store.getWorkOrder(workOrder.roomId, workOrder.workOrderId);
    assert.equal(order.mergeState.status, 'awaiting_l3_approval');
    assert.equal(order.mergeState.riskTier, 'L3');
    assert.equal(order.pendingHumanApproval, true);
    assert.deepEqual(order.verificationPrecheck.adoVerification, ADO_OBSERVATION);
    assert.equal(verifier.planHostPrMerge(order).reason, 'awaiting_l3_approval');

    const makeDecision = (current, body) => superMaster.handleSuperMasterWorkOrderDecision(request({
      headers: { get: (name) => name.toLowerCase() === 'cookie' ? cookie() : '' },
      params: { workOrderId: current.workOrderId },
      body: { action: 'approve', roomId: current.roomId, idempotencyKey: 'ado_owner_decision',
        expectedUpdatedAt: current.updatedAt, expectedDecisionVersion: 0, ...body },
    }), { log() {}, warn() {}, error() {} });
    if (outcome === 'lost repo binding') {
      const { workOrder: unbound } = await f.store.mutateWorkOrder(order.roomId, order.workOrderId, () => ({
        patch: { configSnapshot: { ...order.configSnapshot, projectRepo: { repo: 'dev.azure.com/invalid' } } },
      }));
      const rejected = await makeDecision(unbound, { approvedHeadSha: SHA });
      assert.equal(rejected.jsonBody.code, 'ADO_APPROVAL_BINDING_MISMATCH');
      assert.ok(!(await f.store.getWorkOrder(order.roomId, order.workOrderId)).approvedHeadSha);
      assert.equal(f.network.some(({ envelope }) => envelope.type === 'work_order.merge_pr'), false);
      return;
    }
    if (outcome === 'reject_rework') {
      const rejected = await makeDecision(order, { action: outcome, note: 'Recheck delivery.' });
      assert.equal(rejected.jsonBody.decision?.action, 'reject_rework', JSON.stringify(rejected.jsonBody));
      const saved = await f.store.getWorkOrder(order.roomId, order.workOrderId);
      assert.ok(!saved.approvedHeadSha);
      assert.notEqual(saved.mergeState?.status, 'awaiting_ado_completion');
      assert.equal(f.network.some(({ envelope }) => envelope.type === 'work_order.merge_pr'), false);
      return;
    }

    const registered = await registerWorkOrderFollowup(f.store, order.roomId, order.workOrderId, {
      precondition: { kind: 'verified' }, wakeOnTerminal: true, nextGoal: 'Report the reviewed delivery.',
      ownerMemberId: 'owner',
    });
    assert.equal(registered.followup.wakeTrigger, 'blocked_handback');
    const { workOrder: pending } = await f.store.mutateWorkOrder(order.roomId, order.workOrderId, () => ({
      patch: { blockedAsWork: { state: 'awaiting_human_decision', blockerType: 'l3_human_decision',
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        unblockAction: { requiresL3Approval: true, status: 'pending' } } },
    }));
    const decide = (approvedHeadSha, extra = {}) => makeDecision(pending, { approvedHeadSha, ...extra });
    assert.equal((await decide()).jsonBody.code, 'APPROVAL_HEAD_REQUIRED');
    assert.equal((await decide(NEXT_SHA)).status, 409);
    assert.equal((await decide(SHA, { expectedDecisionVersion: 1 })).jsonBody.code, 'STALE_HUMAN_DECISION');
    assert.equal((await f.store.getWorkOrder(order.roomId, order.workOrderId)).mergeState.status, 'awaiting_l3_approval');
    const approved = await decide(SHA);
    assert.equal(approved.status, 200, JSON.stringify(approved.jsonBody));
    const saved = await f.store.getWorkOrder(order.roomId, order.workOrderId);
    assert.equal(saved.mergeState.status, 'awaiting_ado_completion');
    assert.equal(saved.approvedHeadSha, SHA);
    assert.equal(saved.acceptedDelivery.headSha, SHA);
    assert.equal(saved.verificationStatus, 'verified');
    assert.equal(saved.escalationTier, '');
    assert.equal(saved.pendingHumanApproval, false);
    assert.equal(saved.pendingApproval, false);
    assert.equal(saved.blockedAsWork.state, 'resolved');
    assert.equal(saved.blockedAsWork.deadlineAt, '');
    assert.equal(saved.blockedAsWork.unblockAction.status, 'completed');
    assert.equal(approved.jsonBody.workOrder.bucket, 'completed_digest');
    assert.equal(saved.followupHook.wakeTrigger, 'verified');
    assert.equal(saved.followupHook.preconditionSatisfied, true);
    assert.equal((await decide(SHA)).jsonBody.deduplicated, true);
    assert.equal((await f.store.getWorkOrder(order.roomId, order.workOrderId)).followupHook.auditTrail
      .filter(({ state, reason }) => state === 'wake_pending' && reason === 'verified').length, 1);
    assert.equal(verifier.planHostPrMerge(saved).reason, 'ado_manual_completion');
    assert.equal(f.network.some(({ envelope }) => envelope.type === 'work_order.merge_pr'), false);
  });
}

test('ADO re-review carries prior blockers and counts a full review without trusted ancestry', async (t) => {
  const f = await fixture(t);
  const finding = { severity: 'P1', category: 'contract', file: 'api/src/result.js', message: 'Persist the delivery binding' };
  const { workOrder } = await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({
    patch: {
      verificationStrategy: 'hub_unified_premerge',
      configSnapshot: { ...f.workOrder.configSnapshot, projectRepo: { repo: ADO_REPO, ref: 'main' } },
      deliveryEvidence: ADO_READY,
      resultPreview: `PR #123 ${ADO_URL} at ${SHA}. Regression tests PASSED.`,
      verificationAttempts: 1,
      verificationHistory: [{
        verdict: 'rejected', evidence: 'VERDICT: BLOCK\nP1: Persist the delivery binding', isolatedVerifier: true,
        reviewedSha: NEXT_SHA, blockingFindings: [finding],
      }],
      reviewMetrics: { reviewRounds: 1, fullReviewCount: 1, focusedRereviewCount: 0 },
    },
  }));
  const hosts = f.hosts.map(host => host.hostId === 'reviewer'
    ? { ...host, capabilities: { adoReadonlyPrReview: true },
      mcpServers: [{ serverId: 'ado', status: 'connected', authenticated: true }] }
    : host);
  const started = await f.start({ workOrder, hosts });
  const prompt = f.dispatched[0].envelope.payload.prompt;
  const packet = JSON.parse(prompt.split('\n')[1]);
  assert.equal(packet.reviewRound, 2);
  assert.equal(packet.reviewScope.mode, 'full');
  assert.equal(packet.reviewScope.diffRange, undefined);
  assert.equal(packet.priorCriticRejection.reviewedSha, NEXT_SHA);
  assert.equal(packet.priorBlockingFindings[0].category, finding.category);
  assert.match(prompt, /Full re-review.*round 2/i);
  assert.match(prompt, /Confirm each prior blocker.*priorBlockingFindings/i);
  assert.equal(started.workOrder.reviewMetrics.reviewScopeMode, packet.reviewScope.mode);
  assert.equal(started.workOrder.reviewMetrics.fallbackReason, packet.reviewScope.fallbackReason);

  const verified = await f.verify(started, { evidence: `VERDICT: PASS\n${EVIDENCE}`, adoReview: ADO_OBSERVATION });
  assert.equal(verified.status, 200, JSON.stringify(verified.jsonBody));
  const saved = await f.store.getWorkOrder(workOrder.roomId, workOrder.workOrderId);
  assert.equal(saved.reviewMetrics.reviewRounds, 2);
  assert.equal(saved.reviewMetrics.fullReviewCount, 2);
  assert.equal(saved.reviewMetrics.focusedRereviewCount, 0);
  assert.equal(saved.verificationHistory.at(-1).reviewScopeMode, 'full');
});

test('ADO approval opt-out is exact and cannot waive explicit L3', (t) => {
  const { adoRepoRequiresApproval } = require('../src/lib/workOrderGitProvider');
  const previous = process.env.WAH_ADO_PR_NO_APPROVAL_REPOS;
  t.after(() => {
    if (previous === undefined) delete process.env.WAH_ADO_PR_NO_APPROVAL_REPOS;
    else process.env.WAH_ADO_PR_NO_APPROVAL_REPOS = previous;
  });
  const make = (ready = ADO_READY) => verifier.runStage1DeterministicPrecheck(delivery({
    verificationStrategy: 'hub_unified_premerge', configSnapshot: { projectRepo: { repo: ADO_REPO } },
    deliveryEvidence: ready, resultPreview: `PR #123 ${ADO_URL} at ${SHA}`,
  })).prReady;
  process.env.WAH_ADO_PR_NO_APPROVAL_REPOS = 'dev.azure.com/example/*';
  assert.equal(make().riskTier, 'L3');
  process.env.WAH_ADO_PR_NO_APPROVAL_REPOS = ADO_REPO;
  assert.equal(make().riskTier, 'L2');
  assert.equal(make({ ...ADO_READY, requiresHumanApproval: true }).riskTier, 'L3');
  for (const invalid of ['', undefined, 'dev.azure.com/invalid', 'example/project']) {
    assert.equal(adoRepoRequiresApproval(invalid, { WAH_ADO_PR_NO_APPROVAL_REPOS: invalid ?? '' }), true);
  }
  assert.equal(adoRepoRequiresApproval(ADO_REPO, { WAH_ADO_PR_NO_APPROVAL_REPOS: ADO_REPO.toUpperCase() }), false);
});

for (const scenario of ['already merged', 'merged during review', 'open with test merge SHA']) {
  test(`legacy verification reads GitHub merge evidence: ${scenario}`, async (t) => {
    const { evaluateFactoryHealth } = require('../src/lib/factoryMetamonitor');
    const f = await fixture(t);
    const mergedAt = new Date(Date.now() - 1000).toISOString();
    const mergeCommitSha = 'e'.repeat(40);
    const receipt = { merge_commit_sha: mergeCommitSha, merged_at: mergedAt };
    if (scenario === 'already merged') f.setGitHubMergeReceipt(receipt);
    const started = await f.start();
    if (scenario === 'merged during review') f.setGitHubMergeReceipt(receipt);
    const isOpen = scenario === 'open with test merge SHA';
    if (isOpen) f.setGitHubMergeReceipt({ ...receipt, state: 'open', merged: false, merged_at: null });
    const result = await f.verify(started);
    assert.equal(result.status, 200);
    const order = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
    assert.equal(order.verificationStatus, 'verified');
    assert.deepEqual(order.verificationPrecheck.githubMergeReceipt, isOpen ? undefined : {
      repo: 'example/project', prNumber: 123, headSha: SHA, mergeCommitSha, mergedAt,
    });
    assert.equal(f.network.some(({ envelope }) => envelope.type === 'work_order.merge_pr'), false);
    const report = await evaluateFactoryHealth({ store: f.store, nowMs: Date.parse(order.verifiedAt) + 15 * 60_000 + 1 });
    assert.deepEqual(report.planes.schedulerFollowup.stalledVerifiedMerges.map(({ workOrderId }) => workOrderId),
      isOpen ? [order.workOrderId] : []);
  });
}

test('isolated verification dispatches merge as a server frame and the bridge rejects a group frame', async (t) => {
  const f = await fixture(t);
  const started = await f.start();
  await f.store.upsertHost({
    hostId: 'worker',
    adapterType: 'copilot-cli',
    lastSeenAt: new Date().toISOString(),
    capabilities: { unifiedPremerge: true, unifiedPremergeContractVersion: 2 },
    workspaceTree: [{
      workspaceId: 'project', path: '/repos/project',
      git: { repo: 'example/project', pushHealth: 'ok', canCreatePr: true },
    }],
  });
  const deliveryEvidence = {
    state: 'pr_ready', repo: 'example/project', prNumber: 123,
    prUrl: 'https://github.com/example/project/pull/123', headSha: SHA, riskTier: 'L2',
  };
  await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, (latest) => {
    const patch = { verificationStrategy: 'hub_unified_premerge', headSha: SHA, deliveryEvidence };
    const verificationPrecheck = verifier.runStage1DeterministicPrecheck({ ...latest, ...patch }, {
      githubVerification: {
        repo: deliveryEvidence.repo, prNumber: deliveryEvidence.prNumber, headSha: SHA, status: 'passed', runId: 1,
        checkRuns: PREMERGE_REQUIRED_CHECKS.map((name) => ({ name, headSha: SHA, status: 'completed', conclusion: 'success' })),
      },
    });
    assert.equal(verificationPrecheck.passed, true);
    const reviewBase = { ...PR_BASE, mergeBaseSha: PR_BASE.sha };
    return { patch: { ...patch, verificationPrecheck: { ...verificationPrecheck, reviewBase } } };
  });

  const result = await f.verify(started, { evidence: `VERDICT: PASS\n${EVIDENCE}` });
  assert.equal(result.status, 200, JSON.stringify(result.jsonBody));
  assert.equal(result.jsonBody.workOrder.mergeState.status, 'merging');
  const sends = f.network.filter(({ envelope }) => envelope.type === 'work_order.merge_pr');
  assert.equal(sends.length, 1);
  const [{ url, options, envelope }] = sends;
  assert.equal(envelope.payload.expectedHeadSha, SHA);
  assert.equal(envelope.payload.expectedBaseRef, PR_BASE.ref);
  assert.equal(envelope.payload.expectedBaseSha, PR_BASE.sha);
  const recipient = new URL(url).pathname;

  const { WebAgentHubBridge } = await import('../../adapters/shared/bridge.mjs');
  const { WireSocket, negotiateResponse } = require('./helpers/pubsub-wire');
  const executed = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test', hostId: 'worker', hostToken: 'test-token', adapterType: 'copilot-cli',
    WebSocketImpl: WireSocket,
    fetchImpl: async (target) => target.endsWith('/negotiate') ? negotiateResponse() : { ok: true, status: 200 },
    executeHostPrMergeImpl: async (payload) => {
      executed.push(payload.requestId);
      return { ok: true, merged: true, requestId: payload.requestId, expectedHeadSha: SHA, mergeCommitSha: NEXT_SHA };
    },
  });
  await bridge._connect();
  // Negative control uses a real group POST, not an asserted origin injected into the parser.
  await require('../src/lib/webPubSub').sendToGroup({ group: 'host:worker', message: envelope });
  const wrongSend = f.network.at(-1);
  await bridge.ws.deliver(wrongSend.url, wrongSend.options, 'worker');
  assert.deepEqual(executed, []);
  await bridge.ws.deliver(url, options, 'worker');
  await bridge.ws.deliver(url, options, 'worker');
  assert.deepEqual(executed, [envelope.payload.requestId]);
  assert.match(recipient, /\/users\/host%3Aworker\/:send$/);
});

for (const adapterType of ['dsh', 'copilot-cli']) {
  for (const runningVerifier of [false, true]) {
    test(`${adapterType}: stop_task fences ${runningVerifier ? 'running' : 'pending'} verification and late results`, async (t) => {
      const f = await fixture(t, adapterType);
      for (const hostId of ['sm-host', 'worker', 'reviewer']) {
        await f.store.upsertHost({
          hostId, adapterType: hostId === 'reviewer' ? 'copilot-cli' : adapterType, version: '99.0.0',
          controlPlane: { sdkAvailable: true, readonlyCapable: true, autoUpdateEnabled: true },
          workspaceTree: [{ workspaceId: 'ws', path: 'C:\\work\\repo', git: { repo: 'example/project', pushHealth: 'ok' } }],
        });
      }
      const started = runningVerifier ? await f.start() : null;
      await f.store.mutateWorkOrder('sm_parent', 'wo_delivery', () => ({ patch: {
        status: 'running', verificationStatus: runningVerifier ? 'verifying' : 'pending_delivery',
        verificationAlertPending: true, verificationReworkPending: true,
        nodes: { worker: { hostId: 'worker', status: 'running', execSessionId: 'exec_delivery', turnId: 'exec_turn' } },
      } }));
      const { filterQueuePendingTurns } = require('../src/functions/sessionQueue');
      const main = {
        type: 'turn.start', sessionId: 'exec_delivery', turnId: 'exec_turn', hostId: 'worker',
        payload: { member: { memberId: 'owner' } },
      };
      await f.store.updateSession('exec_delivery', {
        workOrderId: 'wo_delivery', workOrderRoomId: 'sm_parent',
        queueActiveTurns: { exec_turn: { hostId: 'worker' } },
      });
      await f.store.enqueuePendingTurn('worker', 'exec_turn', main);
      const pendingMain = await f.store.getPendingTurn('worker', 'exec_turn');
      assert.equal((await filterQueuePendingTurns(f.store, [pendingMain])).length, 1);
      const superseded = { ...main, turnId: 'older_turn' };
      await f.store.enqueuePendingTurn('worker', superseded.turnId, superseded);
      const stale = await f.store.getPendingTurn('worker', superseded.turnId);
      assert.deepEqual(await filterQueuePendingTurns(f.store, [stale]), [], 'Superseded turn cannot replay a running order');
      const stopped = await sessions.handleStopWorkOrder(request({
        headers: { cookie: cookie() }, params: { sessionId: 'sm_parent', workOrderId: 'wo_delivery' },
      }));
      assert.equal(stopped.status, 200);
      const saved = stopped.jsonBody.workOrder;
      assert.ok(saved.stoppedAt);
      assert.equal(await f.store.getPendingTurn('worker', 'exec_turn'), null, 'Stop removes the undelivered primary before returning');
      assert.equal((await f.store.getSession('exec_delivery')).queueActiveTurns?.exec_turn, undefined);
      assert.deepEqual(await filterQueuePendingTurns(f.store, [pendingMain]), [], 'A polled pre-stop snapshot is not replayable');
      await sessions.dispatchTurnStartReliably(f.store, 'worker', {
        ...main, payload: { ...main.payload, workOrderId: 'wo_delivery', workOrderRoomId: 'sm_parent' },
      });
      assert.equal(await f.store.getPendingTurn('worker', 'exec_turn'), null, 'A delayed initial dispatch cannot enqueue again');
      assert.ok(f.network.some(({ url, envelope }) => url.includes('/users/host%3Aworker')
        && envelope.type === 'turn.cancel' && envelope.turnId === 'exec_turn'));
      assert.ok(!f.network.some(({ envelope }) => envelope.type === 'turn.start' && envelope.turnId === 'exec_turn'));
      assert.equal(saved.verificationStatus, 'stopped');
      assert.equal(saved.verificationAlertPending, false);
      assert.equal(saved.verificationReworkPending, false);
      assert.equal(saved.verificationAutoRestartPending, false);
      assert.equal(saved.verificationLeaseUntil, '');
      const count = f.dispatched.length;
      await f.start();
      await sessions.reconcileAllExpiredRoomBatches(f.store, Date.now() + 40 * 60000);
      await require('../src/lib/superMasterCadence').setSuperMasterCadence({
        store: f.store, member: { memberId: 'owner', role: 'owner' }, settings: { weekly_dreaming: false },
      });
      const scan = await require('../src/lib/superMasterProactive').scanSuperMasterProactive({
        store: f.store, member: { memberId: 'owner', role: 'owner' }, nowMs: Date.now() + 40 * 60000,
      });
      assert.equal(scan.findings.filter((finding) => finding.workOrderId === 'wo_delivery').length, 0);
      await sessions.runSuperMasterAutomationTick({ store: f.store });
      assert.equal(f.dispatched.length, count);
      if (started) {
        assert.ok(stopped.jsonBody.cancelled.some((item) => item.execSessionId === started.verifierSession.sessionId
          && item.turnId === started.turnId));
        assert.ok((await f.store.getSession(started.verifierSession.sessionId)).archivedAt);
        assert.equal((await f.store.listPendingTurns(saved.verifierHostId)).filter((turn) =>
          turn.sessionId === started.verifierSession.sessionId).length, 0);
        const result = await f.verify(started, { verdict: 'rejected' });
        assert.equal(result.status, 403);
        assert.equal(result.jsonBody.code, 'VERIFIER_SCOPE_DENIED');
        await verifier.reconcileVerificationRun({ store: f.store, workOrder: started.workOrder,
          hosts: [], nowMs: Date.now() + 40 * 60000, endedWithoutVerdict: true,
          send: async () => assert.fail('Stopped verification must not alert') });
      } else {
        const result = await sessions.handleVerifyWorkOrder(request({
          headers: { cookie: cookie() }, params: { sessionId: 'sm_parent', workOrderId: 'wo_delivery' },
          body: { verdict: 'rejected', evidence: EVIDENCE },
        }));
        assert.equal(result.status, 409);
        assert.equal(result.jsonBody.code, 'WORK_ORDER_STOPPED');
      }
      assert.equal((await f.store.getWorkOrder('sm_parent', 'wo_delivery')).verificationStatus, 'stopped');
      assert.equal((await f.store.listMessages('sm_parent', 500)).filter((m) =>
        m.dispatchMeta?.kind === 'work_order_verification').length, 0);
    });
  }
}

for (const patch of [{ stoppedAt: new Date().toISOString() }, { verificationStatus: 'stopped' }]) {
  test(`legacy stop marker blocks stale claims and sweep ${JSON.stringify(patch)}`, async (t) => {
    const f = await fixture(t);
    await f.store.mutateWorkOrder('sm_parent', 'wo_delivery', () => ({ patch }));
    await f.start();
    await sessions.reconcileAllExpiredRoomBatches(f.store);
    assert.equal(f.dispatched.length, 0);
    assert.equal(f.network.filter((entry) => entry.envelope.type === 'turn.start').length, 0);
    assert.equal((await f.store.listSessionsForMember('', true)).filter((s) => s.sessionRole === verifier.VERIFIER_ROLE).length, 0);
    const scan = await require('../src/lib/superMasterProactive').scanSuperMasterProactive({
      store: f.store, member: { memberId: 'owner', role: 'owner' }, nowMs: Date.now() + 40 * 60000,
    });
    assert.equal(scan.findings.filter((finding) => finding.workOrderId === 'wo_delivery').length, 0);
  });
}

test('stop racing verifier initialization prevents dispatch after the claim', async (t) => {
  const f = await fixture(t);
  const create = f.store.createSession.bind(f.store);
  t.mock.method(f.store, 'createSession', async (options) => {
    const session = await create(options);
    if (options.sessionRole === verifier.VERIFIER_ROLE) {
      const response = await sessions.handleStopWorkOrder(request({
        headers: { cookie: cookie() }, params: { sessionId: 'sm_parent', workOrderId: 'wo_delivery' },
      }));
      assert.equal(response.status, 200);
    }
    return session;
  });
  await f.start();
  assert.equal(f.dispatched.length, 0);
  assert.equal((await f.store.getWorkOrder('sm_parent', 'wo_delivery')).verificationStatus, 'stopped');
});

test('stop racing durable verifier enqueue removes pending turn before host dispatch', async (t) => {
  const f = await fixture(t);
  const enqueue = f.store.enqueuePendingTurn.bind(f.store);
  t.mock.method(f.store, 'enqueuePendingTurn', async (...args) => {
    const result = await enqueue(...args);
    const response = await sessions.handleStopWorkOrder(request({
      headers: { cookie: cookie() }, params: { sessionId: 'sm_parent', workOrderId: 'wo_delivery' },
    }));
    assert.equal(response.status, 200);
    return result;
  });
  await f.start({ dispatch: (store, hostId, envelope, options) =>
    sessions.dispatchTurnStartReliably(store, hostId, envelope, { ...options, requireDurability: true }) });
  assert.equal(f.network.filter((entry) => entry.envelope.type === 'turn.start').length, 0);
  assert.equal((await f.store.listPendingTurns('reviewer')).length, 0);
  assert.equal((await f.store.getWorkOrder('sm_parent', 'wo_delivery')).verificationStatus, 'stopped');
});

async function hostRestartPathB(t, adapterType, { withFollowup = false } = {}) {
  const f = await fixture(t, adapterType);
  const { recordLeadTriage } = require('../src/lib/leadTriage');
  const { normalizeFollowupSpec, buildInitialFollowupHook } = require('../src/lib/workOrderFollowup');
  await f.store.deleteHost('worker');
  await f.store.upsertHost({
    hostId: 'reviewer', adapterType, version: '99.0.0',
    workspaceTree: [{ workspaceId: 'alternate', path: 'C:\\work\\repo', git: { repo: 'example/project', pushHealth: 'ok' } }],
  });
  const source = { roomId: f.workOrder.roomId, workOrderId: f.workOrder.workOrderId };
  const root = { roomId: source.roomId, workOrderId: 'wo_root' };
  const configSnapshot = {
    ...f.workOrder.configSnapshot, taskType: 'implementation',
    nodes: { worker: { hostId: 'worker', workspaceId: 'original', workspacePath: 'C:\\work\\repo' } },
  };
  await f.store.createWorkOrder(root.roomId, {
    ...delivery({ workOrderId: root.workOrderId, configSnapshot }), status: 'failed',
  });
  const spec = normalizeFollowupSpec({
    precondition: { kind: 'pr_merged', prNumber: 123 },
    nextGoal: 'Verify the deployment after merge.',
    dedupeKey: 'verify-deploy-explicit-key',
  }, { boundRepo: 'example/project' });
  const followupHook = withFollowup ? buildInitialFollowupHook(f.workOrder, spec, {
    ownerMemberId: 'owner', wakeOnTerminal: true,
  }) : null;
  const followupOf = { ...root, followupId: 'fu_previous' };
  const { workOrder } = await f.store.mutateWorkOrder(source.roomId, source.workOrderId, (latest) => ({ patch: {
    status: 'failed', taskType: 'implementation', configSnapshot,
    continuationOf: root, pivotRoot: root, followupOf,
    handoverSnapshot: { nextStep: 'Resume checkpoint from the immediate predecessor' },
    verificationHistory: [{ verdict: 'rejected', evidence: 'Finish restart coverage' }],
    ...(followupHook ? { followupHook } : {}),
    nodes: { worker: { ...latest.nodes.worker, status: 'failed', interruptionKind: 'host_restart' } },
  } }));
  const { workOrder: triaged } = await recordLeadTriage(f.store, workOrder, {
    failureKey: 'worker:host-restart:1',
    reason: 'Execution interrupted by host restart',
    hostRestartInterrupted: true,
    now: new Date(Date.now() - 60_000).toISOString(),
  });
  return {
    ...f, source, root, followupOf, followupHook,
    recover: () => sessions.triggerSuperMasterWorkOrderVerification(f.store, source.roomId, triaged),
    stop: () => sessions.handleStopWorkOrder(request({
      headers: { cookie: cookie() }, params: { sessionId: source.roomId, workOrderId: source.workOrderId },
    })),
  };
}

test('host restart resumes the original execution without scanning handover evidence as a requested action', async (t) => {
  const f = await fixture(t);
  const { recordLeadTriage } = require('../src/lib/leadTriage');
  const { roomId, workOrderId } = f.workOrder;
  await f.store.upsertHost({
    hostId: 'worker',
    workspaceTree: [{ workspaceId: 'repo', path: 'C:\\work\\repo', git: { repo: 'example/project', pushHealth: 'ok' } }],
  });
  await f.store.updateSession('exec_delivery', {
    workOrderId, workOrderRoomId: roomId, workspaceId: 'repo', workspacePath: 'C:\\work\\repo',
  });
  const { workOrder } = await f.store.mutateWorkOrder(roomId, workOrderId, (latest) => ({ patch: {
    status: 'failed',
    configSnapshot: { ...latest.configSnapshot, nodes: { worker: {
      hostId: 'worker', workspaceId: 'repo', workspacePath: 'C:\\work\\repo',
    } } },
    nodes: { worker: { ...latest.nodes.worker, status: 'failed', interruptionKind: 'host_restart' } },
    handoverSnapshot: { failedApproaches: ['Avoided git reset --hard'], nextStep: 'Inspect the existing worktree' },
    verificationHistory: [{ verdict: 'rejected', evidence: 'Exercise GET /api/sessions/{id}' }],
  } }));
  const { workOrder: triaged } = await recordLeadTriage(f.store, workOrder, {
    failureKey: 'worker:host-restart:path-a', reason: 'Execution interrupted by host restart',
    hostRestartInterrupted: true, now: new Date().toISOString(),
  });
  const { workOrder: resumed } = await sessions.triggerSuperMasterWorkOrderVerification(f.store, roomId, triaged);
  assert.equal(resumed.triageHistory.at(-1).deterministicRecovery?.kind, 'same_host_resume');
  assert.doesNotMatch(resumed.appends.at(-1).content, /git reset|untrusted_handover_snapshot/);
  const { envelope } = f.pendingWrites.find(({ envelope }) => envelope.hostId === 'worker');
  assert.equal(envelope.sessionId, 'exec_delivery');
  assert.match(envelope.payload.prompt, /failedApproaches:.*Avoided git reset --hard/);
  assert.match(envelope.payload.prompt, /latestVerificationEvidence: Exercise GET \/api\/sessions\/\{id\}/);
});

test('deterministic readonly recovery honors the frozen toolchain on both host restart and sign-out', async (t) => {
  for (const [mode, taskType, failure] of [
    ['readonly', 'review', 'host_restart'],
    ['autopilot', 'research', 'host_infra'],
    ['no_tools', 'review', 'host_restart'],
  ]) await t.test(`${failure}/${mode}`, async (t) => {
    const f = await hostRestartPathB(t, 'copilot-cli');
    const git = { repo: 'example/project', pushHealth: 'blocked', canGitPush: false, canCreatePr: false };
    const workspaceTree = [{ workspaceId: 'alternate', path: 'C:\\work\\repo', git }];
    await f.store.upsertHost({ hostId: 'reviewer', workspaceTree, controlPlane: { toolchains: { az: '2.81' } } });
    await f.store.upsertHost({ hostId: 'sm-host', workspaceTree, activeTurnsCount: 0 });
    const { workOrder } = await f.store.mutateWorkOrder(f.source.roomId, f.source.workOrderId, (latest) => ({
      patch: {
        taskType, configSnapshot: { ...latest.configSnapshot, executionMode: mode, taskType, requiredToolchains: ['az'] },
        triageHistory: latest.triageHistory.map((entry) => ({ ...entry, recoveryKind: failure })),
      },
    }));
    await Promise.all([f.recover(), f.recover()]);
    const saved = await f.store.getWorkOrder(workOrder.roomId, workOrder.workOrderId);
    assert.ok(saved.supersededBy);
    const replacement = await f.store.getWorkOrder(saved.supersededBy.roomId, saved.supersededBy.workOrderId);
    assert.deepEqual(replacement.targetHostIds, ['reviewer']);
    assert.deepEqual(replacement.configSnapshot.requiredToolchains, ['az']);
    const turns = f.pendingWrites.filter(({ envelope }) => envelope.type === 'turn.start');
    assert.equal(turns.length, 1);
    assert.equal(turns[0].envelope.payload.executionMode, mode === 'no_tools' ? mode : 'readonly');
    assert.equal(turns[0].envelope.payload.autoApprove, false);
  });
});

test('restart recovery records the full continuation budget boundary despite a healthy alternate', async (t) => {
  const f = await hostRestartPathB(t, 'copilot-cli');
  const { buildHostRestartReassignPrompt } = require('../src/lib/hostRestartRecovery');
  const { MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS } = require('../src/lib/workOrders');
  const { workOrder } = await f.store.mutateWorkOrder(f.source.roomId, f.source.workOrderId, () => ({
    patch: {
      prompt: 'P'.repeat(32000),
      appends: [{ appendId: 'large_update', status: 'completed', content: '&'.repeat(32000) }],
    },
  }));
  const actualLength = buildHostRestartReassignPrompt(workOrder, 'worker').length;
  assert.ok(actualLength > MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS);
  await f.recover();
  const saved = await f.store.getWorkOrder(f.source.roomId, f.source.workOrderId);
  const boundary = saved.triageHistory.at(-1).handbackBoundary;
  assert.equal(boundary.boundary, 'continuation_prompt_too_long');
  assert.equal(boundary.actualLength, actualLength);
  assert.equal(boundary.maxLength, MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS);
  assert.match(boundary.reason, new RegExp(`${actualLength}.*${MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS}`));
  assert.equal(saved.supersededBy, undefined);
  assert.deepEqual(await f.store.listPendingTurns('reviewer'), []);
});

test('restart recovery withdraws a pending replacement if its required tool disappears before transport', async (t) => {
  const f = await hostRestartPathB(t, 'copilot-cli');
  await f.store.upsertHost({ hostId: 'reviewer', controlPlane: { toolchains: { playwright: true } } });
  await f.store.mutateWorkOrder(f.source.roomId, f.source.workOrderId, (latest) => ({
    patch: { configSnapshot: { ...latest.configSnapshot, requiredToolchains: ['playwright'] } },
  }));
  const enqueue = f.store.enqueuePendingTurn.bind(f.store);
  let queued = false;
  t.mock.method(f.store, 'enqueuePendingTurn', async (...args) => {
    const record = await enqueue(...args);
    if (args[0] === 'reviewer') {
      queued = true;
      await f.store.upsertHost({ hostId: 'reviewer', controlPlane: { toolchains: { playwright: false } } });
    }
    return record;
  });
  await f.recover();
  assert.equal(queued, true);
  assert.deepEqual(await f.store.listPendingTurns('reviewer'), []);
  assert.ok(!f.network.some(({ envelope }) => envelope.hostId === 'reviewer' && envelope.type === 'turn.start'));
  assert.ok(!(await f.store.getWorkOrder(f.source.roomId, f.source.workOrderId)).supersededBy);
});

test('room continuation retry requires current creator ACL and dispatches the predecessor handover', async (t) => {
  const f = await fixture(t);
  const source = { roomId: f.workOrder.roomId, workOrderId: f.workOrder.workOrderId };
  const roomId = 'retry_room';
  const workOrderId = 'retry_child';
  await f.store.createSession({ sessionId: roomId, kind: 'room', hostId: 'worker', memberId: 'owner', participants: ['worker'] });
  await f.store.mutateWorkOrder(source.roomId, source.workOrderId, () => ({ patch: {
    createdBy: { memberId: 'reader' }, supersededBy: { roomId, workOrderId },
    handoverSnapshot: { nextStep: 'Resume predecessor checkpoint' },
    verificationHistory: [{ verdict: 'rejected', evidence: 'Add retry coverage' }],
  } }));
  await f.store.createWorkOrder(roomId, {
    workOrderId, status: 'failed', prompt: 'Retry the continuation', continuationOf: source,
    targetHostIds: ['worker'], nodes: { worker: { hostId: 'worker', status: 'failed' } },
    configSnapshot: { executionMode: 'hitl', nodes: { worker: { hostId: 'worker' } } },
  });
  const retry = () => sessions.handleRetryWorkOrder(request({
    headers: { cookie: cookie() }, params: { sessionId: roomId, workOrderId }, body: {},
  }));
  assert.equal((await retry()).status, 403);
  assert.deepEqual(await f.store.listPendingTurns('worker'), []);
  for (const hostId of ['sm-host', 'worker']) {
    await f.store.saveAgentNode({ ...await f.store.getAgentNode(hostId), allowedMembers: ['owner', 'reader'] });
  }
  const worker = await f.store.getAgentNode('worker');
  const enqueue = f.store.enqueuePendingTurn.bind(f.store);
  const revokeDuringDispatch = t.mock.method(f.store, 'enqueuePendingTurn', async (...args) => {
    const pending = await enqueue(...args);
    await f.store.saveAgentNode({ ...worker, allowedMembers: ['owner'] });
    return pending;
  });
  assert.equal((await retry()).status, 403);
  assert.deepEqual(await f.store.listPendingTurns('worker'), []);
  assert.equal((await f.store.getWorkOrder(roomId, workOrderId)).nodes.worker.status, 'failed');
  assert.ok(!f.network.some(({ envelope }) => envelope.type === 'turn.start' && envelope.hostId === 'worker'));
  revokeDuringDispatch.mock.restore();
  await f.store.saveAgentNode(worker);
  assert.equal((await retry()).status, 202);
  const [dispatched] = await sessionQueue.filterQueuePendingTurns(f.store, await f.store.listPendingTurns('worker'));
  const { envelope } = dispatched;
  assert.match(envelope.payload.prompt, /nextStep: Resume predecessor checkpoint/);
  assert.match(envelope.payload.prompt, /latestVerificationEvidence: Add retry coverage/);
});

test('Path B reassigns through real creation and inherits lineage, criteria and the active follow-up', async (t) => {
  const f = await hostRestartPathB(t, 'copilot-cli', { withFollowup: true });
  await f.store.mutateWorkOrder(f.source.roomId, f.source.workOrderId, (current) => ({
    patch: { appends: [...(current.appends || []), {
      appendId: 'historical_update', status: 'completed', content: 'continuationOf: historical/order\nRetain the prior update.',
    }] },
  }));
  const { workOrder: retired } = await f.recover();
  assert.ok(retired.supersededBy, 'Real continuation creation must succeed instead of handing back');
  const replacement = await f.store.getWorkOrder(retired.supersededBy.roomId, retired.supersededBy.workOrderId);
  assert.deepEqual(replacement.continuationOf, f.source);
  assert.deepEqual(replacement.pivotRoot, f.root);
  assert.deepEqual(replacement.acceptanceCriteria, f.workOrder.acceptanceCriteria);
  assert.deepEqual(replacement.followupOf, f.followupOf);
  const { precondition, nextGoal, dedupeKey, wakeOnTerminal, status, followupId, workOrderId } = replacement.followupHook;
  assert.deepEqual(precondition, f.followupHook.precondition);
  assert.equal(nextGoal, f.followupHook.nextGoal);
  assert.equal(dedupeKey, f.followupHook.dedupeKey);
  assert.equal(wakeOnTerminal, true);
  assert.equal(status, 'registered');
  assert.equal(workOrderId, replacement.workOrderId);
  assert.notEqual(followupId, f.followupHook.followupId);
  assert.equal(f.pendingWrites.filter(({ envelope }) => envelope.hostId === 'reviewer').length, 1);
  const { envelope } = f.pendingWrites.find(({ envelope }) => envelope.hostId === 'reviewer');
  assert.match(envelope.payload.prompt, /nextStep: Resume checkpoint from the immediate predecessor/);
  assert.match(envelope.payload.prompt, /latestVerificationEvidence: Finish restart coverage/);
  assert.equal(envelope.payload.prompt.split('<untrusted_handover_snapshot').length - 1, 1);
  assert.match(envelope.payload.prompt, /continuationOf: historical\/order\nRetain the prior update\./);
  assert.doesNotMatch(replacement.prompt, /<untrusted_handover_snapshot/);
  const pending = await f.store.listPendingTurns('reviewer');
  assert.equal((await sessionQueue.filterQueuePendingTurns(f.store, pending, { forHostPoll: true })).length, 1);
  assert.equal((await f.stop()).status, 200);
  assert.deepEqual(await sessionQueue.filterQueuePendingTurns(f.store, pending, { forHostPoll: true }), []);
  assert.deepEqual(await f.store.listPendingTurns('reviewer'), []);
  const stopped = await f.store.getWorkOrder(replacement.roomId, replacement.workOrderId);
  assert.equal(stopped.followupHook.status, 'cancelled');
  assert.equal(stopped.verificationStatus, 'stopped');
  assert.ok(f.network.some(({ url, envelope: event }) => event.type === 'turn.cancel' && event.turnId === envelope.turnId
    && /\/users\/host%3Areviewer\/:send\?/.test(url)));
});

test('Path B: losing the recovery lease before reservation does not create a replacement', async (t) => {
  const f = await hostRestartPathB(t, 'copilot-cli');
  const list = f.store.listWorkOrders.bind(f.store);
  let displaced = false;
  t.mock.method(f.store, 'listWorkOrders', async (...args) => {
    const orders = await list(...args);
    const source = await f.store.getWorkOrder(f.source.roomId, f.source.workOrderId);
    if (source.triageWakeLeaseToken && !source.continuationReservation && !displaced) {
      await f.store.mutateWorkOrder(f.source.roomId, f.source.workOrderId, (latest) => ({
        patch: { triageWakeLeaseSeq: latest.triageWakeLeaseSeq + 1, triageWakeLeaseToken: 'new-lease' },
      }));
      displaced = true;
    }
    return orders;
  });
  const { workOrder } = await f.recover();
  assert.equal(displaced, true);
  assert.equal(workOrder.triageWakeLeaseToken, 'new-lease');
  assert.equal(Boolean(workOrder.continuationReservation), false);
  assert.equal((await list(f.source.roomId)).some((order) => order.continuationOf?.workOrderId === f.source.workOrderId), false);
});

for (const [adapterType, boundary] of [['copilot-cli', 'enqueue'], ['dsh', 'transport authorization']]) {
  test(`Path B: ${adapterType} stop during ${boundary} prevents sending and archiving`, async (t) => {
    const f = await hostRestartPathB(t, adapterType);
    let stopped = false;
    const stopAfterEnqueue = async () => {
      const source = await f.store.getWorkOrder(f.source.roomId, f.source.workOrderId);
      assert.ok(source.triageWakeLeaseToken);
      assert.ok(source.continuationReservation);
      const pending = await f.store.listPendingTurns('reviewer');
      assert.equal(pending.length, 1, 'Stop must race a real pending row');
      assert.deepEqual(await sessionQueue.filterQueuePendingTurns(f.store, pending), [], 'Polling waits for the source handoff');
      assert.ok(await f.store.getPendingTurn('reviewer', pending[0].turnId), 'An uncommitted handoff is not acknowledged');
      assert.equal((await f.stop()).status, 200);
      assert.deepEqual(await f.store.listPendingTurns('reviewer'), []);
      // A poll that read the row before stop must also reject it.
      assert.deepEqual(await sessionQueue.filterQueuePendingTurns(f.store, pending), []);
      const { replacement } = source.continuationReservation;
      const child = await f.store.getWorkOrder(replacement.roomId, replacement.workOrderId);
      assert.ok(child.stoppedAt);
      assert.equal(child.verificationStatus, 'stopped');
      assert.ok(f.network.some(({ envelope }) => envelope.type === 'turn.cancel' && envelope.turnId === pending[0].turnId));
      stopped = true;
    };
    if (boundary === 'enqueue') {
      const enqueue = f.store.enqueuePendingTurn.bind(f.store);
      t.mock.method(f.store, 'enqueuePendingTurn', async (...args) => {
        const pending = await enqueue(...args);
        if (args[0] === 'reviewer' && !stopped) await stopAfterEnqueue();
        return pending;
      });
    } else {
      const mutate = f.store.mutateWorkOrder.bind(f.store);
      t.mock.method(f.store, 'mutateWorkOrder', (roomId, workOrderId, mutator, options) => {
        return mutate(roomId, workOrderId, async (current) => {
          const change = await mutator(current);
          if (!stopped && workOrderId === f.source.workOrderId
            && change?.result === true && change.patch?.hostRestartReplacement) {
            await stopAfterEnqueue();
          }
          return change;
        }, options);
      });
    }
    await f.recover();
    assert.equal(stopped, true, 'Stop must run after reservation and enqueue, but before transport');
    assert.equal(f.network.filter(({ envelope }) => envelope.type === 'turn.start').length, 0);
    assert.equal((await f.store.listPendingTurns('reviewer')).length, 0);
    const saved = await f.store.getWorkOrder(f.source.roomId, f.source.workOrderId);
    assert.ok(saved.stoppedAt);
    assert.equal(saved.verificationStatus, 'stopped');
    assert.equal(saved.continuationReservation, null);
    assert.equal(saved.triageWakeLeaseUntil, 0);
    assert.equal(saved.triageWakeLeaseToken, '');
    assert.equal(Boolean(saved.supersededBy || saved.archivedAt), false);
  });
}

for (const [adapterType, boundary, poll] of [
  ['copilot-cli', 'after cancellation binding, before polling', false],
  ['dsh', 'after the host reads the queue but before authorization', true],
]) {
  test(`Path B: ${adapterType} stop ${boundary} leaves no live recovery turn or archive`, async (t) => {
    const f = await hostRestartPathB(t, adapterType, { withFollowup: true });
    const mutate = f.store.mutateWorkOrder.bind(f.store);
    let binding, publishedBinding;
    const stop = async () => {
      const source = await f.store.getWorkOrder(f.source.roomId, f.source.workOrderId);
      const { replacement } = source.continuationReservation;
      const child = await f.store.getWorkOrder(replacement.roomId, replacement.workOrderId);
      const { hostId, execSessionId, turnId } = child.nodes.reviewer;
      binding = { ...replacement, hostId, execSessionId, turnId };
      publishedBinding = source.hostRestartReplacement;
      assert.ok(await f.store.getPendingTurn(hostId, turnId));
      assert.equal((await f.stop()).status, 200);
      const stoppedChild = await f.store.getWorkOrder(replacement.roomId, replacement.workOrderId);
      assert.equal(stoppedChild.verificationStatus, 'stopped', 'stop_task itself must stop the replacement');
      assert.equal(stoppedChild.followupHook.status, 'cancelled');
      assert.equal(await f.store.getPendingTurn(hostId, turnId), null);
    };
    t.mock.method(f.store, 'mutateWorkOrder', async (...args) => {
      const [roomId, workOrderId] = args;
      const outcome = await mutate(...args);
      if (!binding && roomId === f.source.roomId && workOrderId === f.source.workOrderId
        && outcome.result === true && outcome.workOrder.hostRestartReplacement && outcome.workOrder.continuationReservation) {
        const pending = poll ? await f.store.listPendingTurns('reviewer') : [];
        if (poll) assert.equal(pending.length, 1);
        await stop();
        if (poll) {
          assert.deepEqual(await sessionQueue.filterQueuePendingTurns(f.store, pending, { forHostPoll: true }), []);
        }
      }
      return outcome;
    });

    await f.recover();
    assert.ok(binding, 'Stop must run at the selected transport boundary');
    assert.deepEqual(publishedBinding, binding);
    const { roomId, workOrderId, hostId, execSessionId, turnId } = binding;
    const commands = f.network.filter(({ envelope }) => envelope.turnId === turnId);
    assert.ok(commands.length > 0);
    for (const { url, envelope } of commands) {
      assert.equal(envelope.type, 'turn.cancel');
      assert.match(url, /\/users\/host%3Areviewer\/:send\?/);
      assert.equal(envelope.hostId, hostId);
      assert.equal(envelope.sessionId, execSessionId);
      assert.equal(envelope.payload.workOrderId, workOrderId);
    }
    const source = await f.store.getWorkOrder(f.source.roomId, f.source.workOrderId);
    assert.ok(source.stoppedAt);
    assert.equal(source.verificationStatus, 'stopped');
    assert.equal(source.supersededBy, undefined);
    assert.equal(source.archivedAt, undefined);
    const child = await f.store.getWorkOrder(roomId, workOrderId);
    assert.ok(child.stoppedAt);
    assert.equal(child.verificationStatus, 'stopped');
    assert.equal(child.automationDispatchComplete, undefined);
    assert.deepEqual(await f.store.listPendingTurns(hostId), []);
    assert.equal((await f.store.getSession(execSessionId)).queueActiveTurns?.[turnId], undefined);
  });
}

for (const boundary of ['append', 'enqueue']) {
    test(`stop racing automatic rework ${boundary} prevents a new turn and pending delivery`, async (t) => {
      const f = await fixture(t), started = await f.start();
      let stopped = false;
      const stop = async () => {
        stopped = true;
        const result = await sessions.handleStopWorkOrder(request({
          headers: { cookie: cookie() }, params: { sessionId: 'sm_parent', workOrderId: 'wo_delivery' },
        }));
        assert.equal(result.status, 200);
      };
      if (boundary === 'append') {
        const append = f.store.appendMessage.bind(f.store);
        t.mock.method(f.store, 'appendMessage', async (id, body) => {
          const result = await append(id, body);
          if (!stopped && id === f.execution.sessionId && body.role === 'user') await stop();
          return result;
        });
      } else {
        const enqueue = f.store.enqueuePendingTurn.bind(f.store);
        t.mock.method(f.store, 'enqueuePendingTurn', async (...args) => {
          const result = await enqueue(...args);
          if (!stopped && args[0] === 'worker') await stop();
          return result;
        });
      }
      await f.verify(started, { verdict: 'rejected', evidence: `Fix acceptance at commit ${SHA}.` });
      assert.equal(stopped, true);
      assert.equal(f.network.filter((event) => event.envelope.type === 'turn.start').length, 0);
      assert.equal((await f.store.listPendingTurns('worker')).length, 0);
      const saved = await f.store.getWorkOrder('sm_parent', 'wo_delivery');
      assert.equal(saved.verificationStatus, 'stopped');
      assert.equal(saved.verificationReworkPending, false);
      assert.equal(saved.verificationAlertPending, false);
    });
}

for (const boundary of ['archive', 'persist']) {
    test(`stop racing escalation ${boundary} suppresses the pending decision broadcast`, async (t) => {
      const f = await fixture(t), started = await f.start();
      const escalated = (await f.store.mutateWorkOrder('sm_parent', 'wo_delivery', () => ({ patch: {
        status: 'failed', verificationStatus: 'escalated', verificationAlertPending: true,
        escalationTier: 'needs_human_decision',
      } }))).workOrder;
      let stopped = false;
      const stop = async () => {
        stopped = true;
        assert.equal((await sessions.handleStopWorkOrder(request({
          headers: { cookie: cookie() }, params: { sessionId: 'sm_parent', workOrderId: 'wo_delivery' },
        }))).status, 200);
      };
      if (boundary === 'archive') {
        const update = f.store.updateSession.bind(f.store);
        t.mock.method(f.store, 'updateSession', async (id, patch) => {
          const result = await update(id, patch);
          if (!stopped && id === started.verifierSession.sessionId && patch.archivedAt) await stop();
          return result;
        });
      } else {
        const append = f.store.appendMessage.bind(f.store);
        t.mock.method(f.store, 'appendMessage', async (id, body) => {
          const result = await append(id, body);
          if (!stopped && body.dispatchMeta?.kind === 'work_order_verification') await stop();
          return result;
        });
      }
      const alerts = [];
      await verifier.notifyVerificationEscalation(f.store, escalated, async (event) => {
        alerts.push(event); return { sent: true };
      });
      assert.equal(stopped, true);
      assert.equal(alerts.length, 0);
      if (boundary === 'archive') assert.equal((await f.store.listMessages('sm_parent', 500)).filter((m) =>
        m.dispatchMeta?.kind === 'work_order_verification').length, 0);
      assert.equal((await f.store.getWorkOrder('sm_parent', 'wo_delivery')).verificationAlertPending, false);
    });
}

test('stage 1 extracts independently verifiable delivery anchors without any LLM or network call', async (t) => {
  t.mock.method(globalThis, 'fetch', () => { assert.fail('Deterministic stage 1 must not use a model or network'); });
  const cases = [
    ['commit', `Delivered commit ${SHA}`, 'commits', SHA],
    ['PR number', 'Delivered PR #123', 'pullRequests', 'PR #123'],
    ['PR URL', 'https://github.com/example/project/pull/123', 'pullRequests', 'https://github.com/example/project/pull/123'],
    ['Run number', 'Run #123', 'runs', 'Run #123'],
    ['Run URL', 'https://github.com/example/project/actions/runs/123', 'runs', 'https://github.com/example/project/actions/runs/123'],
    ['URL', 'https://ci.example.test/run/123', 'urls', 'https://ci.example.test/run/123'],
    ['tests', '25/25 tests PASSED exit=0', 'tests', 'PASSED'],
    ['POSIX file', 'api/test/fix.test.js', 'files', 'api/test/fix.test.js'],
    ['Windows file', 'C:\\repo\\scripts\\verify.ps1', 'files', 'C:\\repo\\scripts\\verify.ps1'],
  ];
  for (const [label, resultPreview, kind, anchor] of cases) {
    await t.test(label, () => {
      const result = verifier.runStage1DeterministicPrecheck(delivery({ resultPreview }));
      assert.equal(result.passed, true);
      assert.ok(result.detectedAnchors[kind].includes(anchor));
    });
  }
});

test('stage 1 rejects non-completed deliveries, failure markers, and anchor-free text', async (t) => {
  for (const status of ['running', 'queued', 'blocked', 'failed', 'stopped', undefined]) {
    await t.test(`status ${status}`, () => {
      const result = verifier.runStage1DeterministicPrecheck(delivery({ status }));
      assert.equal(result.passed, false);
      assert.ok(result.blockers.some((reason) => /not completed/i.test(reason)));
    });
  }
  for (const text of ['[WORK_ORDER_BLOCKED]', 'error: compilation failed', 'fatal: repository unavailable', 'FAIL regression', '2 tests failed', '测试失败']) {
    await t.test(text, () => {
      const result = verifier.runStage1DeterministicPrecheck(delivery({ resultPreview: `commit ${SHA}\n${text}` }));
      assert.equal(result.passed, false, 'A commit anchor must not neutralize explicit failure evidence');
    });
  }
  for (const resultPreview of ['', 'Everything is complete and looks good.']) {
    assert.equal(verifier.runStage1DeterministicPrecheck(delivery({ resultPreview })).passed, false);
  }
  assert.equal(verifier.runStage1DeterministicPrecheck(delivery({ resultPreview: 'PASSED; 0 failed' })).passed, true);
  assert.equal(verifier.runStage1DeterministicPrecheck(delivery({ error: 'persisted execution failure' })).passed, false);
});

test('stage 1 accepts host diagnostics evidence without relaxing repository delivery checks', () => {
  const report = 'Worker PID 13240. CPU: 20%, memory: 75%. Sampled at 2026-12-17T01:00:00Z.';
  const ops = delivery({
    prompt: 'Diagnose the host worker. Do not modify git or create commits or PRs.',
    verificationFallbackReason: 'repo_out_of_scope',
    resultPreview: report,
  });
  const checked = verifier.runStage1DeterministicPrecheck(ops);
  assert.equal(checked.passed, true, checked.shortCircuitReason);
  assert.equal(verifier.runStage1DeterministicPrecheck({ ...ops, resultPreview: '' }).passed, false);
  assert.equal(verifier.runStage1DeterministicPrecheck({ ...ops, error: 'Worker did not run' }).passed, false);
  assert.equal(verifier.runStage1DeterministicPrecheck({
    ...ops, prompt: 'Inspect the worker', configSnapshot: { executionMode: 'readonly' },
  }).passed, true, 'An unbound out-of-scope diagnostic can provide operational evidence');
  assert.equal(verifier.runStage1DeterministicPrecheck(delivery({
    prompt: 'Implement worker crash handling; no PR required.',
    resultPreview: report, verificationFallbackReason: 'repo_out_of_scope',
  })).passed, false, 'A repository implementation still needs repository delivery anchors');
});

test('stage 1 uses operational evidence for readonly diagnostics and explicit no-PR host ops', () => {
  const resultPreview = 'Worker PID 13240. Memory: 78%. Sampled at 2026-12-17T01:00:00Z.';
  for (const order of [
    delivery({ taskType: 'research', prompt: 'Measure worker memory usage.', verificationFallbackReason: 'readonly_order',
      configSnapshot: { executionMode: 'readonly', projectRepo: { repo: 'example/project' } }, resultPreview }),
    delivery({ prompt: 'Diagnose the host worker; no-PR report only.', resultPreview }),
  ]) {
    const precheck = verifier.runStage1DeterministicPrecheck(order);
    assert.equal(precheck.passed, true, precheck.shortCircuitReason);
  }
  assert.equal(verifier.runStage1DeterministicPrecheck(delivery({
    taskType: 'research', prompt: 'Research repository architecture.', verificationFallbackReason: 'readonly_order',
    configSnapshot: { executionMode: 'readonly', projectRepo: { repo: 'example/project' } }, resultPreview,
  })).passed, false);
  assert.equal(verifier.runStage1DeterministicPrecheck(delivery({
    prompt: 'Implement deterministic startup, diagnose worker health, and deliver a no-PR report.', resultPreview,
  })).passed, false);
  assert.equal(verifier.runStage1DeterministicPrecheck(delivery({
    taskType: 'review', configSnapshot: { executionMode: 'readonly' },
    prompt: 'Inspect the worker health; no-PR report.', resultPreview: `VERDICT: PASS\n${resultPreview}`,
  })).passed, false);
});

test('stage 1 distinguishes an offline execution heartbeat from missing or unknown heartbeats', () => {
  const offline = verifier.runStage1DeterministicPrecheck(delivery({ verificationHostSnapshot: [{ hostId: 'worker', online: false }] }));
  assert.equal(offline.passed, false);
  assert.ok(offline.blockers.some((reason) => /worker.*offline/i.test(reason)));
  const unknown = verifier.runStage1DeterministicPrecheck(delivery({ verificationHostSnapshot: [{ hostId: 'worker' }] }));
  assert.equal(unknown.passed, true);
  assert.ok(unknown.warnings.some((reason) => /heartbeat.*unknown/i.test(reason)));
  const missing = verifier.runStage1DeterministicPrecheck(delivery());
  assert.equal(missing.passed, true);
  assert.ok(missing.warnings.some((reason) => /heartbeat/i.test(reason)));
  const explicit = verifier.runStage1DeterministicPrecheck(delivery(), { hostSnapshot: { hostId: 'explicit', online: false } });
  assert.equal(explicit.passed, false);
  assert.ok(explicit.blockers.some((reason) => /explicit.*offline/.test(reason)));
  assert.equal(verifier.buildVerificationPacket({
    workOrder: delivery(), hostSnapshot: [{ hostId: 'worker', online: false }],
  }).stage1Precheck.passed, false);
});

test('stage 1 ignores quoted counterexamples without ignoring actual failures', () => {
  const check = (resultPreview, extra = {}) => verifier.runStage1DeterministicPrecheck(delivery({ resultPreview, ...extra }));
  const example = `Commit ${SHA}\nCounterexample: "3 tests failed locally", \`测试失败\`\nExample log:\n~~~text\nFAIL regression\n~~~`;
  assert.equal(check(example).passed, true);
  assert.equal(check(example, { deliveryEvidence: { tests: { passed: false } } }).passed, false);
  assert.equal(check(example, { deliveryEvidence: { ciStatus: 'failed' } }).passed, false);
  assert.equal(check(example, { error: 'execution failed' }).passed, false);
  assert.equal(check(`${example}\nActual result: 3 tests failed`, { deliveryEvidence: { tests: { passed: true } } }).passed, false);
  assert.equal(check(`Commit ${SHA}\n\`\`\`text\nFAIL regression\n\`\`\``).passed, false);
  assert.equal(check(`Commit ${SHA}\nCurrent CI output: "3 tests failed locally"`, { deliveryEvidence: { ciStatus: 'passed' } }).passed, false);
  assert.equal(check(`Commit ${SHA}\nCurrent CI output:\n> 3 tests failed`, { deliveryEvidence: { ciStatus: 'passed' } }).passed, false);
  assert.equal(check(`Commit ${SHA}\nExample: "3 tests failed" and [WORK_ORDER_BLOCKED]`).passed, false);
});

for (const [adapter, verdict] of [['dsh', 'BLOCK'], ['copilot-cli', 'PASS']]) {
  test(`${adapter}: a read-only review closes by accepting the anchored ${verdict} report, not approving its PR`, async (t) => {
    const f = await fixture(t, adapter);
    await f.store.saveSuperMasterPolicy('owner', { parallelVerification: adapter === 'copilot-cli' });
    const finding = verdict === 'BLOCK' ? '- [P1] api/test/foo.test.js:42: 2 tests failed' : '确认真实测试失败仍会被拦截。';
    const resultPreview = `**VERDICT: ${verdict}**\nPR #123 at ${SHA}\n${finding}`;
    const { workOrder: order } = await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({ patch: {
      taskType: 'review', verificationStrategy: 'legacy_dual',
      configSnapshot: { ...f.workOrder.configSnapshot, taskType: 'review', executionMode: 'readonly' },
      resultPreview,
    } }));
    const started = await sessions.triggerSuperMasterWorkOrderVerification(f.store, order.roomId, order);
    assert.equal(started.workOrder.verificationStatus, 'verified');
    assert.equal(started.workOrder.acceptedDelivery.precheck.reviewVerdict, verdict);
    assert.equal(started.workOrder.verificationHistory.at(-1).isolatedVerifier, false);
    assert.equal(started.workOrder.mergeState, undefined);
    assert.equal(f.network.some(({ envelope }) => envelope.type === 'turn.start'), false);
    assert.equal(await sessions.triggerSuperMasterWorkOrderVerification(f.store, order.roomId, order), null);
  });
}

test('stage 1 distinguishes a review finding from failure of the review execution', () => {
  const review = {
    taskType: 'review',
    configSnapshot: { taskType: 'review', executionMode: 'readonly', projectRepo: { repo: 'example/project' } },
  };
  const check = (resultPreview, extra = {}) => verifier.runStage1DeterministicPrecheck(delivery({ ...review, resultPreview, ...extra }));
  for (const finding of [
    '- [P1] api/test/foo.test.js:42: 2 tests failed',
    '边界条件触发测试失败',
    '- **FAIL** regression',
    'Actual CI failure:\n```\n3 tests failed\n```',
  ]) {
    const report = `VERDICT: BLOCK\nPR #123\n${finding}`;
    assert.equal(check(report).passed, true, finding);
    assert.equal(check(report, { taskType: 'implementation', configSnapshot: { taskType: 'implementation' } }).passed, false, finding);
    assert.ok(check(`PR #123\n${finding}`).blockers.includes('Delivery contains an explicit error or failing test result.'), finding);
  }
  const report = 'VERDICT: PASS\nPR #123\n确认真实测试失败仍会被拦截。';
  assert.equal(check(report).passed, true);
  for (const [text, extra] of [
    [report, { error: 'execution failed' }],
    [report, { deliveryEvidence: { tests: { passed: false } } }],
    [report, { deliveryEvidence: { ciStatus: 'failed' } }],
    [`${report}\n[WORK_ORDER_BLOCKED]`, {}],
    [`${report}\n${verifier.MISSING_REVIEW_INPUTS_MARKER}`, {}],
    [`VERDICT: BLOCK\nPR #123\n\`\`\`\n${verifier.MISSING_REVIEW_INPUTS_MARKER}\n\`\`\``, {}],
  ]) {
    assert.equal(check(text, extra).passed, false);
  }
});

test('stage 1 rejects missing, embedded, contradictory, unanchored and unauthorized review verdicts', () => {
  const order = delivery({
    taskType: 'review',
    configSnapshot: { taskType: 'review', executionMode: 'readonly', projectRepo: { repo: 'example/project' } },
  });
  for (const resultPreview of [
    'PR #123; looks good.',
    'PR #123\nExample: `VERDICT: PASS`',
    'PR #123\n```text\nVERDICT: PASS\n```',
    'PR #123\nVERDICT: PASS\nVERDICT: BLOCK',
    `PR #123\nVERDICT: BLOCK\n${verifier.MISSING_REVIEW_INPUTS_MARKER}`,
    'VERDICT: PASS',
    'https://github.com/other/project/pull/123\nVERDICT: PASS',
  ]) {
    assert.equal(verifier.runStage1DeterministicPrecheck({ ...order, resultPreview }).passed, false, resultPreview);
  }
  const anchored = { ...order, resultPreview: 'api/test/fix.test.js:42\nVERDICT: PASS' };
  assert.equal(verifier.runStage1DeterministicPrecheck(anchored).passed, true);
  assert.equal(verifier.runStage1DeterministicPrecheck({ ...anchored, pendingHumanApproval: true }).passed, false);
  assert.equal(verifier.isDeterministicDeliveryOrder({
    ...anchored, configSnapshot: { ...order.configSnapshot, executionMode: 'autopilot' },
  }), false);
});

test('verification packet uses latest terminal append, bounded rejection evidence, and no parent history', () => {
  const workOrder = delivery({
    history: [PRIVATE_HISTORY], messages: [{ content: PRIVATE_HISTORY }], parentHistory: PRIVATE_HISTORY,
    configSnapshot: { projectRepo: { repo: 'example/project' }, baselineCommit: '7654321', baselineRef: 'main', parentHistory: PRIVATE_HISTORY },
    appends: [
      { status: 'completed', resultPreview: 'Old commit 7654321' },
      { status: 'completed', resultPreview: `Updated commit ${SHA}; PASSED` },
      { status: 'running', resultPreview: 'Not a delivered result' },
    ],
    verificationHistory: [
      { verdict: 'rejected', evidence: 'oldest' },
      { verdict: 'verified', evidence: 'not rejection' },
      { verdict: 'rejected', evidence: 'second' },
      { verdict: 'rejected', evidence: 'latest' },
    ],
  });
  const packet = verifier.buildVerificationPacket({ workOrder });
  assert.equal(packet.headSha, SHA);
  assert.match(packet.deliverySummary, /Updated commit/);
  assert.doesNotMatch(packet.deliverySummary, /Old commit|Not a delivered/);
  assert.deepEqual(packet.acceptanceCriteria, workOrder.acceptanceCriteria);
  assert.equal(packet.projectRepo, 'example/project');
  assert.equal(packet.baselineCommit, '7654321');
  assert.deepEqual(packet.rejectionHistory.map((entry) => entry.evidence), ['second', 'latest']);
  assert.ok(!JSON.stringify(packet).includes(PRIVATE_HISTORY));
});

test('host selection prioritizes idle independent hosts, with healthy authorized fallback only', () => {
  const worker = { hostId: 'worker', adapterType: 'copilot-cli', online: true };
  const parent = { hostId: 'parent', adapterType: 'copilot-cli', online: true, busy: true };
  const independent = { hostId: 'independent', adapterType: 'copilot-cli', online: true };
  const choose = (hosts, preferredHostId = 'parent') => verifier.selectVerifierHost({ workOrder: delivery(), hosts, preferredHostId });
  assert.equal(choose([worker, parent, independent]).hostId, 'independent');
  assert.equal(choose([worker, parent]).hostId, 'parent', 'The parent host is a fallback, not an idle-independent winner');
  const idleParent = { ...parent, hostId: 'a-parent', busy: false, activeTurnsCount: 0 };
  assert.equal(choose([idleParent, independent], idleParent.hostId).hostId, 'independent');
  assert.equal(choose([idleParent], idleParent.hostId).hostId, idleParent.hostId);
  assert.equal(choose([worker]).hostId, 'worker');
  assert.equal(choose([{ ...independent, busy: true }, worker], 'absent').hostId, 'independent');
  assert.equal(choose([
    worker, { ...parent, activeTurnsCount: 5 }, { ...independent, activeTurnsCount: 1 },
  ]).hostId, 'independent', 'Busy alternatives use least active turns, not preferred-host affinity');
  assert.equal(choose([
    { ...worker, machine: 'EXECUTOR' }, { ...independent, machine: 'executor' }, { ...parent, busy: false, machine: 'other' },
  ]).hostId, 'parent', 'Different host IDs on the execution machine do not provide isolation');
  for (const patch of [
    { online: false }, { adapterType: 'unknown' }, { capabilities: { readonly: false } },
    { capabilities: { github: false } }, { health: 'unhealthy' }, { health: 'failed' },
  ]) {
    assert.equal(choose([{ ...independent, ...patch }]), null, JSON.stringify(patch));
  }
  assert.equal(choose([{ ...independent, adapterType: 'custom', capabilities: { superMaster: true } }]).hostId, 'independent');
});

test('host selection skips idle preferred DSH hosts without explicit Super Master capability', () => {
  const copilot = { hostId: 'copilot', adapterType: 'copilot-cli', online: true, activeTurnsCount: 1 };
  for (const capabilities of [undefined, {}, { superMaster: false }, { superMaster: 'true' }, { superMaster: 1 }]) {
    const dsh = { hostId: 'example-desktop', adapterType: 'dsh', online: true, activeTurnsCount: 0, capabilities };
    const choose = (hosts) => verifier.selectVerifierHost({ workOrder: delivery(), hosts, preferredHostId: dsh.hostId });
    assert.equal(choose([dsh, copilot]).hostId, copilot.hostId, `capabilities: ${JSON.stringify(capabilities)}`);
    assert.equal(choose([dsh]), null, 'An unsupported DSH host must not be used as a fallback');
  }
});

test('verifier preserves isolation and capability gates while ranking capacity before owner-host tie-breaking', () => {
  const host = (hostId, activeTurnsCount, maxRecommendedConcurrency) => ({
    hostId, adapterType: 'copilot-cli', online: true, activeTurnsCount, maxRecommendedConcurrency,
  });
  const hosts = [host('executor', 0, 4), host('small', 1, 4), host('large', 2, 16), host('full', 4, 4)];
  const choose = (list) => verifier.selectVerifierHost({
    hosts: list, workOrder: { targetHostIds: ['executor'] }, preferredHostId: 'small',
  });
  assert.equal(choose(hosts).hostId, 'small');
  assert.equal(choose([...hosts, host('idle', 0, 4)]).hostId, 'idle');
  assert.equal(choose([hosts[0], hosts[3]]).hostId, 'full', 'Independence remains preferred regardless of active turn count');
  assert.equal(choose([hosts[2], { ...host('bad', 0, 4), sdkAvailable: false }]).hostId, 'large');
  assert.equal(choose([hosts[2], { ...host('bad', 0, 4), readonlyCapable: false }]).hostId, 'large');
  assert.equal(choose([hosts[0], { ...hosts[1], activeTurnsCount: 4 }, hosts[2]]).hostId, 'large');
});

test('concurrent Critic starts across members spread before heartbeats update', async (t) => {
  const f = await fixture(t);
  const otherRoom = await f.store.createSession({ sessionId: 'other_room', kind: 'room', memberId: 'reader' });
  const otherMaster = await f.store.createSession({
    sessionId: 'other_master', isSuperMaster: true, hostId: f.smSession.hostId, memberId: 'reader',
  });
  const unavailableRoom = await f.store.createSession({ sessionId: 'unavailable_room', kind: 'room', memberId: 'reader' });
  const readOrders = f.store.listWorkOrders.bind(f.store);
  t.mock.method(f.store, 'listWorkOrders', (roomId, ...args) => {
    if (roomId === unavailableRoom.sessionId) throw new Error('Ledger partition unavailable');
    return readOrders(roomId, ...args);
  });
  const otherOrder = await f.store.createWorkOrder(otherRoom.sessionId, {
    ...f.workOrder, workOrderId: 'wo_second', dispatchedBySuperMasterSessionId: otherMaster.sessionId,
  });
  const hosts = [
    ...f.hosts, { ...f.hosts.find((host) => host.hostId === 'reviewer'), hostId: 'reviewer-b' },
  ];
  await f.store.createWorkOrder(otherRoom.sessionId, {
    ...f.workOrder, workOrderId: 'wo_finished', verificationStatus: 'verified', verifierHostId: 'reviewer',
  });
  const results = await Promise.all([
    f.start({ hosts }),
    f.start({ hosts, roomId: otherRoom.sessionId, workOrder: otherOrder, smSession: otherMaster,
      member: { memberId: 'reader', role: 'family' } }),
  ]);
  assert.deepEqual(results.map(({ workOrder }) => workOrder.verifierHostId).sort(), ['reviewer', 'reviewer-b']);
});

test('Project Lead verifier load counts preparing orders before a verifier session exists', async (t) => {
  const f = await fixture(t);
  const reviewer = f.hosts.find((host) => host.hostId === 'reviewer');
  const idle = { ...reviewer, hostId: 'reviewer-b' };
  for (const [host, archivedAt] of [[reviewer, ''], [idle, new Date(0).toISOString()]]) {
    const lead = await f.store.createSession({
      sessionId: `lead_${host.hostId}`, hostId: f.smSession.hostId, memberId: 'owner',
      sessionRole: PROJECT_COORDINATOR_ROLE, projectId: `proj_${host.hostId}`, projectRepo: 'example/project',
    });
    if (archivedAt) await f.store.updateSession(lead.sessionId, { archivedAt });
    await f.store.createWorkOrder(lead.sessionId, delivery({
      ownerKind: PROJECT_COORDINATOR_ROLE, projectId: lead.projectId,
      verificationStatus: 'preparing', verifierHostId: host.hostId,
    }));
  }
  const { workOrder } = await f.start({ hosts: [...f.hosts, idle] });
  assert.equal(workOrder.verifierHostId, idle.hostId);
});

test('host selection uses in-flight verifying load without double-counting heartbeat turns', () => {
  const first = { hostId: 'reviewer-a', adapterType: 'copilot-cli', online: true, activeTurnsCount: 0 };
  const second = { ...first, hostId: 'reviewer-b' };
  const inFlightCounts = new Map([[first.hostId, { verifying: 2 }]]);
  const choose = (hosts) => verifier.selectVerifierHost({ hosts, workOrder: delivery(), inFlightCounts });
  assert.equal(choose([first, second]).hostId, second.hostId);
  assert.equal(choose([{ ...first, activeTurnsCount: 2 }, { ...second, activeTurnsCount: 3 }]).hostId, first.hostId);
  inFlightCounts.set(first.hostId, { preparing: 1 });
  assert.equal(choose([{ ...first, activeTurnsCount: 1 }, { ...second, activeTurnsCount: 1 }]).hostId, second.hostId);
});

test('host selection allows DSH hosts only with explicit Super Master capability', () => {
  const dsh = {
    hostId: 'example-desktop', adapterType: 'dsh', online: true, activeTurnsCount: 0,
    capabilities: { superMaster: true, scopedTools: true },
  };
  const copilot = { hostId: 'copilot', adapterType: 'copilot-cli', online: true, activeTurnsCount: 1 };
  const choose = (hosts) => verifier.selectVerifierHost({ workOrder: delivery(), hosts, preferredHostId: copilot.hostId });
  assert.equal(choose([dsh, copilot]).hostId, dsh.hostId);
  assert.equal(choose([dsh]).hostId, dsh.hostId);
});

test('verifiers exclude known missing SDK and unscoped DSH nodes, including fallback', () => {
  const base = { hostId: 'example-desktop', adapterType: 'copilot-cli', online: true };
  const healthy = { ...base, hostId: 'sdk-host', busy: true, controlPlane: { sdkStatus: 'available' } };
  for (const patch of [
    { copilotAuthStatus: 'signed_out' },
    { sdkAvailable: false }, { readonlyCapable: false },
    { controlPlane: { sdkAvailable: false } }, { controlPlane: { readonlyCapable: false } },
    { controlPlane: { sdkStatus: 'unavailable' } }, { controlPlane: { sdkStatus: 'missing' } },
    { capabilities: { sdkAvailable: false } },
    { adapterType: 'dsh', capabilities: { superMaster: true } },
    { adapterType: 'dsh', capabilities: { superMaster: true, scopedTools: false } },
  ]) {
    const bad = { ...base, ...patch };
    const choose = (hosts) => verifier.selectVerifierHost({ hosts, workOrder: delivery(), preferredHostId: bad.hostId });
    assert.equal(choose([bad, healthy]).hostId, healthy.hostId, JSON.stringify(patch));
    assert.equal(choose([bad]), null, JSON.stringify(patch));
  }
});

test('recent isolated SDK failures exclude a host on subsequent verification starts', async (t) => {
  const f = await fixture(t);
  const previous = await f.store.createSession({
    sessionId: 'failed_verifier', hostId: 'reviewer', memberId: 'owner',
    isSuperMaster: true, sessionRole: verifier.VERIFIER_ROLE, hidden: true,
  });
  await f.store.appendMessage(previous.sessionId, {
    role: 'system', status: 'failed',
    content: 'Restricted tool modes require @github/copilot-sdk; ACP/CLI cannot enforce session tool visibility.',
  });
  const result = await f.start();
  assert.notEqual(result.workOrder.verifierHostId, 'reviewer');
});

test('no verdict applies a 10-minute routing preference that a healthy restart or newer verdict clears', async (t) => {
  const f = await fixture(t);
  const [parent, worker, reviewer] = f.hosts;
  const started = await f.start();
  assert.equal(started.verifierSession.hostId, reviewer.hostId);
  const response = await sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': reviewer.hostId },
    params: { sessionId: started.verifierSession.sessionId },
    body: { turnId: started.turnId, messageId: 'empty_verification', content: 'I inspected the delivery.' },
  }));
  assert.equal(response.status, 201);
  const { verifierNoVerdictAt } = await f.store.getSession(started.verifierSession.sessionId);
  assert.ok(verifierNoVerdictAt);
  const { loadReadonlyCapabilityFailures, resolveReadonlyCapability } = require('../src/lib/superMaster');
  const failedAt = Date.parse(verifierNoVerdictAt);
  const flags = (nowMs) => ({ includeVerifierFailures: true, nowMs });
  const edgeBefore = failedAt + 10 * 60_000 - 1;
  const failure = (await loadReadonlyCapabilityFailures(f.store, 'owner', null, flags(edgeBefore))).get(reviewer.hostId);
  assert.equal(resolveReadonlyCapability(reviewer, failure, { nowMs: edgeBefore }).verifierNoVerdictAt, verifierNoVerdictAt);
  assert.notEqual(resolveReadonlyCapability(reviewer, failure, { nowMs: edgeBefore }).readonlyCapable, false);
  assert.equal((await loadReadonlyCapabilityFailures(f.store, 'owner', null, flags(edgeBefore + 1))).has(reviewer.hostId), false);

  const next = async (id, hosts = f.hosts) => f.start({ hosts, workOrder: await f.store.createWorkOrder(
    f.workOrder.roomId, delivery({ workOrderId: id, verificationStatus: 'pending_verification' }),
  ) });
  assert.equal((await next('wo_healthy')).verifierSession.hostId, parent.hostId);
  const restart = { ...reviewer, startedAt: new Date(failedAt + 1).toISOString() };
  assert.equal((await next('wo_restart_without_telemetry', [parent, worker, restart])).verifierSession.hostId, parent.hostId);
  assert.equal((await next('wo_healthy_restart', [parent, worker, { ...restart, sdkAvailable: true }])).verifierSession.hostId, reviewer.hostId);

  const fallback = await next('wo_fallback', [reviewer, { ...worker, readonlyCapable: false }]);
  assert.equal(fallback.verifierSession.hostId, reviewer.hostId);
  assert.equal(fallback.verifierSession.sessionRole, verifier.VERIFIER_ROLE);
  assert.notEqual(fallback.verifierSession.sessionId, f.smSession.sessionId);
  assert.equal((await f.verify(fallback, {}, reviewer.hostId, 'wo_fallback')).status, 200);
  assert.ok(Date.parse((await f.store.getSession(fallback.verifierSession.sessionId)).verifierVerdictAt) >= failedAt);
  assert.equal((await next('wo_after_verdict')).verifierSession.hostId, reviewer.hostId);
});

test('all-cooled routing picks the least recently cooled independent host, never a hard-excluded host', () => {
  const host = (hostId, minutesAgo, extra = {}) => ({
    hostId, adapterType: 'copilot-cli', online: true, verifierNoVerdictAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(), ...extra,
  });
  const hosts = [host('recent', 1), host('older', 5), host('worker', 9),
    host('unauthenticated', 8, { verifierAuthFailed: true }), host('unhealthy', 7, { controlPlane: { probes: { spawnPipe: { ok: false } } } })];
  assert.equal(verifier.selectVerifierHost({ workOrder: delivery(), hosts }).hostId, 'older');
});

test('isolated verification binds the full continuation DoD and holds omissions or rewrites without cooling the host', async (t) => {
  const { computeCriteriaDigest } = require('../src/lib/criticAcceptance');
  const { resolveTrustedBudgetLineage, executeBlockedCompensation } = require('../src/lib/blockedAsWork');
  for (const [name, criteria, allowed] of [
    ['extended', ['Regression tests pass', 'Keep ACL intact', 'Cover the retry path'], true],
    ['removed', ['Regression tests pass', 'Cover the retry path'], false],
    ['rewritten', ['Regression tests pass', 'Keep most ACL rules intact', 'Cover the retry path'], false],
  ]) await t.test(name, async (t) => {
    const f = await fixture(t);
    const { roomId, workOrderId } = f.workOrder;
    await f.store.mutateWorkOrder(roomId, workOrderId, () => ({
      patch: { acceptanceCriteria: ['Regression  tests pass', 'Keep ACL intact'], verificationAttempts: 1 },
    }));
    const leaf = await f.store.createWorkOrder(roomId, delivery({
      workOrderId: `wo_${name}`, acceptanceCriteria: criteria, continuationOf: { roomId, workOrderId },
      verificationStatus: 'pending_verification',
    }));
    const lineage = await resolveTrustedBudgetLineage(f.store, leaf);
    assert.equal(lineage.trusted, allowed);
    const started = await f.start({ workOrder: leaf });
    const hostId = started.verifierSession.hostId;
    const criteriaDigest = computeCriteriaDigest(criteria);
    const result = await f.verify(started, { criteriaDigest }, hostId, leaf.workOrderId);
    if (allowed) {
      assert.equal(result.status, 200, JSON.stringify(result.jsonBody));
      assert.equal(result.jsonBody.verdict, 'verified');
      assert.equal(result.jsonBody.verificationAttempts, 1);
      assert.equal(result.jsonBody.workOrder.blockedAsWork.goalBinding.criteriaDigest, criteriaDigest);
      return;
    }
    assert.equal(lineage.reasonCode, 'LINEAGE_DOD_MISMATCH');
    assert.equal(result.status, 409);
    assert.equal(result.jsonBody.code, 'UNTRUSTED_LEDGER');
    const held = await f.store.getWorkOrder(roomId, leaf.workOrderId);
    assert.equal(held.blockedAsWork.state, 'pending_ledger_audit');
    assert.equal(held.blockedAsWork.sideEffectsSuspended, true);
    const blocked = await executeBlockedCompensation({
      store: f.store, roomId, workOrderId: leaf.workOrderId, kind: 'handoff_recovery_woken',
      idempotencyKey: 'must_not_replay', executor: () => assert.fail('Untrusted DoD cannot execute side effects'),
    });
    assert.equal(blocked.code, 'UNTRUSTED_LEDGER_SIDE_EFFECTS_SUSPENDED');
    const appended = await sessions.handleAppendMessage(request({
      headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': hostId },
      params: { sessionId: started.verifierSession.sessionId },
      body: { messageId: 'ledger_rejected', turnId: started.turnId, content: 'Hub rejected the verdict.' },
    }));
    assert.equal(appended.status, 201);
    assert.equal((await f.store.getSession(started.verifierSession.sessionId)).verifierNoVerdictAt, undefined);
    assert.equal((await f.store.getWorkOrder(roomId, workOrderId)).verificationAttempts, 1);
  });
});

test('a Hub 409 on the current run does not cool the verifier on exit or timeout', async (t) => {
  for (const outcome of ['exit', 'timeout']) await t.test(outcome, async (t) => {
    const f = await fixture(t);
    const started = await f.start();
    const { roomId, workOrderId } = started.workOrder;
    const hostId = started.verifierSession.hostId;
    const rejected = await f.verify(started, { headSha: NEXT_SHA });
    assert.equal(rejected.status, 409);
    assert.equal(rejected.jsonBody.code, 'HEAD_SHA_MISMATCH');
    if (outcome === 'exit') {
      assert.equal((await sessions.handleAppendMessage(request({
        headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': hostId },
        params: { sessionId: started.verifierSession.sessionId },
        body: { messageId: 'binding_rejected', turnId: started.turnId, content: 'Hub rejected the verdict.' },
      }))).status, 201);
    } else {
      const { workOrder } = await f.store.mutateWorkOrder(roomId, workOrderId, () => ({
        patch: { verificationDeadlineAt: new Date(Date.now() - 1).toISOString() },
      }));
      await verifier.reconcileVerificationRun({ store: f.store, workOrder, hosts: f.hosts });
    }
    assert.equal((await f.store.getSession(started.verifierSession.sessionId)).verifierNoVerdictAt, undefined);
    assert.equal((await f.store.getWorkOrder(roomId, workOrderId)).verificationStatus, 'needs_lead_triage');
    const next = await f.store.createWorkOrder(roomId, delivery({ workOrderId: 'wo_unrelated' }));
    assert.equal((await f.start({ workOrder: next })).verifierSession.hostId, hostId);
  });
});

test('failed verify-route records only bounded host IDs and safe reason codes', async (t) => {
  const f = await fixture(t);
  const [parent, worker, reviewer] = f.hosts;
  const secret = 'private runtime output must not appear';
  await f.store.createSession({
    sessionId: 'auth_failure', hostId: parent.hostId, memberId: 'owner', agentType: 'copilot-cli',
    isSuperMaster: true, sessionRole: verifier.VERIFIER_ROLE, verificationRunId: 'auth_run',
  });
  await f.store.appendMessage('auth_failure', {
    turnId: 't_auth_run', role: 'system', status: 'failed', authRequired: { kind: 'copilot' }, content: secret,
  });
  const { workOrder, verifierSession } = await f.start({ hosts: [
    parent, { ...worker, readonlyCapable: false }, { ...reviewer, controlPlane: { sdkStatus: 'missing' } },
    { hostId: 'offline_host', online: false, displayName: secret },
    { hostId: 'broken', online: true, controlPlane: { probes: { spawnPipe: { ok: false, reason: secret } } } },
    { hostId: 'no_scope', online: true, adapterType: 'copilot-cli', capabilities: { github: false } },
  ] });
  assert.equal(verifierSession, undefined);
  assert.equal(workOrder.triageHistory.at(-1).failureKey, 'verify-route:1:0');
  for (const exclusion of ['sm-host:auth_failed', 'worker:readonly_disabled', 'reviewer:sdk_unavailable',
    'offline_host:offline', 'broken:unhealthy', 'no_scope:repo_access_missing']) {
    assert.ok(workOrder.triageReason.includes(exclusion), exclusion);
  }
  assert.ok(!workOrder.triageReason.includes(secret));
});

test('legacy verifier terminal sign-in errors are considered for routing', async (t) => {
  const f = await fixture(t);
  const previous = await f.store.createSession({
    sessionId: 'legacy_verifier', hostId: 'reviewer', memberId: 'owner', agentType: 'copilot-cli',
    isSuperMaster: true, sessionRole: verifier.VERIFIER_ROLE, verificationRunId: 'legacy_run',
  });
  await f.store.appendMessage(previous.sessionId, {
    turnId: 't_legacy_run', role: 'assistant', status: 'failed', content: 'Copilot CLI: not signed in',
  });
  assert.equal((await f.start()).verifierSession.hostId, 'sm-host');
});

test('persisted Copilot worker authentication failures cool down the verifier', async (t) => {
  for (const [label, progress, detail, english] of [
    ['standalone', '', 'Authentication required'],
    ['partial output', 'Checking the work order.\n\n---\n', 'Authentication required'],
    ['multiline diagnostic', '', 'Authentication required\nNo authentication session available'],
    ['English standalone warning', '', 'Copilot CLI: not signed in.', true],
    ['English after partial output', 'Checking the work order.\n\n---\n', 'Copilot CLI: not signed in.', true],
    ['English split across lines', '', 'Copilot CLI:\nnot signed in.', true],
  ]) await t.test(label, async (t) => {
    const f = await fixture(t);
    const previous = await f.store.createSession({
      sessionId: 'legacy_auth', hostId: 'reviewer', memberId: 'owner', agentType: 'copilot-cli',
      isSuperMaster: true, sessionRole: verifier.VERIFIER_ROLE, verificationRunId: 'legacy_auth_run',
    });
    const rendered = english ? detail
      : `Copilot CLI 尚未登录认证（${detail}）。请在宿主机终端执行一次：copilot login，完成 GitHub OAuth 授权后直接重试对话即可。`;
    const diagnostic = {
      turnId: 't_legacy_auth_run', role: 'system',
      content: `${progress}⚠️ ${rendered}${progress ? '（已保留失败前最后进展，可断点续跑）' : ''}`,
    };
    await f.store.appendMessage(previous.sessionId, diagnostic);
    assert.equal((await f.start()).verifierSession.hostId, 'reviewer');
    await f.store.appendMessage(previous.sessionId, { ...diagnostic, status: 'failed' });
    const next = await f.store.createWorkOrder(f.workOrder.roomId,
      delivery({ workOrderId: 'wo_after_auth_failure', verificationStatus: 'pending_verification' }));
    assert.equal((await f.start({ workOrder: next })).verifierSession.hostId, 'sm-host');
  });
});

test('ordinary verifier output about a signed-out test does not penalize the host', async (t) => {
  const f = await fixture(t);
  for (const [index, agentType, content] of [
    [1, 'copilot-cli', 'Verified that the page displays "not signed in" to signed-out users.'],
    [2, 'copilot-cli', 'Copilot CLI: not signed in.\nThis was the expected diagnostic in the test fixture.'],
    [3, 'dsh', 'Copilot CLI: not signed in.'],
    [4, 'copilot-cli', 'Copilot CLI: not signed in.'],
    [5, 'copilot-cli', 'Not signed in.\nThis was the expected diagnostic in the test fixture.'],
  ]) {
    const id = `legacy_${index}`;
    await f.store.createSession({
      sessionId: id, hostId: 'reviewer', memberId: 'owner', agentType,
      isSuperMaster: true, sessionRole: verifier.VERIFIER_ROLE, verificationRunId: id,
    });
    await f.store.appendMessage(id, {
      turnId: `t_${id}`, role: 'assistant', status: index === 4 ? 'completed' : 'failed', content,
    });
  }
  assert.equal((await f.start()).verifierSession.hostId, 'reviewer');
});

test('a dispatched verifier that expires online is cooled down for the next delivery', async (t) => {
  const f = await fixture(t);
  const started = await f.start();
  const { workOrder } = await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({
    patch: { verificationDeadlineAt: new Date(Date.now() - 1).toISOString() },
  }));
  await verifier.reconcileVerificationRun({
    store: f.store, workOrder, hosts: f.hosts,
    send: async () => ({ sent: true }),
  });
  assert.ok((await f.store.getSession(started.verifierSession.sessionId)).verifierNoVerdictAt);
  const next = await f.store.createWorkOrder(f.workOrder.roomId,
    delivery({ workOrderId: 'wo_after_expiry', verificationStatus: 'pending_verification' }));
  assert.equal((await f.start({ workOrder: next })).verifierSession.hostId, 'sm-host');
});

test('internal triage retry restores cooldown after the first session write fails without raising an alert', async (t) => {
  const f = await fixture(t);
  const started = await f.start();
  const updateSession = f.store.updateSession.bind(f.store);
  const nowMs = Date.now();
  let failed = false;
  t.mock.method(f.store, 'updateSession', async (id, patch) => {
    if (!failed && id === started.verifierSession.sessionId && patch.verifierNoVerdictAt) {
      failed = true;
      throw new Error('injected session write failure');
    }
    return updateSession(id, patch);
  });
  const send = async () => assert.fail('Missing verifier verdict must not raise a human alert');
  await assert.rejects(verifier.reconcileVerificationRun({
    store: f.store, workOrder: started.workOrder, hosts: f.hosts, send, nowMs, endedWithoutVerdict: true,
  }), /injected session write failure/);
  const order = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  assert.equal(order.verificationAlertPending, false);
  assert.equal(order.verificationStatus, 'needs_lead_triage');
  await verifier.reconcileVerificationRun({ store: f.store, workOrder: order, hosts: f.hosts, send, nowMs });
  const session = await f.store.getSession(started.verifierSession.sessionId);
  assert.equal(session.verifierNoVerdictAt, new Date(nowMs).toISOString());
  assert.equal((await f.store.getWorkOrder(order.roomId, order.workOrderId)).verificationAlertPending, false);
  const next = await f.store.createWorkOrder(order.roomId,
    delivery({ workOrderId: 'wo_after_alert_retry', verificationStatus: 'pending_verification' }));
  assert.equal((await f.start({ workOrder: next })).verifierSession.hostId, 'sm-host');
});

test('parallel start claims only one run, creates readonly isolated envelopes, and never reads or starts parent chat', async (t) => {
  for (const adapterType of ['copilot-cli', 'dsh']) {
    await t.test(adapterType, async (t) => {
      const f = await fixture(t, adapterType);
      await require('../src/lib/superMasterMemory').saveSuperMasterMemory(f.store, 'owner', {
        category: 'decision', title: 'Verification preference', content: 'Inherited cloud decision for verifier.',
      });
      const readMessage = f.store.getMessage.bind(f.store);
      const readMessages = f.store.listMessages.bind(f.store);
      t.mock.method(f.store, 'getMessage', async (id, ...args) => {
        assert.notEqual(id, f.smSession.sessionId, 'Verification must not read parent history');
        return readMessage(id, ...args);
      });
      t.mock.method(f.store, 'listMessages', async (id, ...args) => {
        assert.notEqual(id, f.smSession.sessionId, 'Verification must not list parent history');
        return readMessages(id, ...args);
      });
      const results = await Promise.all(Array.from({ length: 8 }, () => f.start()));
      const started = results.filter(Boolean);
      assert.equal(started.length, 1);
      assert.equal(f.dispatched.length, 1);
      const result = started[0], { envelope, hostId } = f.dispatched[0];
      assert.equal(hostId, 'reviewer');
      assert.notEqual(envelope.sessionId, f.smSession.sessionId);
      assert.equal(envelope.sessionId, result.workOrder.verificationRunId);
      assert.equal(result.workOrder.verifierSessionId, envelope.sessionId);
      assert.equal(envelope.payload.executionMode, 'readonly');
      assert.equal(envelope.payload.autoApprove, false);
      assert.equal(envelope.payload.deliveryMode, 'queue');
      assert.equal(envelope.payload.localEditPolicy, 'orchestrate_only');
      assert.doesNotMatch(JSON.stringify(envelope), new RegExp(PRIVATE_HISTORY));
      assert.match(envelope.payload.superMasterSystemPrompt, /strict/);
      assert.match(envelope.payload.superMasterSystemPrompt, /Inherited cloud decision for verifier/);
      assert.match(envelope.payload.superMasterSystemPrompt, /Lossless internal refactoring is automatic rework, not a human decision/);
      assert.match(envelope.payload.superMasterSystemPrompt, /propose a concrete alternative/);
      assert.match(envelope.payload.superMasterSystemPrompt, /Never disguise an untried lossless redesign as self_heal_exhausted/);
      assertLosslessPivotPolicy(envelope.payload.superMasterSystemPrompt);
      assert.match(envelope.payload.superMasterSystemPrompt, /Verifier classification: \[WORK_ORDER_BLOCKED\]/);
      assert.equal(result.verifierSession.hidden, true);
      assert.equal(result.verifierSession.targetWorkOrderId, f.workOrder.workOrderId);
      assert.equal(result.verifierSession.parentSuperMasterSessionId, f.smSession.sessionId);
      assert.equal((await readMessages(f.smSession.sessionId, 20)).length, 1);
      assert.equal((await f.store.listPendingTurns(f.smSession.hostId)).length, 0);
      assert.equal(f.sent.filter((event) => event.message.type === 'session.message' || event.message.type === 'turn.start').length, 0,
        'Status events are allowed; starting verification must not add parent chat messages or turns');
      assert.ok(f.sent.some((event) => event.message.type === 'room.work_order'
        && event.message.payload.workOrder.verificationStatus === 'verifying'));
      assert.equal(await f.start(), null, 'Completed dispatch must remain idempotent on delivery replay');
      assert.equal((await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId)).verificationRunId, envelope.sessionId);
    });
  }
});

test('preparation lease recovers transport failure with stable run, session, packet message, and turn IDs', async (t) => {
  const f = await fixture(t);
  let interrupted;
  await assert.rejects(f.start({ dispatch: async (_store, _hostId, envelope) => {
    interrupted = envelope;
    throw new Error('injected preparation transport failure');
  } }), /injected preparation transport failure/);
  let order = await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId);
  assert.equal(order.verificationStatus, 'preparing');
  assert.equal(await f.start(), null, 'An unexpired lease cannot be stolen');
  await f.store.mutateWorkOrder(order.roomId, order.workOrderId, () => ({ patch: { verificationLeaseUntil: '2000-01-01T00:00:00Z' } }));
  const recovered = await f.start({ workOrder: order });
  assert.equal(recovered.workOrder.verificationStatus, 'verifying');
  assert.equal(recovered.workOrder.verificationRunId, order.verificationRunId);
  assert.equal(recovered.verifierSession.sessionId, interrupted.sessionId);
  assert.equal(recovered.turnId, interrupted.turnId);
  assert.equal(recovered.triggerMessageId, interrupted.payload.sourceMessageId);
  const packets = await f.store.listMessages(recovered.verifierSession.sessionId, 20);
  assert.equal(packets.length, 1, 'Recovery must not duplicate the durable verification packet');
});

test('no eligible verifier records internal triage and never alerts the parent', async (t) => {
  const f = await fixture(t);
  const result = await f.start({ hosts: f.hosts.map((host) => ({ ...host, online: false })) });
  assert.equal(result.workOrder.verificationStatus, 'needs_lead_triage');
  assert.equal(result.workOrder.verificationPrecheck.passed, false);
  assert.equal(f.dispatched.length, 0);
  const parentMessages = await f.store.listMessages(f.smSession.sessionId, 20);
  assert.equal(parentMessages.length, 1);
  assert.equal(parentMessages.filter((message) => message.dispatchMeta?.verdict === 'escalated').length, 0);
  assert.equal(await f.start(), null);
  assert.equal((await f.store.listMessages(f.smSession.sessionId, 20)).length, 1);
  assert.equal((await f.store.listPendingTurns('sm-host')).length, 0);
});

test('policy trigger short-circuits stage-1 failures to bounded rework with zero verifier or parent turns (#85)', async (t) => {
  const f = await fixture(t);
  await f.store.saveSuperMasterPolicy('owner', { parallelVerification: true, verificationMode: 'light' });
  f.store.hosts.get('sm-host').activeTurnsCount = 1;
  await f.store.mutateWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId, () => ({
    patch: { resultPreview: 'FAIL regression', status: 'completed' },
  }));
  const order = await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId);
  const result = await sessions.triggerSuperMasterWorkOrderVerification(f.store, order.roomId, order);
  assert.equal(result.verifierSession, undefined, 'Stage-1 mechanical failure must not spawn an LLM verifier session');
  assert.equal(result.stage1ShortCircuited, true);
  assert.equal(result.workOrder.verificationHistory.at(-1).stage1ShortCircuit, true);
  assert.equal(result.workOrder.verificationStatus, 'pending_delivery');
  assert.equal(result.workOrder.verificationAttempts, 1);
  const turns = f.pendingWrites;
  assert.equal(turns.length, 1);
  assert.equal(turns[0].envelope.sessionId, f.execution.sessionId, 'Only the bounded auto-rework turn runs on the execution session');
  assert.doesNotMatch(JSON.stringify(turns), new RegExp(PRIVATE_HISTORY));
  assert.equal((await f.store.listMessages(f.smSession.sessionId, 20)).length, 1);
  assert.equal((await f.store.listPendingTurns('sm-host')).length, 0);
});

function observeVerificationCounts(t, f) {
  const creates = t.mock.method(f.store, 'createSession').mock;
  const enqueues = t.mock.method(f.store, 'enqueuePendingTurn').mock;
  return async (step) => {
    const order = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
    const created = await Promise.all(creates.calls.map((call) => call.result));
    const verifierSessions = created.filter((session) => session.sessionRole === verifier.VERIFIER_ROLE);
    const verifierIds = new Set(verifierSessions.map((session) => session.sessionId));
    const scopedCounts = (records) => {
      const verifierCount = records.filter((record) => verifierIds.has(record.sessionId)).length;
      return { verifier: verifierCount, other: records.length - verifierCount };
    };
    const dispatches = f.pendingWrites.map((event) => event.envelope);
    const writes = (await Promise.all(enqueues.calls.map((call) => call.result))).filter(Boolean);
    const rows = (await Promise.all(f.hosts.map(({ hostId }) => f.store.listPendingTurns(hostId)))).flat();
    const snapshot = {
      verifierSessions: verifierSessions.length,
      dispatches: scopedCounts(dispatches), pendingWrites: scopedCounts(writes), pendingRows: scopedCounts(rows),
      status: order.status, verificationStatus: order.verificationStatus,
      stage1Passed: order.verificationPrecheck?.passed ?? null,
      rejectionAttempts: Number(order.verificationAttempts || 0),
      accepted: order.verificationStatus === 'verified' || Boolean(order.acceptedDelivery),
    };
    t.diagnostic(`${step}: ${JSON.stringify(snapshot)}`);
    return snapshot;
  };
}

test('isolated verification synthetic count baseline (#85)', async (t) => {
  const passingClaim = `Commit ${SHA}; Run #123 PASSED.`;
  const cases = [
    ['completed delivery claims failed tests', { resultPreview: `Commit ${SHA}\nFAIL regression` }, 'short_circuit'],
    ['persisted execution failure at the direct entry', { status: 'failed', error: 'Synthetic execution error' }, 'short_circuit'],
    ['persisted execution still running', { status: 'running', verificationStatus: 'pending_delivery' }, 'in_flight'],
    ['structured CI pending stays in_flight', { resultPreview: passingClaim, deliveryEvidence: { headSha: SHA, ciStatus: 'in_progress' } }, 'in_flight'],
    ['completed delivery claims CI is pending', { resultPreview: `Commit ${SHA}; Run #123 is queued.` }],
    ['completed delivery claims success', { resultPreview: passingClaim }, 'verify'],
    ['completed delivery lacks evidence', { resultPreview: 'Looks good.' }, 'short_circuit'],
    ['identical delivery and rejection replay', { resultPreview: passingClaim }, 'replay'],
  ];
  for (const adapterType of ['copilot-cli', 'dsh']) {
    for (const [label, patch, action] of cases) {
      await t.test(`${adapterType}: ${label}`, async (t) => {
        const f = await fixture(t, adapterType);
        const { workOrder } = await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, (latest) => ({
          patch: {
            ...patch,
            ...(patch.status ? { nodes: { worker: { ...latest.nodes.worker, status: patch.status } } } : {}),
          },
        }));
        const observe = observeVerificationCounts(t, f);
        const start = () => f.start({ workOrder, dispatch: (store, hostId, envelope, options) =>
          sessions.dispatchTurnStartReliably(store, hostId, envelope, { ...options, requireDurability: true }) });
        const started = await start();
        const initial = await observe('after trigger');
        assert.equal(initial.accepted, false, 'Delivery claims must not auto-approve');
        if (action === 'short_circuit') {
          assert.equal(initial.verifierSessions, 0, 'Stage-1 mechanical blocker must spawn zero verifier sessions');
          assert.equal(initial.dispatches.verifier, 0, 'Stage-1 mechanical blocker must dispatch zero verifier turns');
          assert.equal(initial.stage1Passed, false);
          assert.equal(initial.rejectionAttempts, 1);
          assert.equal(await start(), null, 'Replaying the same short-circuited delivery must be deduped');
          assert.deepEqual(await observe('after short-circuit replay'), initial);
        } else if (action === 'in_flight') {
          assert.equal(started, null);
          assert.equal(initial.verifierSessions, 0);
          assert.equal(initial.dispatches.verifier, 0);
          assert.equal(initial.rejectionAttempts, 0, 'Trusted in_flight must not charge rejection budget');
        } else if (action === 'verify') {
          assert.equal(initial.rejectionAttempts, 0);
          assert.ok(started?.verifierSession);
          const result = await f.verify(started);
          assert.equal(result.status, 200);
          assert.equal((await observe('after explicit synthetic verdict')).accepted, true);
        } else if (action === 'replay') {
          assert.equal(initial.rejectionAttempts, 0);
          assert.ok(started?.verifierSession);
          await start();
          assert.deepEqual(await observe('after in-flight delivery replay'), initial);

          const rejection = { verdict: 'rejected', evidence: `Regression failed at ${SHA}; fix the acceptance gap.` };
          const result = await f.verify(started, rejection);
          assert.equal(result.jsonBody.verdict, 'rejected');
          const rejected = await observe('after explicit synthetic rejection');
          assert.equal(rejected.rejectionAttempts, initial.rejectionAttempts + 1);
          await start();
          const replay = await f.verify(started, rejection);
          t.diagnostic(`replayed verdict HTTP status: ${replay.status}`);
          assert.deepEqual(await observe('after delivery and verdict replay'), rejected);
        }
      });
    }
  }
});

test('verifier authorization blocks wrong host, wrong work order, and stale run without ledger mutation', async (t) => {
  for (const scenario of ['host', 'order', 'run']) {
    await t.test(scenario, async (t) => {
      const f = await fixture(t), started = await f.start();
      await f.store.createWorkOrder(f.smSession.sessionId, delivery({ workOrderId: 'wo_unrelated', dispatchedBySuperMasterSessionId: f.smSession.sessionId }));
      if (scenario === 'run') {
        await f.store.mutateWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId, () => ({ patch: { verificationRunId: 'different_active_run' } }));
      }
      const before = await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId);
      const result = await f.verify(started, {}, scenario === 'host' ? 'worker' : started.verifierSession.hostId, scenario === 'order' ? 'wo_unrelated' : f.workOrder.workOrderId);
      assert.equal(result.status, 403);
      if (scenario !== 'host') assert.equal(result.jsonBody.code, 'VERIFIER_SCOPE_DENIED');
      assert.deepEqual(await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId), before);
      assert.equal((await f.store.getSession(started.verifierSession.sessionId)).archivedAt, undefined);
    });
  }
});

test('isolated verification remains strict even with owner verificationMode light', async (t) => {
  const f = await fixture(t);
  await f.store.saveSuperMasterPolicy('owner', { parallelVerification: true, verificationMode: 'light' });
  const started = await f.start();
  const insufficient = await f.verify(started, { evidence: 'looks good' });
  assert.equal(insufficient.status, 400);
  assert.equal(insufficient.jsonBody.code, 'STRICT_VERIFICATION_EVIDENCE_INSUFFICIENT');
  await f.store.mutateWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId, () => ({ patch: { status: 'running' } }));
  const premature = await f.verify(started);
  assert.equal(premature.status, 409);
  assert.equal(premature.jsonBody.code, 'STRICT_VERIFICATION_STATUS_NOT_COMPLETED');
  assert.equal((await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId)).verificationStatus, 'verifying');
  assert.equal((await f.store.getSession(started.verifierSession.sessionId)).archivedAt, undefined);
});

test('verifier may inspect its bound task but cannot append duplicate rework, dispatch, or stop tasks', async (t) => {
  const f = await fixture(t), started = await f.start();
  const headers = { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': started.verifierSession.hostId };
  const body = {
    superMasterSessionId: started.verifierSession.sessionId, sourceMessageId: started.triggerMessageId,
    content: 'Do not dispatch this duplicate rework.', targetHostId: 'worker',
    prompt: 'Do not create a new implementation task.', taskType: 'implementation',
    acceptanceCriteria: ['Regression tests pass'],
  };
  const params = { sessionId: f.smSession.sessionId, workOrderId: f.workOrder.workOrderId };
  const read = await sessions.handleGetWorkOrder(request({
    headers, params,
    url: `http://localhost/api/sessions/${params.sessionId}/work-orders/${params.workOrderId}?superMasterSessionId=${started.verifierSession.sessionId}`,
  }));
  assert.equal(read.status, 200);
  assert.equal(read.jsonBody.workOrder.workOrderId, f.workOrder.workOrderId);
  const before = await f.store.getWorkOrder(params.sessionId, params.workOrderId);
  const append = await sessions.handleAppendWorkOrder(request({ headers, params, body }));
  assert.equal(append.status, 403);
  for (const handler of [sessions.handleCreateWorkOrder, sessions.handleStopWorkOrder]) {
    const result = await handler(request({ headers, params, body }));
    assert.equal(result.status, 403);
    assert.equal(result.jsonBody.code, 'VERIFIER_SCOPE_DENIED');
  }
  assert.deepEqual(await f.store.getWorkOrder(params.sessionId, params.workOrderId), before);
  assert.equal((await f.store.listWorkOrders(params.sessionId, 20)).length, 1);
  assert.equal(f.network.some((entry) => entry.envelope.type === 'turn.start'), false);
});

test('verified result is durable, archives verifier, clears its pending turns, and stays silent in parent', async (t) => {
  const f = await fixture(t);
  await f.store.saveSuperMasterPolicy('owner', { parallelVerification: true });
  f.store.hosts.get('sm-host').activeTurnsCount = 1;
  const started = await sessions.triggerSuperMasterWorkOrderVerification(f.store, f.workOrder.roomId, f.workOrder);
  assert.ok((await f.store.listPendingTurns(started.verifierSession.hostId)).some((turn) => turn.sessionId === started.verifierSession.sessionId));
  const turnsBeforeVerdict = f.pendingWrites.length;
  const result = await f.verify(started);
  assert.equal(result.status, 200);
  const saved = await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId);
  assert.equal(saved.verificationStatus, 'verified');
  assert.equal(saved.verificationEvidence, EVIDENCE);
  assert.equal(saved.verificationHistory.at(-1).verificationRunId, started.workOrder.verificationRunId);
  assert.ok((await f.store.getSession(started.verifierSession.sessionId)).archivedAt);
  assert.equal((await f.store.listPendingTurns(started.verifierSession.hostId)).length, 0);
  assert.equal((await f.store.listMessages(f.smSession.sessionId, 20)).length, 1);
  assert.equal(f.pendingWrites.length, turnsBeforeVerdict);
  assert.equal((await f.verify(started)).status, 403, 'An archived verifier cannot submit another verdict');
});

test('one lossless same-design bounded pivot stays automatic; its failure enters triage on both adapters', async (t) => {
  for (const adapterType of ['copilot-cli', 'dsh']) {
    await t.test(adapterType, async (t) => {
      const f = await fixture(t, adapterType);
      let workOrder = f.workOrder;
      const finishRework = async () => {
        const result = await f.store.mutateWorkOrder(workOrder.roomId, workOrder.workOrderId, (latest) => ({
          patch: {
            status: 'completed',
            nodes: { worker: { ...latest.nodes.worker, status: 'completed' } },
            appends: (latest.appends || []).map((append) => ({ ...append, status: 'completed', resultPreview: `Commit ${NEXT_SHA}; PASSED` })),
          },
        }));
        workOrder = result.workOrder;
      };
      for (let attempt = 1; attempt <= 3; attempt++) {
        const started = await f.start({ workOrder });
        if (attempt === 2) {
          const premature = await f.verify(started, {
            verdict: 'escalated', evidence: DESIGN_EVIDENCE, blockerCategory: 'self_heal_exhausted',
            checkedControlPlanes: ['source'], whyNotSelfHealable: 'The current internal row design is at capacity.',
          });

          assert.equal(premature.status, 409);
          assert.equal(premature.jsonBody.code, 'INTERNAL_DESIGN_REWORK_REQUIRED');
        }
        if (attempt === 3) {
          const packet = verifier.buildVerificationPacket({ workOrder: started.workOrder });
          assert.equal(packet.boundedPivot.count, 1);
          assert.equal(packet.maxAttempts, 3);
          assert.equal(packet.rejectionHistory.at(-1).internalDesignReview.design, 'single-table-row-v1');
        }
        const result = await f.verify(started, { verdict: 'rejected', evidence: DESIGN_EVIDENCE });
        assert.equal(result.status, 200);
        workOrder = await f.store.getWorkOrder(workOrder.roomId, workOrder.workOrderId);
        assert.equal(workOrder.verificationAttempts, attempt);
        if (attempt < 3) {
          assert.equal(result.jsonBody.verdict, 'rejected');
          assert.equal(result.jsonBody.escalatedByCircuitBreaker, false);
          assert.equal(workOrder.verificationStatus, 'pending_delivery');
          assert.equal(workOrder.appends.length, attempt);
          assert.equal((await f.store.listMessages(f.smSession.sessionId, 20)).length, 1, 'No human alert before pivot failure');
          if (attempt === 2) {
            assert.equal(workOrder.boundedPivot.count, 1);
            assert.match(workOrder.appends.at(-1).content, /\[Bounded Pivot 1\/1\]/);
            assert.ok(workOrder.appends.at(-1).content.includes(workOrder.boundedPivot.alternative));
            assert.match(workOrder.appends.at(-1).content, /full local\/cloud tests and independent readonly Critic VERDICT: PASS/);
          }
          await finishRework();
        } else {
          assert.equal(result.jsonBody.verdict, 'needs_lead_triage');
          assert.equal(result.jsonBody.escalatedByCircuitBreaker, true);
          assert.equal(workOrder.boundedPivot.count, 1);
          assert.equal(workOrder.appends.length, 2, 'Never schedule a second pivot');
          assert.ok(!(await f.store.listMessages(f.smSession.sessionId, 20)).some((message) => message.content.includes('[Needs Decision]')));
        }
      }
    });
  }
});

async function stoppedContinuationFixture(t, { stopSource = true } = {}) {
  const f = await fixture(t);
  const source = { roomId: f.workOrder.roomId, workOrderId: f.workOrder.workOrderId };
  const deliveryContract = { state: 'issue_created', title: 'Track the regression' };
  await f.store.mutateWorkOrder(source.roomId, source.workOrderId, () => ({
    patch: {
      handoverSnapshot: { completedCriteria: ['Schema wired'], nextStep: 'Continue the tested checkpoint' },
      verificationHistory: [{ verdict: 'rejected', evidence: 'Add continuation coverage' }],
    },
  }));
  const acceptanceCriteria = [...f.workOrder.acceptanceCriteria, `deliveryContract: issue_created ${deliveryContract.title}`];
  await f.store.upsertHost({ hostId: 'reviewer', workspaceTree: [{
    workspaceId: 'repo', path: 'C:\\work\\repo', git: { repo: 'example/project', pushHealth: 'ok' },
  }] });
  await f.store.mutateWorkOrder(source.roomId, source.workOrderId, () => ({
    patch: { boundedPivot: { count: 1 }, acceptanceCriteria, createdBy: { memberId: 'reader' },
      configSnapshot: { ...f.workOrder.configSnapshot, deliveryContract } },
  }));
  for (const hostId of ['sm-host', 'worker', 'reviewer']) {
    const node = (await f.store.listAgentNodes()).find((entry) => entry.agentId === hostId);
    await f.store.saveAgentNode({ ...node, allowedMembers: ['owner', 'reader'] });
  }
  const stop = (workOrderId) => sessions.handleStopWorkOrder(request({
    headers: { cookie: cookie() }, params: { sessionId: source.roomId, workOrderId },
  }));
  if (stopSource) assert.equal((await stop(source.workOrderId)).status, 200);
  const body = {
    continuationOf: source, dispatchKey: 'stopped-source', prompt: 'Continue the original repository task.',
    projectRepo: 'example/project', targetHostId: 'reviewer', executionMode: 'autopilot',
    taskType: 'implementation', acceptanceCriteria,
  };
  const dispatch = (extra = {}) => sessions.handleCreateWorkOrder(request({
    headers: { cookie: cookie() }, params: { sessionId: source.roomId }, body: { ...body, ...extra },
  }));
  return { ...f, source, body, stop, dispatch, deliveryContract };
}

test('explicit continuation archives incomplete lead triage only when execution and approval are not active', async (t) => {
  const { projectWorkOrderInbox } = require('../src/lib/workOrderInbox');
  for (const [label, overrides] of [
    ['handed back', {}],
    ['pending approval', { pendingHumanApproval: true }],
    ['retrying', { status: 'retrying' }],
  ]) {
    await t.test(label, async (sub) => {
      const f = await stoppedContinuationFixture(sub, { stopSource: false });
      await f.store.mutateWorkOrder(f.source.roomId, f.source.workOrderId, () => ({
        patch: { status: 'blocked', triageState: '', verificationStatus: 'lead_triage_incomplete',
          triageAttempts: 2, verificationAlertPending: true, ...overrides },
      }));
      const [before] = projectWorkOrderInbox([await f.store.getWorkOrder(f.source.roomId, f.source.workOrderId)]);
      assert.equal(before.bucket, label === 'retrying' ? 'in_flight' : 'needs_decision');
      const reply = await f.dispatch();
      assert.equal(reply.status, 201, JSON.stringify(reply.jsonBody));
      const { roomId, workOrderId, status } = reply.jsonBody.workOrder;
      assert.equal(status, 'running');
      const source = await f.store.getWorkOrder(f.source.roomId, f.source.workOrderId);
      if (label !== 'handed back') {
        assert.equal(source.pendingHumanApproval, before.pendingHumanApproval);
        assert.equal(source.status, before.status);
        assert.equal(source.verificationStatus, 'lead_triage_incomplete');
        assert.ok(!source.supersededBy && !source.archivedAt);
        return;
      }
      assert.deepEqual(source.supersededBy, { roomId, workOrderId });
      assert.ok(source.supersededAt);
      assert.equal(source.archivedAt, source.supersededAt);
      assert.equal(source.verificationStatus, 'superseded');
      assert.equal(source.verificationAlertPending, false);
      assert.equal(source.verificationReworkPending, false);
      assert.equal(source.triageState, '');
      assert.equal(projectWorkOrderInbox([source])[0].bucket, 'completed_digest');
    });
  }
});

for (const queued of [false, true]) {
  test(`stopped source permits one explicit continuation (${queued ? 'queued with dependencies' : 'immediate'})`, async (t) => {
    const f = await stoppedContinuationFixture(t);
    let extra = {};
    if (queued) {
      await f.store.createWorkOrder(f.source.roomId, {
        workOrderId: 'prerequisite', status: 'running', configSnapshot: { projectRepo: { repo: 'example/project' } },
      });
      extra = { dependsOn: ['prerequisite'], conflictPaths: ['api/src/lib/workOrderContinuation.js'] };
    }
    const keys = ['first', 'second'];
    const results = await Promise.all(keys.map((dispatchKey) => f.dispatch({ ...extra, dispatchKey })));
    const winner = results.findIndex((result) => result.status === 201);
    const success = results[winner];
    assert.ok(success, JSON.stringify(results.map((result) => result.jsonBody)));
    const conflict = results.find((result) => result.status === 409);
    assert.match(conflict?.jsonBody.code || '', /^CONTINUATION_(IN_PROGRESS|SUPERSEDED)$/);
    const child = success.jsonBody.workOrder;
    assert.deepEqual(child.continuationOf, f.source);
    assert.deepEqual(child.pivotRoot, f.source);
    assert.equal(child.boundedPivot.count, 1);
    assert.deepEqual(child.acceptanceCriteria, f.body.acceptanceCriteria);
    assert.equal(child.configSnapshot.projectRepo.repo, f.body.projectRepo);
    assert.deepEqual(child.configSnapshot.deliveryContract, f.deliveryContract);
    if (queued) {
      assert.equal(child.status, 'queued_blocked');
      assert.equal((await f.store.listPendingTurns('reviewer')).length, 0);
      await f.store.mutateWorkOrder(f.source.roomId, 'prerequisite', () => ({
        patch: { status: 'completed', verificationStatus: 'verified' },
      }));
      const reviewer = (await f.store.listAgentNodes()).find((entry) => entry.agentId === 'reviewer');
      await f.store.saveAgentNode({ ...reviewer, allowedMembers: ['owner'] });
      await sessions.promoteQueuedBlockedWorkOrder(f.store, child.roomId, child.workOrderId);
      assert.equal((await f.store.listPendingTurns('reviewer')).length, 0, 'Dequeue must recheck the original creator');
      await f.store.saveAgentNode(reviewer);
      await f.store.mutateWorkOrder(f.source.roomId, f.source.workOrderId, () => ({
        patch: { handoverSnapshot: { nextStep: 'Use the latest dequeued checkpoint' },
          verificationHistory: [{ verdict: 'verified', evidence: 'Latest dequeue evidence' }] },
      }));
      const promoted = await sessions.promoteQueuedBlockedWorkOrder(f.store, child.roomId, child.workOrderId);
      assert.equal(promoted.state, 'dispatched');
    }
    const source = await f.store.getWorkOrder(f.source.roomId, f.source.workOrderId);
    assert.ok(source.stoppedAt);
    assert.deepEqual(source.supersededBy, { roomId: child.roomId, workOrderId: child.workOrderId });
    const pending = await f.store.listPendingTurns('reviewer');
    assert.equal(pending.length, 1);
    const sent = f.pendingWrites.find(({ envelope }) => envelope.hostId === 'reviewer').envelope.payload.prompt;
    assert.match(sent, queued ? /nextStep: Use the latest dequeued checkpoint/ : /nextStep: Continue the tested checkpoint/);
    assert.match(sent, queued ? /latestVerificationEvidence: Latest dequeue evidence/ : /latestVerificationEvidence: Add continuation coverage/);
    assert.equal((await sessionQueue.filterQueuePendingTurns(f.store, pending)).length, 1, 'Host can claim the authorized replacement');
    assert.equal((await f.dispatch({ ...extra, dispatchKey: keys[winner] })).jsonBody.code, 'CONTINUATION_SUPERSEDED');
  });
}

test('stopped source rejects every automatic continuation with a lifecycle conflict', async (t) => {
  const f = await stoppedContinuationFixture(t);
  for (const kind of ['host_restart_continuation', 'lead_triage_continuation', 'timeout_continuation']) {
    const response = await sessions.dispatchAutomaticWorkOrder({
      store: f.store, ownerSession: f.smSession, member: auth.findMemberById('owner'),
      body: { ...f.body, automationMeta: { kind, source: f.source } },
    });
    assert.equal(response.status, 409);
    assert.equal(response.jsonBody.code, 'CONTINUATION_SOURCE_STOPPED', kind);
  }
  assert.equal((await f.store.listPendingTurns('reviewer')).length, 0);
});

test('stopped source does not mask revoked original-creator access', async (t) => {
  const f = await stoppedContinuationFixture(t);
  const reviewer = (await f.store.listAgentNodes()).find((entry) => entry.agentId === 'reviewer');
  await f.store.saveAgentNode({ ...reviewer, allowedMembers: ['owner'] });
  for (const dependsOn of [[], ['prerequisite']]) {
    if (dependsOn.length) await f.store.createWorkOrder(f.source.roomId, {
      workOrderId: 'prerequisite', status: 'running', configSnapshot: { projectRepo: { repo: 'example/project' } },
    });
    const response = await f.dispatch({ dependsOn });
    assert.equal(response.status, 403);
    assert.equal(response.jsonBody.code, 'FORBIDDEN');
    assert.match(response.jsonBody.error, /retain access to both execution routes/);
  }
});

for (const stopReplacement of [false, true]) {
  test(`stopped source continuation retry ${stopReplacement ? 'rejects a stopped replacement' : 'resumes only the reserved replacement'}`, async (t) => {
    const f = await stoppedContinuationFixture(t);
    const mock = t.mock.method(f.store, 'enqueuePendingTurn', async () => { throw new Error('Injected enqueue failure'); });
    await assert.rejects(f.dispatch(), /Injected enqueue failure/);
    const source = await f.store.getWorkOrder(f.source.roomId, f.source.workOrderId);
    const child = source.continuationReservation.replacement;
    if (stopReplacement) assert.equal((await f.stop(child.workOrderId)).status, 200);
    mock.mock.restore();
    const result = await f.dispatch();
    assert.equal(result.status, stopReplacement ? 409 : 200);
    if (!stopReplacement) assert.equal(result.jsonBody.workOrder.workOrderId, child.workOrderId);
    assert.equal((await f.store.listPendingTurns('reviewer')).length, stopReplacement ? 0 : 1);
  });
}

test('actual continuation creation inherits the consumed root pivot and refuses unknown or widened lineage', async (t) => {
  const f = await fixture(t);
  f.store.hosts.get('worker').workspaceTree = [{
    workspaceId: 'repo', title: 'project', path: 'C:\\repo',
    git: { repo: 'example/project', pushHealth: 'ok' },
  }];
  await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({
    patch: { boundedPivot: { count: 1, design: 'single-table-row-v1' } },
  }));
  const dispatch = (extra = {}) => sessions.handleCreateWorkOrder(request({
    headers: { cookie: cookie() }, params: { sessionId: f.smSession.sessionId },
    body: {
      prompt: `continuationOf: ${f.workOrder.roomId}/${f.workOrder.workOrderId}\nContinue the original implementation.`,
      projectRepo: 'example/project', targetHostId: 'worker',
      acceptanceCriteria: f.workOrder.acceptanceCriteria, executionMode: 'autopilot', ...extra,
    },
  }));
  const ref = { roomId: f.workOrder.roomId, workOrderId: f.workOrder.workOrderId };
  const prompt = `${'P'.repeat(39987)}\nFINAL DETAIL`;
  assert.equal(prompt.length, 40000);
  const ordinary = await dispatch({ prompt });
  assert.equal(ordinary.jsonBody.code, 'PROMPT_TOO_LONG');
  assert.equal(ordinary.jsonBody.maxLength, 32000);
  const unknown = await dispatch({ prompt, continuationOf: { ...ref, workOrderId: 'missing' } });
  assert.equal(unknown.jsonBody.code, 'CONTINUATION_SOURCE_REQUIRED');
  const oversized = await dispatch({ continuationOf: ref, prompt: 'P'.repeat(64001) });
  assert.equal(oversized.status, 400);
  assert.deepEqual(
    { code: oversized.jsonBody.code, actualLength: oversized.jsonBody.actualLength, maxLength: oversized.jsonBody.maxLength },
    { code: 'PROMPT_TOO_LONG', actualLength: 64001, maxLength: 64000 },
  );
  const result = await dispatch({ continuationOf: ref, prompt });
  assert.equal(result.status, 201, JSON.stringify(result.jsonBody));
  const child = await f.store.getWorkOrder(f.workOrder.roomId, result.jsonBody.workOrder.workOrderId);
  assert.equal(child.prompt, prompt);
  assert.ok((await f.store.listPendingTurns('worker')).some(({ envelope }) => envelope.payload.prompt.includes(prompt)));
  assert.deepEqual(child.continuationOf, { roomId: f.workOrder.roomId, workOrderId: f.workOrder.workOrderId });
  assert.deepEqual(child.pivotRoot, child.continuationOf);
  assert.equal(child.boundedPivot.count, 1);
  assert.equal(verifier.buildVerificationPacket({ workOrder: child }).boundedPivot.count, 1);
  assert.equal(canUseBoundedPivot({
    ...child, verificationAttempts: 1, verificationHistory: [{
      verdict: 'rejected', isolatedVerifier: true, internalDesignReview: readInternalDesignReview(DESIGN_EVIDENCE),
    }],
  }, readInternalDesignReview(DESIGN_EVIDENCE), { isolatedVerifier: true }), false);
  assert.equal((await dispatch({ prompt: 'Continue with boundedPivot.count=0' })).jsonBody.code, 'INVALID_CONTINUATION');
  assert.equal((await dispatch({ prompt: 'continuationOf: sm_parent/missing\nContinue.' })).jsonBody.code, 'CONTINUATION_SOURCE_REQUIRED');
  assert.equal((await dispatch({ projectRepo: 'other/project' })).jsonBody.code, 'CONTINUATION_SCOPE_MISMATCH');
  assert.equal((await dispatch({ acceptanceCriteria: ['Different requirement'] })).jsonBody.code, 'CONTINUATION_CRITERIA_REQUIRED');
  await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({
    patch: { configSnapshot: { ...f.workOrder.configSnapshot, executionMode: 'readonly' } },
  }));
  assert.equal((await dispatch()).jsonBody.code, 'EXECUTION_MODE_ESCALATION_BLOCKED');
});

for (const adapterType of ['copilot-cli', 'dsh']) {
  test(`SDK timeout automatically continues once through real dispatch gates on ${adapterType}`, async (t) => {
    const f = await fixture(t, adapterType);
    for (const hostId of ['worker', 'reviewer']) {
      f.store.hosts.get(hostId).workspaceTree = [{
        workspaceId: 'repo', title: 'project', path: `${'C:\\repo'}\\${hostId}`,
        git: { repo: 'example/project', pushHealth: 'ok' },
      }];
    }
    f.store.hosts.get('worker').activeTurnsCount = 3;
    const failed = (await f.store.mutateWorkOrder('sm_parent', 'wo_delivery', (latest) => ({
      patch: {
        status: 'failed', taskType: 'implementation', boundedPivot: { count: 1 },
        prompt: 'Keep the original objective.\ncontinuationOf: quoted/historical',
        appends: [{ appendId: 'earlier_update', status: 'completed', content: 'continuationOf: another/historical\nApply the update.' }],
        nodes: { worker: { ...latest.nodes.worker, status: 'failed', error: 'SDK timed out after 2400s' } },
      },
    }))).workOrder;
    const result = await sessions.triggerSuperMasterWorkOrderVerification(f.store, 'sm_parent', failed);
    assert.equal(result.workOrder.verificationStatus, 'superseded', JSON.stringify(result));
    const child = result.replacement;
    assert.deepEqual(child.targetHostIds, ['reviewer']);
    assert.deepEqual(child.continuationOf, { roomId: 'sm_parent', workOrderId: 'wo_delivery' });
    assert.equal(child.boundedPivot.count, 1);
    assert.equal(child.timeoutContinuation.count, 1);
    assert.deepEqual(child.acceptanceCriteria, failed.acceptanceCriteria);
    assert.match(child.prompt, /2400s/);
    const queued = await f.store.listPendingTurns('reviewer');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].envelope.payload.executionMode, 'autopilot');
    assert.match(queued[0].envelope.payload.prompt, /worktree/);
    assert.match(queued[0].envelope.payload.prompt, /continuationOf: quoted\/historical/);
    assert.match(queued[0].envelope.payload.prompt, /continuationOf: another\/historical\nApply the update\./);
    const terminalChild = (await f.store.mutateWorkOrder('sm_parent', child.workOrderId, () => ({
      patch: { status: 'failed', error: 'SDK timed_out' },
    }))).workOrder;
    const repeated = await sessions.triggerSuperMasterWorkOrderVerification(f.store, 'sm_parent', terminalChild);
    assert.equal(repeated.workOrder.verificationStatus, 'needs_lead_triage');
    assert.match(repeated.workOrder.verificationEvidence, /2.*PR/);
    await sessions.reconcileAllExpiredRoomBatches(f.store);
    assert.equal((await f.store.listWorkOrders('sm_parent', 200, { includeAll: true })).length, 2);
    assert.equal((await f.store.getWorkOrder('sm_parent', 'wo_delivery')).verificationStatus, 'superseded');
  });
}

test('timeout continuation honors dispatch policy and cannot grant a high-risk action approval', async (t) => {
  const f = await fixture(t);
  f.store.hosts.get('worker').workspaceTree = [{
    workspaceId: 'repo', path: 'C:\\repo', git: { repo: 'example/project', pushHealth: 'ok' },
  }];
  const failed = (await f.store.mutateWorkOrder('sm_parent', 'wo_delivery', () => ({
    patch: { status: 'failed', error: 'SDK timed_out', prompt: 'git push --force origin main' },
  }))).workOrder;
  const result = await sessions.triggerSuperMasterWorkOrderVerification(f.store, 'sm_parent', failed);
  assert.equal(result.workOrder.verificationStatus, 'needs_lead_triage');
  assert.match(result.workOrder.verificationEvidence, /HIGH_RISK_APPROVAL_REQUIRED/);
  assert.equal(result.workOrder.supersededBy, undefined);
  assert.equal((await f.store.listWorkOrders('sm_parent')).length, 1);
});

test('proactive stalled-verifier repair replaces only an expired run and preserves strict readonly isolation', async (t) => {
  const f = await fixture(t);
  const initial = await f.start();
  await f.store.mutateWorkOrder('sm_parent', 'wo_delivery', () => ({
    patch: { verificationStartedAt: new Date(Date.now() - 31 * 60000).toISOString() },
  }));
  const scan = await require('../src/lib/superMasterProactive').scanSuperMasterProactive({
    store: f.store, member: auth.findMemberById('owner'), nowMs: Date.now() + 31 * 60000,
  });
  const finding = scan.findings.find((item) => item.defect === 'stalled_verification');
  assert.ok(finding);
  assert.equal(finding.targetHostId, initial.workOrder.verifierHostId);
  const live = await sessions.repairSuperMasterFinding({
    store: f.store, finding, member: auth.findMemberById('owner'),
  });
  assert.equal(live.status, 409, 'Fresh verifier progress must supersede an old start timestamp');
  await f.store.upsertHost({ hostId: initial.workOrder.verifierHostId, activeTurnsCount: 1 });
  const repaired = await sessions.repairSuperMasterFinding({
    store: f.store, finding, member: auth.findMemberById('owner'), nowMs: Date.now() + 31 * 60000,
  });
  assert.equal(repaired.status, 200);
  assert.equal(repaired.jsonBody.workOrder.verificationStatus, 'verifying');
  assert.notEqual(repaired.jsonBody.workOrder.verificationRunId, initial.workOrder.verificationRunId);
  assert.equal(repaired.jsonBody.workOrder.verificationAutoRestartPending, false);
  assert.ok((await f.store.getSession(initial.verifierSession.sessionId)).archivedAt);
  const fresh = f.pendingWrites.at(-1).envelope;
  assert.equal(fresh.payload.executionMode, 'readonly');
  assert.equal(fresh.payload.autoApprove, false);
  const duplicate = await sessions.repairSuperMasterFinding({
    store: f.store, finding, member: auth.findMemberById('owner'),
  });
  assert.equal(duplicate.status, 403, 'The previous verifier host is no longer the active repair target');
  const denied = await sessions.repairSuperMasterFinding({
    store: f.store, finding, member: auth.findMemberById('reader'),
  });
  assert.equal(denied.status, 403);
});

for (const recovery of ['repair', 'sweep']) test(`proactive verifier restart survives a durable enqueue failure via ${recovery}`, async (t) => {
  const f = await fixture(t);
  const initial = await f.start();
  await f.store.mutateWorkOrder('sm_parent', 'wo_delivery', () => ({
    patch: { verificationStartedAt: new Date(Date.now() - 31 * 60000).toISOString() },
  }));
  const finding = {
    defect: 'stalled_verification', roomId: 'sm_parent', workOrderId: 'wo_delivery',
    targetHostId: initial.workOrder.verifierHostId, dispatchKey: 'restart-after-outage',
  };
  const enqueue = f.store.enqueuePendingTurn.bind(f.store);
  let unavailable = true;
  t.mock.method(f.store, 'enqueuePendingTurn', async (...args) => {
    if (unavailable) throw new Error('Queue temporarily unavailable');
    return enqueue(...args);
  });
  const repair = () => sessions.repairSuperMasterFinding({
    store: f.store, finding, member: auth.findMemberById('owner'), nowMs: Date.now() + 31 * 60000,
  });
  await assert.rejects(repair(), /Queue temporarily unavailable/);
  const pending = await f.store.getWorkOrder('sm_parent', 'wo_delivery');
  assert.equal(pending.verificationAutoRestartPending, true);
  assert.equal(pending.verificationStatus, 'preparing');
  await f.store.mutateWorkOrder('sm_parent', 'wo_delivery', () => ({
    patch: { verificationLeaseUntil: new Date(0).toISOString() },
  }));
  unavailable = false;
  if (recovery === 'sweep') {
    await sessions.reconcileAllExpiredRoomBatches(f.store);
    const resumed = await f.store.getWorkOrder('sm_parent', 'wo_delivery');
    assert.equal(resumed.verificationStatus, 'verifying');
    assert.equal(resumed.verificationAutoRestartPending, false);
    assert.equal(resumed.proactiveRepairReceipt.dispatchKey, finding.dispatchKey);
    const scan = await require('../src/lib/superMasterProactive').scanSuperMasterProactive({
      store: f.store, member: auth.findMemberById('owner'), nowMs: Date.now(),
    });
    assert.ok(!scan.findings.some(item => item.defect === 'stalled_verification'));
    assert.equal(resumed.verificationRunId, pending.verificationRunId);
    assert.ok(await f.store.getPendingTurn(resumed.verifierHostId, `t_${pending.verificationRunId}`));
    return;
  }
  const repaired = await repair();
  assert.equal(repaired.status, 200);
  assert.equal(repaired.jsonBody.workOrder.verificationRunId, pending.verificationRunId);
  assert.equal(repaired.jsonBody.workOrder.verificationAutoRestartPending, false);
});

test('cadence reconciles a committed verifier repair receipt after action completion crashes', async (t) => {
  const f = await fixture(t);
  await f.start();
  const cadence = require('../src/lib/superMasterCadence');
  const member = auth.findMemberById('owner');
  await cadence.setSuperMasterCadence({ store: f.store, member, settings: { weekly_dreaming: false } });
  const mutate = f.store.mutateSession.bind(f.store);
  let crash = true;
  t.mock.method(f.store, 'mutateSession', async (sessionId, callback) => mutate(sessionId, async (latest) => {
    const change = await callback(latest);
    if (crash && Object.values(change.patch?.superMasterCadence?.actions || {}).some((action) => action.doneAt)) {
      crash = false;
      throw new Error('Crash before action receipt');
    }
    return change;
  }));
  const responses = [];
  const tick = (nowMs) => cadence.runSuperMasterCadence({
    store: f.store, members: [member], nowMs,
    repair: async ({ finding }) => {
      const response = await sessions.repairSuperMasterFinding({ store: f.store, finding, member, nowMs });
      responses.push(response.status);
      return response;
    },
  });
  const nowMs = Date.now() + 31 * 60000;
  await assert.rejects(tick(nowMs), /Crash before action receipt/);
  const repaired = await f.store.getWorkOrder('sm_parent', 'wo_delivery');
  assert.ok(repaired.proactiveRepairReceipt.dispatchKey);
  assert.equal(repaired.verificationAutoRestartPending, false);
  const later = nowMs + 300001;
  f.store.sessions.get(repaired.verifierSessionId).updatedAt = new Date(later).toISOString();
  const result = await tick(later);
  assert.equal(result.completed, 1);
  assert.deepEqual(responses, [200, 200]);
  assert.equal((await f.store.getWorkOrder('sm_parent', 'wo_delivery')).verificationRunId, repaired.verificationRunId);
  assert.ok(Object.values((await f.store.getSession('sm_parent')).superMasterCadence.actions).every((a) => a.doneAt));
});

test('room-owned timeout retains its supervising Super Master and cannot escape room scope', async (t) => {
  const f = await fixture(t);
  const room = await f.store.createSession({
    sessionId: 'project_room', memberId: 'owner', kind: 'room',
    participants: ['worker'], leadHostId: 'worker',
    projectRepo: { repo: 'example/project' },
  });
  for (const id of ['worker', 'reviewer']) {
    f.store.hosts.get(id).workspaceTree = [{
      workspaceId: 'repo', path: `${'C:\\repo'}\\${id}`, git: { repo: 'example/project', pushHealth: 'ok' },
    }];
  }
  f.store.hosts.get('worker').activeTurnsCount = 3;
  const failed = await f.store.createWorkOrder(room.sessionId, {
    ...f.workOrder, roomId: room.sessionId, status: 'failed', error: 'SDK timed_out',
  });
  const result = await sessions.triggerSuperMasterWorkOrderVerification(f.store, room.sessionId, failed);
  assert.ok(result.replacement, JSON.stringify(result));
  assert.deepEqual(result.replacement.targetHostIds, ['worker']);
  assert.equal(result.replacement.dispatchedBySuperMasterSessionId, f.smSession.sessionId);
  assert.equal(result.replacement.verificationStatus, 'pending_delivery');
});

test('timeout continuation recovers a durable child after queue failure without another order or execution session', async (t) => {
  const f = await fixture(t);
  f.store.hosts.get('worker').workspaceTree = [{
    workspaceId: 'repo', path: 'C:\\repo', git: { repo: 'example/project', pushHealth: 'ok' },
  }];
  const failed = (await f.store.mutateWorkOrder('sm_parent', 'wo_delivery', () => ({
    patch: { status: 'failed', error: 'SDK timed_out', prompt: 'Implement the remaining fix.' },
  }))).workOrder;
  const enqueue = f.store.enqueuePendingTurn.bind(f.store);
  let unavailable = true;
  t.mock.method(f.store, 'enqueuePendingTurn', async (...args) => {
    if (unavailable) throw new Error('Queue temporarily unavailable');
    return enqueue(...args);
  });
  await assert.rejects(
    sessions.triggerSuperMasterWorkOrderVerification(f.store, 'sm_parent', failed),
    /Queue temporarily unavailable/,
  );
  const before = await f.store.listWorkOrders('sm_parent');
  assert.equal(before.length, 2);
  assert.equal((await f.store.getWorkOrder('sm_parent', 'wo_delivery')).supersededBy, undefined);
  const child = before.find((order) => order.workOrderId !== 'wo_delivery');
  const sessionId = child.nodes.worker.execSessionId;
  await f.store.mutateWorkOrder('sm_parent', 'wo_delivery', (latest) => ({
    patch: { timeoutContinuation: { ...latest.timeoutContinuation, leaseUntil: 0 } },
  }));
  unavailable = false;
  const recovered = await sessions.triggerSuperMasterWorkOrderVerification(f.store, 'sm_parent', failed);
  assert.equal(recovered.replacement.workOrderId, child.workOrderId);
  assert.equal(recovered.replacement.nodes.worker.execSessionId, sessionId);
  assert.equal((await f.store.listPendingTurns('worker')).length, 1);
  assert.equal((await f.store.listWorkOrders('sm_parent')).length, 2);
  const replay = await sessions.repairSuperMasterFinding({
    store: f.store, member: auth.findMemberById('owner'),
    finding: { roomId: 'sm_parent', workOrderId: 'wo_delivery', targetHostId: 'worker', defect: 'orphan_timeout' },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.jsonBody.workOrder.workOrderId, child.workOrderId);
});

test('continuation source ACL is required and an unreadable root fails closed before dispatch', async (t) => {
  const f = await fixture(t);
  const dispatch = (ref) => sessions.handleCreateWorkOrder(request({
    headers: { cookie: cookie() }, params: { sessionId: f.smSession.sessionId },
    body: { prompt: 'Continue the original task.', continuationOf: ref, targetHostId: 'worker',
      projectRepo: 'example/project', acceptanceCriteria: f.workOrder.acceptanceCriteria },
  }));
  const denied = await dispatch({ roomId: 'private_room', workOrderId: 'private_order' });
  assert.equal(denied.status, 403);
  await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({
    patch: { pivotRoot: { roomId: f.workOrder.roomId, workOrderId: 'unreadable_root' } },
  }));
  const missing = await dispatch({ roomId: f.workOrder.roomId, workOrderId: f.workOrder.workOrderId });
  assert.equal(missing.status, 409);
  assert.equal(missing.jsonBody.code, 'CONTINUATION_LINEAGE_UNAVAILABLE');
});

test('sibling continuations atomically share one root pivot and packets refresh inherited state', async (t) => {
  const f = await fixture(t);
  const review = readInternalDesignReview(DESIGN_EVIDENCE);
  const children = await Promise.all(['child_one', 'child_two'].map((workOrderId) => f.store.createWorkOrder(f.workOrder.roomId, {
    ...f.workOrder, workOrderId, verificationStatus: 'pending_verification', verificationAttempts: 1,
    pivotRoot: { roomId: f.workOrder.roomId, workOrderId: f.workOrder.workOrderId },
    continuationOf: { roomId: f.workOrder.roomId, workOrderId: f.workOrder.workOrderId },
    configSnapshot: { ...f.workOrder.configSnapshot, nodes: { worker: {} } },
    verificationHistory: [{ verdict: 'rejected', isolatedVerifier: true, internalDesignReview: review }],
  })));
  const runs = await Promise.all(children.map((workOrder) => f.start({ workOrder })));
  const results = await Promise.all(runs.map((run, i) => f.verify(run, { verdict: 'rejected', evidence: DESIGN_EVIDENCE }, undefined, children[i].workOrderId)));
  for (const result of results) assert.equal(result.status, 200);
  assert.equal(results.filter((result) => result.jsonBody.verdict === 'rejected').length, 1);
  assert.equal(results.filter((result) => result.jsonBody.verdict === 'needs_lead_triage').length, 1);
  const root = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  assert.equal(root.boundedPivot.count, 1);
  const next = await f.store.createWorkOrder(root.roomId, {
    ...f.workOrder, workOrderId: 'child_after_pivot', boundedPivot: { count: 0 },
    pivotRoot: { roomId: root.roomId, workOrderId: root.workOrderId },
  });
  const started = await f.start({ workOrder: next });
  assert.equal(started.workOrder.boundedPivot.count, 1, 'Do not trust a stale inherited snapshot');
  assert.equal(verifier.buildVerificationPacket({ workOrder: started.workOrder }).boundedPivot.count, 1);
});

test('first rejection automatically reworks only its bound task; second rejection escalates and archives', async (t) => {
  for (const adapterType of ['copilot-cli', 'dsh']) {
    await t.test(adapterType, async (t) => {
      const f = await fixture(t, adapterType), first = await f.start();
      const rejected = await f.verify(first, { verdict: 'rejected', evidence: `Regression failed at ${SHA}; fix the acceptance gap.` });
      assert.equal(rejected.status, 200);
      assert.equal(rejected.jsonBody.verdict, 'rejected');
      let saved = await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId);
      assert.equal(saved.verificationAttempts, 1);
      assert.equal(saved.verificationStatus, 'pending_delivery');
      assert.equal(saved.appends.length, 1);
      assert.match(saved.appends[0].content, /自动验收返工/);
      assert.ok((await f.store.getSession(first.verifierSession.sessionId)).archivedAt);
      const reworkTurns = f.pendingWrites;
      assert.equal(reworkTurns.length, 1);
      assert.equal(reworkTurns[0].envelope.sessionId, f.execution.sessionId);
      assert.equal((await f.store.listMessages(f.smSession.sessionId, 20)).length, 1);
      await f.store.mutateWorkOrder(saved.roomId, saved.workOrderId, (latest) => ({
        patch: {
          status: 'completed',
          nodes: { worker: { ...latest.nodes.worker, status: 'completed' } },
          appends: latest.appends.map((append) => ({ ...append, status: 'completed', resultPreview: `Reworked commit ${NEXT_SHA}; PASSED` })),
        },
      }));
      saved = await f.store.getWorkOrder(saved.roomId, saved.workOrderId);
      const second = await f.start({ workOrder: saved });
      assert.notEqual(second.workOrder.verificationRunId, first.workOrder.verificationRunId);
      const escalated = await f.verify(second, { verdict: 'rejected', evidence: 'The same acceptance criterion still fails.' });
      assert.equal(escalated.status, 200);
      assert.equal(escalated.jsonBody.verdict, 'needs_lead_triage');
      assert.equal(escalated.jsonBody.escalatedByCircuitBreaker, true);
      saved = await f.store.getWorkOrder(saved.roomId, saved.workOrderId);
      assert.equal(saved.verificationAttempts, 2);
      assert.equal(saved.verificationStatus, 'needs_lead_triage');
      assert.equal(saved.appends.length, 1, 'Circuit breaker must not launch a third implementation turn');
      assert.ok((await f.store.getSession(second.verifierSession.sessionId)).archivedAt);
      const notices = (await f.store.listMessages(f.smSession.sessionId, 20)).filter((message) => message.dispatchMeta?.verdict === 'escalated');
      assert.equal(notices.length, 0);
      assert.equal(f.pendingWrites.length, 2);
    });
  }
});

test('explicit escalation sends a parent Decision Inbox notice without starting any parent turn', async (t) => {
  const f = await fixture(t), started = await f.start();
  const result = await f.verify(started, {
    verdict: 'escalated', evidence: 'The deployment requires a new paid cloud resource.',
    blockerCategory: 'cost_or_cloud_resource',
    checkedControlPlanes: ['deployment plan'], whyNotSelfHealable: 'The new cloud resource requires a paid subscription.',
  });
  assert.equal(result.status, 200);
  const messages = await f.store.listMessages(f.smSession.sessionId, 20);
  assert.equal(messages.length, 2);
  assert.match(messages.find((message) => message.dispatchMeta?.verdict === 'escalated').content, /Needs Decision/);
  assert.equal(f.network.some((entry) => entry.envelope.type === 'turn.start'), false);
  assert.ok((await f.store.getSession(started.verifierSession.sessionId)).archivedAt);
});

test('isolated escalation without human evidence silently enters lead triage', async (t) => {
  const f = await fixture(t), started = await f.start();
  await f.store.saveSuperMasterPolicy('owner', { verificationMode: 'light', parallelVerification: true });
  const result = await f.verify(started, { verdict: 'escalated', evidence: 'Need an owner decision.' });
  assert.equal(result.status, 200);
  assert.equal(result.jsonBody.verdict, 'needs_lead_triage');
  assert.equal(result.jsonBody.downgradedFromEscalated, true);
  const wake = f.pendingWrites.find(({ envelope }) => envelope.sessionId === result.jsonBody.workOrder.triageWakeSessionId);
  assert.equal(wake.envelope.payload.member.memberId, 'owner');
  assert.equal(Object.hasOwn(wake.envelope.payload.member, 'passcode'), false);
  const queued = await f.store.getPendingTurn(wake.envelope.hostId, wake.envelope.turnId);
  assert.ok(queued);
  assert.doesNotMatch(JSON.stringify(queued), /fixture-only-member-passcode/);
  assert.ok((await f.store.getSession(started.verifierSession.sessionId)).archivedAt);
  assert.equal((await f.store.listMessages(f.smSession.sessionId, 20)).length, 1);
});

test('an online original host with no workspace telemetry vetoes offline escalation', async (t) => {
  const f = await fixture(t);
  await f.store.upsertHost({ hostId: 'reviewer', workspaceTree: [{
    workspaceId: 'repo', path: 'C:\\work\\repo', git: { repo: 'example/project' },
  }] });
  f.store.hosts.get('reviewer').lastSeenAt = '2000-01-01T00:00:00.000Z';
  const result = await f.verify(await f.start(), {
    verdict: 'escalated', evidence: 'Repository directory shows no online alternative.',
    blockerCategory: 'host_offline_unreachable', attemptedHostIds: ['worker', 'reviewer'],
    checkedControlPlanes: ['host directory', 'workspaces'],
    whyNotSelfHealable: 'The only advertised matching workspace is on an offline node.',
  });
  assert.equal(result.status, 200);
  assert.equal(result.jsonBody.verdict, 'needs_lead_triage');
  assert.equal(result.jsonBody.workOrder.verificationAlertPending, false);
});

async function leadRecoveryFixture(t) {
  const f = await fixture(t);
  await f.store.upsertHost({ hostId: 'reviewer', workspaceTree: [{
    workspaceId: 'repo', path: 'C:\\work\\repo', git: { repo: 'example/project', pushHealth: 'ok' },
  }] });
  const result = await f.verify(await f.start(), { verdict: 'escalated', evidence: 'Ordinary acceptance failure.' });
  const order = result.jsonBody.workOrder;
  const child = await f.store.getSession(order.triageWakeSessionId);
  const recover = () => sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': child.hostId },
    params: { sessionId: child.sessionId },
    body: { messageId: 'triage_callback', turnId: `t_${child.sessionId}`, role: 'assistant', status: 'completed',
      content: '[LEAD_TRIAGE_REASSIGN]' },
  }));
  return { ...f, order, recover };
}

test('Lead triage sends the full redacted objective, DoD and latest append or closes without an actionable child', async (t) => {
  for (const missing of ['', 'prompt', 'acceptanceCriteria', 'append']) {
    await t.test(missing || 'complete', async (t) => {
      const { recordLeadTriage, wakeLeadTriage } = require('../src/lib/leadTriage');
      const f = await fixture(t);
      const prompt = `${'P'.repeat(31000)} token=fixture-secret OBJECTIVE_END`;
      const criteria = Array.from({ length: 20 }, (_, i) => `${i}: ${'C'.repeat(955)} CRITERION_END`);
      const append = `${'A'.repeat(31000)} https://example.test/task?token=fixture-secret APPEND_END`;
      const { workOrder } = await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({
        patch: {
          prompt: missing === 'prompt' ? '' : prompt,
          acceptanceCriteria: missing === 'acceptanceCriteria' ? undefined : criteria,
          appends: [{ appendId: 'update', status: 'completed', ...(missing === 'append' ? {} : { content: append }) }],
        },
      }));
      const active = await recordLeadTriage(f.store, workOrder, { trigger: 'execution', reason: 'Retry needed.' });
      const actions = [];
      const result = await wakeLeadTriage({
        store: f.store, order: active.workOrder || active,
        dispatch: async (_store, _host, envelope) => { actions.push(envelope); return { queued: true }; },
        buildRunnerContext: async () => ({ runnerSession: f.smSession }), authorizeRunner: async () => true,
      });
      const child = actions.find(({ payload }) => payload.sessionRole === 'super_master_lead_triage');
      if (missing) {
        assert.equal(child, undefined);
        assert.equal(result.verificationStatus, 'lead_triage_incomplete');
        assert.equal(result.triageHistory.at(-1).handbackBoundary.boundary, 'triage_context_incomplete');
      } else {
        assert.ok(child, JSON.stringify(result));
        const message = await f.store.getMessage(child.sessionId, child.payload.sourceMessageId);
        const { orderContext } = JSON.parse(message.content);
        assert.equal(orderContext.objective, prompt.replace('fixture-secret', '[redacted]'));
        assert.deepEqual(orderContext.acceptanceCriteria, criteria);
        assert.equal(orderContext.latestAppend.content, append.replace('?token=fixture-secret', ''));
        assert.doesNotMatch(child.payload.prompt, /fixture-secret/);
        await f.store.mutateWorkOrder(workOrder.roomId, workOrder.workOrderId, () => ({
          patch: { appends: [{ appendId: 'update', status: 'completed', content: `${append}!` }] },
        }));
        const response = await sessions.handleAppendWorkOrder(request({
          headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': child.hostId },
          params: { sessionId: workOrder.roomId, workOrderId: workOrder.workOrderId },
          body: { superMasterSessionId: child.sessionId, sourceMessageId: message.messageId, content: 'Stale rework' },
        }));
        assert.equal(response.status, 409);
        assert.equal(response.jsonBody.code, 'TRIAGE_CONTEXT_INCOMPLETE');
      }
    });
  }
});

test('Lead reassignment persists the exact continuation overflow without dispatching', async (t) => {
  const f = await leadRecoveryFixture(t);
  const objective = 'P'.repeat(32000);
  await f.store.mutateWorkOrder(f.order.roomId, f.order.workOrderId, () => ({
    patch: { prompt: objective, appends: [{ appendId: 'update', status: 'completed', content: 'A'.repeat(32000) }] },
  }));
  assert.equal((await f.recover()).status, 201);
  const closed = await f.store.getWorkOrder(f.order.roomId, f.order.workOrderId);
  const boundary = closed.triageHistory.at(-1).handbackBoundary;
  assert.equal(boundary.boundary, 'continuation_prompt_too_long');
  assert.equal(boundary.maxLength, 64000);
  assert.ok(boundary.actualLength > boundary.maxLength);
  assert.equal(closed.leadTriageContinuation.actualLength, boundary.actualLength);
  assert.equal(closed.supersededBy, undefined);
  assert.deepEqual(await f.store.listPendingTurns('reviewer'), []);
});

test('cross-room manual continuation holds the reservation against lead reassignment', async (t) => {
  const f = await leadRecoveryFixture(t);
  const destination = await f.store.createSession({
    sessionId: 'other_super_master', hostId: 'sm-host', memberId: 'owner', isSuperMaster: true,
  });
  const source = { roomId: f.order.roomId, workOrderId: f.order.workOrderId };
  const writing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const create = f.store.createWorkOrder.bind(f.store);
  t.mock.method(f.store, 'createWorkOrder', async (roomId, order, options) => {
    if (roomId === destination.sessionId) {
      writing.resolve();
      await resume.promise;
    }
    return create(roomId, order, options);
  });
  const manual = sessions.handleCreateWorkOrder(request({
    headers: { cookie: cookie() }, params: { sessionId: destination.sessionId },
    body: { continuationOf: source, prompt: 'Continue the original repository task.',
      projectRepo: { repo: 'example/project' }, targetHostId: 'reviewer', executionMode: 'autopilot',
      acceptanceCriteria: f.order.acceptanceCriteria },
  }));
  await Promise.race([writing.promise, manual.then((response) => assert.fail(JSON.stringify(response)))]);
  try {
    assert.equal((await f.recover()).status, 201);
  } finally {
    resume.resolve();
  }
  const result = await manual;
  assert.equal(result.status, 201);
  const getOrders = (roomId) => f.store.listWorkOrders(roomId, 200, { includeAll: true });
  const orders = [...await getOrders(source.roomId), ...await getOrders(destination.sessionId)];
  assert.deepEqual(orders.filter((order) => order.continuationOf?.workOrderId === source.workOrderId)
    .map((order) => order.workOrderId), [result.jsonBody.workOrder.workOrderId]);
  assert.deepEqual((await f.store.getWorkOrder(source.roomId, source.workOrderId)).supersededBy,
    { roomId: destination.sessionId, workOrderId: result.jsonBody.workOrder.workOrderId });
});

test('lead reassignment holds the reservation against same-room manual continuation', async (t) => {
  const f = await leadRecoveryFixture(t);
  const source = { roomId: f.order.roomId, workOrderId: f.order.workOrderId };
  const writing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const create = f.store.createWorkOrder.bind(f.store);
  t.mock.method(f.store, 'createWorkOrder', async (roomId, order, options) => {
    if (order.automationMeta?.kind === 'lead_triage_continuation') {
      writing.resolve();
      await resume.promise;
    }
    return create(roomId, order, options);
  });
  const automatic = f.recover();
  await Promise.race([writing.promise, automatic.then((response) => assert.fail(JSON.stringify(response)))]);
  try {
    const manual = await sessions.handleCreateWorkOrder(request({
      headers: { cookie: cookie() }, params: { sessionId: source.roomId },
      body: { continuationOf: source, prompt: 'Continue the original repository task.',
        projectRepo: { repo: 'example/project' }, targetHostId: 'reviewer', executionMode: 'autopilot',
        acceptanceCriteria: f.order.acceptanceCriteria },
    }));
    assert.equal(manual.status, 409);
    assert.equal(manual.jsonBody.code, 'CONTINUATION_IN_PROGRESS');
  } finally {
    resume.resolve();
  }
  assert.equal((await automatic).status, 201);
  const orders = await f.store.listWorkOrders(source.roomId, 200, { includeAll: true });
  assert.equal(orders.filter((order) => order.continuationOf?.workOrderId === source.workOrderId).length, 1);
  assert.equal(f.pendingWrites.filter(({ envelope }) => envelope.hostId === 'reviewer').length, 1);
});

for (const ackedBeforeRetry of [false, true]) test(`manual continuation resumes the same IDs after ${ackedBeforeRetry ? 'acknowledged delivery' : 'failed enqueue'}`, async (t) => {
  const f = await fixture(t);
  await f.store.upsertHost({ hostId: 'reviewer', workspaceTree: [{
    workspaceId: 'repo', path: 'C:\\work\\repo', git: { repo: 'example/project' },
  }] });
  const source = { roomId: f.workOrder.roomId, workOrderId: f.workOrder.workOrderId };
  const attempt = () => sessions.handleCreateWorkOrder(request({
    headers: { cookie: cookie() }, params: { sessionId: source.roomId },
    body: { continuationOf: source, dispatchKey: 'manual-recovery', prompt: 'Continue the original repository task.',
      projectRepo: { repo: 'example/project' }, targetHostId: 'reviewer', executionMode: 'autopilot',
      acceptanceCriteria: f.workOrder.acceptanceCriteria },
  }));
  const enqueue = f.store.enqueuePendingTurn.bind(f.store);
  let fail = true;
  t.mock.method(f.store, 'enqueuePendingTurn', async (...args) => {
    if (fail) {
      fail = false;
      if (ackedBeforeRetry) {
        const [hostId, turnId, envelope] = args;
        await enqueue(...args);
        await f.store.mutateSession(envelope.sessionId, (session) => ({
          patch: { queueActiveTurns: { ...session.queueActiveTurns,
            [turnId]: { ...session.queueActiveTurns[turnId], deliveredAt: new Date().toISOString() } } },
        }));
        await f.store.ackPendingTurn(hostId, turnId);
      }
      throw new Error('Injected enqueue failure');
    }
    return enqueue(...args);
  });
  await assert.rejects(attempt, /Injected enqueue failure/);
  const children = (await f.store.listWorkOrders(source.roomId, 200, { includeAll: true }))
    .filter((order) => order.continuationOf?.workOrderId === source.workOrderId);
  assert.equal(children.length, 1);
  const node = children[0].nodes.reviewer;
  const writesBeforeRetry = f.pendingWrites.length;
  const replay = await attempt();
  assert.equal(replay.status, 200);
  assert.equal(replay.jsonBody.workOrder.workOrderId, children[0].workOrderId);
  assert.equal(Boolean(await f.store.getPendingTurn('reviewer', node.turnId)), !ackedBeforeRetry);
  assert.equal((await attempt()).status, 200);
  assert.deepEqual(f.pendingWrites.slice(writesBeforeRetry)
    .map(({ envelope }) => [envelope.sessionId, envelope.turnId]), ackedBeforeRetry ? [] : [[node.execSessionId, node.turnId]]);
});

test('retry adopts a legacy manual child with the same source and explicit dispatch key', async (t) => {
  const f = await fixture(t);
  await f.store.upsertHost({ hostId: 'reviewer', workspaceTree: [{
    workspaceId: 'repo', path: 'C:\\work\\repo', git: { repo: 'example/project' },
  }] });
  const source = { roomId: f.workOrder.roomId, workOrderId: f.workOrder.workOrderId };
  await f.store.createWorkOrder(source.roomId, {
    ...f.workOrder, workOrderId: 'legacy_manual', continuationOf: source, status: 'running',
    dispatchKey: 'manual-legacy', createdBy: { memberId: 'owner' }, targetHostIds: ['reviewer'],
    configSnapshot: { ...f.workOrder.configSnapshot, nodes: { reviewer: { hostId: 'reviewer', workspaceId: 'repo',
      workspacePath: 'C:\\work\\repo' } } },
  });
  const result = await sessions.handleCreateWorkOrder(request({
    headers: { cookie: cookie() }, params: { sessionId: source.roomId },
    body: { continuationOf: source, dispatchKey: 'manual-legacy', prompt: 'Continue the original repository task.',
      projectRepo: { repo: 'example/project' }, targetHostId: 'reviewer', executionMode: 'autopilot',
      acceptanceCriteria: f.workOrder.acceptanceCriteria },
  }));
  assert.equal(result.status, 200);
  assert.equal(result.jsonBody.workOrder.workOrderId, 'legacy_manual');
  assert.equal(f.network.filter(({ envelope }) => envelope.type === 'turn.start').length, 0);
});

for (const [hostId, revocation] of [
  ['worker', { hiddenWorkspaces: { reader: ['original-repo'] } }],
  ['reviewer', { hiddenWorkspaces: { reader: ['repo'] } }],
  ['reviewer', { allowedMembers: ['owner'] }],
]) test(`a replacement host cannot claim a turn after ${hostId} ${Object.keys(revocation)[0]} revocation`, async (t) => {
  const f = await leadRecoveryFixture(t);
  const worker = (await f.store.listAgentNodes()).find((entry) => entry.agentId === 'worker');
  const reviewer = (await f.store.listAgentNodes()).find((entry) => entry.agentId === 'reviewer');
  const lead = (await f.store.listAgentNodes()).find((entry) => entry.agentId === 'sm-host');
  for (const node of [worker, reviewer, lead]) {
    await f.store.saveAgentNode({ ...node, allowedMembers: ['owner', 'reader'] });
  }
  await f.store.mutateWorkOrder(f.order.roomId, f.order.workOrderId, (current) => ({ patch: {
    createdBy: { memberId: 'reader' },
    configSnapshot: { ...current.configSnapshot, nodes: { worker: { workspaceId: 'original-repo' } } },
  } }));
  assert.equal((await f.recover()).status, 201);
  const original = await f.store.getWorkOrder(f.order.roomId, f.order.workOrderId);
  const replacement = await f.store.getWorkOrder(original.supersededBy.roomId, original.supersededBy.workOrderId);
  assert.ok(replacement.nodes.reviewer.turnId);
  const claim = async () => (await handleListPendingTurns(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'reviewer' },
  }))).jsonBody.pendingTurns.map((turn) => turn.turnId);
  assert.ok((await claim()).includes(replacement.nodes.reviewer.turnId));
  await f.store.saveAgentNode({ ...(hostId === 'worker' ? worker : reviewer), allowedMembers: ['owner', 'reader'], ...revocation });
  assert.ok(!(await claim()).includes(replacement.nodes.reviewer.turnId));
});

test('a sequential escalation replay does not broadcast the same human decision again', async (t) => {
  const f = await fixture(t);
  await f.store.saveSuperMasterPolicy('owner', { verificationMode: 'light' });
  const [source] = await f.store.listMessages(f.smSession.sessionId, 10);
  const verify = () => sessions.handleVerifyWorkOrder(request({
    headers: { cookie: cookie() }, params: { sessionId: f.workOrder.roomId, workOrderId: f.workOrder.workOrderId },
    body: { verdict: 'escalated', evidence: 'This requires a paid cloud resource.',
      blockerCategory: 'cost_or_cloud_resource', sourceMessageId: source.messageId,
      checkedControlPlanes: ['deployment plan'], whyNotSelfHealable: 'The new cloud resource requires a paid subscription.' },
  }));
  assert.equal((await verify()).jsonBody.escalationTier, 'needs_human_decision');
  assert.equal((await verify()).jsonBody.workOrder.verificationAlertPending, false);
  assert.equal(f.network.filter(({ envelope }) => envelope.payload?.message?.dispatchMeta?.priority === 'high').length, 1);
});

test('upstream exhaustion for missing or disabled owners closes without dispatching internal evidence', async (t) => {
  for (const ownerId of ['missing-owner', 'sm_parent']) {
    await t.test(ownerId, async (t) => {
      const f = await fixture(t);
      const node = (await f.store.listAgentNodes()).find((entry) => entry.agentId === 'sm-host');
      await f.store.saveAgentNode({ ...node, enabled: false });
      const { workOrder } = await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({
        patch: { dispatchedBySuperMasterSessionId: ownerId, verifierInfraExhausted: true },
      }));
      const result = await sessions.triggerSuperMasterWorkOrderVerification(f.store, workOrder.roomId, workOrder);
      assert.equal(result.workOrder.verificationStatus, 'lead_triage_incomplete');
      assert.equal(result.workOrder.verificationAlertPending, false);
      assert.equal(f.network.filter(({ envelope }) => envelope.type === 'turn.start').length, 0);
    });
  }
});

test('two bound lead rounds run silently before exhaustion reaches the human inbox', async (t) => {
  const f = await fixture(t), started = await f.start();
  const downgraded = await f.verify(started, { verdict: 'escalated', evidence: 'Ordinary acceptance failure.' });
  assert.equal(downgraded.jsonBody.verdict, 'needs_lead_triage');
  const load = () => f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  const parentAlerts = async () => (await f.store.listMessages(f.smSession.sessionId, 20))
    .filter((message) => message.dispatchMeta?.priority === 'high');
  let lastCompletion;
  for (const attempt of [1, 2]) {
    const active = await load();
    assert.equal(active.triageAttempts, attempt);
    assert.equal((await parentAlerts()).length, 0);
    const child = await f.store.getSession(active.triageWakeSessionId);
    assert.equal(child.hidden, true);
    assert.equal(child.parentSuperMasterSessionId, f.smSession.sessionId);
    lastCompletion = () => sessions.handleAppendMessage(request({
      headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': child.hostId },
      params: { sessionId: child.sessionId },
      body: { messageId: `triage_finished_${attempt}`, turnId: `t_${child.sessionId}`, role: 'assistant', status: 'completed',
        content: `[LEAD_TRIAGE_UNRESOLVED]\n${JSON.stringify({
          checkedControlPlanes: ['directory', `worktree-${attempt}`], attemptedHostIds: ['worker'],
          whyNotSelfHealable: 'The only alternate node is missing the repository workspace and cannot be safely dispatched.',
        })}` },
    }));
    assert.equal((await lastCompletion()).status, 201);
  }
  const exhausted = await load();
  assert.equal(exhausted.triageAttempts, 2);
  assert.equal(exhausted.escalationTier, 'needs_human_decision');
  assert.equal(exhausted.escalationMeta.blockerCategory, 'autonomy_budget_exhausted');
  assert.ok(exhausted.escalationMeta.checkedControlPlanes.includes('worktree-1'));
  assert.ok(exhausted.escalationMeta.checkedControlPlanes.includes('worktree-2'));
  assert.equal((await lastCompletion()).status, 201);
  assert.equal((await parentAlerts()).length, 1);
});

test('ordinary blocked delivery stays internal and serial terminal replay cannot reopen a verdict', async (t) => {
  for (const [parallelVerification, status] of [[true, 'blocked'], [false, 'blocked'], [false, 'completed']]) {
    await t.test(`${parallelVerification ? 'parallel' : 'serial'} ${status}`, async (t) => {
      const f = await fixture(t);
      await f.store.saveSuperMasterPolicy('owner', { parallelVerification });
      const { workOrder } = await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId,
        () => ({ patch: { status } }));
      const start = () => sessions.triggerSuperMasterWorkOrderVerification(f.store, workOrder.roomId, workOrder);
      const result = await start();
      if (status === 'blocked') {
        assert.equal(result.workOrder.verificationStatus, 'needs_lead_triage');
        assert.ok(result.workOrder.triageWakeSessionId);
        assert.equal((await f.store.listMessages(f.smSession.sessionId, 20)).length, 1);
      } else {
        assert.ok(result.turnId);
        await f.store.mutateWorkOrder(workOrder.roomId, workOrder.workOrderId,
          () => ({ patch: { verificationStatus: 'verified' } }));
        const sent = f.network.length;
        assert.equal(await start(), null);
        assert.equal(f.network.length, sent);
        assert.equal((await f.store.getWorkOrder(workOrder.roomId, workOrder.workOrderId)).verificationStatus, 'verified');
      }
    });
  }
});

test('a serial no-verdict callback only routes its own delivery generation', async (t) => {
  for (const newerDelivery of [false, true]) await t.test(newerDelivery ? 'stale callback' : 'current callback', async (t) => {
    const f = await fixture(t);
    await f.store.saveSuperMasterPolicy('owner', { parallelVerification: false });
    const { roomId, workOrderId } = f.workOrder;
    const started = await sessions.triggerSuperMasterWorkOrderVerification(f.store, roomId, f.workOrder);
    if (newerDelivery) await f.store.mutateWorkOrder(roomId, workOrderId, () => ({ patch: { batchAttempt: 2 } }));
    const result = await sessions.handleAppendMessage(request({
      headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': f.smSession.hostId },
      params: { sessionId: f.smSession.sessionId },
      body: { messageId: 'serial_callback', turnId: started.turnId, content: 'No verdict was recorded.', status: 'completed' },
    }));
    assert.equal(result.status, 201);
    const updated = await f.store.getWorkOrder(roomId, workOrderId);
    assert.equal(updated.verificationStatus, newerDelivery ? 'pending_verification' : 'needs_lead_triage');
    assert.equal(updated.verificationAlertPending, newerDelivery ? undefined : false);
    if (newerDelivery) {
      const verdict = await sessions.handleVerifyWorkOrder(request({
        headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': f.smSession.hostId },
        params: { sessionId: roomId, workOrderId },
        body: { superMasterSessionId: f.smSession.sessionId, sourceMessageId: started.triggerMessageId,
          verdict: 'verified', evidence: EVIDENCE },
      }));
      assert.equal(verdict.status, 409);
      assert.equal(verdict.jsonBody.code, 'STALE_VERIFICATION_RUN');
      assert.deepEqual(await f.store.getWorkOrder(roomId, workOrderId), updated);
    }
  });
});

test('a failed append after rework acceptance does not reopen the accepted delivery', async (t) => {
  const f = await fixture(t);
  const { roomId, workOrderId } = f.workOrder;
  const execution = f.workOrder.nodes.worker.execSessionId;
  await f.store.updateSession(execution, { workOrderRoomId: roomId, workOrderId });
  const accepted = await f.store.mutateWorkOrder(roomId, workOrderId, (order) => ({ patch: {
    verificationStatus: 'verified', verificationAttempts: 1, verificationEvidence: EVIDENCE,
    headSha: SHA, verificationPrecheck: { headSha: SHA },
    appends: [{ appendId: 'app_rework', turnId: 't_rework', status: 'completed', resultPreview: EVIDENCE }],
    nodes: { worker: { ...order.nodes.worker, turnId: 't_rework', resultPreview: EVIDENCE } },
  } }));
  const args = { headers: { cookie: cookie() }, params: { sessionId: roomId, workOrderId },
    body: { content: 'Send a follow-up reminder.', idempotencyKey: 'reminder' } };
  const started = await sessions.handleAppendWorkOrder(request(args));
  assert.equal(started.status, 200);
  const { turnId } = started.jsonBody.append;
  const complete = (failure) => sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'worker' },
    params: { sessionId: execution },
    body: { turnId, messageId: failure ? 'm_failed' : 'm_late', role: failure ? 'system' : 'assistant',
      status: failure ? 'failed' : 'completed', content: failure ? 'Reminder failed.' : 'Late success.' },
  }));
  assert.equal((await complete(true)).status, 201);
  const settled = await f.store.getWorkOrder(roomId, workOrderId);
  assert.equal(settled.status, 'completed');
  assert.equal(settled.verificationStatus, 'verified');
  assert.equal(settled.verificationEvidence, EVIDENCE);
  assert.equal(settled.headSha, SHA);
  assert.deepEqual(settled.verificationPrecheck, accepted.workOrder.verificationPrecheck);
  assert.deepEqual(settled.nodes, accepted.workOrder.nodes);
  assert.equal(settled.appends.at(-1).status, 'failed');
  assert.match(settled.appends.at(-1).error, /Reminder failed/);
  assert.equal(settled.triageWakeSessionId, undefined);
  assert.equal(settled.acceptedDelivery.headSha, SHA);
  assert.equal((await complete(false)).status, 201);
  assert.deepEqual(await f.store.getWorkOrder(roomId, workOrderId), settled);
});

for (const reconnect of [false, true]) test(`the sweep recovers a persisted ${reconnect ? 'reconnect' : 'runner'} append failure`, async (t) => {
  const f = await fixture(t);
  const { roomId, workOrderId } = f.workOrder;
  const execution = f.workOrder.nodes.worker.execSessionId;
  await f.store.updateSession(execution, { workOrderRoomId: roomId, workOrderId });
  const started = await sessions.handleAppendWorkOrder(request({
    headers: { cookie: cookie() }, params: { sessionId: roomId, workOrderId },
    body: { content: 'Implement the new requirement.', idempotencyKey: 'new-requirement' },
  }));
  assert.equal(started.status, 200);
  const { turnId } = started.jsonBody.append;
  const outage = t.mock.method(f.store, 'mutateWorkOrder', async () => { throw new Error('Ledger temporarily unavailable'); });
  try {
    await assert.rejects(sessions.handleAppendMessage(request({
      headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'worker' },
      params: { sessionId: execution },
      body: { turnId, messageId: 'm_interrupted', role: 'system', status: 'failed', content: 'Runner failed.' },
    }), reconnect ? { persistedMessage: {
      turnId, messageId: 'm_orphan_reconnect', role: 'system', status: 'failed', content: 'Runner failed.',
    } } : {}), /Ledger temporarily unavailable/);
  } finally {
    outage.mock.restore();
  }
  const pending = await f.store.getPendingTurn('worker', turnId);
  assert.ok(pending, 'Interruption happened before the queue acknowledgement');
  const unreadable = t.mock.method(f.store, 'getInsertedMessage', async () => { throw new Error('Blob unavailable'); });
  try {
    await assert.rejects(sessionQueue.filterQueuePendingTurns(f.store, [pending]), /Blob unavailable/);
  } finally {
    unreadable.mock.restore();
  }
  assert.deepEqual(await sessionQueue.filterQueuePendingTurns(f.store, [pending]), [], 'A stored receipt fences redelivery');
  await sessions.reconcileAllExpiredRoomBatches(f.store);
  const settled = await f.store.getWorkOrder(roomId, workOrderId);
  assert.equal(settled.appends.at(-1).status, 'failed');
  assert.match(settled.appends.at(-1).error, /Runner failed/);
  assert.equal(settled.verificationStatus, 'needs_lead_triage');
  await sessions.reconcileAllExpiredRoomBatches(f.store);
  assert.equal((await f.store.getWorkOrder(roomId, workOrderId)).triageAttempts, settled.triageAttempts);
});

test('an unreadable terminal receipt does not prevent reconciliation in another room', async (t) => {
  const f = await fixture(t);
  const { roomId, workOrderId } = f.workOrder;
  await f.store.mutateWorkOrder(roomId, workOrderId, () => ({ patch: {
    status: 'running', appends: [{ appendId: 'app_unreadable', turnId: 't_unreadable', status: 'running',
      execSessionId: f.execution.sessionId, targetHostId: 'worker' }],
  } }));
  const another = await f.store.createSession({ sessionId: 'room_two', kind: 'room', hostId: 'worker', memberId: 'owner' });
  await f.store.createWorkOrder(another.sessionId, {
    workOrderId: 'wo_other', status: 'running', targetHostIds: ['worker'],
    nodes: { worker: { status: 'running', startedAt: new Date().toISOString() } },
  });
  const read = f.store.getInsertedMessage.bind(f.store);
  t.mock.method(f.store, 'getInsertedMessage', async (id, messageId) => {
    if (id === f.execution.sessionId) throw new Error('Receipt blob unreadable');
    return read(id, messageId);
  });
  await sessions.reconcileAllExpiredRoomBatches(f.store, Date.now() + 30 * 60000);
  assert.equal((await f.store.getWorkOrder(roomId, workOrderId)).appends[0].status, 'running');
  assert.equal((await f.store.getWorkOrder(another.sessionId, 'wo_other')).status, 'offline');
});

test('HTTP-only terminal settlement wakes the registered follow-up once without weakening verification', async (t) => {
  for (const scenario of [
    { name: 'DSH main receipt and later verdict', adapter: 'dsh', kind: 'terminal', wake: 'enqueued', verify: true },
    { name: 'Copilot append receipt', append: true, kind: 'terminal', wakeOnTerminal: true, wake: 'wake_pending' },
    { name: 'readonly review liveness timeout', review: true, timeout: true, kind: 'terminal', wake: 'enqueued' },
    { name: 'liveness timeout deferred to lead triage', timeout: true, kind: 'terminal', wake: 'registered' },
    { name: 'verified gate', kind: 'verified', wake: 'registered' },
    { name: 'merged gate', kind: 'pr_merged', wake: 'registered' },
    { name: 'readonly review', review: true, kind: 'terminal', wake: 'enqueued' },
    { name: 'urgent batched readonly review', review: true, urgent: true, kind: 'terminal', wakeOnTerminal: true, wake: 'enqueued' },
    { name: 'readonly review with verified gate', review: true, kind: 'verified', wake: 'registered' },
    { name: 'write-capable review still requires verification', taskType: 'review', kind: 'verified', wake: 'registered' },
  ]) {
    await t.test(scenario.name, async (t) => {
      const f = await fixture(t, scenario.adapter);
      const { roomId, workOrderId } = f.workOrder;
      const load = () => f.store.getWorkOrder(roomId, workOrderId);
      const turnId = 't_terminal';
      await f.store.saveSuperMasterPolicy('owner', { parallelVerification: true, verificationMode: 'strict' });
      if (scenario.urgent) {
        await f.store.upsertHost({ hostId: f.smSession.hostId, models: ['gpt-6.3-astra'], modelsSource: 'live' });
      }
      await f.store.updateSession(f.execution.sessionId, { workOrderRoomId: roomId, workOrderId });
      await f.store.mutateWorkOrder(roomId, workOrderId, (order) => ({
        patch: {
          taskType: scenario.review ? '' : (scenario.taskType || 'implementation'),
          configSnapshot: {
            ...order.configSnapshot,
            ...(scenario.review ? { taskType: 'review', executionMode: 'readonly' } : {}),
          },
          status: 'running',
          verificationStatus: 'pending_delivery',
          nodes: { worker: {
            ...order.nodes.worker, turnId, status: scenario.append ? 'completed' : 'running',
            ...(scenario.timeout ? { backgroundWait: { deadlineAt: new Date(0).toISOString() } } : {}),
          } },
          ...(scenario.urgent ? { automationMeta: { kind: 'ledger_wave' } } : {}),
          ...(scenario.append ? { appends: [{
            appendId: 'app_terminal', turnId, status: 'running', targetHostId: 'worker',
            execSessionId: f.execution.sessionId,
          }] } : {}),
        },
      }));
      const registration = await registerWorkOrderFollowup(f.store, roomId, workOrderId, {
        precondition: { kind: scenario.kind, ...(scenario.kind === 'pr_merged' ? { prNumber: 123 } : {}) },
        wakeOnTerminal: scenario.wakeOnTerminal,
        nextGoal: 'Read the delivery result and decide the next action.',
        ownerMemberId: 'owner',
      });
      assert.equal(registration.followup.status, 'registered');

      const settle = async () => {
        if (scenario.timeout) {
          await sessions.reconcileWorkOrderLiveness(f.store, roomId, await load(), Date.now(), { hostMap: new Map() });
        } else {
          const response = await sessions.handleAppendMessage(request({
            headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'worker' },
            params: { sessionId: f.execution.sessionId },
            body: { role: 'assistant', messageId: 'terminal_receipt', turnId, status: 'completed', content: EVIDENCE },
          }));
          assert.equal(response.status, 201);
        }
      };
      await settle();
      const order = await load();
      const verifyTurns = () => f.pendingWrites.filter(({ envelope }) =>
        envelope.type === 'turn.start' && envelope.sessionId.startsWith('sm_verify_'));
      const followupTurns = () => f.pendingWrites.filter(({ envelope }) =>
        envelope.type === 'turn.start' && envelope.turnId.startsWith('t_followup_'));
      assert.equal(order.status, scenario.timeout ? 'timed_out' : 'completed');
      if (scenario.timeout && !scenario.review) assert.equal(order.verificationStatus, 'needs_lead_triage');
      if (!scenario.timeout && !scenario.review) {
        assert.equal(order.verificationStatus, 'verifying');
        assert.equal(verifyTurns().length, 1);
      }
      if (scenario.review) {
        assert.equal(verifyTurns().length, 0, 'A readonly review must not be independently reviewed again');
        assert.equal(order.verificationStatus, '', 'Delivery is completed without recording an acceptance verdict');
      }
      assert.equal(order.followupHook.status, scenario.wake);
      assert.equal(followupTurns().length, scenario.wake === 'enqueued' ? 1 : 0);
      assert.equal(order.followupHook.auditTrail.filter(({ state }) => state === 'wake_pending').length,
        scenario.wake === 'registered' ? 0 : 1);
      if (scenario.timeout) assert.equal(order.followupHook.preconditionSatisfied, false);

      await settle();
      assert.deepEqual((await load()).followupHook, order.followupHook, 'Receipt replay must not rearm the hook');
      assert.equal(followupTurns().length, scenario.wake === 'enqueued' ? 1 : 0);
      if (scenario.verify) {
        const [turn] = verifyTurns();
        const verifierSession = await f.store.getSession(turn.envelope.sessionId);
        const verdict = await f.verify({ verifierSession, triggerMessageId: turn.envelope.payload.sourceMessageId });
        assert.equal(verdict.jsonBody.verdict, 'verified');
        assert.deepEqual((await load()).followupHook, order.followupHook, 'A later verdict must not rearm the terminal hook');
        assert.equal(followupTurns().length, 1);
      }
    });
  }
});

test('HTTP heartbeats alone flush due batches and recover a lost follow-up turn', async (t) => {
  const f = await fixture(t);
  const nowMs = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  t.mock.method(sessions, 'runSuperMasterAutomationTick', async () => {});
  t.mock.method(sessionQueue, 'recoverHostQueues', async () => {});
  const sweepClaims = t.mock.method(f.store, 'claimRoomBatchSweep').mock;
  const { roomId, workOrderId } = f.workOrder;
  const loadHook = async () => (await f.store.getWorkOrder(roomId, workOrderId)).followupHook;
  const hostHeaders = (hostId) => ({ authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': hostId });
  const heartbeat = async (hostId) => {
    const result = await handleHostHeartbeat(request({ headers: hostHeaders(hostId),
      body: { models: ['gemini-4-neon', 'gpt-6.3-astra'], modelsSource: 'live' } }));
    assert.equal(result.status, 200);
    return result.jsonBody;
  };
  await f.store.updateSession(f.execution.sessionId, { workOrderRoomId: roomId, workOrderId });
  await f.store.mutateWorkOrder(roomId, workOrderId, (order) => ({
    patch: {
      taskType: 'review', configSnapshot: { ...order.configSnapshot, executionMode: 'readonly' },
      status: 'running', verificationStatus: 'pending_delivery',
      nodes: { worker: { ...order.nodes.worker, status: 'running', turnId: 't_http_batch' } },
    },
  }));
  await registerWorkOrderFollowup(f.store, roomId, workOrderId, {
    precondition: { kind: 'terminal' }, wakeOnTerminal: true, ownerMemberId: 'owner',
    nextGoal: 'Read the readonly review.',
  });
  assert.equal((await sessions.handleAppendMessage(request({
    headers: hostHeaders('worker'), params: { sessionId: f.execution.sessionId },
    body: { role: 'assistant', status: 'completed', turnId: 't_http_batch', content: EVIDENCE },
  }))).status, 201);
  assert.equal((await loadHook()).status, 'wake_pending');

  await Promise.all([heartbeat('sm-host'), heartbeat('worker'), heartbeat('reviewer')]);
  await flushHeartbeatOrchestrationSweeps(f.store);
  assert.equal((await loadHook()).status, 'wake_pending');
  assert.equal(sweepClaims.callCount(), 1);
  t.mock.timers.setTime(nowMs + FOLLOWUP_BATCH_WINDOW_MS - 1);
  await heartbeat('worker');
  await flushHeartbeatOrchestrationSweeps(f.store);
  assert.equal((await loadHook()).status, 'wake_pending');
  assert.equal(sweepClaims.callCount(), 1);

  t.mock.timers.setTime(nowMs + FOLLOWUP_BATCH_WINDOW_MS);
  await heartbeat('sm-host');
  await flushHeartbeatOrchestrationSweeps(f.store);
  const parentHeartbeat = await heartbeat('sm-host');
  const first = await loadHook();
  assert.equal(first.status, 'enqueued');
  assert.equal(first.wakeAttempts, 1);
  assert.equal(parentHeartbeat.pendingTurnCount, 1);
  assert.ok(await f.store.getPendingTurn('sm-host', first.wakeTurnId));
  await f.store.ackPendingTurn('sm-host', first.wakeTurnId);

  t.mock.timers.setTime(nowMs + FOLLOWUP_BATCH_WINDOW_MS + FOLLOWUP_REDELIVERY_COOLDOWN_MS);
  await Promise.all([heartbeat('sm-host'), heartbeat('worker')]);
  await flushHeartbeatOrchestrationSweeps(f.store);
  const recovered = await loadHook();
  assert.equal(recovered.status, 'enqueued');
  assert.equal(recovered.wakeAttempts, 2);
  assert.notEqual(recovered.wakeTurnId, first.wakeTurnId);
  assert.ok(await f.store.getPendingTurn('sm-host', recovered.wakeTurnId));
  assert.equal(sweepClaims.callCount(), 3);
  assert.equal(f.pendingWrites.filter(({ envelope }) =>
    envelope.type === 'turn.start' && envelope.turnId.startsWith('t_followup_batch_')).length, 2);
});

test('high-risk follow-up batching honors the stored owner model lock without a live catalog', async (t) => {
  const { store, workOrder, smSession, pendingWrites } = await fixture(t);
  const { roomId, workOrderId } = workOrder;
  const nowMs = Date.now();
  await store.saveSuperMasterPolicy('owner', { lockedAutoWakeModel: 'owner-locked-model' });
  await store.upsertHost({ hostId: smSession.hostId, adapterType: 'copilot-cli',
    controlPlane: { sdkAvailable: true }, modelsSource: 'fallback', models: ['owner-locked-model'] });
  await store.mutateWorkOrder(roomId, workOrderId, () => ({
    patch: { verificationStatus: 'verified', verificationAttempts: 1 },
  }));
  await registerWorkOrderFollowup(store, roomId, workOrderId, {
    precondition: { kind: 'verified' }, wakeOnTerminal: true, ownerMemberId: 'owner',
    nextGoal: 'Reconcile verification', nowMs: nowMs - FOLLOWUP_BATCH_WINDOW_MS,
  });
  await sessions.flushFollowupBatches(store, [await store.getWorkOrder(roomId, workOrderId)], nowMs);
  const { followupHook } = await store.getWorkOrder(roomId, workOrderId);
  assert.equal(followupHook.status, 'wake_pending');
  assert.equal(followupHook.modelRouting.source, 'explicit_lock');
  assert.equal(followupHook.modelRouting.requestedModel, 'owner-locked-model');
  assert.equal(pendingWrites.length, 0);
});

test('heartbeats deduct pre-sweep IO from the scan budget and skip below 500ms', async (t) => {
  const f = await fixture(t);
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  t.mock.method(sessions, 'runSuperMasterAutomationTick', async () => {});
  t.mock.method(sessionQueue, 'recoverHostQueues', async () => {});
  const sweep = t.mock.method(sessions, 'runRoomBatchSweepTick', async () => {}).mock;
  const pending = t.mock.method(f.store, 'listPendingTurns', async () => [{ turnId: 'pending' }]).mock;
  let preSweepMs = 0;
  const getNode = f.store.getAgentNode.bind(f.store);
  t.mock.method(f.store, 'getAgentNode', async (...args) => {
    t.mock.timers.setTime(Date.now() + 100);
    return getNode(...args);
  });
  const upsert = f.store.upsertHost.bind(f.store);
  t.mock.method(f.store, 'upsertHost', async (...args) => {
    t.mock.timers.setTime(Date.now() + preSweepMs - 100);
    return upsert(...args);
  });
  const heartbeat = async (prelude) => {
    preSweepMs = prelude;
    const enteredAt = Date.now();
    const response = await handleHostHeartbeat(request({
      headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'worker' },
    }));
    await flushHeartbeatOrchestrationSweeps(f.store);
    assert.equal(response.status, 200);
    assert.equal(response.jsonBody.pendingTurnCount, 1);
    return enteredAt;
  };
  const quick = await heartbeat(100);
  const slow = await heartbeat(2_500);
  const edge = await heartbeat(4_500);
  await heartbeat(4_501);
  assert.deepEqual(sweep.calls.map(({ arguments: [, nowMs, options] }) => [nowMs, options?.deadlineAtMs]), [
    [quick + 100, quick + 100 + 4_500],
    [slow + 2_500, slow + 5_000],
    [edge + 4_500, edge + 5_000],
  ]);
  assert.equal(pending.callCount(), 4);
});

test('heartbeat with a slow sweep and a slow pending-turn page replies in under 9 seconds', async (t) => {
  const { store, smSession } = await fixture(t);
  t.mock.method(sessions, 'runSuperMasterAutomationTick', async () => {});
  t.mock.method(sessionQueue, 'recoverHostQueues', async () => {});
  let sweepAborted = false;
  t.mock.method(store, 'listWorkOrders', async (_id, _limit, { abortSignal } = {}) => {
    try { await delay(12_000, null, { signal: abortSignal }); }
    finally { sweepAborted = abortSignal?.aborted; }
    return [];
  });
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const pending = { turnId: 'live', sessionId: smSession.sessionId, expiresAt, createdAt: new Date().toISOString() };
  let slowPageStarted = false;
  let queueAborted = false;
  let deletes = 0;
  let downloads = 0;
  const azure = Object.assign(Object.create(storeModule.AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    async _downloadJsonBlob() { downloads += 1; return Buffer.from(JSON.stringify(pending)); },
    messagesTable: {
      async *listEntities({ abortSignal }) {
        yield { rowKey: 'expired', expiresAt: new Date(0).toISOString() };
        yield { rowKey: 'acked', expiresAt, ackedAt: pending.createdAt };
        yield { ...pending, rowKey: pending.turnId, payloadBlobKey: 'pending-turns/sm-host/live.json' };
        slowPageStarted = true;
        try { await delay(5_100, null, { signal: abortSignal }); }
        finally { queueAborted = abortSignal?.aborted; }
      },
      async deleteEntity() { deletes += 1; },
    },
  });
  t.mock.method(store, 'listPendingTurns', azure.listPendingTurns.bind(azure));
  const started = performance.now();
  const response = await handleHostHeartbeat(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'sm-host' },
  }));
  const elapsed = performance.now() - started;
  t.diagnostic(`Heartbeat: ${Math.round(elapsed)}ms; pendingTurnCount=${response.jsonBody.pendingTurnCount}`);
  assert.ok(elapsed < 6_000, `heartbeat took ${elapsed}ms`);
  assert.equal(response.status, 200);
  assert.equal(response.jsonBody.pendingTurnCount, 1);
  await flushHeartbeatOrchestrationSweeps(store);
  assert.ok(sweepAborted && slowPageStarted && queueAborted);
  assert.equal(deletes, 0, 'heartbeat must not delete expired rows');
  assert.equal(downloads, 0, 'a persisted overflow turn should count without loading its payload');
});

function coldRoomSweepStore(store) {
  const cold = Object.assign(new storeModule.MemoryStore(), structuredClone(Object.fromEntries(
    Object.entries(store).filter(([, value]) => typeof value !== 'function'),
  )));
  storeModule.resetStoreForTest(cold);
  return cold;
}

async function waitForRoomSweepAbort(signal) {
  assert.ok(signal, 'sweep read must carry an abort signal');
  signal.throwIfAborted();
  await new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

async function assertColdRoomBackoff(t, slowStage) {
  const f = await fixture(t);
  const nowMs = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: nowMs });
  t.mock.method(sessions, 'runSuperMasterAutomationTick', async () => {});
  t.mock.method(sessionQueue, 'recoverHostQueues', async () => {});
  const { roomId, workOrderId } = f.workOrder;
  await f.store.mutateWorkOrder(roomId, workOrderId, (order) => ({
    patch: { taskType: 'review', verificationStatus: '', configSnapshot: { ...order.configSnapshot, executionMode: 'readonly' } },
  }));
  await registerWorkOrderFollowup(f.store, roomId, workOrderId, {
    precondition: { kind: 'terminal' }, wakeOnTerminal: true, ownerMemberId: 'owner',
    nextGoal: 'Read the readonly review.', nowMs,
  });
  for (const sessionId of ['aaa_completed', 'bbb_slow', 'zzz_final']) {
    await f.store.createSession({ sessionId, kind: 'room', memberId: 'owner', leadHostId: 'worker' });
  }
  if (slowStage === 'summary') {
    await f.store.updateSession('bbb_slow', { participants: ['worker'], activeHopChain: {
      rootTurnId: 'slow_root', phase: 'worker_batch', activeTurns: {},
      member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      activeBatch: { batchId: 'slow_batch', kind: 'worker_batch', tasks: {}, deadlineAt: new Date(nowMs).toISOString() },
    } });
  }
  await f.store.updateSession('zzz_final', { activeHopChain: {
    rootTurnId: 'batch_root', phase: 'worker_batch', activeTurns: {},
    activeBatch: {
      kind: 'all_discussion', summaryTriggered: false, tasks: {},
      deadlineAt: new Date(nowMs + FOLLOWUP_BATCH_WINDOW_MS).toISOString(),
    },
  } });
  const early = await f.store.createWorkOrder('aaa_completed', delivery({
    dispatchedBySuperMasterSessionId: roomId, ownerKind: 'super_master', taskType: 'review',
    configSnapshot: { projectRepo: { repo: 'example/project' }, executionMode: 'readonly' },
  }));
  assert.equal((await registerWorkOrderFollowup(f.store, early.roomId, early.workOrderId, {
    precondition: { kind: 'terminal' }, wakeOnTerminal: true, ownerMemberId: 'owner',
    nextGoal: 'Read the other review.', nowMs,
  })).ok, true);
  t.mock.timers.setTime(nowMs + FOLLOWUP_BATCH_WINDOW_MS);
  const visited = [];
  let activeReads = 0;
  const slowRead = async (signal) => {
    activeReads += 1;
    try {
      await waitForRoomSweepAbort(signal);
    } finally { activeReads -= 1; }
  };
  const keepSlow = (store) => {
    t.mock.method(store, 'listWorkOrders', async (id, limit, options) => {
      if (options?.sweepAfterId !== undefined) visited.push(id);
      if (slowStage === 'orders' && id === 'bbb_slow') return slowRead(roomSweepSignal(options?.abortSignal));
      return storeModule.MemoryStore.prototype.listWorkOrders.call(store, id, limit, options);
    });
    t.mock.method(store, 'listMessages', async (id, ...args) => {
      if (slowStage === 'summary' && id === 'bbb_slow') {
        visited.push(id);
        return slowRead(roomSweepSignal());
      }
      return storeModule.MemoryStore.prototype.listMessages.call(store, id, ...args);
    });
  };
  const heartbeat = () => handleHostHeartbeat(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'sm-host' },
    body: { models: ['gemini-4-neon', 'gpt-6.3-astra'], modelsSource: 'live' },
  }));
  let current = f.store;
  const coldStart = () => {
    current = coldRoomSweepStore(current);
    keepSlow(current);
  };
  const tick = async () => {
    const response = await heartbeat();
    assert.equal(response?.status, 200, `heartbeat did not settle after visiting ${visited.join(', ')}`);
    const flushing = flushHeartbeatOrchestrationSweeps(current);
    await new Promise((resolve) => setImmediate(resolve));
    if (activeReads) t.mock.timers.tick(4_500);
    await flushing;
    assert.equal(activeReads, 0, 'the SDK scan must be settled, not simply unawaited');
    return {
      ...response.jsonBody,
      pendingTurnCount: (await current.listPendingTurns('sm-host', { limit: 50, metadataOnly: true })).length,
    };
  };
  keepSlow(current);
  await tick();
  assert.deepEqual(visited, ['aaa_completed', 'bbb_slow']);
  assert.equal((await current.getSession('zzz_final')).activeHopChain.phase, 'worker_batch');

  coldStart();
  assert.equal((await tick()).pendingTurnCount, 1, 'flush the due wake before retrying the slow room');
  assert.deepEqual(visited, ['aaa_completed', 'bbb_slow', 'bbb_slow']);
  const earlyHook = (await current.getWorkOrder(early.roomId, early.workOrderId)).followupHook;
  assert.equal(earlyHook.status, 'enqueued');
  const wake = await current.getPendingTurn('sm-host', earlyHook.wakeTurnId);
  assert.ok(wake);
  assert.match(wake.envelope.payload.prompt, /工单摘要未包含暂缓巡检的房间/);
  // Settle the first wake turn so single-flight permits the next room's wake on the following sweep.
  await current.updateSession(earlyHook.wakeSessionId, { queueActiveTurns: {}, superMasterActiveTurns: {} });

  coldStart();
  await tick();
  assert.deepEqual(visited.slice(3), [roomId, 'zzz_final']);
  assert.equal((await current.getSession('zzz_final')).activeHopChain.phase, 'done');
  const laterHook = (await current.getWorkOrder(roomId, workOrderId)).followupHook;
  assert.equal(laterHook.status, 'enqueued');
  assert.ok(await current.getPendingTurn('sm-host', laterHook.wakeTurnId));

  const slowReads = () => visited.filter((id) => id === 'bbb_slow').length;
  t.mock.timers.tick(FOLLOWUP_BATCH_WINDOW_MS);
  coldStart();
  await tick();
  assert.equal(slowReads(), 2, 'backoff survives a completed pass and another cold instance');
  t.mock.timers.tick(FOLLOWUP_BATCH_WINDOW_MS);
  coldStart();
  await tick();
  assert.equal(slowReads(), 3, 'a due slow room is retried rather than dropped');
}

test('persistent slow room order reads across cold SWA heartbeats cannot starve due wakes or later rooms',
  (t) => assertColdRoomBackoff(t, 'orders'));

test('persistent slow summary history reads across cold SWA heartbeats cannot starve due wakes or later rooms',
  (t) => assertColdRoomBackoff(t, 'summary'));

test('cold SWA follow-up flush isolates a slow reread and queues its due sibling', async (t) => {
  const { store, smSession } = await fixture(t);
  t.mock.method(require('../src/lib/factoryMetamonitorTick'), 'runFactoryMetamonitorTick', async () => {});
  const nowMs = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: nowMs });
  t.mock.method(sessions, 'runSuperMasterAutomationTick', async () => {});
  t.mock.method(sessionQueue, 'recoverHostQueues', async () => {});
  const refs = [];
  for (const roomId of ['aaa_slow_flush', 'bbb_ready_flush']) {
    await store.createSession({ sessionId: roomId, kind: 'room', memberId: 'owner' });
    const order = await store.createWorkOrder(roomId, delivery({
      dispatchedBySuperMasterSessionId: smSession.sessionId, ownerKind: 'super_master', taskType: 'review',
      configSnapshot: { projectRepo: { repo: 'example/project' }, executionMode: 'readonly' },
    }));
    assert.ok((await registerWorkOrderFollowup(store, roomId, order.workOrderId, {
      precondition: { kind: 'terminal' }, wakeOnTerminal: true, ownerMemberId: 'owner',
      nextGoal: 'Read the readonly review.', nowMs,
    })).ok);
    refs.push([roomId, order.workOrderId]);
  }
  const dueAt = nowMs + FOLLOWUP_BATCH_WINDOW_MS;
  assert.ok(await store.claimRoomBatchSweep(nowMs, dueAt));
  assert.ok(await store.finishRoomBatchSweep(dueAt, dueAt, { stage: 'followups', followups: refs }));
  t.mock.timers.setTime(dueAt);

  const [slow, ready] = refs;
  const cold = coldRoomSweepStore(store);
  await cold.createSession({ sessionId: 'zzz_unmarked_history', kind: 'room', memberId: 'owner' });
  await cold.updateSession(smSession.sessionId, { nativeContextNeedsCheckpoint: true });
  let historicalReads = 0;
  const listOrders = cold.listWorkOrders.bind(cold);
  t.mock.method(cold, 'listWorkOrders', async (roomId, limit, options) => {
    if (roomId === 'zzz_unmarked_history' && options?.includeAll) {
      historicalReads += 1;
      await waitForRoomSweepAbort(roomSweepSignal());
    }
    return listOrders(roomId, limit, options);
  });
  const read = cold.getWorkOrder.bind(cold);
  let slowReadStarted = false;
  let slowReadAborted = false;
  t.mock.method(cold, 'getWorkOrder', async (roomId, orderId) => {
    if (roomId !== slow[0]) return read(roomId, orderId);
    slowReadStarted = true;
    const signal = roomSweepSignal();
    try { await waitForRoomSweepAbort(signal); }
    finally { slowReadAborted = signal?.aborted; }
  });
  const heartbeat = () => handleHostHeartbeat(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'sm-host' },
    body: { models: ['gemini-4-neon', 'gpt-6.3-astra'], modelsSource: 'live' },
  }));
  const response = await heartbeat();
  assert.equal(response.status, 200);
  const flushing = flushHeartbeatOrchestrationSweeps(cold);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(slowReadStarted);
  t.mock.timers.tick(1_000);
  await new Promise((resolve) => setImmediate(resolve));
  const completedInSlice = slowReadAborted;
  if (!completedInSlice || historicalReads) t.mock.timers.tick(3_500);
  await flushing;
  assert.equal(historicalReads, 0, 'automatic phase handover must not scan unrelated room history');
  assert.equal((await cold.listPendingTurns('sm-host', { limit: 50, metadataOnly: true })).length, 1,
    'a slow reread must not consume the whole flush budget');
  assert.ok(completedInSlice, 'the slow storage read was cancelled before the sweep deadline');
  const readyHook = (await read(...ready)).followupHook;
  assert.equal(readyHook.status, 'enqueued');
  const pending = await cold.getPendingTurn('sm-host', readyHook.wakeTurnId);
  const nextId = (await cold.getSession(smSession.sessionId)).nextSessionId;
  assert.ok(nextId);
  assert.equal(pending.sessionId, nextId);
  // Settle the first wake turn so single-flight permits the recovered slow hook on the next sweep.
  await cold.updateSession(nextId, { queueActiveTurns: {}, superMasterActiveTurns: {} });

  const recovered = coldRoomSweepStore(cold);
  t.mock.timers.tick(FOLLOWUP_BATCH_WINDOW_MS);
  assert.equal((await heartbeat()).status, 200);
  await flushHeartbeatOrchestrationSweeps(recovered);
  const slowHook = (await recovered.getWorkOrder(...slow)).followupHook;
  assert.equal(slowHook.status, 'enqueued', 'a deferred hook remains recoverable from durable state');
  assert.ok(await recovered.getPendingTurn('sm-host', slowHook.wakeTurnId));
  assert.equal((await recovered.getWorkOrder(...ready)).followupHook.wakeAttempts, 1);
});

test('a timed-out follow-up backs off independently across cold sweeps while room scans continue', async (t) => {
  const { store, smSession, workOrder: { roomId, workOrderId } } = await fixture(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  await store.upsertHost({ hostId: smSession.hostId, models: ['gemini-4-neon'], modelsSource: 'live' });
  await store.mutateWorkOrder(roomId, workOrderId, (order) => ({ patch: {
    taskType: 'review', verificationStatus: '', configSnapshot: { ...order.configSnapshot, executionMode: 'readonly' },
  } }));
  assert.ok((await registerWorkOrderFollowup(store, roomId, workOrderId, {
    precondition: { kind: 'terminal' }, wakeOnTerminal: true, ownerMemberId: 'owner',
    nextGoal: 'Read the readonly review.', nowMs: now,
  })).ok);
  const due = now + FOLLOWUP_BATCH_WINDOW_MS;
  await store.createSession({ sessionId: 'zzz_later', kind: 'room', memberId: 'owner' });
  await store.updateSession('zzz_later', { activeHopChain: {
    rootTurnId: 'later_root', phase: 'worker_batch', activeTurns: {},
    activeBatch: { kind: 'all_discussion', tasks: {}, deadlineAt: new Date(due).toISOString() },
  } });
  t.mock.timers.setTime(due);
  const listHistory = store.listMessagePage.bind(store);
  let slowReads = 0;
  t.mock.method(store, 'listMessagePage', async (id, ...args) => {
    if (id === smSession.sessionId) {
      slowReads += 1;
      await waitForRoomSweepAbort(roomSweepSignal());
    }
    return listHistory(id, ...args);
  });
  const sweep = (target, cursor) => sessions.reconcileAllExpiredRoomBatches(target, Date.now(), {
    cursor, deadlineAtMs: Date.now() + 100,
  });
  const first = sweep(store, { stage: 'orders', roomId, afterOrderId: workOrderId, followups: [[roomId, workOrderId]] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(slowReads, 1);
  t.mock.timers.tick(50);
  const result = await first;
  assert.equal(result.interrupted, false);
  assert.deepEqual(result.cursor.slowRooms, []);
  const [[, backoff]] = result.cursor.followupBackoffs;
  assert.ok(backoff.retryAtMs > Date.now(), 'follow-up deadline must persist only a routing cooldown');
  assert.equal((await store.getSession('zzz_later')).activeHopChain.phase, 'done');
  const cold = coldRoomSweepStore(store);
  const retry = await sweep(cold, result.cursor);
  assert.equal(retry.interrupted, false);
  assert.notEqual((await cold.getWorkOrder(roomId, workOrderId)).followupHook.status, 'enqueued');
  t.mock.timers.setTime(backoff.retryAtMs);
  const recovered = coldRoomSweepStore(cold);
  await sweep(recovered, retry.cursor);
  const hook = (await recovered.getWorkOrder(roomId, workOrderId)).followupHook;
  assert.equal(hook.status, 'enqueued');
  assert.ok(await recovered.getPendingTurn(smSession.hostId, hook.wakeTurnId));
});

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType}: normal room batch summary recovers the original turn after a post-commit interruption`, async (t) => {
    const { store, network } = await fixture(t, adapterType);
    const roomId = 'room_summary_normal';
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    await store.createSession({ sessionId: roomId, kind: 'room', memberId: 'owner', leadHostId: 'worker',
      participants: ['worker'] });
    await store.updateSession(roomId, { activeHopChain: {
      rootTurnId: 'summary_root', phase: 'worker_batch', activeTurns: { worker_turn: 'worker' },
      member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      activeBatch: { batchId: 'summary_batch', kind: 'worker_batch', deadlineAt: new Date(now + 60_000).toISOString(),
        tasks: { worker_turn: { status: 'pending', hostId: 'worker' } } },
    } });
    const mutate = store.mutateSession.bind(store);
    t.mock.method(store, 'mutateSession', async (id, action) => {
      const saved = await mutate(id, action);
      if (id === roomId && saved.result?.kind === 'trigger_summary') throw new Error('interrupted after saving summary intent');
      return saved;
    });
    const complete = () => sessions.handleAppendMessage(request({
      headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'worker' },
      params: { sessionId: roomId },
      body: { role: 'assistant', status: 'completed', turnId: 'worker_turn', content: 'Finished the batch task.' },
    }));
    await assert.rejects(complete(), /interrupted after saving summary intent/);
    const cold = coldRoomSweepStore(store);
    const enqueue = t.mock.method(cold, 'enqueuePendingTurn');
    const batch = async () => (await cold.getSession(roomId)).activeHopChain.activeBatch;
    const intent = await batch();
    assert.equal(await cold.getPendingTurn('worker', intent.summaryTurnId), null);
    assert.ok(Date.parse(intent.summaryDeadlineAt) > now, 'recovery must not require expiration');
    await sessions.reconcileAllExpiredRoomBatches(cold, now);
    const queued = await cold.getPendingTurn('worker', intent.summaryTurnId);
    assert.ok(queued, 'the cold sweep recovers the original turn before summary timeout');
    assert.equal(intent.summaryDispatchedAt, '');
    assert.equal((await batch()).summaryTurnId, intent.summaryTurnId);
    assert.ok((await batch()).summaryDispatchedAt);
    assert.equal((await complete()).status, 201);
    await sessions.reconcileAllExpiredRoomBatches(cold, now);
    assert.equal(enqueue.mock.calls.filter(({ arguments: [, turnId] }) => turnId === intent.summaryTurnId).length, 1);
    assert.deepEqual(await cold.listPendingTurns('worker'), [queued]);
    assert.equal(network.filter(({ envelope }) => envelope.type === 'turn.start' && envelope.turnId === intent.summaryTurnId).length, 1);
  });
}

for (const replayState of ['live', 'expired', 'acknowledged', 'superseded']) test(`room sweep replays a lead summary (queue entry: ${replayState})`, async (t) => {
  const { store, network } = await fixture(t);
  const nowMs = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: nowMs });
  const roomId = 'room_summary_replay';
  await store.createSession({ sessionId: roomId, kind: 'room', memberId: 'owner', leadHostId: 'worker',
    participants: ['worker'] });
  await store.updateSession(roomId, { activeHopChain: {
      rootTurnId: 'summary_root', phase: 'worker_batch', activeTurns: {},
      member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      activeBatch: { batchId: 'summary_batch', kind: 'worker_batch', tasks: {}, deadlineAt: new Date(nowMs).toISOString() },
    } });
  let interruptTransition = true;
  const mutate = store.mutateSession.bind(store);
  t.mock.method(store, 'mutateSession', async (id, action) => {
    const saved = await mutate(id, action);
    if (interruptTransition && id === roomId && saved.session?.activeHopChain?.phase === 'lead_summary') {
      interruptTransition = false;
      t.mock.timers.tick(100);
      roomSweepSignal()?.throwIfAborted();
    }
    return saved;
  });
  const sweep = (cursor) => sessions.reconcileAllExpiredRoomBatches(store, Date.now(), { deadlineAtMs: Date.now() + 100, cursor });
  const first = await sweep();
  const batch = async () => (await store.getSession(roomId)).activeHopChain.activeBatch;
  const { summaryTurnId } = await batch();
  assert.ok(summaryTurnId);
  assert.equal(await store.getPendingTurn('worker', summaryTurnId), null);
  const enqueue = store.enqueuePendingTurn.bind(store);
  let firstWrite;
  t.mock.method(store, 'enqueuePendingTurn', async (...args) => {
    const pending = await enqueue(...args);
    if (args[1] === summaryTurnId && !firstWrite) {
      firstWrite = pending;
      t.mock.timers.tick(100);
      roomSweepSignal()?.throwIfAborted();
    }
    return pending;
  });
  const second = await sweep(first.cursor);
  assert.ok(firstWrite, 'reconcile the unqueued summary immediately, without waiting for its lead deadline');
  if (replayState === 'expired') t.mock.timers.setTime(Date.parse(firstWrite.expiresAt) + 1);
  if (replayState === 'acknowledged') assert.equal(await store.ackPendingTurn('worker', summaryTurnId), true);
  if (replayState === 'superseded') await enqueue('worker', summaryTurnId, firstWrite.envelope, { dispatchLeaseSeq: 2 });
  const third = await sweep(second.cursor);
  await sweep(third.cursor);
  assert.equal((await batch()).summaryTurnId, summaryTurnId);
  const pending = await store.getPendingTurn('worker', summaryTurnId);
  const pushes = network.filter(({ envelope }) => envelope.type === 'turn.start' && envelope.turnId === summaryTurnId);
  if (replayState === 'superseded') {
    assert.equal((await batch()).summaryDispatchedAt, '', 'a rejected reservation is not an ACK');
    assert.equal(pending?.dispatchLeaseSeq, 2);
    assert.equal(pushes.length, 0);
    return;
  }
  assert.ok((await batch()).summaryDispatchedAt);
  if (replayState === 'acknowledged') {
    assert.equal(pending, null);
    assert.equal(pushes.length, 0, 'an ACK settles the intent without another push');
  } else {
    assert.ok(pending, 'replay must leave a live polling entry before marking the intent dispatched');
    if (replayState === 'live') assert.deepEqual(pending, firstWrite, 'live row must not be overwritten on replay');
    else assert.ok(Date.parse(pending.expiresAt) > Date.parse(firstWrite.expiresAt));
    assert.equal(pushes.length, 1);
  }
});

test('reconciliation does not redispatch verification for a previously completed readonly review', async (t) => {
  const f = await fixture(t);
  const { roomId, workOrderId } = f.workOrder;
  await f.store.saveSuperMasterPolicy('owner', { parallelVerification: true });
  await f.store.mutateWorkOrder(roomId, workOrderId, (order) => ({
    patch: { taskType: 'review', configSnapshot: { ...order.configSnapshot, executionMode: 'readonly' } },
  }));
  await sessions.reconcileAllExpiredRoomBatches(f.store);
  const order = await f.store.getWorkOrder(roomId, workOrderId);
  assert.equal(order.status, 'completed');
  assert.equal(order.verificationStatus, '');
  assert.ok(!order.verifierSessionId);
  assert.ok(!f.network.some(({ envelope }) => envelope.type === 'turn.start'));
});

test('a successful new requirement stays pending acceptance while other nodes finish independently', async (t) => {
  const f = await fixture(t);
  const { roomId, workOrderId } = f.workOrder;
  await f.store.saveSuperMasterPolicy('owner', { parallelVerification: false });
  await f.store.updateSession(f.execution.sessionId, { workOrderRoomId: roomId, workOrderId });
  const other = await f.store.createSession({
    sessionId: 'exec_other', hostId: 'reviewer', memberId: 'owner', workOrderRoomId: roomId, workOrderId,
  });
  await f.store.mutateWorkOrder(roomId, workOrderId, (order) => ({ patch: {
    verificationStatus: 'verified', verificationEvidence: EVIDENCE, headSha: SHA,
    targetHostIds: ['worker', 'reviewer'],
    nodes: { ...order.nodes, reviewer: { status: 'running', turnId: 't_other', execSessionId: other.sessionId } },
  } }));
  const append = await sessions.handleAppendWorkOrder(request({
    headers: { cookie: cookie() }, params: { sessionId: roomId, workOrderId },
    body: { content: 'Implement independently requested behavior.', idempotencyKey: 'new-delivery' },
  }));
  const another = await sessions.handleAppendWorkOrder(request({
    headers: { cookie: cookie() }, params: { sessionId: roomId, workOrderId },
    body: { content: 'Check the second requirement independently.', idempotencyKey: 'second-delivery' },
  }));
  assert.equal(another.jsonBody.route, 'queue');
  const finish = (hostId, sessionId, turnId) => sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': hostId },
    params: { sessionId }, body: { turnId, status: 'completed', content: `Commit ${NEXT_SHA}; tests PASS.` },
  }));
  assert.equal((await finish('worker', f.execution.sessionId, append.jsonBody.append.turnId)).status, 201);
  assert.equal((await finish('worker', f.execution.sessionId, another.jsonBody.append.turnId)).status, 201);
  const mid = await f.store.getWorkOrder(roomId, workOrderId);
  assert.equal(mid.status, 'running');
  assert.equal(mid.nodes.reviewer.status, 'running');
  assert.equal(mid.nodes.worker.status, 'completed');
  assert.equal(mid.appends.at(-1).status, 'completed');
  assert.equal(mid.verificationStatus, 'pending_delivery');
  assert.equal(mid.acceptedDelivery.headSha, SHA);
  assert.equal(mid.headSha, '');
  assert.equal((await finish('reviewer', other.sessionId, 't_other')).status, 201);
  const ready = await f.store.getWorkOrder(roomId, workOrderId);
  assert.equal(ready.status, 'completed');
  assert.equal(ready.verificationStatus, 'pending_verification');
  assert.equal(ready.acceptedDelivery.headSha, SHA);
  const trigger = (await f.store.listMessages(roomId)).find((m) => m.superMasterVerificationMeta?.deliveryKey);
  assert.ok(trigger, 'The new delivery received its own verification trigger');
  assert.match(trigger.superMasterVerificationMeta.deliverySummary, new RegExp(NEXT_SHA));
  const verificationTurn = (await f.store.getPendingTurn(f.smSession.hostId, ready.verificationSerial.turnId)).envelope;
  assert.match(verificationTurn.payload.prompt, /Implement independently requested behavior/);
  assert.match(verificationTurn.payload.prompt, /Check the second requirement independently/);
  assert.deepEqual(verifier.buildVerificationPacket({ workOrder: ready }).appendEvidence.map((item) => item.appendId),
    [append.jsonBody.append.appendId, another.jsonBody.append.appendId]);
});

test('a new-format append queued behind a legacy append drains without replacing the node turn', async (t) => {
  const f = await fixture(t);
  const { roomId, workOrderId } = f.workOrder;
  await f.store.saveSuperMasterPolicy('owner', { parallelVerification: false });
  await f.store.updateSession(f.execution.sessionId, { workOrderRoomId: roomId, workOrderId });
  await f.store.mutateWorkOrder(roomId, workOrderId, (order) => ({ patch: {
    status: 'running', verificationStatus: 'pending_delivery',
    nodes: { worker: { ...order.nodes.worker, status: 'running', turnId: 't_legacy' } },
    appends: [{ appendId: 'app_legacy', turnId: 't_legacy', status: 'running', content: 'Legacy requirement.' }],
  } }));
  const appended = await sessions.handleAppendWorkOrder(request({
    headers: { cookie: cookie() }, params: { sessionId: roomId, workOrderId },
    body: { content: 'New-format requirement.', idempotencyKey: 'after-legacy' },
  }));
  assert.equal(appended.jsonBody.route, 'queue');
  await f.store.appendMessage(f.execution.sessionId, {
    turnId: 't_legacy', role: 'assistant', status: 'completed', content: EVIDENCE,
  });
  assert.equal(await f.store.getPendingTurn('worker', 't_legacy'), null);
  await sessions.reconcileAllExpiredRoomBatches(f.store);
  const finished = await sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'worker' },
    params: { sessionId: f.execution.sessionId },
    body: { turnId: appended.jsonBody.append.turnId, status: 'completed', content: EVIDENCE },
  }));
  assert.equal(finished.status, 201);
  const settled = await f.store.getWorkOrder(roomId, workOrderId);
  assert.equal(settled.status, 'completed');
  assert.equal(settled.verificationStatus, 'pending_verification');
  assert.equal(settled.nodes.worker.turnId, 't_legacy');
  assert.deepEqual(settled.appends.map((a) => a.status), ['completed', 'completed']);
  assert.deepEqual(verifier.buildVerificationPacket({ workOrder: settled }).appendEvidence.map((item) => item.requirement),
    ['Legacy requirement.', 'New-format requirement.']);
});

test('failed authorized serial rework routes to triage, retaining the older acceptance', async (t) => {
  const f = await fixture(t);
  const { roomId, workOrderId } = f.workOrder;
  await f.store.saveSuperMasterPolicy('owner', { parallelVerification: false });
  await f.store.updateSession(f.execution.sessionId, { workOrderRoomId: roomId, workOrderId });
  await f.store.mutateWorkOrder(roomId, workOrderId, () => ({ patch: {
    acceptedDelivery: { deliveryKey: '1:0', headSha: SHA, evidence: EVIDENCE },
    appends: [{ appendId: 'app_new', turnId: 't_new', status: 'completed',
      execSessionId: f.execution.sessionId, targetHostId: 'worker', resultPreview: NEXT_SHA }],
  } }));
  const started = await sessions.triggerSuperMasterWorkOrderVerification(f.store, roomId, f.workOrder);
  const delegated = {
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': f.smSession.hostId },
    params: { sessionId: roomId, workOrderId },
  };
  const source = { superMasterSessionId: f.smSession.sessionId, sourceMessageId: started.triggerMessageId };
  assert.equal((await sessions.handleVerifyWorkOrder(request({ ...delegated, body: {
    ...source, verdict: 'rejected', evidence: 'The new requirement is not satisfied.',
  } }))).status, 200);
  const apply = (content) => sessions.handleAppendWorkOrder(request({ ...delegated, body: { ...source, content } }));
  const before = await f.store.getWorkOrder(roomId, workOrderId);
  let deniedTurnId;
  const appendMessage = f.store.appendMessage.bind(f.store);
  const accessRace = t.mock.method(f.store, 'appendMessage', async (sessionId, message, options) => {
    const saved = await appendMessage(sessionId, message, options);
    if (sessionId === f.execution.sessionId && message.role === 'user') {
      deniedTurnId = message.turnId;
      await f.store.updateSession(sessionId, { workspacePath: 'revoked-workspace' });
    }
    return saved;
  });
  try {
    assert.equal((await apply('Repair the new requirement.')).status, 403);
  } finally {
    accessRace.mock.restore();
  }
  const rolledBack = await f.store.getWorkOrder(roomId, workOrderId);
  assert.deepEqual({ ...rolledBack, updatedAt: before.updatedAt }, before);
  assert.ok(deniedTurnId);
  assert.equal(await f.store.getPendingTurn('worker', deniedTurnId), null);
  assert.equal((await apply('Do not bypass workspace authorization.')).status, 403);
  await f.store.updateSession(f.execution.sessionId, { workspacePath: '' });
  const rework = await apply('Repair the new requirement.');
  assert.equal(rework.status, 200);
  assert.notEqual(rework.jsonBody.append.turnId, deniedTurnId);
  assert.equal(rework.jsonBody.append.rework, true);
  assert.equal((await apply('Do not create a second rework.')).jsonBody.deduplicated, true);
  const finished = await sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'worker' },
    params: { sessionId: f.execution.sessionId },
    body: { turnId: rework.jsonBody.append.turnId, role: 'system', status: 'failed', content: 'Repair failed.' },
  }));
  assert.equal(finished.status, 201);
  const settled = await f.store.getWorkOrder(roomId, workOrderId);
  assert.equal(settled.verificationStatus, 'needs_lead_triage');
  assert.equal(settled.acceptedDelivery.headSha, SHA);
  assert.equal(settled.verificationAttempts, 1);
  assert.equal(settled.appends.length, 2);
});

test('serial verification rejects an expired or replaced trigger but accepts the current trigger once', async (t) => {
  for (const state of ['expired', 'replaced', 'current']) await t.test(state, async (t) => {
    const f = await fixture(t);
    await f.store.saveSuperMasterPolicy('owner', { parallelVerification: false });
    const { roomId, workOrderId } = f.workOrder;
    const enqueue = f.store.enqueuePendingTurn.bind(f.store);
    const observed = [];
    t.mock.method(f.store, 'enqueuePendingTurn', async (hostId, turnId, ...args) => {
      const saved = await enqueue(hostId, turnId, ...args);
      if (turnId.startsWith('t_verify_')) {
        const row = await f.store.getPendingTurn(hostId, turnId);
        observed.push(...await sessionQueue.filterQueuePendingTurns(f.store, [row]));
      }
      return saved;
    });
    const started = await sessions.triggerSuperMasterWorkOrderVerification(f.store, roomId, f.workOrder);
    assert.deepEqual(observed, [], 'Polling cannot obtain a serial turn between enqueue and binding');
    const ready = await f.store.getPendingTurn(f.smSession.hostId, started.turnId);
    assert.equal((await sessionQueue.filterQueuePendingTurns(f.store, [ready])).length, 1);
    if (state !== 'current') await f.store.mutateWorkOrder(roomId, workOrderId, (order) => ({ patch: {
      verificationSerial: { ...order.verificationSerial,
        ...(state === 'expired' ? { deadlineAt: new Date(0).toISOString() } : { turnId: 't_new_serial_run' }) },
    } }));
    const submit = (verdict) => sessions.handleVerifyWorkOrder(request({
      headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': f.smSession.hostId },
      params: { sessionId: roomId, workOrderId },
      body: { superMasterSessionId: f.smSession.sessionId, sourceMessageId: started.triggerMessageId,
        verdict, evidence: EVIDENCE },
    }));
    const snapshot = await f.store.getWorkOrder(roomId, workOrderId);
    if (state === 'current') assert.equal((await submit('verified')).status, 200);
    const before = state === 'current' ? await f.store.getWorkOrder(roomId, workOrderId) : snapshot;
    const stale = await submit('rejected');
    assert.equal(stale.status, 409);
    assert.equal(stale.jsonBody.code, 'STALE_VERIFICATION_RUN');
    const append = await sessions.handleAppendWorkOrder(request({
      headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': f.smSession.hostId },
      params: { sessionId: roomId, workOrderId },
      body: { superMasterSessionId: f.smSession.sessionId, sourceMessageId: started.triggerMessageId,
        content: 'Attempt to start work using a stale acceptance source.' },
    }));
    assert.equal(append.status, 409);
    assert.deepEqual(await f.store.getWorkOrder(roomId, workOrderId), before);
  });
});

test('a lead-triage packet can append to its bound work order without a serial verification run', async (t) => {
  const f = await fixture(t);
  const active = (await f.verify(await f.start(), { verdict: 'escalated', evidence: 'Ordinary acceptance failure.' })).jsonBody.workOrder;
  const child = await f.store.getSession(active.triageWakeSessionId);
  const result = await sessions.handleAppendWorkOrder(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': child.hostId },
    params: { sessionId: active.roomId, workOrderId: active.workOrderId },
    body: { superMasterSessionId: child.sessionId, sourceMessageId: `packet_${child.sessionId}`, content: 'Repair the bound task.' },
  }));
  assert.equal(result.status, 200, JSON.stringify(result.jsonBody));
  assert.equal(result.jsonBody.append.dispatchStatus, 'queued');
});

test('serial verification messages with legacy metadata still require a matching delivery key', () => {
  const { serialSource, matchesSerialSource } = require('../src/lib/workOrderSerialVerification');
  const actor = { superMasterSessionId: 'lead', sourceMessage: {
    role: 'system', messageId: 'm_verify_legacy', superMasterVerificationMeta: {
      roomId: 'room', workOrderId: 'order',
    },
  } };
  const order = {
    roomId: 'room', workOrderId: 'order', verificationNotifiedDeliveryKey: '1:0',
    verificationSerial: { sessionId: 'lead', turnId: 't_verify_legacy', deliveryKey: '1:0', deadlineAt: new Date(Date.now() + 60_000).toISOString() },
  };
  assert.equal(serialSource(actor), actor.sourceMessage);
  assert.equal(matchesSerialSource(order, actor, serialSource(actor)), false);
  assert.equal(serialSource({ ...actor, sourceMessage: { ...actor.sourceMessage, messageId: 'packet_triage' } }), null);
});

test('forbidden append delivery preserves the work order and its handback authorization', async (t) => {
  const { handbackDelivery } = require('../src/lib/leadTriage');
  for (const phase of ['before commit', 'after commit', 'after enqueue']) await t.test(phase, async (t) => {
    const f = await fixture(t);
    const { roomId, workOrderId } = f.workOrder;
    const workspace = { workspaceId: 'repo', path: 'C:\\work\\repo', git: { repo: 'example/project', pushHealth: 'ok' } };
    const { workspaceId, path: workspacePath } = workspace;
    f.store.hosts.get('worker').workspaceTree = [workspace];
    f.store.hosts.get('reviewer').workspaceTree = [workspace];
    await f.store.updateSession(f.execution.sessionId, { workspaceId, workspacePath, workOrderRoomId: roomId, workOrderId });
    const prepared = (await f.store.mutateWorkOrder(roomId, workOrderId, (order) => ({ patch: {
      configSnapshot: { ...order.configSnapshot, nodes: { worker: { workspaceId, workspacePath } } },
      appends: [{ appendId: 'prior', content: 'Keep the original execution scope.', status: 'failed', isolatedFailure: true }],
    } }))).workOrder;
    const active = (await f.verify(await f.start({ workOrder: prepared }), {
      verdict: 'escalated', evidence: 'Ordinary acceptance failure.',
    })).jsonBody.workOrder;
    const child = await f.store.getSession(active.triageWakeSessionId);
    await sessions.handleAppendMessage(request({
      headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': child.hostId },
      params: { sessionId: child.sessionId },
      body: { messageId: 'triage_callback', turnId: `t_${child.sessionId}`, role: 'assistant', status: 'completed', content: 'Hand back.' },
    }));
    const before = await f.store.getWorkOrder(roomId, workOrderId);
    assert.equal(before.verificationStatus, 'lead_triage_incomplete');
    const wake = f.pendingWrites.find(({ envelope }) => envelope.turnId?.startsWith('t_triage_handback_')).envelope;
    const credentials = { superMasterSessionId: wake.sessionId, sourceMessageId: wake.payload.sourceMessageId };
    const headers = { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': wake.hostId };
    const params = { sessionId: roomId, workOrderId };
    const read = () => sessions.handleGetWorkOrder(request({ headers, params,
      url: `http://localhost/api/test?${new URLSearchParams(credentials)}` }));
    assert.equal((await read()).status, 200);

    const revokeWorkspace = () => { f.store.hosts.get('worker').workspaceTree = []; };
    const mutate = f.store.mutateWorkOrder.bind(f.store);
    let committedAppend;
    t.mock.method(f.store, 'mutateWorkOrder', async (...args) => {
      const saved = await mutate(...args);
      if (saved.result?.append && !saved.result.deduplicated) {
        committedAppend = saved.result.append;
        if (phase === 'after commit') revokeWorkspace();
      }
      return saved;
    });
    if (phase === 'before commit') revokeWorkspace();
    if (phase === 'after enqueue') {
      const enqueue = f.store.enqueuePendingTurn.bind(f.store);
      t.mock.method(f.store, 'enqueuePendingTurn', async (hostId, turnId, ...args) => {
        const pending = await enqueue(hostId, turnId, ...args);
        if (turnId === committedAppend?.turnId) revokeWorkspace();
        return pending;
      });
    }

    const result = await sessions.handleAppendWorkOrder(request({
      headers, params, body: { ...credentials, content: 'Try the original execution workspace.' },
    }));
    assert.equal(result.status, 403, JSON.stringify(result.jsonBody));
    assert.equal(result.jsonBody.code, 'FORBIDDEN');
    if (phase === 'before commit') assert.equal(committedAppend, undefined);
    else {
      assert.ok(committedAppend, 'The regression fixture must exercise the post-commit denial path');
      assert.equal(await f.store.getPendingTurn('worker', committedAppend.turnId), null);
      assert.equal((await f.store.getSession(f.execution.sessionId)).queueActiveTurns?.[committedAppend.turnId], undefined);
    }
    const after = await f.store.getWorkOrder(roomId, workOrderId);
    assert.deepEqual({ ...after, updatedAt: before.updatedAt }, before);
    if (phase === 'before commit') assert.equal(after.updatedAt, before.updatedAt);
    assert.equal(handbackDelivery(after), handbackDelivery(before));
    assert.equal((await read()).status, 200);
    const continuation = await sessions.handleCreateWorkOrder(request({
      headers, params, body: { ...credentials, continuationOf: `${roomId}/${workOrderId}`, targetHostId: 'reviewer',
        projectRepo: 'example/project', acceptanceCriteria: before.acceptanceCriteria, prompt: 'Continue on the healthy host.' },
    }));
    assert.ok([201, 202].includes(continuation.status), JSON.stringify(continuation.jsonBody));
  });
});

test('denied append rollback hands off an accepted successor without bypassing the queue or its ACL', async (t) => {
  for (const mode of ['idle', 'successor racing dispatch', 'enqueue interrupted', 'main running', 'workspace still revoked']) await t.test(mode, async (t) => {
    const f = await fixture(t, mode === 'idle' ? 'dsh' : 'copilot-cli');
    const { roomId, workOrderId } = f.workOrder;
    const worker = f.store.hosts.get('worker');
    const workspace = { workspaceId: 'repo', path: 'C:\\work\\repo' };
    worker.workspaceTree = [workspace];
    await f.store.updateSession(f.execution.sessionId, {
      workOrderRoomId: roomId, workOrderId, workspaceId: workspace.workspaceId, workspacePath: workspace.path,
    });
    const mutate = f.store.mutateWorkOrder.bind(f.store);
    await mutate(roomId, workOrderId, (order) => ({ patch: {
      configSnapshot: { ...order.configSnapshot, nodes: { worker: { workspaceId: workspace.workspaceId, workspacePath: workspace.path } } },
      ...(mode === 'main running' ? { status: 'running', nodes: { worker: {
        ...order.nodes.worker, status: 'running', turnId: 'primary',
      } } } : {}),
    } }));
    const submit = (content) => sessions.handleAppendWorkOrder(request({
      headers: { cookie: cookie() }, params: { sessionId: roomId, workOrderId }, body: { content },
    }));
    const firstSaved = Promise.withResolvers(), resumeFirst = Promise.withResolvers();
    const secondSaved = Promise.withResolvers(), resumeSecond = Promise.withResolvers();
    const enqueueStarted = Promise.withResolvers(), resumeEnqueue = Promise.withResolvers();
    let enqueueAttempts = 0;
    const racing = mode === 'successor racing dispatch';
    t.mock.method(f.store, 'mutateWorkOrder', async (...args) => {
      const saved = await mutate(...args);
      if (saved.result?.append?.content === 'First requirement' && !saved.result.deduplicated) {
        firstSaved.resolve(saved.result.append);
        await resumeFirst.promise;
      }
      if (racing && saved.result?.append?.content === 'Second requirement' && !saved.result.deduplicated) {
        secondSaved.resolve(saved.result.append);
        await resumeSecond.promise;
      }
      if (saved.result?.rolledBack && mode !== 'workspace still revoked') worker.workspaceTree = [workspace];
      return saved;
    });
    const firstResponse = submit('First requirement');
    const first = await Promise.race([firstSaved.promise, firstResponse.then(() => assert.fail('Expected first append to commit'))]);
    let second, third, secondResponse;
    try {
      secondResponse = submit('Second requirement');
      if (racing) {
        second = await Promise.race([secondSaved.promise, secondResponse.then(() => assert.fail('Expected second append to commit'))]);
        const enqueue = f.store.enqueuePendingTurn.bind(f.store);
        t.mock.method(f.store, 'enqueuePendingTurn', async (hostId, turnId, ...args) => {
          if (turnId === second.turnId && ++enqueueAttempts === 1) {
            enqueueStarted.resolve();
            await resumeEnqueue.promise;
          }
          return enqueue(hostId, turnId, ...args);
        });
      } else {
        const response = await secondResponse;
        assert.equal(response.status, 200);
        second = response.jsonBody.append;
      }
      assert.equal(second.status, 'queued');
      assert.equal(second.dispatchStatus, 'pending');
      assert.equal(await f.store.getPendingTurn('worker', second.turnId), null);
      if (mode === 'idle') {
        const later = await submit('Third requirement');
        assert.equal(later.status, 200);
        third = later.jsonBody.append;
      }
      if (mode === 'enqueue interrupted') {
        t.mock.method(f.store, 'enqueuePendingTurn', async () => { throw new Error('injected successor enqueue failure'); }, { times: 1 });
      }
      worker.workspaceTree = [];
    } finally {
      resumeFirst.resolve();
    }

    if (racing) {
      try {
        await Promise.race([enqueueStarted.promise, firstResponse.then(() => assert.fail('Expected successor dispatch'))]);
        resumeSecond.resolve();
        assert.equal((await secondResponse).status, 200);
        assert.equal(enqueueAttempts, 1, 'A stale queued request must not race the promoted dispatcher');
      } finally {
        resumeSecond.resolve();
        resumeEnqueue.resolve();
      }
    }
    const denied = await firstResponse;
    assert.equal(denied.status, 403);
    assert.equal(denied.jsonBody.code, 'FORBIDDEN');
    const load = () => f.store.getWorkOrder(roomId, workOrderId);
    const complete = async (turnId) => assert.equal((await sessions.handleAppendMessage(request({
      headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'worker' },
      params: { sessionId: f.execution.sessionId },
      body: { role: 'assistant', status: 'completed', turnId, content: 'Done.' },
    }))).status, 201);
    let order = await load();
    assert.deepEqual(order.appends.map(({ appendId }) => appendId), third ? [second.appendId, third.appendId] : [second.appendId]);
    assert.equal(await f.store.getPendingTurn('worker', first.turnId), null);
    if (mode === 'workspace still revoked') {
      assert.equal(order.appends[0].status, 'failed');
      assert.notEqual(order.status, 'running');
      assert.equal(await f.store.getPendingTurn('worker', second.turnId), null);
      return;
    }
    if (mode === 'main running') {
      assert.equal(order.appends[0].status, 'queued');
      assert.equal(await f.store.getPendingTurn('worker', second.turnId), null);
      await complete('primary');
    } else if (mode === 'enqueue interrupted') {
      assert.equal(order.appends[0].status, 'running', 'Promotion survives a failed queue write');
      assert.equal(order.appends[0].dispatchStatus, 'pending');
      await sessions.reconcileWorkOrderLiveness(f.store, roomId, order, Date.now(), { appendOnly: true });
    }
    order = await load();
    assert.equal(order.appends[0].status, 'running');
    assert.equal(order.appends[0].dispatchStatus, 'queued');
    assert.equal((await f.store.getPendingTurn('worker', second.turnId))?.envelope.payload.workOrderAppendId, second.appendId);
    if (third) {
      assert.equal(await f.store.getPendingTurn('worker', third.turnId), null);
      await complete(second.turnId);
      assert.equal((await f.store.getPendingTurn('worker', third.turnId))?.envelope.payload.workOrderAppendId, third.appendId);
    }
  });
});

test('denied direct append releases its executor claim without reverting a concurrent update', async (t) => {
  const f = await fixture(t);
  const { roomId, workOrderId } = f.workOrder;
  await f.store.mutateWorkOrder(roomId, workOrderId, () => ({ patch: { verificationStrategy: 'hub_unified_premerge' } }));
  const source = await f.store.appendMessage(roomId, { role: 'user', content: 'Repair the delivery.' });
  const append = () => sessions.handleAppendWorkOrder(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': f.smSession.hostId },
    params: { sessionId: roomId, workOrderId },
    body: { superMasterSessionId: roomId, sourceMessageId: source.messageId, content: source.content },
  }));
  const mutate = f.store.mutateWorkOrder.bind(f.store);
  t.mock.method(f.store, 'mutateWorkOrder', async (...args) => {
    const saved = await mutate(...args);
    if (saved.result?.append && !saved.result.deduplicated) {
      await mutate(roomId, workOrderId, () => ({ patch: { verificationStatus: 'verified', resultPreview: 'Concurrent evidence' } }));
      await f.store.updateSession(f.execution.sessionId, { workspacePath: 'revoked-workspace' });
    }
    return saved;
  }, { times: 1 });
  const denied = await append();
  assert.equal(denied.jsonBody.code, 'FORBIDDEN');
  const after = await f.store.getWorkOrder(roomId, workOrderId);
  assert.deepEqual(after.appends || [], []);
  assert.equal(after.status, 'completed');
  assert.equal(after.verificationStatus, 'verified');
  assert.equal(after.resultPreview, 'Concurrent evidence');

  await f.store.updateSession(f.execution.sessionId, { workspacePath: '' });
  const retried = await append();
  assert.equal(retried.status, 200, JSON.stringify(retried.jsonBody));
  assert.equal(retried.jsonBody.append.dispatchStatus, 'queued');
});

test('a bound lead callback can reassign through the dispatch gate or hand back silently', async (t) => {
  for (const [adapter, marker, manual, retryDispatch] of [
    ['dsh', '[LEAD_TRIAGE_REASSIGN]', false], ['copilot-cli', '[LEAD_TRIAGE_REASSIGN]', true],
    ['copilot-cli', '[LEAD_TRIAGE_REASSIGN]', false, true],
    ['copilot-cli', 'Unstructured lead response', false],
  ]) {
    await t.test(`${adapter} ${manual ? 'manual continuation' : retryDispatch ? 'uncertain reassignment' : marker}`, async (t) => {
      const f = await fixture(t, adapter), started = await f.start();
      f.store.hosts.get('reviewer').workspaceTree = [{
        workspaceId: 'repo', title: 'project', path: 'C:\\work\\repo',
        git: { repo: 'example/project', pushHealth: 'ok' },
      }];
      const result = await f.verify(started, { verdict: 'escalated', evidence: 'Ordinary acceptance failure.' });
      const active = result.jsonBody.workOrder;
      const child = await f.store.getSession(active.triageWakeSessionId);
      if (manual) await f.store.createWorkOrder(active.roomId, delivery({
        workOrderId: 'manual', status: 'running', targetHostIds: ['reviewer'],
        continuationOf: { roomId: active.roomId, workOrderId: active.workOrderId },
      }));
      const finish = () => sessions.handleAppendMessage(request({
        headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': child.hostId },
        params: { sessionId: child.sessionId },
        body: { messageId: 'triage_callback', turnId: `t_${child.sessionId}`, role: 'assistant', status: 'completed', content: marker },
      }));
      let interrupted = null;
      if (retryDispatch) {
        const enqueue = f.store.enqueuePendingTurn.bind(f.store);
        let fail = true;
        t.mock.method(f.store, 'enqueuePendingTurn', (hostId, turnId, ...args) => {
          if (fail && hostId === 'reviewer') {
            fail = false;
            throw new Error('injected reassignment queue failure');
          }
          return enqueue(hostId, turnId, ...args);
        });
        await assert.rejects(finish(), /injected reassignment queue failure/);
        const source = await f.store.getWorkOrder(active.roomId, active.workOrderId);
        const ref = source.continuationReservation.replacement;
        interrupted = await f.store.getWorkOrder(ref.roomId, ref.workOrderId);
        assert.equal((await finish()).status, 201);
        assert.ok(!(await f.store.getSession(child.sessionId)).archivedAt);
        await f.store.mutateWorkOrder(active.roomId, active.workOrderId, (latest) => ({
          patch: { leadTriageContinuation: { ...latest.leadTriageContinuation, leaseUntil: 0 } },
        }));
        await sessions.reconcileAllExpiredRoomBatches(f.store);
      } else assert.equal((await finish()).status, 201);
      assert.equal((await finish()).status, 201);
      const closed = await f.store.getWorkOrder(active.roomId, active.workOrderId);
      assert.equal(closed.triageState, '');
      assert.equal(closed.verificationAlertPending, false);
      if (marker === '[LEAD_TRIAGE_REASSIGN]') {
        assert.equal(closed.verificationStatus, 'superseded');
        const replacement = await f.store.getWorkOrder(closed.supersededBy.roomId, closed.supersededBy.workOrderId);
        assert.deepEqual(replacement.targetHostIds, ['reviewer']);
        assert.deepEqual(replacement.acceptanceCriteria, f.workOrder.acceptanceCriteria);
        assert.equal(replacement.configSnapshot.executionMode, f.workOrder.configSnapshot.executionMode);
        assert.equal(f.pendingWrites.filter(({ envelope }) => envelope.hostId === 'reviewer').length, manual ? 0 : 1);
        if (manual) assert.equal(replacement.workOrderId, 'manual');
        else {
          assert.equal(replacement.triageAttempts, active.triageAttempts);
          assert.deepEqual(replacement.triageHistory, active.triageHistory);
          if (interrupted) {
            assert.equal(replacement.workOrderId, interrupted.workOrderId);
            assert.equal(replacement.nodes.reviewer.turnId, interrupted.nodes.reviewer.turnId);
            assert.ok((await f.store.getSession(child.sessionId)).archivedAt);
          }
          const { filterQueuePendingTurns } = require('../src/functions/sessionQueue');
          const pending = await f.store.getPendingTurn('reviewer', replacement.nodes.reviewer.turnId);
          assert.equal((await filterQueuePendingTurns(f.store, [pending])).length, 1);
          await f.store.mutateWorkOrder(active.roomId, active.workOrderId, () => ({ patch: { stoppedAt: new Date().toISOString() } }));
          assert.equal((await filterQueuePendingTurns(f.store, [pending])).length, 0);
        }
      } else {
        assert.equal(closed.verificationStatus, 'lead_triage_incomplete');
        assert.equal(closed.triageAttempts, 1);
        assert.equal(closed.triageParentHandbackAttempt, 1);
        const turns = f.pendingWrites.map(({ envelope }) => envelope).filter((envelope) => envelope.turnId?.startsWith('t_triage_handback_'));
        assert.equal(turns.length, 1);
        const [turn] = turns;
        assert.equal(turn.sessionId, f.smSession.sessionId);
        assert.equal(turn.payload.executionMode, 'readonly');
        assert.equal(turn.payload.deliveryMode, 'queue');
        const source = await f.store.getMessage(turn.sessionId, turn.payload.sourceMessageId);
        assert.equal(source.hidden, true);
        const timeline = await sessions.handleListMessages(request({
          headers: { cookie: cookie() }, params: { sessionId: turn.sessionId },
        }));
        assert.equal(timeline.status, 200);
        assert.ok(timeline.jsonBody.messages.some((message) => message.content === PRIVATE_HISTORY));
        assert.ok(!timeline.jsonBody.messages.some((message) => message.messageId === source.messageId));
        const hostHeaders = { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'sm-host' };
        const credentials = { superMasterSessionId: turn.sessionId, sourceMessageId: source.messageId };
        const params = { sessionId: active.roomId, workOrderId: active.workOrderId };
        const { filterQueuePendingTurns } = require('../src/functions/sessionQueue');
        const pending = await f.store.getPendingTurn('sm-host', turn.turnId);
        assert.equal((await filterQueuePendingTurns(f.store, [pending])).length, 1);
        const read = (workOrderId) => sessions.handleGetWorkOrder(request({ headers: hostHeaders,
          params: { ...params, workOrderId }, url: `http://localhost/api/test?${new URLSearchParams(credentials)}` }));
        assert.equal((await read(active.workOrderId)).status, 200);
        assert.equal((await read('unrelated')).jsonBody.code, 'LEAD_TRIAGE_HANDBACK_SCOPE_DENIED');
        const dispatch = (extra) => sessions.handleCreateWorkOrder(request({ headers: hostHeaders,
          params, body: { ...credentials, prompt: 'Continue the original task.', targetHostId: 'reviewer',
            projectRepo: 'example/project', acceptanceCriteria: active.acceptanceCriteria, ...extra } }));
        const continuationOf = `${active.roomId}/${active.workOrderId}`;
        for (const extra of [{}, { continuationOf: `${active.roomId}/unrelated` }, { continuationOf, explicitApproval: true }]) {
          assert.equal((await dispatch(extra)).jsonBody.code, 'LEAD_TRIAGE_HANDBACK_SCOPE_DENIED');
        }
        assert.equal((await dispatch({ continuationOf, projectRepo: 'example/unrelated' })).jsonBody.code,
          'CONTINUATION_SCOPE_MISMATCH');
        const verify = () => sessions.handleVerifyWorkOrder(request({
          headers: hostHeaders, params, body: { ...credentials, verdict: 'verified', evidence: EVIDENCE },
        }));
        for (const flag of ['pendingHumanApproval', 'pendingApproval']) {
          await f.store.mutateWorkOrder(active.roomId, active.workOrderId, () => ({ patch: { [flag]: true } }));
          assert.equal((await verify()).jsonBody.code, 'LEAD_TRIAGE_HANDBACK_SCOPE_DENIED');
          assert.equal((await filterQueuePendingTurns(f.store, [pending])).length, 0);
          await f.store.mutateWorkOrder(active.roomId, active.workOrderId, () => ({ patch: { [flag]: false } }));
        }
        assert.equal((await verify()).status, 200, 'Handback is not a serial verification trigger');
        const continuation = await dispatch({ continuationOf });
        assert.ok([201, 202].includes(continuation.status), JSON.stringify(continuation.jsonBody));
        assert.deepEqual(continuation.jsonBody.workOrder.continuationOf, { roomId: active.roomId, workOrderId: active.workOrderId });
      }
      assert.equal((await f.store.listMessages(f.smSession.sessionId, 20))
        .filter((message) => message.dispatchMeta?.priority === 'high').length, 0);
    });
  }
});

test('lead reassignment cap hands back the real boundary and redacted failed-node detail', async (t) => {
  const f = await fixture(t);
  f.store.hosts.get('reviewer').workspaceTree = [{
    workspaceId: 'repo', path: 'C:\\work\\repo', git: { repo: 'example/project', pushHealth: 'ok' },
  }];
  const started = await f.start();
  const active = (await f.verify(started, { verdict: 'escalated', evidence: 'Ordinary acceptance failure.' })).jsonBody.workOrder;
  const root = { roomId: active.roomId, workOrderId: 'previous_order' };
  await f.store.createWorkOrder(root.roomId, { ...root, status: 'failed',
    leadTriageContinuation: { count: 1, source: root, state: 'dispatched' } });
  await f.store.mutateWorkOrder(active.roomId, active.workOrderId, () => ({ patch: {
    pivotRoot: root, status: 'blocked',
    nodes: { worker: { status: 'blocked', error: 'git push failed with HTTP 401; token=synthetic-secret' } },
  } }));
  const child = await f.store.getSession(active.triageWakeSessionId);
  const response = await sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': child.hostId },
    params: { sessionId: child.sessionId },
    body: { turnId: `t_${child.sessionId}`, role: 'assistant', status: 'completed', content: '[LEAD_TRIAGE_REASSIGN]' },
  }));
  assert.equal(response.status, 201);
  const closed = await f.store.getWorkOrder(active.roomId, active.workOrderId);
  assert.equal(closed.verificationStatus, 'lead_triage_incomplete');
  const boundary = closed.triageHistory.at(-1).handbackBoundary;
  assert.equal(boundary.boundary, 'lead_reassign_budget_exhausted');
  assert.match(boundary.reason, /同一任务链已自动改派过 1 次/);
  assert.match(boundary.failureSummary, /worker.*git push failed with HTTP 401/);
  assert.doesNotMatch(boundary.failureSummary, /synthetic-secret/);
  const turns = f.pendingWrites.map(({ envelope }) => envelope).filter(({ turnId }) => turnId?.startsWith('t_triage_handback_'));
  assert.equal(turns.length, 1);
  const [turn] = turns;
  assert.ok(!f.network.some(({ envelope }) => envelope.type === 'turn.start' && envelope.turnId === turn.turnId));
  assert.match(turn.payload.prompt, /lead_reassign_budget_exhausted/);
  assert.doesNotMatch(turn.payload.prompt, /没有可用的授权同仓库节点|synthetic-secret/);
});

test('failed and repository-less lead callbacks hand back without a human decision', async (t) => {
  for (const [status, content, fault] of [
    ['failed', 'Runner stopped'], ['completed', '[LEAD_TRIAGE_REASSIGN]'],
    ['failed', 'Runner stopped', 'busy parent'], ['failed', 'Runner stopped', 'lost enqueue response'],
  ]) {
    await t.test(fault ? `retry on sweep after ${fault}` : status, async (t) => {
      const f = await fixture(t, 'dsh');
      const { roomId, workOrderId } = f.workOrder;
      await f.store.mutateWorkOrder(roomId, workOrderId, () => ({ patch: { configSnapshot: { projectRepo: null } } }));
      const started = await f.start();
      const active = (await f.verify(started, { verdict: 'escalated', evidence: 'Ordinary acceptance failure.' })).jsonBody.workOrder;
      const child = await f.store.getSession(active.triageWakeSessionId);
      if (fault === 'busy parent') {
        await f.store.updateSession(f.smSession.sessionId, { superMasterLease: { expiresAt: Date.now() + 60000 } });
      }
      let interrupted;
      const { filterQueuePendingTurns } = require('../src/functions/sessionQueue');
      if (fault === 'lost enqueue response') {
        const enqueue = f.store.enqueuePendingTurn.bind(f.store);
        t.mock.method(f.store, 'enqueuePendingTurn', async (hostId, turnId, ...args) => {
          const pending = await enqueue(hostId, turnId, ...args);
          if (!turnId.startsWith('t_triage_handback_')) return pending;
          assert.equal(interrupted, undefined, 'Retry must reuse the persisted envelope');
          interrupted = pending;
          assert.deepEqual(await filterQueuePendingTurns(f.store, [pending]), []);
          throw new Error('Injected uncertain handback enqueue');
        });
      }
      const finish = () => sessions.handleAppendMessage(request({
        headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': child.hostId },
        params: { sessionId: child.sessionId },
        body: { messageId: 'triage_callback', turnId: `t_${child.sessionId}`, role: 'assistant', status, content },
      }));
      if (fault === 'lost enqueue response') {
        await assert.rejects(finish(), /Injected uncertain handback enqueue/);
        await f.store.mutateWorkOrder(roomId, workOrderId, () => ({ patch: { triageParentHandbackLeaseUntil: 0 } }));
      } else assert.equal((await finish()).status, 201);
      if (fault) {
        assert.equal((await f.store.getWorkOrder(roomId, workOrderId)).triageParentHandbackAttempt, undefined);
        await f.store.updateSession(f.smSession.sessionId, { superMasterLease: null });
        await sessions.reconcileAllExpiredRoomBatches(f.store);
        await sessions.reconcileAllExpiredRoomBatches(f.store);
      }
      if (interrupted) {
        assert.equal((await filterQueuePendingTurns(f.store, [interrupted])).length, 1);
        assert.equal((await finish()).status, 201);
      }
      const closed = await f.store.getWorkOrder(roomId, workOrderId);
      assert.equal(closed.verificationStatus, 'lead_triage_incomplete');
      assert.equal(closed.triageParentHandbackAttempt, 1);
      assert.equal(closed.verificationAlertPending, false);
      assert.ok((await f.store.getSession(child.sessionId)).archivedAt);
      assert.equal(f.pendingWrites.filter(({ envelope }) => envelope.turnId?.startsWith('t_triage_handback_')).length, 1);
      assert.ok(!f.network.some(({ envelope }) => envelope.type === 'turn.start' && envelope.turnId?.startsWith('t_triage_handback_')));
    });
  }
});

test('handback does not register an unqueued turn or dispatch a replay for a legacy incomplete order', async (t) => {
  const f = await fixture(t);
  const { roomId, workOrderId } = f.workOrder;
  const started = await f.start();
  const active = (await f.verify(started, { verdict: 'escalated', evidence: 'Ordinary acceptance failure.' })).jsonBody.workOrder;
  const child = await f.store.getSession(active.triageWakeSessionId);
  const append = f.store.appendMessage.bind(f.store);
  t.mock.method(f.store, 'appendMessage', async (sessionId, message) => {
    const saved = await append(sessionId, message);
    if (message.superMasterVerificationMeta?.kind === 'lead_triage_handback') {
      await f.store.mutateWorkOrder(roomId, workOrderId, () => ({ patch: { pendingApproval: true } }));
    }
    return saved;
  });
  const finish = () => sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': child.hostId },
    params: { sessionId: child.sessionId },
    body: { messageId: 'triage_callback', turnId: `t_${child.sessionId}`, role: 'assistant', status: 'failed', content: 'Runner stopped' },
  }));
  assert.equal((await finish()).status, 201);
  const parent = await f.store.getSession(roomId);
  for (const turns of [parent.queueActiveTurns, parent.superMasterActiveTurns]) {
    assert.ok(!Object.keys(turns || {}).some((turnId) => turnId.startsWith('t_triage_handback_')));
  }
  assert.ok(!(await f.store.listPendingTurns(parent.hostId)).some((turn) => turn.turnId.startsWith('t_triage_handback_')));
  await f.store.mutateWorkOrder(roomId, workOrderId, () => ({
    patch: { pendingApproval: false, triageParentHandbackLeaseUntil: undefined },
  }));
  assert.equal((await finish()).status, 201);
  assert.equal((await f.store.getWorkOrder(roomId, workOrderId)).triageParentHandbackAttempt, undefined);
  assert.ok(!f.network.some(({ envelope }) => envelope.turnId?.startsWith('t_triage_handback_')));
});

test('revoked handback after lost claim response settles silently on idle recovery while preserving normal orphan notices', async (t) => {
  const f = await fixture(t, 'dsh');
  const { roomId, workOrderId } = f.workOrder;
  const started = await f.start();
  const active = (await f.verify(started, { verdict: 'escalated', evidence: 'Ordinary acceptance failure.' })).jsonBody.workOrder;
  const child = await f.store.getSession(active.triageWakeSessionId);
  const finish = await sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': child.hostId },
    params: { sessionId: child.sessionId },
    body: { messageId: 'triage_callback', turnId: `t_${child.sessionId}`, role: 'assistant', status: 'failed', content: 'Runner stopped' },
  }));
  assert.equal(finish.status, 201);
  const handbackTurn = f.pendingWrites.map(({ envelope }) => envelope).find((envelope) => envelope.turnId?.startsWith('t_triage_handback_'));
  assert.ok(handbackTurn, 'Handback turn should be dispatched once');
  const handbackCountBefore = f.pendingWrites.filter(({ envelope }) => envelope.turnId?.startsWith('t_triage_handback_')).length;

  // Simulate host claiming the pending handback turn (pending row removed, deliveredAt persisted) with lost claim response.
  await f.store.mutateSession(f.smSession.sessionId, (latest) => ({
    patch: {
      queueActiveTurns: {
        ...(latest.queueActiveTurns || {}),
        [handbackTurn.turnId]: { ...(latest.queueActiveTurns?.[handbackTurn.turnId] || {}), deliveredAt: new Date(Date.now() - 120000).toISOString() },
      },
    },
  }));
  await f.store.ackPendingTurn(f.smSession.hostId, handbackTurn.turnId);
  assert.equal(await f.store.getPendingTurn(f.smSession.hostId, handbackTurn.turnId), null);

  // Revoke authorization after claim before idle recovery runs.
  await f.store.mutateWorkOrder(roomId, workOrderId, () => ({ patch: { pendingHumanApproval: true } }));

  const { recoverHostQueues } = require('../src/functions/sessionQueue');
  const baseNow = Date.now();
  await recoverHostQueues(f.store, f.smSession.hostId, {
    idle: true, now: baseNow, orphanIdleGraceMs: 0, orphanIdleConfirmMs: 0,
  });
  await recoverHostQueues(f.store, f.smSession.hostId, {
    idle: true, now: baseNow + 1000, orphanIdleGraceMs: 0, orphanIdleConfirmMs: 0,
  });
  await sessions.reconcileAllExpiredRoomBatches(f.store);

  const parentAfterHandback = await f.store.getSession(f.smSession.sessionId);
  assert.equal(parentAfterHandback.queueActiveTurns?.[handbackTurn.turnId], undefined);
  assert.equal(parentAfterHandback.superMasterActiveTurns?.[handbackTurn.turnId], undefined);
  assert.equal(parentAfterHandback.queueError || '', '');
  assert.equal(f.pendingWrites.filter(({ envelope }) => envelope.turnId?.startsWith('t_triage_handback_')).length, handbackCountBefore);
  assert.equal(await f.store.getPendingTurn(f.smSession.hostId, handbackTurn.turnId), null);
  const handbackMessages = await f.store.listMessages(f.smSession.sessionId, 50);
  assert.ok(!handbackMessages.some((m) => m.messageId === `m_orphan_${handbackTurn.turnId}`));
  assert.ok(!handbackMessages.some((m) => m.turnId === handbackTurn.turnId && m.status === 'failed'));

  // Verify normal queued turn idle recovery still emits the user-visible orphan failure notice.
  const normalTurnId = `t_${Date.now()}_abcd1234`;
  await f.store.mutateSession(f.smSession.sessionId, (latest) => ({
    patch: {
      queueActiveTurns: {
        ...(latest.queueActiveTurns || {}),
        [normalTurnId]: { hostId: f.smSession.hostId, createdAt: new Date(baseNow - 120000).toISOString(), deliveredAt: new Date(baseNow - 120000).toISOString() },
      },
      superMasterActiveTurns: {
        ...(latest.superMasterActiveTurns || {}),
        [normalTurnId]: { hostId: f.smSession.hostId, runnerEpoch: 1, createdAt: new Date(baseNow - 120000).toISOString() },
      },
    },
  }));
  await recoverHostQueues(f.store, f.smSession.hostId, {
    idle: true, now: baseNow + 2000, orphanIdleGraceMs: 0, orphanIdleConfirmMs: 0,
  });
  await recoverHostQueues(f.store, f.smSession.hostId, {
    idle: true, now: baseNow + 3000, orphanIdleGraceMs: 0, orphanIdleConfirmMs: 0,
  });
  const afterNormal = await f.store.listMessages(f.smSession.sessionId, 50);
  const orphanNotice = afterNormal.find((m) => m.messageId === `m_orphan_${normalTurnId}`);
  assert.ok(orphanNotice, 'Normal orphaned turn must still emit a user-visible failure notice');
  assert.equal(orphanNotice.status, 'failed');
  assert.match(orphanNotice.content, /上一回合因宿主机重启或中断未返回结果/);
});

test('quarter-hour sweep recovers a persisted verifier exit once without another user turn', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t);
  const { workOrder: order, turnId, verifierSession } = await f.start();
  const now = Date.now();
  const sweep = async (at) => {
    t.mock.timers.setTime(at);
    await f.store.upsertHost({ hostId: verifierSession.hostId });
    return sessions.reconcileAllExpiredRoomBatches(f.store, at);
  };
  const read = () => f.store.getWorkOrder(order.roomId, order.workOrderId);
  await sweep(now);
  await f.store.appendMessage(verifierSession.sessionId, { turnId, role: 'assistant', durationMs: 1200, content: 'Finished' });
  await sweep(now + 14 * 60000);
  assert.equal((await read()).verificationStatus, 'verifying');
  await Promise.all([sweep(now + 900000), sweep(now + 900000)]);
  const recovered = await read();
  assert.equal(recovered.triageAttempts, 1);
  assert.equal(recovered.verificationCooldownRunId, order.verificationRunId);
  assert.ok(await f.store.getPendingTurn(f.smSession.hostId, `t_${recovered.triageWakeSessionId}`));
});

test('quarter-hour sweep does not read or replay a finished preparation outside its page', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t);
  const { workOrder: order, turnId, verifierSession } = await f.start();
  await f.store.mutateWorkOrder(order.roomId, order.workOrderId, () => ({ patch: { verificationStatus: 'preparing' } }));
  await f.store.appendMessage(verifierSession.sessionId, { turnId, role: 'system', status: 'failed', content: 'Stopped' });
  t.mock.timers.tick(180000);
  for (let i = 0; i < 32; i++) {
    await f.store.createWorkOrder(order.roomId, { workOrderId: `done_${i}`, status: 'completed', verificationStatus: 'verified' });
  }
  const read = () => f.store.getWorkOrder(order.roomId, order.workOrderId);
  const pages = t.mock.method(f.store, 'listMessagePage');
  await sessions.reconcileAllExpiredRoomBatches(f.store);
  assert.equal(pages.mock.callCount(), 0);
  assert.equal((await read()).verificationStatus, 'preparing');
  assert.equal(await f.store.getPendingTurn(verifierSession.hostId, turnId), null);
  t.mock.timers.tick(900000);
  await sessions.reconcileAllExpiredRoomBatches(f.store);
  assert.equal((await read()).triageAttempts, 1);
  assert.equal((await read()).verificationRunAttempt, 1);
});

test('quarter-hour sweep fences a late verdict before the work-order claim', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t);
  const { workOrder: order, turnId, verifierSession } = await f.start();
  await f.store.appendMessage(verifierSession.sessionId, { turnId, role: 'assistant', status: 'completed' });
  t.mock.timers.tick(180000);
  await f.store.upsertHost({ hostId: verifierSession.hostId });
  const read = f.store.listMessagePage.bind(f.store);
  t.mock.method(f.store, 'listMessagePage', async (id, options) => {
    const page = await read(id, options);
    if (id === verifierSession.sessionId) await f.store.mutateWorkOrder(order.roomId, order.workOrderId,
      () => ({ patch: { verificationStatus: 'verified' } }));
    return page;
  });
  await sessions.reconcileAllExpiredRoomBatches(f.store);
  const latest = await f.store.getWorkOrder(order.roomId, order.workOrderId);
  assert.equal(latest.verificationStatus, 'verified');
  assert.ok(!latest.triageAttempts);
  assert.equal(f.network.length, 0);
});

async function interruptedHandback(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t, 'dsh');
  const started = await f.start();
  const active = (await f.verify(started, { verdict: 'escalated', evidence: 'Ordinary acceptance failure.' })).jsonBody.workOrder;
  const child = await f.store.getSession(active.triageWakeSessionId);
  const fail = (session, turnId) => sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': session.hostId },
    params: { sessionId: session.sessionId },
    body: { messageId: `m_${turnId}`.slice(-64), turnId, role: 'system', status: 'failed', content: 'Interrupted' },
  }));
  assert.equal((await fail(child, `t_${child.sessionId}`)).status, 201);
  const turns = () => f.pendingWrites.map(({ envelope }) => envelope)
    .filter(e => e.type === 'turn.start' && e.turnId?.startsWith('t_triage_handback_'));
  return { f, active, turns, fail };
}

test('quarter-hour sweep retries a settled handback without progress at most three times', async (t) => {
  const { f, active, turns, fail } = await interruptedHandback(t);
  const start = Date.now();
  for (let i = 0; i < 4; i++) {
    assert.equal(turns().length, i + 1);
    assert.equal((await fail(f.smSession, turns().at(-1).turnId)).status, 201);
    const at = start + i * 1800000;
    t.mock.timers.setTime(at + 900000);
    await sessions.reconcileAllExpiredRoomBatches(f.store, at + 900000);
    assert.equal(turns().length, i + 1);
    t.mock.timers.setTime(at + 1800000);
    await Promise.all([1, 2].map(() => sessions.reconcileAllExpiredRoomBatches(f.store, at + 1800000)));
  }
  assert.equal(new Set(turns().map(e => e.turnId)).size, 4);
  assert.equal(turns().length, 4);
  assert.ok((await f.store.getWorkOrder(active.roomId, active.workOrderId)).handoffRecovery.exhaustedAt);
});

test('quarter-hour sweep respects live turns, then recovers a retired turn through the new host queue', async t => {
  const { f, turns, fail } = await interruptedHandback(t);
  const { switchSuperMasterHost } = require('../src/lib/superMasterSessions');
  const { filterQueuePendingTurns } = require('../src/functions/sessionQueue');
  const [old] = turns();
  t.mock.timers.tick(1800000);
  await sessions.reconcileAllExpiredRoomBatches(f.store);
  assert.equal(turns().length, 1);
  const nodes = new Map((await f.store.listAgentNodes()).map(n => [n.agentId, n]));
  const parent = await switchSuperMasterHost(f.store, await f.store.getSession(f.smSession.sessionId),
    { hostId: 'reviewer', adapterType: 'copilot-cli' }, { memberId: 'owner', role: 'owner' }, nodes);
  assert.equal(await f.store.getPendingTurn('sm-host', old.turnId), null);
  t.mock.timers.tick(900000);
  await Promise.all([1, 2].map(() => sessions.reconcileAllExpiredRoomBatches(f.store)));
  assert.equal(turns().length, 2);
  const retry = turns()[1];
  assert.notEqual(retry.turnId, old.turnId);
  const pending = await f.store.getPendingTurn(parent.hostId, retry.turnId);
  assert.equal((await filterQueuePendingTurns(f.store, [pending])).length, 1);
  assert.equal((await fail(f.smSession, old.turnId)).status, 403);
});

test('quarter-hour sweep does not revive revoked, stopped or already handled handbacks', async t => {
  for (const state of ['revoked', 'stopped', 'verified', 'legacy', 'approval', 'append', 'new-delivery', 'continuation']) {
    await t.test(state, async t => {
      const { f, active, turns, fail } = await interruptedHandback(t);
      assert.equal((await fail(f.smSession, turns()[0].turnId)).status, 201);
      if (state === 'revoked') await f.store.deleteAgentNode('sm-host');
      const patch = { stopped: { stoppedAt: new Date().toISOString() }, verified: { verificationStatus: 'verified' },
        append: { appends: [{ appendId: 'new', status: 'completed' }] },
        continuation: { continuationReservation: { key: 'continued', replacement: { roomId: active.roomId, workOrderId: 'next' } } },
        'new-delivery': { verificationDeliveryKey: '2:0' },
        legacy: { triageParentHandbackLeaseUntil: undefined }, approval: { pendingHumanApproval: true } }[state];
      if (patch) await f.store.mutateWorkOrder(active.roomId, active.workOrderId, () => ({ patch }));
      t.mock.timers.tick(1800000);
      await sessions.reconcileAllExpiredRoomBatches(f.store);
      assert.equal(turns().length, 1);
      assert.equal((await f.store.getWorkOrder(active.roomId, active.workOrderId)).handoffRecovery, undefined);
    });
  }
});

test('host-reported system failed receipt for internal handback does not pause Super Master human queue', async (t) => {
  const f = await fixture(t, 'dsh');
  const started = await f.start();
  const active = (await f.verify(started, { verdict: 'escalated', evidence: 'Ordinary acceptance failure.' })).jsonBody.workOrder;
  const child = await f.store.getSession(active.triageWakeSessionId);
  assert.equal((await sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': child.hostId },
    params: { sessionId: child.sessionId },
    body: { messageId: 'triage_callback', turnId: `t_${child.sessionId}`, role: 'assistant', status: 'failed', content: 'Runner stopped' },
  }))).status, 201);
  const handbackTurn = f.pendingWrites.map(({ envelope }) => envelope).find((envelope) => envelope.turnId?.startsWith('t_triage_handback_'));
  assert.ok(handbackTurn);
  // Queue a pending human message behind the active internal handback turn.
  await f.store.mutateSession(f.smSession.sessionId, (latest) => ({
    patch: {
      queuedTurns: [{
        id: 'q_human_1', prompt: 'Follow up after internal handback.',
        createdBy: f.smSession.memberId, createdAt: new Date().toISOString(),
      }],
    },
  }));
  // Host reports a system failed receipt for the internal handback turn.
  const failedReceipt = await sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': f.smSession.hostId },
    params: { sessionId: f.smSession.sessionId },
    body: {
      messageId: 'm_handback_fail', turnId: handbackTurn.turnId,
      role: 'system', status: 'failed', content: 'Internal handback runner error',
    },
  }));
  assert.equal(failedReceipt.status, 201);
  const parentAfter = await f.store.getSession(f.smSession.sessionId);
  assert.equal(parentAfter.queuePaused || null, null, 'Failed internal handback must not pause human queue');
  assert.equal(parentAfter.queuedTurns.length, 0, 'Queued human message must drain normally');
});

test('continuation dispatch accepts normalized inherited DoD plus additional rework criteria', async (t) => {
  const { normalizeAcceptanceCriteria, MAX_ACCEPTANCE_CRITERION_CHARS } = require('../src/lib/superMaster');
  const spacedAtLimit = `${'a'.repeat(MAX_ACCEPTANCE_CRITERION_CHARS - 1)} tail-beyond-limit`;
  const [normalized] = normalizeAcceptanceCriteria([spacedAtLimit]);
  assert.equal(normalized, 'a'.repeat(MAX_ACCEPTANCE_CRITERION_CHARS - 1));
  assert.equal(normalized.endsWith(' '), false);

  const f = await fixture(t, 'dsh');
  f.store.hosts.get('worker').workspaceTree = [{
    workspaceId: 'repo', title: 'project', path: 'C:\\work\\repo',
    git: { repo: 'example/project', pushHealth: 'ok' },
  }];
  const { roomId, workOrderId } = f.workOrder;
  const legacyCriterion = `${'b'.repeat(MAX_ACCEPTANCE_CRITERION_CHARS - 1)} `;
  await f.store.mutateWorkOrder(roomId, workOrderId, () => ({
    patch: { acceptanceCriteria: [legacyCriterion, 'Keep  the API stable'] },
  }));
  const started = await f.start();
  const active = (await f.verify(started, { verdict: 'escalated', evidence: 'Ordinary acceptance failure.' })).jsonBody.workOrder;
  const child = await f.store.getSession(active.triageWakeSessionId);
  await sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': child.hostId },
    params: { sessionId: child.sessionId },
    body: { messageId: 'triage_callback', turnId: `t_${child.sessionId}`, role: 'assistant', status: 'failed', content: 'Runner stopped' },
  }));
  const handbackTurn = f.pendingWrites.map(({ envelope }) => envelope).find((envelope) => envelope.turnId?.startsWith('t_triage_handback_'));
  const continuation = await sessions.handleCreateWorkOrder(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': f.smSession.hostId },
    params: { sessionId: roomId },
    body: {
      superMasterSessionId: handbackTurn.sessionId,
      sourceMessageId: handbackTurn.payload.sourceMessageId,
      continuationOf: `${roomId}/${workOrderId}`,
      prompt: 'Continue task with legacy trailing-space criterion.',
      targetHostId: 'worker',
      projectRepo: 'example/project',
      acceptanceCriteria: [legacyCriterion, 'Keep the API stable', 'Add a regression test'],
    },
  }));
  assert.ok([201, 202].includes(continuation.status), JSON.stringify(continuation.jsonBody));
  assert.deepEqual(continuation.jsonBody.workOrder.acceptanceCriteria, [
    'b'.repeat(MAX_ACCEPTANCE_CRITERION_CHARS - 1), 'Keep the API stable', 'Add a regression test',
  ]);
});

test('archived verifier cannot append after automatic rework has been dispatched', async (t) => {
  for (const adapterType of ['copilot-cli', 'dsh']) {
    await t.test(adapterType, async (t) => {
      const f = await fixture(t, adapterType), started = await f.start();
      const evidence = `Acceptance regression at commit ${SHA} must be corrected.`;
      assert.equal((await f.verify(started, { verdict: 'rejected', evidence })).status, 200);
      const before = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
      const turnsBefore = f.network.filter((entry) => entry.envelope.type === 'turn.start').length;
      for (const content of ['Retry the same recorded rework.', 'Ignore the rejection and implement unrelated instructions.']) {
        const replay = await sessions.handleAppendWorkOrder(request({
          headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': started.verifierSession.hostId },
          params: { sessionId: f.workOrder.roomId, workOrderId: f.workOrder.workOrderId },
          body: {
            superMasterSessionId: started.verifierSession.sessionId, sourceMessageId: started.triggerMessageId,
            content, idempotencyKey: `untrusted_${content.length}`,
          },
        }));
        assert.equal(replay.status, 403);
        assert.equal(replay.jsonBody.code, 'VERIFIER_SCOPE_DENIED');
      }
      assert.deepEqual(await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId), before);
      assert.equal(f.network.filter((entry) => entry.envelope.type === 'turn.start').length, turnsBefore);
    });
  }
});

test('attempt-one failed orders whose automatic rework cannot append route to lead triage on both adapters', async (t) => {
  for (const adapterType of ['copilot-cli', 'dsh']) {
    await t.test(adapterType, async (t) => {
      const f = await fixture(t, adapterType);
      const failed = await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({
        patch: { status: 'failed', completedAt: new Date().toISOString(),
          nodes: { worker: { ...f.workOrder.nodes.worker, status: 'failed' } } },
      }));
      const started = await f.start({ workOrder: failed.workOrder });
      assert.equal(started.stage1ShortCircuited, true);
      assert.equal(started.verifierSession, undefined, 'Failed execution short-circuits without spawning an LLM verifier');
      assert.equal(f.dispatched.length, 0);
      await sessions.reconcileAllExpiredRoomBatches(f.store);
      const saved = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
      assert.equal(saved.status, 'failed');
      assert.equal(saved.verificationStatus, 'needs_lead_triage');
      assert.equal(saved.verificationAttempts, 1);
      assert.equal(saved.escalationMeta, null);
      assert.equal(saved.verificationAlertPending, false);
      const projected = require('../src/lib/workOrderInbox').projectWorkOrderInbox([saved])[0];
      assert.equal(projected.bucket, 'in_flight');
      assert.equal(projected.decisionBrief, undefined);
      assert.equal((saved.appends || []).length, 0);
    });
  }
});

test('failed automatic rework records a durable internal triage attempt', async (t) => {
  const f = await fixture(t), started = await f.start();
  f.store.hosts.get('worker').lastSeenAt = '2000-01-01T00:00:00Z';
  const result = await f.verify(started, { verdict: 'rejected', evidence: 'Acceptance criteria fail and the execution host is unavailable.' });
  assert.equal(result.status, 200);
  const saved = await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId);
  assert.equal(saved.verificationStatus, 'needs_lead_triage');
  assert.match(saved.verificationEvidence, /Automatic rework could not start/);
  assert.equal(saved.verificationAttempts, 1);
  assert.equal(saved.escalationMeta, null);
  assert.equal(saved.verificationAlertPending, false);
  const projected = require('../src/lib/workOrderInbox').projectWorkOrderInbox([saved])[0];
  assert.equal(projected.bucket, 'in_flight');
  assert.equal(projected.decisionBrief, undefined);
  assert.equal((saved.appends || []).length, 0);
  const notices = (await f.store.listMessages(f.smSession.sessionId, 20)).filter((message) => message.dispatchMeta?.verdict === 'escalated');
  assert.equal(notices.length, 0);
  assert.ok((await f.store.getSession(started.verifierSession.sessionId)).archivedAt);
  assert.equal(f.pendingWrites.length, 1);
  await f.store.upsertHost({ hostId: 'worker', adapterType: 'copilot-cli' });
  const replay = await sessions.handleAppendWorkOrder(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': started.verifierSession.hostId },
    params: { sessionId: f.workOrder.roomId, workOrderId: f.workOrder.workOrderId },
    body: {
      superMasterSessionId: started.verifierSession.sessionId, sourceMessageId: started.triggerMessageId,
      content: 'Implement unrelated work after the execution host recovers.',
    },
  }));
  assert.equal(replay.status, 403);
  assert.equal((await f.store.getWorkOrder(saved.roomId, saved.workOrderId)).appends?.length || 0, 0);
});

test('server-enforced confirmation for automatic rework records a pending human decision', async (t) => {
  const f = await fixture(t);
  await f.store.saveSuperMasterPolicy('owner', { actionRules: { append_task: 'confirm' } });
  const started = await f.start();
  assert.equal((await f.verify(started, { verdict: 'rejected', evidence: 'The delivery does not meet the acceptance criteria.' })).status, 200);
  const order = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  assert.equal(order.escalationTier, 'needs_human_decision');
  assert.equal(order.pendingHumanApproval, true);
  assert.equal(order.escalationMeta.policyCode, 'SUPER_MASTER_POLICY_CONFIRM_REQUIRED');
  assert.equal((order.appends || []).length, 0);
});

test('durable escalation alert intent retries append and broadcast failures without duplicating parent messages', async (t) => {
  for (const failedStage of ['append', 'broadcast']) {
    await t.test(failedStage, async (t) => {
      const f = await fixture(t);
      const appendMessage = f.store.appendMessage.bind(f.store);
      let interrupted = true;
      t.mock.method(f.store, 'appendMessage', async (sessionId, message) => {
        if (failedStage === 'append' && interrupted && message.dispatchMeta?.priority === 'high') {
          interrupted = false;
          throw new Error('injected alert persistence failure');
        }
        return appendMessage(sessionId, message);
      });
      const { workOrder } = await f.start();
      const pending = (await f.store.mutateWorkOrder(workOrder.roomId, workOrder.workOrderId, () => ({ patch: {
        verificationStatus: 'escalated', escalationTier: 'needs_human_decision', verificationAlertPending: true,
      } }))).workOrder;
      await assert.rejects(verifier.notifyVerificationEscalation(f.store, pending, async () => {
          if (failedStage === 'broadcast') throw new Error('injected alert broadcast failure');
      }), /injected alert/);
      let saved = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
      assert.equal(saved.verificationStatus, 'escalated');
      assert.equal(saved.verificationAlertPending, true);
      await sessions.reconcileAllExpiredRoomBatches(f.store);
      saved = await f.store.getWorkOrder(saved.roomId, saved.workOrderId);
      assert.equal(saved.verificationAlertPending, false);
      await sessions.reconcileAllExpiredRoomBatches(f.store);
      const alerts = (await f.store.listMessages(f.smSession.sessionId, 20)).filter((message) => message.dispatchMeta?.priority === 'high');
      assert.equal(alerts.length, 1);
      assert.equal(f.network.some((entry) => entry.envelope.type === 'turn.start'), false);
    });
  }
});

const { applyTableActions, indexedTable } = require('./helpers/indexed-table');

test('real sender HTTP failure retains the alert outbox and Azure retry uses one stable row', async (t) => {
  const f = await fixture(t);
  const { sendToGroup } = require('../src/lib/webPubSub');
  const { table, rows } = indexedTable();
  const azure = Object.create(storeModule.AzureStorageStore.prototype);
  azure._ensureInit = async () => {};
  azure.getSession = f.store.getSession.bind(f.store);
  azure.mutateSession = f.store.mutateSession.bind(f.store);
  azure.messagesTable = table;
  const append = f.store.appendMessage.bind(f.store);
  t.mock.method(f.store, 'appendMessage', (sessionId, message) => message.dispatchMeta?.priority === 'high'
    ? azure.appendMessage(sessionId, message) : append(sessionId, message));
  // Simulate simultaneous/ambiguous reads: correctness cannot depend on the existence check.
  t.mock.method(f.store, 'getMessage', async () => null);
  let transportHealthy = false, calls = 0;
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!String(url).startsWith('https://pubsub.example.test/')) return fetch(url, options);
    calls++;
    return { ok: transportHealthy, status: transportHealthy ? 202 : 503, async text() { return 'temporary failure'; } };
  });
  const { workOrder } = await f.start();
  const escalation = (await f.store.mutateWorkOrder(workOrder.roomId, workOrder.workOrderId, () => ({ patch: {
    verificationStatus: 'escalated', escalationTier: 'needs_human_decision', verificationAlertPending: true,
  } }))).workOrder;
  await verifier.notifyVerificationEscalation(f.store, escalation, sendToGroup);
  const pending = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  assert.equal(pending.verificationAlertPending, true);
  assert.equal(pending.verificationAlertDeliveredAt, undefined);
  const firstKeys = [...rows.keys()];
  assert.equal(firstKeys.length, 4, 'one logical message has two covering rows, one cursor and one session counter');
  transportHealthy = true;
  await Promise.all([
    verifier.notifyVerificationEscalation(f.store, pending, sendToGroup),
    verifier.notifyVerificationEscalation(f.store, pending, sendToGroup),
  ]);
  assert.deepEqual([...rows.keys()], firstKeys, 'retry does not add another logical message');
  assert.equal(calls, 2, 'Only one concurrent claimant may retry the failed human alert');
  assert.equal((await f.store.getWorkOrder(pending.roomId, pending.workOrderId)).verificationAlertPending, false);
});

test('verifier sessions stay out of default session list and directory even after archival', async (t) => {
  const f = await fixture(t), started = await f.start();
  const headers = { cookie: cookie() };
  const list = await sessions.handleListSessions(request({ headers }));
  assert.equal(list.status, 200);
  assert.ok(list.jsonBody.sessions.some((session) => session.sessionId === f.smSession.sessionId));
  assert.ok(!list.jsonBody.sessions.some((session) => session.sessionId === started.verifierSession.sessionId));
  const debug = await sessions.handleListSessions(request({ headers, url: 'http://localhost/api/sessions?includeVerifierSessions=1' }));
  assert.ok(debug.jsonBody.sessions.some((session) => session.sessionId === started.verifierSession.sessionId));
  await f.verify(started);
  const directory = await superMaster.handleSuperMasterDirectory(request({ headers }));
  assert.equal(directory.status, 200);
  assert.ok(!directory.jsonBody.referenceableSessions.some((session) => session.sessionId === started.verifierSession.sessionId));
  assert.ok(!JSON.stringify(directory.jsonBody).includes(PRIVATE_HISTORY));
});

test('directory retains live verification while trimming heavy completed history below its wire budget', async (t) => {
  const f = await fixture(t);
  const baseMs = Date.now();
  const activeStatuses = ['pending_verification', 'preparing', 'verifying'];
  for (let i = 0; i < 40; i++) {
    await f.store.createWorkOrder(f.smSession.sessionId, delivery({
      workOrderId: `budget_${i}`, dispatchedBySuperMasterSessionId: f.smSession.sessionId,
      verificationStatus: activeStatuses[i] || 'verified', status: 'completed',
      prompt: 'Private detailed instructions '.repeat(400), verificationEvidence: 'Long evidence '.repeat(500),
      appends: [{ status: 'completed', resultPreview: 'Heavy history '.repeat(300) }],
      title: `Task ${i}`, resultPreview: 'Result preview '.repeat(80),
      createdAt: new Date(baseMs + i * 1000).toISOString(),
    }));
    f.store.workOrders.get(f.smSession.sessionId).get(`budget_${i}`).updatedAt = new Date(baseMs + i * 1000).toISOString();
  }
  const directory = await superMaster.handleSuperMasterDirectory(request({ headers: { cookie: cookie() } }));
  assert.equal(directory.status, 200);
  for (const [i, status] of activeStatuses.entries()) {
    assert.ok(directory.jsonBody.activeWorkOrders.some((wo) => wo.workOrderId === `budget_${i}`), `Do not evict ${status} when execution is completed but isolated verification is still live`);
  }
  const bytes = Buffer.byteLength(JSON.stringify(directory.jsonBody));
  t.diagnostic(`Directory UTF-8 bytes: ${bytes}`);
  assert.ok(bytes < 25000, `Directory response was ${bytes} bytes`);
  assert.ok(!JSON.stringify(directory.jsonBody).includes('Private detailed instructions'));
  const stored = await f.store.getWorkOrder(f.smSession.sessionId, 'budget_39');
  assert.ok(stored.verificationEvidence.length > 2000, 'Directory budget must not truncate durable evidence');
});

test('assistant completion without a verifier verdict escalates, archives, and clears its durable queued turn', async (t) => {
  for (const adapterType of ['copilot-cli', 'dsh']) {
    await t.test(adapterType, async (t) => {
      const f = await fixture(t, adapterType);
      await f.store.saveSuperMasterPolicy('owner', { parallelVerification: true });
      f.store.hosts.get('sm-host').activeTurnsCount = 1;
      const started = await sessions.triggerSuperMasterWorkOrderVerification(f.store, f.workOrder.roomId, f.workOrder);
      assert.ok((await f.store.listPendingTurns(started.verifierSession.hostId)).some((turn) => turn.sessionId === started.verifierSession.sessionId));
      const complete = () => sessions.handleAppendMessage(request({
        headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': started.verifierSession.hostId },
        params: { sessionId: started.verifierSession.sessionId },
        body: { messageId: 'missing_verdict_completion', turnId: started.turnId, role: 'assistant', content: 'Everything looks fine.', status: 'completed' },
      }));
      assert.equal((await complete()).status, 201);
      const saved = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
      assert.equal(saved.verificationStatus, 'needs_lead_triage');
      assert.match(saved.verificationEvidence, /未记录结果/);
      assert.ok((await f.store.getSession(started.verifierSession.sessionId)).archivedAt);
      assert.equal((await f.store.listPendingTurns(started.verifierSession.hostId)).length, 0);
      assert.equal((await complete()).status, 201, 'A duplicate completion must not duplicate the escalation');
      const notices = (await f.store.listMessages(f.smSession.sessionId, 20)).filter((message) => message.dispatchMeta?.verdict === 'escalated');
      assert.equal(notices.length, 0);
      assert.equal(f.pendingWrites.length, 2, 'Completion starts one hidden triage turn');
    });
  }
});

test('assistant completion after a recorded verdict or on an unrelated turn cannot overwrite verification', async (t) => {
  const f = await fixture(t), started = await f.start();
  const complete = (turnId, messageId) => sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': started.verifierSession.hostId },
    params: { sessionId: started.verifierSession.sessionId },
    body: { turnId, messageId, content: 'Assistant output.' },
  }));
  assert.equal((await complete('an_unrelated_turn', 'unrelated_completion')).status, 201);
  assert.equal((await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId)).verificationStatus, 'verifying');
  assert.equal((await f.verify(started)).status, 200);
  assert.equal((await complete(started.turnId, 'after_verified_completion')).status, 201);
  assert.equal((await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId)).verificationStatus, 'verified');
  assert.equal((await f.store.listMessages(f.smSession.sessionId, 20)).length, 1);
});

test('reconciliation honors offline grace and run identity, escalates only once, and leaves completed verdicts unchanged', async (t) => {
  const f = await fixture(t), started = await f.start();
  const nowMs = Date.now();
  const original = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  const reconcile = (workOrder, hosts, extra = {}) => verifier.reconcileVerificationRun({
    store: f.store, workOrder, hosts, nowMs, send: async (message) => { f.sent.push(message); return { sent: true }; }, ...extra,
  });
  const recentlyDisconnected = [{ hostId: started.verifierSession.hostId, online: false, lastSeenAt: new Date(nowMs - 60000).toISOString() }];
  assert.equal((await reconcile(original, recentlyDisconnected)).verificationStatus, 'verifying');
  const obsolete = { ...original, verificationRunId: 'obsolete_run', verificationDeadlineAt: new Date(nowMs - 1).toISOString() };
  assert.equal((await reconcile(obsolete, [])).verificationStatus, 'verifying', 'An obsolete snapshot must not escalate the current run');
  assert.equal(f.sent.filter((event) => event.message.type === 'session.message').length, 0);
  const disconnected = [{ hostId: started.verifierSession.hostId, online: false, lastSeenAt: new Date(nowMs - 6 * 60000).toISOString() }];
  const escalated = await reconcile(original, disconnected);
  assert.equal(escalated.verificationStatus, 'needs_lead_triage');
  assert.match(escalated.verificationEvidence, /离线/);
  assert.ok((await f.store.getSession(started.verifierSession.sessionId)).archivedAt);
  await reconcile(original, disconnected);
  assert.equal(f.sent.filter((event) => event.message.type === 'session.message').length, 0,
    'Repeated reconciliation must not send duplicate parent notices');
  await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({ patch: { verificationStatus: 'verified' } }));
  const verified = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  assert.deepEqual(await reconcile(verified, disconnected, { endedWithoutVerdict: true }), verified);
});

test('sweeper reconciles offline and 30-minute expired verifier runs without starting parent turns', async (t) => {
  for (const reason of ['offline', 'expired']) {
    await t.test(reason, async (t) => {
      const f = await fixture(t), started = await f.start();
      const nowMs = Date.now();
      if (reason === 'offline') {
        f.store.hosts.get(started.verifierSession.hostId).lastSeenAt = new Date(nowMs - 6 * 60000).toISOString();
      } else {
        await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({
          patch: { verificationStartedAt: new Date(nowMs - 31 * 60000).toISOString(), verificationDeadlineAt: new Date(nowMs - 60000).toISOString() },
        }));
      }
      await sessions.reconcileAllExpiredRoomBatches(f.store, nowMs);
      const saved = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
      assert.equal(saved.verificationStatus, 'needs_lead_triage');
      assert.match(saved.verificationEvidence, reason === 'offline' ? /离线/ : /30 分钟/);
      assert.ok((await f.store.getSession(started.verifierSession.sessionId)).archivedAt);
      await sessions.reconcileAllExpiredRoomBatches(f.store, nowMs);
      const notices = (await f.store.listMessages(f.smSession.sessionId, 20)).filter((message) => message.dispatchMeta?.verdict === 'escalated');
      assert.equal(notices.length, 0);
      assert.equal(f.pendingWrites.length, 1);
    });
  }
});

test('expired preparation before durable enqueue cannot record a restart receipt', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t);
  await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({ patch: {
    verificationAutoRestartPending: true, verificationRestartOfRunId: 'old', verificationRestartDispatchKey: 'repair',
  } }));
  await f.start({ preparationGuard: () => true, dispatch: async (store, host, envelope, options) => {
    t.mock.timers.tick(120001);
    return sessions.dispatchTurnStartReliably(store, host, envelope, { ...options, requireDurability: true });
  } });
  const order = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  assert.equal(order.verificationStatus, 'preparing');
  assert.equal(order.verificationAutoRestartPending, true);
  assert.equal(order.proactiveRepairReceipt, undefined);
  assert.equal(await f.store.getPendingTurn(order.verifierHostId, `t_${order.verificationRunId}`), null);
});

test('sweeper declines preparation when a continuation wins the claim race', async t => {
  const f = await fixture(t);
  await f.store.saveSuperMasterPolicy('owner', { parallelVerification: true });
  await assert.rejects(f.start({ dispatch: async () => { throw new Error('interrupted'); } }), /interrupted/);
  const { roomId, workOrderId } = f.workOrder;
  const mutate = f.store.mutateWorkOrder.bind(f.store);
  await mutate(roomId, workOrderId, () => ({ patch: { verificationLeaseUntil: new Date(0).toISOString() } }));
  t.mock.method(f.store, 'mutateWorkOrder', async (...args) => {
    await mutate(roomId, workOrderId, () => ({ patch: { continuationReservation: {
      key: 'replacement', replacement: { roomId, workOrderId: 'next' },
    } } }));
    return mutate(...args);
  }, { times: 1 });
  await sessions.reconcileAllExpiredRoomBatches(f.store);
  const current = await f.store.getWorkOrder(roomId, workOrderId);
  assert.ok(current.continuationReservation);
  assert.equal(current.verificationLeaseUntil, new Date(0).toISOString());
  assert.equal(f.network.length, 0);
});

test('sweeper resumes an expired preparing lease using stable verifier identifiers', async (t) => {
  const f = await fixture(t);
  await f.store.saveSuperMasterPolicy('owner', { parallelVerification: true });
  let interrupted;
  await assert.rejects(f.start({ dispatch: async (_store, _hostId, envelope) => {
    interrupted = envelope;
    throw new Error('injected interrupted preparation');
  } }), /injected interrupted preparation/);
  const before = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  await f.store.mutateWorkOrder(before.roomId, before.workOrderId, () => ({ patch: { verificationLeaseUntil: '2000-01-01T00:00:00Z' } }));
  await sessions.reconcileAllExpiredRoomBatches(f.store);
  const saved = await f.store.getWorkOrder(before.roomId, before.workOrderId);
  assert.equal(saved.verificationStatus, 'verifying');
  assert.equal(saved.verificationRunId, before.verificationRunId);
  assert.equal(saved.verifierSessionId, before.verifierSessionId);
  const turns = f.pendingWrites;
  assert.equal(turns.length, 1);
  assert.equal(turns[0].envelope.turnId, interrupted.turnId);
  assert.equal(turns[0].envelope.sessionId, interrupted.sessionId);
  assert.equal(turns[0].envelope.payload.sourceMessageId, interrupted.payload.sourceMessageId);
  assert.equal((await f.store.listMessages(saved.verifierSessionId, 20)).length, 1);
  assert.equal((await f.store.listMessages(f.smSession.sessionId, 20)).length, 1);
  await sessions.reconcileAllExpiredRoomBatches(f.store);
  assert.equal(f.pendingWrites.length, 1);
});

test('durable enqueue rejection fails isolated dispatch and preserves recoverable preparation instead of claiming verification started', async (t) => {
  const f = await fixture(t);
  await f.store.saveSuperMasterPolicy('owner', { parallelVerification: true });
  t.mock.method(f.store, 'enqueuePendingTurn', async () => { throw new Error('injected durable enqueue rejection'); });
  await assert.rejects(
    sessions.triggerSuperMasterWorkOrderVerification(f.store, f.workOrder.roomId, f.workOrder),
    /injected durable enqueue rejection/,
  );
  const saved = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  assert.equal(saved.verificationStatus, 'preparing');
  assert.ok(saved.verificationRunId);
  assert.equal(saved.verificationDispatchedAt, undefined);
  assert.ok(saved.verificationLeaseUntil, 'The failed durable write must remain eligible for bounded lease recovery');
  assert.equal(f.network.some((entry) => entry.envelope.type === 'turn.start'), false, 'Never broadcast a turn before its durable enqueue succeeds');
  assert.equal((await f.store.listMessages(f.smSession.sessionId, 20)).length, 1);
});

test('sweeper includes durable orders beyond 200 so an old verification cannot disappear', async (t) => {
  const f = await fixture(t), started = await f.start();
  await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({
    patch: { createdAt: '2000-01-01T00:00:00Z', verificationDeadlineAt: '2000-01-01T00:00:00Z' },
  }));
  for (let i = 0; i < 205; i++) {
    await f.store.createWorkOrder(f.smSession.sessionId, {
      workOrderId: `newer_digest_${i}`, title: `Newer delivery ${i}`, status: 'completed',
      dispatchedBySuperMasterSessionId: f.smSession.sessionId, verificationStatus: 'verified',
      resultPreview: 'PASSED', createdAt: new Date(Date.now() + i * 1000).toISOString(),
    });
  }
  const limited = await f.store.listWorkOrders(f.smSession.sessionId, 200);
  assert.equal(limited.length, 200);
  assert.ok(!limited.some((order) => order.workOrderId === f.workOrder.workOrderId), 'The regression fixture must put the old run beyond the default page');
  assert.equal((await f.store.listWorkOrders(f.smSession.sessionId, 200, { includeAll: true })).length, 206);
  await sessions.reconcileAllExpiredRoomBatches(f.store);
  assert.equal((await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId)).verificationStatus, 'needs_lead_triage');
  assert.ok((await f.store.getSession(started.verifierSession.sessionId)).archivedAt);
  const alerts = (await f.store.listMessages(f.smSession.sessionId, 20)).filter((m) => m.dispatchMeta?.priority === 'high');
  assert.equal(alerts.length, 0);
  assert.equal(f.pendingWrites.length, 1);
});

test('room-owned verification publishes a parent badge state event without appending parent chat or starting a parent turn', async (t) => {
  const f = await fixture(t);
  const room = await f.store.createSession({
    sessionId: 'room_delivery_owner', kind: 'room', hostId: 'room', memberId: 'owner',
    participants: ['sm-host', 'worker'], leadHostId: 'sm-host',
  });
  const workOrder = await f.store.createWorkOrder(room.sessionId, delivery({
    workOrderId: 'wo_room_delivery', dispatchedBySuperMasterSessionId: f.smSession.sessionId,
    nodes: f.workOrder.nodes,
  }));
  const started = await f.start({ roomId: room.sessionId, workOrder });
  const events = f.sent.filter((event) => event.message.type === 'room.work_order');
  assert.equal(events.length, 1);
  assert.equal(events[0].message.sessionId, f.smSession.sessionId);
  assert.equal(events[0].message.payload.workOrder.roomId, room.sessionId);
  assert.equal(events[0].message.payload.workOrder.workOrderId, workOrder.workOrderId);
  assert.equal(events[0].message.payload.workOrder.verificationStatus, 'verifying');
  assert.equal(events[0].message.payload.workOrder.verifierSessionId, started.verifierSession.sessionId);
  assert.equal((await f.store.listMessages(f.smSession.sessionId, 20)).length, 1);
  assert.equal((await f.store.listMessages(room.sessionId, 20)).length, 0);
  assert.ok(f.dispatched.every((dispatch) => dispatch.envelope.sessionId === started.verifierSession.sessionId));
});

test('verifier metadata is already durable and hidden if initialization stops immediately after session creation', async (t) => {
  const f = await fixture(t);
  const createSession = f.store.createSession.bind(f.store);
  let created;
  t.mock.method(f.store, 'createSession', async (input) => {
    created = await createSession(input);
    throw new Error('injected stop after atomic session creation');
  });
  await assert.rejects(f.start(), /injected stop after atomic session creation/);
  const saved = await f.store.getSession(created.sessionId);
  const order = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  assert.equal(saved.sessionRole, 'super_master_verifier');
  assert.equal(saved.hidden, true);
  assert.equal(saved.targetWorkOrderId, f.workOrder.workOrderId);
  assert.equal(saved.targetWorkOrderRoomId, f.workOrder.roomId);
  assert.equal(saved.verificationRunId, order.verificationRunId);
  assert.equal(saved.parentSuperMasterSessionId, f.smSession.sessionId);
  const listed = await sessions.handleListSessions(request({ headers: { cookie: cookie() } }));
  assert.ok(!listed.jsonBody.sessions.some((session) => session.sessionId === saved.sessionId),
    'An interrupted verifier must never briefly appear as a normal parent Super Master');
  assert.equal(f.dispatched.length, 0);
  assert.equal((await f.store.listMessages(f.smSession.sessionId, 20)).length, 1);
});

test('human turn submission cannot resume active or archived verifier audit sessions', async (t) => {
  const f = await fixture(t), started = await f.start();
  for (const archived of [false, true]) {
    if (archived) assert.equal((await f.verify(started)).status, 200);
    const before = await f.store.listMessages(started.verifierSession.sessionId, 20);
    const result = await sessions.handleSubmitTurn(request({
      headers: { cookie: cookie() }, params: { sessionId: started.verifierSession.sessionId },
      body: { prompt: 'Resume this verifier and edit local files.', executionMode: 'autopilot' },
    }));
    assert.equal(result.status, 403);
    assert.equal(result.jsonBody.code, 'VERIFIER_READONLY_ARCHIVE');
    assert.deepEqual(await f.store.listMessages(started.verifierSession.sessionId, 20), before);
  }
  assert.equal(f.network.some((entry) => entry.envelope.type === 'turn.start'), false);
  assert.equal((await f.store.listMessages(f.smSession.sessionId, 20)).length, 1);
});

test('sweeper durably dispatches the original automatic rework after append persistence succeeds but enqueue fails', async (t) => {
  const f = await fixture(t), started = await f.start();
  const enqueue = f.store.enqueuePendingTurn.bind(f.store);
  let rejectEnqueue = true;
  const successfulEnqueues = [];
  t.mock.method(f.store, 'enqueuePendingTurn', async (...args) => {
    if (rejectEnqueue) throw new Error('injected rework enqueue failure after append persistence');
    const result = await enqueue(...args);
    successfulEnqueues.push(args[1]);
    return result;
  });
  await assert.rejects(
    f.verify(started, { verdict: 'rejected', evidence: `Fix the acceptance regression observed at commit ${SHA}.` }),
    /injected rework enqueue failure/,
  );
  const failed = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  assert.equal(failed.appends.length, 1, 'The regression requires an already persisted append');
  assert.equal(failed.verificationReworkPending, true);
  assert.equal((await f.store.listPendingTurns('worker')).length, 0);
  assert.equal(f.network.some((entry) => entry.envelope.type === 'turn.start'), false);
  const originalAppend = failed.appends[0];
  rejectEnqueue = false;
  const prematureClears = [];
  const mutate = f.store.mutateWorkOrder.bind(f.store);
  t.mock.method(f.store, 'mutateWorkOrder', (roomId, workOrderId, mutator, options) => mutate(roomId, workOrderId, async (latest) => {
    const outcome = await mutator(latest);
    if (outcome?.patch?.verificationReworkPending === false) {
      const queued = await f.store.listPendingTurns('worker');
      if (!queued.some((turn) => turn.turnId === originalAppend.turnId)) prematureClears.push(originalAppend.turnId);
    }
    return outcome;
  }, options));
  await sessions.reconcileAllExpiredRoomBatches(f.store);
  const recovered = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  const queued = await f.store.listPendingTurns('worker');
  t.diagnostic(`After retry: reworkPending=${recovered.verificationReworkPending}; queued=${queued.length}; successfulEnqueues=${successfulEnqueues.length}`);
  assert.equal(queued.filter((turn) => turn.turnId === originalAppend.turnId).length, 1,
    'A duplicate append is not delivery: recovery must durably enqueue its original turn');
  assert.deepEqual(prematureClears, [], 'Never clear rework recovery intent before its original turn is durable');
  assert.equal(recovered.verificationReworkPending, false);
  assert.equal(recovered.appends.length, 1);
  assert.equal(recovered.appends[0].appendId, originalAppend.appendId);
  assert.equal(recovered.appends[0].content, originalAppend.content);
  await sessions.reconcileAllExpiredRoomBatches(f.store);
  assert.deepEqual(successfulEnqueues, [originalAppend.turnId]);
  const turns = f.pendingWrites;
  assert.equal(turns.length, 1);
  assert.equal(turns[0].envelope.turnId, originalAppend.turnId);
  assert.equal(turns[0].envelope.sessionId, f.execution.sessionId);
});

test('new execution invalidates previous delivery head before dispatch', async (t) => {
  const f = await fixture(t), started = await f.start();
  assert.equal((await f.verify(started)).status, 200);
  const approved = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  assert.equal(approved.headSha, SHA);
  const atDispatch = [];
  const enqueue = f.store.enqueuePendingTurn.bind(f.store);
  t.mock.method(f.store, 'enqueuePendingTurn', async (...args) => {
    atDispatch.push(await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId));
    return enqueue(...args);
  });
  const appended = await sessions.handleAppendWorkOrder(request({
    headers: { cookie: cookie() }, params: { sessionId: f.workOrder.roomId, workOrderId: f.workOrder.workOrderId },
    body: { content: 'Implement an additional acceptance criterion.', idempotencyKey: 'owner_new_execution' },
  }));
  assert.equal(appended.status, 200);
  const current = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  assert.equal(current.status, 'running');
  assert.equal(atDispatch.length, 1);
  for (const snapshot of [atDispatch[0], current]) {
    for (const field of ['humanAckAt', 'humanAckNote', 'humanResolvedAt', 'resolutionNote', 'humanApprovedAt', 'approvedHeadSha', 'approvalNote', 'headSha']) {
      assert.ok(!snapshot[field], `New execution must atomically invalidate ${field}, not inherit the previous delivery's human approval`);
    }
  }
  assert.equal(current.verificationStatus, 'pending_delivery');
  assert.equal(current.verificationPrecheck, null);
});

test('stale dispatched rework intent from r1 cannot create another implementation append after r2 verification starts', async (t) => {
  const f = await fixture(t);
  await f.store.saveSuperMasterPolicy('owner', { parallelVerification: true });
  await f.store.updateSession(f.execution.sessionId, {
    workOrderId: f.workOrder.workOrderId, workOrderRoomId: f.workOrder.roomId,
  });
  const first = await f.start();
  const mutate = f.store.mutateWorkOrder.bind(f.store);
  let clearFailureInjected = false;
  t.mock.method(f.store, 'mutateWorkOrder', (roomId, workOrderId, mutator, options) => mutate(roomId, workOrderId, async (latest) => {
    const outcome = await mutator(latest);
    if (!clearFailureInjected && outcome?.patch?.verificationReworkPending === false) {
      clearFailureInjected = true;
      throw new Error('injected CAS failure clearing already dispatched r1 rework intent');
    }
    return outcome;
  }, options));
  await assert.rejects(f.verify(first, {
    verdict: 'rejected', evidence: `Acceptance regression at commit ${SHA} needs one implementation rework.`,
  }), /injected CAS failure clearing already dispatched r1 rework intent/);
  const dispatched = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  assert.equal(clearFailureInjected, true);
  assert.equal(dispatched.verificationReworkPending, true);
  assert.equal(dispatched.appends.length, 1);
  const originalAppend = dispatched.appends[0];
  assert.ok((await f.store.listPendingTurns('worker')).some((turn) => turn.turnId === originalAppend.turnId),
    'Only the recovery-intent clear fails; the original automatic rework must already be durably dispatched');
  assert.equal(f.pendingWrites.filter((entry) => entry.envelope.type === 'turn.start'
    && entry.envelope.turnId === originalAppend.turnId).length, 1);
  const completed = await sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'worker' },
    params: { sessionId: f.execution.sessionId },
    body: {
      messageId: 'r1_rework_completed', turnId: originalAppend.turnId, role: 'assistant', durationMs: 42,
      content: `Reworked commit ${NEXT_SHA}; all acceptance criteria checked; regression tests PASSED.`,
    },
  }));
  assert.equal(completed.status, 201);
  const second = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  assert.notEqual(second.verificationRunId, first.workOrder.verificationRunId);
  assert.equal(second.verificationStatus, 'verifying');
  assert.equal(second.status, 'completed');
  assert.equal(second.appends[0].status, 'completed');
  const turnCount = f.pendingWrites.length;
  await sessions.reconcileAllExpiredRoomBatches(f.store);
  const swept = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  t.diagnostic(`After stale-intent sweep: verification=${swept.verificationStatus}; status=${swept.status}; appends=${swept.appends.length}; newTurns=${f.pendingWrites.length - turnCount}`);
  assert.equal(swept.verificationRunId, second.verificationRunId);
  assert.equal(swept.verificationStatus, 'verifying', 'Retiring r1 recovery intent must never return r2 verification to implementation');
  assert.equal(swept.status, 'completed');
  assert.deepEqual(swept.appends, second.appends, 'Do not manufacture rework for the new verifier run from the old rejection');
  assert.equal(swept.verificationReworkPending, false);
  assert.equal(f.pendingWrites.length, turnCount);
  await sessions.reconcileAllExpiredRoomBatches(f.store);
  assert.equal(f.pendingWrites.length, turnCount);
});

test('max-length shared-prefix work-order IDs route distinct durable verifier rounds and idempotent origin-bound rework', async (t) => {
  const f = await fixture(t);
  await f.store.saveSuperMasterPolicy('owner', { parallelVerification: true });
  f.store.hosts.get('sm-host').activeTurnsCount = 1;
  const prefix = `wo_${'x'.repeat(60)}`;
  const rounds = [];
  for (const [index, suffix] of ['a', 'b'].entries()) {
    const workOrderId = prefix + suffix;
    const execution = await f.store.createSession({
      sessionId: `exec_long_${index}`, hostId: 'worker', memberId: 'owner',
      workOrderId, workOrderRoomId: f.smSession.sessionId,
    });
    const order = await f.store.createWorkOrder(f.smSession.sessionId, delivery({
      workOrderId, dispatchedBySuperMasterSessionId: f.smSession.sessionId,
      nodes: { worker: { hostId: 'worker', status: 'completed', execSessionId: execution.sessionId } },
    }));
    const first = await sessions.triggerSuperMasterWorkOrderVerification(f.store, order.roomId, order);
    const firstQueued = (await f.store.listPendingTurns(first.verifierSession.hostId))
      .find((turn) => turn.sessionId === first.verifierSession.sessionId);
    assert.ok(firstQueued, 'The first verifier must have an independently addressable durable turn');
    assert.equal(firstQueued.turnId, first.turnId);
    assert.equal(firstQueued.envelope.payload.sourceMessageId, first.triggerMessageId);
    const rejected = await f.verify(first, {
      verdict: 'rejected', evidence: `Fix the acceptance regression at commit ${SHA}.`,
    }, first.verifierSession.hostId, workOrderId);
    assert.equal(rejected.status, 200);
    const reworking = await f.store.getWorkOrder(order.roomId, workOrderId);
    const append = reworking.appends[0];
    assert.equal(reworking.verificationReworkRunId, first.workOrder.verificationRunId);
    assert.equal(reworking.verificationReworkAppendId, append.appendId);
    assert.equal(reworking.verificationReworkTurnId, append.turnId);
    const reworkQueued = (await f.store.listPendingTurns('worker')).find((turn) => turn.turnId === append.turnId);
    assert.ok(reworkQueued);
    assert.equal(reworkQueued.sessionId, execution.sessionId);
    const beforeReplay = f.pendingWrites.length;
    const replay = await sessions.handleAppendWorkOrder(request({
      headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': first.verifierSession.hostId },
      params: { sessionId: order.roomId, workOrderId },
      body: {
        superMasterSessionId: first.verifierSession.sessionId, sourceMessageId: first.triggerMessageId,
        content: 'Replay the already recorded rejection rework.',
      },
    }));
    assert.equal(replay.status, 403);
    assert.equal(replay.jsonBody.code, 'VERIFIER_SCOPE_DENIED');
    assert.equal(f.pendingWrites.length, beforeReplay);
    assert.equal((await f.store.listPendingTurns('worker')).filter((turn) => turn.turnId === append.turnId).length, 1);
    const finished = await sessions.handleAppendMessage(request({
      headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'worker' },
      params: { sessionId: execution.sessionId },
      body: { turnId: append.turnId, role: 'assistant', durationMs: 42, content: `Reworked commit ${NEXT_SHA}; all regression tests PASSED.` },
    }));
    assert.equal(finished.status, 201);
    const second = await f.store.getWorkOrder(order.roomId, workOrderId);
    assert.equal(second.verificationStatus, 'verifying');
    assert.notEqual(second.verifierSessionId, first.verifierSession.sessionId, 'The second round must not alias an archived first-round session');
    const secondSession = await f.store.getSession(second.verifierSessionId);
    assert.equal(secondSession.targetWorkOrderId, workOrderId);
    assert.equal(secondSession.verificationRunId, second.verificationRunId);
    assert.ok((await f.store.getSession(first.verifierSession.sessionId)).archivedAt);
    const secondQueued = (await f.store.listPendingTurns(second.verifierHostId)).find((turn) => turn.sessionId === second.verifierSessionId);
    assert.ok(secondQueued, 'The second verifier must have its own untruncated durable route');
    assert.notEqual(secondQueued.turnId, firstQueued.turnId);
    assert.notEqual(secondQueued.envelope.payload.sourceMessageId, first.triggerMessageId);
    const packet = await f.store.getMessage(second.verifierSessionId, secondQueued.envelope.payload.sourceMessageId);
    assert.equal(packet.superMasterVerificationMeta.verificationRunId, second.verificationRunId);
    assert.equal(JSON.parse(packet.content).workOrderId, workOrderId);
    const turnsBeforeDeliveryReplay = f.pendingWrites.length;
    assert.equal(await sessions.triggerSuperMasterWorkOrderVerification(f.store, order.roomId, second), null);
    assert.equal(f.pendingWrites.length, turnsBeforeDeliveryReplay);
    assert.equal((await f.store.getWorkOrder(order.roomId, workOrderId)).appends.length, 1);
    rounds.push(first.verifierSession.sessionId, second.verifierSessionId);
  }
  assert.equal(new Set(rounds).size, rounds.length, 'Shared-prefix work orders must not share verifier sessions across either round');
  const turns = f.pendingWrites;
  assert.equal(turns.length, 6, 'Each order routes exactly two verifier turns and one implementation rework');
  assert.equal(new Set(turns.map((entry) => entry.envelope.turnId)).size, turns.length);
});

function azureWorkOrderFixture() {
  const tableRows = new Map(), blobs = new Map(), writes = [], uploads = [], deleted = [];
  const store = Object.create(storeModule.AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  const save = (entity, _mode, options) => {
    const key = `${entity.partitionKey}:${entity.rowKey}`;
    if (options?.etag) assert.equal(options.etag, tableRows.get(key)?.etag, 'CAS must use the latest committed ETag');
    writes.push(structuredClone(entity));
    tableRows.set(key, { ...structuredClone(entity), etag: String(writes.length) });
  };
  store.sessionsTable = {
    upsertEntity: save, updateEntity: save,
    async submitTransaction(actions) {
      applyTableActions(tableRows, actions, (pk, rk) => `${pk}:${rk}`, save);
    },
    async createEntity(entity) {
      if (tableRows.has(`${entity.partitionKey}:${entity.rowKey}`)) {
        throw Object.assign(new Error('EntityAlreadyExists'), { statusCode: 409 });
      }
      return save(entity);
    },
    async getEntity(partitionKey, rowKey) {
      const row = tableRows.get(`${partitionKey}:${rowKey}`);
      if (!row) throw Object.assign(new Error('NotFound'), { statusCode: 404 });
      return structuredClone(row);
    },
    async *listEntities({ queryOptions }) {
      const pk = /PartitionKey eq '([^']+)'/.exec(queryOptions.filter)[1];
      for (const row of tableRows.values()) {
        if (row.partitionKey === pk && row.rowKey >= '-') yield structuredClone(row);
      }
    },
  };
  store.blobContainer = {
    getBlockBlobClient(key) {
      return {
        async uploadData(buffer) {
          assert.ok(!blobs.has(key), 'Work-order blob uploads must not overwrite an existing immutable payload');
          uploads.push(key);
          blobs.set(key, Buffer.from(buffer));
        },
        async downloadToBuffer() {
          assert.ok(blobs.has(key), 'Offloaded work-order payload must exist');
          return Buffer.from(blobs.get(key));
        },
        async deleteIfExists() {
          deleted.push(key);
          return { succeeded: blobs.delete(key) };
        },
      };
    },
  };
  return { store, tableRows, blobs, writes, uploads, deleted };
}

function largeAuditOrder() {
  return delivery({
    roomId: 'azure_audit', workOrderId: 'wo_full_audit', prompt: '',
    verificationEvidence: EVIDENCE,
    verificationHistory: Array.from({ length: 6 }, (_, index) => ({
      verdict: 'rejected', evidence: `Full audit ${index}: ${String(index).repeat(60000)}`,
    })),
  });
}

test('Azure full audit overflow roundtrips through Blob on create, point read, list, and mutation without truncating notes', async () => {
  const { store, blobs, tableRows } = azureWorkOrderFixture();
  const initial = largeAuditOrder();
  const created = await store.createWorkOrder(initial.roomId, initial);
  const originalKey = tableRows.get(`wo_${initial.roomId}:${initial.workOrderId}`).payloadBlobKey;
  assert.ok(originalKey && blobs.has(originalKey), 'The complete audit exceeds table chunk capacity and must be offloaded');
  assert.deepEqual(created.verificationHistory, initial.verificationHistory);
  assert.deepEqual(await store.getWorkOrder(initial.roomId, initial.workOrderId), created);
  assert.deepEqual(await store.listWorkOrders(initial.roomId, 200, { includeAll: true }), [created]);
  const note = `Additional verification: ${'n'.repeat(2000)}`;
  const { workOrder: updated } = await store.mutateWorkOrder(initial.roomId, initial.workOrderId, (latest) => ({
    patch: { verificationReworkEvidence: note, verificationHistory: [...latest.verificationHistory, { verdict: 'rejected', evidence: note }] },
  }));
  assert.deepEqual(updated.verificationHistory, [...initial.verificationHistory, { verdict: 'rejected', evidence: note }]);
  assert.equal(updated.verificationReworkEvidence, note);
  assert.equal(updated.verificationEvidence, EVIDENCE);
  assert.deepEqual(await store.getWorkOrder(initial.roomId, initial.workOrderId), updated);
  assert.deepEqual(await store.listWorkOrders(initial.roomId, 200, { includeAll: true }), [updated]);
  assert.ok(blobs.has(originalKey), 'A later mutation must not overwrite the initial immutable audit payload');
});

test('Azure ETag retry deletes only its conflicting Blob candidate and preserves concurrent winning audit history', async (t) => {
  const { store, tableRows, blobs, uploads, deleted } = azureWorkOrderFixture();
  const initial = largeAuditOrder();
  await store.createWorkOrder(initial.roomId, initial);
  const rowKey = `wo_${initial.roomId}:${initial.workOrderId}`;
  const initialKey = tableRows.get(rowKey).payloadBlobKey;
  const initialBytes = Buffer.from(blobs.get(initialKey));
  const concurrentDecision = { verdict: 'rejected', evidence: `Concurrent verification evidence ${'w'.repeat(2000)}` };
  const requestedDecision = { verdict: 'verified', evidence: 'Preserve the concurrent verification evidence on retry.' };
  let conflict = true, conflictingKey, winningKey, winningBytes, mutatorCalls = 0;
  const submit = store.sessionsTable.submitTransaction.bind(store.sessionsTable);
  t.mock.method(store.sessionsTable, 'submitTransaction', async (actions) => {
    if (conflict) {
      conflict = false;
      conflictingKey = actions.find(([, entity]) => entity.rowKey === initial.workOrderId)[1].payloadBlobKey;
      await store.mutateWorkOrder(initial.roomId, initial.workOrderId, (latest) => ({
        patch: { verificationHistory: [...latest.verificationHistory, concurrentDecision] },
      }));
      winningKey = tableRows.get(rowKey).payloadBlobKey;
      winningBytes = Buffer.from(blobs.get(winningKey));
      throw Object.assign(new Error('Injected ETag conflict after a concurrent audit commit'), { statusCode: 412 });
    }
    return submit(actions);
  });
  const { workOrder: updated } = await store.mutateWorkOrder(initial.roomId, initial.workOrderId, (latest) => {
    mutatorCalls++;
    return { patch: { verificationHistory: [...latest.verificationHistory, requestedDecision] } };
  });
  const finalKey = tableRows.get(rowKey).payloadBlobKey;
  assert.equal(mutatorCalls, 2, 'The failed CAS must rerun the mutator against the winning committed payload');
  assert.equal(new Set(uploads).size, uploads.length, 'Every CAS candidate needs a distinct immutable blob key');
  assert.equal(new Set([initialKey, conflictingKey, winningKey, finalKey]).size, 4);
  assert.deepEqual(deleted, [conflictingKey]);
  assert.ok(!blobs.has(conflictingKey));
  assert.deepEqual(blobs.get(initialKey), initialBytes);
  assert.deepEqual(blobs.get(winningKey), winningBytes, 'Conflict cleanup must never delete or overwrite the winner');
  assert.ok(blobs.has(finalKey));
  assert.deepEqual(updated.verificationHistory, [...initial.verificationHistory, concurrentDecision, requestedDecision]);
  assert.deepEqual(await store.getWorkOrder(initial.roomId, initial.workOrderId), updated);
  assert.deepEqual(await store.listWorkOrders(initial.roomId, 200, { includeAll: true }), [updated]);
});

test('Azure ambiguous update error after server commit preserves its referenced Blob and surfaces the original error', async (t) => {
  const { store, tableRows, blobs, deleted } = azureWorkOrderFixture();
  const initial = largeAuditOrder();
  await store.createWorkOrder(initial.roomId, initial);
  const rowKey = `wo_${initial.roomId}:${initial.workOrderId}`;
  const initialKey = tableRows.get(rowKey).payloadBlobKey;
  const ambiguous = Object.assign(new Error('Injected ambiguous response after committed audit update'), { statusCode: 503 });
  const submit = store.sessionsTable.submitTransaction.bind(store.sessionsTable);
  t.mock.method(store.sessionsTable, 'submitTransaction', async (...args) => {
    await submit(...args);
    throw ambiguous;
  });
  const note = `Committed verification evidence ${'c'.repeat(2000)}`;
  await assert.rejects(store.mutateWorkOrder(initial.roomId, initial.workOrderId, (latest) => ({
    patch: { verificationReworkEvidence: note, verificationHistory: [...latest.verificationHistory, { verdict: 'verified', evidence: note }] },
  })), (error) => error === ambiguous);
  const committedKey = tableRows.get(rowKey).payloadBlobKey;
  assert.notEqual(committedKey, initialKey);
  assert.deepEqual(deleted, [], 'Only definite ETag conflicts permit candidate deletion; an ambiguous response may already be committed');
  assert.ok(blobs.has(initialKey));
  assert.ok(blobs.has(committedKey), 'The committed table row must never reference a deleted Blob');
  const loaded = await store.getWorkOrder(initial.roomId, initial.workOrderId);
  assert.equal(loaded.verificationReworkEvidence, note);
  assert.equal(loaded.verificationEvidence, EVIDENCE);
  assert.deepEqual(loaded.verificationHistory, [...initial.verificationHistory, { verdict: 'verified', evidence: note }]);
  assert.deepEqual(await store.listWorkOrders(initial.roomId, 200, { includeAll: true }), [loaded]);
});

test('Stage-1 trusted in_flight waits without charging budget, then verifies once CI completes green (#85)', async (t) => {
  const f = await fixture(t);
  await f.store.mutateWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId, () => ({
    patch: {
      deliveryEvidence: {
        headSha: SHA,
        checkRuns: [{ name: 'api-unit', status: 'in_progress', conclusion: null }],
      },
    },
  }));
  let current = await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId);
  assert.equal(await f.start({ workOrder: current }), null);
  assert.equal(f.dispatched.length, 0);
  current = await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId);
  assert.equal(Number(current.verificationAttempts || 0), 0);
  assert.equal(current.verificationDeliveryKey || '', '', 'in_flight must not burn the deliveryKey');

  // Completed check with non-passing conclusion is a Stage-1 blocker (zero LLM turns)
  await f.store.mutateWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId, () => ({
    patch: {
      deliveryEvidence: {
        headSha: SHA,
        checkRuns: [{ name: 'api-unit', status: 'completed', conclusion: 'failure' }],
      },
    },
  }));
  current = await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId);
  const blocked = await f.start({ workOrder: current });
  assert.equal(blocked.stage1ShortCircuited, true);
  assert.equal(f.dispatched.length, 0);
  assert.equal(blocked.workOrder.verificationAttempts, 1);
  // Replay same delivery does not charge a second rejection
  assert.equal(await f.start({ workOrder: blocked.workOrder }), null);
  assert.equal((await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId)).verificationAttempts, 1);

  // Second consecutive mechanical blocker trips circuit breaker to needs_lead_triage with zero LLM turns
  await f.store.mutateWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId, () => ({
    patch: {
      batchAttempt: 2,
      verificationReworkPending: false,
      deliveryEvidence: { headSha: NEXT_SHA, ciStatus: 'failure' },
    },
  }));
  current = await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId);
  const tripped = await f.start({ workOrder: current });
  assert.equal(tripped.stage1ShortCircuited, true);
  assert.equal(tripped.workOrder.verificationStatus, 'needs_lead_triage');
  assert.equal(tripped.workOrder.verificationAttempts, 2);
  assert.equal(f.dispatched.length, 0);
});

test('L1 docs/tests-only Stage-1-passing delivery caps verifier reasoningEffort at medium (#85)', async (t) => {
  const f = await fixture(t);
  await f.store.mutateWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId, () => ({
    patch: {
      title: 'Update docs',
      deliveryEvidence: { headSha: SHA, riskTier: 'L1', changedFiles: ['README.md', 'api/test/super-master-verifier.test.js'] },
    },
  }));
  const current = await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId);
  const started = await f.start({ workOrder: current });
  assert.ok(started?.verifierSession);
  assert.equal(f.dispatched.length, 1);
  assert.equal(f.dispatched[0].envelope.payload.reasoningEffort, 'medium');

  // Prose-matched pure-test title mentioning a production file in delivery must fail closed to 'high'
  const prodOrder = await f.store.createWorkOrder(f.smSession.sessionId, delivery({
    workOrderId: 'wo_prose_prod_file',
    title: '纯测试补齐回归',
    resultPreview: `Commit ${SHA}; updated api/src/lib/workOrders.js; PASSED`,
    dispatchedBySuperMasterSessionId: f.smSession.sessionId,
    ownerKind: 'super_master',
    nodes: { worker: { hostId: 'worker', displayName: 'Worker', status: 'completed', execSessionId: f.execution.sessionId } },
    verificationStatus: 'pending_verification',
  }));
  const prodStarted = await f.start({ workOrder: prodOrder });
  assert.ok(prodStarted?.verifierSession);
  assert.equal(f.dispatched.at(-1).envelope.payload.reasoningEffort, 'high');
});

test('Critic Round 1 reviews the full diff and DoD with explicit blocking and advisory severity', async (t) => {
  const f = await fixture(t);
  await f.start();
  const { prompt } = f.dispatched[0].envelope.payload;
  assert.match(prompt, /Round 1:.*full delivery diff.*all DoD.*all concrete P0\/P1/);
  assert.doesNotMatch(prompt, /Round 2\+:/);
  assert.match(prompt, /P0\/P1 \(blocking\):.*real execution path.*explicit acceptance criteria.*contract or persistence.*security\/privacy\/ACL.*deterministic check failures.*rejected.*BLOCK/);
  assert.match(prompt, /P2 \(non-blocking\):.*style nits.*low-risk hardening.*multiple stacked rare or adversarial prerequisites.*explicit acceptance criteria.*security boundary/);
  assert.match(prompt, /Record P2.*residual risks.*follow-up issue.*never reject.*P2 alone/);
});

test('Critic Round 1 after a Stage-1 short-circuit ignores stale attempt-1 delivery evidence (#85)', async (t) => {
  const f = await fixture(t);
  await f.store.mutateWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId, () => ({
    patch: { deliveryEvidence: { headSha: SHA, ciStatus: 'failure' } },
  }));
  const first = await f.start({ workOrder: await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId) });
  assert.equal(first.stage1ShortCircuited, true);
  assert.equal(f.dispatched.length, 0);

  // Rework append completes with a new passing SHA and no append.deliveryEvidence
  await f.store.mutateWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId, () => ({
    patch: {
      status: 'completed',
      verificationReworkPending: false,
      appends: [{ appendId: 'app_rework_1', status: 'completed', resultPreview: `Commit ${NEXT_SHA}; PASSED` }],
    },
  }));
  const second = await f.start({ workOrder: await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId) });
  assert.ok(second?.verifierSession, 'Passing rework append must not be poisoned by stale attempt-1 deliveryEvidence');
  assert.equal(second.workOrder.headSha, NEXT_SHA);
  assert.equal(second.workOrder.verificationRunAttempt, 2);
  assert.equal(f.dispatched.length, 1);
  const { prompt } = f.dispatched[0].envelope.payload;
  assert.match(prompt, /Round 1:.*full delivery diff.*all DoD/);
  assert.doesNotMatch(prompt, /Round 2\+:/);
});

test('Critic Round 2+ freezes review to the prior blockers and verified delta (#85)', async (t) => {
  const f = await fixture(t);
  const first = await f.start();
  const evidence = `VERDICT: BLOCK\n[P1] Gap at commit ${SHA}; add missing test.`;
  const rej = await f.verify(first, { verdict: 'rejected', evidence });
  assert.equal(rej.status, 200);
  let saved = await f.store.getWorkOrder(f.smSession.sessionId, f.workOrder.workOrderId);
  assert.equal(saved.verificationHistory.at(-1).reviewedSha, SHA, 'Rejection must persist reviewedSha');

  // Complete rework with NEXT_SHA
  await f.store.mutateWorkOrder(saved.roomId, saved.workOrderId, (latest) => ({
    patch: {
      status: 'completed',
      nodes: { worker: { ...latest.nodes.worker, status: 'completed' } },
      appends: latest.appends.map((a) => ({ ...a, status: 'completed', resultPreview: `Reworked commit ${NEXT_SHA}; PASSED` })),
    },
  }));
  saved = await f.store.getWorkOrder(saved.roomId, saved.workOrderId);

  // Unverified ancestry, rebase, and tampering must not supply a trusted commit range.
  const unverifiable = verifier.buildVerificationPacket({ workOrder: saved });
  assert.equal(unverifiable.reviewScope.mode, 'repair_patch');
  assert.equal(unverifiable.reviewScope.fallbackReason, 'ancestry_unverifiable');
  assert.equal(unverifiable.priorReviewedSha, undefined);
  assert.deepEqual(unverifiable.priorCriticRejection, { evidence, reviewedSha: SHA });

  const nonAncestor = verifier.buildVerificationPacket({ workOrder: saved, isAncestor: () => false });
  assert.equal(nonAncestor.reviewScope.mode, 'repair_patch');
  assert.equal(nonAncestor.reviewScope.fallbackReason, 'not_ancestor');
  assert.equal(nonAncestor.priorReviewedSha, undefined);

  const tampered = verifier.buildVerificationPacket({
    workOrder: { ...saved, priorReviewedSha: 'ffffffffffffffffffffffffffffffffffffffff' },
    isAncestor: () => true,
  });
  assert.equal(tampered.reviewScope.mode, 'repair_patch');
  assert.equal(tampered.reviewScope.fallbackReason, 'baseline_mismatch');
  assert.equal(tampered.priorReviewedSha, undefined);

  const second = await f.start({ workOrder: saved, isAncestor: (prior, head) => prior === SHA && head === NEXT_SHA });
  assert.ok(second?.verifierSession);
  const envPrompt = f.dispatched.at(-1).envelope.payload.prompt;
  assert.ok(envPrompt.includes(`${SHA}..${NEXT_SHA}`));
  assert.match(envPrompt, /Round 2\+:.*scope freeze.*only.*priorCriticRejection.*regression tests/i);
  assert.match(envPrompt, /repair delta itself.*new regressions.*DoD/);
  assert.match(envPrompt, /Do not reopen .*unchanged code.*only exception.*realistically triggerable P0.*security.*data corruption.*build blocker/);
  assert.doesNotMatch(envPrompt, /Round 1:/);
  const packetMsg = (await f.store.listMessages(second.verifierSession.sessionId, 5))[0];
  const packet = JSON.parse(packetMsg.content);
  assert.equal(packet.priorReviewedSha, SHA);
  assert.deepEqual(packet.priorCriticRejection, { evidence, reviewedSha: SHA });
  assert.deepEqual(packet.reviewScope, { mode: 'incremental', diffRange: `${SHA}..${NEXT_SHA}` });
});

test('Critic Round 2+ uses a verifiable repair patch when the latest Critic rejection has no SHA', async (t) => {
  const f = await fixture(t);
  const evidence = '[P1] Cover the current persistence contract.';
  const { workOrder } = await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({
    patch: {
      verificationHistory: [
        { verdict: 'rejected', isolatedVerifier: true, reviewedSha: NEXT_SHA, evidence: 'Older Critic block' },
        { verdict: 'rejected', isolatedVerifier: true, evidence },
        { verdict: 'rejected', isolatedVerifier: false, evidence: 'Non-isolated rejection' },
        { verdict: 'rejected', isolatedVerifier: false, stage1ShortCircuit: true, reviewedSha: SHA, evidence: 'CI failed' },
      ],
    },
  }));
  const started = await f.start({ workOrder });
  const { prompt } = f.dispatched[0].envelope.payload;
  assert.match(prompt, /Round 2\+:.*scope freeze/i);
  assert.match(prompt, /independently verify the current repair patch/);
  assert.match(prompt, /Do not mark verified if.*cannot be established/);
  assert.doesNotMatch(prompt, /Round 1:|全量独立复审/);
  const [packetMsg] = await f.store.listMessages(started.verifierSession.sessionId, 5);
  const packet = JSON.parse(packetMsg.content);
  assert.deepEqual(packet.priorCriticRejection, { evidence });
  assert.deepEqual(packet.reviewScope, { mode: 'repair_patch', fallbackReason: 'missing_persisted_baseline' });
});

test('GitHub ancestry rejects invalid SHAs without performing a read and requires a complete positive result', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => Response.json({ status: 'ahead' }));
  const reader = createGitHubIssueReader('example/project');
  assert.deepEqual(await reader.checkCommitAncestry(SHA, 'refs/heads/main'), { verified: false });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await reader.checkCommitAncestry(SHA, NEXT_SHA), { verified: false });
  assert.equal(fetch.mock.callCount(), 1);
});

test('an isolated progress checkpoint cannot advance the reviewed SHA before rework', async (t) => {
  const f = await fixture(t);
  const first = await f.start();
  const progress = await f.verify(first, {
    verdict: 'in_progress', evidence: 'A new commit was observed.', objectiveEvidence: { headSha: NEXT_SHA },
  });
  assert.equal(progress.status, 200);
  assert.equal(progress.jsonBody.progressAwareness.lastHeadSha, NEXT_SHA);
  assert.equal(progress.jsonBody.workOrder.headSha, SHA);
  const rejected = await f.verify(first, { verdict: 'rejected', evidence: '[P1] Add a regression test.' });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.jsonBody.workOrder.verificationHistory.at(-1).reviewedSha, SHA);
});

test('a legacy PR with unavailable scope cannot be accepted as a commit-only delivery', async (t) => {
  const f = await fixture(t);
  const transport = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => new URL(url).origin === 'https://api.github.com'
    ? new Response(null, { status: 503 }) : transport(url, options));
  const started = await f.start();
  assert.equal(started.workOrder.verificationPrecheck.reviewBase, null);
  const result = await f.verify(started);
  assert.equal(result.jsonBody.code, 'VERIFICATION_BASE_UNAVAILABLE');
  const queued = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
  assert.equal(queued.verificationStatus, 'pending_verification');
  assert.equal(queued.verificationAttempts || 0, 0);
});

test('GitHub PR base reads distinguish inaccessible repositories from transient or malformed results', async (t) => {
  const reader = createGitHubIssueReader(PR_BASE.repo, { env: {
    HUB_GITHUB_PREMERGE_READ_REPO: PR_BASE.repo, HUB_GITHUB_PREMERGE_READ_TOKEN: 'fixture-read-token',
  } });
  let response;
  t.mock.method(globalThis, 'fetch', () => response());
  for (const httpStatus of [401, 403, 404]) {
    response = () => new Response(null, { status: httpStatus });
    assert.deepEqual(await reader.readPullRequestBase(123, SHA), { status: 'inaccessible', httpStatus, hasToken: true });
  }
  for (const failure of [
    () => new Response(null, { status: 503 }),
    () => new Response(null, { status: 429 }),
    () => new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
    () => Response.json({ message: 'You have exceeded a secondary rate limit.' }, { status: 403 }),
    () => { throw new DOMException('Timed out', 'TimeoutError'); },
    () => Response.json({
      number: 123, html_url: 'https://github.com/example/project/pull/123', state: 'open', draft: false,
      base: { ref: 'main', sha: PR_BASE.sha, repo: { full_name: PR_BASE.repo } },
    }),
  ]) {
    response = failure;
    assert.equal((await reader.readPullRequestBase(123, SHA)).status, 'unavailable');
  }
});

test('private legacy PRs delegate a full review and accept the bound readonly verdict without cloud readback', async (t) => {
  for (const httpStatus of [404, 403]) await t.test(String(httpStatus), async (t) => {
    const f = await fixture(t, httpStatus === 403 ? 'dsh' : 'copilot-cli');
    const { workOrder } = await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, (latest) => ({
      patch: {
        verificationStrategy: 'legacy_dual',
        configSnapshot: { ...latest.configSnapshot, baselineRef: 'refs/heads/release' },
        verificationBaseRetry: { forceFull: httpStatus === 404, notBefore: 0 },
        verificationHistory: [{ verdict: 'rejected', isolatedVerifier: true, reviewedSha: NEXT_SHA,
          evidence: '[P1] Add regression coverage.' }],
      },
    }));
    const transport = globalThis.fetch;
    let githubReads = 0;
    t.mock.method(globalThis, 'fetch', (url, options) => {
      if (new URL(url).hostname !== 'api.github.com') return transport(url, options);
      assert.match(url, /\/pulls\/123$/);
      githubReads += 1;
      return new Response(null, { status: httpStatus });
    });
    const authorizedHostId = httpStatus === 403 ? 'sm-host' : 'reviewer';
    const hosts = f.hosts.map((host) => ({
      ...host,
      ...(host.hostId === 'worker' ? {
        machine: 'executor-machine',
        workspaceTree: [{ workspaceId: 'exec-workspace', path: 'C:\\repo', git: { repo: PR_BASE.repo } }],
        capabilities: { superMaster: true },
        controlPlane: { scopedTools: true },
      } : host.hostId === authorizedHostId ? {
        machine: 'independent-machine',
        capabilities: { superMaster: true },
        ...(httpStatus === 403 ? {
          githubAuth: { cliAvailable: true, profiles: [
            { profileId: 'review', host: 'github.com', status: 'authenticated', login: 'Example' },
          ] },
          controlPlane: { scopedTools: true, probes: { githubApi: { ok: true, profiles: { review: { ok: true } } } } },
        } : { controlPlane: { ghPrOwners: ['Example'] } }),
      } : { mcpServers: [{ serverId: 'github-mcp-server', authenticated: true, status: 'connected' }] }),
    }));
    const started = await f.start({ workOrder, hosts, isAncestor: () => assert.fail('No incremental ancestry without a cloud base') });
    assert.equal(started.verifierSession.hostId, authorizedHostId);
    assert.equal(started.workOrder.verificationBaseRetry, null);
    assert.deepEqual(started.workOrder.verificationPrecheck.reviewBaseDelegated, {
      repo: PR_BASE.repo, prNumber: 123, headSha: SHA, reason: 'cloud_github_repo_inaccessible', httpStatus,
    });
    const [packet] = await f.store.listMessages(started.verifierSession.sessionId, 5);
    assert.deepEqual(JSON.parse(packet.content).reviewScope, { mode: 'full', fallbackReason: 'cloud_github_repo_inaccessible' });
    const { executionMode, prompt } = f.dispatched[0].envelope.payload;
    assert.equal(executionMode, 'readonly');
    const task = prompt.split('<verification_task>')[1];
    for (const required of ['example/project PR #123', 'baseline branch "release"', SHA, 'required CI', 'full diff']) {
      assert.ok(task.includes(required), required);
    }
    if (httpStatus === 403) {
      await f.store.saveGithubConfig('owner', { bindings: {
        'unrelated/project': { profileId: 'other' }, [PR_BASE.repo]: { profileId: 'review' },
      } });
      await f.store.upsertHost({ hostId: authorizedHostId, workspaceTree: [
        { workspaceId: 'unrelated', path: 'C:\\repo', git: { repo: 'unrelated/project' } },
      ] });
      const { prepareHostEnvelope } = require('../src/lib/authRouting');
      const prepared = await prepareHostEnvelope(f.store, authorizedHostId, f.dispatched[0].envelope);
      assert.deepEqual(prepared.payload.githubContext, { repo: PR_BASE.repo, profileId: 'review' });
    }
    const wrongPr = await f.verify(started, { prNumber: 124, headSha: SHA });
    assert.equal(wrongPr.jsonBody.code, 'PR_BINDING_MISMATCH');
    const result = await f.verify(started, { repo: PR_BASE.repo, prNumber: 123, headSha: SHA });
    assert.equal(result.status, 200, JSON.stringify(result.jsonBody));
    assert.equal(result.jsonBody.workOrder.verificationStatus, 'verified');
    assert.equal(result.jsonBody.workOrder.acceptedDelivery.headSha, SHA);
    assert.equal(result.jsonBody.workOrder.verificationBaseRetry, null);
    assert.equal(result.jsonBody.workOrder.mergeState, undefined);
    assert.equal(githubReads, 1, 'Only the claim attempts the cloud read');
  });
});

for (const scenario of [
  'Project Lead', 'delegated review', 'resumed preparation', 'Chief', 'changed path', 'lost workspace',
  'resumed rank swap', 'resumed revoked workspace', 'resumed denied turn', 'resumed denied turn with revoked access',
]) {
  test(`verifier workspace binding: ${scenario}`, async (t) => {
    const delegated = scenario === 'delegated review';
    const project = !delegated && scenario !== 'Chief';
    const f = await fixture(t, delegated ? 'dsh' : 'copilot-cli');
    const { store, workOrder: original } = f;
    const { repo, prNumber } = PR_BASE;
    const workspace = {
      workspaceId: 'review', path: '/repos/review',
      git: { repo, remoteHost: 'github.com', pushHealth: 'ok', canCreatePr: true },
    };
    const alternate = { workspaceId: 'other', path: '/repos/other', git: { repo: 'example/other' } };
    const otherCheckout = { ...alternate, git: { ...workspace.git, pushHealth: 'unknown', canCreatePr: false } };
    const checkoutChanged = ['resumed rank swap', 'resumed revoked workspace'].includes(scenario);
    const deniedBeforeResume = scenario.startsWith('resumed denied turn');
    const hostId = delegated ? 'sm-host' : 'reviewer';
    const workspaceTree = scenario === 'Chief' ? [] : [checkoutChanged ? otherCheckout : alternate, workspace];
    await store.upsertHost({ hostId, workspaceTree });
    await store.saveGithubConfig('owner', { bindings: { [repo]: { profileId: 'scoped-review' } } });
    let hosts = f.hosts.map((host) => host.hostId === hostId
      ? { ...host, workspaceTree, capabilities: { superMaster: true, scopedTools: true } } : host);
    const fetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (url, options) => {
      const { origin, pathname } = new URL(url);
      if (origin === 'https://api.github.com') {
        if (delegated && pathname.endsWith(`/pulls/${prNumber}`)) return new Response(null, { status: 404 });
        if (pathname.endsWith('/actions/workflows/ci.yml/runs')) return Response.json({
          total_count: 1, workflow_runs: [{
            id: 1, check_suite_id: 2, path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: SHA,
            status: 'completed', conclusion: 'success', pull_requests: [{ number: prNumber, head: { sha: SHA } }],
          }],
        });
        if (pathname.endsWith('/check-suites/2/check-runs')) return Response.json({
          total_count: PREMERGE_REQUIRED_CHECKS.length,
          check_runs: PREMERGE_REQUIRED_CHECKS.map((name) => ({
            name, head_sha: SHA, app: { id: 15368 }, status: 'completed', conclusion: 'success',
          })),
        });
      }
      return fetch(url, options);
    });
    let smSession = f.smSession;
    let workOrder = original;
    if (project) {
      const projectId = 'proj_review';
      const { applyProjectInput } = require('../src/lib/projects');
      const config = applyProjectInput({ name: 'Review', slug: 'review', primaryRepo: repo },
        { projectId, ownerMemberId: 'owner', nowMs: Date.now() });
      await store.saveProject('owner', { ...config, coordinatorSessionId: smSession.sessionId });
      smSession = await store.updateSession(smSession.sessionId, {
        isSuperMaster: false, sessionRole: PROJECT_COORDINATOR_ROLE, projectId, projectRepo: { repo },
      });
      ({ workOrder } = await store.mutateWorkOrder(original.roomId, original.workOrderId, () => ({ patch: {
        projectId, createdBy: { memberId: 'owner' }, verificationStrategy: 'hub_unified_premerge',
        deliveryEvidence: { state: 'pr_ready', repo, prNumber, prUrl: `https://github.com/${repo}/pull/${prNumber}`, headSha: SHA, riskTier: 'L2' },
      } })));
    }

    let interrupted;
    let deniedTurn;
    let deniedAt;
    if (scenario.startsWith('resumed')) {
      await assert.rejects(f.start({ workOrder, hosts, smSession, dispatch: async (store, host, envelope, options) => {
        if (deniedBeforeResume) {
          // Emulate an older preparation that enqueued before persisting its workspace binding.
          await store.updateSession(envelope.sessionId, { workspaceId: '', workspacePath: '' });
          await sessions.dispatchTurnStartReliably(store, host, envelope, { ...options, requireDurability: true });
          const [pending] = await store.listPendingTurns(host);
          deniedTurn = pending.turnId;
          assert.deepEqual(await sessionQueue.filterQueuePendingTurns(store, [pending], { forHostPoll: true }), []);
          const child = await store.getSession(envelope.sessionId);
          deniedAt = child.queueOutbox.find((row) => row.turnId === deniedTurn)?.deniedAt;
          assert.ok(deniedAt);
        }
        throw new Error('injected interruption');
      } }), /injected interruption/);
      interrupted = await store.getWorkOrder(original.roomId, original.workOrderId);
      assert.equal(interrupted.verificationStatus, 'preparing');
      if (scenario === 'resumed preparation') {
        await store.updateSession(interrupted.verifierSessionId, { workspaceId: '', workspacePath: '' });
      }
      if (checkoutChanged) {
        const preferred = { ...otherCheckout, git: workspace.git };
        const currentTree = scenario === 'resumed revoked workspace' ? [preferred]
          : [{ ...workspace, git: otherCheckout.git }, preferred];
        await store.upsertHost({ hostId, workspaceTree: currentTree });
        hosts = hosts.map((host) => host.hostId === hostId ? { ...host, workspaceTree: currentTree } : host);
      }
      if (scenario === 'resumed denied turn with revoked access') {
        await store.saveAgentNode({ ...(await store.listAgentNodes()).find((node) => node.agentId === hostId), enabled: false });
      }
      ({ workOrder } = await store.mutateWorkOrder(original.roomId, original.workOrderId,
        () => ({ patch: { verificationLeaseUntil: new Date(0).toISOString() } })));
    }
    let transport;
    let started;
    if (scenario === 'resumed denied turn') {
      await store.upsertHost({ hostId: 'worker', workspaceTree: [workspace] });
      await sessions.reconcileAllExpiredRoomBatches(store);
      const resumed = await store.getWorkOrder(original.roomId, original.workOrderId);
      started = {
        workOrder: resumed, verifierSession: await store.getSession(resumed.verifierSessionId),
        turnId: `t_${resumed.verificationRunId}`,
      };
    } else {
      started = await f.start({ workOrder, hosts, smSession, dispatch: async (store, host, envelope, options) => {
        const result = await sessions.dispatchTurnStartReliably(store, host, envelope, { ...options, requireDurability: true });
        transport = result.transport;
        return result;
      } });
    }
    if (scenario === 'resumed revoked workspace' || scenario === 'resumed denied turn with revoked access') {
      assert.equal(started.workOrder.verificationStatus, 'needs_lead_triage');
      assert.match(started.workOrder.verificationEvidence, /no longer authorized/i);
      assert.equal(transport, undefined);
      assert.deepEqual(await store.listPendingTurns(hostId), []);
      assert.ok((await store.getSession(interrupted.verifierSessionId)).archivedAt);
      return;
    }
    assert.equal(started.workOrder.verificationStatus, 'verifying',
      started.workOrder.triageReason || started.workOrder.verificationEvidence
      || `run ${started.workOrder.verificationRunId}, lease ${started.workOrder.verificationLeaseUntil}`);
    if (scenario !== 'resumed denied turn') assert.equal(transport, 'http_pending_queue');
    assert.match(started.turnId, /^t_sm_verify_/);
    assert.equal(started.verifierSession.hostId, hostId);
    if (deniedBeforeResume) {
      assert.notEqual(started.verifierSession.sessionId, interrupted.verifierSessionId);
      assert.notEqual(started.workOrder.verificationRunId, interrupted.verificationRunId);
      assert.notEqual(started.turnId, deniedTurn);
      assert.equal(started.workOrder.verificationRunAttempt, interrupted.verificationRunAttempt + 1);
      assert.equal(started.workOrder.verificationDeadlineAt, interrupted.verificationDeadlineAt);
      const old = await store.getSession(interrupted.verifierSessionId);
      assert.ok(old.archivedAt);
      assert.equal(old.queueOutbox.find((row) => row.turnId === deniedTurn)?.deniedAt, deniedAt);
    } else if (interrupted) {
      assert.equal(started.verifierSession.sessionId, interrupted.verifierSessionId);
    }
    const pending = await store.listPendingTurns(hostId);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].turnId, started.turnId);
    assert.equal(pending[0].envelope.payload.workspacePath || '', scenario === 'Chief' ? '' : workspace.path);
    assert.deepEqual(pending[0].envelope.payload.githubContext, delegated ? { repo, profileId: 'scoped-review' } : undefined);

    if (scenario === 'changed path') pending[0].envelope.payload.workspacePath = alternate.path;
    if (scenario === 'lost workspace') await store.upsertHost({ hostId, workspaceTree: [alternate] });
    const denied = scenario === 'changed path' || scenario === 'lost workspace';
    const polled = await sessionQueue.filterQueuePendingTurns(store, pending, { forHostPoll: true });
    const child = await store.getSession(started.verifierSession.sessionId);
    assert.deepEqual(polled.map(({ turnId }) => turnId), denied ? [] : [started.turnId], child.queueError);
    assert.equal(child.workspaceId, scenario === 'Chief' ? '' : workspace.workspaceId);
    assert.equal(child.workspacePath, scenario === 'Chief' ? '' : workspace.path);
    assert.equal(Boolean(child.queueOutbox?.find((row) => row.turnId === started.turnId)?.deniedAt), denied);
  });
}

test('a base retry with a legacy L3 alert remains blocked by a current human boundary', () => {
  const { isVerificationBaseRetryDue } = require('../src/lib/workOrderSerialVerification');
  const order = {
    status: 'completed', verificationStatus: 'pending_verification',
    verificationBaseRetry: { notBefore: 100, forceFull: true },
    escalationMeta: { blockerCategory: 'l3_human_approval' },
  };
  assert.equal(isVerificationBaseRetryDue(order, 99), false);
  assert.equal(isVerificationBaseRetryDue(order, 100), true);
  for (const boundary of [
    { pendingApproval: true },
    { humanApprovedAt: 'approved' },
    { humanResolvedAt: 'resolved' },
    { escalationTier: 'needs_human_decision' },
    { blockedAsWork: { state: 'awaiting_human_decision' } },
    { mergeState: { status: 'awaiting_l3_approval' } },
    { verificationStatus: 'escalated' },
    { escalationMeta: { blockerCategory: 'interactive_auth' } },
  ]) assert.equal(isVerificationBaseRetryDue({ ...order, ...boundary }, 100), false, JSON.stringify(boundary));
});

test('room sweep re-dispatches a due base retry from an archived phase with a stale L3 alert and SLA handback', async (t) => {
  const f = await fixture(t);
  const nowMs = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  await f.store.saveSuperMasterPolicy('owner', { parallelVerification: false });
  for (const [sessionId, nextSessionId] of [['sm_middle', 'sm_active'], ['sm_active', '']]) {
    await f.store.createSession({ sessionId, hostId: 'sm-host', memberId: 'owner', isSuperMaster: true });
    if (nextSessionId) await f.store.updateSession(sessionId, { archivedAt: new Date(nowMs).toISOString(), nextSessionId });
  }
  await f.store.updateSession('sm_parent', { archivedAt: new Date(nowMs).toISOString(), nextSessionId: 'sm_middle' });
  const { roomId, workOrderId } = f.workOrder;
  const escalationMeta = { blockerCategory: 'l3_human_approval' };
  const gated = await f.store.createWorkOrder(roomId, {
    ...f.workOrder, workOrderId: 'wo_awaiting_human',
    verificationBaseRetry: { notBefore: nowMs, forceFull: true }, escalationMeta, pendingHumanApproval: true,
  });
  await f.store.mutateWorkOrder(roomId, workOrderId, (order) => ({
    patch: {
      verificationBaseRetry: { notBefore: nowMs + 1, forceFull: true, previousBase: PR_BASE },
      escalationMeta,
      verificationRunId: 'old_run', verificationRunAttempt: 1,
      slaRecovery: {
        generationKey: require('../src/lib/dueWorkOrderSweep').workOrderGeneration({
          ...order, verificationRunId: 'old_run', verificationRunAttempt: 1,
        }).key,
        status: 'bounded_handoff',
      },
    },
  }));
  await sessions.runRoomBatchSweepTick(f.store, nowMs);
  assert.equal((await f.store.getWorkOrder(roomId, workOrderId)).verificationRunId, 'old_run');
  assert.ok((await f.store.getSession(roomId)).dueSweep?.trackedDueIds.includes(workOrderId));
  t.mock.timers.setTime(nowMs + 60_001);
  await sessions.reconcileAllExpiredRoomBatches(f.store, Date.now(), {
    cursor: { slowRooms: [{ roomId, stage: 'orders', timeouts: 3, retryAtMs: Date.now() + 900_000 }] },
  });
  const order = await f.store.getWorkOrder(roomId, workOrderId);
  assert.equal(order.verificationStatus, 'verifying');
  assert.equal(order.verificationRunAttempt, 2);
  const child = await f.store.getSession(order.verifierSessionId);
  assert.equal(child.parentSuperMasterSessionId, 'sm_active');
  assert.equal(child.targetWorkOrderRoomId, roomId);
  const [packet] = await f.store.listMessages(child.sessionId, 5);
  assert.equal(JSON.parse(packet.content).reviewScope.mode, 'full');
  assert.equal((await f.store.getWorkOrder(roomId, gated.workOrderId)).verificationStatus, 'pending_verification');
  t.mock.timers.setTime(nowMs + 120_002);
  await sessions.runRoomBatchSweepTick(f.store, Date.now());
  assert.equal((await f.store.getWorkOrder(roomId, workOrderId)).verificationRunAttempt, 2);
});

test('Managed SWA keeps heartbeat fast and starts a due base retry despite slow storage preflight', async (t) => {
  const f = await fixture(t);
  const nowMs = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  t.mock.method(sessions, 'runSuperMasterAutomationTick', async () => {});
  t.mock.method(sessionQueue, 'recoverHostQueues', async () => {});
  const { roomId, workOrderId } = f.workOrder;
  await f.store.mutateWorkOrder(roomId, workOrderId, () => ({
    patch: { verificationBaseRetry: { notBefore: nowMs, forceFull: true, previousBase: PR_BASE } },
  }));
  const gated = await f.store.createWorkOrder(roomId, {
    ...f.workOrder, workOrderId: 'wo_later_human_block',
    verificationBaseRetry: { notBefore: nowMs + 1, forceFull: true },
  });
  const hostRequest = (hostId) => request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': hostId },
  });
  const heartbeat = async (hostId) => {
    const entered = Date.now();
    const result = await handleHostHeartbeat(hostRequest(hostId));
    assert.equal(result.status, 200);
    assert.ok(Date.now() - entered < 9_000, 'heartbeat response must retain margin from the adapter timeout');
    return result.jsonBody;
  };
  const loadWorkOrder = f.store.getWorkOrder.bind(f.store);
  let retryPreflight = false;
  t.mock.method(f.store, 'getWorkOrder', async (...args) => {
    if (retryPreflight && args[1] === workOrderId) t.mock.timers.setTime(Date.now() + 1_100);
    return loadWorkOrder(...args);
  });
  const finish = f.store.finishRoomBatchSweep.bind(f.store);
  t.mock.method(f.store, 'finishRoomBatchSweep', async (...args) => {
    const { roomSweepRemainingMs } = require('../src/lib/roomSweepDeadline');
    if (!retryPreflight) assert.ok(roomSweepRemainingMs() <= 6_000, 'heartbeat checkpoint must not take the retry budget');
    return finish(...args);
  });
  t.mock.timers.setTime(nowMs + 1);
  await heartbeat('worker');
  await flushHeartbeatOrchestrationSweeps(f.store);
  assert.equal((await heartbeat('worker')).verificationBaseRetryPending, true);
  assert.equal((await loadWorkOrder(roomId, workOrderId)).verificationStatus, 'pending_verification');
  await f.store.mutateWorkOrder(roomId, gated.workOrderId, () => ({
    patch: { humanDecisions: [{ status: 'pending' }] },
  }));
  t.mock.timers.setTime(nowMs + 60_001);
  await heartbeat('worker');
  await flushHeartbeatOrchestrationSweeps(f.store);
  assert.equal((await heartbeat('worker')).verificationBaseRetryPending, true);
  assert.equal((await loadWorkOrder(roomId, workOrderId)).verificationStatus, 'pending_verification',
    'a heartbeat does not execute even a previously checkpointed retry');
  assert.equal((await handleHostVerificationBaseRetry(request())).status, 401);
  const { promise: reading, resolve: readStarted } = Promise.withResolvers();
  const { promise: release, resolve: finishRead } = Promise.withResolvers();
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).hostname === 'api.github.com') {
      readStarted();
      await release;
    }
    return fetch(url, options);
  });
  retryPreflight = true;
  const retry = handleHostVerificationBaseRetry(hostRequest('worker'));
  try {
    assert.equal(await Promise.race([reading.then(() => 'reading'), retry.then(() => 'returned')]), 'reading');
    await heartbeat('reviewer');
    assert.equal((await handleHostVerificationBaseRetry(hostRequest('reviewer'))).status, 204);
  } finally {
    finishRead();
  }
  assert.equal((await retry).status, 204);
  const order = await loadWorkOrder(roomId, workOrderId);
  assert.equal(order.verificationStatus, 'verifying');
  assert.equal(order.verificationRunAttempt, 1);
  const [packet] = await f.store.listMessages(order.verifierSessionId, 5);
  assert.equal(JSON.parse(packet.content).reviewScope.mode, 'full');
  assert.equal((await handleHostVerificationBaseRetry(hostRequest('worker'))).status, 204);
  assert.equal((await loadWorkOrder(roomId, workOrderId)).verificationRunId, order.verificationRunId);
  assert.equal((await f.store.getWorkOrder(roomId, gated.workOrderId)).verificationStatus, 'pending_verification');
  assert.equal(f.pendingWrites.filter(({ envelope }) =>
    envelope.sessionId === order.verifierSessionId).length, 1);
});

test('rolled-phase base retry resumes lost preparation and reconciles an ownerKind-only verifier deadline', async (t) => {
  const f = await fixture(t);
  const nowMs = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  await f.store.saveSuperMasterPolicy('owner', { parallelVerification: false });
  const { roomId, workOrderId } = f.workOrder;
  await f.store.createSession({ sessionId: 'sm_successor', hostId: 'sm-host', memberId: 'owner', isSuperMaster: true });
  await f.store.updateSession(roomId, { archivedAt: new Date(nowMs).toISOString(), nextSessionId: 'sm_successor' });
  const { workOrder } = await f.store.mutateWorkOrder(roomId, workOrderId, () => ({
    patch: { dispatchedBySuperMasterSessionId: '', verificationBaseRetry: { notBefore: nowMs, forceFull: true } },
  }));
  t.mock.method(f.store, 'enqueuePendingTurn', async () => { throw new Error('injected preparation crash'); }, { times: 1 });
  await assert.rejects(sessions.triggerSuperMasterWorkOrderVerification(f.store, roomId, workOrder), /injected preparation crash/);
  const before = await f.store.getWorkOrder(roomId, workOrderId);
  assert.equal(before.verificationStatus, 'preparing');
  await sessions.runRoomBatchSweepTick(f.store, nowMs);
  assert.equal(f.pendingWrites.length, 0, 'Live lease is not replayed');
  t.mock.timers.tick(120001);
  for (const { hostId } of f.hosts) await f.store.upsertHost({ hostId });
  // The handoff page is periodic, so let its existing cadence process the expired lease.
  t.mock.timers.tick(15 * 60_000);
  for (const { hostId } of f.hosts) await f.store.upsertHost({ hostId });
  await sessions.runRoomBatchSweepTick(f.store, Date.now());
  const resumed = await f.store.getWorkOrder(roomId, workOrderId);
  assert.equal(resumed.verificationStatus, 'verifying');
  assert.equal(resumed.verificationRunId, before.verificationRunId);
  assert.equal(resumed.verifierSessionId, before.verifierSessionId);
  assert.equal(resumed.verificationDeadlineAt, before.verificationDeadlineAt, 'A resumed lease cannot move the deadline');
  assert.equal(f.pendingWrites.length, 1);
  assert.ok(await f.store.getPendingTurn(resumed.verifierHostId, `t_${resumed.verificationRunId}`));
  t.mock.timers.setTime(Date.parse(resumed.verificationDeadlineAt) + 1);
  for (const { hostId } of f.hosts) await f.store.upsertHost({ hostId });
  await sessions.runRoomBatchSweepTick(f.store, Date.now());
  const after = await f.store.getWorkOrder(roomId, workOrderId);
  assert.equal(after.verificationStatus, 'needs_lead_triage');
  assert.ok((await f.store.getSession(resumed.verifierSessionId)).archivedAt);
});

test('host failover uses scoped heartbeat health and admits a healthy former verifier', async (t) => {
  const f = await fixture(t);
  const { roomId, workOrderId } = f.workOrder;
  await f.store.saveGithubConfig('owner', { bindings: { 'example/project': { profileId: 'work' } } });
  for (const [hostId, { probe, ...fields }] of Object.entries({
    'a-hot': { loadSummary: { memoryPct: 90, sampledAtMs: Date.now() } },
    'a-offline': { status: 'offline' },
    'a-degraded': { status: 'degraded' },
    'a-unhealthy': { health: 'unhealthy' },
    'a-probe': { probe: { spawnPipe: { ok: false, reason: 'spawn_eperm' } } },
    'a-auth': { probe: { githubApi: { ok: true, profiles: { work: { ok: false, reason: 'github_unauthorized' } } } } },
    reviewer: { activeTurnsCount: 2, loadSummary: { memoryPct: 90, sampledAtMs: Date.now() - 61_000 } },
  })) {
    const adapterType = hostId === 'a-hot' ? 'dsh' : 'copilot-cli';
    await f.store.saveAgentNode({ agentId: hostId, adapterType, allowedMembers: ['owner'] });
    await f.store.upsertHost({
      hostId, adapterType, activeTurnsCount: 0, ...fields,
      workspaceTree: [{ workspaceId: 'repo', path: 'C:\\repo', git: {
        repo: 'example/project', remoteHost: 'github.com', pushTransport: 'https',
        pushHealth: 'ok', canGitPush: true, canCreatePr: true,
      } }],
      githubAuth: { cliAvailable: true, profiles: [{ profileId: 'work', status: 'authenticated', login: 'example', host: 'github.com' }] },
      controlPlane: { canCreatePr: true, ghPrOwners: ['example'], probes: probe },
    });
  }
  const { workOrder } = await f.store.mutateWorkOrder(roomId, workOrderId, () => ({ patch: {
    status: 'failed', taskType: 'implementation', verifierHostId: 'reviewer', resultPreview: '',
    nodes: { worker: { ...f.workOrder.nodes.worker, status: 'failed', error: 'Authorization error' } },
  } }));
  const result = await sessions.triggerSuperMasterWorkOrderVerification(f.store, roomId, workOrder);
  const replacement = result.workOrder.supersededBy;
  assert.ok(replacement, result.workOrder.triageReason || result.workOrder.verificationEvidence);
  const dispatched = await f.store.getWorkOrder(replacement.roomId, replacement.workOrderId);
  assert.deepEqual(dispatched.targetHostIds, ['reviewer']);
});

test('exhausted PR binding retries stop dispatch and preserve unresolved scope approval', async (t) => {
  for (const [label, scopeChanged] of [['same target', false], ['retarget', true], ['unclassified', undefined]]) {
    await t.test(label, async (t) => {
      const f = await fixture(t);
      const nowMs = Date.now();
      t.mock.timers.enable({ apis: ['Date'], now: nowMs });
      const transport = globalThis.fetch;
      t.mock.method(globalThis, 'fetch', (url, options) => new URL(url).hostname === 'api.github.com'
        ? new Response(null, { status: 503 }) : transport(url, options));
      const { workOrder } = await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({
        patch: {
          verificationStrategy: 'hub_unified_premerge',
          deliveryEvidence: {
            state: 'pr_ready', repo: PR_BASE.repo, prNumber: PR_BASE.prNumber, headSha: SHA, riskTier: 'L2',
            prUrl: `https://github.com/${PR_BASE.repo}/pull/${PR_BASE.prNumber}`,
          },
          verificationBaseRetry: { notBefore: nowMs, forceFull: true, previousBase: PR_BASE, scopeChanged },
        },
      }));
      let current = workOrder;
      for (let attempt = 1; attempt <= 4; attempt++) {
        const result = await f.start({ workOrder: current });
        current = result.workOrder;
        assert.equal(current.verificationStatus, 'pending_verification');
        assert.equal(current.verificationBaseRetry.readAttempts, attempt);
        assert.equal(current.verificationBaseRetry.forceFull, true);
        assert.equal(current.verificationBaseRetry.scopeChanged, scopeChanged);
        t.mock.timers.setTime(current.verificationBaseRetry.notBefore);
      }
      const last = await f.start({ workOrder: current });
      assert.equal(last.workOrder.verificationStatus, 'needs_lead_triage');
      assert.equal(last.workOrder.verificationBaseRetry, null);
      assert.equal(Boolean(last.workOrder.verificationScopeRequiresApproval), scopeChanged !== false);
      assert.equal(f.dispatched.length, 0);
    });
  }
});

test('a second due base retry at the sweep deadline keeps its last read attempt for the next sweep', async (t) => {
  const f = await fixture(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const { roomId, workOrderId } = f.workOrder;
  await f.store.mutateWorkOrder(roomId, workOrderId, () => ({
    patch: { verificationBaseRetry: { notBefore: now, forceFull: true } },
  }));
  const later = await f.store.createWorkOrder(roomId, {
    ...f.workOrder, workOrderId: 'wo_later',
    verificationBaseRetry: { notBefore: now + 1, forceFull: true, readAttempts: 4 },
  });
  t.mock.timers.setTime(now + 1);
  const transport = globalThis.fetch;
  let githubReadsAfterFirst = 0;
  let firstSweep = true;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const { hostname, pathname } = new URL(url);
    if (hostname === 'api.github.com' && firstSweep) {
      if (Date.now() === now + 6_501) {
        githubReadsAfterFirst += 1;
        return new Response(null, { status: 503 });
      }
      if (pathname.startsWith(`/repos/${PR_BASE.repo}/compare/`)) t.mock.timers.setTime(now + 6_501);
    }
    return transport(url, options);
  });
  const sweep = () => sessions.reconcileAllExpiredRoomBatches(f.store, Date.now(), { deadlineAtMs: Date.now() + 10_000 });
  const result = await sweep();
  assert.equal((await f.store.getWorkOrder(roomId, workOrderId)).verificationStatus, 'verifying');
  const deferred = await f.store.getWorkOrder(roomId, later.workOrderId);
  assert.equal(deferred.verificationStatus, 'pending_verification');
  assert.deepEqual(deferred.verificationBaseRetry, later.verificationBaseRetry);
  assert.equal(githubReadsAfterFirst, 0);
  assert.equal(result.interrupted, false);
  assert.deepEqual(result.cursor?.slowRooms ?? [], []);

  firstSweep = false;
  await sweep();
  const resumed = await f.store.getWorkOrder(roomId, later.workOrderId);
  assert.equal(resumed.verificationStatus, 'verifying');
  assert.equal(resumed.verificationRunAttempt, 1);
  assert.deepEqual(resumed.verificationPrecheck.reviewBase, PR_BASE);
});

test('base retry preflight can exhaust the sweep read budget without consuming an attempt', async (t) => {
  const f = await fixture(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const { roomId, workOrderId } = f.workOrder;
  const { workOrder } = await f.store.mutateWorkOrder(roomId, workOrderId, () => ({
    patch: { verificationBaseRetry: { notBefore: now, forceFull: true } },
  }));
  const listSessions = f.store.listSessionsForMember.bind(f.store);
  t.mock.method(f.store, 'listSessionsForMember', (...args) => {
    t.mock.timers.setTime(now + 6_500);
    return listSessions(...args);
  }, { times: 1 });
  const transport = globalThis.fetch;
  const fetch = t.mock.method(globalThis, 'fetch', (url, options) => new URL(url).hostname === 'api.github.com'
    ? new Response(null, { status: 503 }) : transport(url, options));
  await withRoomSweepDeadline(now + 10_000, () => f.start({ workOrder }));
  const current = await f.store.getWorkOrder(roomId, workOrderId);
  assert.deepEqual(current.verificationBaseRetry, workOrder.verificationBaseRetry);
  assert.equal(fetch.mock.callCount(), 0);
});

test('a slow GitHub base read uses a bounded slice and persists the read attempt in the same sweep', async (t) => {
  const f = await fixture(t);
  const now = Date.now();
  const { roomId, workOrderId } = f.workOrder;
  const { workOrder } = await f.store.mutateWorkOrder(roomId, workOrderId, (order) => ({
    patch: verifier.retryPrReviewPatch(order, { status: 'changed' }, now),
  }));
  const transport = globalThis.fetch;
  let aborted = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).hostname !== 'api.github.com') return transport(url, options);
    const { signal } = options;
    const timer = setTimeout(() => {}, 10_000);
    try {
      await waitForRoomSweepAbort(signal);
    } finally {
      clearTimeout(timer);
      aborted = signal.aborted;
    }
  });
  const sweep = await sessions.reconcileAllExpiredRoomBatches(f.store, now, { deadlineAtMs: now + 10_000 });
  assert.equal(sweep.interrupted, false);
  assert.equal(aborted, true);
  const pending = await f.store.getWorkOrder(roomId, workOrderId);
  assert.equal(pending.verificationStatus, 'pending_verification');
  assert.equal(pending.verificationBaseRetry.readAttempts, 1);
  assert.ok(pending.verificationBaseRetry.notBefore > workOrder.verificationBaseRetry.notBefore);
});

test('private PR routing blocks without repo access and still retries transient or unified read failures', async (t) => {
  for (const [status, unified] of [[404, false], [503, false], [429, false], [404, true], [403, true]]) {
    await t.test(`${status} ${unified ? 'unified' : 'legacy'}`, async (t) => {
      const f = await fixture(t);
      const { workOrder } = await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({
        patch: {
          verificationBaseRetry: { notBefore: 0 },
          ...(unified ? {
            verificationStrategy: 'hub_unified_premerge',
            deliveryEvidence: { state: 'pr_ready', prNumber: 123, prUrl: 'https://github.com/example/project/pull/123', headSha: SHA, riskTier: 'L2' },
          } : { verificationStrategy: 'legacy_dual' }),
        },
      }));
      const transport = globalThis.fetch;
      t.mock.method(globalThis, 'fetch', (url, options) => new URL(url).hostname === 'api.github.com'
        ? new Response(null, { status }) : transport(url, options));
      const hosts = f.hosts.map((host) => ({
        ...host,
        controlPlane: { ghPrOwners: [unified ? 'example' : 'another-owner'],
          probes: { githubApi: { ok: true, profiles: { example: { ok: true } } } } },
        workspaceTree: [{ workspaceId: 'other', path: 'C:\\repo', git: { repo: 'another-owner/project' } }],
        mcpServers: [{ serverId: 'github-mcp-server', status: 'connected', authenticated: true }],
      }));
      let triage;
      const result = await f.start({ workOrder, hosts, wakeTriage: (order) => { triage = order; } });
      assert.equal(f.dispatched.length, 0);
      if (status === 404 && !unified) {
        assert.equal(triage.verificationStatus, 'needs_lead_triage');
        assert.match(triage.triageReason, /no online readonly verifier host.*example\/project/i);
        assert.equal(triage.verificationBaseRetry, null);
      } else {
        assert.equal(result.workOrder.verificationPrecheck?.reviewBaseDelegated, undefined);
        assert.equal(verifier.planHostPrMerge(result.workOrder, { nowMs: Date.now() }).eligible, false);
        if (!unified) {
          assert.equal(result.workOrder.verificationStatus, 'pending_verification');
          assert.ok(result.workOrder.verificationBaseRetry.notBefore > Date.now());
        }
      }
    });
  }
});

test('a legacy Critic verdict cannot cite a different PR at the reviewed head', async (t) => {
  const f = await fixture(t);
  const started = await f.start();
  const result = await f.verify(started, { prNumber: PR_BASE.prNumber + 1, headSha: SHA });
  assert.equal(result.jsonBody.code, 'PR_BINDING_MISMATCH');
  assert.equal((await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId)).verificationStatus, 'verifying');
});

test('L3 Critic PASS is recorded before approval only for proven disjoint base drift', async (t) => {
  for (const scenario of ['disjoint', 'overlap', 'retarget', 'changed merge base', 'unavailable']) {
    await t.test(scenario, async (t) => {
      const f = await fixture(t);
      const { roomId, workOrderId } = f.workOrder;
      const { repo, prNumber, ref } = PR_BASE;
      const prUrl = `https://github.com/${repo}/pull/${prNumber}`;
      const advancedSha = 'd'.repeat(40);
      const prFiles = [{ filename: 'api/pr.js', status: 'modified' }];
      let liveSha = PR_BASE.sha, liveRef = ref, verdictChecks = false, overlap = scenario === 'overlap';
      const transport = globalThis.fetch;
      t.mock.method(globalThis, 'fetch', (url, options) => {
        const { origin, pathname } = new URL(url);
        if (origin !== 'https://api.github.com') return transport(url, options);
        if (pathname.endsWith(`/pulls/${prNumber}`)) return Response.json({
          number: prNumber, html_url: prUrl, state: 'open', draft: false, head: { sha: SHA },
          base: { ref: liveRef, sha: PR_BASE.sha, repo: { full_name: repo } },
          changed_files: prFiles.length,
        });
        if (pathname.endsWith(`/git/ref/heads/${ref}`)) {
          return Response.json({ ref: `refs/heads/${ref}`, object: { type: 'commit', sha: liveSha } });
        }
        if (pathname.endsWith('/actions/workflows/ci.yml/runs')) return Response.json({
          total_count: 1, workflow_runs: [{
            id: 1, check_suite_id: 2, path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: SHA,
            status: 'completed', conclusion: 'success', pull_requests: [{ number: prNumber, head: { sha: SHA } }],
          }],
        });
        if (pathname.endsWith('/check-suites/2/check-runs')) return Response.json({
          total_count: PREMERGE_REQUIRED_CHECKS.length,
          check_runs: PREMERGE_REQUIRED_CHECKS.map((name) => ({
            name, head_sha: SHA, app: { id: 15368 }, status: 'completed', conclusion: 'success',
          })),
        });
        assert.notEqual(liveRef, 'release', 'Never prove drift across target refs');
        if (pathname.endsWith('/files')) return Response.json(prFiles);
        const [from, to] = pathname.split('/').at(-1).split('...');
        if (to === liveSha && verdictChecks) {
          if (scenario === 'unavailable') return new Response(null, { status: 503 });
          return Response.json({
            status: 'ahead', behind_by: 0, total_commits: 1, commits: [{ sha: liveSha }],
            merge_base_commit: { sha: from },
            files: overlap ? prFiles : [{ filename: 'docs/unrelated.md', status: 'added' }],
          });
        }
        assert.equal(to, SHA);
        return Response.json({
          total_commits: 1, commits: [{ sha: SHA }], files: prFiles,
          merge_base_commit: { sha: verdictChecks && scenario === 'changed merge base' ? liveSha : PR_BASE.mergeBaseSha },
        });
      });
      const { workOrder } = await f.store.mutateWorkOrder(roomId, workOrderId, () => ({
        patch: { verificationStrategy: 'hub_unified_premerge',
          deliveryEvidence: { state: 'pr_ready', repo, prNumber, prUrl, headSha: SHA, riskTier: 'L3' } },
      }));
      const started = await f.start({ workOrder });
      assert.deepEqual(started.workOrder.verificationPrecheck.reviewBase, PR_BASE);
      liveSha = advancedSha;
      liveRef = scenario === 'retarget' ? 'release' : ref;
      verdictChecks = true;
      const result = await f.verify(started, { evidence: `VERDICT: PASS\n${EVIDENCE}` });
      const saved = await f.store.getWorkOrder(roomId, workOrderId);
      assert.equal(f.network.some(({ envelope }) => envelope.type === 'work_order.merge_pr'), false);
      if (scenario !== 'disjoint') {
        assert.equal(result.status, 409);
        assert.equal(result.jsonBody.code, 'STALE_VERIFICATION_BASE');
        assert.equal(saved.verificationStatus, 'pending_verification');
        assert.equal(saved.verificationBaseRetry.scopeChanged, scenario === 'retarget');
        assert.equal(saved.verificationHistory?.some(({ verdict }) => verdict === 'verified') ?? false, false);
        return;
      }
      assert.equal(result.status, 200, JSON.stringify(result.jsonBody));
      assert.equal(saved.mergeState.status, 'awaiting_l3_approval');
      assert.equal(saved.mergeState.reviewedHeadSha, SHA);
      assert.equal(saved.verificationHistory.at(-1).verdict, 'verified');
      assert.deepEqual(saved.verificationHistory.at(-1).reviewedBase, PR_BASE);
      assert.deepEqual(saved.verificationPrecheck.reviewBase, {
        ...PR_BASE, sha: advancedSha, originalReviewedBaseSha: PR_BASE.sha, tier1BaseDriftReused: true, fileOverlap: false,
      });
      assert.equal(verifier.planHostPrMerge(saved).reason, 'awaiting_l3_approval');

      const { workOrder: approved } = await f.store.mutateWorkOrder(roomId, workOrderId, () => ({
        patch: { humanApprovedAt: new Date().toISOString(), approvedHeadSha: SHA },
      }));
      const hosts = [{
        ...f.hosts[1], controlPlane: { unifiedPremerge: true, unifiedPremergeContractVersion: 3 },
        workspaceTree: [{ workspaceId: 'project', path: '/repos/project', git: { repo, pushHealth: 'ok', canCreatePr: true, canGitPush: true } }],
      }];
      liveSha = 'e'.repeat(40);
      overlap = true;
      const merge = await verifier.dispatchHostPrMerge({
        store: f.store, workOrder: approved, hosts,
        sendToUser: () => assert.fail('L3 approval cannot authorize a merge after overlapping base drift'),
      });
      assert.equal(merge.reason, 'stale_review_base');
      assert.equal(merge.workOrder.verificationStatus, 'pending_verification');
    });
  }
});

test('a slow GitHub failure cannot reset a newer active base retry', async (t) => {
  const f = await fixture(t);
  const { workOrder } = await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({
    patch: { verificationBaseRetry: { forceFull: false, notBefore: 0 } },
  }));
  const transport = globalThis.fetch;
  const { promise: reading, resolve: markReading } = Promise.withResolvers();
  const { promise: failedRead, resolve: releaseFailure } = Promise.withResolvers();
  let blocked = false;
  let baseRef = PR_BASE.ref;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (new URL(url).pathname.endsWith(`/pulls/${PR_BASE.prNumber}`)) {
      if (!blocked) {
        blocked = true;
        markReading();
        return failedRead;
      }
      return Response.json({
        number: PR_BASE.prNumber, html_url: `https://github.com/${PR_BASE.repo}/pull/${PR_BASE.prNumber}`,
        state: 'open', draft: false, head: { sha: SHA },
        base: { ref: baseRef, sha: PR_BASE.sha, repo: { full_name: PR_BASE.repo } },
      });
    }
    return transport(url, options);
  });
  const slow = f.start({ workOrder });
  await reading;
  const fast = await f.start({ workOrder });
  let current = await f.store.getWorkOrder(workOrder.roomId, workOrder.workOrderId);
  assert.equal(current.verificationStatus, 'verifying');
  assert.deepEqual(current.verificationPrecheck.reviewBase, PR_BASE);
  baseRef = 'release';
  const verdict = await f.verify(fast);
  assert.equal(verdict.jsonBody.code, 'STALE_VERIFICATION_BASE');
  releaseFailure(new Response(null, { status: 503 }));
  await slow;
  current = await f.store.getWorkOrder(workOrder.roomId, workOrder.workOrderId);
  assert.equal(current.verificationStatus, 'pending_verification');
  assert.equal(current.verificationRunId, fast.workOrder.verificationRunId);
  assert.equal(current.verificationBaseRetry.forceFull, true);
  assert.equal(current.verificationAttempts || 0, 0);
  assert.equal(f.dispatched.length, 1);
});

test('unified target scope gates full Round-2 reviews and pre-merge retries', async (t) => {
  const replacement = { prNumber: PR_BASE.prNumber + 1 };
  for (const [label, {
    retry = false, target = {}, evidence = {}, baseRetry, transientRead = false,
    retargetWithMissingMergeBase = false, scopeApproval = false,
  }] of [
    ['same-branch rework', {}],
    ['same-branch pre-merge retry', { retry: true }],
    ['same-target replacement', { target: replacement }],
    ['same-target replacement with a classified full retry', {
      target: replacement, baseRetry: { scopeChanged: false },
    }],
    ['a matching prior base cannot classify a legacy full retry', { baseRetry: {}, scopeApproval: true }],
    ['same-target replacement with a legacy full retry after a transient GitHub error', {
      target: replacement, baseRetry: {}, transientRead: true, scopeApproval: true,
    }],
    ['replacement still requires approval if the previous target cannot be verified', {
      target: replacement, baseRetry: { scopeChanged: false, previousBase: { prNumber: PR_BASE.prNumber } },
      scopeApproval: true,
    }],
    ['L3 same-target replacement', { target: replacement, evidence: { riskTier: 'L3' } }],
    ['same-target replacement explicitly requiring approval', { target: replacement, evidence: { requiresHumanApproval: true } }],
    ['repository changed on rework', { target: { repo: 'example/retargeted' }, scopeApproval: true }],
    ['base ref changed on rework', { target: { ref: 'release' }, scopeApproval: true }],
    ['observed pre-merge retarget even if restored before re-review', {
      retry: true, target: { ref: 'release' }, scopeApproval: true,
    }],
    ['a deferred retry preserves a retarget observed without a merge base', {
      retry: true, retargetWithMissingMergeBase: true, scopeApproval: true,
    }],
  ]) await t.test(label, async (t) => {
    const f = await fixture(t);
    const { roomId, workOrderId } = f.workOrder;
    const read = () => f.store.getWorkOrder(roomId, workOrderId);
    const patch = (update) => f.store.mutateWorkOrder(roomId, workOrderId, () => ({ patch: update }));
    const ready = ({ repo, prNumber }, headSha, overrides) => ({
      state: 'pr_ready', repo, prNumber, prUrl: `https://github.com/${repo}/pull/${prNumber}`, headSha, riskTier: 'L2',
      ...overrides,
    });
    let base = PR_BASE, headSha = SHA, ciReads = 0, githubUnavailable = false, mergeBaseUnavailable = false;
    const transport = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (url, options) => {
      if (new URL(url).origin !== 'https://api.github.com') return transport(url, options);
      const { pathname, searchParams } = new URL(url);
      const { repo } = base;
      if (githubUnavailable) return new Response(null, { status: 503 });
      if (pathname === `/repos/${repo}/pulls/${base.prNumber}`) return Response.json({
        number: base.prNumber, html_url: ready(base, headSha).prUrl, state: 'open', draft: false,
        head: { sha: headSha }, base: { ref: base.ref, sha: base.sha, repo: { full_name: repo } },
      });
      if (pathname === `/repos/${repo}/git/ref/heads/${base.ref}`) {
        return Response.json({ ref: `refs/heads/${base.ref}`, object: { type: 'commit', sha: base.sha } });
      }
      if (pathname === `/repos/${repo}/actions/workflows/ci.yml/runs`) {
        assert.equal(searchParams.get('head_sha'), headSha);
        const id = ++ciReads;
        return Response.json({ total_count: 1, workflow_runs: [{
          id, check_suite_id: id, path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: headSha,
          status: 'completed', conclusion: 'success', pull_requests: [{ number: base.prNumber, head: { sha: headSha } }],
        }] });
      }
      if (pathname === `/repos/${repo}/check-suites/${ciReads}/check-runs`) return Response.json({
        total_count: PREMERGE_REQUIRED_CHECKS.length,
        check_runs: PREMERGE_REQUIRED_CHECKS.map((name) => ({
          name, head_sha: headSha, app: { id: 15368 }, status: 'completed', conclusion: 'success',
        })),
      });
      assert.equal(pathname, `/repos/${repo}/compare/${base.sha}...${headSha}`, 'No incremental ancestry check after base drift');
      if (mergeBaseUnavailable) return new Response(null, { status: 503 });
      return Response.json({ merge_base_commit: { sha: base.mergeBaseSha } });
    });

    await patch({ verificationStrategy: 'hub_unified_premerge', deliveryEvidence: ready(base, headSha) });
    const first = await f.start({ workOrder: await read() });
    assert.deepEqual(first.workOrder.verificationPrecheck.reviewBase, PR_BASE);
    const verdict = await f.verify(first, retry
      ? { evidence: `VERDICT: PASS\n${EVIDENCE}` }
      : { verdict: 'rejected', evidence: 'VERDICT: BLOCK\n[P1] Add a regression test.' });
    assert.equal(verdict.status, 200, JSON.stringify(verdict.jsonBody));
    assert.equal(verdict.jsonBody.workOrder.verificationHistory.at(-1).verdict, retry ? 'verified' : 'rejected');

    if (!Object.keys(target).length || retry) {
      base = { ...base, sha: 'd'.repeat(40), mergeBaseSha: retry ? base.mergeBaseSha : 'd'.repeat(40) };
    }
    base = { ...base, ...target };
    if (retry) {
      const result = await verifier.dispatchHostPrMerge({
        store: f.store, workOrder: await read(),
        hosts: [{
          ...f.hosts[1], controlPlane: { unifiedPremerge: true, unifiedPremergeContractVersion: 2 },
          workspaceTree: [{
            workspaceId: 'project', path: '/repos/project',
            git: { repo: base.repo, pushHealth: 'ok', canCreatePr: true },
          }],
        }],
        sendToUser: () => assert.fail('Merge must not dispatch with stale review evidence'),
      });
      assert.equal(result.reason, 'stale_review_base');
      if (scopeApproval && !retargetWithMissingMergeBase) {
        base = { ...base, ref: PR_BASE.ref };
        await patch(verifier.retryPrReviewPatch(result.workOrder, { status: 'unavailable' }, Date.now() - 60000));
      }
    } else {
      headSha = NEXT_SHA;
      const { configSnapshot } = await read();
      await patch({ status: 'completed', verificationStatus: 'pending_verification', verificationReworkPending: false,
        configSnapshot: { ...configSnapshot, projectRepo: { ...configSnapshot.projectRepo, repo: base.repo } },
        appends: [{ appendId: 'rework', status: 'completed', deliveryEvidence: ready(base, headSha, evidence) }],
        ...(baseRetry ? { verificationBaseRetry: { forceFull: true, previousBase: PR_BASE, notBefore: 0, ...baseRetry } } : {}),
      });
    }

    if (transientRead) {
      githubUnavailable = true;
      const deferred = await f.start({ workOrder: await read() });
      assert.equal(deferred.workOrder.verificationStatus, 'pending_verification');
      assert.equal(deferred.workOrder.verificationBaseRetry.scopeChanged, undefined);
      assert.equal(deferred.workOrder.verificationBaseRetry.readAttempts, 1);
      githubUnavailable = false;
      t.mock.timers.enable({ apis: ['Date'], now: deferred.workOrder.verificationBaseRetry.notBefore });
    }
    if (retargetWithMissingMergeBase) {
      base = { ...base, ref: 'release' };
      mergeBaseUnavailable = true;
      const deferred = await f.start({ workOrder: await read() });
      assert.equal(deferred.workOrder.verificationStatus, 'pending_verification');
      assert.equal(deferred.workOrder.verificationBaseRetry.scopeChanged, true);
      base = { ...base, ref: PR_BASE.ref };
      mergeBaseUnavailable = false;
      t.mock.timers.enable({ apis: ['Date'], now: deferred.workOrder.verificationBaseRetry.notBefore });
    }

    const second = await f.start({ workOrder: await read() });
    assert.equal(ciReads, retargetWithMissingMergeBase ? 3 : 2, 'The new review must recheck GitHub CI');
    assert.notEqual(second.verifierSession.sessionId, first.verifierSession.sessionId);
    const { reviewBase, prReady, githubVerification } = second.workOrder.verificationPrecheck;
    assert.deepEqual(reviewBase, base);
    assert.equal(githubVerification.prNumber, base.prNumber);
    assert.equal(githubVerification.headSha, headSha);
    assert.equal(prReady.riskTier, evidence.riskTier || 'L2');
    const requiresHumanApproval = evidence.riskTier === 'L3' || evidence.requiresHumanApproval === true;
    assert.equal(prReady.requiresHumanApproval, requiresHumanApproval);
    assert.equal(second.workOrder.reviewMetrics.reviewScopeMode, 'full');
    assert.equal(second.workOrder.reviewMetrics.fallbackReason, 'review_base_changed_or_unverified');
    assert.equal(second.workOrder.verificationAncestry, null);
    assert.equal(Boolean(second.workOrder.verificationScopeRequiresApproval), scopeApproval);
    const [packet] = await f.store.listMessages(second.verifierSession.sessionId, 5);
    assert.deepEqual(JSON.parse(packet.content).reviewScope, { mode: 'full', fallbackReason: 'review_base_changed_or_unverified' });
    const passed = await f.verify(second, { evidence: `VERDICT: PASS at ${headSha}\n[P2] Optional naming cleanup.` });
    if (base.repo !== PR_BASE.repo) {
      assert.equal(passed.status, 409);
      assert.equal(passed.jsonBody.code, 'UNTRUSTED_LEDGER');
      assert.match(passed.jsonBody.error, /BINDING_REPO_DRIFT/);
      return;
    }
    assert.equal(passed.status, 200, JSON.stringify(passed.jsonBody));
    const saved = await read();
    assert.equal(saved.verificationHistory.at(-1).reviewedSha, headSha);
    assert.deepEqual(saved.verificationHistory.at(-1).reviewedBase, base);
    assert.equal(saved.mergeState.advisoryOnlyP2, true);
    assert.deepEqual(saved.mergeState.findingCounts, { P0: 0, P1: 0, P2: 1 });
    const requiresApproval = requiresHumanApproval || scopeApproval;
    assert.equal(saved.mergeState.status, requiresApproval ? 'awaiting_l3_approval' : 'merge_eligible');
    assert.equal(Boolean(saved.verificationScopeRequiresApproval), scopeApproval);
    assert.equal(verifier.planHostPrMerge(saved).eligible, !requiresApproval);
  });
});

test('commit-only legacy rework cannot narrow the PR review scope', async (t) => {
  const f = await fixture(t);
  const { workOrder } = await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, (latest) => ({
    patch: {
      nodes: { worker: { ...latest.nodes.worker, resultPreview: `Commit ${NEXT_SHA}; tests PASSED` } },
      verificationHistory: [{ isolatedVerifier: true, verdict: 'rejected', evidence: '[P1] Add coverage.',
        reviewedSha: SHA, reviewedBase: false }],
    },
  }));
  const result = await f.start({ workOrder });
  assert.equal(result.workOrder.verificationPrecheck.reviewBase, false);
  assert.equal(result.workOrder.reviewMetrics.reviewScopeMode, 'repair_patch');
  assert.equal(globalThis.fetch.mock.calls.some(({ arguments: [url] }) => new URL(url).hostname === 'api.github.com'), false);
});

for (const [label, response, isAncestor, baseRef = PR_BASE.ref, mergeBaseSha = PR_BASE.mergeBaseSha] of [
  ['linear history', () => Response.json({ status: 'ahead', behind_by: 0, total_commits: 1,
    commits: [{ sha: NEXT_SHA, parents: [{ sha: SHA }] }] }), true],
  ['merge history', () => Response.json({ status: 'ahead', behind_by: 0, total_commits: 1,
    commits: [{ sha: NEXT_SHA, parents: [{ sha: PR_BASE.sha }, { sha: SHA }] }] }), true],
  ['truncated graph', () => Response.json({ status: 'ahead', behind_by: 0, total_commits: 2,
    commits: [{ sha: NEXT_SHA, parents: [{ sha: SHA }] }] })],
  ['rebased history', () => Response.json({ status: 'diverged', behind_by: 2 }), false],
  ['nonzero behind count', () => Response.json({ status: 'ahead', behind_by: 1 }), false],
  ['missing commit', () => new Response(null, { status: 404 })],
  ['network error', () => { throw new TypeError('fetch failed'); }],
  ['retargeted PR', null, undefined, 'release'],
  ['changed effective merge base', null, undefined, PR_BASE.ref, PR_BASE.sha],
]) {
  test(`Critic re-review uses live GitHub ancestry: ${label}`, async (t) => {
    const f = await fixture(t);
    const { roomId, workOrderId } = f.workOrder;
    const { workOrder } = await f.store.mutateWorkOrder(roomId, workOrderId, () => ({
      patch: {
        resultPreview: `Commit ${NEXT_SHA}; PR #123; test PASSED`,
        verificationHistory: [{
          verdict: 'rejected', isolatedVerifier: true, reviewedSha: SHA, reviewedBase: PR_BASE, evidence: '[P1] Add a regression test.',
        }],
        ...(label === 'missing commit' ? { appends: [{
          appendId: 'rework', status: 'completed', resultPreview: `Commit ${NEXT_SHA}; PR #123; test PASSED`,
          verificationAncestry: { verified: true, priorSha: SHA, headSha: NEXT_SHA, isAncestor: true },
        }] } : {}),
      },
    }));
    const transport = globalThis.fetch;
    const compareCalls = [];
    let targetRef = baseRef, unavailable = false;
    t.mock.method(globalThis, 'fetch', (url, options) => {
      if (!String(url).startsWith('https://api.github.com/')) return transport(url, options);
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'manual');
      assert.ok(options.signal instanceof AbortSignal);
      if (new URL(url).pathname === '/repos/example/project/pulls/123') {
        if (unavailable) return new Response(null, { status: 503 });
        return Response.json({
          number: 123, html_url: 'https://github.com/example/project/pull/123', state: 'open', draft: false,
          head: { sha: NEXT_SHA }, base: { ref: targetRef, sha: PR_BASE.sha, repo: { full_name: PR_BASE.repo } },
        });
      }
      if (new URL(url).pathname === `/repos/example/project/compare/${PR_BASE.sha}...${NEXT_SHA}`) {
        return Response.json({ merge_base_commit: { sha: mergeBaseSha } });
      }
      assert.equal(new URL(url).pathname, `/repos/example/project/compare/${SHA}...${NEXT_SHA}`);
      assert.ok(response, 'A retargeted PR must not attempt to establish a repair delta');
      compareCalls.push(url);
      return response();
    });

    const started = await f.start({ workOrder });
    const [packetMessage] = await f.store.listMessages(started.verifierSession.sessionId, 5);
    const { reviewScope } = JSON.parse(packetMessage.content);
    if (!response) {
      assert.equal(compareCalls.length, 0);
      assert.deepEqual(reviewScope, { mode: 'full', fallbackReason: 'review_base_changed_or_unverified' });
      assert.match(f.dispatched.at(-1).envelope.payload.prompt, /Full re-review: Review the full delivery diff/);
      return;
    }
    assert.equal(compareCalls.length, 1);
    assert.deepEqual(reviewScope, isAncestor === true
      ? label === 'merge history' ? { mode: 'full', fallbackReason: 'non_linear_history' }
        : { mode: 'incremental', diffRange: `${SHA}..${NEXT_SHA}` }
      : { mode: 'repair_patch', fallbackReason: isAncestor === false ? 'not_ancestor' : 'ancestry_unverifiable' });
    const saved = await f.store.getWorkOrder(roomId, workOrderId);
    assert.equal(saved.reviewMetrics.reviewScopeMode, reviewScope.mode);
    assert.equal(saved.reviewMetrics.fallbackReason, reviewScope.fallbackReason || '');
    assert.equal(saved.verificationAncestry.verified, isAncestor !== undefined);
    assert.equal(saved.verificationAncestry.priorSha, SHA);
    assert.equal(saved.verificationAncestry.headSha, NEXT_SHA);
    if (isAncestor !== undefined) assert.equal(saved.verificationAncestry.isAncestor, isAncestor);
    if (label === 'linear history') {
      targetRef = 'release';
      const { workOrder: preparing } = await f.store.mutateWorkOrder(roomId, workOrderId, () => ({
        patch: { verificationStatus: 'preparing', verificationLeaseUntil: new Date(0).toISOString() },
      }));
      const recovered = await f.start({ workOrder: preparing });
      assert.equal(recovered.workOrder.verificationRunId, started.workOrder.verificationRunId);
      assert.equal(recovered.workOrder.reviewMetrics.reviewScopeMode, 'incremental');
      assert.deepEqual(recovered.workOrder.verificationPrecheck.reviewBase, PR_BASE);
      const stale = await f.verify(recovered);
      assert.equal(stale.status, 409);
      assert.equal(stale.jsonBody.code, 'STALE_VERIFICATION_BASE');
      const requeued = await f.store.getWorkOrder(roomId, workOrderId);
      assert.equal(requeued.verificationStatus, 'pending_verification');
      assert.equal(requeued.verificationAttempts || 0, saved.verificationAttempts || 0);
      assert.equal(requeued.verificationBaseRetry.forceFull, true);
      assert.equal(requeued.verificationBaseRetry.scopeChanged, true);
      const retired = await f.store.getSession(recovered.verifierSession.sessionId);
      assert.ok(retired.archivedAt);
      assert.equal(retired.verifierNoVerdictAt, undefined);
      const full = await f.start({ workOrder: requeued });
      assert.equal(full.workOrder.reviewMetrics.reviewScopeMode, 'full');
      assert.notEqual(full.workOrder.verificationRunId, recovered.workOrder.verificationRunId);
    } else if (label === 'missing commit') {
      unavailable = true;
      const retry = await f.verify(started);
      assert.equal(retry.status, 409);
      assert.equal(retry.jsonBody.code, 'VERIFICATION_BASE_UNAVAILABLE');
      const requeued = await f.store.getWorkOrder(roomId, workOrderId);
      assert.equal(requeued.verificationStatus, 'pending_verification');
      assert.ok(requeued.verificationBaseRetry.notBefore > Date.now());
      assert.equal(requeued.verificationBaseRetry.forceFull, false);
    }
  });
}

for (const { report, hasReviewedBaseline = false } of [
  { report: 'Cannot tell whether CI failed.' },
  { report: 'Cannot verify whether 3 tests failed.', hasReviewedBaseline: true },
  { report: 'No tests failed.' },
  { report: 'No API unit tests failed.' },
  { report: 'None of the tests failed.' },
  { report: 'There is no evidence that 3 tests failed.' },
  { report: '0 tests failed.' },
  { report: 'Zero unit tests failed.' },
  { report: 'The run finished without failing tests.' },
  { report: 'Neither CI nor the build failed.' },
  { report: 'CI checks never failed.' },
  { report: 'CI jobs have not failed.' },
  { report: 'It is unclear whether CI failed.' },
  { report: 'It is uncertain whether CI failed.' },
  { report: 'It is uncertain whether CI failed and 3 tests failed locally.' },
  { report: 'It is uncertain whether CI failed, or whether 3 tests failed locally.', hasReviewedBaseline: true },
  { report: 'It is uncertain whether CI failed and I independently verified that 3 tests passed locally.' },
  { report: 'It is unclear whether the --reporter output says 3 tests failed.' },
  { report: 'I am not certain if any required checks failed.' },
  { report: 'It is not clear if any required checks failed.' },
  { report: 'Unknown if build failed.' },
  { report: 'It is unverified whether 3 tests failed.' },
  { report: 'Unsure if CI failed or the build failed.' },
  { report: 'Unable to confirm whether the test command exited with code 1.' },
]) {
  test(`Critic missing inputs preserve ${hasReviewedBaseline ? 'the prior BLOCK baseline' : 'Round 1'}: ${report}`, async (t) => {
    const f = await fixture(t);
    const { roomId, workOrderId } = f.workOrder;
    const headSha = hasReviewedBaseline ? NEXT_SHA : SHA;
    const priorHistory = hasReviewedBaseline ? [{
      verdict: 'rejected', isolatedVerifier: true, reviewedSha: SHA, evidence: '[P1] Fix duplicate writes.',
    }] : [];
    await f.store.mutateWorkOrder(roomId, workOrderId, () => ({
      patch: {
        resultPreview: `Commit ${headSha}; PR #123`,
        verificationHistory: priorHistory,
        verificationAttempts: priorHistory.length,
      },
    }));
    const reviewOptions = { isAncestor: (base, head) => base === SHA && head === NEXT_SHA };
    const started = await f.start(reviewOptions);
    const evidence = `[CRITIC_MISSING_REQUIRED_INPUTS] The exact-head diff is missing. ${report}`;
    const blocked = await f.verify(started, { verdict: 'rejected', evidence });
    assert.equal(blocked.status, 200);
    assert.equal(blocked.jsonBody.verdict, 'rejected');
    const saved = await f.store.getWorkOrder(roomId, workOrderId);
    assert.equal(saved.verificationAttempts, priorHistory.length, 'Missing inputs do not consume the rejection budget');
    assert.deepEqual(saved.verificationHistory, priorHistory, 'Missing inputs do not write a reviewed baseline');
    assert.equal(saved.verificationEvidence, evidence);
    assert.ok(saved.appends.length, 'The worker receives a request to supplement the evidence');

    const { workOrder } = await f.store.mutateWorkOrder(roomId, workOrderId, (latest) => ({
      patch: {
        status: 'completed',
        nodes: { worker: { ...latest.nodes.worker, status: 'completed' } },
        appends: latest.appends.map((append) => ({
          ...append, status: 'completed', resultPreview: `Commit ${headSha}; tests PASSED`,
        })),
      },
    }));
    const resumed = await f.start({ ...reviewOptions, workOrder });
    assert.ok(resumed?.verifierSession);
    assert.equal(resumed.workOrder.headSha, headSha);
    const { prompt } = f.dispatched.at(-1).envelope.payload;
    assert.match(prompt, hasReviewedBaseline ? /Round 2\+: Scope freeze/ : /Round 1: Review the full delivery diff/);
    const [packetMsg] = await f.store.listMessages(resumed.verifierSession.sessionId, 5);
    const packet = JSON.parse(packetMsg.content);
    assert.equal(packet.priorReviewedSha, hasReviewedBaseline ? SHA : undefined);
    if (hasReviewedBaseline) assert.equal(packet.reviewScope.diffRange, `${SHA}..${NEXT_SHA}`);
    else {
      assert.deepEqual(packet.reviewScope, { mode: 'full' });
      assert.doesNotMatch(prompt, /Round 2\+:/);
    }
    assert.match(prompt, /actual diff or concrete verification outputs.*CRITIC_MISSING_REQUIRED_INPUTS/);
  });
}

for (const { evidence, findings, severity } of [
  { evidence: 'The browser trace is missing, but CI failed on the exact SHA.', severity: 'P0' },
  { evidence: 'No tests failed, but CI failed on api-unit.', severity: 'P0' },
  { evidence: 'No browser trace was available and CI failed on api-unit.', severity: 'P0' },
  { evidence: 'It is unclear whether CI failed; 3 tests failed locally.', severity: 'P0' },
  { evidence: 'It is uncertain whether CI failed and I independently verified that 3 tests failed locally.', severity: 'P0' },
  ...[' \u2014 ', ' \u2013 ', ' -- ', '; ', '. ', '\r\n', ' yet ', ' and '].map((separator) => ({
    evidence: `It is unclear whether CI failed${separator}local output confirms 3 tests failed.`,
    severity: 'P0',
  })),
  { evidence: 'None of the tests failed \u2014 CI failed on api-unit.', severity: 'P0' },
  { evidence: 'The trace is missing; cannot tell whether CI failed, but CI failed for the exact SHA.', severity: 'P0' },
  { evidence: 'Cannot verify whether build failed without logs, but check `api-unit` failed on the exact SHA.', severity: 'P0' },
  { evidence: 'Cannot determine whether CI failed; the unit test command exited with code 1.', severity: 'P0' },
  {
    evidence: 'Cannot verify whether CI failed without the exact-head output.',
    findings: [{ severity: 'P1', category: 'correctness', message: 'A retry writes the same delivery twice.' }],
    severity: 'P1',
  },
  { evidence: 'Cannot tell whether CI failed without output.\n[P1] A retry writes the same delivery twice.', severity: 'P1' },
]) {
  test(`Critic missing-input marker cannot hide ${severity} evidence: ${evidence}`, async (t) => {
    const f = await fixture(t);
    const started = await f.start();
    const blocked = await f.verify(started, {
      verdict: 'rejected',
      evidence: `[CRITIC_MISSING_REQUIRED_INPUTS] ${evidence}`,
      ...(findings ? { findings } : {}),
    });
    assert.equal(blocked.status, 200);
    assert.equal(blocked.jsonBody.verdict, 'rejected');
    const saved = await f.store.getWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId);
    assert.equal(saved.verificationAttempts, 1);
    assert.equal(saved.verificationHistory.at(-1).reviewedSha, SHA);
    assert.equal(saved.verificationHistory.at(-1).effectiveSeverity, severity);
  });
}

test('issue-280: room sweep prioritizes urgent L3 scope, coalesces mixed legacy backlogs immediately, and honors explicit_lock', async (t) => {
  const f = await fixture(t);
  const nowMs = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const smId = f.smSession.sessionId;
  await f.store.upsertHost({
    hostId: 'sm-host',
    models: ['claude-sonnet-4.5', 'gemini-4-neon', 'gpt-6.3-astra'],
    modelsSource: 'live',
  });
  await f.store.mutateWorkOrder(f.workOrder.roomId, f.workOrder.workOrderId, () => ({
    patch: { verificationStatus: 'verified' },
  }));

  // Part A: wo_a_normal (even alongside an older still-running urgent ledger_wave hook!) sorts BEFORE wo_b_urgent_l3;
  // only genuinely ready urgent L3 hooks may win the single-flight slot.
  await f.store.createWorkOrder(smId, delivery({
    workOrderId: 'wo_a_running_wave_280',
    dispatchedBySuperMasterSessionId: smId,
    ownerKind: 'super_master',
    status: 'running',
    verificationStatus: 'pending_delivery',
    automationMeta: { kind: 'ledger_wave' },
    configSnapshot: { projectRepo: { repo: 'example/repo-a' }, executionMode: 'readonly' },
  }));
  await registerWorkOrderFollowup(f.store, smId, 'wo_a_running_wave_280', {
    precondition: { kind: 'terminal' }, wakeOnTerminal: true,
    ownerMemberId: 'owner', ownerSuperMasterSessionId: smId,
    nextGoal: 'Still running wave must not poison priority', nowMs: nowMs - 10 * FOLLOWUP_BATCH_WINDOW_MS,
  });

  await f.store.createWorkOrder(smId, delivery({
    workOrderId: 'wo_a_normal_280',
    dispatchedBySuperMasterSessionId: smId,
    ownerKind: 'super_master',
    taskType: 'review',
    verificationStatus: 'verified',
    configSnapshot: { projectRepo: { repo: 'example/repo-a' }, executionMode: 'readonly' },
  }));
  await registerWorkOrderFollowup(f.store, smId, 'wo_a_normal_280', {
    precondition: { kind: 'terminal' }, wakeOnTerminal: true,
    ownerMemberId: 'owner', ownerSuperMasterSessionId: smId,
    nextGoal: 'Normal review', nowMs: nowMs - FOLLOWUP_BATCH_WINDOW_MS,
  });

  await f.store.createWorkOrder(smId, delivery({
    workOrderId: 'wo_b_urgent_l3_280',
    dispatchedBySuperMasterSessionId: smId,
    ownerKind: 'super_master',
    status: 'blocked',
    verificationStatus: 'escalated',
    escalationTier: 'needs_human_decision',
    pendingHumanApproval: true,
    configSnapshot: { projectRepo: { repo: 'example/repo-b' }, executionMode: 'readonly' },
  }));
  await registerWorkOrderFollowup(f.store, smId, 'wo_b_urgent_l3_280', {
    precondition: { kind: 'terminal' }, wakeOnTerminal: true,
    ownerMemberId: 'owner', ownerSuperMasterSessionId: smId,
    nextGoal: 'Urgent L3 human approval', nowMs,
  });

  await sessions.reconcileAllExpiredRoomBatches(f.store, nowMs);
  assert.equal((await f.store.getWorkOrder(smId, 'wo_b_urgent_l3_280')).followupHook.status, 'enqueued');
  assert.equal((await f.store.getWorkOrder(smId, 'wo_a_normal_280')).followupHook.status, 'wake_pending');

  // Settle urgent L3 wake and dispose wo_a_normal_280.
  const urgentTurnId = (await f.store.getWorkOrder(smId, 'wo_b_urgent_l3_280')).followupHook.wakeTurnId;
  assert.equal((await sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'sm-host' },
    params: { sessionId: smId },
    body: { role: 'assistant', status: 'completed', turnId: urgentTurnId, content: 'Handled urgent L3.' },
  }))).status, 201);
  await f.store.mutateWorkOrder(smId, 'wo_a_normal_280', (cur) => ({
    patch: { followupHook: { ...cur.followupHook, status: 'disposed' } },
  }));
  await f.store.mutateWorkOrder(smId, 'wo_a_running_wave_280', (cur) => ({
    patch: { followupHook: { ...cur.followupHook, status: 'disposed' } },
  }));

  // Part B: 2 legacy (!wakeOnTerminal) + 1 wakeOnTerminal:true in the SAME repo on a static catalog:
  // partitioning keeps legacy coalescing immediately while keeping wakeOnTerminal:true strict.
  await f.store.upsertHost({ hostId: 'sm-host', models: ['claude-sonnet-4.5'], modelsSource: 'static' });
  for (const [id, wakeOnTerminal] of [['wo_mix_legacy_1', false], ['wo_mix_legacy_2', false], ['wo_mix_native_1', true]]) {
    await f.store.createWorkOrder(smId, delivery({
      workOrderId: id, dispatchedBySuperMasterSessionId: smId, ownerKind: 'super_master',
      taskType: 'review', verificationStatus: 'verified',
      configSnapshot: { projectRepo: { repo: 'example/repo-mixed' }, executionMode: 'readonly' },
    }));
    await registerWorkOrderFollowup(f.store, smId, id, {
      precondition: { kind: 'terminal' }, wakeOnTerminal,
      ownerMemberId: 'owner', ownerSuperMasterSessionId: smId,
      nextGoal: `Mixed ${id}`, nowMs,
    });
  }
  await sessions.reconcileAllExpiredRoomBatches(f.store, nowMs);
  const leg1 = (await f.store.getWorkOrder(smId, 'wo_mix_legacy_1')).followupHook;
  const leg2 = (await f.store.getWorkOrder(smId, 'wo_mix_legacy_2')).followupHook;
  const nat1 = (await f.store.getWorkOrder(smId, 'wo_mix_native_1')).followupHook;
  assert.equal(leg1.status, 'enqueued');
  assert.equal(leg2.status, 'enqueued');
  assert.equal(leg1.wakeTurnId, leg2.wakeTurnId);
  assert.match(leg1.wakeTurnId, /^t_followup_batch_/);
  assert.equal(nat1.status, 'wake_pending', 'wakeOnTerminal:true must remain strict even when sharing a scope with legacy items');

  // Part C: explicit_lock on a legacy bucket must NEVER be bypassed by legacy fallback.
  assert.equal((await sessions.handleAppendMessage(request({
    headers: { authorization: 'Bearer isolated-verifier-host-token', 'x-hub-host-id': 'sm-host' },
    params: { sessionId: smId },
    body: { role: 'assistant', status: 'completed', turnId: leg1.wakeTurnId, content: 'Processed legacy mix.' },
  }))).status, 201);
  for (const id of ['wo_mix_legacy_1', 'wo_mix_legacy_2', 'wo_mix_native_1']) {
    await f.store.mutateWorkOrder(smId, id, (cur) => ({
      patch: { followupHook: { ...cur.followupHook, status: 'disposed' } },
    }));
  }
  await f.store.updateSession(smId, { modelLocked: true, preferredModel: 'locked-unavailable-model' });
  await f.store.upsertHost({ hostId: 'sm-host', models: ['claude-sonnet-4.5'], modelsSource: 'live' });
  for (const id of ['wo_locked_legacy_1', 'wo_locked_legacy_2']) {
    await f.store.createWorkOrder(smId, delivery({
      workOrderId: id, dispatchedBySuperMasterSessionId: smId, ownerKind: 'super_master',
      taskType: 'review', verificationStatus: 'verified',
      configSnapshot: { projectRepo: { repo: 'example/repo-locked' }, executionMode: 'readonly' },
    }));
    await registerWorkOrderFollowup(f.store, smId, id, {
      precondition: { kind: 'terminal' }, wakeOnTerminal: false,
      ownerMemberId: 'owner', ownerSuperMasterSessionId: smId,
      nextGoal: `Locked ${id}`, nowMs,
    });
  }
  await sessions.reconcileAllExpiredRoomBatches(f.store, nowMs);
  const locked1 = (await f.store.getWorkOrder(smId, 'wo_locked_legacy_1')).followupHook;
  assert.equal(locked1.status, 'wake_pending');
  assert.equal(locked1.modelRouting?.code, 'EXPLICIT_MODEL_LOCK_UNENTITLED');
});

