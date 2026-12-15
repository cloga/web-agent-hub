'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { createGitHubIssueReader, PREMERGE_REQUIRED_CHECKS } = require('../src/lib/githubIssueEvidence');
const { boundOperationCandidate, dispatchDeliveryContract, extractWorkOrderDeliveryEvidence } = require('../src/lib/workOrderDeliveryEvidence');

const originalLoad = Module._load;
Module._load = function loadWithAzureStub(request) {
  if (request === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
let storeModule, workOrders, verifier, sessions, superMaster, hosts;
try {
  storeModule = require('../src/lib/store');
  workOrders = require('../src/lib/workOrders');
  verifier = require('../src/lib/superMasterVerifier');
  sessions = require('../src/functions/sessions');
  superMaster = require('../src/functions/superMaster');
  hosts = require('../src/functions/hosts');
  require('../src/functions/sessionQueue');
} finally {
  Module._load = originalLoad;
}

const SHA_A = '1111111111111111111111111111111111111111';
const SHA_B = '2222222222222222222222222222222222222222';
const MERGE_SHA = '3333333333333333333333333333333333333333';

function makeCapableHost(hostId, adapterType = 'copilot-cli') {
  return {
    hostId,
    adapterType,
    online: true,
    controlPlane: {
      unifiedPremerge: true,
      unifiedPremergeContractVersion: 1,
    },
  };
}

function makeUnifiedOrder(overrides = {}) {
  const headSha = overrides.headSha || SHA_A;
  const riskTier = overrides.riskTier || 'L2';
  const checkRuns = overrides.checkRuns || [
    { name: 'API + Adapter Unit Tests', status: 'completed', conclusion: 'success', headSha },
    { name: 'Web Mobile + Guardrails', status: 'completed', conclusion: 'success', headSha },
  ];
  return {
    workOrderId: 'wo_unified_1',
    roomId: 'sm_room_1',
    dispatchedBySuperMasterSessionId: 'sm_room_1',
    ownerKind: 'super_master',
    title: 'Phase 2 unified premerge test',
    prompt: 'Implement unified premerge',
    status: 'completed',
    verificationStrategy: workOrders.VERIFICATION_STRATEGIES.HUB_UNIFIED_PREMERGE,
    verificationStatus: 'verifying',
    verificationRunId: 'sm_verify_wo_unified_1_r1',
    verificationAttempts: 0,
    headSha,
    targetHostIds: ['host-a'],
    configSnapshot: {
      executionMode: 'autopilot',
      taskType: 'implementation',
      projectRepo: { repo: 'cloga/web-agent-hub' },
    },
    deliveryEvidence: {
      state: 'pr_ready',
      prNumber: 145,
      prUrl: 'https://github.com/cloga/web-agent-hub/pull/145',
      repo: 'cloga/web-agent-hub',
      headSha,
      riskTier,
      checkRuns,
      requiredChecks: ['API + Adapter Unit Tests', 'Web Mobile + Guardrails'],
      tests: { passed: true, summary: 'npm run verify:fast PASSED' },
    },
    appends: [],
    nodes: { 'host-a': { hostId: 'host-a', status: 'completed', resultPreview: `PR #145 ready at ${headSha}; tests PASSED.` } },
    verificationHistory: [],
    ...overrides,
  };
}

function githubVerification(headSha = SHA_A, status = 'passed') {
  return {
    repo: 'cloga/web-agent-hub', prNumber: 145, headSha, status, runId: 123,
    checkRuns: PREMERGE_REQUIRED_CHECKS.map((name) => ({ name, headSha, status: 'completed', conclusion: 'success' })),
  };
}

function passingStage1(overrides) {
  const order = makeUnifiedOrder(overrides);
  return verifier.runStage1DeterministicPrecheck(order, { githubVerification: githubVerification(order.headSha) });
}

test('only dispatch-bound operation receipts can replace the ordinary pr_ready and CI gate', () => {
  const repo = 'cloga/web-agent-hub';
  const contract = { state: 'issue_created', title: 'Track Stage-1 follow-up' };
  const result = { state: contract.state, repo, issueNumber: 209, issueUrl: `https://github.com/${repo}/issues/209` };
  const order = makeUnifiedOrder({ deliveryEvidence: result, createdAt: '2026-12-14T12:00:00Z' });
  assert.equal(verifier.runStage1DeterministicPrecheck(order).passed, false);
  order.configSnapshot.deliveryContract = contract;
  const observation = { ...result, title: contract.title, notBefore: order.createdAt, status: 'passed' };
  const precheck = (githubOperationVerification) => verifier.runStage1DeterministicPrecheck(order, { githubOperationVerification });
  assert.equal(precheck(observation).passed, true);
  assert.equal(precheck(observation).prReady, undefined);
  assert.equal(precheck(null).passed, false);
  assert.equal(precheck({ ...observation, issueNumber: 210 }).passed, false);
  assert.equal(precheck({ ...observation, repo: 'other/project' }).passed, false);
  order.deliveryEvidence = { ...result, tests: { passed: false } };
  assert.equal(precheck(observation).passed, false);
});

test('terminal Issue and squash merge receipts require the exact dispatch and GitHub bindings', async (t) => {
  const repo = 'cloga/web-agent-hub';
  const web = `https://github.com/${repo}`;
  const issuedAt = '2026-12-14T12:02:00Z';
  const issueUrl = `${web}/issues/209`;
  const prUrl = `${web}/pull/145`;
  const issue = { number: 209, title: 'Track Stage-1 follow-up', html_url: issueUrl, created_at: issuedAt };
  const pull = {
    number: 145, html_url: prUrl, merged: true, merged_at: issuedAt, merge_commit_sha: MERGE_SHA,
    base: { repo: { full_name: repo } }, head: { sha: SHA_A },
  };
  let record;
  let path;
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `https://api.github.com/repos/${repo}/${path}`);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'manual');
    return record ? Response.json(record) : new Response(null, { status: 404 });
  });
  for (const [marker, result, outlet, validRecord, invalidRecords] of [
    [
      'deliveryContract: issue_created Track Stage-1 follow-up',
      { state: 'issue_created', issueNumber: 209, issueUrl }, 'issues/209', issue,
      [{ ...issue, pull_request: {} }, { ...issue, title: 'Different issue' }, { ...issue, created_at: '2026-12-13T12:02:00Z' }],
    ],
    [
      `deliveryContract: pr_merged #145 ${SHA_A}`,
      { state: 'pr_merged', prNumber: 145, prUrl, headSha: SHA_A, mergeSha: MERGE_SHA }, 'pulls/145', pull,
      [{ ...pull, merged: false }, { ...pull, head: { sha: SHA_B } }, { ...pull, merge_commit_sha: SHA_B }],
    ],
  ]) {
    path = outlet;
    const order = makeUnifiedOrder({ createdAt: '2026-12-14T12:00:00Z' });
    order.configSnapshot.deliveryContract = dispatchDeliveryContract([marker]);
    const receipt = {
      role: 'assistant', turnId: 'turn-a', durationMs: 42, content: `\`\`\`json\n${JSON.stringify(result)}\n\`\`\``,
    };
    const binding = { sessionId: 'exec-a', turnId: 'turn-a' };
    order.deliveryEvidence = extractWorkOrderDeliveryEvidence(receipt, order, binding);
    const candidate = boundOperationCandidate(order, order.deliveryEvidence);
    assert.ok(candidate);
    assert.equal(extractWorkOrderDeliveryEvidence({ ...receipt, turnId: 'wrong-turn' }, order, binding), null);
    const mismatched = result.state === 'pr_merged' ? { ...result, headSha: SHA_B } : { ...result, issueUrl: 'https://github.com/other/repo/issues/209' };
    assert.equal(extractWorkOrderDeliveryEvidence({ ...receipt, deliveryEvidence: mismatched }, order, binding), null);
    const noContract = { ...order, configSnapshot: { ...order.configSnapshot, deliveryContract: null } };
    assert.equal(extractWorkOrderDeliveryEvidence(receipt, noContract, binding), null);
    const reader = createGitHubIssueReader(repo);
    for (record of [validRecord, ...invalidRecords, null]) {
      const githubOperationVerification = await reader.verifyOperation(candidate);
      const precheck = verifier.runStage1DeterministicPrecheck(order, { githubOperationVerification });
      assert.equal(precheck.passed, record === validRecord, JSON.stringify(record));
      assert.equal(precheck.prReady, undefined);
    }
  }
  assert.equal(fetch.mock.callCount(), 10);
  assert.throws(() => dispatchDeliveryContract(['deliveryContract: pr_merged #145 123abcd']), /full head SHA/);
  assert.throws(() => dispatchDeliveryContract(['deliveryContract: issue_created A', 'deliveryContract: issue_created B']), /Supply one/);
});

