'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { createGitHubIssueReader, PREMERGE_REQUIRED_CHECKS } = require('../src/lib/githubIssueEvidence');
const { boundOperationCandidate, dispatchDeliveryContract, extractWorkOrderDeliveryEvidence } = require('../src/lib/workOrderDeliveryEvidence');
const { classifyWorkOrder, normalizeReleaseStatus } = require('../src/lib/workOrderInbox');
const { evaluateWorkOrderDependencies } = require('../src/lib/workOrderDependencies');
const { registerWorkOrderFollowup, markFollowupWakePending, wakeWorkOrderFollowup } = require('../src/lib/workOrderFollowup');
const { sendToUser } = require('../src/lib/webPubSub');
const { WireSocket, negotiateResponse } = require('./helpers/pubsub-wire');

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
const ADVANCED_BASE = '4444444444444444444444444444444444444444';
const SYNCED_HEAD = '5555555555555555555555555555555555555555';
const PREMERGE_REPO = 'cloga/web-agent-hub';
const REVIEW_BASE = { repo: PREMERGE_REPO, prNumber: 145, ref: 'main', sha: SHA_B, mergeBaseSha: SHA_B };

function openReviewedPull() {
  return {
    number: REVIEW_BASE.prNumber, html_url: `https://github.com/${PREMERGE_REPO}/pull/${REVIEW_BASE.prNumber}`,
    state: 'open', draft: false, head: { sha: SHA_A },
    base: { ref: REVIEW_BASE.ref, sha: REVIEW_BASE.sha, repo: { full_name: PREMERGE_REPO } },
  };
}

function branchRef(sha, ref = 'main') {
  return { ref: `refs/heads/${ref}`, object: { type: 'commit', sha } };
}

function openPullGitHub(url, pull = openReviewedPull()) {
  return Response.json(new URL(url).pathname.endsWith(`/git/ref/heads/${pull.base.ref}`)
    ? branchRef(pull.base.sha, pull.base.ref) : pull);
}

function driftGitHub(url, { pull, liveBaseSha = pull.base.sha, refSha = liveBaseSha, oldBaseSha = SHA_B,
  baseFiles = [{ filename: 'docs/base.md', status: 'added' }], compareLink } = {}) {
  const path = new URL(url).pathname;
  const prFiles = [{ filename: 'api/pr.js', status: 'modified' }];
  if (path.endsWith('/pulls/145')) return Response.json({ ...pull, changed_files: prFiles.length });
  if (path.endsWith('/files')) return Response.json(prFiles);
  if (path.endsWith(`/git/ref/heads/${pull.base.ref}`)) {
    return Response.json(branchRef(refSha, pull.base.ref));
  }
  if (path.endsWith(`${liveBaseSha}...${liveBaseSha}`)) {
    return Response.json({
      status: 'identical', behind_by: 0, total_commits: 0, commits: [],
      merge_base_commit: { sha: liveBaseSha }, files: [],
    });
  }
  if (path.endsWith(`${oldBaseSha}...${liveBaseSha}`) || path.endsWith(`${SHA_B}...${liveBaseSha}`)) {
    const comparedBase = path.split('/').at(-1).split('...')[0];
    return Response.json({
      status: 'ahead', behind_by: 0, total_commits: 1, commits: [{ sha: liveBaseSha }],
      merge_base_commit: { sha: comparedBase }, files: baseFiles,
    }, compareLink ? { headers: { Link: compareLink } } : {});
  }
  if (path.includes('/compare/')) {
    return Response.json({ total_commits: 1, commits: [{ sha: SHA_A }], merge_base_commit: { sha: SHA_B }, files: prFiles });
  }
  assert.fail(`Unexpected GitHub read: ${path}`);
}