test('strategy negotiation: enables hub_unified_premerge only for capable Super Master non-readonly work orders', () => {
  const capableDsh = makeCapableHost('dsh-1', 'dsh');
  const capableCopilot = makeCapableHost('cop-1', 'copilot-cli');
  const legacyHost = { hostId: 'old-1', adapterType: 'dsh', online: true, controlPlane: {} };
  const badVersionHost = {
    hostId: 'v0-1',
    adapterType: 'copilot-cli',
    online: true,
    controlPlane: { unifiedPremerge: true, unifiedPremergeContractVersion: 0 },
  };

  assert.equal(workOrders.negotiateVerificationStrategy({
    isSuperMasterWorkOrder: true,
    taskType: 'implementation',
    executionMode: 'autopilot',
    targetHosts: [capableDsh, capableCopilot],
    parallelVerification: true,
  }), 'hub_unified_premerge');

  // Legacy adapter or mixed fleet falls back to legacy_dual
  assert.equal(workOrders.negotiateVerificationStrategy({
    isSuperMasterWorkOrder: true,
    taskType: 'implementation',
    executionMode: 'autopilot',
    targetHosts: [capableDsh, legacyHost],
    parallelVerification: true,
  }), 'legacy_dual');
  assert.equal(workOrders.negotiateVerificationStrategy({
    isSuperMasterWorkOrder: true,
    taskType: 'implementation',
    executionMode: 'autopilot',
    targetHosts: [badVersionHost],
    parallelVerification: true,
  }), 'legacy_dual');

  // Non-Super-Master or readonly keeps legacy_dual
  assert.equal(workOrders.negotiateVerificationStrategy({
    isSuperMasterWorkOrder: false,
    taskType: 'implementation',
    executionMode: 'autopilot',
    targetHosts: [capableCopilot],
    parallelVerification: true,
  }), 'legacy_dual');
  assert.equal(workOrders.negotiateVerificationStrategy({
    isSuperMasterWorkOrder: true,
    taskType: 'research',
    executionMode: 'readonly',
    targetHosts: [capableCopilot],
    parallelVerification: true,
  }), 'legacy_dual');

  // Prompt baseline reflects unified premerge without local Critic/self-merge
  const unifiedPrompt = workOrders.buildWorkOrderPrompt({
    workOrder: makeUnifiedOrder(),
    nodeSnapshot: { workspacePath: 'C:\\repo' },
    roomTitle: 'Super Master 直派',
  });
  assert.match(unifiedPrompt, /hub_unified_premerge/);
  assert.match(unifiedPrompt, /pr_ready/);
  assert.match(unifiedPrompt, /不要在本会话重复启动本地 Critic/);

  const legacyPrompt = workOrders.buildWorkOrderPrompt({
    workOrder: makeUnifiedOrder({ verificationStrategy: 'legacy_dual' }),
    nodeSnapshot: { workspacePath: 'C:\\repo' },
    roomTitle: 'Super Master 直派',
  });
  assert.doesNotMatch(legacyPrompt, /hub_unified_premerge/);
});

function makeAzureHostStore(supportsCas) {
  const rows = new Map();
  let revision = 0;
  const save = (entity) => rows.set(entity.rowKey, { ...entity, etag: String(++revision) });
  const hostsTable = {
    async getEntity(partitionKey, rowKey) {
      const row = rows.get(rowKey);
      if (row?.partitionKey !== partitionKey) throw Object.assign(new Error('Not found'), { statusCode: 404 });
      return { ...row };
    },
    async *listEntities() {
      for (const row of rows.values()) yield { ...row };
    },
    async upsertEntity(entity) {
      assert.equal(supportsCas, false, 'CAS writes must use createEntity or updateEntity');
      save(entity);
    },
    ...(supportsCas ? {
      async createEntity(entity) {
        assert.equal(rows.has(entity.rowKey), false);
        save(entity);
      },
      async updateEntity(entity, mode, { etag }) {
        assert.equal(etag, rows.get(entity.rowKey).etag);
        save(entity);
      },
    } : {}),
  };
  return Object.assign(Object.create(storeModule.AzureStorageStore.prototype), {
    hostsTable,
    _initialized: true,
    getAgentNode: async () => null,
    listAgentNodes: async () => [],
    listPendingTurns: async () => [],
    listSessionsForMember: async () => [],
    cleanupQueueOutboxBlobs: async () => {},
  });
}