function configurePremergeRepo(t) {
  const key = 'HUB_GITHUB_PREMERGE_READ_REPO';
  const previous = process.env[key];
  process.env[key] = PREMERGE_REPO;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function makeCapableHost(hostId, adapterType = 'copilot-cli') {
  return {
    hostId,
    adapterType,
    online: true,
    controlPlane: {
      unifiedPremerge: true,
      unifiedPremergeContractVersion: 2,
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

test('strategy negotiation requires a configured repository and capable Super Master hosts for write work', (t) => {
  configurePremergeRepo(t);
  const capableDsh = makeCapableHost('dsh-1', 'dsh');
  const capableCopilot = makeCapableHost('cop-1', 'copilot-cli');
  const legacyHost = { hostId: 'old-1', adapterType: 'dsh', online: true, controlPlane: {} };
  const badVersionHost = {
    hostId: 'v0-1',
    adapterType: 'copilot-cli',
    online: true,
    controlPlane: { unifiedPremerge: true, unifiedPremergeContractVersion: 0 },
  };

  const negotiate = (overrides = {}) => workOrders.negotiateVerificationStrategy({
    isSuperMasterWorkOrder: true,
    taskType: 'implementation',
    executionMode: 'autopilot',
    targetHosts: [capableDsh, capableCopilot],
    parallelVerification: true,
    projectRepo: 'CLOGA/Web-Agent-Hub',
    ...overrides,
  });
  assert.equal(negotiate(), 'hub_unified_premerge');
  for (const overrides of [
    { projectRepo: 'cloga/agent-practices' },
    { projectRepo: '' },
    { targetHosts: [capableDsh, legacyHost] },
    { targetHosts: [badVersionHost] },
    { isSuperMasterWorkOrder: false },
    { taskType: 'research', executionMode: 'readonly' },
  ]) {
    assert.equal(negotiate(overrides), 'legacy_dual', JSON.stringify(overrides));
  }
  delete process.env.HUB_GITHUB_PREMERGE_READ_REPO;
  assert.equal(negotiate(), 'legacy_dual', 'missing Hub repository configuration');
  assert.equal(negotiate({ projectRepo: '' }), 'legacy_dual', 'missing configuration and repository');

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

test('pre-merge negotiation reports why the unified strategy was not selected', () => {
  const capable = { capabilities: { unifiedPremerge: true, unifiedPremergeContractVersion: 1 } };
  const input = {
    isSuperMasterWorkOrder: true, taskType: 'implementation', executionMode: 'autopilot',
    projectRepo: 'Example/Second', targetHosts: [capable],
    env: { HUB_GITHUB_PREMERGE_READ_REPO: ' Example/First, example/SECOND, example/first, invalid ' },
  };
  assert.deepEqual(workOrders.explainVerificationStrategy(input), {
    verificationStrategy: 'hub_unified_premerge', verificationFallbackReason: null,
  });
  for (const [overrides, reason] of [
    [{ env: { HUB_GITHUB_PREMERGE_READ_REPO: 'invalid, , example/*' } }, 'premerge_repo_unconfigured'],
    [{ projectRepo: 'example/third' }, 'repo_out_of_scope'],
    [{ targetHosts: [capable, {}], env: {} }, 'host_legacy'],
    [{ targetHosts: [] }, 'no_target_hosts'],
    [{ parallelVerification: false }, 'parallel_verification_disabled'],
    [{ taskType: 'review' }, 'readonly_order'],
  ]) {
    const args = { ...input, ...overrides };
    assert.deepEqual(workOrders.explainVerificationStrategy(args), {
      verificationStrategy: 'legacy_dual', verificationFallbackReason: reason,
    });
    assert.equal(workOrders.negotiateVerificationStrategy(args), 'legacy_dual');
  }
});

test('continuation merge responsibility follows the active strategy, not the predecessor', () => {
  for (const strategy of ['legacy_dual', 'hub_unified_premerge']) {
    const predecessor = makeUnifiedOrder({
      verificationStrategy: strategy === 'legacy_dual' ? 'hub_unified_premerge' : 'legacy_dual',
    });
    const workOrder = makeUnifiedOrder({
      verificationStrategy: strategy, continuationOf: { roomId: 'sm', workOrderId: 'prior' },
    });
    const prompt = workOrders.buildWorkOrderPrompt({ workOrder, continuationSource: predecessor });
    assert.match(prompt, /Previous delivery and merge instructions are historical/);
    if (strategy === 'legacy_dual') {
      assert.match(prompt, /legacy_dual.*You own PR closeout/);
      assert.doesNotMatch(prompt, /不要自行合入 PR|submit_pr_ready/);
    } else {
      assert.match(prompt, /不要自行合入 PR.*由 Hub/);
      assert.match(prompt, /submit_pr_ready/);
      assert.doesNotMatch(prompt, /You own PR closeout/);
    }
  }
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
    configurePremergeRepo(t);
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
      projectRepo: PREMERGE_REPO,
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

function configureMergeOwner(t) {
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'owner' }]);
}

function makeMergeHost(hostId, adapterType) {
  const host = makeCapableHost(hostId, adapterType);
  host.workspaceTree = [{
    workspaceId: 'hub', path: '/repos/hub',
    git: { repo: 'cloga/web-agent-hub', pushHealth: 'ok', canCreatePr: true, canGitPush: true },
  }];
  return host;
}

test('merge host selection skips a deficient executor even when it is preferred', async (t) => {
  for (const [label, change] of Object.entries({
    'other repository': (h) => { h.workspaceTree[0].git.repo = 'cloga/other'; },
    'unverified push': (h) => { delete h.workspaceTree[0].git.pushHealth; },
    'no PR capability': (h) => { delete h.workspaceTree[0].git.canCreatePr; },
    'push denied': (h) => { h.workspaceTree[0].git.canGitPush = false; },
    '401 probe': (h) => { h.controlPlane.probes = { githubApi: { ok: false, reason: 'github_unauthorized' } }; },
    'expired repo profile': (h) => {
      h.workspaceTree[0].git.githubProfileId = 'cloga';
      h.githubAuth = { cliAvailable: true, profiles: [{ profileId: 'cloga', status: 'auth_required' }] };
    },
    'profile probe failed': (h) => {
      h.workspaceTree[0].git.githubProfileId = 'cloga';
      h.controlPlane.probes = { githubApi: { ok: true, profiles: { cloga: { ok: false } } } };
    },
    draining: (h) => { h.drainingSessionIds = ['session']; },
  })) await t.test(label, () => {
    const workOrder = makeUnifiedOrder({ verificationPrecheck: passingStage1() });
    const executor = makeMergeHost('host-a');
    change(executor);
    const busy = { ...makeMergeHost('host-b'), activeTurnsCount: 2 };
    const free = makeMergeHost('host-c', 'dsh');
    assert.equal(verifier.selectMergeHost({ workOrder, hosts: [executor, busy, free] })?.hostId, 'host-c');
  });
});

test('merge host selection applies node ACL, hidden workspaces and failed host exclusions', () => {
  const workOrder = makeUnifiedOrder({
    mergeState: { repo: 'cloga/web-agent-hub', failedHostIds: ['host-c'] },
  });
  const member = { memberId: 'member', role: 'member' };
  const hosts = ['host-a', 'host-b', 'host-c', 'host-d', 'host-e'].map((id) => makeMergeHost(id));
  const nodeMap = new Map(hosts.map(({ hostId }) => [hostId, { allowedMembers: ['member'] }]));
  nodeMap.set('host-a', { allowedMembers: ['other'] });
  nodeMap.set('host-b', { allowedMembers: ['member'], hiddenWorkspaces: { member: ['hub'] } });
  assert.equal(verifier.selectMergeHost({ workOrder, hosts, nodeMap, member, excludeHostIds: ['host-d'] })?.hostId, 'host-e');
  assert.equal(verifier.selectMergeHost({ workOrder, hosts, nodeMap, member, excludeHostIds: ['host-d', 'host-e'] }), null);
});

test('PR retarget after L3 approval requeues review instead of dispatching merge at the same head', async (t) => {
  const store = new storeModule.MemoryStore();
  const precheck = passingStage1({ riskTier: 'L3' });
  const { repo, prNumber, prUrl } = precheck.prReady;
  const reviewBase = { repo, prNumber, ref: 'main', sha: SHA_B, mergeBaseSha: SHA_B };
  const workOrder = makeUnifiedOrder({
    riskTier: 'L3', verificationStatus: 'escalated', pendingHumanApproval: true,
    approvedHeadSha: SHA_A, humanApprovedAt: new Date().toISOString(),
    verificationPrecheck: { ...precheck, reviewBase },
    verificationHistory: [{
      verdict: 'verified', isolatedVerifier: true, reviewedSha: SHA_A, reviewedBase: reviewBase,
      verificationRunId: 'sm_verify_wo_unified_1_r1',
    }],
    mergeState: { status: 'awaiting_l3_approval' },
  });
  await store.createWorkOrder(workOrder.roomId, workOrder);
  assert.equal(verifier.planHostPrMerge(workOrder).eligible, true);
  const fetch = t.mock.method(globalThis, 'fetch', (url) => {
    assert.equal(String(url), `https://api.github.com/repos/${repo}/pulls/${prNumber}`);
    return Response.json({
      number: prNumber, html_url: prUrl, state: 'open', draft: false,
      head: { sha: SHA_A }, base: { ref: 'release', sha: SHA_B, repo: { full_name: repo } },
    });
  });
  const result = await verifier.dispatchHostPrMerge({
    store, workOrder, hosts: [makeMergeHost('host-a', 'copilot-cli')],
    sendToUser: () => assert.fail('A retargeted PR must not be sent to a merge host'),
  });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(result.dispatched, false);
  assert.equal(result.reason, 'stale_review_base');
  assert.equal(result.workOrder.verificationStatus, 'pending_verification');
  assert.equal(result.workOrder.approvedHeadSha, '');
  assert.equal(result.workOrder.verificationBaseRetry.forceFull, true);
  assert.equal(result.workOrder.verificationBaseRetry.scopeChanged, true);
  const replacement = {
    ...result.workOrder, headSha: SHA_A, verificationRunId: 'sm_verify_wo_unified_1_r2',
    verificationPrecheck: { ...precheck, reviewBase: { ...reviewBase, ref: 'release' } },
    humanApprovedAt: workOrder.humanApprovedAt, approvedHeadSha: SHA_A,
  };
  await store.createWorkOrder(replacement.roomId, replacement);
  const blocked = await verifier.dispatchHostPrMerge({
    store, workOrder: replacement, hosts: [makeMergeHost('host-a')],
    sendToUser: () => assert.fail('A previous run cannot authorize this merge'),
  });
  assert.equal(blocked.reason, 'missing_independent_review_for_base');
  assert.equal(fetch.mock.callCount(), 1);
});

test('a same-target replacement PR cannot reuse a Tier-1 PASS even at the same head', async (t) => {
  const store = new storeModule.MemoryStore();
  const workOrder = makeUnifiedOrder({
    verificationStatus: 'verified',
    verificationPrecheck: { ...passingStage1(), reviewBase: {
      ...REVIEW_BASE, tier1BaseDriftReused: true, fileOverlap: false, originalReviewedBaseSha: REVIEW_BASE.sha,
    } },
    verificationHistory: [{
      verdict: 'verified', isolatedVerifier: true, reviewedSha: SHA_A,
      reviewedBase: { ...REVIEW_BASE, prNumber: REVIEW_BASE.prNumber - 1 },
      verificationRunId: 'sm_verify_wo_unified_1_r1',
    }],
    mergeState: { status: 'merge_eligible' },
  });
  await store.createWorkOrder(workOrder.roomId, workOrder);
  t.mock.method(globalThis, 'fetch', () => assert.fail('Tier-1 reuse must not probe drift for a PASS from another PR'));
  const result = await verifier.dispatchHostPrMerge({
    store, workOrder, hosts: [makeMergeHost('host-a')],
    sendToUser: () => assert.fail('Do not dispatch merge on the previous PR PASS'),
  });
  assert.equal(result.reason, 'missing_independent_review_for_base');
  assert.equal(result.workOrder.verificationBaseRetry.forceFull, true);
  assert.equal(result.workOrder.verificationBaseRetry.scopeChanged, false);
});

test('Tier-1 fallback cannot turn unclassified or retargeted full retries into same-target retries', () => {
  const replacement = { prScopeChanged: true, targetRetargeted: false };
  for (const [scopeChanged, observation, expected] of [
    [undefined, replacement, undefined],
    [true, replacement, true],
    [false, replacement, false],
    [undefined, { ...replacement, targetRetargeted: true }, true],
  ]) {
    const order = makeUnifiedOrder({
      verificationPrecheck: { ...passingStage1(), reviewBase: REVIEW_BASE },
      verificationBaseRetry: { forceFull: true, scopeChanged, previousBase: REVIEW_BASE },
      mergeState: { status: 'waiting_sync_ci', allowTier1BranchSync: true },
    });
    const fallback = verifier.branchSyncFallback(order, 'BRANCH_UPDATE_BINDING_CHANGED', Date.now(), observation);
    assert.equal(fallback.verificationBaseRetry.forceFull, true);
    assert.equal(fallback.verificationBaseRetry.scopeChanged, expected);
  }
});

test('overlapping post-review base drift queues a full review', async (t) => {
  const store = new storeModule.MemoryStore();
  const workOrder = makeUnifiedOrder({
    verificationStatus: 'verified', verificationPrecheck: { ...passingStage1(), reviewBase: REVIEW_BASE },
    verificationHistory: [{
      verdict: 'verified', isolatedVerifier: true, reviewedSha: SHA_A, reviewedBase: REVIEW_BASE,
      verificationRunId: 'sm_verify_wo_unified_1_r1',
    }],
    mergeState: { status: 'merge_eligible' },
  });
  await store.createWorkOrder(workOrder.roomId, workOrder);
  const pull = openReviewedPull();
  t.mock.method(globalThis, 'fetch', (url) => driftGitHub(url, {
    pull, liveBaseSha: MERGE_SHA, baseFiles: [{ filename: 'api/pr.js', status: 'modified' }],
  }));
  const result = await verifier.dispatchHostPrMerge({
    store, workOrder, hosts: [makeMergeHost('host-a')],
    sendToUser: () => assert.fail('A stale review must not be used to merge'),
  });
  assert.equal(result.reason, 'stale_review_base');
  assert.equal(result.workOrder.verificationStatus, 'pending_verification');
  assert.equal(result.workOrder.mergeState, null);
  assert.equal(result.workOrder.verificationBaseRetry.forceFull, true);
  assert.equal(result.workOrder.verificationBaseRetry.scopeChanged, false);
  assert.notEqual(result.workOrder.verificationScopeRequiresApproval, true);
});

test('disjoint live base drift supersedes a stale PR base SHA without rewriting the Critic verdict', async (t) => {
  const store = new storeModule.MemoryStore();
  const review = {
    verdict: 'verified', isolatedVerifier: true, reviewedSha: SHA_A, reviewedBase: REVIEW_BASE,
    verificationRunId: 'sm_verify_wo_unified_1_r1',
  };
  const workOrder = makeUnifiedOrder({
    verificationStatus: 'verified', verificationPrecheck: { ...passingStage1(), reviewBase: REVIEW_BASE },
    verificationHistory: [review], mergeState: { status: 'merge_eligible' },
  });
  await store.createWorkOrder(workOrder.roomId, workOrder);
  const pull = openReviewedPull();
  t.mock.method(globalThis, 'fetch', (url) => driftGitHub(url, { pull, liveBaseSha: MERGE_SHA }));
  const result = await verifier.dispatchHostPrMerge({
    store, workOrder, hosts: [makeMergeHost('host-a')],
    sendToUser: async () => ({ sent: true }),
  });
  assert.equal(result.dispatched, true);
  assert.equal(result.payload.expectedBaseSha, MERGE_SHA);
  assert.equal(result.workOrder.verificationPrecheck.reviewBase.originalReviewedBaseSha, SHA_B);
  assert.equal(result.workOrder.verificationPrecheck.reviewBase.tier1BaseDriftReused, true);
  assert.deepEqual(result.workOrder.verificationHistory, [review]);
});

test('GitHub base drift proof fails closed on rename overlap and incomplete comparisons', async (t) => {
  const pull = openReviewedPull();
  pull.base.sha = ADVANCED_BASE;
  const reader = createGitHubIssueReader(PREMERGE_REPO);
  const check = () => reader.checkBaseDriftZeroOverlap({
    prNumber: pull.number, baseRef: 'main', oldBaseSha: SHA_B, newBaseSha: ADVANCED_BASE, headSha: SHA_A,
  });
  for (const [label, args, expected] of [
    ['case-folded rename origin', { baseFiles: [{ filename: 'docs/moved.js', previous_filename: 'API/pr.js', status: 'renamed' }] }, 'overlap'],
    ['live base advanced during proof', { refSha: MERGE_SHA }, 'unavailable'],
    ['pagination', { compareLink: '<https://api.github.com/next>; rel="next"' }, 'unavailable'],
    ['GitHub compare file cap', { baseFiles: Array.from({ length: 300 }, (_, i) => ({ filename: `docs/${i}.md`, status: 'added' })) }, 'unavailable'],
  ]) await t.test(label, async (t) => {
    t.mock.method(globalThis, 'fetch', (url) => driftGitHub(url, { pull, ...args }));
    assert.equal((await check()).status, expected);
  });
});

test('merge lease expiry permits safe redispatch, preserving idempotency and L3 SHA binding', async (t) => {
  configureMergeOwner(t);
  const store = new storeModule.MemoryStore();
  const nowMs = Date.parse('2026-12-15T00:00:00Z');
  t.mock.method(globalThis, 'fetch', (url) => openPullGitHub(url));
  const baseOrder = makeUnifiedOrder({
    verificationStatus: 'verified',
    verificationPrecheck: { ...passingStage1(), reviewBase: REVIEW_BASE },
    verificationHistory: [{
      verdict: 'verified',
      isolatedVerifier: true,
      reviewedSha: SHA_A,
      reviewedBase: REVIEW_BASE,
      evidence: `VERDICT: PASS on ${SHA_A}`,
      at: new Date(nowMs).toISOString(),
      verificationRunId: 'sm_verify_wo_unified_1_r1',
    }],
  });
  await store.createSession({ sessionId: baseOrder.roomId, hostId: 'host-a', memberId: 'owner', isSuperMaster: true });
  await store.createWorkOrder(baseOrder.roomId, baseOrder);

  const sentEnvelopes = [];
  const send = async (msg) => {
    sentEnvelopes.push(msg);
    return { sent: true };
  };
  const hosts = [makeMergeHost('host-a', 'copilot-cli')];
  const { githubVerification: _untrusted, ...unverifiedPrecheck } = baseOrder.verificationPrecheck;
  assert.equal(verifier.planHostPrMerge({ ...baseOrder, verificationPrecheck: unverifiedPrecheck }).reason, 'github_premerge_unverified');

  const legacy = makeMergeHost('host-a');
  legacy.controlPlane.unifiedPremergeContractVersion = 1;
  const blocked = await verifier.dispatchHostPrMerge({ store, workOrder: baseOrder, hosts: [legacy], sendToUser: send, nowMs });
  assert.equal(blocked.reason, 'no_capable_merge_host');
  assert.deepEqual(sentEnvelopes, []);

  // First dispatch succeeds with zero LLM turns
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
    nowIso: reclaimed.workOrder.mergeState.leaseUntil,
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

async function dispatchedMerge(t, {
  adapterType = 'copilot-cli', riskTier = 'L2', transport = 202, advancedBase = false, alternates = [], reviewBase = REVIEW_BASE,
  tier1Hosts = advancedBase ? ['host-a'] : [], observeInitial,
} = {}) {
  configureMergeOwner(t);
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
  const store = new storeModule.MemoryStore();
  const start = Date.now();
  const at = new Date(start).toISOString();
  const order = makeUnifiedOrder({
    riskTier, verificationStatus: 'verified',
    ...(advancedBase ? { mergeState: { status: 'merge_eligible' } } : {}),
    ...(riskTier === 'L3' ? {
      humanApprovedAt: at, approvedHeadSha: SHA_A, verificationStatus: 'escalated',
      escalationMeta: { blockerCategory: 'l3_human_approval' }, escalationTier: 'needs_human_decision',
    } : {}),
  });
  order.deliveryEvidence.live_e2e = { track: 'api_live' };
  order.verificationPrecheck = {
    ...verifier.runStage1DeterministicPrecheck(order, { githubVerification: githubVerification() }), reviewBase,
  };
  order.verificationHistory.push({
    verdict: 'verified', isolatedVerifier: true, reviewedSha: SHA_A, reviewedBase: reviewBase,
    at, verificationRunId: order.verificationRunId,
  });
  const { roomId, workOrderId } = order;
  const host = { ...makeMergeHost('host-a', adapterType), models: ['gpt-6.3-astra'], modelsSource: 'live' };
  await store.createSession({ sessionId: roomId, hostId: host.hostId, memberId: 'owner', isSuperMaster: true });
  const hosts = [host, ...alternates.map((id) => makeMergeHost(id, 'dsh'))];
  for (const candidate of hosts) {
    if (tier1Hosts.includes(candidate.hostId)) candidate.controlPlane.unifiedPremergeContractVersion = 3;
    await store.upsertHost(candidate);
  }
  await store.createWorkOrder(roomId, order);
  const commands = [];
  let wire;
  const open = openReviewedPull();
  t.mock.method(globalThis, 'fetch', (url) => observeInitial ? observeInitial(url, open)
    : advancedBase ? driftGitHub(url, { pull: open, liveBaseSha: ADVANCED_BASE }) : openPullGitHub(url, open));
  const sent = await verifier.dispatchHostPrMerge({
    store, workOrder: order, hosts, nowMs: start,
    sendToUser: (args) => sendToUser({ ...args, fetchImpl: async (url, options) => {
      wire = { url, options };
      commands.push(JSON.parse(options.body));
      if (transport === 'timeout') throw new TypeError('Transport acknowledgement lost');
      return new Response(null, { status: transport === 403 && commands.length > 1 ? 202 : transport });
    } }),
  });
  assert.equal(sent.dispatched, transport === 202 || (transport === 403 && alternates.length > 0));
  const due = Date.parse(sent.workOrder.mergeState.leaseUntil);
  const pull = {
    number: 145, html_url: order.deliveryEvidence.prUrl,
    base: { ref: REVIEW_BASE.ref, repo: { full_name: order.deliveryEvidence.repo } },
    state: 'closed', draft: false, merged: true, head: { sha: SHA_A },
    merged_at: new Date(start + 1000).toISOString(), merge_commit_sha: MERGE_SHA,
  };
  const reads = [];
  const fixture = {
    store, start, due, roomId, workOrderId, pull, commands, reads, wire, open,
    observe: () => Response.json(pull),
    transportMerge: async ({ message }) => { commands.push(message); return { sent: true }; },
    read: () => store.getWorkOrder(roomId, workOrderId),
    sweep: (now = due) => sessions.reconcileAllExpiredRoomBatches(store, now),
    callback: (body, hostId = host.hostId) => verifier.recordHostPrMergeResult({
      store, roomId, workOrderId, hostId, nowIso: at, sendToUser: fixture.transportMerge,
      body: { requestId: commands[0].payload.requestId, expectedHeadSha: SHA_A, ...body },
    }),
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).origin === 'https://pubsub.example.test') {
      const envelope = JSON.parse(options.body);
      if (['work_order.merge_pr', 'turn.start'].includes(envelope.type)) commands.push(envelope);
      return new Response(null, { status: 202 });
    }
    reads.push([url, options.method, options.redirect]);
    return fixture.observe(options, url);
  });
  return fixture;
}

async function assertTier1FailureIsTerminal(f, code, count, headSha = SHA_A) {
  const saved = await f.read();
  assert.equal(saved.headSha, headSha);
  assert.equal(saved.verificationHistory.at(-1).reviewedSha, SHA_A);
  assert.notEqual(saved.verificationStatus, 'pending_verification');
  assert.equal(saved.mergeState?.status, 'failed');
  assert.equal(saved.mergeState.code, code);
  assert.equal(saved.mergeState.autoSyncCount || 0, count);
  assert.match(saved.mergeState.error, /updated PR head/);
  assert.equal(verifier.planHostPrMerge(saved).reason, 'merge_failed');
  const commands = f.commands.length;
  await f.sweep(f.start + 31 * 60_000);
  assert.equal(f.commands.length, commands);
  assert.deepEqual((await f.read()).mergeState, saved.mergeState);
}

test('pre-existing drift preserves the same-target PASS and requires fresh proof to authorize branch sync', async (t) => {
  for (const scenario of ['overlap', 'too many commits', 'file cap', 'persistent 503', 'transient 503']) {
    await t.test(scenario, async (t) => {
      let attempts = 0;
      const f = await dispatchedMerge(t, {
        advancedBase: true, reviewBase: { ...REVIEW_BASE, sha: ADVANCED_BASE },
        observeInitial: (url, pull) => {
          const opts = { pull, liveBaseSha: ADVANCED_BASE };
          if (!new URL(url).pathname.endsWith(`/compare/${SHA_B}...${ADVANCED_BASE}`)) return driftGitHub(url, opts);
          attempts++;
          if (scenario === 'persistent 503' || (scenario === 'transient 503' && attempts === 1)) {
            return new Response(null, { status: 503 });
          }
          if (scenario === 'too many commits') {
            return Response.json({ status: 'ahead', behind_by: 0, total_commits: 26,
              commits: [{ sha: ADVANCED_BASE }], merge_base_commit: { sha: SHA_B }, files: [] });
          }
          if (scenario === 'file cap') {
            opts.baseFiles = Array.from({ length: 300 }, (_, i) => ({ filename: `docs/${i}.md`, status: 'added' }));
          }
          if (scenario === 'overlap') opts.baseFiles = [{ filename: 'api/pr.js', status: 'modified' }];
          return driftGitHub(url, opts);
        },
      });
      const saved = await f.read();
      assert.equal(saved.verificationStatus, 'verified');
      assert.equal(saved.verificationHistory.at(-1).reviewedBase.sha, ADVANCED_BASE);
      assert.equal(attempts, scenario === 'overlap' ? 1 : 2);
      const first = f.commands[0].payload;
      assert.equal(first.allowTier1BranchSync, scenario === 'transient 503' ? true : undefined);
      if (scenario === 'transient 503') return;
      const { executeHostPrMerge } = await import('../../adapters/shared/premerge.mjs');
      let merged = false;
      const runGh = (mergeStateStatus) => async (args) => {
        assert.notEqual(args[2], 'PUT');
        if (args[0] === 'api') return { code: 0, stdout: JSON.stringify(branchRef(ADVANCED_BASE)) };
        if (args[1] === 'merge') {
          assert.ok(args.includes('--squash'));
          assert.equal(args.includes('--admin'), false);
          merged = true;
          return { code: 0 };
        }
        return { code: 0, stdout: JSON.stringify({
          state: merged ? 'MERGED' : 'OPEN', isDraft: false, headRefOid: SHA_A, baseRefName: 'main',
          mergeStateStatus, mergeCommit: merged ? { oid: MERGE_SHA } : null,
          statusCheckRollup: PREMERGE_REQUIRED_CHECKS.map((name) => ({ name, status: 'COMPLETED', conclusion: 'SUCCESS' })),
        }) };
      };
      if (scenario === 'overlap') {
        assert.equal((await executeHostPrMerge(first, { runGh: runGh('CLEAN') })).merged, true);
        merged = false;
      }
      const blocked = await executeHostPrMerge(first, { runGh: runGh('BEHIND') });
      assert.equal(blocked.code, 'POLICY_BLOCKED');
      await f.callback(blocked);
      await assertTier1FailureIsTerminal(f, 'POLICY_BLOCKED', 0);
    });
  }
});

test('Tier-1 dispatch prefers v3 over the v2 executor and can fall back to v2 without sync authority', async (t) => {
  for (const hasV3 of [true, false]) await t.test(hasV3 ? 'mixed fleet' : 'v2 only', async (t) => {
    const f = await dispatchedMerge(t, { advancedBase: true, alternates: ['host-b'], tier1Hosts: hasV3 ? ['host-b'] : [] });
    const { hostId, payload } = f.commands[0];
    assert.equal(hostId, hasV3 ? 'host-b' : 'host-a');
    assert.equal(payload.allowTier1BranchSync, hasV3 ? true : undefined);
    if (!hasV3) {
      await f.callback({ ok: false, merged: false, code: 'POLICY_BLOCKED' });
      await assertTier1FailureIsTerminal(f, 'POLICY_BLOCKED', 0);
    }
  });
});

test('merge host failover cannot reuse a cached Tier-1 grant when the current drift proof is unavailable', async (t) => {
  const f = await dispatchedMerge(t, {
    advancedBase: true, alternates: ['host-b'], tier1Hosts: ['host-a', 'host-b'],
  });
  assert.equal(f.commands[0].payload.allowTier1BranchSync, true);
  f.observe = (_options, url) => new URL(url).pathname.endsWith(`/compare/${SHA_B}...${ADVANCED_BASE}`)
    ? new Response(null, { status: 503 }) : driftGitHub(url, { pull: f.open, liveBaseSha: ADVANCED_BASE });
  const result = await f.callback({ ok: false, merged: false, code: 'GH_VIEW_FAILED' });
  assert.equal(result.workOrder.verificationStatus, 'verified');
  assert.equal(f.commands[1].hostId, 'host-b');
  assert.equal(f.commands[1].payload.allowTier1BranchSync, undefined);
});

test('BEHIND Tier-1 sync rebinds only after exact-head CI and merge proof; unsafe receipts never merge', async (t) => {
  for (const scenario of [
    'clean', 'pre-existing BEHIND', 'PR read retry', 'drift read retry', 'proof read retry', 'PR read timeout',
    'unexpected parents', 'unexpected tree', 'conflict', 'update rejected', 'policy blocked', 'retarget', 'CI timeout', 'redispatch timeout', 'L3',
  ]) {
    await t.test(scenario, async (t) => {
      const preexisting = scenario === 'pre-existing BEHIND';
      const outage = scenario.includes('read');
      const f = await dispatchedMerge(t, {
        advancedBase: true, riskTier: scenario === 'L3' ? 'L3' : 'L2',
        reviewBase: preexisting ? { ...REVIEW_BASE, sha: ADVANCED_BASE } : REVIEW_BASE,
      });
      const { executeHostPrMerge } = await import('../../adapters/shared/premerge.mjs');
      const first = f.commands[0].payload;
      assert.equal(first.allowTier1BranchSync, scenario === 'L3' ? undefined : true);
      const calls = [];
      let head = SHA_A;
      const gh = async (args) => {
        calls.push(args);
        if (args[0] === 'api' && args[1].includes('/git/ref/')) {
          return { code: 0, stdout: JSON.stringify(branchRef(ADVANCED_BASE)) };
        }
        if (args[0] === 'api') {
          if (scenario === 'conflict') return { code: 1, stderr: 'gh: Merge conflict (HTTP 422)' };
          if (scenario === 'update rejected') return { code: 1, stderr: 'gh: HTTP 503' };
          head = SYNCED_HEAD;
          return { code: 0, stdout: 'HTTP/2 202 Accepted\r\n\r\n{"message":"Updating pull request branch."}' };
        }
        if (args[1] === 'merge') return { code: 0 };
        const merged = calls.some((args) => args[1] === 'merge');
        return { code: 0, stdout: JSON.stringify({
          state: merged ? 'MERGED' : 'OPEN', isDraft: false, headRefOid: head,
          baseRefName: 'main', baseRefOid: SHA_B, mergeCommit: merged ? { oid: MERGE_SHA } : null,
          mergeStateStatus: scenario === 'policy blocked' ? 'BLOCKED' : head === SHA_A ? 'BEHIND' : 'CLEAN',
          statusCheckRollup: PREMERGE_REQUIRED_CHECKS.map((name) => ({ name, status: 'COMPLETED', conclusion: 'SUCCESS' })),
        }) };
      };
      const receipt = await executeHostPrMerge(first, { runGh: gh });
      await f.callback(receipt);
      if (['L3', 'policy blocked', 'conflict', 'update rejected'].includes(scenario)) {
        assert.equal(receipt.code, { L3: 'POLICY_BLOCKED', 'policy blocked': 'POLICY_BLOCKED',
          conflict: 'BRANCH_UPDATE_CONFLICT', 'update rejected': 'BRANCH_UPDATE_FAILED' }[scenario]);
        const triedUpdate = scenario === 'conflict' || scenario === 'update rejected';
        await assertTier1FailureIsTerminal(f, receipt.code, triedUpdate ? 1 : 0);
        if (scenario === 'L3') assert.equal((await f.read()).approvedHeadSha, SHA_A);
        assert.deepEqual(calls.filter((args) => !args[1].includes('/git/ref/')).map((args) => args[0]),
          triedUpdate ? ['pr', 'api'] : ['pr']);
        return;
      }
      assert.equal(receipt.code, 'BRANCH_UPDATED_CLEAN');
      assert.equal((await f.read()).headSha, SHA_A);
      const waiting = (await f.read()).mergeState;
      assert.equal(waiting.status, 'waiting_sync_ci');
      let ciGreen = outage;
      let unavailable = outage;
      const pull = { ...f.open, head: { sha: SYNCED_HEAD },
        base: { ...f.open.base, ref: scenario === 'retarget' ? 'release' : 'main' } };
      f.observe = (_options, url) => {
        const path = new URL(url).pathname;
        if (unavailable && (
          (scenario.startsWith('PR') && path.endsWith('/pulls/145'))
          || (scenario.startsWith('drift') && path.endsWith(`/compare/${SHA_B}...${ADVANCED_BASE}`))
          || (scenario.startsWith('proof') && path.endsWith(`/git/commits/${SYNCED_HEAD}`))
        )) return new Response(null, { status: 503 });
        if (path.includes('/actions/workflows/')) {
          const run = { id: 1, check_suite_id: 2, path: '.github/workflows/ci.yml', event: 'pull_request',
            head_sha: SYNCED_HEAD, status: ciGreen ? 'completed' : 'queued', conclusion: ciGreen ? 'success' : null,
            pull_requests: [{ number: pull.number, head: { sha: SYNCED_HEAD } }] };
          return Response.json({ total_count: 1, workflow_runs: [run] });
        }
        if (path.includes('/check-suites/2/')) {
          const check_runs = githubVerification(SYNCED_HEAD).checkRuns.map(({ name, status, conclusion }) => ({
            name, head_sha: SYNCED_HEAD, status, conclusion, app: { id: 15368 },
          }));
          return Response.json({ total_count: check_runs.length, check_runs });
        }
        const sha = path.split('/').at(-1);
        if (path.includes('/git/commits/')) {
          const treeSha = { [SHA_A]: 'a', [ADVANCED_BASE]: 'b', [SYNCED_HEAD]: 'c' }[sha].repeat(40);
          const parents = sha !== SYNCED_HEAD ? [] : scenario === 'unexpected parents'
            ? [ADVANCED_BASE, SHA_A] : [SHA_A, ADVANCED_BASE];
          return Response.json({ sha, tree: { sha: treeSha }, parents: parents.map((sha) => ({ sha })) });
        }
        if (path.includes('/git/trees/')) {
          const file = (path, sha, mode = '100644') => ({ path, sha: sha.repeat(40), type: 'blob', mode });
          const pr = file('api/pr.js', 'd', scenario === 'unexpected tree' && sha.startsWith('c') ? '100755' : '100644');
          const base = file('docs/base.md', 'e');
          return Response.json({ sha, truncated: false, tree: sha.startsWith('a') ? [pr] : sha.startsWith('b') ? [base] : [pr, base] });
        }
        return driftGitHub(url, { pull, liveBaseSha: ADVANCED_BASE });
      };
      await f.sweep(f.start);
      assert.equal(f.commands.filter((command) => command.type === 'work_order.merge_pr').length, 1);
      if (outage) {
        const pending = await f.read();
        assert.equal(pending.mergeState?.status, 'waiting_sync_ci');
        assert.equal(pending.headSha, SHA_A);
        assert.equal(pending.mergeState.branchUpdate.deadlineAt, waiting.branchUpdate.deadlineAt);
        if (scenario === 'PR read timeout') {
          const deadline = waiting.branchUpdate.deadlineAt;
          await f.sweep(deadline - 1);
          assert.equal((await f.read()).mergeState.branchUpdate.nextCheckAt, deadline);
          const readCount = f.reads.length;
          await f.sweep(deadline);
          assert.equal(f.reads.length, readCount);
          await assertTier1FailureIsTerminal(f, 'CI_WAIT_EXHAUSTED', 1);
          assert.equal(f.commands.filter((command) => command.type === 'work_order.merge_pr').length, 1);
          return;
        }
        unavailable = false;
        await f.sweep(pending.mergeState.branchUpdate.nextCheckAt);
      } else if (scenario !== 'retarget') {
        assert.equal((await f.read()).mergeState.status, 'waiting_sync_ci');
        ciGreen = true;
        if (scenario === 'redispatch timeout') {
          const { reconcileMergeReceipt } = require('../src/lib/workOrderMergeReconciliation');
          const ready = await reconcileMergeReceipt({ store: f.store, order: await f.read(), nowMs: f.start + 60_000, hosts: [] });
          assert.equal(ready.mergeState.status, 'sync_ready');
          await f.sweep(ready.mergeState.syncReadyDeadlineAt);
          await assertTier1FailureIsTerminal(f, 'REDISPATCH_EXHAUSTED', 1, SYNCED_HEAD);
          return;
        }
        await f.sweep(f.start + (scenario === 'CI timeout' ? 30 * 60_000 : 60_000));
      }
      if (scenario !== 'clean' && !preexisting && !outage) {
        await assertTier1FailureIsTerminal(f, {
          'unexpected parents': 'unexpected_parents', 'unexpected tree': 'unexpected_tree',
          retarget: 'BRANCH_UPDATE_BINDING_CHANGED', 'CI timeout': 'CI_WAIT_EXHAUSTED',
        }[scenario], 1);
        if (scenario === 'retarget') assert.equal((await f.read()).verificationBaseRetry.scopeChanged, true);
        assert.equal(f.commands.some((command) => command.type === 'work_order.merge_pr'
          && command.payload.expectedHeadSha === SYNCED_HEAD), false);
        return;
      }
      const second = f.commands[1].payload;
      assert.equal(second.expectedHeadSha, SYNCED_HEAD);
      assert.equal(second.expectedBaseSha, ADVANCED_BASE);
      assert.equal(second.allowTier1BranchSync, undefined);
      assert.notEqual(second.requestId, first.requestId);
      const rebound = await f.read();
      assert.equal(rebound.verificationHistory.at(-1).reviewedSha, SHA_A);
      assert.equal(rebound.verificationPrecheck.githubVerification.headSha, SYNCED_HEAD);
      assert.equal(rebound.verificationAttempts, 0);
      const merged = await executeHostPrMerge(second, { runGh: gh });
      assert.equal(merged.merged, true);
      const result = await verifier.recordHostPrMergeResult({
        store: f.store, roomId: f.roomId, workOrderId: f.workOrderId, hostId: 'host-a',
        body: { ...merged, verifiedAt: new Date(f.start + 60_001).toISOString() },
        nowIso: new Date(f.start + 60_001).toISOString(),
      });
      assert.equal(result.workOrder.mergeState.status, 'merged');
      assert.deepEqual(calls.filter((args) => args[2] === 'PUT' || args[1] === 'merge').map((args) => args[0]), ['api', 'pr']);
      assert.ok(calls.find((args) => args[2] === 'PUT').includes(`expected_head_sha=${SHA_A}`));
      assert.ok(calls.find((args) => args[1] === 'merge').includes('--squash'));
      assert.equal(calls.flat().includes('--admin'), false);
    });
  }
});

test('host STALE_BASE rechecks overlap and stops after two newer-base redispatches', async (t) => {
  const f = await dispatchedMerge(t, { advancedBase: true });
  let base = ADVANCED_BASE;
  for (const [index, nextBase] of [SYNCED_HEAD, MERGE_SHA, null].entries()) {
    const now = f.start + index * 1000;
    const command = f.commands.filter(({ type }) => type === 'work_order.merge_pr').at(-1).payload;
    const result = await verifier.recordHostPrMergeResult({
      store: f.store, roomId: f.roomId, workOrderId: f.workOrderId, hostId: 'host-a', nowIso: new Date(now).toISOString(),
      body: { requestId: command.requestId, expectedHeadSha: SHA_A, ok: false, merged: false, code: 'STALE_BASE' },
    });
    assert.equal(result.ok, true);
    if (!nextBase) break;
    f.observe = (_options, url) => driftGitHub(url, { pull: { ...f.open, base: { ...f.open.base, sha: nextBase } }, oldBaseSha: base });
    await f.sweep(now);
    const reissued = f.commands.filter(({ type }) => type === 'work_order.merge_pr').at(-1).payload;
    assert.equal(reissued.expectedBaseSha, nextBase);
    assert.notEqual(reissued.requestId, command.requestId);
    base = nextBase;
  }
  await assertTier1FailureIsTerminal(f, 'STALE_BASE', 0);
  assert.equal(f.commands.filter(({ type }) => type === 'work_order.merge_pr').length, 3);
});

test('a 401 PR view failure fails over with the same L3 approval, reviewed base and request binding', async (t) => {
  const f = await dispatchedMerge(t, { riskTier: 'L3', alternates: ['host-b', 'host-c'] });
  f.observe = (_options, url) => openPullGitHub(url);
  const failure = { ok: false, merged: false, code: 'GH_VIEW_FAILED', error: 'HTTP 401: Bad credentials' };
  const [result] = await Promise.all([f.callback(failure), f.callback(failure)]);
  assert.equal(result.workOrder.mergeState.hostId, 'host-b');
  assert.deepEqual(f.commands.map((command) => command.hostId), ['host-a', 'host-b']);
  assert.deepEqual(f.commands[1].payload, f.commands[0].payload);
  assert.equal(f.commands[1].payload.expectedBaseSha, REVIEW_BASE.sha);
  assert.equal(f.commands[1].payload.approvedHeadSha, SHA_A);
  assert.equal((await f.callback(failure)).code, 'MERGE_HOST_MISMATCH');
  const confirmed = await f.callback({ ok: true, merged: true, mergeCommitSha: MERGE_SHA }, 'host-b');
  assert.equal(confirmed.workOrder.mergeState.status, 'merged');
  assert.deepEqual(confirmed.workOrder.mergeState.attemptedHostIds, ['host-a', 'host-b']);
  assert.deepEqual(confirmed.workOrder.mergeState.failedHostIds, ['host-a']);
});

test('a rejected PubSub dispatch switches hosts without changing merge intent', async (t) => {
  const f = await dispatchedMerge(t, { transport: 403, alternates: ['host-b'] });
  assert.deepEqual(f.commands.map((command) => command.hostId), ['host-a', 'host-b']);
  assert.deepEqual(f.commands[1].payload, f.commands[0].payload);
  const saved = await f.read();
  assert.equal(saved.mergeState.status, 'merging');
  assert.deepEqual(saved.mergeState.failedHostIds, ['host-a']);
});

test('merge host failover stops after three distinct hosts', async (t) => {
  const f = await dispatchedMerge(t, { alternates: ['host-b', 'host-c', 'host-d'] });
  f.observe = (_options, url) => openPullGitHub(url);
  for (const hostId of ['host-a', 'host-b', 'host-c']) {
    const result = await f.callback({ ok: false, merged: false, code: 'GH_VIEW_FAILED' }, hostId);
    assert.equal(result.ok, true);
  }
  const { mergeState } = await f.read();
  assert.equal(mergeState.status, 'failed');
  assert.deepEqual(mergeState.attemptedHostIds, ['host-a', 'host-b', 'host-c']);
  assert.deepEqual(mergeState.failedHostIds, mergeState.attemptedHostIds);
  assert.deepEqual(f.commands.map((command) => command.hostId), mergeState.attemptedHostIds);
  assert.equal(verifier.planHostPrMerge(await f.read()).reason, 'merge_hosts_exhausted');
});

test('an overlapping base advance before failover requires a new review, not a second merge command', async (t) => {
  const f = await dispatchedMerge(t, { riskTier: 'L3', alternates: ['host-b'] });
  const pull = openReviewedPull();
  pull.base.sha = MERGE_SHA;
  f.observe = (_options, url) => driftGitHub(url, {
    pull, baseFiles: [{ filename: 'api/pr.js', status: 'modified' }],
  });
  const result = await f.callback({ ok: false, merged: false, code: 'GH_VIEW_FAILED' });
  assert.equal(result.workOrder.verificationStatus, 'pending_verification');
  assert.equal(result.workOrder.approvedHeadSha, '');
  assert.equal(f.commands.length, 1);
});

test('an expired or unconfirmed merge cannot move to another host', async (t) => {
  const f = await dispatchedMerge(t, { alternates: ['host-b'] });
  f.observe = (_options, url) => openPullGitHub(url);
  const workOrder = await f.read();
  const noExecutor = await verifier.dispatchHostPrMerge({
    store: f.store, workOrder, nowMs: f.due, hosts: [makeMergeHost('host-b')], sendToUser: f.transportMerge,
  });
  assert.equal(noExecutor.dispatched, false);
  assert.equal(f.commands.length, 1);
  const rejected = await verifier.dispatchHostPrMerge({
    store: f.store, workOrder, nowMs: f.due, hosts: [makeMergeHost('host-a'), makeMergeHost('host-b')],
    sendToUser: async ({ message }) => { f.commands.push(message); return { sent: false, status: 401 }; },
  });
  assert.equal(rejected.reason, 'merge_unconfirmed');
  const { mergeState } = await f.read();
  assert.equal(mergeState.code, 'MERGE_DISPATCH_UNCONFIRMED');
  assert.deepEqual(f.commands.map((command) => command.hostId), ['host-a', 'host-a']);
});

test('unconfirmed and PR-level failures do not fail over even with a healthy alternate', async (t) => {
  for (const [code, status, error] of [
    ['MERGE_UNCONFIRMED', 'inconclusive'],
    ['MERGE_DISPATCH_UNCONFIRMED', 'inconclusive'],
    ['STALE_HEAD', 'stale_head'],
    ['STALE_BASE', undefined],
    ['MERGE_FAILED', 'failed', 'Merge conflict or branch protection prevents merging'],
  ]) await t.test(code, async (t) => {
    const f = await dispatchedMerge(t, { alternates: ['host-b'] });
    await f.callback({ ok: false, merged: false, code, error });
    const saved = await f.read();
    assert.equal(saved.mergeState?.status, status);
    assert.equal(f.commands.length, 1);
    assert.equal(verifier.planHostPrMerge(saved).eligible, false);
  });
});

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType}: the minute sweep recovers a lost merge receipt once, not a deployment`, async (t) => {
    const f = await dispatchedMerge(t, { adapterType });
    const { WebAgentHubBridge } = await import('../../adapters/shared/bridge.mjs');
    const callbacks = [];
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test', hostId: 'host-a', hostToken: 'test-only', adapterType,
      WebSocketImpl: WireSocket,
      fetchImpl: async (url, options) => {
        if (url.endsWith('/negotiate')) return negotiateResponse();
        callbacks.push({ path: new URL(url).pathname, body: JSON.parse(options.body) });
        return new Response(null, { status: 503 });
      },
      executeHostPrMergeImpl: async (payload) => ({
        ok: true, merged: true, requestId: payload.requestId, expectedHeadSha: SHA_A, mergeCommitSha: MERGE_SHA,
      }),
    });
    await bridge._connect();
    await bridge.ws.deliver(f.wire.url, f.wire.options, 'host-a');
    assert.equal(callbacks.length, 1);
    assert.equal(callbacks[0].path, `/api/sessions/${f.roomId}/work-orders/${f.workOrderId}/merge-result`);
    assert.equal(callbacks[0].body.merged, true);
    for (let i = 0; i < 70; i++) {
      await f.store.createWorkOrder(f.roomId, { workOrderId: `done_${i}`, status: 'completed', verificationStatus: 'verified' });
    }
    await f.sweep(f.due - 1);
    assert.equal(f.reads.length, 0);
    assert.equal(classifyWorkOrder(await f.read()), 'in_flight');
    await Promise.all([f.sweep(), f.sweep()]);
    await f.sweep(f.due + 60_000);
    const saved = await f.read();
    assert.deepEqual(f.reads, [['https://api.github.com/repos/cloga/web-agent-hub/pulls/145', 'GET', 'manual']]);
    assert.deepEqual(f.commands.map((e) => e.type), ['work_order.merge_pr']);
    assert.equal(saved.mergeState.status, 'merged');
    assert.equal(saved.mergeState.mergedAt, f.pull.merged_at);
    assert.equal(saved.mergeState.reconciliation.attempts, 1);
    assert.equal(saved.mergeState.reconciliation.source, 'github_pull_request');
    const release = normalizeReleaseStatus(saved);
    assert.equal(release.merged.sha, MERGE_SHA);
    assert.equal(release.merged.status, 'confirmed');
    assert.equal(release.stage, 'merged');
    assert.equal(release.probeTrack, 'api_live');
    assert.equal(release.liveVerified, false);
    assert.equal(release.deployed.status, 'unconfirmed');
    assert.equal(release.hostUpdated.status, 'unconfirmed');
    assert.equal(classifyWorkOrder(saved), 'completed_digest');
    const dependent = { dependsOn: [{ kind: 'pr_merged', repo: saved.mergeState.repo, prNumber: 145 }] };
    assert.equal((await evaluateWorkOrderDependencies(dependent, { roomOrders: [saved] })).state, 'ready');
    await f.callback({ ok: false, code: 'MERGE_UNCONFIRMED' });
    assert.deepEqual((await f.read()).mergeState, saved.mergeState);
  });
}

test('lost merge command acknowledgements allow late proof but never cause another write', async (t) => {
  for (const transport of ['timeout', 503, 403]) await t.test(String(transport), async (t) => {
    const f = await dispatchedMerge(t, { transport, alternates: transport === 403 ? [] : ['host-b'] });
    if (transport === 'timeout') {
      const late = await f.callback({ ok: true, merged: true, mergeCommitSha: MERGE_SHA });
      assert.equal(late.status, 200);
    }
    await f.sweep(f.start + 180_000);
    assert.equal((await f.read()).mergeState.status, transport === 403 ? 'dispatch_failed' : 'merged');
    assert.equal(f.reads.length, transport === 503 ? 1 : 0);
    assert.equal(f.commands.length, 1);
  });
});

test('unconfirmed merge reads are bounded across restart and retain an owned unresolved action', async (t) => {
  const f = await dispatchedMerge(t);
  await f.callback({ ok: false, merged: false, code: 'MERGE_UNCONFIRMED' });
  f.observe = () => new Response(null, { status: 403 });
  await f.sweep(f.start);
  const first = await f.read();
  assert.equal(first.mergeState.status, 'inconclusive');
  assert.equal(first.mergeState.reconciliation.ownerSessionId, f.roomId);
  assert.equal(first.mergeState.reconciliation.attempts, 1);
  assert.equal(first.mergeState.reconciliation.reason, 'github_unavailable');
  assert.equal(verifier.planHostPrMerge(first, { nowMs: f.due }).eligible, false);
  const cold = new storeModule.MemoryStore();
  await cold.createSession(await f.store.getSession(f.roomId));
  await cold.createWorkOrder(f.roomId, first);
  const read = () => cold.getWorkOrder(f.roomId, f.workOrderId);
  const next = Date.parse(first.mergeState.reconciliation.nextCheckAt);
  await sessions.reconcileAllExpiredRoomBatches(cold, next - 1);
  assert.equal(f.reads.length, 1);
  f.observe = () => Response.json({ ...f.pull, merged: false, state: 'open' });
  await sessions.reconcileAllExpiredRoomBatches(cold, next);
  const second = (await read()).mergeState.reconciliation;
  assert.equal(second.deadlineAt, first.mergeState.reconciliation.deadlineAt);
  assert.equal(second.attempts, 2);
  await sessions.reconcileAllExpiredRoomBatches(cold, Date.parse(second.nextCheckAt));
  await sessions.reconcileAllExpiredRoomBatches(cold, next + 3600_000);
  const saved = await read();
  assert.equal(f.reads.length, 3);
  assert.equal(saved.mergeState.status, 'inconclusive');
  assert.ok(saved.mergeState.reconciliation.exhaustedAt);
  assert.equal(saved.mergeState.reconciliation.nextAction, 'inspect_merge_evidence');
  assert.equal(saved.mergeState.reconciliation.nextCheckAt, '');
  assert.equal(saved.releaseStatus?.merged, undefined);
  assert.equal(saved.verificationAttempts, 0);
  assert.equal(workOrders.isActiveWorkOrderForStatus(saved), true);
  assert.equal(classifyWorkOrder(saved), 'in_flight');
  assert.deepEqual(f.commands.map((e) => e.type), ['work_order.merge_pr']);
});

test('a read failure can converge on the next check, but a missed deadline never reopens the window', async (t) => {
  for (const late of [false, true]) await t.test(late ? 'deadline' : 'recovered', async (t) => {
    const f = await dispatchedMerge(t, { riskTier: 'L3' });
    f.observe = () => { throw new TypeError('Network unavailable'); };
    await f.sweep();
    const check = (await f.read()).mergeState.reconciliation;
    f.observe = () => Response.json(f.pull);
    await f.sweep(Date.parse(late ? check.deadlineAt : check.nextCheckAt));
    const saved = await f.read();
    assert.equal(f.reads.length, late ? 1 : 2);
    assert.equal(saved.mergeState.status, late ? 'inconclusive' : 'merged');
    assert.equal(Boolean(saved.mergeState.reconciliation.exhaustedAt), late);
    assert.equal(saved.approvedHeadSha, SHA_A);
    assert.equal(saved.verificationAttempts, 0);
    assert.equal(f.commands.length, 1);
  });
});

for (const transport of [202, 'timeout']) {
  test(`host base veto queues fresh review and approval after dispatch ${transport}`, async (t) => {
    const f = await dispatchedMerge(t, { riskTier: 'L3', transport });
    const result = await f.callback({ ok: false, merged: false, code: 'STALE_BASE' });
    assert.equal(result.ok, true);
    const saved = await f.read();
    assert.equal(saved.verificationStatus, 'pending_verification');
    assert.equal(saved.mergeState, null);
    assert.equal(saved.verificationBaseRetry.forceFull, true);
    assert.equal(saved.verificationBaseRetry.scopeChanged, false);
    assert.deepEqual(saved.verificationBaseRetry.previousBase, REVIEW_BASE);
    assert.equal(saved.approvedHeadSha, '');
    assert.equal(saved.verificationAttempts, 0);
  });
}

test('a replacement review of the same head does not inherit a late merge callback', async (t) => {
  const f = await dispatchedMerge(t);
  f.observe = (_options, url) => openPullGitHub(url);
  const prior = await f.read();
  const { workOrder } = await f.store.mutateWorkOrder(f.roomId, f.workOrderId, () => ({ patch: {
    verificationRunId: 'replacement', mergeState: null,
    verificationHistory: [{ ...prior.verificationHistory.at(-1), verificationRunId: 'replacement' }],
  } }));
  const next = await verifier.dispatchHostPrMerge({
    store: f.store, workOrder, hosts: [makeMergeHost('host-a')], sendToUser: async () => ({ sent: true }),
  });
  assert.equal(next.dispatched, true);
  const stale = await f.callback({ ok: true, merged: true, mergeCommitSha: MERGE_SHA });
  assert.equal(stale.code, 'STALE_MERGE_REQUEST');
  assert.deepEqual((await f.read()).mergeState, next.workOrder.mergeState);
});

test('pre-upgrade unconfirmed merges require the original isolated review and current access before any read', async (t) => {
  for (const scenario of ['valid', 'missing review', 'wrong run', 'rebound room', 'revoked', 'unapproved', 'no CI']) {
    await t.test(scenario, async (t) => {
      const f = await dispatchedMerge(t, { riskTier: 'L3' });
      await f.store.mutateWorkOrder(f.roomId, f.workOrderId, (order) => {
        const { verificationRunId, deliveryKey, ...legacy } = order.mergeState;
        return { patch: {
          mergeState: { ...legacy, requestId: `merge_${f.workOrderId}_${SHA_A.slice(0, 12)}`,
            status: 'failed', code: 'MERGE_UNCONFIRMED', leaseUntil: '' },
          ...({
            'missing review': { verificationHistory: [] },
            'wrong run': { verificationRunId: 'newer' },
            unapproved: { approvedHeadSha: SHA_B },
            'no CI': { verificationPrecheck: { ...order.verificationPrecheck, githubVerification: null } },
          }[scenario]),
        } };
      });
      if (scenario === 'rebound room') await f.store.updateSession(f.roomId, { projectRepo: { repo: 'other/repo' } });
      if (scenario === 'revoked') process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'other', role: 'owner' }]);
      await f.sweep();
      assert.equal(f.reads.length, scenario === 'valid' ? 1 : 0);
      assert.equal((await f.read()).releaseStatus?.merged?.sha, scenario === 'valid' ? MERGE_SHA : undefined);
      assert.equal(f.commands.length, 1);
    });
  }
});

test('only a complete GitHub record for the dispatched repository, PR, head and time can confirm a merge', async (t) => {
  for (const [label, change] of [
    ['different base repository', { base: { repo: { full_name: 'elsewhere/repo' } } }],
    ['different target branch', { base: { ref: 'release', repo: { full_name: PREMERGE_REPO } } }],
    ['different PR', { number: 146 }], ['wrong URL', { html_url: 'https://github.com/elsewhere/repo/pull/145' }],
    ['different head', { head: { sha: SHA_B } }], ['draft', { draft: true }],
    ['no merge SHA', { merge_commit_sha: null }], ['test merge on an open PR', { state: 'open', merged: false }],
    ['predates dispatch', { merged_at: '2000-01-01T00:00:00Z' }], ['future', { merged_at: '2099-01-01T00:00:00Z' }],
  ]) {
    await t.test(label, async (t) => {
      const f = await dispatchedMerge(t);
      f.observe = () => Response.json({ ...f.pull, ...change });
      await f.sweep();
      assert.equal(f.reads.length, 1);
      const saved = await f.read();
      assert.equal(saved.mergeState.status, 'inconclusive');
      assert.equal(saved.releaseStatus?.merged, undefined);
      assert.equal(f.commands.length, 1);
    });
  }
});

test('an in-flight merge read cannot overtake a callback, stop, new delivery, ACL change or L3 withdrawal', async (t) => {
  for (const scenario of ['callback', 'stop', 'run', 'append', 'ACL', 'L3']) {
    await t.test(scenario, async (t) => {
      const f = await dispatchedMerge(t, { riskTier: 'L3' });
      f.observe = async () => {
        if (scenario === 'callback') await f.callback({ ok: true, merged: true, mergeCommitSha: SHA_B });
        else if (scenario === 'ACL') process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'other', role: 'owner' }]);
        else await f.store.mutateWorkOrder(f.roomId, f.workOrderId, () => ({
          patch: {
            stop: { stoppedAt: new Date().toISOString() }, run: { verificationRunId: 'replacement' },
            append: { appends: [{ appendId: 'changed', status: 'completed' }] }, L3: { approvedHeadSha: '' },
          }[scenario],
        }));
        return Response.json(f.pull);
      };
      await f.sweep();
      assert.equal(f.reads.length, 1);
      const saved = await f.read();
      assert.equal(saved.releaseStatus?.merged?.sha, scenario === 'callback' ? SHA_B : undefined);
      assert.equal(f.commands.length, 1);
    });
  }
});

test('late merge callbacks cannot change a rebound order or supply a contradictory receipt', async (t) => {
  const f = await dispatchedMerge(t);
  const success = { ok: true, merged: true, mergeCommitSha: MERGE_SHA };
  const before = await f.read();
  for (const fields of [
    { prNumber: 146 }, { repo: 'different/repo' }, { prUrl: 'https://github.com/other/repo/pull/145' },
    { verifiedAt: new Date(f.start - 86400000).toISOString() }, { verifiedAt: 'invalid' },
    { deliveryKey: '2:0' }, { code: 'STALE_HEAD' }, { draft: true },
    { mergedAt: new Date(f.start + 86400000).toISOString() }, { verificationRunId: 'other' }, { headSha: SHA_B },
  ]) {
    const result = await f.callback({ ...success, ...fields });
    assert.equal(result.status, 409, JSON.stringify(fields));
    assert.deepEqual(await f.read(), before);
  }
  await f.store.updateSession(f.roomId, { projectRepo: { repo: 'other/repo' } });
  assert.equal((await f.callback(success)).status, 409);
  assert.deepEqual(await f.read(), before);
});

test('pre-upgrade callbacks cannot overwrite stopped orders or replacement appends before the first sweep', async (t) => {
  for (const patch of [{ stoppedAt: new Date().toISOString() }, {
    status: 'running', headSha: '', appends: [{ appendId: 'new', status: 'running' }],
  }]) await t.test(patch.status || 'stopped', async (t) => {
    const f = await dispatchedMerge(t);
    const requestId = `merge_${f.workOrderId}_${SHA_A.slice(0, 12)}`;
    await f.store.mutateWorkOrder(f.roomId, f.workOrderId, (order) => {
      const { verificationRunId, deliveryKey, ...legacy } = order.mergeState;
      return { patch: { ...patch, mergeState: { ...legacy, requestId } } };
    });
    const before = await f.read();
    const result = await f.callback({ ok: true, merged: true, mergeCommitSha: MERGE_SHA, requestId });
    assert.equal(result.status, 409);
    assert.deepEqual(await f.read(), before);
  });
});

test('a registered same-PR follow-up waits for the receipt, not a model merge check', async (t) => {
  const f = await dispatchedMerge(t);
  await registerWorkOrderFollowup(f.store, f.roomId, f.workOrderId, {
    precondition: { kind: 'pr_merged', repo: 'cloga/web-agent-hub', prNumber: 145 },
    nextGoal: 'Check the next deployment', ownerMemberId: 'owner', ownerSuperMasterSessionId: f.roomId,
    wakeOnTerminal: true,
  });
  const early = await markFollowupWakePending(f.store, f.roomId, f.workOrderId);
  assert.equal(early.triggered, false);
  await f.sweep();
  const saved = await f.read();
  assert.equal(saved.followupHook.preconditionSatisfied, true);
  assert.equal(saved.followupHook.wakeTrigger, 'pr_merged_verified');
  assert.equal(saved.followupHook.prMergedEvidence.mergeCommitSha, MERGE_SHA);
  assert.equal(f.commands.length, 1, 'the registered batch still observes its coalescing window');
  await f.sweep(f.due + 60_000);
  await f.sweep(f.due + 61_000);
  assert.deepEqual(f.commands.map((e) => e.type), ['work_order.merge_pr']);
  const { followupHook } = await f.read();
  assert.equal(followupHook.wakeAttempts, 1);
  assert.ok(await f.store.getPendingTurn(followupHook.wakeHostId, followupHook.wakeTurnId));
});

for (const phase of ['before', 'after']) test(`new proof ${phase} enqueue fences the direct polling packet`, async (t) => {
  const afterEnqueue = phase === 'after';
  const f = await dispatchedMerge(t);
  const { mergeState } = await f.read();
  await f.store.mutateWorkOrder(f.roomId, f.workOrderId, () => ({
    patch: { mergeState: { ...mergeState, status: 'merge_eligible' } },
  }));
  const { workOrder } = await registerWorkOrderFollowup(f.store, f.roomId, f.workOrderId, {
    precondition: { kind: 'pr_merged', repo: mergeState.repo, prNumber: mergeState.prNumber },
    nextGoal: 'Inspect the deployment', ownerMemberId: 'owner', ownerSuperMasterSessionId: f.roomId,
  });
  await f.store.mutateWorkOrder(f.roomId, f.workOrderId, (order) => ({
    patch: { followupHook: { ...order.followupHook, wakeAttempts: 2 } },
  }));
  let authorized;
  await wakeWorkOrderFollowup({
    store: f.store, order: workOrder, authorizeRunner: async () => true,
    buildRunnerContext: async () => ({ policy: {} }),
    dispatch: async (store, host, envelope, opts) => {
      assert.match(envelope.payload.prompt, /verified_pr_check/);
      if (afterEnqueue) {
        await store.enqueuePendingTurn(host, envelope.turnId, envelope);
        assert.equal(await opts.beforeSend(), true);
      }
      await store.mutateWorkOrder(f.roomId, f.workOrderId, () => ({ patch: { mergeState } }));
      assert.equal((await f.callback({ ok: true, merged: true, mergeCommitSha: MERGE_SHA })).status, 200);
      await markFollowupWakePending(store, f.roomId, f.workOrderId);
      if (afterEnqueue) await f.sweep();
      authorized = afterEnqueue ? await opts.authorizeTransport() : await opts.authorizeDispatch();
      return { sent: false, reason: 'already_delivered' };
    },
  });
  assert.equal(authorized, false);
  const { followupHook } = await f.read();
  assert.notEqual(followupHook.wakeEventKey, workOrder.followupHook.wakeEventKey);
  assert.equal(followupHook.wakeAttempts, 2);
  assert.equal(followupHook.status, 'wake_pending');
  assert.equal(followupHook.prMergedEvidence.mergeCommitSha, MERGE_SHA);
  await f.sweep();
  assert.equal(f.commands.length, 1);
  const wake = (await f.read()).followupHook;
  assert.equal(wake.wakeAttempts, 3);
  const { envelope } = await f.store.getPendingTurn(wake.wakeHostId, wake.wakeTurnId);
  assert.doesNotMatch(envelope.payload.prompt, /verified_pr_check/);
});

for (const wakeOnTerminal of [false, true]) {
  test(`refresh an already pending ${wakeOnTerminal ? 'batch' : 'direct'} PR check before dispatch`, async (t) => {
    const f = await dispatchedMerge(t);
    const { mergeState } = await f.read();
    await f.store.mutateWorkOrder(f.roomId, f.workOrderId, () => ({
      patch: { mergeState: { ...mergeState, status: 'merge_eligible' } },
    }));
    const registration = await registerWorkOrderFollowup(f.store, f.roomId, f.workOrderId, {
      precondition: { kind: 'pr_merged', repo: mergeState.repo, prNumber: mergeState.prNumber },
      nextGoal: 'Read the deployment evidence', ownerMemberId: 'owner', ownerSuperMasterSessionId: f.roomId,
      wakeOnTerminal, nowMs: f.start,
    });
    assert.equal(registration.followup.wakeTrigger, 'verified_pr_check');
    await f.store.mutateWorkOrder(f.roomId, f.workOrderId, () => ({ patch: { mergeState } }));
    await f.sweep(f.due - 1);
    assert.equal(f.commands.length, 1);
    await f.sweep();
    const { followupHook } = await f.read();
    assert.equal(followupHook.wakeTrigger, 'pr_merged_verified');
    assert.equal(followupHook.prMergedEvidence.mergeCommitSha, MERGE_SHA);
    assert.equal(followupHook.preconditionSatisfied, true);
    assert.equal(f.commands.length, 1);
    const { envelope } = await f.store.getPendingTurn(followupHook.wakeHostId, followupHook.wakeTurnId);
    assert.doesNotMatch(envelope.payload.prompt, /verified_pr_check/);
    assert.match(envelope.payload.prompt, /"preconditionSatisfied":true/);
  });
}

test('recordHostPrMergeResult invalidates L3 approval on STALE_HEAD and rejects unconfirmed merge', async (t) => {
  const f = await dispatchedMerge(t, { riskTier: 'L3' });
  const staleRes = await f.callback({
    ok: false, merged: false, headSha: SHA_B, code: 'STALE_HEAD', error: 'PR head moved',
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
    if (new URL(url).origin === 'https://api.github.com') return openPullGitHub(url);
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
      ...makeMergeHost('host-a'),
      displayName: 'Host A',
      adapterType: 'copilot-cli',
      status: 'online',
      lastSeenAt: now,
      capabilities: { unifiedPremerge: true, unifiedPremergeContractVersion: 2 },
    });
    const order = makeUnifiedOrder({
      workOrderId: 'wo_l3_explicit_sha',
      roomId: 'sm_l3_gate',
      dispatchedBySuperMasterSessionId: 'sm_l3_gate',
      riskTier: 'L3',
      verificationPrecheck: { ...passingStage1({ riskTier: 'L3' }), reviewBase: REVIEW_BASE },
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
        reviewedBase: REVIEW_BASE,
        verificationRunId: 'sm_verify_wo_unified_1_r1',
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

test('pending verificationBaseRetry reconciles externally merged PR (even with rebased head SHA) to merged_externally without bogus rework (#1419)', async (t) => {
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner_test', displayName: 'Owner', role: 'owner', pin: '1234' },
  ]);
  const rebasedHeadSha = 'd'.repeat(40);
  const store = storeModule.getStore();
  const createdAt = '2026-12-31T00:00:00.000Z';
  const mergedAt = '2026-12-31T02:34:38.000Z';
  const nowMs = Date.parse('2026-12-31T04:00:00.000Z');
  const githubReads = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const parsed = new URL(url);
    if (parsed.origin === 'https://api.github.com') {
      githubReads.push(parsed.pathname);
      if (parsed.pathname === '/repos/cloga/web-agent-hub/pulls/1376') {
        return Response.json({
          number: 1376,
          html_url: 'https://github.com/cloga/web-agent-hub/pull/1376',
          state: 'closed',
          draft: false,
          merged: true,
          merged_at: mergedAt,
          merge_commit_sha: MERGE_SHA,
          head: { sha: rebasedHeadSha },
          base: { ref: 'main', sha: SHA_B, repo: { full_name: PREMERGE_REPO } },
        });
      }
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  try {
    await store.createSession({
      sessionId: 'sm_ext_merge_retry',
      memberId: 'owner_test',
      hostId: 'host-a',
      title: 'Chief',
      isSuperMaster: true,
    });
    await store.upsertHost({
      ...makeMergeHost('host-a'),
      displayName: 'Host A',
      adapterType: 'copilot-cli',
      status: 'online',
      lastSeenAt: new Date(nowMs).toISOString(),
    });
    const order = makeUnifiedOrder({
      workOrderId: 'wo_1376_stuck',
      roomId: 'sm_ext_merge_retry',
      dispatchedBySuperMasterSessionId: 'sm_ext_merge_retry',
      ownerKind: 'super_master',
      orchestrationEngine: 'durable_v1',
      durableShadowMode: false,
      status: 'completed',
      createdAt,
      updatedAt: '2026-12-31T01:00:58.285Z',
      headSha: '',
      verificationStatus: 'pending_verification',
      verificationPrecheck: null,
      mergeState: null,
      acceptedDelivery: null,
      escalationMeta: { blockerCategory: 'l3_human_approval' },
      verificationBaseRetry: {
        forceFull: true,
        scopeChanged: false,
        notBefore: Date.parse('2026-12-31T01:00:58.285Z'),
        previousBase: {
          repo: 'cloga/web-agent-hub',
          prNumber: 1376,
          ref: 'main',
          sha: '1'.repeat(40),
          mergeBaseSha: '1'.repeat(40),
        },
      },
      appends: [{
        appendId: 'app_r1',
        status: 'completed',
        deliveryEvidence: {
          repo: 'cloga/web-agent-hub',
          prNumber: 1376,
          prUrl: 'https://github.com/cloga/web-agent-hub/pull/1376',
          headSha: SHA_A,
        },
      }],
    });
    await store.createWorkOrder('sm_ext_merge_retry', order);

    const res = await sessions.triggerSuperMasterWorkOrderVerification(store, 'sm_ext_merge_retry', order, { nowMs });
    assert.equal(res?.reconciledExternalMerge, true);
    const saved = await store.getWorkOrder('sm_ext_merge_retry', 'wo_1376_stuck');
    assert.equal(saved.verificationStatus, 'merged_externally');
    assert.equal(saved.verificationBaseRetry, null);
    assert.equal(saved.verificationReworkPending, false);
    assert.equal(saved.mergeState?.status, 'merged');
    assert.equal(saved.mergeState?.mergeCommitSha, MERGE_SHA);
    assert.equal(saved.mergeState?.headSha, rebasedHeadSha);
    assert.equal(saved.escalationMeta, null, 'stale l3_human_approval escalationMeta must be cleared on external merge');
    const { evaluateFactoryHealth } = require('../src/lib/factoryMetamonitor');
    const health = await evaluateFactoryHealth({ workOrders: [saved], nowMs });
    assert.equal(health.incompleteGoals.total, 0, 'externally merged L3 order must not remain an incomplete L3-gated goal');
    assert.equal(saved.appends.length, 1, 'must NOT append a bogus rework turn for an already-merged PR');
    assert.deepEqual(githubReads, ['/repos/cloga/web-agent-hub/pulls/1376']);

    // P1-3 regression A: TOCTOU concurrent resolve / supersede / preparationGuard failure aborts reconciliation
    const { reconcilePendingBaseRetryExternalMerge } = require('../src/lib/workOrderMergeReconciliation');
    const casOrder = { ...order, workOrderId: 'wo_1376_cas' };
    await store.createWorkOrder('sm_ext_merge_retry', casOrder);
    let sentNotifications = 0;
    const origGet = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url) => {
      // Simulate concurrent human resolve arriving mid-GitHub read
      await store.mutateWorkOrder('sm_ext_merge_retry', 'wo_1376_cas', () => ({
        patch: { humanResolvedAt: new Date(nowMs).toISOString() },
      }));
      return origGet(url);
    });
    const aborted = await reconcilePendingBaseRetryExternalMerge({
      store, order: casOrder, nowMs, send: async () => { sentNotifications += 1; },
    });
    assert.equal(aborted.reconciled, false);
    assert.equal(sentNotifications, 0);
    assert.equal((await store.getWorkOrder('sm_ext_merge_retry', 'wo_1376_cas')).verificationStatus, 'pending_verification');

    // P1-3 regression B: preparationGuard rejection blocks reconciliation even before GitHub read
    const guardedOrder = { ...order, workOrderId: 'wo_1376_guard' };
    await store.createWorkOrder('sm_ext_merge_retry', guardedOrder);
    const guardBlocked = await reconcilePendingBaseRetryExternalMerge({
      store, order: guardedOrder, nowMs, preparationGuard: () => false,
    });
    assert.equal(guardBlocked.reconciled, false);

    // P1-3 regression C: baselineRef fallback rejects PR merged into an unrelated branch when previousBase is null
    t.mock.method(globalThis, 'fetch', async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/repos/cloga/web-agent-hub/pulls/1376') {
        return Response.json({
          number: 1376,
          html_url: 'https://github.com/cloga/web-agent-hub/pull/1376',
          state: 'closed',
          draft: false,
          merged: true,
          merged_at: mergedAt,
          merge_commit_sha: MERGE_SHA,
          head: { sha: rebasedHeadSha },
          base: { ref: 'unrelated-branch', sha: SHA_B, repo: { full_name: PREMERGE_REPO } },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const branchMismatchOrder = {
      ...order,
      workOrderId: 'wo_1376_branch_mismatch',
      configSnapshot: { ...order.configSnapshot, baselineRef: 'origin/main' },
      verificationBaseRetry: { forceFull: true, scopeChanged: false, notBefore: Date.parse('2026-12-31T01:00:58.285Z'), previousBase: null },
    };
    await store.createWorkOrder('sm_ext_merge_retry', branchMismatchOrder);
    const mismatchRes = await reconcilePendingBaseRetryExternalMerge({ store, order: branchMismatchOrder, nowMs });
    assert.equal(mismatchRes.reconciled, false);
    assert.equal((await store.getWorkOrder('sm_ext_merge_retry', 'wo_1376_branch_mismatch')).verificationStatus, 'pending_verification');
  } finally {
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
  }
});

test('L3 Decision Inbox approve immediately reconciles already-merged PR or triggers re-verification on stale_review_base (#1419)', async (t) => {
  const auth = require('../src/lib/auth');
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  const prevPubSub = process.env.WEB_PUBSUB_CONNECTION_STRING;
  process.env.HUB_SESSION_SECRET = 'stale-base-decision-secret';
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner_test', displayName: 'Owner', role: 'owner', pin: '1234' },
  ]);
  const mergedAt = new Date().toISOString();
  const rebasedHeadSha = 'e'.repeat(40);
  const newMainSha = 'f'.repeat(40);
  let scenario = 'merged';
  t.mock.method(globalThis, 'fetch', async (url) => {
    const parsed = new URL(url);
    if (parsed.origin === 'https://api.github.com') {
      if (scenario === 'merged') {
        if (parsed.pathname === '/repos/cloga/web-agent-hub/pulls/145') {
          return Response.json({
            number: 145,
            html_url: 'https://github.com/cloga/web-agent-hub/pull/145',
            state: 'closed',
            draft: false,
            merged: true,
            merged_at: mergedAt,
            merge_commit_sha: MERGE_SHA,
            head: { sha: rebasedHeadSha },
            base: { ref: 'main', sha: SHA_B, repo: { full_name: PREMERGE_REPO } },
          });
        }
        return Response.json({});
      }
      // Open PR where main moved ahead with overlapping files (stale_review_base)
      if (parsed.pathname === '/repos/cloga/web-agent-hub/pulls/145') {
        return Response.json({
          number: 145,
          html_url: 'https://github.com/cloga/web-agent-hub/pull/145',
          state: 'open',
          draft: false,
          merged: false,
          changed_files: 1,
          head: { sha: SHA_A },
          base: { ref: 'main', sha: newMainSha, repo: { full_name: PREMERGE_REPO } },
        });
      }
      if (parsed.pathname === '/repos/cloga/web-agent-hub/pulls/145/files') {
        return Response.json([{ filename: 'api/pr.js', status: 'modified' }]);
      }
      if (parsed.pathname === '/repos/cloga/web-agent-hub/git/ref/heads/main') {
        return Response.json(branchRef(newMainSha, 'main'));
      }
      if (parsed.pathname.includes('/compare/')) {
        return Response.json({
          status: 'ahead', behind_by: 0, total_commits: 1,
          commits: [{ sha: newMainSha }],
          merge_base_commit: { sha: SHA_B },
          files: [{ filename: 'api/pr.js', status: 'modified' }],
        });
      }
      if (parsed.pathname === '/repos/cloga/web-agent-hub/actions/workflows/ci.yml/runs') {
        const ciConclusion = scenario === 'open_ci_failed' ? 'failure' : 'success';
        return Response.json({
          total_count: 1,
          workflow_runs: [{
            id: 9001, path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: SHA_A,
            status: 'completed', conclusion: ciConclusion, check_suite_id: 9002,
            pull_requests: [{ number: 145, head: { sha: SHA_A } }],
          }],
        });
      }
      if (parsed.pathname === '/repos/cloga/web-agent-hub/check-suites/9002/check-runs') {
        return Response.json({
          total_count: PREMERGE_REQUIRED_CHECKS.length,
          check_runs: PREMERGE_REQUIRED_CHECKS.map((name) => ({
            name, status: 'completed', conclusion: 'success', head_sha: SHA_A, app: { id: 15368 },
          })),
        });
      }
      return Response.json({});
    }
    if (parsed.origin === 'https://pubsub.example.test') return { ok: true, status: 202 };
    throw new Error(`Unexpected fetch: ${url}`);
  });
  try {
    const store = storeModule.getStore();
    const now = new Date(Date.now() - 60_000).toISOString();
    await store.createSession({
      sessionId: 'sm_l3_stale_ext',
      memberId: 'owner_test',
      hostId: 'host-a',
      title: 'Chief',
      isSuperMaster: true,
    });
    await store.upsertHost({
      ...makeMergeHost('host-a'),
      displayName: 'Host A',
      adapterType: 'copilot-cli',
      status: 'online',
      lastSeenAt: new Date().toISOString(),
      capabilities: { unifiedPremerge: true, unifiedPremergeContractVersion: 3 },
    });
    await store.upsertHost({
      ...makeMergeHost('host-b'),
      displayName: 'Host B',
      adapterType: 'copilot-cli',
      status: 'online',
      lastSeenAt: new Date().toISOString(),
      capabilities: { sdkAvailable: true, readonlyCapable: true, unifiedPremerge: true, unifiedPremergeContractVersion: 3 },
      controlPlane: { sdkAvailable: true, readonlyCapable: true, unifiedPremerge: true, unifiedPremergeContractVersion: 3 },
    });
    const buildL3Order = (workOrderId) => makeUnifiedOrder({
      workOrderId,
      roomId: 'sm_l3_stale_ext',
      dispatchedBySuperMasterSessionId: 'sm_l3_stale_ext',
      ownerKind: 'super_master',
      orchestrationEngine: 'durable_v1',
      durableShadowMode: false,
      createdAt: now,
      updatedAt: now,
      riskTier: 'L3',
      verificationPrecheck: {
        ...passingStage1({ riskTier: 'L3' }),
        reviewBase: REVIEW_BASE,
      },
      verificationStatus: 'escalated',
      escalationTier: 'needs_human_decision',
      pendingHumanApproval: true,
      pendingApproval: true,
      escalationMeta: { blockerCategory: 'l3_human_approval' },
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
        reviewedBase: REVIEW_BASE,
        verificationRunId: 'sm_verify_wo_unified_1_r1',
        evidence: `VERDICT: PASS on ${SHA_A}`,
        at: now,
      }],
    });
    const cookie = auth.buildSessionCookie(auth.signSessionToken('owner_test'), { secure: false }).split(';')[0];

    // Case A: PR already merged externally on GitHub -> reconciled immediately to merged_externally
    scenario = 'merged';
    const savedMerged = await store.createWorkOrder('sm_l3_stale_ext', buildL3Order('wo_l3_stale_merged'));
    const resMerged = await superMaster.handleSuperMasterWorkOrderDecision({
      params: { workOrderId: 'wo_l3_stale_merged' },
      headers: { get: (k) => (k.toLowerCase() === 'cookie' ? cookie : '') },
      json: async () => ({
        action: 'approve',
        roomId: 'sm_l3_stale_ext',
        idempotencyKey: 'dec_stale_ext_merged_1',
        expectedUpdatedAt: savedMerged.updatedAt,
        expectedDecisionVersion: 0,
        approvedHeadSha: SHA_A,
      }),
    }, { log() {}, warn() {}, error() {} });

    assert.equal(resMerged.status, 200);
    assert.equal(resMerged.jsonBody.mergeDispatch?.dispatched, false);
    assert.equal(resMerged.jsonBody.mergeDispatch?.reason, 'already_merged');
    assert.equal(resMerged.jsonBody.mergeDispatch?.reconciledExternalMerge, true);
    assert.equal(resMerged.jsonBody.workOrder?.verificationStatus, 'merged_externally');
    assert.equal(resMerged.jsonBody.workOrder?.verificationBaseRetry, null);

    // Case B: PR open with overlapping main drift -> stale_review_base triggers immediate fresh Critic review
    scenario = 'open_drifted';
    const savedOpen = await store.createWorkOrder('sm_l3_stale_ext', buildL3Order('wo_l3_stale_open'));
    const resOpen = await superMaster.handleSuperMasterWorkOrderDecision({
      params: { workOrderId: 'wo_l3_stale_open' },
      headers: { get: (k) => (k.toLowerCase() === 'cookie' ? cookie : '') },
      json: async () => ({
        action: 'approve',
        roomId: 'sm_l3_stale_ext',
        idempotencyKey: 'dec_stale_open_1',
        expectedUpdatedAt: savedOpen.updatedAt,
        expectedDecisionVersion: 0,
        approvedHeadSha: SHA_A,
      }),
    }, { log() {}, warn() {}, error() {} });

    assert.equal(resOpen.status, 200);
    assert.equal(resOpen.jsonBody.mergeDispatch?.dispatched, false);
    assert.equal(resOpen.jsonBody.mergeDispatch?.reason, 'stale_review_base');
    assert.equal(resOpen.jsonBody.mergeDispatch?.reverificationTriggered, true);
    assert.equal(resOpen.jsonBody.workOrder?.verificationStatus, 'verifying');

    // Case C: PR open with overlapping main drift + failed CI -> Stage-1 short-circuit auto-rework (never reverificationTriggered: true)
    scenario = 'open_ci_failed';
    await store.createSession({
      sessionId: 'exec_rework_sess',
      memberId: 'owner_test',
      hostId: 'host-a',
      parentSessionId: 'sm_l3_stale_ext',
      title: 'Exec Worker',
      workspacePath: '/repos/hub',
    });
    const ciFailOrder = {
      ...buildL3Order('wo_l3_stale_ci_fail'),
      targetHostId: 'host-a',
      targetHostIds: ['host-a'],
      targetSessionId: 'exec_rework_sess',
      nodes: {
        'host-a': {
          hostId: 'host-a',
          execSessionId: 'exec_rework_sess',
          status: 'completed',
          completedAt: now,
          workspacePath: '/repos/hub',
        },
      },
    };
    const savedCiFail = await store.createWorkOrder('sm_l3_stale_ext', ciFailOrder);
    const resCiFail = await superMaster.handleSuperMasterWorkOrderDecision({
      params: { workOrderId: 'wo_l3_stale_ci_fail' },
      headers: { get: (k) => (k.toLowerCase() === 'cookie' ? cookie : '') },
      json: async () => ({
        action: 'approve',
        roomId: 'sm_l3_stale_ext',
        idempotencyKey: 'dec_stale_ci_fail_1',
        expectedUpdatedAt: savedCiFail.updatedAt,
        expectedDecisionVersion: 0,
        approvedHeadSha: SHA_A,
      }),
    }, { log() {}, warn() {}, error() {} });

    assert.equal(resCiFail.status, 200);
    assert.equal(resCiFail.jsonBody.mergeDispatch?.dispatched, false);
    assert.equal(resCiFail.jsonBody.mergeDispatch?.reason, 'stale_review_base');
    assert.equal(resCiFail.jsonBody.mergeDispatch?.reverificationTriggered, undefined);
    assert.equal(resCiFail.jsonBody.mergeDispatch?.reworkTriggered, true);
    assert.equal(resCiFail.jsonBody.mergeDispatch?.verificationStatus, 'pending_delivery');
  } finally {
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
    if (prevPubSub === undefined) delete process.env.WEB_PUBSUB_CONNECTION_STRING;
    else process.env.WEB_PUBSUB_CONNECTION_STRING = prevPubSub;
  }
});