for (const [supportsCas, adapterType] of [[true, 'copilot-cli'], [false, 'dsh']]) {
  test(`Azure ${supportsCas ? 'CAS' : 'non-CAS'} heartbeat round trip negotiates unified premerge (${adapterType})`, async (t) => {
    const store = makeAzureHostStore(supportsCas);
    const previousTokens = process.env.HUB_HOST_TOKENS_JSON;
    process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ worker: 'test-worker-token', legacy: 'test-legacy-token' });
    storeModule.resetStoreForTest(store);
    t.after(() => {
      storeModule.resetStoreForTest();
      if (previousTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON;
      else process.env.HUB_HOST_TOKENS_JSON = previousTokens;
    });
    const heartbeat = async (hostId, body = {}) => {
      const response = await hosts.handleHostHeartbeat({
        headers: new Map([['x-hub-host-id', hostId], ['authorization', `Bearer test-${hostId}-token`]]),
        json: async () => ({ adapterType, ...body }),
      });
      assert.equal(response.status, 200);
      assert.equal(response.jsonBody.automation, undefined);
    };
    const negotiate = (...records) => workOrders.negotiateVerificationStrategy({
      isSuperMasterWorkOrder: true,
      taskType: 'implementation',
      executionMode: 'autopilot',
      targetHosts: records.map((record) => hosts.mergeAgentWithHeartbeat(null, record, Date.now())),
    });
    const capabilities = { unifiedPremerge: true, unifiedPremergeContractVersion: 1 };
    const workspaceTree = Array.from({ length: 20 }, (_, i) => ({
      workspaceId: `ws-${i}`,
      sessions: Array.from({ length: 20 }, (_, j) => ({
        sessionId: `s-${j}`,
        title: 'x'.repeat(80),
      })),
    }));
    assert.ok(JSON.stringify(workspaceTree).length > storeModule.MAX_HOST_PAYLOAD_CHARS);
    await heartbeat('worker', { workspaceTree, capabilities: { ...capabilities, unknown: 'discard' } });
    const [listed] = await store.listHosts();
    assert.equal(negotiate(listed), 'hub_unified_premerge');
    const saved = await store.getHost('worker');
    assert.deepEqual(saved, listed);
    assert.deepEqual(saved.capabilities, capabilities);
    assert.ok(JSON.stringify(saved).length <= storeModule.MAX_HOST_PAYLOAD_CHARS);
    assert.ok(saved.workspaceTree[0].sessions.length < workspaceTree[0].sessions.length);

    await heartbeat('worker');
    assert.deepEqual((await store.getHost('worker')).capabilities, capabilities);
    await heartbeat('legacy');
    const legacy = await store.getHost('legacy');
    assert.equal(Object.hasOwn(legacy, 'capabilities'), false);
    assert.equal(negotiate(legacy), 'legacy_dual');
    assert.equal(negotiate(saved, legacy), 'legacy_dual');

    const fullUpdate = {
      hostId: 'worker', workspaceTree: [], mcpServers: [], scheduledTasks: [],
      azureAuth: null, githubAuth: null, controlPlane: null,
    };
    await store.upsertHost(fullUpdate);
    assert.deepEqual((await store.getHost('worker')).capabilities, capabilities);
    await store.upsertHost({
      ...fullUpdate,
      capabilities: { unifiedPremerge: false, unifiedPremergeContractVersion: 1.5, unknown: 'discard' },
    });
    const disabled = await store.getHost('worker');
    assert.deepEqual(disabled.capabilities, { unifiedPremerge: false });
    assert.equal(negotiate(disabled), 'legacy_dual');
  });
}

test('Stage-1 precheck for hub_unified_premerge enforces exact-SHA PR CI fail-closed and preserves in_flight', () => {
  const passing = passingStage1();
  assert.equal(passing.passed, true);
  assert.equal(passing.inFlight, false);
  assert.equal(passing.prReady?.prNumber, 145);
  assert.equal(passing.prReady?.headSha, SHA_A);
  const order = makeUnifiedOrder();
  const pending = verifier.runStage1DeterministicPrecheck(order, { githubVerification: githubVerification(SHA_A, 'pending') });
  assert.equal(pending.inFlight, true);
  assert.equal(pending.passed, false);
  const stale = verifier.runStage1DeterministicPrecheck(order, { githubVerification: githubVerification(SHA_B) });
  assert.equal(stale.passed, false);
  assert.equal(stale.inFlight, false);
  order.deliveryEvidence.prUrl = 'https://github.com/other/project/pull/145';
  const crossRepo = verifier.runStage1DeterministicPrecheck(order, { githubVerification: githubVerification() });
  assert.match(crossRepo.shortCircuitReason, /bound repository/);
});

test('Stage-1 rejects explicit CI failure while an exact-head required check is queued', () => {
  const order = makeUnifiedOrder();
  const evidence = order.deliveryEvidence;
  evidence.checkRuns[0] = { ...evidence.checkRuns[0], status: 'queued', conclusion: '' };
  for (const status of ['failure', 'error', 'cancelled', 'timed_out']) {
    evidence.ciStatus = status;
    const result = verifier.runStage1DeterministicPrecheck(order, { githubVerification: githubVerification(SHA_A, 'pending') });
    assert.equal(result.passed, false);
    assert.equal(result.inFlight, false, status);
    assert.match(result.shortCircuitReason, new RegExp(`Structured CI status reports ${status}`));
  }
});

test('Stage-1 does not wait for CI after an explicit test or terminal order failure', async (t) => {
  for (const [label, status, testsPassed, reason] of [
    ['failed tests', 'completed', false, /Structured test evidence reports failure/],
    ['failed order', 'failed', true, /Terminal delivery is failed/],
    ['stopped order', 'stopped', true, /Terminal delivery is stopped/],
    ['blocked order', 'blocked', true, /Terminal delivery is blocked/],
  ]) {
    await t.test(label, () => {
      const order = makeUnifiedOrder({ status });
      order.deliveryEvidence.tests.passed = testsPassed;
      order.deliveryEvidence.checkRuns[0] = {
        ...order.deliveryEvidence.checkRuns[0], status: 'queued', conclusion: '',
      };
      const result = verifier.runStage1DeterministicPrecheck(order, { githubVerification: githubVerification(SHA_A, 'pending') });
      assert.equal(result.passed, false);
      assert.equal(result.inFlight, false);
      assert.match(result.shortCircuitReason, reason);
    });
  }
});

test('Stage-1 uses the fixed required checks, independent of check names reported by the model', () => {
  const order = makeUnifiedOrder();
  const evidence = order.deliveryEvidence;
  evidence.ciStatus = 'queued';
  evidence.checkRuns.push(
    { name: 'Optional', status: 'queued', headSha: SHA_A },
    { name: 'Optional failure', status: 'completed', conclusion: 'failure', headSha: SHA_A },
    { ...evidence.checkRuns[0], status: 'in_progress', conclusion: '', headSha: SHA_B },
  );
  const trusted = githubVerification();
  const result = verifier.runStage1DeterministicPrecheck(order, { githubVerification: trusted });
  assert.equal(result.inFlight, false);
  assert.equal(result.passed, true, result.blockers.join('\n'));

  trusted.checkRuns.pop();
  const incomplete = verifier.runStage1DeterministicPrecheck(order, { githubVerification: trusted });
  assert.equal(incomplete.passed, false);
  assert.equal(incomplete.inFlight, false);
  assert.match(incomplete.shortCircuitReason, /Independent GitHub/);
});

test('P0/P1/P2 findings grading blocks on P0/P1 and allows advisory-only P2', () => {
  const p0 = verifier.evaluatePremergeFindings({ findings: [{ severity: 'P0', detail: 'SQLi' }] });
  assert.equal(p0.hasBlockingFindings, true);
  assert.equal(p0.advisoryOnlyP2, false);

  const p1Text = verifier.evaluatePremergeFindings({ evidence: 'Verified commit.\n- [P1] Missing null guard in foo.js:12' });
  assert.equal(p1Text.hasBlockingFindings, true);
  assert.equal(p1Text.counts.P1, 1);

  const p2Only = verifier.evaluatePremergeFindings({ evidence: 'VERDICT: PASS\n- [P2] Consider renaming helper var' });
  assert.equal(p2Only.hasBlockingFindings, false);
  assert.equal(p2Only.advisoryOnlyP2, true);
  assert.equal(p2Only.counts.P2, 1);
});

test('merge lease expiry permits safe redispatch, preserving idempotency and L3 SHA binding', async () => {
  const store = new storeModule.MemoryStore();
  const baseOrder = makeUnifiedOrder({
    verificationStatus: 'verified',
    verificationPrecheck: passingStage1(),
    verificationHistory: [{
      verdict: 'verified',
      isolatedVerifier: true,
      reviewedSha: SHA_A,
      evidence: `VERDICT: PASS on ${SHA_A}`,
      at: new Date().toISOString(),
    }],
  });
  await store.createWorkOrder(baseOrder.roomId, baseOrder);

  const sentEnvelopes = [];
  const send = async (msg) => {
    sentEnvelopes.push(msg);
    return { sent: true };
  };
  const hosts = [makeCapableHost('host-a', 'copilot-cli')];
  const { githubVerification: _untrusted, ...unverifiedPrecheck } = baseOrder.verificationPrecheck;
  assert.equal(verifier.planHostPrMerge({ ...baseOrder, verificationPrecheck: unverifiedPrecheck }).reason, 'github_premerge_unverified');

  // First dispatch succeeds with zero LLM turns
  const nowMs = Date.parse('2026-12-15T00:00:00Z');
  const first = await verifier.dispatchHostPrMerge({ store, workOrder: baseOrder, hosts, sendToUser: send, nowMs });
  assert.equal(first.dispatched, true);
  assert.equal(sentEnvelopes.length, 1);
  assert.equal(sentEnvelopes[0].message.type, 'work_order.merge_pr');
  assert.equal(sentEnvelopes[0].message.payload.expectedHeadSha, SHA_A);
  assert.equal(first.workOrder.mergeState.status, 'merging');

  // Duplicate dispatch while lease active is deduplicated
  const expiry = Date.parse(first.workOrder.mergeState.leaseUntil);
  const dup = await verifier.dispatchHostPrMerge({ store, workOrder: first.workOrder, hosts, sendToUser: send, nowMs: expiry - 1 });
  assert.equal(dup.dispatched, false);
  assert.equal(dup.duplicate, true);
  assert.equal(sentEnvelopes.length, 1);

  const sendStarted = Promise.withResolvers();
  const oldDelivery = Promise.withResolvers();
  const older = verifier.dispatchHostPrMerge({
    store, workOrder: first.workOrder, hosts, nowMs: expiry,
    sendToUser: () => { sendStarted.resolve(); return oldDelivery.promise; },
  });
  await Promise.race([sendStarted.promise, older.then(() => assert.fail('Expired lease did not dispatch'))]);
  const olderClaim = await store.getWorkOrder(baseOrder.roomId, baseOrder.workOrderId);
  const reclaimed = await verifier.dispatchHostPrMerge({
    store, workOrder: olderClaim, hosts, sendToUser: send, nowMs: Date.parse(olderClaim.mergeState.leaseUntil),
  });
  assert.equal(reclaimed.dispatched, true);
  assert.equal(reclaimed.requestId, first.requestId);
  assert.equal(sentEnvelopes.length, 2);
  oldDelivery.resolve({ sent: false, error: 'Late failure from an expired claim' });
  const failed = await older;
  assert.equal(failed.reason, 'dispatch_failed');
  assert.deepEqual(failed.workOrder.mergeState, reclaimed.workOrder.mergeState);

  // Record GitHub-confirmed merge result
  const confirmed = await verifier.recordHostPrMergeResult({
    store,
    roomId: baseOrder.roomId,
    workOrderId: baseOrder.workOrderId,
    hostId: 'host-a',
    body: {
      ok: true,
      merged: true,
      requestId: first.requestId,
      expectedHeadSha: SHA_A,
      headSha: SHA_A,
      mergeCommitSha: MERGE_SHA,
    },
    send,
  });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.merged, true);
  assert.equal(confirmed.workOrder.mergeState.status, 'merged');
  assert.equal(confirmed.workOrder.releaseStatus.merged.status, 'confirmed');
  assert.equal(confirmed.workOrder.releaseStatus.merged.sha, MERGE_SHA);
  const { merged, ...liveStatus } = confirmed.workOrder.releaseStatus;
  assert.deepEqual(liveStatus, { stage: 'merged', deployedCommit: '', liveVerified: false,
    probeTrack: '', probeEvidence: '', checkedAt: '' });

  // Head race: reviewed SHA !== current headSha blocks merge
  const driftedOrder = {
    ...baseOrder,
    workOrderId: 'wo_drifted',
    headSha: SHA_B,
    deliveryEvidence: { ...baseOrder.deliveryEvidence, headSha: SHA_B },
    verificationPrecheck: passingStage1({ headSha: SHA_B }),
  };
  const driftPlan = verifier.planHostPrMerge(driftedOrder);
  assert.equal(driftPlan.eligible, false);
  assert.equal(driftPlan.reason, 'stale_head');

  // L3 without approval or with mismatched approvedHeadSha is blocked
  const l3Order = {
    ...baseOrder,
    workOrderId: 'wo_l3',
    riskTier: 'L3',
    deliveryEvidence: { ...baseOrder.deliveryEvidence, riskTier: 'L3', requiresHumanApproval: true },
    verificationPrecheck: passingStage1({ riskTier: 'L3' }),
  };
  const l3NoApproval = verifier.planHostPrMerge(l3Order);
  assert.equal(l3NoApproval.eligible, false);
  assert.equal(l3NoApproval.reason, 'awaiting_l3_approval');
  assert.equal(l3NoApproval.requiresL3Approval, true);

  const l3WrongSha = verifier.planHostPrMerge({
    ...l3Order,
    humanApprovedAt: new Date().toISOString(),
    approvedHeadSha: SHA_B,
  });
  assert.equal(l3WrongSha.eligible, false);
  assert.equal(l3WrongSha.reason, 'l3_approval_head_mismatch');

  const l3ExactSha = verifier.planHostPrMerge({
    ...l3Order,
    humanApprovedAt: new Date().toISOString(),
    approvedHeadSha: SHA_A,
  });
  assert.equal(l3ExactSha.eligible, true);
  assert.equal(l3ExactSha.payload.approvedHeadSha, SHA_A);
});

test('recordHostPrMergeResult invalidates L3 approval on STALE_HEAD and rejects unconfirmed merge', async () => {
  const store = new storeModule.MemoryStore();
  const order = makeUnifiedOrder({
    workOrderId: 'wo_stale_res',
    verificationStatus: 'verified',
    humanApprovedAt: new Date().toISOString(),
    approvedHeadSha: SHA_A,
    mergeState: {
      status: 'merging',
      requestId: 'merge_wo_stale_res_111111111111',
      hostId: 'host-a',
      repo: 'cloga/web-agent-hub',
      prNumber: 145,
      prUrl: 'https://github.com/cloga/web-agent-hub/pull/145',
      headSha: SHA_A,
      reviewedHeadSha: SHA_A,
      reviewerVerified: true,
      riskTier: 'L3',
    },
  });
  await store.createWorkOrder(order.roomId, order);

  const staleRes = await verifier.recordHostPrMergeResult({
    store,
    roomId: order.roomId,
    workOrderId: order.workOrderId,
    hostId: 'host-a',
    body: {
      ok: false,
      merged: false,
      requestId: 'merge_wo_stale_res_111111111111',
      expectedHeadSha: SHA_A,
      headSha: SHA_B,
      code: 'STALE_HEAD',
      error: 'PR head moved',
    },
  });
  assert.equal(staleRes.merged, false);
  assert.equal(staleRes.workOrder.mergeState.status, 'stale_head');
  assert.notEqual(staleRes.workOrder.verificationStatus, 'verified');
  assert.equal(staleRes.workOrder.acceptedDelivery, null);
  assert.equal(staleRes.workOrder.mergeState.reviewerVerified, false);
  assert.equal(staleRes.workOrder.mergeState.reviewedHeadSha, '');
  assert.equal(staleRes.workOrder.approvedHeadSha, '');
  assert.equal(staleRes.workOrder.humanApprovedAt, '');
  assert.equal(staleRes.workOrder.releaseStatus?.merged, undefined);
  assert.equal(verifier.planHostPrMerge(staleRes.workOrder).eligible, false);
  assert.equal(verifier.planHostPrMerge(staleRes.workOrder).reason, 'stale_head');
});

test('non-isolated verified work order cannot pass planHostPrMerge without independent isolated review', () => {
  const nonIsolatedOrder = makeUnifiedOrder({
    verificationStatus: 'verified',
    verificationPrecheck: passingStage1(),
    mergeState: {
      status: 'merge_eligible',
      repo: 'cloga/web-agent-hub',
      prNumber: 145,
      prUrl: 'https://github.com/cloga/web-agent-hub/pull/145',
      headSha: SHA_A,
      reviewedHeadSha: SHA_A,
      reviewerVerified: false,
      riskTier: 'L2',
    },
    verificationHistory: [{
      verdict: 'verified',
      isolatedVerifier: false,
      reviewedSha: SHA_A,
      evidence: `Manual verify on ${SHA_A}`,
      at: new Date().toISOString(),
    }],
  });
  const plan = verifier.planHostPrMerge(nonIsolatedOrder);
  assert.equal(plan.eligible, false);
  assert.equal(plan.reason, 'missing_independent_review');
});

test('L3 Decision Inbox approve requires exact SHA and sends the merge to the host user', async (t) => {
  const auth = require('../src/lib/auth');
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  const prevPubSub = process.env.WEB_PUBSUB_CONNECTION_STRING;
  process.env.HUB_SESSION_SECRET = 'unified-premerge-test-secret';
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner_test', displayName: 'Owner', role: 'owner', pin: '1234' },
  ]);
  const sends = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).origin, 'https://pubsub.example.test');
    const envelope = JSON.parse(options.body);
    if (envelope.type === 'work_order.merge_pr') sends.push({ url, envelope });
    return { ok: true, status: 202 };
  });
  try {
    const store = storeModule.getStore();
    const now = new Date().toISOString();
    await store.createSession({
      sessionId: 'sm_l3_gate',
      memberId: 'owner_test',
      hostId: 'host-a',
      title: 'SM L3',
      isSuperMaster: true,
    });
    await store.upsertHost({
      hostId: 'host-a',
      displayName: 'Host A',
      adapterType: 'copilot-cli',
      status: 'online',
      lastSeenAt: now,
      capabilities: { unifiedPremerge: true, unifiedPremergeContractVersion: 1 },
    });
    const order = makeUnifiedOrder({
      workOrderId: 'wo_l3_explicit_sha',
      roomId: 'sm_l3_gate',
      dispatchedBySuperMasterSessionId: 'sm_l3_gate',
      riskTier: 'L3',
      verificationPrecheck: passingStage1({ riskTier: 'L3' }),
      verificationStatus: 'escalated',
      escalationTier: 'needs_human_decision',
      pendingHumanApproval: true,
      pendingApproval: true,
      escalationMeta: { blockerCategory: 'l3_human_approval' },
      updatedAt: now,
      humanDecisionVersion: 0,
      mergeState: {
        status: 'awaiting_l3_approval',
        repo: 'cloga/web-agent-hub',
        prNumber: 145,
        prUrl: 'https://github.com/cloga/web-agent-hub/pull/145',
        headSha: SHA_A,
        reviewedHeadSha: SHA_A,
        reviewerVerified: true,
        riskTier: 'L3',
      },
      verificationHistory: [{
        verdict: 'verified',
        isolatedVerifier: true,
        reviewedSha: SHA_A,
        evidence: `VERDICT: PASS on ${SHA_A}`,
        at: now,
      }],
    });
    const saved = await store.createWorkOrder('sm_l3_gate', order);
    const cookie = auth.buildSessionCookie(auth.signSessionToken('owner_test'), { secure: false }).split(';')[0];
    const approve = (approval = {}) => superMaster.handleSuperMasterWorkOrderDecision({
      params: { workOrderId: 'wo_l3_explicit_sha' },
      headers: { get: (k) => (k.toLowerCase() === 'cookie' ? cookie : '') },
      json: async () => ({
        action: 'approve',
        roomId: 'sm_l3_gate',
        idempotencyKey: 'dec_missing_sha_1',
        expectedUpdatedAt: saved.updatedAt,
        expectedDecisionVersion: 0,
        ...approval,
      }),
    }, { log() {}, warn() {}, error() {} });
    const res = await approve();
    assert.equal(res.status, 409);
    assert.equal(res.jsonBody.code, 'APPROVAL_HEAD_REQUIRED');
    const after = await store.getWorkOrder('sm_l3_gate', 'wo_l3_explicit_sha');
    assert.equal(after.mergeState.status, 'awaiting_l3_approval');
    assert.equal(after.approvedHeadSha || '', '');
    assert.deepEqual(sends, []);

    const approved = await approve({ approvedHeadSha: SHA_A, idempotencyKey: 'dec_exact_sha' });
    assert.equal(approved.status, 200);
    assert.equal(approved.jsonBody.mergeDispatch?.dispatched, true);
    assert.equal(sends.length, 1);
    assert.match(new URL(sends[0].url).pathname, /\/users\/host%3Ahost-a\/:send$/);
    assert.equal(sends[0].envelope.payload.approvedHeadSha, SHA_A);
  } finally {
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
    if (prevPubSub === undefined) delete process.env.WEB_PUBSUB_CONNECTION_STRING;
    else process.env.WEB_PUBSUB_CONNECTION_STRING = prevPubSub;
  }
});

test('buildVerificationPacket and buildVerifierSystemPrompt wire hub_unified_premerge with Phase 1 priorReviewedSha delta review', () => {
  const reworkOrder = makeUnifiedOrder({
    headSha: SHA_B,
    verificationAttempts: 1,
    verificationHistory: [{
      verdict: 'rejected',
      isolatedVerifier: true,
      reviewedSha: SHA_A,
      evidence: '[P1] Missing check in foo.js:10',
      attempt: 1,
      at: '2026-12-14T11:00:00.000Z',
    }],
  });
  const packet = verifier.buildVerificationPacket({
    workOrder: reworkOrder,
    hostSnapshot: [{ hostId: 'host-a', online: true }],
    isAncestor: (prior, head) => prior === SHA_A && head === SHA_B,
  });
  assert.equal(packet.verificationStrategy, 'hub_unified_premerge');
  assert.equal(packet.prReady?.prNumber, 145);
  assert.equal(packet.reviewScope.mode, 'incremental');
  assert.equal(packet.priorReviewedSha, SHA_A);
  assert.equal(packet.reviewScope.diffRange, `${SHA_A}..${SHA_B}`);

  const prompt = verifier.buildVerifierSystemPrompt({}, '', { verificationStrategy: 'hub_unified_premerge' });
  assert.match(prompt, /Unified Pre-Merge Single Review/);
  assert.match(prompt, /P0\/P1\/P2/);
  assert.match(prompt, /zero-LLM host merge/i);
});
