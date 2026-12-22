'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// Allow running locally even when @azure/functions is not installed in api/node_modules
const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === '@azure/functions') {
    return { app: { http() {} } };
  }
  return origLoad.apply(this, arguments);
};

const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { PROJECT_COORDINATOR_ROLE } = require('../src/lib/protocol');
const {
  validateSuperMasterAskPayload,
  summarizeMcpHealth,
  buildCollabRunSummary,
  buildSuperMasterAskPrompt,
  buildSuperMasterSystemPrompt,
  auditSuperMasterReplyForNonL3Prompt,
  normalizeSuperMasterAskResult,
  compactSuperMasterDirectory,
  evaluateStrictDelegationGate,
  evaluateStrictVerificationGate,
  ESCALATION_BLOCKER_CATEGORIES,
  normalizeEscalationMeta,
  normalizeControlPlaneTelemetry,
  isSuperMasterHostCapable,
  resolveReadonlyCapability,
  loadReadonlyCapabilityFailures,
} = require('../src/lib/superMaster');
const { handleHostHeartbeat, flushHeartbeatOrchestrationSweeps, handleAdminUpdateAgent, ONLINE_TTL_MS, RECOMMENDED_ADAPTER_VERSIONS } = require('../src/functions/hosts');
const { handleHostCordon } = require('../src/functions/clusterTopology');
const {
  handleSuperMasterDirectory,
  handleSuperMasterWorkOrders,
  handleSuperMasterPolicyGet,
  handleSuperMasterPolicyPut,
  handleSuperMasterAsk,
  handleSuperMasterAskTelemetry,
  handleSuperMasterRunReply,
  handleSuperMasterRunGet,
} = require('../src/functions/superMaster');
const {
  handleCreateSession,
  handleListSessions,
  handleUpdateSession,
  handleSubmitTurn,
  handleAppendMessage,
  handleListMessages,
  handleListWorkOrders,
  handleGetWorkOrder,
  handleCreateWorkOrder,
  handleAppendWorkOrder,
  handleStopWorkOrder,
  handleVerifyWorkOrder,
} = require('../src/functions/sessions');

function makeReq({ headers = {}, body = {}, params = {}, query = {}, url = '' } = {}) {
  return {
    ...(url ? { url } : {}),
    headers,
    params,
    query,
    async json() {
      return body;
    },
  };
}

function makeAuthCookie(memberId) {
  const token = signSessionToken(memberId);
  return buildSessionCookie(token, { secure: false }).split(';')[0];
}

function toolBytes(body) {
  return Buffer.byteLength(JSON.stringify({ ok: true, httpStatus: 200, ...body }));
}

test('Super Master capability rejects unhealthy, non-Copilot and explicitly incompatible hosts', () => {
  const capable = { adapterType: 'copilot-cli', controlPlane: { sdkAvailable: true } };
  assert.equal(isSuperMasterHostCapable(capable), true);
  assert.equal(isSuperMasterHostCapable(undefined), false);
  assert.equal(isSuperMasterHostCapable({ ...capable, adapterType: 'dsh' }), false);
  assert.equal(isSuperMasterHostCapable({ ...capable, sdkAvailable: false }), false);
  assert.equal(isSuperMasterHostCapable({ ...capable, capabilities: { readonlyCapable: false } }), false);
  assert.equal(isSuperMasterHostCapable({ ...capable, controlPlane: { sdkStatus: ' Missing ' } }), false);
  for (const field of ['health', 'status']) {
    for (const value of ['unhealthy', 'failed', 'offline', 'unreachable', 'error']) {
      assert.equal(isSuperMasterHostCapable({ ...capable, [field]: value }), false, `${field}=${value}`);
    }
  }
});

test('scoped reroutes require confirmed SDK capability, unlike legacy Super Master host selection', () => {
  const legacy = { adapterType: 'copilot-cli', readonlyCapable: true };
  const scoped = { requireConfirmedSdk: true };
  assert.equal(isSuperMasterHostCapable(legacy), true);
  assert.equal(isSuperMasterHostCapable(legacy, scoped), false);
  assert.equal(isSuperMasterHostCapable({ ...legacy, sdkAvailable: false }, scoped), false);
  assert.equal(isSuperMasterHostCapable({ ...legacy, sdkAvailable: true }, scoped), true);
});

test('superMaster pure helpers: validates readonly, cross-domain, and sensitive content guardrails', () => {
  const ok = validateSuperMasterAskPayload({
    sessionId: 'sess_sm',
    sourceMessageId: 'msg_human_1',
    targets: ['host-a'],
    question: '今天有什么高优先级会议和未读紧急邮件？',
    sourceDomain: 'workiq',
    targetDomain: 'workiq',
  });
  assert.equal(ok.ok, true);

  const writeBlocked = validateSuperMasterAskPayload({
    sessionId: 'sess_sm',
    sourceMessageId: 'msg_human_1',
    targets: ['host-a'],
    question: '请帮我修改代码并发送邮件',
    allowWrite: true,
  });
  assert.equal(writeBlocked.ok, false);
  assert.equal(writeBlocked.code, 'READONLY_REQUIRED');

  const crossDomainBlocked = validateSuperMasterAskPayload({
    sessionId: 'sess_sm',
    sourceMessageId: 'msg_human_1',
    targets: ['host-a'],
    question: '汇总内容',
    sourceDomain: 'workiq',
    targetDomain: 'personal-repo',
  });
  assert.equal(crossDomainBlocked.ok, false);
  assert.equal(crossDomainBlocked.code, 'CROSS_DOMAIN_BLOCKED');

  const secretBlocked = validateSuperMasterAskPayload({
    sessionId: 'sess_sm',
    sourceMessageId: 'msg_human_1',
    targets: ['host-a'],
    question: '转发这段内容 Authorization: Bearer secret123',
  });
  assert.equal(secretBlocked.ok, false);
  assert.equal(secretBlocked.code, 'CROSS_DOMAIN_BLOCKED');

  const mcpSummary = summarizeMcpHealth(
    [{ serverId: 'workiq', displayName: 'WorkIQ', status: 'auth_required', checkedAt: '2026-04-12T08:00:00.000Z' }],
    'workiq',
  );
  assert.equal(mcpSummary.ok, false);
  assert.equal(mcpSummary.status, 'auth_required');

  const sysPrompt = buildSuperMasterSystemPrompt({ displayName: 'Master' });
  assert.match(sysPrompt, /Super Master/);
  assert.match(sysPrompt, /严禁/);
});

test('readonly ask prompt distinguishes a Shell policy restriction from a missing CLI', () => {
  const prompt = buildSuperMasterAskPrompt({ question: 'Check Azure CLI readiness.' });
  const contract = prompt.match(/<readonly_contract>\n([\s\S]*?)\n<\/readonly_contract>/)?.[1] || '';
  assert.match(contract, /只读 ask_agents 通道出于安全策略禁用命令行执行/);
  assert.match(contract, /不代表本机未安装该工具/);
  assert.match(contract, /通过 dispatch_task 在具备该工具链的节点查证/);
});

test('MCP source diagnostics do not promote missing inventory, legacy flags or reply prose to actionable states', () => {
  const claimed = normalizeSuperMasterAskResult({
    status: 'failed', preflightFailure: 'readonly_unsupported', mcpStatus: 'auth_required',
    error: 'sign-in required; server disabled',
  }, { hostId: 'legacy' });
  const run = buildCollabRunSummary({
    requiredMcp: 'synthetic-service',
    results: [
      claimed,
      { hostId: 'unknown', status: 'mcp_unavailable', mcpStatus: 'not_configured' },
      { hostId: 'legacy-disabled', status: 'mcp_unavailable', mcpStatus: 'disabled', error: 'server disabled' },
      { hostId: 'connecting', status: 'mcp_unavailable', mcpStatus: 'connecting' },
      { hostId: 'unsupported', status: 'failed', preflightFailure: 'readonly_unsupported' },
    ],
  });
  assert.deepEqual(run.results.map((r) => r.failureReason), [
    'unknown', 'mcp_inventory_unknown', 'mcp_disabled_unverified', 'mcp_connecting', 'readonly_unsupported',
  ]);
  for (const receipts of [run.results, run.unavailableSources]) {
    assert.match(receipts.find((r) => r.hostId === 'legacy-disabled').error, /尚无法确认已禁用/);
    assert.match(receipts.find((r) => r.hostId === 'legacy').error, /未记录可核验/);
  }
});

test('ask timeout clamps to the gateway-safe budget and malformed receipts never become successful answers', () => {
  for (const [timeoutMs, expected] of [[45000, 25000], [55000, 25000], [1e9, 25000], [-1, 50], [100.9, 100], [undefined, 25000], ['invalid', 25000]]) {
    const result = validateSuperMasterAskPayload({ targets: ['host-a'], question: 'Status?', timeoutMs });
    assert.equal(result.timeoutMs, expected);
  }
  const target = { hostId: 'host-a', displayName: 'Agent A' };
  for (const receipt of [null, [], {}, { status: 'ok' }, { status: 'ok', answer: {} }, { status: 'unknown', answer: 'text' }]) {
    const normalized = normalizeSuperMasterAskResult(receipt, target);
    assert.equal(normalized.status, 'failed');
    assert.ok(normalized.error);
  }
  const sdkError = normalizeSuperMasterAskResult({ status: 'error', error: 'SDK module not installed' }, target);
  assert.equal(sdkError.status, 'failed');
  assert.match(sdkError.error, /SDK/);
  assert.deepEqual(normalizeSuperMasterAskResult({ status: 'ok', answer: 'Valid', sources: [null, {}, 'source'] }, target).sources, ['source']);
});

test('strict delegation pure gate enforces DoD and blocks only explicitly unhealthy implementation targets', () => {
  const input = {
    policy: { delegationMode: 'strict' }, taskType: 'implementation',
    acceptanceCriteria: ['Regression tests pass'], isSuperMasterDispatch: true,
    targetNodeSnapshots: [{ hostId: 'worker', displayName: 'Worker', matchedGit: { pushHealth: 'blocked', pushHealthReason: 'Push denied' } }],
  };
  for (const acceptanceCriteria of [undefined, [], [''], ['  a b c  '], ['-  abc']]) {
    const result = evaluateStrictDelegationGate({ ...input, acceptanceCriteria });
    assert.equal(result.status, 400);
    assert.equal(result.code, 'STRICT_DELEGATION_DOD_REQUIRED');
  }
  const blocked = evaluateStrictDelegationGate(input);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.code, 'TARGET_WORKSPACE_PUSH_BLOCKED');
  assert.equal(blocked.hostId, 'worker');
  assert.equal(blocked.pushHealthReason, 'Push denied');
  assert.match(blocked.error, /Worker.*Push denied/);
  for (const pushHealth of ['warning', 'ok', null, undefined]) {
    assert.equal(evaluateStrictDelegationGate({
      ...input, targetNodeSnapshots: [{ matchedGit: { pushHealth } }],
    }).allowed, true);
  }
  assert.equal(evaluateStrictDelegationGate({ ...input, targetNodeSnapshots: [{ matchedGit: null }] }).allowed, true);
  assert.equal(evaluateStrictDelegationGate({ ...input, acceptanceCriteria: [' a b c d '], targetNodeSnapshots: [] }).allowed, true);
  for (const taskType of ['research', 'review']) {
    assert.equal(evaluateStrictDelegationGate({ ...input, taskType, acceptanceCriteria: [] }).allowed, true);
  }
  assert.equal(evaluateStrictDelegationGate({ ...input, policy: { delegationMode: 'prefer_delegate' }, acceptanceCriteria: [] }).allowed, true);
  assert.equal(evaluateStrictDelegationGate({ ...input, isSuperMasterDispatch: false, acceptanceCriteria: [] }).allowed, true);
});

test('strict verification pure gate requires completed status and substantive anchored evidence', () => {
  const input = {
    policy: { verificationMode: 'strict' }, workOrder: { status: 'completed' },
    verdict: 'verified', isSuperMasterSession: true,
    evidence: 'Validated commit abc1234 against all acceptance criteria and regression results.',
  };
  for (const status of ['running', 'blocked', 'failed', 'stopped', 'queued', undefined]) {
    const result = evaluateStrictVerificationGate({ ...input, workOrder: { status } });
    assert.equal(result.status, 409);
    assert.equal(result.code, 'STRICT_VERIFICATION_STATUS_NOT_COMPLETED');
  }
  for (const evidence of [undefined, '', '已完成', '验收通过', 'looks good', 'PASS', 'A detailed statement without any verifiable evidence anchor at all.',
    `Checked ${'a'.repeat(41)} without an actual evidence reference.`, `${' '.repeat(30)}abc1234`]) {
    const result = evaluateStrictVerificationGate({ ...input, evidence });
    assert.equal(result.status, 400, String(evidence));
    assert.equal(result.code, 'STRICT_VERIFICATION_EVIDENCE_INSUFFICIENT');
  }
  for (const anchor of ['abc1234', 'A'.repeat(40), 'PR #123', 'pull/123', 'https://ci.example.test/run/123',
    'PASS', 'passed', '通过', 'exit=0', '0 failed', '25/25', 'api/test/super-master.test.js', 'scripts\\verify-ci-local.mjs',
    '/tmp/verify-result.log', '/usr/bin/node', 'C:\\repo\\verify.ps1', '\\\\server\\share\\verify.log', 'package.json']) {
    assert.equal(evaluateStrictVerificationGate({
      ...input, evidence: `Verified acceptance criteria against the following recorded result: ${anchor}`,
    }).allowed, true, anchor);
  }
  assert.equal(evaluateStrictVerificationGate({ ...input, evidence: 'PASS ' + 'x'.repeat(20) }).allowed, true);
  assert.equal(evaluateStrictVerificationGate({ ...input, evidence: 'PASS ' + 'x'.repeat(19) }).allowed, false);
  for (const verdict of ['rejected', 'escalated']) {
    assert.equal(evaluateStrictVerificationGate({
      ...input, verdict, workOrder: { status: 'blocked' }, evidence: '', blockerCategory: 'l3_human_approval',
    }).allowed, true);
  }
  assert.equal(evaluateStrictVerificationGate({
    ...input, policy: { verificationMode: 'light' }, workOrder: { status: 'running' }, evidence: 'ok',
  }).allowed, true);
  assert.equal(evaluateStrictVerificationGate({ ...input, isSuperMasterSession: false, evidence: 'ok' }).allowed, true);
  assert.equal(evaluateStrictVerificationGate({
    ...input, isSuperMasterSession: false, workOrder: { status: 'blocked', dispatchedBySuperMasterSessionId: 'sm' },
  }).code, 'STRICT_VERIFICATION_STATUS_NOT_COMPLETED');
  const prompt = buildSuperMasterSystemPrompt(input.policy);
  assert.match(prompt, /strict · 严格派单 · API 硬门禁已生效/);
  assert.match(prompt, /strict · 严格证据验收 · API 硬门禁已生效/);
});

test('Super Master direct dispatch ranks only authorized repo-ready candidates and keeps a stable replay identity', async (t) => {
  const { store, session } = await createAskFixture(t, ['sm', 'a-busy', 'a-idle', 'b-idle', 'no-git', 'no-pr', 'wrong-repo', 'cordoned', 'hot']);
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const [source] = await store.listMessages(session.sessionId, 10);
  const now = Date.now();
  for (const [hostId, group, cp, activeTurnsCount] of [
    ['a-busy', 'a', { canCreatePr: true }, 1],
    ['a-idle', 'a', { canCreatePr: true }, 0],
    ['b-idle', 'b', { canCreatePr: true }, 0],
    ['no-git', 'c', { canCreatePr: true, git: null }, 0],
    ['no-pr', 'd', { canCreatePr: false }, 0],
    ['wrong-repo', 'e', { canCreatePr: true }, 0],
    ['cordoned', 'f', { canCreatePr: true }, 0],
    ['hot', '0', { canCreatePr: true }, 0],
  ]) {
    const ready = hostId === 'a-idle' || hostId === 'b-idle';
    await store.upsertHost({
      hostId, lastSeenAt: new Date(now).toISOString(),
      machineGroupId: `mg_${group.repeat(32)}`, activeTurnsCount, queuedTurnsCount: 0,
      loadSummary: { cpuPct: ready ? 30 : 0, memoryPct: hostId === 'hot' ? 90 : 10, sampledAtMs: now },
      controlPlane: { canCreatePr: cp.canCreatePr, ghPrOwners: ['alice'],
        toolchains: { node: '22.14', git: Object.hasOwn(cp, 'git') ? cp.git : '2.47', gh: 'auth:alice' } },
      workspaceTree: [{ workspaceId: 'workspace', path: 'C:\\work\\repo', git: {
        repo: hostId === 'wrong-repo' ? 'alice/different' : 'alice/project',
        remoteHost: 'github.com', pushHealth: 'ok', canGitPush: true, canCreatePr: cp.canCreatePr,
      } }],
    });
  }
  await store.setHostCordon('cordoned', true, 'maintenance');
  const dispatch = (target) => handleCreateWorkOrder(makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'sm' },
    params: { sessionId: session.sessionId },
    body: {
      projectRepo: 'alice/project', taskType: 'implementation', executionMode: 'autopilot',
      prompt: 'Implement the change', acceptanceCriteria: ['Regression tests pass'],
      superMasterSessionId: session.sessionId, sourceMessageId: source.messageId,
      ...target,
    },
  }));
  const deficient = await dispatch({ candidateHostIds: ['no-pr', 'wrong-repo', 'no-git'] });
  assert.equal(deficient.status, 409);
  assert.equal(deficient.jsonBody.code, 'NO_QUALIFIED_ROUTING_HOST');
  const tainted = await dispatch({ candidateHostIds: ['cordoned', 'hot'], independentTask: true });
  assert.equal(tainted.status, 201);
  const queued = tainted.jsonBody.workOrder;
  assert.equal(queued.status, 'queued_blocked');
  assert.equal(queued.dependencyState.waitingOn, 'host');
  assert.deepEqual(queued.targetHostIds, []);
  assert.deepEqual(queued.queuedDispatchSpec.candidateHostIds, ['cordoned', 'hot']);
  assert.equal(queued.queuedDispatchSpec.targetHostId, undefined);
  assert.equal((await store.listPendingTurns('cordoned')).length, 0);
  const queuedReplay = await dispatch({ candidateHostIds: ['hot', 'cordoned'], independentTask: true });
  assert.equal(queuedReplay.jsonBody.workOrder.workOrderId, queued.workOrderId);
  const candidates = ['a-idle', 'b-idle', 'no-git', 'no-pr', 'wrong-repo', 'cordoned', 'hot'];
  const first = await dispatch({ candidateHostIds: candidates });
  assert.equal(first.status, 201, JSON.stringify(first.jsonBody));
  assert.deepEqual(first.jsonBody.workOrder.targetHostIds, ['b-idle']);
  await store.upsertHost({ hostId: 'b-idle', activeTurnsCount: 2 });
  const replay = await dispatch({ candidateHostIds: [...candidates].reverse() });
  assert.equal(replay.status, 200, JSON.stringify(replay.jsonBody));
  assert.equal(replay.jsonBody.workOrder.workOrderId, first.jsonBody.workOrder.workOrderId);
  await store.upsertHost({
    hostId: 'b-idle', activeTurnsCount: 0,
    loadSummary: { cpuPct: 0, memoryPct: 10, diskFreePct: 5, sampledAtMs: now },
  });
  const underPressure = await dispatch({ candidateHostIds: candidates, independentTask: true, dispatchKey: 'disk-pressure' });
  assert.equal(underPressure.status, 201, JSON.stringify(underPressure.jsonBody));
  assert.deepEqual(underPressure.jsonBody.workOrder.targetHostIds, ['a-idle']);
  const explicit = await dispatch({ targetHostId: 'cordoned', dispatchKey: 'maintenance-target' });
  assert.equal(explicit.status, 201, JSON.stringify(explicit.jsonBody));
  assert.deepEqual(explicit.jsonBody.workOrder.targetHostIds, ['cordoned']);

  await store.upsertHost({ hostId: 'no-pr', controlPlane: { toolchains: { az: '2.81', playwright: true },
    probes: { githubApi: { ok: false } } } });
  const readonly = await dispatch({ candidateHostIds: ['a-idle', 'no-pr'], requiredToolchains: ['az', 'playwright'],
    executionMode: 'readonly', taskType: 'review', independentTask: true, prompt: 'Inspect the existing code.' });
  assert.equal(readonly.status, 201, JSON.stringify(readonly.jsonBody));
  assert.deepEqual(readonly.jsonBody.workOrder.targetHostIds, ['no-pr']);
  assert.deepEqual(readonly.jsonBody.workOrder.configSnapshot.requiredToolchains, ['az', 'playwright']);

  await store.upsertHost({ hostId: 'a-idle', online: false, status: 'offline' });
  const missingTool = await dispatch({ candidateHostIds: ['a-idle', 'cordoned', 'hot'], requiredToolchains: ['az'],
    executionMode: 'readonly', taskType: 'research', independentTask: true, prompt: 'Inspect the existing code.' });
  assert.equal(missingTool.status, 409, JSON.stringify(missingTool.jsonBody));
  assert.equal(missingTool.jsonBody.code, 'NO_QUALIFIED_ROUTING_HOST');
  assert.ok(missingTool.jsonBody.blockingTaintKeys.includes('node.hub/az-required'));
  await store.setHostCordon('no-pr', true, 'maintenance');
  const mixed = await dispatch({ candidateHostIds: ['a-idle', 'no-pr'], requiredToolchains: ['az'],
    executionMode: 'readonly', taskType: 'research', independentTask: true, prompt: 'Inspect the existing code.' });
  assert.equal(mixed.status, 201, JSON.stringify(mixed.jsonBody));
  assert.equal(mixed.jsonBody.workOrder.dependencyState.waitingOn, 'host');
});

test('a late-bound dispatch keeps its executor reservation and honors only the approval it received', { timeout: 5000 }, async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['sm', 'worker']);
  const { handleUpdateWorkOrderDependencies, handleGetWorkOrderFollowup, handleUpsertWorkOrderFollowup,
    handleCancelWorkOrderFollowup } = require('../src/functions/workOrders');
  const { claimEligibleWorkOrdersForHost } = require('../src/lib/workOrderClaim');
  const [source] = await store.listMessages(session.sessionId, 10);
  const headers = { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'sm' };
  await store.upsertHost({ hostId: 'worker', queuedTurnsCount: 1,
    controlPlane: { toolchains: { node: '22.14', git: '2.47' } },
    workspaceTree: [{ workspaceId: 'ws', path: 'C:\\repo', git: {
      repo: 'alice/project', remoteHost: 'github.com', pushHealth: 'ok', canGitPush: true, canCreatePr: true,
    } }],
  });
  await store.saveSuperMasterPolicy('owner', { actionRules: { dispatch_task: 'confirm' } });
  const dispatch = (body) => handleCreateWorkOrder(makeReq({ headers, params: { sessionId: session.sessionId },
    body: { projectRepo: 'alice/project', taskType: 'implementation', prompt: 'Implement a feature',
      acceptanceCriteria: ['Regression tests pass'], superMasterSessionId: session.sessionId,
      sourceMessageId: source.messageId, candidateHostIds: ['worker'], ...body },
  }));
  assert.equal((await dispatch({})).jsonBody.code, 'SUPER_MASTER_POLICY_CONFIRM_REQUIRED');
  assert.equal((await dispatch({ explicitApproval: true, riskActions: ['protected_action'] })).jsonBody.code,
    'HIGH_RISK_APPROVAL_REQUIRED');
  const firstAtCreate = Promise.withResolvers();
  const contenderAtReserve = Promise.withResolvers();
  const mayCommit = Promise.withResolvers();
  const mayReserve = Promise.withResolvers();
  const create = store.createWorkOrder.bind(store);
  const reserve = store.reserveWorkOrderDispatch.bind(store);
  let first = true;
  t.mock.method(store, 'createWorkOrder', async (...args) => {
    if (first) {
      first = false;
      firstAtCreate.resolve();
      await mayCommit.promise;
    }
    return create(...args);
  });
  t.mock.method(store, 'reserveWorkOrderDispatch', async (...args) => {
    if (!first && args[1].startsWith('executor_')) {
      contenderAtReserve.resolve();
      await mayReserve.promise;
    }
    return reserve(...args);
  });
  const queued = dispatch({ explicitApproval: true });
  await firstAtCreate.promise;
  const competing = dispatch({ explicitApproval: true, idempotencyKey: 'different-request' });
  await contenderAtReserve.promise;
  mayCommit.resolve();
  const response = await queued;
  mayReserve.resolve();
  assert.equal(response.status, 201, JSON.stringify(response.jsonBody));
  const order = response.jsonBody.workOrder;
  assert.equal(order.status, 'queued_blocked');
  const request = (body = {}) => makeReq({ headers: { cookie },
    params: { sessionId: session.sessionId, workOrderId: order.workOrderId }, body });
  const replay = await competing;
  assert.equal(replay.jsonBody.code, 'UNIFIED_DELIVERY_EXISTS');
  assert.equal(replay.jsonBody.workOrderId, order.workOrderId);
  assert.equal((await store.listWorkOrders(session.sessionId, 20)).length, 1);
  assert.equal((await handleUpdateWorkOrderDependencies(request({ conflictPaths: ['api'] }))).status, 200);
  assert.equal((await handleUpsertWorkOrderFollowup(request({ precondition: { kind: 'verified' }, nextGoal: 'Review progress' }))).status, 201);
  assert.equal((await handleGetWorkOrderFollowup(request())).status, 200);
  assert.equal((await handleCancelWorkOrderFollowup(request())).status, 200);
  await store.upsertHost({ hostId: 'worker', queuedTurnsCount: 0 });
  await store.saveSuperMasterPolicy('owner', { actionRules: { dispatch_task: 'deny' } });
  assert.equal((await claimEligibleWorkOrdersForHost(store, 'worker')).blockers.dispatch_policy_denied, 1);
  await store.saveSuperMasterPolicy('owner', { actionRules: { dispatch_task: 'confirm' } });
  assert.equal((await claimEligibleWorkOrdersForHost(store, 'worker')).claimed, 1);
  assert.equal((await dispatch({ explicitApproval: true, idempotencyKey: 'after-claim' })).jsonBody.workOrderId, order.workOrderId);

  await store.upsertHost({ hostId: 'worker', queuedTurnsCount: 1 });
  const predecessor = (await dispatch({ explicitApproval: true, independentTask: true, prompt: 'Prepare a distinct delivery',
    followup: { precondition: { kind: 'verified' }, nextGoal: 'Follow up the delivery' } })).jsonBody.workOrder;
  const followupOf = { roomId: session.sessionId, workOrderId: predecessor.workOrderId, followupId: predecessor.followupHook.followupId };
  const successor = await dispatch({ explicitApproval: true, followupOf, prompt: 'Implement the follow-up' });
  assert.equal(successor.status, 201, JSON.stringify(successor.jsonBody));
  assert.deepEqual(successor.jsonBody.workOrder.followupOf, followupOf);
  assert.equal(successor.jsonBody.followupDisposition.status, 'disposed');
  const linked = await dispatch({ explicitApproval: true, followupOf, prompt: 'Implement the linked follow-up again' });
  assert.equal(linked.status, 200);
  assert.equal(linked.jsonBody.workOrder.workOrderId, successor.jsonBody.workOrder.workOrderId);
  const successorRequest = (body = {}) => makeReq({ headers: { cookie },
    params: { sessionId: session.sessionId, workOrderId: successor.jsonBody.workOrder.workOrderId }, body });
  assert.equal((await handleUpsertWorkOrderFollowup(successorRequest({ precondition: { kind: 'verified' }, nextGoal: 'Review follow-up' }))).status, 201);
  const stopped = await handleStopWorkOrder(successorRequest());
  assert.equal(stopped.status, 200);
  assert.ok(stopped.jsonBody.workOrder.stoppedAt);
  const stoppedFollowup = await handleGetWorkOrderFollowup(successorRequest());
  assert.equal(stoppedFollowup.status, 200);
  assert.equal(stoppedFollowup.jsonBody.followup.status, 'cancelled');
  const stoppedReplay = await dispatch({ explicitApproval: true, followupOf, prompt: 'Implement the linked follow-up again' });
  assert.equal(stoppedReplay.status, 200);
  assert.equal(stoppedReplay.jsonBody.workOrder.workOrderId, successor.jsonBody.workOrder.workOrderId);
});

test('capacity edges claim late-bound orders without scanning a steady-state heartbeat', { timeout: 10_000 }, async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['sm', 'reporter', 'dsh', 'copilot']);
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const sessions = require('../src/functions/sessions');
  t.mock.method(sessions, 'runRoomBatchSweepTick', async () => {});
  t.mock.method(sessions, 'runSuperMasterAutomationTick', async () => {});
  const scans = t.mock.method(store, 'listQueuedClaimRefs');
  await store.saveAgentNode({ ...await store.getAgentNode('dsh'), adapterType: 'dsh' });
  const transitions = new Map();
  t.mock.method(console, 'info', (_tag, details) => transitions.get(details?.hostId)?.resolve(details));
  const claimOf = (hostId) => {
    const deferred = Promise.withResolvers();
    transitions.set(hostId, deferred);
    return deferred.promise;
  };
  const headers = (hostId) => ({ authorization: 'Bearer batch1-host-token', 'x-hub-host-id': hostId });
  const team = `mg_${'a'.repeat(32)}`;
  const beat = async (hostId, memoryPct, overrides) => {
    const res = await handleHostHeartbeat(makeReq({ headers: headers(hostId), body: {
      adapterType: hostId === 'dsh' ? 'dsh' : 'copilot-cli',
      machineGroupId: hostId === 'copilot' ? null : team,
      loadSummary: { memoryPct, cpuPct: 10, freshness: 'fresh', ageMs: 0 },
      activeSessionIds: [], activeTurnIds: [], activeTurnsCount: 0, queuedTurnsCount: 0,
      controlPlane: { toolchains: { node: '22.14', git: '2.47' } },
      workspaceTree: [{ workspaceId: 'ws', path: '/test/phase2', git: {
        repo: 'alice/project', remoteHost: 'github.com', pushHealth: 'ok', canGitPush: true, canCreatePr: true,
      } }],
      ...overrides,
    } }));
    assert.equal(res.status, 200);
  };
  const source = (await store.listMessages(session.sessionId, 10))[0];
  const dispatch = async (name, candidateHostIds = ['dsh', 'copilot']) => {
    const res = await handleCreateWorkOrder(makeReq({
      headers: headers('sm'), params: { sessionId: session.sessionId },
      body: { candidateHostIds, projectRepo: 'alice/project', taskType: 'implementation', independentTask: true,
        prompt: `Implement ${name}`, acceptanceCriteria: ['Regression tests pass'],
        superMasterSessionId: session.sessionId, sourceMessageId: source.messageId },
    }));
    assert.equal(res.status, 201, JSON.stringify(res.jsonBody));
    assert.equal(res.jsonBody.workOrder.status, 'queued_blocked');
    assert.deepEqual(res.jsonBody.workOrder.targetHostIds, []);
    return res.jsonBody.workOrder.workOrderId;
  };
  const cordon = (cordoned) => handleHostCordon(makeReq({ headers: { cookie },
    params: { hostId: 'copilot' }, body: { cordoned } }));
  const assertClaim = async (promise, trigger, workOrderId, hostId) => {
    const decision = await promise;
    assert.equal(decision.trigger, trigger);
    assert.equal(decision.claimed, 1, JSON.stringify(decision));
    assert.deepEqual((await store.getWorkOrder(session.sessionId, workOrderId)).targetHostIds, [hostId]);
    assert.ok((await store.listPendingTurns(hostId)).some((turn) => turn.envelope.payload.workOrderId === workOrderId));
  };

  await beat('dsh', 80);
  await beat('copilot', 80);
  await beat('reporter', 90);
  await cordon(true);
  const memory = await dispatch('machine memory recovery');
  const baselineScans = scans.mock.callCount();
  await beat('reporter', 90);
  assert.equal(scans.mock.callCount(), baselineScans);
  const recovered = claimOf('dsh');
  await beat('reporter', 80);
  await assertClaim(recovered, 'heartbeat_recovery', memory, 'dsh');
  const uncordon = await dispatch('uncordon', ['copilot']);
  const uncordoned = claimOf('copilot');
  assert.equal((await cordon(false)).status, 200);
  await assertClaim(uncordoned, 'uncordon', uncordon, 'copilot');
  const uncordonScans = scans.mock.callCount();
  await cordon(false);
  await beat('reporter', 80);
  assert.equal(scans.mock.callCount(), uncordonScans);

  await beat('copilot', 80, { status: 'offline' });
  const reconnect = await dispatch('reconnect', ['copilot']);
  const online = claimOf('copilot');
  await beat('copilot', 80);
  await assertClaim(online, 'host_online', reconnect, 'copilot');

  const githubProbe = (ok) => ({ toolchains: { node: '22.14', git: '2.47' },
    probes: { githubApi: { ok } } });
  await beat('copilot', 80, { controlPlane: githubProbe(false) });
  const auth = await dispatch('GitHub recovery', ['copilot']);
  const authRecovered = claimOf('copilot');
  await beat('copilot', 80, { controlPlane: githubProbe(true) });
  await assertClaim(authRecovered, 'heartbeat_recovery', auth, 'copilot');

  const direct = await store.createSession({ hostId: 'copilot', memberId: 'owner' });
  for (const [status, role, trigger] of [['completed', 'assistant', 'turn.done'], ['failed', 'system', 'turn.error']]) {
    await beat('copilot', 80, { queuedTurnsCount: 1 });
    const queued = await dispatch(status, ['copilot']);
    // The local queue has caught up; the terminal receipt arrives before the next heartbeat.
    await store.upsertHost({ hostId: 'copilot', queuedTurnsCount: 0 });
    await store.updateSession(direct.sessionId, { queueActiveTurns: {
      [`turn_${status}`]: { hostId: 'copilot', createdAt: new Date().toISOString() },
    } });
    const finished = claimOf('copilot');
    const request = () => makeReq({ headers: headers('copilot'), params: { sessionId: direct.sessionId },
      body: { role, status, turnId: `turn_${status}`, content: 'Finished', durationMs: 100 } });
    assert.equal((await handleAppendMessage(request())).status, 201);
    await assertClaim(finished, trigger, queued, 'copilot');
    const count = scans.mock.callCount();
    await handleAppendMessage(request());
    await new Promise(setImmediate);
    assert.equal(scans.mock.callCount(), count);
  }
});

test('strict API gates and explicit workspace selection apply equally to both adapter types', async (t) => {
  for (const adapterType of ['dsh', 'copilot-cli']) {
    await t.test(adapterType, async (t) => {
      const { store, cookie, session } = await createAskFixture(t, ['sm', 'worker']);
      delete process.env.WEB_PUBSUB_CONNECTION_STRING;
      const workspace = (workspaceId, repo, pushHealth) => ({
        workspaceId, title: 'web-agent-hub', path: `C:\\repo\\${workspaceId}`,
        git: { repo, pushHealth, pushHealthReason: 'Configured remote cannot push' },
      });
      store.hosts.get('worker').adapterType = adapterType;
      const tree = [
        workspace('normal', 'alice/web-agent-hub', 'blocked'),
        workspace('managed:hub', 'alice/web-agent-hub', 'ok'),
        workspace('other', 'alice/other', 'ok'),
      ];
      store.hosts.get('worker').workspaceTree = tree;
      const room = await store.createSession({
        sessionId: 'strict_room', memberId: 'owner', kind: 'room', hostId: 'room',
        participants: ['worker'], leadHostId: 'worker', projectRepo: { repo: 'alice/web-agent-hub' },
      });
      const [source] = await store.listMessages(session.sessionId, 10);
      const hostHeaders = { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'sm' };
      let sequence = 0;
      const dispatch = (extra = {}, ownerSession = session, headers = { cookie }) => handleCreateWorkOrder(makeReq({
        headers, params: { sessionId: ownerSession.sessionId },
        body: {
          targetHostId: 'worker', projectRepo: 'alice/web-agent-hub', workspaceId: 'managed:hub',
          prompt: 'Implement the fix', taskType: 'implementation', executionMode: 'autopilot',
          acceptanceCriteria: ['Regression tests pass'], dispatchKey: `strict-${sequence++}`,
          superMasterSessionId: session.sessionId, sourceMessageId: source.messageId, ...extra,
        },
      }));
      const before = store.sessions.size;
      const missing = await dispatch({ acceptanceCriteria: [' ', 'abc'] });
      assert.equal(missing.status, 400);
      assert.equal(missing.jsonBody.code, 'STRICT_DELEGATION_DOD_REQUIRED');
      const blocked = await dispatch({ workspaceId: 'normal' }, room, hostHeaders);
      assert.equal(blocked.status, 409);
      assert.equal(blocked.jsonBody.code, 'TARGET_WORKSPACE_PUSH_BLOCKED');
      assert.equal(blocked.jsonBody.pushHealthReason, tree[0].git.pushHealthReason);
      assert.equal(store.sessions.size, before, 'Rejected requests must not create execution sessions');
      assert.equal((await store.listWorkOrders(session.sessionId, 50)).length, 0);
      assert.equal((await store.listWorkOrders(room.sessionId, 50)).length, 0);
      const ambiguous = await dispatch({ workspaceId: '' });
      assert.equal(ambiguous.jsonBody.code, 'NO_MATCHING_WORKSPACE');
      for (const workspaceId of ['other', 'not-on-this-host']) {
        assert.equal((await dispatch({ workspaceId })).jsonBody.code, 'NO_MATCHING_WORKSPACE');
      }
      const exact = await dispatch();
      assert.equal(exact.status, 201);
      assert.equal(exact.jsonBody.workOrder.configSnapshot.nodes.worker.workspaceId, 'managed:hub');
      assert.equal(exact.jsonBody.workOrder.configSnapshot.nodes.worker.matchedGit.pushHealth, 'ok');
      for (const activeTurnsCount of [4, 8, 16]) {
        await store.upsertHost({ hostId: 'worker', activeTurnsCount });
        const result = await dispatch();
        assert.equal(result.status, 201, `${adapterType} with ${activeTurnsCount} active turns`);
        assert.deepEqual(result.jsonBody.workOrder.targetHostIds, ['worker']);
      }
      for (const taskType of ['research', 'review']) {
        assert.equal((await dispatch({ taskType, executionMode: 'readonly', workspaceId: 'normal', acceptanceCriteria: [] })).status, 201);
      }
      for (const pushHealth of ['warning', null]) {
        tree[1].git.pushHealth = pushHealth;
        assert.equal((await dispatch()).status, 201);
      }
      await store.saveSuperMasterPolicy('owner', { delegationMode: 'prefer_delegate' });
      assert.equal((await dispatch({ workspaceId: 'normal', acceptanceCriteria: [] })).status, 201);
      await store.saveSuperMasterPolicy('owner', { delegationMode: 'strict', verificationMode: 'strict' });
      const ordinary = await dispatch({ acceptanceCriteria: [], workspaceId: 'normal' }, room);
      assert.equal(ordinary.status, 201, 'Ordinary member room dispatch is not a Super Master dispatch');
      const delegated = await dispatch({}, room, hostHeaders);
      assert.equal(delegated.status, 201);

      const evidence = 'Verified commit abc1234 against acceptance criteria; regression tests PASSED.';
      const verify = (order, extra = {}, ownerSession = session, headers = { cookie }) => handleVerifyWorkOrder(makeReq({
        headers, params: { sessionId: ownerSession.sessionId, workOrderId: order.workOrderId },
        body: {
          verdict: 'verified', evidence, superMasterSessionId: session.sessionId,
          sourceMessageId: source.messageId, ...extra,
        },
      }));
      await store.mutateWorkOrder(room.sessionId, ordinary.jsonBody.workOrder.workOrderId, () => ({ patch: { status: 'completed' } }));
      assert.equal((await verify(ordinary.jsonBody.workOrder, { evidence: 'ok' }, room, hostHeaders)).status, 200,
        'Super Master authentication must not make an ordinary room order strict');
      const order = exact.jsonBody.workOrder;
      for (const status of ['blocked', 'running', 'failed', 'stopped', 'queued']) {
        await store.mutateWorkOrder(session.sessionId, order.workOrderId, () => ({ patch: { status } }));
        const snapshot = await store.getWorkOrder(session.sessionId, order.workOrderId);
        const result = await verify(order);
        assert.equal(result.status, 409, status);
        assert.equal(result.jsonBody.code, 'STRICT_VERIFICATION_STATUS_NOT_COMPLETED');
        assert.deepEqual(await store.getWorkOrder(session.sessionId, order.workOrderId), snapshot);
      }
      await store.mutateWorkOrder(session.sessionId, order.workOrderId, () => ({ patch: { status: 'completed' } }));
      for (const evidence of ['已完成', '验收通过', 'looks good', 'A long but unverifiable description of how everything has been finished']) {
        const snapshot = await store.getWorkOrder(session.sessionId, order.workOrderId);
        const result = await verify(order, { evidence });
        assert.equal(result.status, 400);
        assert.equal(result.jsonBody.code, 'STRICT_VERIFICATION_EVIDENCE_INSUFFICIENT');
        assert.deepEqual(await store.getWorkOrder(session.sessionId, order.workOrderId), snapshot);
      }
      for (const anchor of ['commit abc1234', 'PR #123', 'tests PASSED 25/25', 'https://ci.example.test/run/123']) {
        assert.equal((await verify(order, { evidence: `Verified acceptance criteria with recorded evidence: ${anchor}` })).status, 200);
      }
      await store.mutateWorkOrder(session.sessionId, order.workOrderId, () => ({ patch: { status: 'blocked' } }));
      for (const verdict of ['rejected', 'escalated']) {
        assert.equal((await verify(order, { verdict, evidence: '需人工处理', blockerCategory: 'l3_human_approval' })).status, 200);
      }
      await store.saveSuperMasterPolicy('owner', { verificationMode: 'light' });
      assert.equal((await verify(order, { evidence: 'ok' })).status, 200);
      await store.saveSuperMasterPolicy('owner', { verificationMode: 'strict' });
      const delegatedOrder = delegated.jsonBody.workOrder;
      assert.equal((await verify(delegatedOrder, {}, room)).status, 409, 'Room-owned SM orders remain strict for member-auth callers');
      await store.mutateWorkOrder(room.sessionId, delegatedOrder.workOrderId, () => ({ patch: { status: 'completed' } }));
      assert.equal((await verify(delegatedOrder, {}, room, hostHeaders)).status, 200);

      const originalMutate = store.mutateWorkOrder.bind(store);
      t.mock.method(store, 'mutateWorkOrder', async (roomId, workOrderId, mutator, options) => {
        return originalMutate(roomId, workOrderId, (latest) => mutator({ ...latest, status: 'running' }), options);
      });
      assert.equal((await verify(delegatedOrder, {}, room)).jsonBody.code, 'STRICT_VERIFICATION_STATUS_NOT_COMPLETED',
        'The gate must inspect the latest atomic snapshot, not the earlier read');
    });
  }
});

test('strict escalation gate requires genuine human blockers and explicit self-heal investigation evidence', () => {
  const input = {
    policy: { verificationMode: 'strict' }, workOrder: { status: 'blocked', ownerKind: 'super_master' },
    verdict: 'escalated', evidence: 'Need human help',
  };
  for (const blockerCategory of [undefined, '', 'sdk_missing', 'all_done', {}, ['interactive_auth']]) {
    const result = evaluateStrictVerificationGate({ ...input, blockerCategory });
    assert.equal(result.status, 400);
    assert.equal(result.code, 'ESCALATION_CATEGORY_REQUIRED');
  }
  for (const blockerCategory of ESCALATION_BLOCKER_CATEGORIES.filter((category) => category !== 'self_heal_exhausted')) {
    assert.equal(evaluateStrictVerificationGate({ ...input, blockerCategory }).allowed, true);
  }
  const online = evaluateStrictVerificationGate({
    ...input, blockerCategory: 'host_offline_unreachable',
    targetNodeSnapshots: [{ hostId: 'target', displayName: 'Target worker', online: true }],
  });
  assert.equal(online.status, 409);
  assert.equal(online.code, 'ESCALATION_PREMATURE_HOST_ONLINE');
  assert.match(online.error, /Target worker.*在线/);
  for (const online of [false, null, undefined]) {
    assert.equal(evaluateStrictVerificationGate({
      ...input, blockerCategory: 'host_offline_unreachable', targetNodeSnapshots: [{ online }],
    }).allowed, true);
  }
  const exhausted = { ...input, blockerCategory: 'self_heal_exhausted' };
  for (const extra of [{}, { checkedControlPlanes: ['directory'] }, { whyNotSelfHealable: 'No repair path' },
    { checkedControlPlanes: [' ', {}], whyNotSelfHealable: 'No repair path' },
    { checkedControlPlanes: ['source'], whyNotSelfHealable: ' ' },
    { evidence: 'A very long claim without any root cause investigation or attempted remediation evidence.' },
    { evidence: 'blockerCategory: self_heal_exhausted;rootCause:;selfHealAttempt:;' },
    { evidence: 'blockerCategory: self_heal_exhausted\nrootCause:\nselfHealAttempt: A repair was attempted.' },
    { evidence: 'blockerCategory: self_heal_exhausted;rootCause: Source checked.;selfHealAttempt:   ;' },
    { evidence: 'blockerCategory: self_heal_exhausted;rootCause: "";selfHealAttempt: "";' }]) {
    assert.equal(evaluateStrictVerificationGate({ ...exhausted, ...extra }).code, 'ESCALATION_SELF_HEAL_EVIDENCE_REQUIRED');
  }
  assert.equal(evaluateStrictVerificationGate({
    ...exhausted, checkedControlPlanes: ['directory', 'source', 'http-release'],
    whyNotSelfHealable: 'The repair was released but delivery is denied by the existing host policy.',
  }).allowed, true);
  const short = 'rootCause:x;selfHealAttempt:y';
  const evidence29 = short + 'x'.repeat(29 - short.length);
  assert.equal(evaluateStrictVerificationGate({ ...exhausted, evidence: evidence29 }).allowed, false);
  assert.equal(evaluateStrictVerificationGate({ ...exhausted, evidence: evidence29 + 'x' }).allowed, true);
  assert.equal(evaluateStrictVerificationGate({
    ...exhausted, evidence: '根因：源码确认更新源被现有宿主策略拒绝；自愈尝试：已发版并派发修复单，控制面返回明确策略拒绝，无法在原权限内继续。',
  }).allowed, true);
  for (const verdict of ['rejected', 'verified']) {
    const result = evaluateStrictVerificationGate({ ...input, verdict });
    assert.equal(result.code, verdict === 'verified' ? 'STRICT_VERIFICATION_STATUS_NOT_COMPLETED' : undefined);
  }
  assert.equal(evaluateStrictVerificationGate({ ...input, policy: { verificationMode: 'light' } }).allowed, true);
  assert.equal(evaluateStrictVerificationGate({ ...input, workOrder: { ownerKind: 'room' } }).allowed, true);
  assert.equal(evaluateStrictVerificationGate({
    ...input, workOrder: { ownerKind: 'room' }, isSuperMasterCaller: true,
  }).code, 'ESCALATION_CATEGORY_REQUIRED');
  const legacy = normalizeEscalationMeta({
    evidence: 'blockerCategory: self_heal_exhausted\ncheckedControlPlanes: ["directory", "source"]\nwhyNotSelfHealable: Policy denies remote remediation.',
  });
  assert.deepEqual(legacy, {
    blockerCategory: 'self_heal_exhausted', checkedControlPlanes: ['directory', 'source'],
    whyNotSelfHealable: 'Policy denies remote remediation.',
  });
  assert.equal(evaluateStrictVerificationGate({ ...input, ...legacy }).allowed, true);
  assert.equal(evaluateStrictVerificationGate({
    ...input, blockerCategory: 'invalid', evidence: 'blockerCategory: interactive_auth',
  }).code, 'ESCALATION_CATEGORY_REQUIRED', 'Invalid explicit metadata must not be overridden by evidence markers');
  const bounded = normalizeEscalationMeta({
    blockerCategory: ' INTERACTIVE_AUTH ', checkedControlPlanes: ['source', 'source', null, ...Array.from({ length: 10 }, (_, i) => `${i}${'x'.repeat(100)}`)],
    whyNotSelfHealable: '中'.repeat(1000),
  });
  assert.equal(bounded.blockerCategory, 'interactive_auth');
  assert.equal(bounded.checkedControlPlanes.length, 8);
  assert.ok(bounded.checkedControlPlanes.every((value) => value.length <= 80));
  assert.equal(bounded.whyNotSelfHealable.length, 600);
  const prompt = buildSuperMasterSystemPrompt();
  assert.match(prompt, /\[根因自查与防伪升级硬纪律\]/);
  assert.match(prompt, /controlPlane/);
  assert.match(prompt, /两次 rejected.*自动熔断/);
});

test('escalation API enforces repository-wide liveness, bounded metadata and internal circuit breaking on both adapters', async (t) => {
  for (const adapterType of ['dsh', 'copilot-cli']) {
    await t.test(adapterType, async (t) => {
      const { store, cookie, session } = await createAskFixture(t, ['sm', 'worker']);
      delete process.env.WEB_PUBSUB_CONNECTION_STRING;
      store.hosts.get('worker').adapterType = adapterType;
      const projectRepo = { repo: 'cloga/web-agent-hub' };
      const workspaceTree = [{ workspaceId: 'repo', path: 'C:\\repo', git: projectRepo }];
      await store.upsertHost({ hostId: 'worker', workspaceTree });
      store.hosts.get('worker').lastSeenAt = '2000-01-01T00:00:00Z';
      await store.upsertHost({ hostId: 'sm', workspaceTree });
      const [source] = await store.listMessages(session.sessionId, 10);
      const order = await store.createWorkOrder(session.sessionId, {
        workOrderId: 'escalation_order', status: 'blocked', ownerKind: 'super_master',
        dispatchedBySuperMasterSessionId: session.sessionId,
        targetHostIds: ['worker'], nodes: { worker: { hostId: 'worker', status: 'blocked' } },
        configSnapshot: { projectRepo },
      });
      const hostHeaders = { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'sm' };
      const verify = (extra = {}, owner = session, workOrder = order, headers = hostHeaders) => handleVerifyWorkOrder(makeReq({
        headers, params: { sessionId: owner.sessionId, workOrderId: workOrder.workOrderId },
        body: {
          superMasterSessionId: session.sessionId, sourceMessageId: source.messageId,
          verdict: 'escalated', evidence: 'Need human input', ...extra,
        },
      }));
      const downgrade = async (extra) => {
        const result = await verify(extra);
        assert.equal(result.status, 200);
        assert.equal(result.jsonBody.verdict, 'needs_lead_triage');
        assert.equal(result.jsonBody.downgradedFromEscalated, true);
        assert.equal(result.jsonBody.workOrder.verificationAlertPending, false);
        assert.equal(result.jsonBody.workOrder.triageAttempts, 1);
        assert.ok(result.jsonBody.triageReason);
      };
      for (const blockerCategory of [undefined, 'not_a_human_blocker']) {
        await downgrade({ blockerCategory });
      }
      await downgrade({
        blockerCategory: 'host_offline_unreachable', targetHostIds: ['spoofed-offline-host'],
      });
      for (const extra of [{}, { checkedControlPlanes: ['source'] }, { whyNotSelfHealable: 'Cannot repair' }]) {
        await downgrade({ blockerCategory: 'self_heal_exhausted', ...extra });
      }
      await downgrade({
        evidence: 'blockerCategory: self_heal_exhausted;rootCause:;selfHealAttempt:;',
      });
      for (const blockerCategory of ['self_heal_exhausted', 'autonomy_budget_exhausted']) {
        await downgrade({
          blockerCategory, checkedControlPlanes: ['source', 'directory'],
          whyNotSelfHealable: 'The only alternate node did not have an authorized workspace during the investigation.',
        });
      }
      await downgrade({
        evidence: 'blockerCategory: self_heal_exhausted\ncheckedControlPlanes: directory, source, release\nwhyNotSelfHealable: Remote repair was attempted but denied by the current host policy.',
      });
      await downgrade({
        evidence: 'blockerCategory: self_heal_exhausted\nrootCause: Source inspection confirms the updater is blocked by host policy.\nselfHealAttempt: Published fix and dispatched user-mode remediation; policy still denies delivery.',
      });
      store.hosts.get('sm').lastSeenAt = '2000-01-01T00:00:00Z';
      assert.equal((await verify({ blockerCategory: 'host_offline_unreachable' })).jsonBody.workOrder.escalationTier, 'needs_human_decision');
      for (const blockerCategory of ['interactive_auth', 'new_secret_or_credential', 'l3_human_approval',
        'cost_or_cloud_resource', 'product_or_safety_policy']) {
        if (blockerCategory === 'l3_human_approval') {
          await store.mutateWorkOrder(session.sessionId, order.workOrderId, (latest) => ({
            patch: { configSnapshot: { ...latest.configSnapshot, detectedHighRiskActions: ['production_deploy'] } },
          }));
        }
        const result = await verify({
          blockerCategory, checkedControlPlanes: ['provider policy'],
          whyNotSelfHealable: 'The provider requires the owner to authorize this change.',
        });
        assert.equal(result.status, 200);
        assert.equal(result.jsonBody.workOrder.escalationMeta.blockerCategory, blockerCategory);
      }
      await store.mutateWorkOrder(session.sessionId, order.workOrderId, () => ({
        patch: { verificationAttempts: 0, verificationRunId: 'new-run', escalationTier: '' },
      }));
      const firstReject = await verify({ verdict: 'rejected', evidence: '仍需返工' });
      const secondReject = await verify({ verdict: 'rejected', evidence: '重复缺口' });
      assert.equal(firstReject.status, 200);
      assert.equal(firstReject.jsonBody.verdict, 'rejected');
      assert.equal(secondReject.status, 200);
      assert.equal(secondReject.jsonBody.verdict, 'needs_lead_triage');
      assert.equal(secondReject.jsonBody.escalatedByCircuitBreaker, true);
      assert.equal(secondReject.jsonBody.workOrder.escalationMeta, null, 'Automatic escalation must not reuse stale human-blocker metadata');
      await store.saveSuperMasterPolicy('owner', { verificationMode: 'light' });
      assert.equal((await verify()).status, 200);
      assert.equal((await verify({ blockerCategory: 'host_offline_unreachable' })).status, 200);
      await store.saveSuperMasterPolicy('owner', { verificationMode: 'strict' });
      const room = await store.createSession({
        sessionId: 'escalation_room', kind: 'room', memberId: 'owner', hostId: 'room', participants: ['worker'],
      });
      const ordinary = await store.createWorkOrder(room.sessionId, { workOrderId: 'ordinary', ownerKind: 'room', status: 'blocked' });
      assert.equal((await verify({}, room, ordinary, { cookie })).status, 200);
      const ownerless = await verify({}, room, ordinary);
      assert.equal(ownerless.jsonBody.verdict, 'lead_triage_incomplete');
      assert.equal(ownerless.jsonBody.workOrder.verificationAlertPending, false);
      const delegated = await store.createWorkOrder(room.sessionId, {
        workOrderId: 'delegated', ownerKind: 'room', status: 'blocked', dispatchedBySuperMasterSessionId: session.sessionId, targetHostIds: ['worker'],
      });
      assert.equal((await verify({}, room, delegated, { cookie })).jsonBody.verdict, 'needs_lead_triage');
    });
  }
});

test('directory reports counts without limits and Super Master placement accepts 4, 8 and 16 active turns', async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['four', 'eight', 'sixteen', 'no-sdk']);
  const cases = [
    ['four', 4, 4], ['eight', 8, 32], ['sixteen', 16, 32], ['no-sdk', null, 4],
  ];
  for (const [hostId, activeTurnsCount, maxRecommendedConcurrency] of cases) {
    await store.upsertHost({
      hostId, adapterType: 'copilot-cli', activeTurnsCount, maxRecommendedConcurrency,
      ...(hostId === 'no-sdk' ? { busy: true, controlPlane: { sdkAvailable: false } } : {}),
    });
  }
  const result = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(result.status, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(result.jsonBody), 'utf8') <= 25000);
  for (const [hostId, active] of cases) {
    const card = result.jsonBody.agents.find((agent) => agent.hostId === hostId);
    assert.equal(card.activeTurnsCount, active);
    assert.equal(card.busy, active === null || active > 0);
    for (const field of ['maxRecommendedConcurrency', 'maxConcurrency', 'loadState']) {
      assert.equal(Object.hasOwn(card, field), false, field);
    }
  }
  await store.deleteSession(session.sessionId);
  for (const [hostId, active] of cases.slice(0, 3)) {
    const created = await handleCreateSession(makeReq({
      headers: { cookie }, body: { isSuperMaster: true, title: `${active} active turns` },
    }));
    assert.equal(created.status, 201);
    assert.equal(created.jsonBody.session.hostId, hostId);
    await store.deleteSession(created.jsonBody.session.sessionId);
    await store.deleteHost(hostId);
  }
});

test('Super Master directory exposes bounded, non-secret Hub readiness in both views', async (t) => {
  const { store, cookie } = await createAskFixture(t, ['sm']);
  const { METAMONITOR_STATE_KEY } = require('../src/lib/factoryMetamonitor');
  process.env.HUB_GITHUB_PREMERGE_READ_REPO = ' Example/First, example/SECOND, example/first, invalid ';
  process.env.HUB_GITHUB_PREMERGE_READ_TOKEN = 'sample-private-read-token';
  await store.saveProtocolProbe(METAMONITOR_STATE_KEY, undefined, {
    lastCheckedAt: new Date().toISOString(), alerts: { active: [{ reason: 'internal alert detail' }] },
  });
  for (const view of ['', '?view=ledger']) {
    const response = await handleSuperMasterDirectory(makeReq({
      headers: { cookie }, url: `http://localhost/api/super-master/directory${view}`,
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(response.jsonBody.hubControlPlane, {
      premergeRepoConfigured: true, githubReadTokenConfigured: true, configuredPremergeRepoCount: 2,
      configuredPremergeRepos: ['example/first', 'example/second'], factoryHealthAlertCount: 1,
    });
    assert.doesNotMatch(JSON.stringify(response.jsonBody), /sample-private-read-token|internal alert detail/);
    assert.ok(toolBytes(response.jsonBody) < 16000);
  }
});

test('directory controlPlane uses server-derived capabilities and allowlisted heartbeat telemetry for both adapters', async (t) => {
  const { store, cookie } = await createAskFixture(t, ['worker-dsh', 'worker-copilot', 'legacy', 'other']);
  const directory = () => handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  for (const [hostId, adapterType] of [['worker-dsh', 'dsh'], ['worker-copilot', 'copilot-cli']]) {
    const node = await store.getAgentNode(hostId);
    await store.saveAgentNode({ ...node, adapterType });
    const response = await handleHostHeartbeat(makeReq({
      headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': hostId },
      body: {
        adapterType, version: '0.1.0',
        controlPlane: {
          runtimeMode: 'http-release', autoUpdateEnabled: false, sdkStatus: 'available',
          skillBudget: { totalSkills: 4, totalChars: 20000, budgetChars: 15000, exceeded: true, descriptions: ['must not persist'] },
          toolchains: { node: '22.14', git: '2.47', python: null, gh: 'auth:alice', az: '2.67', path: 'must not persist', token: 'must not persist' },
          privatePath: 'must not persist', canDispatchSelfHeal: false, updateAvailable: false,
        },
      },
    }));
    assert.equal(response.status, 200);
    const expected = {
      runtimeMode: 'http-release', autoUpdateEnabled: false, sdkStatus: 'available',
      skillBudget: { totalSkills: 4, totalChars: 20000, budgetChars: 15000, exceeded: true },
      toolchains: { node: '22.14', git: '2.47', python: null, gh: 'auth:alice', az: '2.67' },
      ghPrOwners: ['alice'], canCreatePr: true,
    };
    assert.deepEqual(response.jsonBody.host.controlPlane, expected);
    assert.equal((await store.getHost(hostId)).fleetUpdateVeto, true);
    const result = await directory();
    assert.equal(result.status, 200);
    const card = result.jsonBody.agents.find((agent) => agent.hostId === hostId);
    assert.equal(card.sdkAvailable, true);
    assert.equal(card.readonlyCapable, adapterType === 'copilot-cli');
    assert.deepEqual(card.controlPlane, {
      autoUpdateCapable: true, canDispatchSelfHeal: true, runningVersion: '0.1.0',
      recommendedVersion: RECOMMENDED_ADAPTER_VERSIONS[adapterType], updateAvailable: true, ...expected,
      toolchains: { ...expected.toolchains, az: null },
    });
    assert.ok(Buffer.byteLength(JSON.stringify(card.controlPlane)) < 500);
    await handleHostHeartbeat(makeReq({
      headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': hostId },
      body: { adapterType, version: '0.1.0', controlPlane: { runtimeMode: 'http-release' } },
    }));
    assert.equal((await store.getHost(hostId)).fleetUpdateVeto, true, 'An observation without updater policy cannot drop a veto');
    store.hosts.get(hostId).lastSeenAt = '2000-01-01T00:00:00Z';
    const offline = (await directory()).jsonBody.agents.find((agent) => agent.hostId === hostId);
    assert.equal(offline.controlPlane.canDispatchSelfHeal, false);
  }
  const otherNode = await store.getAgentNode('other');
  await store.saveAgentNode({ ...otherNode, adapterType: 'custom' });
  const result = await directory();
  const legacy = result.jsonBody.agents.find((agent) => agent.hostId === 'legacy');
  assert.equal(legacy.controlPlane.autoUpdateCapable, true);
  assert.ok(!Object.hasOwn(legacy.controlPlane, 'runtimeMode'));
  assert.ok(!Object.hasOwn(legacy.controlPlane, 'autoUpdateEnabled'));
  assert.ok(!Object.hasOwn(legacy.controlPlane, 'skillBudget'));
  assert.equal(result.jsonBody.agents.find((agent) => agent.hostId === 'other').controlPlane.autoUpdateCapable, false);
  const malformed = await handleHostHeartbeat(makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'worker-copilot' },
    body: { controlPlane: {
      runtimeMode: 'untrusted-mode', autoUpdateEnabled: 'yes', sdkStatus: '中'.repeat(1000),
      skillBudget: { totalSkills: -1, totalChars: 12, budgetChars: 10, exceeded: 'yes' },
      nested: { secret: 'must not persist' },
    } },
  }));
  assert.deepEqual(malformed.jsonBody.host.controlPlane, { sdkStatus: '中'.repeat(40) });
  store.hosts.get('legacy').controlPlane = {
    runtimeMode: 'local-checkout', canDispatchSelfHeal: false, privateData: 'must not appear',
    skillBudget: { totalSkills: 1, totalChars: 1, budgetChars: 15000, exceeded: false, nested: 'must not appear' },
  };
  const final = await directory();
  assert.equal(final.status, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(final.jsonBody)) < 25000);
  assert.ok(!JSON.stringify(final.jsonBody).includes('must not appear'));
  assert.equal(final.jsonBody.agents.find((agent) => agent.hostId === 'legacy').controlPlane.canDispatchSelfHeal, true);
});

test('heartbeat preserves only a boolean Git workspace marker when inspection metadata is absent', async (t) => {
  const { store } = await createAskFixture(t, ['worker']);
  const response = await handleHostHeartbeat(makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'worker' },
    body: {
      controlPlane: { toolchains: { git: null } },
      workspaceTree: [
        { workspaceId: 'local-worktree', gitWorkspace: true },
        { workspaceId: 'plain', gitWorkspace: 'true' },
      ],
    },
  }));
  assert.equal(response.status, 200);
  const host = await store.getHost('worker');
  assert.equal(host.controlPlane.toolchains.git, null);
  assert.deepEqual(host.workspaceTree.map(({ workspaceId, git, gitWorkspace }) => [workspaceId, git, gitWorkspace]),
    [['local-worktree', undefined, true], ['plain', undefined, undefined]]);
});

test('heartbeat tracks update lag until version convergence on both adapters', async (t) => {
  const { store, cookie } = await createAskFixture(t, ['dsh-node', 'copilot-node']);
  const started = Date.now();
  const dayMs = 86_400_000;
  t.mock.timers.enable({ apis: ['Date'], now: started });
  const entries = [['dsh-node', 'dsh'], ['copilot-node', 'copilot-cli']];
  const heartbeat = async (versionFor) => {
    for (const [hostId, adapterType] of entries) {
      const response = await handleHostHeartbeat(makeReq({
        headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': hostId },
        body: { adapterType, version: versionFor(adapterType), updateAvailableSince: '2000-01-01T00:00:00Z' },
      }));
      assert.equal(response.status, 200);
    }
  };
  for (const [hostId, adapterType] of entries) {
    await store.saveAgentNode({ ...await store.getAgentNode(hostId), adapterType });
  }
  const cards = async () => {
    const response = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
    assert.equal(response.status, 200);
    return response.jsonBody.agents.filter((agent) => entries.some(([id]) => agent.hostId === id));
  };
  await heartbeat(() => '0.1.0');
  t.mock.timers.tick(dayMs - 1);
  await heartbeat(() => '0.1.0');
  for (const card of await cards()) {
    assert.equal(card.updateAvailableSince, new Date(started).toISOString());
    assert.equal(card.updateStale, false);
  }
  t.mock.timers.tick(1);
  for (const card of await cards()) {
    assert.equal(card.updateAvailable, true);
    assert.equal(card.updateLagHours, 24);
    assert.equal(card.updateStale, false);
  }
  t.mock.timers.tick(1);
  for (const card of await cards()) {
    assert.ok(card.updateLagHours > 24);
    assert.equal(card.updateStale, true);
  }
  await heartbeat((type) => RECOMMENDED_ADAPTER_VERSIONS[type]);
  for (const card of await cards()) {
    assert.equal(card.updateAvailable, false);
    assert.equal(card.updateAvailableSince, null);
    assert.equal(card.updateLagHours, null);
    assert.equal(card.updateStale, false);
    assert.equal((await store.getHost(card.hostId)).updateAvailableSince, null);
  }
  t.mock.timers.tick(1);
  await heartbeat(() => '0.1.0');
  for (const card of await cards()) assert.equal(card.updateAvailableSince, new Date(started + dayMs + 2).toISOString());
});

test('host telemetry survives directory compaction without exposing private hosts or machine data', async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['dsh-node', 'copilot-node', 'legacy', 'malformed', 'private-node']);
  const opaque = 'mg_' + 'ad'.repeat(16);
  const unknown = { cpuPct: 'unknown', memoryPct: 'unknown', diskFreePct: null, diskFreeGb: null,
    orphanWorktreesCount: null, freshness: 'unknown' };
  const fresh = { cpuPct: 0, memoryPct: 70, diskFreePct: 4, diskFreeGb: 8, orphanWorktreesCount: 5, freshness: 'fresh' };
  const sentinels = ['private-machine-name', 'private-os-user', '/fixtures/private/machine-id', '00:11:22:33:44:55', 'private-token'];
  const heartbeat = (hostId, body) => handleHostHeartbeat(makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': hostId },
    body,
  }));
  for (const [hostId, adapterType, queuedTurnsCount] of [
    ['dsh-node', 'dsh', 0], ['copilot-node', 'copilot-cli', 2], ['private-node', 'copilot-cli', 13],
  ]) {
    const node = await store.getAgentNode(hostId);
    await store.saveAgentNode({
      ...node, adapterType, allowedMembers: hostId === 'private-node' ? ['owner'] : ['owner', 'kid'],
    });
    const res = await heartbeat(hostId, {
      adapterType, queuedTurnsCount, machineGroupId: opaque,
      loadSummary: { ...fresh, ageMs: 100, raw: sentinels },
      machine: sentinels[0],
    });
    assert.equal(res.status, 200);
    const saved = await store.getHost(hostId);
    assert.equal(saved.machineGroupId, opaque);
    assert.equal(saved.queuedTurnsCount, queuedTurnsCount);
    assert.deepEqual(Object.keys(saved.loadSummary).sort(),
      ['cpuPct', 'diskFreeGb', 'diskFreePct', 'memoryPct', 'orphanWorktreesCount', 'sampledAtMs']);
  }
  const invalid = await heartbeat('malformed', {
    queuedTurnsCount: '0', machineGroupId: sentinels[2],
    loadSummary: { cpuPct: sentinels[1], memoryPct: 99, freshness: 'fresh', ageMs: 0, token: sentinels[4] },
  });
  assert.equal(invalid.status, 200);
  assert.equal((await store.getHost('malformed')).machineGroupId, null);

  const directory = (headers = { cookie }) => handleSuperMasterDirectory(makeReq({ headers }));
  const assertCards = (response) => {
    assert.equal(response.status, 200);
    const cards = new Map(response.jsonBody.agents.map((agent) => [agent.hostId, agent]));
    for (const [id, queue] of [['dsh-node', 0], ['copilot-node', 2]]) {
      assert.equal(cards.get(id).machineGroupId, opaque);
      assert.equal(cards.get(id).queuedTurnsCount, queue);
      assert.deepEqual(cards.get(id).loadSummary, fresh);
      assert.equal(cards.get(id).resourcePressure, 'disk_low');
    }
    for (const id of ['legacy', 'malformed']) {
      assert.equal(cards.get(id).machineGroupId, undefined);
      assert.equal(cards.get(id).queuedTurnsCount, null);
      assert.deepEqual(cards.get(id).loadSummary, unknown);
    }
    const serialized = JSON.stringify(response.jsonBody);
    for (const sentinel of sentinels) assert.ok(!serialized.includes(sentinel), `leaked ${sentinel}`);
    assert.ok(toolBytes(response.jsonBody) < 16000);
  };
  const normal = await directory();
  assertCards(normal);
  assert.equal(normal.jsonBody.agentCapabilitiesCompacted, undefined);
  assert.equal((await directory({})).status, 401);
  const restricted = await directory({ cookie: makeAuthCookie('kid') });
  assert.equal(restricted.status, 200);
  assert.deepEqual(restricted.jsonBody.agents.map((agent) => agent.hostId), ['dsh-node', 'copilot-node']);
  await store.createWorkOrder(session.sessionId, {
    workOrderId: 'telemetry_live', status: 'running', targetHostIds: ['dsh-node'], ownerKind: 'super_master',
  });
  for (let i = 0; i < 14; i++) {
    await store.upsertHost({
      hostId: `node-${i}`, adapterType: i % 2 ? 'dsh' : 'copilot-cli',
      machineGroupId: `mg_${i.toString(16).padStart(32, 'f')}`, queuedTurnsCount: i,
      loadSummary: { cpuPct: 30, memoryPct: 70, sampledAtMs: Date.now() },
      workspaceTree: [{
        workspaceId: 'project', path: `/fixtures/${'项目目录/'.repeat(55)}${i}`, git: { repo: 'example/project' },
      }],
    });
    await store.saveAgentNode({ agentId: `node-${i}`, allowedMembers: ['owner', 'kid'] });
  }
  const compact = await directory();
  assertCards(compact);
  assert.equal(compact.jsonBody.agentCapabilitiesCompacted, true);
  assert.ok(compact.jsonBody.activeWorkOrders.some((order) => order.workOrderId === 'telemetry_live'));
  const restrictedCompact = await directory({ cookie: makeAuthCookie('kid') });
  assert.equal(restrictedCompact.status, 200);
  assert.equal(restrictedCompact.jsonBody.agentCapabilitiesCompacted, true);
  assert.equal(restrictedCompact.jsonBody.agents.length, 16);
  assert.equal(restrictedCompact.jsonBody.agents[0].hostId, 'node-0');
  assert.ok(!JSON.stringify(restrictedCompact.jsonBody).includes('private-node'));
  t.diagnostic(`19-node compact directory: ${toolBytes(compact.jsonBody)} UTF-8 bytes including tool envelope`);
  const host = await store.getHost('dsh-node');
  host.loadSummary.sampledAtMs = Date.now() - 60_001;
  assert.deepEqual((await directory()).jsonBody.agents.find((agent) => agent.hostId === 'dsh-node').loadSummary, unknown);
  assert.equal((await heartbeat('copilot-node', {})).status, 200);
  const legacy = (await directory()).jsonBody.agents.find((agent) => agent.hostId === 'copilot-node');
  assert.equal(legacy.queuedTurnsCount, null);
  assert.equal(legacy.machineGroupId, undefined);
  assert.deepEqual(legacy.loadSummary, unknown);
});

test('directory projects a heartbeat committed while the directory is reading hosts', async (t) => {
  const { store, cookie } = await createAskFixture(t, ['worker']);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const listHosts = store.listHosts.bind(store);
  t.mock.method(store, 'listHosts', async () => {
    t.mock.timers.tick(10_000);
    await store.upsertHost({
      hostId: 'worker', queuedTurnsCount: 0,
      loadSummary: { cpuPct: 0, memoryPct: 70, sampledAtMs: Date.now() },
    });
    return listHosts();
  }, { times: 1 });

  const result = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(result.status, 200);
  const card = result.jsonBody.agents.find((agent) => agent.hostId === 'worker');
  assert.equal(card.queuedTurnsCount, 0);
  assert.deepEqual(card.loadSummary, {
    cpuPct: 0, memoryPct: 70, diskFreePct: null, diskFreeGb: null, orphanWorktreesCount: null, freshness: 'fresh',
  });
});

test('supervisor telemetry survives heartbeat and directory allowlists without leaking paths or coercing legacy values', async (t) => {
  const { cookie } = await createAskFixture(t, ['worker']);
  const fields = {
    supervisorVersion: '0.2.54', supervisorSha: '012345abcdef',
    supervisorAutoUpdateCapable: true, pendingSupervisorUpgrade: false,
  };
  const response = await handleHostHeartbeat(makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'worker' },
    body: { controlPlane: { ...fields, targetPath: 'private' }, updateStatus: { managed: true, ...fields, targetPath: 'private' } },
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(response.jsonBody.host.controlPlane, fields);
  for (const [key, value] of Object.entries(fields)) assert.equal(response.jsonBody.host.updateStatus[key], value);
  const directory = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  const card = directory.jsonBody.agents.find((agent) => agent.hostId === 'worker');
  for (const [key, value] of Object.entries(fields)) assert.equal(card.controlPlane[key], value);
  assert.ok(!JSON.stringify(card).includes('private'));
  assert.equal(normalizeControlPlaneTelemetry({
    supervisorVersion: 'C:\\private', supervisorSha: 'not-a-hash',
    supervisorAutoUpdateCapable: 'true', pendingSupervisorUpgrade: 1,
  }), null);
});

test('directory and ask preflight share SDK and scoped-tool capability evidence', async (t) => {
  const { store, cookie, ask } = await createAskFixture(t, ['no-sdk', 'missing-sdk', 'sdk-capability', 'unscoped-dsh', 'recent-failure']);
  const missing = await handleHostHeartbeat(makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'no-sdk' },
    body: { controlPlane: { sdkAvailable: false, readonlyCapable: false, scopedTools: false } },
  }));
  assert.equal(missing.jsonBody.host.controlPlane.sdkAvailable, false);
  const statusOnly = await handleHostHeartbeat(makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'missing-sdk' },
    body: { controlPlane: { sdkStatus: 'not-installed' } },
  }));
  assert.deepEqual(statusOnly.jsonBody.host.controlPlane, { sdkStatus: 'not-installed' });
  await store.upsertHost({ hostId: 'sdk-capability', capabilities: { sdkAvailable: false } });
  await store.saveAgentNode({ ...await store.getAgentNode('unscoped-dsh'), adapterType: 'dsh' });
  const failed = await store.createSession({
    sessionId: 'previous-verifier', hostId: 'recent-failure', memberId: 'owner',
    isSuperMaster: true, sessionRole: 'super_master_verifier', hidden: true,
  });

  await store.appendMessage(failed.sessionId, {
    role: 'system', status: 'failed', content: 'Restricted tool modes require @github/copilot-sdk',
  });
  const directory = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  for (const agent of directory.jsonBody.agents) {
    assert.equal(agent.readonlyCapable, false, agent.hostId);
    if (agent.hostId !== 'unscoped-dsh') assert.equal(agent.sdkAvailable, false);
  }
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Incompatible targets must not dispatch'));
  const result = await ask({ async: true, requiredMcp: 'synthetic-service' });
  assert.equal(result.jsonBody.pending, false);
  for (const receipt of result.jsonBody.run.results) {
    assert.equal(receipt.status, 'failed');
    const explicit = ['no-sdk', 'missing-sdk', 'sdk-capability'].includes(receipt.hostId);
    assert.equal(receipt.failureReason, explicit ? 'readonly_unsupported' : 'unknown', receipt.hostId);
    assert.match(receipt.error, explicit ? /只读|SDK|scoped/ : /未记录可核验/);
  }
});

test('active lead triage directory exposes only budgeted ACL-visible routing and the bound order', async (t) => {
  const { store, session } = await createAskFixture(t, ['worker', 'candidate', 'offline']);
  const memberId = 'family';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId, role: 'family', allowedHosts: ['worker', 'candidate', 'offline'] }]);
  await store.updateSession(session.sessionId, { memberId });
  for (const hostId of ['worker', 'candidate', 'offline', 'private-host']) {
    const node = await store.getAgentNode(hostId);
    await store.saveAgentNode({ ...node, agentId: hostId, allowedMembers: [hostId === 'private-host' ? 'someone-else' : memberId],
      hiddenWorkspaces: { [memberId]: ['hidden'] } });
  }
  const route = (workspaceId, repo) => ({ workspaceId, path: `/fixtures/private-workspace/${workspaceId}`, git: { repo, pushHealth: 'ok' } });
  await store.upsertHost({
    hostId: 'candidate', controlPlane: { toolchains: { gh: 'auth:example' }, probes: { spawnPipe: { ok: true } } },
    workspaceTree: [route('matching', 'example/project'), route('unrelated', 'example/other'), route('hidden', 'example/project')],
  });
  await store.upsertHost({ hostId: 'private-host', workspaceTree: [route('private', 'example/project')] });
  store.hosts.get('offline').lastSeenAt = '2020-01-01T00:00:00Z';
  const roomId = session.sessionId;
  const child = await store.createSession({
    sessionId: 'sm_triage_scope', hostId: 'worker', memberId, isSuperMaster: true, sessionRole: 'super_master_lead_triage',
    parentSuperMasterSessionId: roomId, targetWorkOrderId: 'bound', targetWorkOrderRoomId: roomId, verificationRunId: 'sm_triage_scope',
  });
  await store.createWorkOrder(roomId, {
    roomId, workOrderId: 'bound', targetHostIds: ['worker'], createdBy: { memberId },
    dispatchedBySuperMasterSessionId: roomId, triageState: 'needs_lead_triage', verificationStatus: 'needs_lead_triage',
    lastTriagedAt: new Date().toISOString(), triageWakeSessionId: child.sessionId, triageAttempts: 1, triageDeliveredAttempt: 1,
    configSnapshot: { projectRepo: { repo: 'example/project' } }, prompt: 'PRIVATE_ORDER_TEXT',
  });
  await store.createWorkOrder(roomId, { roomId, workOrderId: 'other-order', targetHostIds: ['worker'] });
  const source = await store.appendMessage(child.sessionId, {
    role: 'system', content: 'triage trigger', superMasterVerificationMeta: { roomId, workOrderId: 'bound' },
  });
  const req = makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'worker' },
    url: `http://localhost/api/super-master/directory?includeDispatchSessions=1&superMasterSessionId=${child.sessionId}&sourceMessageId=${source.messageId}`,
  });
  const result = await handleSuperMasterDirectory(req);
  assert.equal(result.status, 200);
  assert.deepEqual(result.jsonBody.activeWorkOrders.map((order) => order.workOrderId), ['bound']);
  assert.deepEqual(result.jsonBody.agents.map((host) => host.hostId), ['candidate']);
  assert.deepEqual(result.jsonBody.agents[0].workspaces.map((ws) => ws.workspaceId), ['matching']);
  assert.equal(result.jsonBody.agents[0].controlPlane.canCreatePr, true);
  assert.doesNotMatch(JSON.stringify(result.jsonBody), /other-order|example\/other|PRIVATE_ORDER_TEXT|private-host|offline|private-workspace|scheduledTasks|referenceableSessions|groups|memory/);
  assert.equal((await handleSuperMasterAsk(req, { log() {} })).jsonBody.code, 'LEAD_TRIAGE_SCOPE_DENIED');

  const change = (patch) => store.mutateWorkOrder(roomId, 'bound', () => ({ patch }));
  await change({ configSnapshot: { projectRepo: { repo: 42 } } });
  assert.equal((await handleSuperMasterDirectory(req)).jsonBody.code, 'LEAD_TRIAGE_SCOPE_DENIED');
  await change({ configSnapshot: {} });
  const unscopedRepo = await handleSuperMasterDirectory(req);
  assert.equal(unscopedRepo.status, 200);
  const projectless = unscopedRepo.jsonBody.agents.find((host) => host.hostId === 'candidate');
  assert.deepEqual(projectless.workspaces.map((ws) => Object.keys(ws)), [['git'], ['git']]);
  await change({ configSnapshot: { projectRepo: { repo: 'example/project' } } });
  for (const hostId of ['candidate', ...Array.from({ length: 4 }, (_, i) => `candidate-${i}`)]) {
    await store.saveAgentNode({ agentId: hostId, allowedMembers: [memberId] });
    await store.upsertHost({
      hostId, controlPlane: { toolchains: { gh: 'auth:example' }, probes: { spawnPipe: { ok: true } } },
      workspaceTree: Array.from({ length: 20 }, (_, i) =>
        route(`work-${String(i).padStart(2, '0')}-${'x'.repeat(35)}`, 'example/project')),
    });
  }
  const crowded = await handleSuperMasterDirectory(req);
  assert.equal(crowded.status, 413, `scoped tool response was ${toolBytes(crowded.jsonBody)} bytes`);
  assert.equal(crowded.jsonBody.code, 'DIRECTORY_TOO_LARGE');

  await change({ createdBy: { memberId: 'someone-else' } });
  assert.equal((await handleSuperMasterDirectory(req)).jsonBody.code, 'LEAD_TRIAGE_SCOPE_DENIED');
  await change({ createdBy: { memberId }, triageWakeSessionId: 'replacement_run' });
  assert.equal((await handleSuperMasterDirectory(req)).jsonBody.code, 'LEAD_TRIAGE_SCOPE_DENIED');
  await change({ triageWakeSessionId: child.sessionId, lastTriagedAt: new Date(Date.now() - 900_001).toISOString() });
  assert.equal((await handleSuperMasterDirectory(req)).jsonBody.code, 'LEAD_TRIAGE_SCOPE_DENIED');
});

function enableScheduledPatrolsForTest(t) {
  const prev = process.env.HUB_ENABLE_SCHEDULED_PATROLS;
  process.env.HUB_ENABLE_SCHEDULED_PATROLS = '1';
  t.after(() => {
    if (prev === undefined) delete process.env.HUB_ENABLE_SCHEDULED_PATROLS;
    else process.env.HUB_ENABLE_SCHEDULED_PATROLS = prev;
  });
}

test('due cadence gets the heartbeat budget before a competing room sweep, which runs on the next heartbeat', async (t) => {
  enableScheduledPatrolsForTest(t);
  const { store } = await createAskFixture(t, ['worker']);
  const sessions = require('../src/functions/sessions');
  const calls = [];
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.method(sessions, 'runRoomBatchSweepTick', async () => { calls.push('sweep'); });
  t.mock.method(sessions, 'runSuperMasterAutomationTick', async () => {
    calls.push('cadence');
    t.mock.timers.setTime(Date.now() + 4_501);
  });
  const heartbeat = () => handleHostHeartbeat(makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'worker' },
  }));
  assert.equal((await heartbeat()).status, 200);
  await flushHeartbeatOrchestrationSweeps(store);
  assert.deepEqual(calls, ['cadence']);
  assert.equal((await heartbeat()).status, 200);
  await flushHeartbeatOrchestrationSweeps(store);
  assert.deepEqual(calls, ['cadence', 'sweep']);
});

test('heartbeat returns immediately without awaiting stalled secondary orchestration sweeps', async (t) => {
  enableScheduledPatrolsForTest(t);
  const { store } = await createAskFixture(t, ['worker']);
  const sessions = require('../src/functions/sessions');
  const patrol = require('../src/lib/prGovernancePatrol');
  const factoryMonitor = require('../src/lib/factoryMetamonitorTick');
  const release = Promise.withResolvers();
  let sweepStarted = false;
  let patrolStarted = false;
  let factoryStarted = false;
  t.mock.method(sessions, 'runSuperMasterAutomationTick', async () => {});
  t.mock.method(sessions, 'runRoomBatchSweepTick', async () => {
    sweepStarted = true;
    await release.promise;
  });
  t.mock.method(patrol, 'runPrGovernancePatrolTick', async () => {
    patrolStarted = true;
    await release.promise;
  });
  t.mock.method(factoryMonitor, 'runFactoryMetamonitorTick', async () => {
    factoryStarted = true;
    await release.promise;
  });
  const started = performance.now();
  const response = await handleHostHeartbeat(makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'worker' },
    body: { activeTurnsCount: 0 },
  }));
  const elapsedMs = performance.now() - started;
  assert.equal(response.status, 200);
  assert.equal(response.jsonBody.ok, true);
  assert.equal(typeof response.jsonBody.pendingTurnCount, 'number');
  assert.ok(elapsedMs < 500, `heartbeat blocked on secondary sweeps (${Math.round(elapsedMs)}ms)`);
  await new Promise(setImmediate);
  assert.ok(sweepStarted && patrolStarted && factoryStarted, 'secondary sweeps still run asynchronously after response');
  release.resolve();
  await flushHeartbeatOrchestrationSweeps(store);
});

test('cadence failure is explicit but cannot block authenticated heartbeat and pending-turn discovery', async (t) => {
  enableScheduledPatrolsForTest(t);
  const { store } = await createAskFixture(t, ['worker']);
  const diagnostics = [];
  t.mock.method(console, 'error', (...args) => diagnostics.push(args));
  t.mock.method(require('../src/functions/sessions'), 'runSuperMasterAutomationTick', async () => {
    throw new Error('Cadence queue unavailable; private text');
  });
  const req = () => makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'worker' },
    body: { activeTurnsCount: 1 },
  });
  const response = await handleHostHeartbeat(req());
  assert.equal(response.status, 200);
  assert.equal(response.jsonBody.host.activeTurnsCount, 1);
  assert.equal(typeof response.jsonBody.pendingTurnCount, 'number');
  await flushHeartbeatOrchestrationSweeps(store);
  assert.match(diagnostics[0].join(' '), /CADENCE_FAILED/);
  const anomalies = await store.listAnomalies();
  assert.ok(anomalies.some((item) => item.category === 'cadence_failure' && item.hostId === 'worker'));
  assert.doesNotMatch(JSON.stringify([diagnostics, anomalies]), /private text/);
  const followUp = await handleHostHeartbeat(req());
  assert.equal(followUp.status, 200);
  assert.deepEqual(followUp.jsonBody.automation, { status: 'failed', code: 'CADENCE_FAILED' });
});

test('Azure heartbeat storage retains normalized readonly telemetry across omitted updates and clears explicit unknowns', async () => {
  let saved;
  const store = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    hostsTable: {
      async getEntity() {
        if (!saved) throw { statusCode: 404 };
        return saved;
      },
      async upsertEntity(entity) { saved = entity; },
    },
  });
  const controlPlane = { sdkAvailable: false, readonlyCapable: false };
  await store.upsertHost({ hostId: 'no-sdk', controlPlane });
  assert.deepEqual(JSON.parse(saved.payloadJson).controlPlane, controlPlane);
  await store.upsertHost({ hostId: 'no-sdk' });
  assert.deepEqual(JSON.parse(saved.payloadJson).controlPlane, controlPlane);
  await store.upsertHost({ hostId: 'no-sdk', controlPlane: null });
  assert.equal(JSON.parse(saved.payloadJson).controlPlane, null);
});

test('readonly evidence expires, ignores successful quoted errors, and recovers only after a capable runtime restart', async (t) => {
  const { store } = await createAskFixture(t, ['worker']);
  const now = new Date().toISOString();
  await store.saveSuperMasterRun({
    runId: 'old', memberId: 'owner',
    results: [{ hostId: 'old', status: 'failed', error: 'Restricted tool modes require @github/copilot-sdk', checkedAt: '2020-01-01T00:00:00Z' }],
  });
  await store.saveSuperMasterRun({
    runId: 'recent', memberId: 'owner',
    results: [
      { hostId: 'worker', status: 'failed', error: 'Restricted tool modes require @github/copilot-sdk', checkedAt: now },
      { hostId: 'quoted', status: 'ok', error: 'Restricted tool modes require @github/copilot-sdk', checkedAt: now },
      { hostId: 'dsh', status: 'failed', error: 'Restricted modes require DSH scoped tools.restrict/guard/presentAs support', checkedAt: now },
    ],
  });
  const failures = await loadReadonlyCapabilityFailures(store, 'owner');
  assert.deepEqual([...failures.keys()].sort(), ['dsh', 'worker']);
  const host = { adapterType: 'copilot-cli', controlPlane: { sdkAvailable: true } };
  assert.equal(resolveReadonlyCapability(host, failures.get('worker')).readonlyCapable, false);
  host.startedAt = new Date(Date.parse(now) + 1000).toISOString();
  assert.equal(resolveReadonlyCapability(host, failures.get('worker')).readonlyCapable, true);
  assert.equal(resolveReadonlyCapability({ adapterType: 'copilot-cli' }).readonlyCapable, null);
  assert.equal(resolveReadonlyCapability({ adapterType: 'dsh', controlPlane: { scopedTools: true } }).readonlyCapable, true);
  assert.deepEqual(normalizeControlPlaneTelemetry({ sdkAvailable: 'false', readonlyCapable: 1, scopedTools: [] }), null);
});

test('toolchain telemetry rejects malformed, excessive and sensitive fields without coercion', () => {
  for (const tools of [[], 'secret', null, { node: null, git: 2, python: { version: '3.12' }, gh: 'auth:ghp_secret', az: '2.67\n', token: 'secret' },
    { node: '22.14.0', git: '2.47\n', python: '3.12;secret', gh: 'auth:' + 'a'.repeat(40), az: '2'.repeat(10000) }]) {
    assert.equal(normalizeControlPlaneTelemetry({ toolchains: tools }), null);
  }
  for (const gh of [null, 'unauth', 'auth:bob_work']) {
    const toolchains = { node: '22.14', git: null, python: null, gh };
    assert.deepEqual(normalizeControlPlaneTelemetry({ toolchains }), {
      toolchains, ...(gh?.startsWith('auth:') ? { ghPrOwners: ['bob_work'], canCreatePr: true } : {}),
    });
  }
  const toolchains = { node: '999.999', git: '999.999', python: '999.999', gh: 'auth:' + 'a'.repeat(39), az: '999.999' };
  const normalized = normalizeControlPlaneTelemetry({ toolchains }).toolchains;
  assert.ok(Buffer.byteLength(JSON.stringify(normalized)) < 256);
  assert.equal(normalized.az, '999.999');
  assert.equal(normalized.gh, toolchains.gh);
});

test('directory preserves toolchains instead of evicting online capability cards at the UTF-8 boundary', async (t) => {
  const { store, cookie } = await createAskFixture(t, ['worker']);
  const directory = () => handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  const initial = await directory();
  const node = await store.getAgentNode('worker');
  const paddingBytes = 15960 - toolBytes(initial.jsonBody) + Buffer.byteLength(node.displayName);
  store.agentNodes.set('worker', {
    ...node, displayName: '中'.repeat(Math.floor(paddingBytes / 3)) + 'a'.repeat(paddingBytes % 3),
  });
  const baseline = await directory();
  assert.equal(toolBytes(baseline.jsonBody), 15960);
  store.hosts.get('worker').controlPlane = {
    toolchains: { node: '22.14', git: '2.47', python: '3.12', gh: 'auth:alice', secret: 'must not appear' },
  };
  const compact = await directory();
  assert.equal(compact.status, 200);
  assert.ok(toolBytes(compact.jsonBody) < 16000);
  assert.equal(compact.jsonBody.toolchainsTruncated, undefined);
  assert.equal(compact.jsonBody.agents[0].controlPlane.toolchains.gh, 'auth:alice');
  assert.equal(compact.jsonBody.anomalies24h, undefined);
  assert.deepEqual(compact.jsonBody.referenceableSessions, baseline.jsonBody.referenceableSessions);
  assert.deepEqual(compact.jsonBody.activeWorkOrders, baseline.jsonBody.activeWorkOrders);
  assert.equal(compact.jsonBody.workOrderSummariesCompacted, true);
  store.agentNodes.get('worker').displayName += 'a'.repeat(39);
  const exact = await directory();
  assert.equal(exact.status, 200, 'the optional truncation marker must not cause an unnecessary 413');
  assert.ok(toolBytes(exact.jsonBody) < 16000);
  assert.equal(exact.jsonBody.toolchainsTruncated, undefined);
  assert.deepEqual(exact.jsonBody.activeWorkOrders, baseline.jsonBody.activeWorkOrders);
  assert.deepEqual(exact.jsonBody.referenceableSessions, baseline.jsonBody.referenceableSessions);
});

test('directory budget preserves live work while compacting empty details and old references', async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['worker']);
  await store.upsertHost({
    hostId: 'worker', queuedTurnsCount: 2, machineGroupId: 'mg_' + 'a7'.repeat(16),
    loadSummary: { cpuPct: 30, memoryPct: 70, sampledAtMs: Date.now() },
  });
  const initial = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  const node = await store.getAgentNode('worker');
  const paddingBytes = 15999 - toolBytes(initial.jsonBody) + Buffer.byteLength(node.displayName);
  const boundaryName = '中'.repeat(Math.floor(paddingBytes / 3)) + 'a'.repeat(paddingBytes % 3);
  store.agentNodes.set('worker', { ...node, displayName: boundaryName });
  const boundary = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(boundary.status, 200);
  assert.equal(toolBytes(boundary.jsonBody), 15999);
  await store.setHostCordon('worker', true, 'private maintenance note');
  const cordonedBoundary = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(cordonedBoundary.status, 200);
  assert.equal(toolBytes(cordonedBoundary.jsonBody), 15999);
  assert.equal(cordonedBoundary.jsonBody.agents[0].cordoned, undefined);
  store.agentNodes.set('worker', { ...node, displayName: boundaryName + 'a' });
  const atLimit = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.ok(toolBytes(atLimit.jsonBody) < 16000);
  store.agentNodes.set('worker', node);
  const cordonedDirectory = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(cordonedDirectory.jsonBody.agents[0].cordoned, true);
  assert.doesNotMatch(JSON.stringify(cordonedDirectory.jsonBody), /private maintenance note|cordonedAt|blockingTaints/);
  for (let i = 0; i < 60; i++) {
    const created = await store.createSession({
      sessionId: `budget_ref_${i}`, memberId: 'owner', hostId: 'worker', title: '旧参考会话'.repeat(30),
    });
    store.sessions.get(created.sessionId).title = '旧参考会话'.repeat(30);
  }
  await store.createWorkOrder(session.sessionId, {
    workOrderId: 'budget_live', status: 'running', targetHostIds: ['worker'], ownerKind: 'super_master',
  });
  const compact = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(compact.status, 200);
  assert.ok(toolBytes(compact.jsonBody) < 16000);
  assert.equal(compact.jsonBody.referenceableSessionsTruncated, true);
  assert.ok(compact.jsonBody.activeWorkOrders.some((order) => order.workOrderId === 'budget_live'));
  assert.ok(compact.jsonBody.agents.every((agent) => agent.controlPlane));
  for (let i = 0; i < 240; i++) {
    await store.createWorkOrder(session.sessionId, {
      workOrderId: `budget_pending_${i}`, status: 'completed', verificationStatus: 'pending_verification',
      dispatchedBySuperMasterSessionId: session.sessionId, ownerKind: 'super_master', targetHostIds: ['worker'],
      title: '待验收工单'.repeat(100), resultPreview: '交付摘要'.repeat(60),
    });
  }
  const oversized = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(oversized.status, 200);
  assert.ok(toolBytes(oversized.jsonBody) < 16000);
  const { activeWorkOrders, delegatedWorkOrders, pendingVerifications } = oversized.jsonBody;
  assert.equal(oversized.jsonBody.activeWorkOrdersTruncated, true);
  assert.equal(oversized.jsonBody.activeWorkOrdersTotalCount, 241);
  assert.ok(pendingVerifications.length > 0 && pendingVerifications.length < 240);
  assert.deepEqual(delegatedWorkOrders.map(({ index }) => activeWorkOrders[index].workOrderId),
    activeWorkOrders.map(({ workOrderId }) => workOrderId));
  assert.deepEqual(pendingVerifications.map(({ workOrderId }) => workOrderId),
    activeWorkOrders.filter(({ verificationStatus }) => verificationStatus === 'pending_verification')
      .map(({ workOrderId }) => workOrderId));
  assert.equal((await store.listWorkOrders(session.sessionId, 200, { includeAll: true })).length, 241);
});

test('directory drops to minimal host cards when tier one has room for zero priority pointers', () => {
  const activeWorkOrders = [
    ...Array.from({ length: 12 }, (_, i) => ({ workOrderId: `running-${i}`, roomId: 'chief', status: 'running' })),
    { workOrderId: 'verify', roomId: 'chief', status: 'completed', verificationStatus: 'verifying' },
  ];
  const directory = {
    agents: [{
      hostId: 'worker', displayName: 'Worker', online: true, adapterType: 'copilot-cli',
      models: [], mcpServers: [], controlPlane: { canCreatePr: true },
      workspaces: [{ workspaceId: 'repo', git: { repo: 'sample/repo', canGitPush: true } }],
    }],
    groups: [], scheduledTasks: [], referenceableSessions: [],
    activeWorkOrders,
    delegatedWorkOrders: activeWorkOrders.map(({ workOrderId }) => ({ workOrderId })),
    pendingVerifications: [{ workOrderId: 'verify' }],
    // At this size the larger cards leave 10 bytes for pointers.
    hubControlPlane: { padding: 'x'.repeat(15220) },
  };
  assert.equal(compactSuperMasterDirectory(directory), true);
  assert.ok(toolBytes(directory) < 16000);
  assert.ok(directory.activeWorkOrders.some(({ workOrderId }) => workOrderId === 'verify'),
    'must use minimal host cards instead of dropping every priority pointer');
  assert.equal(directory.hubControlPlane, undefined);
  assert.deepEqual(directory.agents.map(({ hostId, workspaces }) => [hostId, workspaces[0].git.repo]), [['worker', 'sample/repo']]);
  assert.deepEqual(directory.pendingVerifications, [{ workOrderId: 'verify' }]);
  assert.deepEqual(directory.delegatedWorkOrders.map(({ index }) => directory.activeWorkOrders[index].workOrderId),
    directory.activeWorkOrders.map(({ workOrderId }) => workOrderId));
});

test('directory and policy reject disabled host callers without blocking member reads', async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['chief']);
  const [message] = await store.listMessages(session.sessionId, 1);
  const query = new URLSearchParams({ superMasterSessionId: session.sessionId, sourceMessageId: message.messageId });
  const hostHeaders = { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'chief' };
  await store.saveAgentNode({ ...await store.getAgentNode('chief'), enabled: false });
  for (const [path, handler] of [['directory', handleSuperMasterDirectory], ['policy', handleSuperMasterPolicyGet]]) {
    const url = `http://localhost/api/super-master/${path}?${query}`;
    assert.equal((await handler(makeReq({ headers: hostHeaders, url }))).status, 403, path);
    assert.equal((await handler(makeReq({ headers: { cookie }, url }))).status, 200, path);
  }
});

test('seven-host directory prioritizes live and then blocked work under a 160+ order backlog', async (t) => {
  const hosts = Array.from({ length: 7 }, (_, i) => `routing-host-${i}`);
  const { store, cookie, session } = await createAskFixture(t, hosts);
  const sampledAtMs = Date.now();
  for (const [i, hostId] of hosts.entries()) {
    const adapterType = i % 2 ? 'dsh' : 'copilot-cli';
    await store.saveAgentNode({ ...await store.getAgentNode(hostId), adapterType });
    await store.upsertHost({
      hostId, adapterType, activeTurnsCount: i % 2, queuedTurnsCount: i,
      machineGroupId: `mg_${String(i).repeat(32)}`, loadSummary: { cpuPct: 20, memoryPct: 50, sampledAtMs },
      controlPlane: {
        toolchains: { node: '22.14', git: '2.47', gh: 'auth:alice', python: null, playwright: true },
        canCreatePr: true, probes: {
          checkedAt: new Date(sampledAtMs).toISOString(),
          spawnPipe: { ok: true }, githubApi: { ok: true, profiles: { work: { ok: true } } },
        },
      },
      workspaceTree: Array.from({ length: 3 }, (_, j) => ({
        workspaceId: `workspace-${j}`, title: 'Routing workspace', path: `C:\\repo\\${hostId}\\${j}`,
        git: { repo: `alice/project-${i}-${j}`, remoteHost: 'github.com', pushHealth: 'ok', canGitPush: true },
      })),
    });
  }
  const highPriority = [
    { status: 'failed', escalationTier: 'needs_human_decision' },
    { status: 'completed', verificationStatus: 'verifying' },
    { status: 'completed', verificationStatus: 'pending_verification' },
    ...Array.from({ length: 9 }, () => ({ status: 'running' })),
  ];
  const orders = [
    ...highPriority,
    ...Array.from({ length: 80 }, () => ({ status: 'queued_blocked' })),
    ...Array.from({ length: 80 }, () => ({ status: 'retrying' })),
    ...Array.from({ length: 12 }, () => ({ status: 'completed' })),
  ];
  for (const [i, order] of orders.entries()) {
    await store.createWorkOrder(session.sessionId, {
      ...order, workOrderId: `routing-work-order-${String(i).padStart(3, '0')}`,
      title: '工单预览'.repeat(20), resultPreview: '交付摘要'.repeat(30),
      dispatchedBySuperMasterSessionId: session.sessionId, targetHostIds: [hosts[i % hosts.length]],
      createdAt: new Date(sampledAtMs - (orders.length - i) * 1000).toISOString(),
    });
  }
  const loadDirectory = () => handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  const response = await loadDirectory();
  assert.equal(response.status, 200, JSON.stringify(response.jsonBody));
  const body = response.jsonBody;
  assert.ok(toolBytes(body) < 16000);
  assert.equal(body.directoryTelemetryCompacted, true);
  assert.equal(body.activeWorkOrdersTruncated, true);
  assert.equal(body.activeWorkOrdersTotalCount, highPriority.length + 160);
  assert.deepEqual(new Set(body.agents.map(({ hostId }) => hostId)), new Set(hosts));
  for (const agent of body.agents) {
    const i = hosts.indexOf(agent.hostId);
    assert.equal(agent.online, true);
    assert.equal(agent.adapterType, i % 2 ? 'dsh' : 'copilot-cli');
    assert.equal(agent.busy, Boolean(i % 2));
    assert.equal(agent.activeTurnsCount, i % 2);
    assert.equal(agent.queuedTurnsCount, i);
    assert.equal(agent.machineGroupId, `mg_${String(i).repeat(32)}`);
    assert.deepEqual(agent.controlPlane.toolchains, { node: true, git: true, gh: true, python: false, playwright: true, az: false });
    assert.deepEqual(agent.controlPlane.probes.githubApi, { ok: true });
    assert.equal(agent.loadSummary, undefined);
    assert.equal(agent.workspaces.length, 3);
    assert.ok(agent.workspaces.every(({ git }) => git.pushHealth === 'ok' && git.canCreatePr === true && git.repo.startsWith('alice/')));
  }
  assert.ok(body.serverTasks.every((task) => task.taskId && typeof task.enabled === 'boolean' && !task.title));
  const ids = body.activeWorkOrders.map(({ workOrderId }) => workOrderId);
  for (let i = 0; i < highPriority.length; i++) assert.ok(ids.includes(`routing-work-order-${String(i).padStart(3, '0')}`));
  const blocked = body.activeWorkOrders.filter(({ status }) => status === 'queued_blocked');
  assert.ok(blocked.length > 0 && blocked.length < 80);
  assert.ok(!body.activeWorkOrders.some(({ status }) => status === 'retrying'));
  assert.deepEqual(body.delegatedWorkOrders.map(({ index }) => ids[index]), ids);
  assert.equal(body.pendingVerifications.length, 2);
  assert.deepEqual((await loadDirectory()).jsonBody.activeWorkOrders, body.activeWorkOrders);
  t.diagnostic(`${hosts.length} hosts / ${orders.length} orders: ${toolBytes(body)} bytes, ${ids.length} pointers retained`);
});

test('directory excludes dispatch sessions before the 60-item limit and supports an explicit inclusive query', async (t) => {
  const { store, cookie } = await createAskFixture(t, ['host-a', 'host-b']);
  const baseMs = Date.parse('2026-12-11T00:00:00Z');
  for (let i = 0; i < 66; i++) {
    await store.createSession({
      sessionId: `human_${i}`, memberId: 'owner', kind: 'direct', hostId: i % 2 ? 'host-a' : 'host-b',
      title: `Human conversation ${i}`,
    });
    store.sessions.get(`human_${i}`).updatedAt = new Date(baseMs + i * 1000).toISOString();
  }
  for (let i = 0; i < 75; i++) {
    await store.createSession({
      sessionId: `dispatch_${i}`, memberId: 'owner', kind: 'direct', hostId: 'host-a',
      title: i % 2 ? `[派单] Temporary ${i}` : `Renamed dispatch ${i}`,
      ...(i % 2 ? {} : { workOrderId: `wo_${i}`, workOrderRoomId: 'room_tasks' }),
    });
    store.sessions.get(`dispatch_${i}`).updatedAt = new Date(baseMs + 100000 + i * 1000).toISOString();
  }
  // Deliberately return an unsorted store result to verify API-side activity ordering.
  t.mock.method(store, 'listSessionsForMember', async () => Array.from(store.sessions.values()).filter((s) => !s.isSuperMaster));
  const result = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  const sessions = result.jsonBody.referenceableSessions;
  assert.equal(sessions.length, 60);
  assert.equal(sessions[0].sessionId, 'human_65');
  assert.equal(sessions[59].sessionId, 'human_6');
  assert.ok(sessions.some((s) => s.hostId === 'host-a'));
  assert.ok(sessions.some((s) => s.hostId === 'host-b'));
  assert.ok(sessions.every((s) => s.sessionId.startsWith('human_')));
  const inclusive = await handleSuperMasterDirectory(makeReq({
    headers: { cookie }, url: 'http://localhost/api/super-master/directory?includeDispatchSessions=1',
  }));
  assert.equal(inclusive.jsonBody.referenceableSessions[0].sessionId, 'dispatch_74');
  assert.equal(inclusive.jsonBody.referenceableSessions.length, 60);
});

test('directory only lists a project coordinator for its current owner', async (t) => {
  const { store } = await createAskFixture(t, ['worker']);
  const members = [
    { memberId: 'owner', role: 'owner', githubLogin: 'alice' },
    { memberId: 'other', role: 'owner' },
  ];
  process.env.HUB_MEMBERS_JSON = JSON.stringify(members);
  const node = await store.getAgentNode('worker');
  await store.saveAgentNode({ ...node, allowedMembers: ['*'] });
  const common = { memberId: 'owner', hostId: 'worker', kind: 'direct' };
  await store.createSession({ ...common, sessionId: 'regular_direct' });
  await store.createSession({ ...common, sessionId: 'private_coord', title: 'Private coordinator title',
    workspaceTitle: 'Private workspace title', sessionRole: PROJECT_COORDINATOR_ROLE, projectId: 'proj_private',
    projectRepo: { repo: 'sample/private-repo' } });

  const directory = async (id) => {
    const result = await handleSuperMasterDirectory(makeReq({ headers: { cookie: makeAuthCookie(id) },
      url: 'http://localhost/api/super-master/directory?includeDispatchSessions=1' }));
    assert.equal(result.status, 200);
    return result.jsonBody.referenceableSessions;
  };
  assert.ok((await directory('owner')).some(({ sessionId }) => sessionId === 'private_coord'));
  const secondOwner = await directory('other');
  assert.ok(secondOwner.some(({ sessionId }) => sessionId === 'regular_direct'));
  assert.doesNotMatch(JSON.stringify(secondOwner), /private_coord|Private coordinator title|Private workspace title|sample\/private-repo/);

  for (const role of ['family', 'kid']) {
    process.env.HUB_MEMBERS_JSON = JSON.stringify([{ ...members[0], role }, members[1]]);
    const demoted = await directory('owner');
    assert.ok(demoted.some(({ sessionId }) => sessionId === 'regular_direct'));
    assert.ok(!demoted.some(({ sessionId }) => sessionId === 'private_coord'));
  }
});

test('work-order fallback never treats a project coordinator as a legacy dispatch session', async (t) => {
  const { store } = await createAskFixture(t, ['worker']);
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner', githubLogin: 'alice' },
    { memberId: 'other', role: 'owner' },
  ]);
  const room = await store.createSession({ sessionId: 'shared_room', kind: 'room', memberId: 'owner', hostId: 'worker' });
  const linked = { memberId: 'owner', kind: 'direct', hostId: 'worker', sourceSessionId: room.sessionId };
  await store.createSession({ ...linked, sessionId: 'legacy_dispatch', title: 'Legacy dispatch' });
  await store.createSession({ ...linked, sessionId: 'private_coord', title: 'Private coordinator title',
    sessionRole: PROJECT_COORDINATOR_ROLE, projectId: 'proj_private' });
  await store.appendMessage('private_coord', { role: 'assistant', content: 'Private coordinator reply' });
  const result = await handleListWorkOrders(makeReq({ headers: { cookie: makeAuthCookie('other') },
    params: { sessionId: room.sessionId } }));
  assert.equal(result.status, 200);
  assert.match(JSON.stringify(result.jsonBody), /legacy_dispatch/);
  assert.doesNotMatch(JSON.stringify(result.jsonBody), /private_coord|Private coordinator (title|reply)/);
});

test('directory rolls up queued_blocked backlog before changing discovery cards or live pointers', async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['worker', 'desktop']);
  const workspaceTree = [
    { workspaceId: 'repo', path: '/fixtures/repo', title: 'Repository', git: { repo: 'alice/web-agent-hub', remoteHost: 'github.com' } },
    { workspaceId: 'notes', path: '/fixtures/notes', title: 'Notes' },
  ];
  await store.saveAgentNode({ ...(await store.getAgentNode('desktop')), adapterType: 'dsh' });
  for (const [hostId, adapterType] of [['worker', 'copilot-cli'], ['desktop', 'dsh']]) {
    await store.upsertHost({ hostId, adapterType, workspaceTree, models: ['fixture-model'] });
  }
  const directory = () => handleSuperMasterDirectory(makeReq({
    headers: { cookie }, url: `http://localhost/api/super-master/directory?superMasterSessionId=${session.sessionId}`,
  }));
  const live = [
    { workOrderId: 'live-running', status: 'running' },
    { workOrderId: 'live-retry', status: 'retrying' },
    { workOrderId: 'live-pending', status: 'completed', verificationStatus: 'pending_verification' },
    { workOrderId: 'live-verifying', status: 'verifying', verificationStatus: 'verifying' },
    { workOrderId: 'live-human', status: 'needs_human_decision' },
    { workOrderId: 'queue-with-verification', status: 'queued_blocked', verificationStatus: 'preparing' },
    { workOrderId: 'queue-with-human-boundary', status: 'queued_blocked', escalationTier: 'needs_human_decision' },
  ];
  for (const order of live) {
    await store.createWorkOrder(session.sessionId, { ...order, targetHostIds: ['worker'] });
  }
  const baseline = (await directory()).jsonBody;
  assert.deepEqual(new Set(baseline.agents.map((agent) => agent.adapterType)), new Set(['copilot-cli', 'dsh']));
  assert.ok(baseline.agents.every((agent) => agent.controlPlane && agent.workspaces.some((ws) => ws.workspaceId === 'notes')));
  assert.equal(baseline.queuedBlockedSummary, undefined);

  const oldRooms = Array.from({ length: 10 }, (_, i) => `sess_prior_super_master_phase_${i}`);
  const oldIds = new Set();
  const currentIds = [];
  const addBacklog = async (roomId, destination, n, since, delegated = true) => {
    for (let i = 0; i < n; i++) {
      const workOrderId = `wo_${roomId}_${String(i).padStart(3, '0')}_fixture`;
      await store.createWorkOrder(roomId, {
        workOrderId, status: 'queued_blocked', title: '可恢复的等待依赖任务 '.repeat(7),
        createdAt: new Date(since + i * 1000).toISOString(),
        ...(delegated ? { dispatchedBySuperMasterSessionId: roomId } : {}),
        targetHostIds: ['worker'],
      });
      destination(workOrderId);
    }
  };
  for (const [i, roomId] of oldRooms.entries()) {
    const archived = i < 6;
    await store.createSession({
      sessionId: roomId, hostId: 'worker', memberId: 'owner', isSuperMaster: i !== 9,
      ...(i === 9 ? { kind: 'room' } : {}),
    });
    if (archived) await store.mutateSession(roomId, () => ({
      patch: { archivedAt: '2026-12-13T00:00:00Z', nextSessionId: session.sessionId },
    }));
    await addBacklog(roomId, (id) => oldIds.add(id), 6,
      Date.parse(archived ? '2026-12-12T00:00:00Z' : '2026-12-10T00:00:00Z'), i !== 9);
  }
  const priorOnly = await directory();
  assert.equal(priorOnly.status, 200);
  const retainedPrior = priorOnly.jsonBody.activeWorkOrders.filter(({ workOrderId }) => oldIds.has(workOrderId));
  assert.ok(retainedPrior.length > 0);
  assert.ok(retainedPrior.every(({ roomId }) => oldRooms.indexOf(roomId) >= 6), 'Archive tier outranks queue age');
  await addBacklog(session.sessionId, (id) => currentIds.push(id), 52, Date.parse('2026-12-11T00:00:00Z'));
  const response = await directory();
  assert.equal(response.status, 200, `Directory requires ${response.jsonBody.requiredBytes} bytes`);
  const body = response.jsonBody;
  const bytes = toolBytes(body);
  assert.ok(bytes < 16000, `Tool envelope is ${bytes} UTF-8 bytes`);
  assert.deepEqual(body.agents, baseline.agents);
  const kept = body.activeWorkOrders.map((order) => order.workOrderId);
  for (const order of baseline.activeWorkOrders) assert.deepEqual(body.activeWorkOrders.find((w) => w.workOrderId === order.workOrderId), order);
  assert.deepEqual(body.pendingVerifications, baseline.pendingVerifications);
  assert.ok(kept.every((id) => !oldIds.has(id)), 'Prior sessions should be rolled up before newer-priority current work');
  const keptCurrent = currentIds.filter((id) => kept.includes(id));
  assert.ok(keptCurrent.length > 0 && keptCurrent.length < currentIds.length);
  assert.deepEqual(keptCurrent, currentIds.slice(-keptCurrent.length), 'Retain the newest current-session queue entries');
  const delegated = body.delegatedWorkOrders.map(({ workOrderId, index }) => workOrderId ?? kept[index]);
  assert.deepEqual(delegated, kept, 'Every remaining delegated order still points to the exact active order');
  const { total, omitted, byRoom, otherRoomOrders } = body.queuedBlockedSummary;
  assert.equal(body.queuedWorkOrdersCompacted, true);
  assert.equal(total, 114);
  assert.equal(omitted, 112 - keptCurrent.length);
  assert.equal(byRoom[session.sessionId], 54);
  assert.ok(Object.keys(byRoom).length < oldRooms.length + 1);
  assert.equal(Object.values(byRoom).reduce((sum, n) => sum + n, 0) + otherRoomOrders, total);
  assert.equal((await store.getWorkOrder(oldRooms[0], [...oldIds][0])).status, 'queued_blocked');
  t.diagnostic(`${bytes} tool bytes; ${omitted}/${total} queue pointers rolled up`);
});

test('1,097 historical dirty orders do not crowd active work or routing out of the directory', async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['worker']);
  const at = new Date().toISOString();
  await store.upsertHost({
    hostId: 'worker',
    scheduledTasks: [{ taskId: 'nightly', title: 'Nightly verification', schedule: 'daily', lastSuccessAt: at }],
    loadSummary: { cpuPct: 20, memoryPct: 40, sampledAtMs: Date.now() },
  });
  const closure = [
    { status: 'completed', verificationStatus: 'verified', pendingHumanApproval: false, releaseStatus: { stage: 'deployed' } },
    { status: 'blocked', verificationStatus: 'superseded', pendingHumanApproval: true },
    { status: 'timed_out', archivedAt: at, pendingHumanApproval: true },
  ];
  for (let n = 0; n < 6; n += 1) {
    const roomId = `historical_${n}`;
    await store.createSession({
      sessionId: roomId, hostId: n ? 'worker' : 'room', memberId: 'owner',
      ...(n ? { isSuperMaster: true, archivedAt: at } : { kind: 'room' }),
    });
    for (let i = n; i < 1097; i += 6) {
      await store.createWorkOrder(roomId, {
        workOrderId: `dirty_${i}`, title: `Historical delivery ${i}`, ...closure[i % closure.length],
        escalationTier: 'needs_human_decision', blockedAsWork: { state: 'awaiting_human_decision' },
        followupHook: { status: ['received', 'wake_pending', 'blocked'][i % 3] },
      });
    }
  }
  await store.createWorkOrder(session.sessionId, { workOrderId: 'running', status: 'running' });
  await store.createWorkOrder(session.sessionId, { workOrderId: 'l3', status: 'completed', pendingHumanApproval: true });

  const response = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(response.status, 200);
  const body = response.jsonBody;
  assert.deepEqual(body.activeWorkOrders.map((order) => order.workOrderId).sort(), ['l3', 'running']);
  assert.equal(body.activeWorkOrders.find((order) => order.workOrderId === 'l3').needsHumanDecision, true);
  assert.equal(body.activeWorkOrdersTruncated, undefined);
  assert.equal(body.groups.find((group) => group.sessionId === 'historical_0').activeWorkOrderCount, 0);
  assert.ok(body.scheduledTasks.some((task) => task.taskId === 'nightly'));
  assert.ok(body.referenceableSessions.some((ref) => ref.sessionId === 'historical_1'));
  assert.equal(body.agents.find((agent) => agent.hostId === 'worker').loadSummary.cpuPct, 20);
  assert.ok(toolBytes(body) <= 16000);
  assert.equal(body.directoryMetadataTruncated, undefined);
  assert.equal(body.scheduledTaskPreviewsTruncated, undefined);
  const currentLedger = await handleSuperMasterWorkOrders(makeReq({
    headers: { cookie }, url: 'http://localhost/api/super-master/work-orders?status=active',
  }));
  assert.deepEqual(currentLedger.jsonBody.workOrders.map((order) => order.workOrderId).sort(), ['l3', 'running']);
  const historicalStatus = await handleListWorkOrders(makeReq({
    headers: { cookie }, params: { sessionId: 'historical_0' }, query: new URLSearchParams('status=active&compact=true'),
  }));
  assert.equal(historicalStatus.status, 200);
  assert.equal(historicalStatus.jsonBody.totalCount, 0);
});

test('directory and ledger both omit contextually superseded decisions across rooms', async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['worker']);
  await store.createSession({ sessionId: 'old_room', hostId: 'room', memberId: 'owner', kind: 'room' });
  await store.createWorkOrder('old_room', {
    workOrderId: 'failed-old', title: 'Terminal failure', status: 'failed', verificationStatus: 'escalated',
    escalationTier: 'needs_human_decision', createdAt: '2026-12-10T00:00:00Z',
  });
  await store.createWorkOrder(session.sessionId, {
    workOrderId: 'replacement', status: 'running', createdAt: '2026-12-11T00:00:00Z',
    continuationOf: { roomId: 'old_room', workOrderId: 'failed-old' },
  });
  const directory = (await handleSuperMasterDirectory(makeReq({ headers: { cookie } }))).jsonBody;
  const ledger = (await handleSuperMasterWorkOrders(makeReq({
    headers: { cookie }, url: 'http://localhost/api/super-master/work-orders?status=active',
  }))).jsonBody;
  assert.deepEqual(ledger.workOrders.map((order) => order.workOrderId), ['replacement']);
  assert.deepEqual(directory.activeWorkOrders.map((order) => order.workOrderId), ['replacement']);
  assert.equal(directory.groups.find((group) => group.sessionId === 'old_room').activeWorkOrderCount, 0);
  const status = await handleListWorkOrders(makeReq({
    headers: { cookie }, params: { sessionId: 'old_room' }, query: new URLSearchParams('status=active&compact=true'),
  }));
  assert.equal(status.jsonBody.totalCount, 0);
  await store.mutateWorkOrder('old_room', 'failed-old', () => ({ patch: { pendingHumanApproval: true } }));
  const approval = (await handleSuperMasterDirectory(makeReq({ headers: { cookie } }))).jsonBody;
  assert.equal(approval.activeWorkOrders.find((order) => order.workOrderId === 'failed-old').needsHumanDecision, true,
    'a contextual replacement is not evidence that a genuine approval was resolved');
});

test('directory reconciles only queued_blocked orders with durable closure evidence', async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['worker']);
  const archivedRoom = 'previous_phase';
  await store.createSession({
    sessionId: archivedRoom, memberId: 'owner', hostId: 'worker', isSuperMaster: true,
  });
  await store.mutateSession(archivedRoom, () => ({
    patch: { archivedAt: '2026-12-10T00:00:00Z', nextSessionId: session.sessionId },
  }));
  const ref = (workOrderId) => ({ roomId: session.sessionId, workOrderId });
  const source = (workOrderId) => ({ roomId: archivedRoom, workOrderId });
  const repo = 'alice/web-agent-hub';
  const headSha = 'a'.repeat(40);
  const excluded = [
    { workOrderId: 'superseded', supersededBy: ref('replacement') },
    { workOrderId: 'legacy-superseded', supersededByWorkOrderId: 'replacement' },
    { workOrderId: 'linked-source', triageState: 'needs_lead_triage', continuationReservation: { replacement: ref('replacement') } },
    { workOrderId: 'archived-order', archivedAt: '2026-12-10T00:00:00Z' },
    { workOrderId: 'merged-pr', headSha, configSnapshot: { projectRepo: { repo } },
      mergeState: { status: 'merged', repo, prNumber: 42, headSha } },
  ];
  const retained = [
    { workOrderId: 'archived-but-runnable', prNumber: 42, configSnapshot: { projectRepo: { repo: 'bob/other' } } },
    { workOrderId: 'only-a-reservation', continuationReservation: { replacement: ref('not-persisted') } },
    { workOrderId: 'only-a-pr-number', prNumber: 42, configSnapshot: { projectRepo: { repo } } },
    { workOrderId: 'old-pr-head', headSha: 'b'.repeat(40), configSnapshot: { projectRepo: { repo } },
      mergeState: { status: 'merged', repo, prNumber: 42, headSha } },
    { workOrderId: 'still-verifying', supersededBy: ref('replacement'), verificationStatus: 'verifying' },
  ];
  for (const order of [...excluded, ...retained]) {
    await store.createWorkOrder(archivedRoom, { ...order, status: 'queued_blocked' });
  }
  await store.createWorkOrder(session.sessionId, {
    workOrderId: 'replacement', status: 'running', continuationOf: source('linked-source'),
  });
  const response = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(response.status, 200);
  const { activeWorkOrders, delegatedWorkOrders, queuedBlockedReconciled, queuedWorkOrdersCompacted } = response.jsonBody;
  const expected = new Set(['replacement', ...retained.map(({ workOrderId }) => workOrderId)]);
  assert.deepEqual(new Set(activeWorkOrders.map(({ workOrderId }) => workOrderId)), expected);
  assert.deepEqual(new Set(delegatedWorkOrders.map(({ workOrderId }) => workOrderId)), expected);
  assert.equal(queuedBlockedReconciled, excluded.length);
  assert.equal(queuedWorkOrdersCompacted, undefined);
  for (const { workOrderId } of excluded) assert.equal((await store.getWorkOrder(archivedRoom, workOrderId)).status, 'queued_blocked');
});

test('heartbeat throttles super-master cadence per host and isolates recoverHostQueues failures', async (t) => {
  await createAskFixture(t, ['worker']);
  const prevScheduled = process.env.HUB_ENABLE_SCHEDULED_PATROLS;
  process.env.HUB_ENABLE_SCHEDULED_PATROLS = '1';
  t.after(() => {
    if (prevScheduled === undefined) delete process.env.HUB_ENABLE_SCHEDULED_PATROLS;
    else process.env.HUB_ENABLE_SCHEDULED_PATROLS = prevScheduled;
  });
  let cadenceCalls = 0;
  const diagnostics = [];
  t.mock.method(console, 'error', (...args) => diagnostics.push(args));
  t.mock.method(require('../src/functions/sessions'), 'runSuperMasterAutomationTick', async () => {
    cadenceCalls += 1;
    return { status: 'ok' };
  });
  t.mock.method(require('../src/functions/sessionQueue'), 'recoverHostQueues', async () => {
    throw new Error('storage throttled');
  });

  const req = () => makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'worker' },
    body: { activeTurnsCount: 0 },
  });
  const first = await handleHostHeartbeat(req());
  assert.equal(first.status, 200);
  assert.equal(cadenceCalls, 1);
  assert.equal(first.jsonBody.automation, undefined);
  assert.ok(diagnostics.some((d) => d.join(' ').includes('storage throttled')));

  const second = await handleHostHeartbeat(req());
  assert.equal(second.status, 200);
  assert.equal(cadenceCalls, 1, 'second immediate heartbeat must throttle super-master cadence');
  assert.equal(second.jsonBody.automation, undefined);
});


test('directory omits heavy work-order fields, preserves full task details, and stays below 25KB', async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['host-a', 'host-b', 'host-c', 'host-d', 'host-e', 'host-f', 'host-g']);
  const baseMs = Date.parse('2026-12-11T00:00:00Z');
  const heavyOrders = [];
  for (let i = 0; i < 75; i++) {
    const workOrderId = `wo_budget_${i}`;
    const record = await store.createWorkOrder(session.sessionId, {
      workOrderId, title: `Work order ${i}`, status: i < 2 ? 'running' : 'completed',
      ...(i === 2 ? { verificationStatus: 'pending_verification' } : {}),
      ownerKind: 'super_master', dispatchedBySuperMasterSessionId: session.sessionId,
      prompt: 'Long instructions. '.repeat(400), acceptanceCriteria: ['Acceptance evidence '.repeat(100)],
      verificationEvidence: 'Build log '.repeat(500),
      configSnapshot: { projectRepo: { repo: 'alice/web-agent-hub' }, prompt: 'Snapshot '.repeat(500) },
      appends: [{ content: 'Historical append '.repeat(300) }],
      targetHostIds: ['host-a'], attemptCount: 3,
      resultPreview: 'Result preview '.repeat(80), error: 'Error reason '.repeat(60),
      createdAt: new Date(baseMs + i * 1000).toISOString(),
    });
    store.workOrders.get(session.sessionId).get(workOrderId).updatedAt = record.createdAt;
    heavyOrders.push(record);
  }
  for (let i = 0; i < 12; i++) {
    await store.createSession({ sessionId: `chat_${i}`, memberId: 'owner', hostId: 'host-a', title: `Human chat ${i}` });
  }
  const result = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(result.status, 200);
  const { activeWorkOrders, delegatedWorkOrders, pendingVerifications } = result.jsonBody;
  assert.equal(activeWorkOrders.length, 3);
  assert.equal(delegatedWorkOrders.length, activeWorkOrders.length);
  assert.equal(result.jsonBody.activeWorkOrdersTruncated, undefined);
  assert.equal(pendingVerifications.length, 1);
  for (const order of activeWorkOrders) {
    for (const field of ['prompt', 'configSnapshot', 'acceptanceCriteria', 'verificationEvidence', 'appends', 'nodes']) {
      assert.equal(Object.hasOwn(order, field), false, `${field} must be fetched through task status`);
    }
    assert.equal(order.resultPreview, undefined);
    assert.ok(Array.from(order.summary || '').length <= 60);
    assert.equal(order.error, undefined);
    assert.deepEqual(order.targetHostIds, ['host-a']);
    assert.equal(order.attemptCount, undefined);
    assert.equal(order.projectRepo, 'alice/web-agent-hub');
  }
  assert.ok(delegatedWorkOrders.every((order) => Object.keys(order).every((key) => (
    ['workOrderId', 'verificationStatus'].includes(key)
  ))));
  assert.ok(activeWorkOrders.some((w) => w.workOrderId === 'wo_budget_0'), 'Old running orders must survive history trimming');
  assert.ok(activeWorkOrders.some((w) => w.workOrderId === 'wo_budget_2'), 'Old pending verification must survive history trimming');
  const details = await handleGetWorkOrder(makeReq({
    headers: { cookie }, params: { sessionId: session.sessionId, workOrderId: 'wo_budget_0' },
  }));
  assert.equal(details.status, 200);
  assert.equal(details.jsonBody.workOrder.prompt, heavyOrders[0].prompt);
  assert.deepEqual(details.jsonBody.workOrder.acceptanceCriteria, heavyOrders[0].acceptanceCriteria);
  assert.deepEqual(details.jsonBody.workOrder.configSnapshot, heavyOrders[0].configSnapshot);
  const bytes = Buffer.byteLength(JSON.stringify(result.jsonBody));
  t.diagnostic(`Directory UTF-8 bytes: ${bytes}; full stored orders: ${Buffer.byteLength(JSON.stringify(heavyOrders))}`);
  assert.ok(bytes < 25000, `Directory response is ${bytes} bytes, expected <25000`);
});

test('directory progressively compacts Chinese previews without losing any concurrent live or pending orders', async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['worker']);
  const queueId = 'queued_for_chinese_directory';
  await store.createWorkOrder(session.sessionId, {
    workOrderId: queueId, status: 'queued_blocked', ownerKind: 'super_master', title: '等待同一仓库的依赖提交',
  });
  const ids = [];
  for (let i = 0; i < 100; i++) {
    const id = `chinese_live_${i}`;
    ids.push(id);
    await store.createWorkOrder(session.sessionId, {
      workOrderId: id, title: `并行中文工单 ${i}`, status: i % 2 ? 'running' : 'completed',
      ...(i % 2 ? {} : { verificationStatus: 'pending_verification' }),
      ownerKind: 'super_master', dispatchedBySuperMasterSessionId: session.sessionId,
      targetHostIds: ['worker'], resultPreview: '已交付中文功能与回归验证结果'.repeat(40),
      error: '中文错误详情用于诊断'.repeat(30),
    });
    if ([24, 50, 100].includes(i + 1)) {
      const response = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
      const bytes = Buffer.byteLength(JSON.stringify(response.jsonBody));
      assert.equal(response.status, 200, `${i + 1} orders need ${response.jsonBody.requiredBytes} bytes`);
      assert.ok(toolBytes(response.jsonBody) < 16000);
      const activeIds = response.jsonBody.activeWorkOrders.map((order) => order.workOrderId);
      const queueKept = activeIds.includes(queueId);
      assert.deepEqual(new Set(activeIds), new Set(queueKept ? [...ids, queueId] : ids));
      assert.equal(response.jsonBody.delegatedWorkOrders.length, activeIds.length);
      assert.equal(response.jsonBody.pendingVerifications.length, (i + 1) / 2);
      assert.deepEqual(response.jsonBody.delegatedWorkOrders.map(({ workOrderId, index }) => (
        workOrderId ?? activeIds[index]
      )), activeIds);
      if (i + 1 === 100) {
        assert.equal(queueKept, true, 'Keep the blocked pointer when trimming other metadata is enough');
        assert.equal(response.jsonBody.activeWorkOrdersTruncated, undefined);
      }
      assert.ok(response.jsonBody.pendingVerifications.every(({ workOrderId }) => (
        response.jsonBody.activeWorkOrders.some((order) => order.workOrderId === workOrderId
          && order.verificationStatus === 'pending_verification')
      )));
      assert.equal(response.jsonBody.workOrderSummariesCompacted, true);
      assert.ok(response.jsonBody.activeWorkOrders.every((order) => (
        !order.resultPreview && !order.error && Array.from(order.summary || '').length <= 60
      )));
      assert.ok(response.jsonBody.delegatedWorkOrders.every((order) => !order.title && !order.summary));
      if (i + 1 >= 50) {
        assert.equal(response.jsonBody.workOrderPreviewsTruncated, true);
        assert.ok(response.jsonBody.activeWorkOrders.every((order) => !Object.hasOwn(order, 'summary')));
      }
      t.diagnostic(`${i + 1} concurrent Chinese work orders: ${bytes} UTF-8 bytes`);
    }
  }
  assert.equal((await store.getWorkOrder(session.sessionId, ids[0])).resultPreview, '已交付中文功能与回归验证结果'.repeat(40));
});

test('work-order ledger paginates all summaries beyond the directory byte and per-room limits', async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['worker']);
  t.mock.method(store, 'listHosts', async () => { throw new Error('Unrelated host discovery unavailable'); });
  t.mock.method(store, 'getSuperMasterPolicy', async () => { throw new Error('Unrelated policy unavailable'); });
  const summary = '完整网页中文摘要'.repeat(60);
  for (let i = 0; i < 205; i++) {
    const workOrderId = `page_${String(i).padStart(3, '0')}`;
    await store.createWorkOrder(session.sessionId, {
      workOrderId, title: `工单 ${i}`, status: 'running', targetHostIds: ['worker'],
      resultPreview: summary, prompt: 'Private full instructions', ownerKind: 'super_master',
      configSnapshot: { projectRepo: { repo: 'alice/web-agent-hub' }, executionMode: 'readonly' },
      verificationStatus: 'verifying', verificationAttempts: 1,
      createdAt: '2026-01-01T00:00:00Z',
    });
    store.workOrders.get(session.sessionId).get(workOrderId).updatedAt = '2026-01-01T00:00:00Z';
  }
  const get = (query) => handleSuperMasterWorkOrders(makeReq({
    headers: { cookie }, url: `http://localhost/api/super-master/work-orders?${query}`,
  }));
  const allIds = [];
  for (let offset = 0; offset < 205; offset += 50) {
    const result = await get(`limit=50&offset=${offset}&status=all`);
    assert.equal(result.status, 200);
    assert.equal(result.headers['Cache-Control'], 'no-store');
    const body = result.jsonBody;
    assert.equal(body.total, 205);
    assert.equal(body.offset, offset);
    assert.equal(body.limit, 50);
    assert.equal(body.hasMore, offset + 50 < 205);
    assert.equal(body.workOrders.length, Math.min(50, 205 - offset));
    for (const order of body.workOrders) {
      assert.equal(order.summary, summary, 'Folded details retain the complete summary');
      assert.equal(order.projectRepo, 'alice/web-agent-hub');
      assert.equal(order.executionMode, 'readonly');
      assert.equal(order.verificationStatus, 'verifying');
      assert.equal(order.verificationAttempts, 1);
      assert.equal(order.prompt, undefined);
      allIds.push(order.workOrderId);
    }
    if (offset === 0) {
      const bytes = Buffer.byteLength(JSON.stringify(body));
      assert.ok(bytes > 25000, 'Web pages must not inherit the AI budget');
      t.diagnostic(`Independent Web ledger page: ${bytes} UTF-8 bytes; total=${body.total}`);
    }
  }
  assert.equal(new Set(allIds).size, 205);
  assert.deepEqual(allIds, [...allIds].sort(), 'Equal timestamps use stable ID ordering');
  const empty = await get('offset=999');
  assert.equal(empty.jsonBody.total, 205);
  assert.deepEqual(empty.jsonBody.workOrders, []);
  assert.equal(empty.jsonBody.hasMore, false);
  for (const query of ['limit=0', 'limit=101', 'limit=1.5', 'offset=-1', 'offset=NaN', 'offset=9007199254740992', 'status=unknown']) {
    const invalid = await get(query);
    assert.equal(invalid.status, 400, query);
    assert.equal(invalid.jsonBody.code, 'INVALID_LEDGER_QUERY');
  }
});

test('work-order ledger filters execution and all pending verification phases before pagination', async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['worker']);
  const samples = [
    { workOrderId: 'live', status: 'running' },
    { workOrderId: 'queued', status: 'queued' },
    { workOrderId: 'done', status: 'completed', verificationStatus: 'verified' },
    { workOrderId: 'failed', status: 'failed' },
    ...['pending_verification', 'preparing', 'verifying'].map((verificationStatus) => ({
      workOrderId: verificationStatus, status: 'completed', verificationStatus,
    })),
  ];
  for (const sample of samples) await store.createWorkOrder(session.sessionId, sample);
  for (const [status, expected] of [
    ['all', samples.map((order) => order.workOrderId)],
    ['active', ['live', 'queued', 'pending_verification', 'preparing', 'verifying']],
    ['pending_verification', ['pending_verification', 'preparing', 'verifying']],
    ['terminal', ['done', 'failed']],
  ]) {
    const result = await handleSuperMasterWorkOrders(makeReq({
      headers: { cookie }, url: `http://localhost/api/super-master/work-orders?status=${status}`,
    }));
    assert.equal(result.status, 200);
    assert.equal(result.jsonBody.total, expected.length);
    assert.deepEqual(new Set(result.jsonBody.workOrders.map((order) => order.workOrderId)), new Set(expected));
  }
});

test('work-order ledger enforces Member/Owner session and node ACLs before totals and paging', async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['worker', 'private']);
  await store.saveAgentNode({ agentId: 'shared', allowedMembers: ['kid', 'owner'] });
  const rooms = [
    { sessionId: session.sessionId },
    { sessionId: 'kid_room', memberId: 'kid', kind: 'room', participants: ['shared'] },
    { sessionId: 'kid_denied', memberId: 'kid', kind: 'room', participants: ['private'] },
    { sessionId: 'kid_sm', memberId: 'kid', hostId: 'shared', isSuperMaster: true },
    { sessionId: 'kid_verifier', memberId: 'kid', hostId: 'shared', isSuperMaster: true, sessionRole: 'super_master_verifier' },
  ];
  for (const room of rooms) {
    if (room.sessionId !== session.sessionId) await store.createSession(room);
    await store.createWorkOrder(room.sessionId, { workOrderId: room.sessionId, status: 'running', title: `Visible only with ACL ${room.sessionId}` });
  }
  const get = (headers) => handleSuperMasterWorkOrders(makeReq({ headers }));
  assert.equal((await get({})).status, 401);
  assert.equal((await get({ authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'worker' })).status, 401);
  const kid = await get({ cookie: makeAuthCookie('kid') });
  assert.equal(kid.status, 200);
  assert.equal(kid.jsonBody.total, 2);
  assert.deepEqual(new Set(kid.jsonBody.workOrders.map((order) => order.workOrderId)), new Set(['kid_room', 'kid_sm']));
  assert.ok(!JSON.stringify(kid.jsonBody).includes('kid_denied'));
  const owner = await get({ cookie });
  assert.equal(owner.jsonBody.total, 4);
});

test('work-order ledger reports storage failure instead of silently publishing a partial total', async (t) => {
  const { store, cookie } = await createAskFixture(t, ['worker']);
  t.mock.method(store, 'listWorkOrders', async () => { throw new Error('Storage unavailable'); });
  const logs = [];
  const response = await handleSuperMasterWorkOrders(makeReq({ headers: { cookie } }), {
    error(...args) { logs.push(args); },
  });
  assert.equal(response.status, 503);
  assert.equal(response.jsonBody.code, 'WORK_ORDER_LEDGER_UNAVAILABLE');
  assert.equal(response.jsonBody.workOrders, undefined);
  assert.equal(logs.length, 1);
});

test('ledger view omits discovery and static text while retaining live and recent work and policy', async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['worker']);
  for (let i = 0; i < 20; i++) {
    await store.createWorkOrder(session.sessionId, {
      workOrderId: `ledger_${i}`, title: `中文工单 ${i}`, status: i < 18 ? 'running' : 'completed',
      ownerKind: 'super_master', targetHostIds: ['worker'], resultPreview: '进展摘要',
    });
  }
  for (const query of ['view=ledger', 'compact=1']) {
    const response = await handleSuperMasterDirectory(makeReq({
      headers: { cookie }, url: `http://localhost/api/super-master/directory?${query}`,
    }));
    assert.equal(response.status, 200);
    assert.equal(response.headers['Cache-Control'], 'no-store');
    assert.equal(response.jsonBody.view, 'ledger');
    assert.equal(response.jsonBody.activeWorkOrders.length, 18);
    assert.deepEqual(response.jsonBody.referenceableSessions, []);
    assert.deepEqual(response.jsonBody.agents, []);
    assert.deepEqual(response.jsonBody.scheduledTasks, []);
    assert.equal(response.jsonBody.policyActions, undefined);
    assert.ok(response.jsonBody.policy.actionRules);
    assert.ok(toolBytes(response.jsonBody) < 16000);
  }
});

test('directory trims reference and scheduled previews before returning a flagged minimum ledger', async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['worker']);
  const node = await store.getAgentNode('worker');
  store.hosts.get('worker').scheduledTasks = [{
    taskId: 'schedule', title: '计划任务'.repeat(100), summary: '计划产物摘要'.repeat(5000),
  }];
  await store.createWorkOrder(session.sessionId, {
    workOrderId: 'kept_live', title: '活跃工单', status: 'running', targetHostIds: ['worker'],
  });
  const trimmed = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(trimmed.status, 200);
  assert.equal(trimmed.jsonBody.scheduledTaskPreviewsTruncated, true);
  assert.ok((trimmed.jsonBody.scheduledTasks[0].summary || '').length <= 80);
  store.hosts.get('worker').scheduledTasks = [];
  store.agentNodes.set('worker', { ...node, displayName: '不可压缩的发现元数据'.repeat(5000) });
  const skeleton = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(skeleton.status, 200);
  assert.equal(skeleton.jsonBody.directoryMetadataTruncated, true);
  assert.equal(skeleton.jsonBody.activeWorkOrders[0].workOrderId, 'kept_live');
  assert.ok(toolBytes(skeleton.jsonBody) < 16000);
});

test('system prompt requires capability-first routing and bounded parallel autonomous recovery', () => {
  for (const delegationMode of ['strict', 'prefer_delegate']) {
    const prompt = buildSuperMasterSystemPrompt({ delegationMode });
    assert.match(prompt, /toolchains readiness, pushHealth.*same repository take priority over idleness/);
    assert.match(prompt, /parallel isolated worktrees on one capable node/);
    assert.match(prompt, /Python\/Node\/venv\/CLI\/PATH/);
    assert.match(prompt, /immediately reroute.*AND dispatch a parallel bounded user-space self-heal.*without asking a human/);
    assert.match(prompt, /persisted work-order history.*at most one.*per node and defect within 24 hours/);
    assert.match(prompt, /L1\/L2 工程选型.*低风险平台缺陷.*按当前权限和派单策略推进/);
    assert.match(prompt, /do not loop or bypass approvals, obtain new credentials or expand permissions/);
    assert.match(prompt, /OAuth\/2FA.*不可逆破坏操作/);
  }
});

test('six-node tool payloads keep twenty live order pointers below 16,000 UTF-8 bytes', async (t) => {
  const hosts = Array.from({ length: 6 }, (_, index) => `routing-host-${index}`);
  const { store, cookie, session } = await createAskFixture(t, hosts);
  const room = await store.createSession({
    sessionId: 'routing-project-group', kind: 'room', memberId: 'owner', participants: hosts,
    title: '项目交付与验收', projectRepo: { repo: 'alice/project', ref: 'main' }, leadHostId: hosts[0],
  });
  const preview = '已完成发布前验证，等待本次提交的持续集成与独立验收。'.repeat(20);
  for (const [index, hostId] of hosts.entries()) {
    const adapterType = index % 2 ? 'dsh' : 'copilot-cli';
    await store.saveAgentNode({ ...await store.getAgentNode(hostId), adapterType });
    await store.upsertHost({
      hostId, adapterType, version: '0.1.1', activeTurnsCount: index % 2,
      models: Array.from({ length: 18 }, (_, i) => `provider/production-available-model-variant-${i}`),
      workspaceTree: [
        { workspaceId: 'project', title: 'Project', path: '/fixtures/development/workspaces/sample/repos/alice/project',
          git: { repo: 'alice/project', remoteHost: 'github.com', canGitPush: true, pushHealth: 'ok', ghUser: 'alice' } },
        ...Array.from({ length: 4 }, (_, i) => ({
          workspaceId: `scratch-${i}`, title: '普通目录'.repeat(5),
          path: `/fixtures/development/workspaces/scratch/临时项目与历史实验记录/${i}`,
        })),
      ],
      controlPlane: { autoUpdateEnabled: true, sdkAvailable: true, scopedTools: true,
        toolchains: { node: '22.14', git: '2.47', gh: 'auth:alice' },
        probes: { githubApi: { ok: true }, githubWrite: { ok: true } } },
      mcpServers: [{ serverId: 'workiq', displayName: 'WorkIQ', status: 'auth_required', authenticated: false }],
    });
  }
  store.hosts.get(hosts[5]).lastSeenAt = new Date(Date.now() - ONLINE_TTL_MS * 2).toISOString();
  for (let i = 0; i < 20; i++) {
    const hostId = hosts[i % (hosts.length - 1)];
    await store.createWorkOrder(room.sessionId, {
      workOrderId: `wo_routing_${i}`, roomId: room.sessionId, title: `发布前验证与交付回执第 ${i} 批`,
      status: i % 2 ? 'running' : 'completed', verificationStatus: i % 2 ? 'pending_delivery' : 'pending_verification',
      createdAt: new Date(Date.UTC(2026, 11, 15, 8, i)).toISOString(),
      dispatchedBySuperMasterSessionId: session.sessionId, targetHostIds: [hostId],
      acceptanceCriteria: [preview], appends: [{ status: 'completed', resultPreview: preview }],
      nodes: { [hostId]: { hostId, status: i % 2 ? 'running' : 'completed', execSessionId: `exec_routing_${i}`,
        displayName: '开发与验证节点', resultPreview: preview } },
      ...(i === 0 ? { prNumber: 123, prUrl: 'https://github.com/alice/project/pull/123', headSha: 'a'.repeat(40),
        followupHook: { followupId: 'routing-followup', status: 'waiting', nextGoal: preview },
        pivotRoot: { roomId: room.sessionId, workOrderId: 'wo_routing_root' } } : {}),
    });
  }
  const headers = { cookie };
  const params = { sessionId: room.sessionId };
  const list = await handleListWorkOrders(makeReq({ headers, params, query: new URLSearchParams('compact=true&status=active&limit=20') }));
  const directory = await handleSuperMasterDirectory(makeReq({ headers }));
  const listBytes = toolBytes(list.jsonBody);
  const directoryBytes = toolBytes(directory.jsonBody);
  t.diagnostic(`compact list: ${listBytes} bytes; global directory: ${directoryBytes} bytes (including bridge fields)`);
  assert.equal(list.status, 200);
  assert.equal(directory.status, 200);
  assert.ok(listBytes < 16000 && directoryBytes < 16000, `over budget: list=${listBytes}, directory=${directoryBytes}`);
  assert.equal(list.jsonBody.totalCount, 20);
  assert.equal(list.jsonBody.truncated, false);
  assert.equal(list.jsonBody.workOrders.length, 20);
  for (const order of list.jsonBody.workOrders) {
    assert.equal(order.roomId, room.sessionId);
    assert.ok(order.verificationStatus);
    assert.ok(order.nodes[order.targetHostIds[0]].execSessionId);
    assert.ok(Array.from(order.latestResultPreview || '').length <= 120);
    assert.equal(order.summary, undefined);
  }
  const ready = list.jsonBody.workOrders.find((order) => order.workOrderId === 'wo_routing_0');
  assert.equal(ready.prUrl, 'https://github.com/alice/project/pull/123');
  assert.equal(ready.followup.followupId, 'routing-followup');
  assert.equal(ready.pivotRoot.workOrderId, 'wo_routing_root');
  const detail = await handleGetWorkOrder(makeReq({ headers, params: { ...params, workOrderId: ready.workOrderId } }));
  assert.deepEqual(detail.jsonBody.summary.acceptanceCriteria, [preview]);
  assert.equal(detail.jsonBody.workOrder.appends[0].resultPreview, preview);
  const { agents, groups, activeWorkOrders, pendingVerifications } = directory.jsonBody;
  assert.equal(agents.length, 6);
  assert.equal(directory.jsonBody.agentModelsTruncated, true);
  assert.equal(activeWorkOrders.length, 20);
  assert.equal(pendingVerifications.length, 10);
  assert.deepEqual(new Set(pendingVerifications.map(({ workOrderId }) => workOrderId)),
    new Set(activeWorkOrders.filter(({ verificationStatus }) => verificationStatus === 'pending_verification').map(({ workOrderId }) => workOrderId)));
  assert.equal(groups.find((group) => group.sessionId === room.sessionId).projectRepo.repo, 'alice/project');
  for (const [index, hostId] of hosts.entries()) {
    const card = agents.find((agent) => agent.hostId === hostId);
    assert.equal(card.online, index !== 5);
    assert.equal(card.activeTurnsCount, index % 2);
    assert.equal(card.busy, index % 2 === 1);
    assert.equal(card.version, '0.1.1');
    assert.equal(typeof card.updateAvailable, 'boolean');
    assert.equal(card.controlPlane.toolchains.gh, 'auth:alice');
    assert.equal(card.controlPlane.probes.githubApi.ok, true);
    assert.equal(card.controlPlane.canCreatePr, true);
    assert.deepEqual(card.controlPlane.ghPrOwners, ['alice']);
    assert.equal(card.mcpServers.find((server) => server.serverId === 'workiq').authenticated, false);
    const workspace = card.workspaces.find((ws) => ws.workspaceId === 'project');
    assert.equal(workspace.git.repo, 'alice/project');
    assert.equal(workspace.git.pushHealth, 'ok');
  }
  for (let i = 20; i < 50; i++) {
    await store.createWorkOrder(room.sessionId, {
      workOrderId: `wo_routing_${i}`, roomId: room.sessionId, title: preview, status: 'running',
      createdAt: new Date(Date.UTC(2026, 11, 15, 8, i)).toISOString(),
      targetHostIds: [hosts[0]], nodes: { [hosts[0]]: { status: 'running', execSessionId: `exec_routing_${i}` } },
    });
  }
  const largeList = await handleListWorkOrders(makeReq({ headers, params, query: new URLSearchParams('compact=1&limit=50') }));
  assert.equal(largeList.status, 200);
  assert.ok(toolBytes(largeList.jsonBody) < 16000);
  assert.equal(largeList.jsonBody.totalCount, 50);
  assert.equal(largeList.jsonBody.truncated, true);
  assert.equal(largeList.jsonBody.workOrders[0].workOrderId, 'wo_routing_49');
});

test('24 live orders preserve every online capability card under heavy metadata and terminal history pressure', async (t) => {
  const hosts = Array.from({ length: 12 }, (_, i) => `capable-${i}`);
  const { store, cookie, session } = await createAskFixture(t, hosts);
  for (const [index, hostId] of hosts.entries()) {
    await store.saveAgentNode({ ...await store.getAgentNode(hostId), adapterType: index % 2 ? 'dsh' : 'copilot-cli',
      roles: ['verifier', 'ci'], mutedDefects: ['gh_unauth:alice'] });
    await store.upsertHost({
      hostId, adapterType: index % 2 ? 'dsh' : 'copilot-cli', activeTurnsCount: index % 3,
      controlPlane: { sdkAvailable: true, scopedTools: true, autoUpdateEnabled: true,
        toolchains: { node: '22.14', git: '2.47', python: '3.12', gh: 'auth:alice', dotnet: '10.0', playwright: '1.57' },
        ghPrOwners: ['alice'], canCreatePr: true },
      workspaceTree: Array.from({ length: 5 }, (_, i) => ({
        workspaceId: `workspace-${i}`, title: 'Workspace', path: 'C:\\long\\'.repeat(30),
        git: { repo: `alice/project-${i}`, remoteHost: 'github.com', canGitPush: true, pushHealth: 'ok', ghUser: 'alice' },
      })),
      models: Array.from({ length: 20 }, (_, i) => `model-${i}-${'x'.repeat(200)}`),
      mcpServers: Array.from({ length: 20 }, (_, i) => ({
        serverId: `server-${i}`, displayName: 'Connected MCP'.repeat(20), authenticated: true, status: 'connected',
      })),
      scheduledTasks: [{ taskId: `task-${hostId}`, title: 'Task', summary: 'metadata'.repeat(500) }],
    });
  }
  for (let i = 0; i < 39; i++) {
    await store.createWorkOrder(session.sessionId, {
      workOrderId: `pressure-${i}`, status: i < 24 ? (i % 2 ? 'running' : 'completed') : 'completed',
      ...(i < 24 && i % 2 === 0 ? { verificationStatus: 'pending_verification' } : {}),
      title: `Live task ${i}`, targetHostIds: [hosts[i % hosts.length]], ownerKind: 'super_master',
      dispatchedBySuperMasterSessionId: session.sessionId, resultPreview: 'full progress'.repeat(100),
    });
  }
  const response = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(response.status, 200, `minimum directory: ${response.jsonBody.requiredBytes} bytes`);
  assert.ok(toolBytes(response.jsonBody) < 16000);
  assert.equal(response.jsonBody.agentCapabilitiesCompacted, true);
  assert.ok(response.jsonBody.agents.some((agent) => agent.workspacesFromHostId));
  assert.deepEqual(new Set(response.jsonBody.agents.map((agent) => agent.hostId)), new Set(hosts));
  assert.equal(response.jsonBody.activeWorkOrders.length, 24);
  assert.equal(response.jsonBody.pendingVerifications.length, 12);
  assert.equal(response.jsonBody.delegatedWorkOrders.length, 24);
  for (const card of response.jsonBody.agents) {
    assert.equal(card.online, true);
    assert.equal(card.sdkAvailable, true);
    assert.equal(card.readonlyCapable, true);
    assert.equal(card.controlPlane.toolchains.dotnet, '10.0');
    assert.equal(card.controlPlane.toolchains.playwright, '1.57');
    assert.deepEqual(card.controlPlane.ghPrOwners, ['alice']);
    assert.equal(card.controlPlane.canCreatePr, true);
    assert.deepEqual(card.roles, ['verifier', 'ci']);
    assert.deepEqual(card.mutedDefects, ['gh_unauth:alice']);
    const workspaces = card.workspacesFromHostId
      ? response.jsonBody.agents.find((agent) => agent.hostId === card.workspacesFromHostId).workspaces
      : card.workspaces;
    assert.equal(workspaces.length, 5);
    assert.ok(workspaces.every((ws) => ws.git.canGitPush && ws.git.canCreatePr && ws.git.pushHealth === 'ok'));
    assert.equal(card.mcpSummary.total, 20);
    assert.equal(card.busy, card.activeTurnsCount > 0);
    assert.equal(Object.hasOwn(card, 'loadState'), false);
    assert.equal(Object.hasOwn(card, 'maxConcurrency'), false);
  }
  t.diagnostic(`12 online nodes + 24 live orders: ${Buffer.byteLength(JSON.stringify(response.jsonBody))} UTF-8 bytes`);
});

test('both adapters distinguish SSH push from owner-aware noninteractive PR readiness', async (t) => {
  const { store, cookie } = await createAskFixture(t, ['dsh', 'copilot-cli']);
  for (const hostId of ['dsh', 'copilot-cli']) {
    for (const [ghPrOwners, canCreatePr, activeLogin, expected, githubProfileReady] of [
      [[], false, 'unauth', false], [['bob_work'], true, 'auth:bob_work', false],
      [['alice'], true, 'auth:alice', true], [['alice'], false, 'auth:alice', false],
      [['bob_work', 'alice'], true, 'auth:bob_work', true],
      [['bob_work', 'alice'], true, 'auth:alice', true],
      [['alice'], true, 'unauth', true],
      [['alice'], true, 'auth:alice', false, false],
    ]) {
      const response = await handleHostHeartbeat(makeReq({
        headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': hostId },
        body: { adapterType: hostId, controlPlane: { ghPrOwners, canCreatePr,
          toolchains: { node: '22.14', git: '2.47', python: null, gh: activeLogin } },
          workspaceTree: [{ workspaceId: 'repo', git: { repo: 'alice/project', remoteHost: 'github.com',
            pushHealth: 'ok', canGitPush: true, canCreatePr: true, githubProfileReady,
            pushTransport: 'ssh', sshIdentityVerified: true, pushHealthReason: 'ssh_push_only_no_gh_pr' } },
          { workspaceId: 'legacy', git: { repo: 'alice/legacy', remoteHost: 'github.com',
            pushTransport: 'ssh', pushHealth: 'ok', canGitPush: true } },
          { workspaceId: 'enterprise', git: { repo: 'alice/project', remoteHost: 'git.example.com',
            pushHealth: 'ok', canCreatePr: true } }] },
      }));
      assert.equal(response.status, 200);
      const directory = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
      const card = directory.jsonBody.agents.find((agent) => agent.hostId === hostId);
      assert.deepEqual(card.controlPlane.ghPrOwners, ghPrOwners);
      const git = card.workspaces.find((ws) => ws.workspaceId === 'repo').git;
      assert.equal(card.workspaces.find((ws) => ws.workspaceId === 'enterprise').git.canCreatePr, false);
      assert.equal(git.canGitPush, true);
      assert.equal(git.canCreatePr, expected, 'unverified workspace claims cannot override host PR readiness');
      assert.equal(git.pushHealthReason, expected ? undefined : 'ssh_push_only_no_gh_pr');
      const { git: legacy } = card.workspaces.find((ws) => ws.workspaceId === 'legacy');
      assert.equal(legacy.pushHealth, 'warning');
      assert.equal(legacy.canGitPush, false);
      assert.equal(legacy.pushHealthReason, 'ssh_identity_unverified');
    }
  }
  await store.saveGithubConfig('owner', { bindings: { 'alice/project': { profileId: 'release-profile' } } });
  for (const [status, expected] of [['auth_required', false], ['authenticated', true]]) {
    const response = await handleHostHeartbeat(makeReq({
      headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'dsh' },
      body: { adapterType: 'dsh',
        controlPlane: { ghPrOwners: ['alice'], canCreatePr: true },
        githubAuth: { cliAvailable: true, profiles: [
          { profileId: 'release-profile', host: 'github.com', login: 'alice', status },
        ] },
        workspaceTree: [{ workspaceId: 'repo', git: {
          repo: 'alice/project', remoteHost: 'github.com', githubProfileReady: !expected,
        } }],
      },
    }));
    assert.equal(response.status, 200);
    const directory = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
    assert.equal(directory.jsonBody.agents.find((agent) => agent.hostId === 'dsh')
      .workspaces.find((ws) => ws.workspaceId === 'repo').git.canCreatePr, expected);
  }
  assert.deepEqual(normalizeControlPlaneTelemetry({ ghPrOwners: ['ghp_secret', 'alice', 'alice'], canCreatePr: true }),
    { ghPrOwners: ['alice'], canCreatePr: true });
  assert.deepEqual(normalizeControlPlaneTelemetry({ ghPrOwners: [], canCreatePr: true }),
    { ghPrOwners: [], canCreatePr: false });
});

test('owner PATCH persists roles and muted defects, survives heartbeats and supports explicit clearing', async (t) => {
  const { store, cookie } = await createAskFixture(t, ['worker']);
  const patch = (body, headers = { cookie }) => handleAdminUpdateAgent(makeReq({ headers, params: { agentId: 'worker' }, body }));
  assert.equal((await patch({ roles: ['readonly', 'verifier'], mutedDefects: ['gh_unauth:alice'] })).status, 200);
  assert.equal((await patch({ displayName: 'Renamed' })).status, 200);
  await handleHostHeartbeat(makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'worker' },
    body: { roles: ['admin'], mutedDefects: [] },
  }));
  const card = (await handleSuperMasterDirectory(makeReq({ headers: { cookie } }))).jsonBody.agents[0];
  assert.deepEqual(card.roles, ['readonly', 'verifier']);
  assert.deepEqual(card.mutedDefects, ['gh_unauth:alice']);
  assert.equal((await patch({ mutedDefects: ['gh_unauth:alice'] }, {})).status, 401);
  for (const body of [{ roles: 'ci' }, { mutedDefects: [null] }, { roles: ['bad label'] }, { roles: Array(17).fill('ci') }]) {
    assert.equal((await patch(body)).status, 400);
  }
  assert.equal((await patch({ roles: [], mutedDefects: [] })).status, 200);
  assert.deepEqual((await store.getAgentNode('worker')).mutedDefects, []);
});

test('Azure Table agent operations survive replace updates and token rotation without heartbeat overrides', async () => {
  const entities = new Map();
  const store = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    authTable: {
      async getEntity(_partition, id) {
        if (!entities.has(id)) throw { statusCode: 404 };
        return entities.get(id);
      },
      async upsertEntity(entity, mode) { assert.equal(mode, 'Replace'); entities.set(entity.rowKey, entity); },
      async *listEntities() { yield* entities.values(); },
    },
  });
  await store.saveAgentNode({ agentId: 'ci', roles: ['readonly', 'ci', 'ci'], mutedDefects: ['gh_unauth:alice'] });
  await store.saveAgentNode({ agentId: 'ci', tokenHash: 'rotated-token' });
  const saved = await store.getAgentNode('ci');
  assert.deepEqual(saved.roles, ['readonly', 'ci']);
  assert.deepEqual(saved.mutedDefects, ['gh_unauth:alice']);
  assert.deepEqual((await store.listAgentNodes())[0].roles, saved.roles);
  assert.deepEqual(JSON.parse(entities.get('ci').payloadJson).mutedDefects, saved.mutedDefects);
  await store.saveAgentNode({ agentId: 'ci', roles: [], mutedDefects: [] });
  assert.deepEqual((await store.getAgentNode('ci')).roles, []);
});

async function createAskFixture(t, targets) {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-secret-super-master-batch1';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => {
    process.env = prevEnv;
    resetStoreForTest(null);
  });
  const token = 'batch1-host-token';
  const tokenHash = `sha256:${require('node:crypto').createHash('sha256').update(token).digest('hex')}`;
  for (const hostId of targets) {
    await store.saveAgentNode({ agentId: hostId, displayName: hostId, adapterType: 'copilot-cli', allowedMembers: ['owner'], tokenHash });
    await store.upsertHost({ hostId, displayName: hostId, adapterType: 'copilot-cli' });
  }
  const session = await store.createSession({
    sessionId: 'sess_sm_batch1', hostId: targets[0], memberId: 'owner', isSuperMaster: true, title: 'Super Master',
  });
  const message = await store.appendMessage(session.sessionId, { role: 'user', content: 'Check status', memberId: 'owner' });
  const cookie = makeAuthCookie('owner');
  const ask = (extra = {}) => handleSuperMasterAsk(makeReq({
    headers: { cookie }, body: {
      superMasterSessionId: session.sessionId, sourceMessageId: message.messageId,
      targets, question: 'Check status', timeoutMs: 100, ...extra,
    },
  }), { log() {} });
  const reply = (runId, hostId, body) => handleSuperMasterRunReply(makeReq({
    headers: { authorization: `Bearer ${token}`, 'x-hub-host-id': hostId }, params: { runId }, body,
  }));
  return { store, cookie, session, ask, reply };
}

test('source attempts bind the exact target and accept only claimed, host-confirmed terminal evidence', async (t) => {
  const { store, cookie, session, ask, reply } = await createAskFixture(t, ['sm', 'worker', 'legacy']);
  const runtimeId = 'c41b5dd6-70b1-42ba-8e88-9abc5b334591';
  const otherRuntime = '7bfd6671-d0d4-4804-af93-15e770fa8b05';
  const path = '/fixtures/synthetic-workspace';
  for (const hostId of ['worker', 'legacy']) {
    const heartbeat = await handleHostHeartbeat(makeReq({
      headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': hostId },
      body: { adapterType: 'copilot-cli',
        startedAt: new Date().toISOString(),
        ...(hostId === 'worker' ? { askRuntimeId: runtimeId } : {}),
        workspaceTree: [{ workspaceId: 'ws', path, git: { repo: 'sample/example' } }] },
    }));
    assert.equal(heartbeat.status, 200);
  }
  const deliveries = new Map();
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const event = JSON.parse(init.body);
    if (['super_master.ask', 'super_master.ask_bound'].includes(event.type)) deliveries.set(event.hostId, event);
    return { ok: true, status: 202 };
  });
  const invalidRepo = await ask({ projectRepo: 'https://user:fixture@github.com/sample/example' });
  assert.equal(invalidRepo.jsonBody.code, 'INVALID_PROJECT_REPO');
  assert.equal(deliveries.size, 0);
  const res = await ask({ targets: ['legacy', 'worker'], async: true, overallTimeoutMs: 75000, projectRepo: 'ssh://git@github.com/Sample/Example.git',
    workspaceId: 'ws', question: 'Synthetic question does not belong in the snapshot',
    askRuntimeId: otherRuntime, sourceAttempts: [{ hostId: 'sm' }] });
  assert.equal(res.status, 200);
  const { runId } = res.jsonBody;
  const initial = await store.getSuperMasterRun(runId);
  const [{ hostId, workspaceId, repo, requiredMcp, ...attempt }] = initial.sourceAttempts;
  assert.equal(initial.sourceAttempts.length, 1);
  assert.deepEqual({ hostId, workspaceId, repo, requiredMcp }, {
    hostId: 'worker', workspaceId: 'ws', repo: 'sample/example', requiredMcp: '',
  });
  assert.equal(attempt.runtimeId, runtimeId);
  assert.equal(deliveries.get('worker').type, 'super_master.ask_bound');
  assert.equal(deliveries.get('worker').payload.attempt.id, attempt.id);
  assert.equal(deliveries.get('legacy').type, 'super_master.ask');
  assert.equal(deliveries.get('legacy').payload.attempt, undefined);
  assert.equal(initial.superMasterSessionId, session.sessionId);
  assert.notEqual(session.hostId, hostId);
  assert.doesNotMatch(JSON.stringify(initial.sourceAttempts), /Synthetic question|synthetic-workspace/i);
  assert.doesNotMatch(JSON.stringify(res.jsonBody), /sourceAttempts|pathHash|askRuntimeId|c41b5dd6/);

  const { attempt: _binding, ...dispatchPayload } = deliveries.get('worker').payload;
  const digest = (payload) => require('node:crypto').createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const binding = { id: attempt.id, runtimeId, dispatchHash: digest(dispatchPayload) };
  assert.equal(binding.dispatchHash, attempt.dispatchHash);
  const claim = { kind: 'attempt.claim', attempt: binding, resolvedPathHash: 'a'.repeat(64) };
  const terminal = { kind: 'attempt.terminal', attempt: binding, outcome: 'cancelled' };
  assert.equal((await reply(runId, 'worker', terminal)).status, 409);
  assert.equal((await reply(runId, 'legacy', claim)).status, 409);
  assert.equal((await reply(runId, 'sm', claim)).status, 403);
  assert.equal((await reply(runId, 'worker', { ...claim, attempt: { ...binding, runtimeId: otherRuntime } })).status, 409);
  const changed = digest({ ...dispatchPayload, prompt: 'Other question', allowWrite: true });
  assert.equal((await reply(runId, 'worker', { ...claim, attempt: { ...binding, dispatchHash: changed } })).status, 409);
  assert.equal((await reply(runId, 'worker', { status: 'failed', error: 'login required' })).status, 409);

  await store.upsertHost({ hostId: 'worker', askRuntimeId: otherRuntime });
  assert.equal((await reply(runId, 'worker', claim)).status, 409, 'an earlier runtime cannot claim on another runtime’s heartbeat');
  await store.upsertHost({ hostId: 'worker', askRuntimeId: runtimeId });
  const host = store.hosts.get('worker');
  const workspaceTree = host.workspaceTree;
  await store.upsertHost({ hostId: 'worker', workspaceTree: [] });
  assert.equal((await reply(runId, 'worker', claim)).status, 409, 'a removed workspace does not fall back');
  await store.upsertHost({ hostId: 'worker', workspaceTree });
  const claims = await Promise.all([reply(runId, 'worker', claim), reply(runId, 'worker', claim)]);
  assert.deepEqual(claims.map((r) => r.status).sort(), [200, 409]);
  const { claimId } = claims.find((r) => r.status === 200).jsonBody;
  const bound = { ...binding, claimId };
  const successful = await reply(runId, 'legacy', { status: 'ok', answer: 'First source retained' });
  assert.equal(successful.status, 200);
  const noProof = await store.mutateSuperMasterRun(runId, (run) => ({
    ...run, deadlineAt: new Date(Date.now() - 1).toISOString(),
    results: run.results.map((r) => r.hostId === 'worker' ? { ...r, status: 'timeout' } : r),
  }));
  assert.equal(noProof.sourceAttempts[0].terminal, undefined);
  assert.equal((await reply(runId, 'worker', { status: 'ok', attempt: bound, answer: 'Late answer' })).status, 409);
  assert.equal((await reply(runId, 'worker', { ...terminal, attempt: { ...bound, claimId: otherRuntime } })).status, 409);
  assert.equal((await reply(runId, 'worker', { ...terminal, attempt: bound })).status, 200);
  assert.equal((await reply(runId, 'worker', { ...terminal, attempt: bound })).status, 200);
  assert.equal((await reply(runId, 'worker', { ...terminal, attempt: bound, outcome: 'failed' })).status, 409);
  assert.equal((await reply(runId, 'worker', { kind: 'attempt.recovered', attempt: bound })).status, 400);
  const final = await store.getSuperMasterRun(runId);
  assert.equal(final.sourceAttempts[0].terminal.outcome, 'cancelled');
  assert.equal(final.results.find((r) => r.hostId === 'worker').status, 'timeout');
  assert.equal(final.results.find((r) => r.hostId === 'legacy').answer, 'First source retained');
});

const SOURCE_RUNTIME = '9ca78777-389d-4c8f-9f96-24bd914dd64f';
const REPLACEMENT_RUNTIME = '9cb1a38f-bff5-4809-a27f-66a579223ba4';
const sourceWorkspace = { workspaceId: 'ws', path: '/fixtures/workspace', git: { repo: 'sample/example' } };
const sourceHeartbeat = (startedAt, askRuntimeId, workspaceTree = [sourceWorkspace]) => handleHostHeartbeat(makeReq({
  headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'worker' },
  body: { adapterType: 'copilot-cli', startedAt, askRuntimeId, workspaceTree },
}));

async function sourceAttemptForTest(ask, store) {
  const res = await ask({ targets: ['worker'], async: true, overallTimeoutMs: 75000,
    projectRepo: 'sample/example', workspaceId: 'ws' });
  assert.equal(res.status, 200);
  const { runId } = res.jsonBody;
  const [{ id, runtimeId, dispatchHash }] = (await store.getSuperMasterRun(runId)).sourceAttempts;
  const claim = { kind: 'attempt.claim', attempt: { id, runtimeId, dispatchHash }, resolvedPathHash: 'a'.repeat(64) };
  return { runId, claim };
}

test('bound source claims reject changed member role or workspace identity before submission', async (t) => {
  const { store, ask, reply } = await createAskFixture(t, ['sm', 'worker']);
  const setMember = (role, workspaceKey) => {
    process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role, workspaceKey, allowedHosts: ['*'] }]);
  };
  setMember('owner', 'owner');
  await sourceHeartbeat(new Date().toISOString(), SOURCE_RUNTIME);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202 }));
  const { runId, claim } = await sourceAttemptForTest(ask, store);
  setMember('family', 'owner');
  assert.equal((await reply(runId, 'worker', claim)).status, 409);
  setMember('owner', 'other');
  assert.equal((await reply(runId, 'worker', claim)).status, 409);
  assert.equal((await store.getSuperMasterRun(runId)).sourceAttempts[0].claimId, undefined);
  setMember('owner', 'owner');
  assert.equal((await reply(runId, 'worker', claim)).status, 200);
});

test('delayed heartbeats cannot replace the bound runtime after handoff or rollback', async (t) => {
  const { store, ask } = await createAskFixture(t, ['sm', 'worker']);
  const start = Date.now() - 3000;
  const at = (delta) => new Date(start + delta).toISOString();
  assert.equal((await sourceHeartbeat(at(0), SOURCE_RUNTIME)).status, 200);
  assert.equal((await sourceHeartbeat(at(1000), REPLACEMENT_RUNTIME)).status, 200);
  assert.equal((await sourceHeartbeat(at(0), SOURCE_RUNTIME, [])).status, 409);
  assert.equal((await sourceHeartbeat(at(0), undefined, [])).status, 409);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202 }));
  const { claim } = await sourceAttemptForTest(ask, store);
  assert.equal(claim.attempt.runtimeId, REPLACEMENT_RUNTIME);
  assert.equal((await sourceHeartbeat(at(2000), undefined)).status, 200);
  assert.equal((await sourceHeartbeat(at(0), undefined, [])).status, 409);
  assert.equal((await sourceHeartbeat(at(1000), REPLACEMENT_RUNTIME)).status, 409);
  assert.ok(!(await store.listHosts()).find((h) => h.hostId === 'worker').askRuntimeId);
});

test('a clock-skewed replacement can take over an expired source runtime without reviving the predecessor', async (t) => {
  const { store } = await createAskFixture(t, ['sm', 'worker']);
  const start = Date.now() - 3000;
  const at = (delta) => new Date(start + delta).toISOString();
  assert.equal((await sourceHeartbeat(at(1000), SOURCE_RUNTIME)).status, 200);
  assert.equal((await sourceHeartbeat(at(0), REPLACEMENT_RUNTIME)).status, 409);
  store.hosts.get('worker').lastSeenAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  assert.equal((await sourceHeartbeat(at(0), REPLACEMENT_RUNTIME)).status, 200);
  assert.equal((await sourceHeartbeat(at(1000), SOURCE_RUNTIME, [])).status, 409);
  assert.equal((await sourceHeartbeat(at(0), REPLACEMENT_RUNTIME)).status, 200);
});

test('Azure heartbeat retry rechecks the runtime fence after losing the storage ETag', async () => {
  const first = { hostId: 'worker', startedAt: new Date(Date.now() - 1000).toISOString(), askRuntimeId: SOURCE_RUNTIME };
  const replacement = { ...first, startedAt: new Date().toISOString(), askRuntimeId: REPLACEMENT_RUNTIME };
  let latest = first;
  let writes = 0;
  const store = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    hostsTable: {
      async getEntity() { return { payloadJson: JSON.stringify(latest), etag: latest.askRuntimeId }; },
      async createEntity() { assert.fail('Heartbeat must not create an existing host'); },
      async updateEntity(_entity, _mode, { etag }) {
        assert.equal(++writes, 1, 'a retried stale heartbeat cannot replace the new runtime');
        assert.equal(etag, first.askRuntimeId);
        latest = replacement;
        throw { statusCode: 412 };
      },
    },
  });
  assert.equal(await store.upsertHost(first), null);
  assert.equal(writes, 1);
});

test('terminal evidence and a successful source reply stay consistent in either arrival order', async (t) => {
  const { store, ask, reply } = await createAskFixture(t, ['sm', 'worker']);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await sourceHeartbeat(new Date().toISOString(), SOURCE_RUNTIME);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202 }));
  for (const proofOrder of ['before', 'during', 'after']) {
    const { runId, claim } = await sourceAttemptForTest(ask, store);
    const grant = await reply(runId, 'worker', claim);
    assert.equal(grant.status, 200);
    const attempt = { ...claim.attempt, claimId: grant.jsonBody.claimId };
    const proof = () => reply(runId, 'worker', { kind: 'attempt.terminal', attempt, outcome: 'not_started' });
    const success = () => reply(runId, 'worker', { status: 'ok', attempt, answer: 'Synthetic answer' });
    if (proofOrder === 'during') {
      let staged = false;
      const mutate = store.mutateSuperMasterRun.bind(store);
      const mock = t.mock.method(store, 'mutateSuperMasterRun', async (...args) => {
        const updated = await mutate(...args);
        if (!staged && updated.results[0].pendingReply?.receipt?.status === 'ok') {
          staged = true;
          assert.equal((await proof()).status, 200);
        }
        return updated;
      });
      assert.equal((await success()).status, 409);
      assert.equal(staged, true);
      mock.mock.restore();
    } else {
      assert.equal((await (proofOrder === 'before' ? proof : success)()).status, 200);
      assert.equal((await (proofOrder === 'before' ? success : proof)()).status, 409);
    }
    if (proofOrder !== 'after') {
      // Cross the generic fixture's short deadline without sleeping.
      t.mock.timers.tick(101);
      const failed = await reply(runId, 'worker', { status: 'failed', attempt, error: 'Not submitted' });
      assert.equal(failed.status, 200, failed.jsonBody?.code);
    } else {
      assert.equal((await reply(runId, 'worker', { kind: 'attempt.terminal', attempt, outcome: 'completed' })).status, 200);
    }
    const saved = await store.getSuperMasterRun(runId);
    assert.equal(saved.results[0].status, proofOrder === 'after' ? 'ok' : 'failed');
  }
});

test('async ask budgets are opt-in, bounded and accept both timeout aliases', () => {
  const base = { targets: ['worker'], question: 'Status?' };
  for (const [extra, expected] of [
    [{}, 75000], [{ timeoutMs: 90000 }, 90000], [{ overallTimeoutMs: 120001 }, 120000],
    [{ overallTimeoutMs: 80000, timeoutMs: 100 }, 80000],
    [{ overallTimeoutMs: 'invalid' }, 75000], [{ timeoutMs: -1 }, 50],
  ]) {
    const result = validateSuperMasterAskPayload({ ...base, async: true, ...extra });
    assert.equal(result.ok, true);
    assert.equal(result.async, true);
    assert.equal(result.timeoutMs, expected);
    assert.equal(result.overallTimeoutMs, expected);
  }
  for (const async of [undefined, false, 'true', 1]) {
    const result = validateSuperMasterAskPayload({ ...base, async, overallTimeoutMs: 120000, timeoutMs: 50000 });
    assert.equal(result.timeoutMs, 25000);
    assert.equal(result.async, undefined);
  }
});

test('bounded ask distinguishes unsupported versions from missing runtime or version evidence', async (t) => {
  const { store, ask } = await createAskFixture(t, ['sm', 'old', 'missing-runtime', 'missing-version']);
  const startedAt = new Date().toISOString();
  for (const [hostId, version, askRuntimeId] of [
    ['old', '0.2.81', SOURCE_RUNTIME],
    ['missing-runtime', '0.9.0', undefined],
    ['missing-version', undefined, SOURCE_RUNTIME],
  ]) {
    await store.upsertHost({ hostId, version, askRuntimeId, startedAt, workspaceTree: [sourceWorkspace] });
  }
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.doesNotMatch(JSON.parse(init.body).type, /^super_master\.ask/);
    return { ok: true, status: 202 };
  });
  const result = await ask({
    targets: ['old', 'missing-runtime', 'missing-version'],
    async: true, waitMode: 'background', projectRepo: 'sample/example',
  });
  assert.equal(result.status, 200);
  assert.deepEqual(Object.fromEntries(result.jsonBody.run.results.map((source) => [
    source.hostId, [source.status, source.preflightFailure],
  ])), {
    old: ['failed', 'bounded_version_unsupported'],
    'missing-runtime': ['failed', undefined],
    'missing-version': ['failed', undefined],
  });
  assert.equal(buildCollabRunSummary({ askWaitMode: 'background', results: [
    { hostId: 'legacy', status: 'failed', preflightFailure: 'bounded_unsupported' },
  ] }).results[0].preflightFailure, undefined, 'legacy rows do not establish why preflight failed');
});

test('bounded ask returns the fast source at 25 seconds and keeps the original attempt fenced', async (t) => {
  const { store, cookie, session, reply } = await createAskFixture(t, ['sm', 'fast', 'slow']);
  const crypto = require('node:crypto');
  const { WebAgentHubBridge } = await import('../../adapters/shared/bridge.mjs');
  const dispatched = [];
  for (const [hostId, adapterType] of [['fast', 'dsh'], ['slow', 'copilot-cli']]) {
    await store.upsertHost({ hostId, adapterType, askRuntimeId: crypto.randomUUID(),
      version: '0.9.0',
      startedAt: new Date().toISOString(), workspaceTree: [sourceWorkspace] });
  }
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const event = JSON.parse(options.body);
    if (event.type === 'super_master.ask_bound') dispatched.push(event);
    return { ok: true, status: 202 };
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const original = (await store.listMessages(session.sessionId, 10))[0].messageId;
  const next = (await store.appendMessage(session.sessionId, { role: 'user', content: 'Next', memberId: 'owner' })).messageId;
  let losePost = false;
  const bridge = Object.assign(Object.create(WebAgentHubBridge.prototype), {
    _hubApiRequest: async (method, path, body) => {
      const url = new URL(path, 'https://hub.example.test');
      const req = makeReq({ url: url.href, body, headers: { cookie },
        params: { runId: url.pathname.split('/').at(-1) } });
      const { status, jsonBody } = await (method === 'POST' ? handleSuperMasterAsk(req, console, true) : handleSuperMasterRunGet(req));
      if (method === 'POST' && losePost) return { ok: false, httpStatus: 0 };
      return { ok: status < 400, httpStatus: status, code: jsonBody.code, data: jsonBody };
    },
  });
  const scope = { superMasterSessionId: session.sessionId, sourceMessageId: original,
    targets: ['fast', 'slow'], question: 'Synthetic status', projectRepo: 'sample/example', timeoutMs: 65000 };
  const started = Date.now();
  const waiting = bridge.buildSuperMasterToolSpecs({ sessionId: session.sessionId, sourceMessageId: original })
    .find((tool) => tool.name === 'ask_agents').execute(scope);
  await new Promise(setImmediate);
  assert.equal(dispatched.length, 2);
  const { runId } = dispatched[0].payload;
  losePost = true;
  const lostReplay = await bridge.askAgents({ ...scope, targets: ['slow', 'fast'], projectRepo: 'https://github.com/sample/example.git' });
  assert.equal(lostReplay.receiptRunId, runId);
  losePost = false;
  const claim = async (event) => {
    const { attempt, ...payload } = event.payload;
    const binding = { id: attempt.id, runtimeId: attempt.runtimeId,
      dispatchHash: crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex') };
    const out = await reply(runId, event.hostId, { kind: 'attempt.claim', attempt: binding, resolvedPathHash: 'a'.repeat(64) });
    assert.equal(out.status, 200);
    return { ...binding, claimId: out.jsonBody.claimId };
  };
  const fast = await claim(dispatched.find((e) => e.hostId === 'fast'));
  const slow = await claim(dispatched.find((e) => e.hostId === 'slow'));
  assert.equal((await reply(runId, 'slow', { kind: 'ask.started' })).status, 409);
  assert.equal((await reply(runId, 'fast', {
    kind: 'answer.receipt', observation: { result: 'request_timeout' },
  })).status, 409, 'a bound source cannot report without the original witness');
  assert.equal((await reply(runId, 'slow', { kind: 'attempt.started', attempt: slow })).status, 200);
  for (let i = 0; i < 25; i++) {
    t.mock.timers.tick(1000);
    if (i === 20) {
      const mutate = store.mutateSuperMasterRun.bind(store);
      let observedWhileStaging = false;
      const hook = t.mock.method(store, 'mutateSuperMasterRun', async (...args) => {
        const record = await mutate(...args);
        if (!observedWhileStaging && record.results[0].pendingReply?.receipt) {
          observedWhileStaging = true;
          assert.equal((await reply(runId, 'fast', { kind: 'answer.receipt', attempt: fast,
            observation: { result: 'request_timeout', postMs: 2 } })).status, 200);
        }
        return record;
      });
      assert.equal((await reply(runId, 'fast', { attempt: fast, answer: 'Fast evidence' })).status, 200);
      assert.equal(observedWhileStaging, true);
      hook.mock.restore();
      assert.equal((await store.getSuperMasterRun(runId)).results[0].answerDelivery.result, 'request_timeout');
    }
    await new Promise(setImmediate);
  }
  const partial = await waiting;
  assert.equal(Date.now() - started, 25000);
  assert.equal(partial.run.results.find((r) => r.hostId === 'fast').answer, 'Fast evidence');
  assert.equal(partial.run.results.find((r) => r.hostId === 'slow').executionState, 'still_running');
  assert.equal(partial.waitOutcome, 'handoff_confirmed');
  const sameMessage = bridge.askAgents({ ...scope, waitMode: 'background' });
  assert.equal((await sameMessage).runId, runId);
  await store.upsertHost({ hostId: 'fast', workspaceTree: [] });
  const revoked = await bridge.askAgents({ ...scope, receiptRunId: runId });
  assert.equal(revoked.httpStatus, 403);
  assert.equal(revoked.run, undefined);
  const revokedReplay = await bridge.askAgents({ ...scope, waitMode: 'background' });
  assert.equal(revokedReplay.httpStatus, 403);
  assert.equal(revokedReplay.run, undefined);
  await store.upsertHost({ hostId: 'fast', workspaceTree: [sourceWorkspace] });
  const duplicate = await bridge.askAgents({ ...scope, targets: ['slow'], sourceMessageId: next, waitMode: 'background' });
  assert.equal(duplicate.code, 'ASK_SCOPE_UNRESOLVED');
  assert.deepEqual(duplicate.relatedRunIds, [runId]);
  assert.equal(dispatched.length, 2);
  const nextTool = bridge.buildSuperMasterToolSpecs({ sessionId: session.sessionId, sourceMessageId: next })
    .find((tool) => tool.name === 'ask_agents');
  assert.equal((await nextTool.execute({ receiptRunId: runId })).run.results[1].executionState, 'still_running');
  const wrongSession = await bridge.askAgents({ ...scope, superMasterSessionId: 'other', receiptRunId: runId });
  assert.equal(wrongSession.code, 'ASK_RUN_SCOPE_MISMATCH');
  t.mock.timers.tick(40000);
  assert.equal((await reply(runId, 'slow', { attempt: slow, answer: 'Late sensitive answer' })).status, 409);
  assert.equal((await reply(runId, 'slow', { kind: 'attempt.terminal', attempt: slow, outcome: 'completed' })).status, 200);
  const settled = await bridge.askAgents({ ...scope, sourceMessageId: next, receiptRunId: runId });
  const source = settled.run.results.find((r) => r.hostId === 'slow');
  assert.equal(source.status, 'timeout');
  assert.equal(source.executionState, 'confirmed_stopped');
  assert.equal(source.stages.reply, 'late');
  assert.equal(source.stages.firstReplyMs, 65000);
  assert.deepEqual(settled.run.statusCounts, { ok: 1, pending: 0, timeout: 1, offline: 0, mcp_unavailable: 0, forbidden: 0, failed: 0 });
  assert.doesNotMatch(JSON.stringify(settled), /Late sensitive answer|dispatchHash|claimId|overall query deadline exceeded/);
  t.mock.timers.tick(1000);
  assert.equal((await reply(runId, 'slow', { attempt: slow, answer: 'Replay' })).status, 409);
  assert.equal((await nextTool.execute({ receiptRunId: runId })).run.results[1].stages.firstReplyMs, 65000);
});

test('fast workspace-free asks persist host ACKs and confirm handoff before late answers', async (t) => {
  const { store, cookie, session, reply } = await createAskFixture(t, ['sm', 'copilot', 'dsh']);
  const { WebAgentHubBridge } = await import('../../adapters/shared/bridge.mjs');
  const sources = new Map();
  const deliveries = [];
  let lostAck = false;
  for (const [hostId, adapterType] of [['copilot', 'copilot-cli'], ['dsh', 'dsh']]) {
    const begin = Promise.withResolvers();
    const finish = Promise.withResolvers();
    await store.upsertHost({ hostId, adapterType, version: '0.9.0', startedAt: new Date().toISOString() });
    const bridge = new WebAgentHubBridge({ hostId, adapterType, logger: { warn() {}, info() {} },
      runner: { askAttemptEvidence: true, runTurn: async ({ askLifecycle, executionMode }) => {
        assert.equal(executionMode, 'readonly');
        askLifecycle?.submitted();
        await begin.promise;
        askLifecycle?.started();
        await finish.promise;
        askLifecycle?.terminal('completed');
        return { text: `${hostId} evidence` };
      } },
    });
    bridge._githubContextForTurn = async () => null;
    bridge._hubApiRequest = async (_method, path, body) => {
      const { status, jsonBody } = await reply(path.split('/').at(-2), hostId, body);
      if (hostId === 'copilot' && body.kind === 'ask.received' && !lostAck) {
        assert.equal(status, 200);
        lostAck = true;
        return { ok: false, httpStatus: 0 };
      }
      assert.equal(status, 200, jsonBody.code);
      return { ok: true, httpStatus: status, data: jsonBody };
    };
    sources.set(hostId, { begin, finish, bridge });
  }
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const event = JSON.parse(options.body);
    if (event.type === 'super_master.ask_bounded') {
      assert.equal(event.payload.attempt, undefined);
      deliveries.push(sources.get(event.hostId).bridge.handleEnvelope(event, { fromHub: true }));
    }
    return { ok: true, status: 202 };
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const bridge = Object.assign(Object.create(WebAgentHubBridge.prototype), {
    _hubApiRequest: async (method, path, body) => {
      const url = new URL(path, 'https://hub.example.test');
      const req = makeReq({ url: url.href, body, headers: { cookie },
        params: { runId: url.pathname.split('/').at(-1) } });
      const { status, jsonBody } = await (method === 'POST' ? handleSuperMasterAsk(req, console, true) : handleSuperMasterRunGet(req));
      return { ok: status < 400, httpStatus: status, code: jsonBody.code, data: jsonBody };
    },
  });
  const sourceMessageId = (await store.listMessages(session.sessionId, 10))[0].messageId;
  const scope = { superMasterSessionId: session.sessionId, sourceMessageId,
    targets: [...sources.keys()], question: 'Status without a workspace' };
  const tick = async (ms) => { t.mock.timers.tick(ms); await new Promise(setImmediate); };
  const started = Date.now();
  const pending = bridge.askAgents(scope);
  await new Promise(setImmediate);
  assert.equal(deliveries.length, 2);
  for (let i = 0; i < 12; i++) await tick(2000);
  await tick(100);
  sources.get('copilot').begin.resolve();
  await new Promise(setImmediate);
  await tick(150);
  await tick(750);
  const foreground = await pending;
  assert.equal(Date.now() - started, 25000);
  assert.equal(foreground.ok, true);
  assert.equal(foreground.waitOutcome, 'handoff_confirmed');
  assert.equal(foreground.pending, true);
  assert.equal(lostAck, true);
  const [copilot, dsh] = foreground.run.results;
  assert.equal(copilot.executionState, 'still_running');
  assert.equal(copilot.stages.receivedMs, 0);
  assert.equal(copilot.stages.startedMs, 24100);
  assert.equal(dsh.executionState, 'unknown', 'receipt alone does not establish execution');
  assert.equal(dsh.stages.receivedMs, 0);
  assert.equal(dsh.stages.startedMs, undefined);
  assert.equal((await reply(foreground.runId, 'sm', { kind: 'ask.started' })).status, 403);
  assert.equal((await reply(foreground.runId, 'copilot', { kind: 'ask.started' })).status, 200);
  await tick(3000);
  sources.get('dsh').begin.resolve();
  await new Promise(setImmediate);
  for (const source of sources.values()) source.finish.resolve();
  await Promise.all(deliveries);
  const final = await bridge.askAgents({ ...scope, receiptRunId: foreground.runId });
  assert.equal(final.pending, false);
  assert.equal(final.run.status, 'completed');
  assert.deepEqual(final.run.results.map((r) => [r.answer, r.stages.receivedMs, r.stages.startedMs]), [
    ['copilot evidence', 0, 24100], ['dsh evidence', 0, 28000],
  ]);
  const telemetry = await handleSuperMasterAskTelemetry(makeReq({ headers: { cookie },
    url: `https://hub.example.test/api/super-master/ask-telemetry?runId=${foreground.runId}` }));
  assert.equal(telemetry.jsonBody.timing.receivedMs.observed, 2);
  assert.equal(telemetry.jsonBody.timing.startedMs.observed, 2);
});

test('bounded ask storage atomically fences overlapping Azure reservations and releases only resolved sources', async () => {
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  const entities = new Map();
  let version = 0;
  const fail = (statusCode) => Object.assign(new Error('Synthetic conflict'), { statusCode });
  store.sessionsTable = {
    async getEntity(partitionKey, rowKey) {
      assert.equal(partitionKey, 'smr');
      if (!entities.has(rowKey)) throw fail(404);
      return structuredClone(entities.get(rowKey));
    },
    async submitTransaction(actions) {
      for (const [kind, entity, , condition] of actions) {
        assert.equal(entity.partitionKey, 'smr');
        const current = entities.get(entity.rowKey);
        if (kind === 'create' && current) throw fail(409);
        if (kind === 'update' && condition?.etag !== current?.etag) throw fail(412);
      }
      for (const [, entity] of actions) entities.set(entity.rowKey, { ...entity, etag: String(++version) });
    },
  };
  const ask = (runId, sourceMessageId) => ({
    runId, superMasterSessionId: 'sm', sourceMessageId, askWaitMode: 'fast',
    deadlineAt: new Date(Date.now() - 1).toISOString(),
    results: [{ hostId: 'source', status: 'pending' }],
  });
  const scopes = [{ hostId: 'source', key: 'scope_fixture' }];
  const original = ask('smr_a', 'message_a');
  const later = ask('smr_b', 'message_b');
  const [first, collision] = await Promise.all([
    store.reserveSuperMasterAsk(original, scopes), store.reserveSuperMasterAsk(later, scopes),
  ]);
  assert.equal(first.created.runId, 'smr_a');
  assert.deepEqual(collision.blocked, ['smr_a']);
  assert.equal((await store.reserveSuperMasterAsk(original, scopes)).existing.sourceMessageId, 'message_a');
  const row = entities.get('smr_a');
  row.payloadJson = JSON.stringify({ ...original,
    results: [{ hostId: 'source', status: 'timeout' }],
    sourceAttempts: [{ hostId: 'source', terminal: { outcome: 'cancelled' } }],
  });
  assert.equal((await store.reserveSuperMasterAsk(later, scopes)).created.runId, 'smr_b');
  assert.equal((await store.reserveSuperMasterAsk(original, scopes)).existing.runId, 'smr_a');
});

test('bounded ask telemetry is read-only and counts all authorized selected targets, including missing observations', async (t) => {
  const { store, ask, cookie, reply } = await createAskFixture(t, ['fast', 'silent', 'other']);
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner' }, { memberId: 'other', role: 'family', allowedHosts: ['*'] },
  ]);
  for (const hostId of ['fast', 'silent']) await store.upsertHost({ hostId, version: '0.9.0' });
  const dispatches = [];
  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    dispatches.push(JSON.parse(opts.body));
    return { ok: true, status: 202 };
  });
  t.mock.timers.enable({ apis: ['Date'] });
  const { jsonBody: { runId } } = await ask({ targets: ['fast', 'silent'], async: true, waitMode: 'fast', timeoutMs: 65000 });
  assert.equal(dispatches[0].payload.answerReceiptTelemetry, true);
  const post = (hostId, observation) => reply(runId, hostId, { kind: 'answer.receipt', observation });
  assert.equal((await post('other', { result: 'http_acknowledged' })).status, 403);
  assert.equal((await post('fast', { result: 'private diagnostic' })).status, 400);
  assert.equal((await reply(runId, 'fast', { answer: 'Private answer', deadlineBound: true })).status, 200);
  const observation = { result: 'request_timeout', postMs: 8, runnerDurationMs: 10, runnerTtftMs: -1,
    detail: 'Private diagnostic', arbitraryMs: 5 };
  assert.equal((await post('fast', observation)).status, 200);
  assert.equal((await post('fast', { result: 'http_acknowledged' })).status, 409);
  const prior = await store.getSuperMasterRun(runId);
  assert.doesNotMatch(JSON.stringify(prior), /Private diagnostic|arbitraryMs|runnerTtftMs/);
  const later = `smr_${'b'.repeat(60)}`;
  await store.saveSuperMasterRun({ ...prior, runId: later, answerReceiptTelemetry: undefined,
    results: [{ hostId: 'silent', status: 'pending' }] });
  assert.equal((await reply(later, 'silent', { kind: 'answer.receipt', observation })).status, 409);
  const foreign = `smr_${'c'.repeat(60)}`;
  await store.saveSuperMasterRun({ ...prior, runId: foreign, memberId: 'other' });
  const origin = await store.getSession(prior.superMasterSessionId);
  const azure = Object.create(AzureStorageStore.prototype);
  const provisioning = t.mock.fn(async () => {});
  azure.sessionsTable = {
    createTable: provisioning,
    async getEntity(partitionKey, key) {
      if (partitionKey === 'session' && key === origin.sessionId) return { payloadJson: JSON.stringify(origin) };
      const record = partitionKey === 'smr' ? store.superMasterRuns.get(key) : null;
      if (record) return { payloadJson: JSON.stringify(record), timestamp: record.updatedAt };
      throw Object.assign(new Error('Missing'), { statusCode: 404 });
    },
  };
  azure.authTable = { createTable: provisioning, async getEntity(_partitionKey, key) {
    return { payloadJson: JSON.stringify(store.agentNodes.get(key)) };
  } };
  azure.hostsTable = { createTable: provisioning };
  azure.messagesTable = { createTable: provisioning };
  azure.blobContainer = { createIfNotExists: provisioning };
  for (const method of ['getSuperMasterRun', 'getSession', 'getAgentNode']) {
    t.mock.method(store, method, azure[method].bind(azure));
  }
  const read = (ids, memberCookie = cookie) => handleSuperMasterAskTelemetry(makeReq({
    headers: { cookie: memberCookie },
    url: `http://localhost/api/super-master/ask-telemetry?${new URLSearchParams(ids.map((id) => ['runId', id]))}`,
  }));
  for (const method of ['listSuperMasterRuns', 'listHosts', 'listAgentNodes', 'mutateSuperMasterRun', 'appendMessage']) {
    t.mock.method(store, method, async () => assert.fail(`Unexpected ${method}`));
  }
  const before = dispatches.length;
  const stats = await read([runId, later, runId]);
  assert.equal(stats.status, 200);
  assert.deepEqual(stats.jsonBody.population, { kind: 'selected_bounded_runs', runs: 2, sources: 3, receiptEnabledSources: 2 });
  assert.equal(stats.jsonBody.status.ok, 1);
  assert.equal(stats.jsonBody.status.pending, 2);
  assert.equal(stats.jsonBody.serverReply.stored, 1);
  assert.equal(stats.jsonBody.clientReceipt.request_timeout, 1,
    'client uncertainty does not erase a server-confirmed store');
  assert.equal(stats.jsonBody.clientReceipt.unknown, 2);
  assert.deepEqual(stats.jsonBody.timing.runnerDurationMs, { observed: 1, meanMs: 10, maxMs: 10 });
  assert.equal(stats.jsonBody.timing.runnerTtftMs.observed, 0);
  assert.doesNotMatch(JSON.stringify(stats.jsonBody), /Private|fast|silent|other|sess_sm|smr_/);
  assert.equal((await read([runId], makeAuthCookie('other'))).status, 404);
  assert.equal((await read([runId, foreign])).status, 404);
  assert.equal((await read(Array.from({ length: 9 }, () => runId))).status, 400);
  origin.isSuperMaster = false;
  assert.equal((await read([runId])).status, 404);
  assert.equal(provisioning.mock.callCount(), 0);
  assert.equal(dispatches.length, before);
});

test('bounded ask stable polling performs no Azure writes and recovers final notification without rewriting the run', async (t) => {
  const hosts = ['fast', 'second', 'slow'];
  const { store, ask, cookie, reply, session } = await createAskFixture(t, hosts);
  for (const hostId of hosts) await store.upsertHost({ hostId, version: '0.9.0' });
  let cardPushes = 0;
  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    if (JSON.parse(opts.body).type === 'super_master.run') cardPushes++;
    return { ok: true, status: 202 };
  });
  t.mock.timers.enable({ apis: ['Date'] });
  const { jsonBody: { runId } } = await ask({ async: true, waitMode: 'fast', timeoutMs: 65000 });
  const azure = Object.create(AzureStorageStore.prototype);
  azure._ensureInit = async () => {};
  let row = { payloadJson: JSON.stringify(await store.getSuperMasterRun(runId)), etag: '0' };
  let writes = 0;
  let conflicts = 0;
  let lateObservationCommit = false;
  azure.sessionsTable = {
    async getEntity(partitionKey, key) {
      assert.deepEqual([partitionKey, key], ['smr', runId]);
      return { ...row };
    },
    async updateEntity(entity, mode, { etag }) {
      assert.equal(mode, 'Replace');
      if (row.etag !== etag) {
        conflicts++;
        throw Object.assign(new Error('Synthetic conflict'), { statusCode: 412 });
      }
      if (lateObservationCommit) t.mock.timers.tick(2);
      row = { ...entity, etag: String(++writes), timestamp: new Date().toISOString() };
    },
  };
  t.mock.method(store, 'getSuperMasterRun', azure.getSuperMasterRun.bind(azure));
  t.mock.method(store, 'mutateSuperMasterRun', azure.mutateSuperMasterRun.bind(azure));
  const poll = () => handleSuperMasterRunGet(makeReq({ headers: { cookie }, params: { runId } }));
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(1000);
    assert.equal((await poll()).jsonBody.pending, true);
  }
  assert.equal(writes, 0);
  const [ack, second, p1, p2] = await Promise.all([
    reply(runId, 'fast', { answer: 'Accepted' }), reply(runId, 'second', { answer: 'Also accepted' }), poll(), poll(),
  ]);
  assert.deepEqual([ack.status, second.status], [200, 200]);
  assert.equal(p1.jsonBody.pending && p2.jsonBody.pending, true);
  assert.ok(conflicts > 0);
  assert.equal(writes, 6, 'only reservation, staging and promotion per reply');
  t.mock.timers.tick(53000);
  const fail = t.mock.method(store, 'appendMessage', async () => { throw new Error('Synthetic interruption'); });
  assert.equal((await poll()).jsonBody.pending, false);
  assert.equal(writes, 7, 'only the deadline transition writes');
  fail.mock.restore();
  const final = await poll();
  assert.deepEqual(final.jsonBody.run.results.map(({ status }) => status), ['ok', 'ok', 'timeout']);
  assert.equal(final.jsonBody.run.results[0].answer, 'Accepted');
  assert.equal(final.jsonBody.run.results[1].answer, 'Also accepted');
  assert.ok(await store.getMessage(session.sessionId, `smrun_${runId}`));
  assert.equal(cardPushes, 2, 'missing durable terminal card triggers another notification');
  const append = t.mock.method(store, 'appendMessage', async () => assert.fail('Unexpected terminal card write'));
  assert.equal((await poll()).jsonBody.warnings, undefined);
  assert.equal(append.mock.callCount(), 0);
  assert.equal(writes, 7);
  assert.equal(cardPushes, 2);
  const latest = await store.getSuperMasterRun(runId);
  t.mock.timers.setTime(Date.parse(latest.deadlineAt) + 119999);
  lateObservationCommit = true;
  assert.equal((await reply(runId, 'slow', { kind: 'answer.receipt', observation: { result: 'request_timeout' } })).status, 409);
  assert.equal((await store.getSuperMasterRun(runId)).results[2].answerDelivery, undefined);

  let pointReads = 0;
  azure.messagesTable = {
    async getEntity(partitionKey, rowKey) {
      pointReads++;
      assert.equal(partitionKey, session.sessionId);
      assert.equal(rowKey, `!m1ismrun_${runId}`.slice(0, 68));
      throw Object.assign(new Error('Synthetic message-store outage'), { statusCode: 503 });
    },
  };
  t.mock.method(store, 'getMessage', azure.getMessage.bind(azure));
  const readback = await poll();
  assert.equal(pointReads, 1);
  assert.equal(readback.status, 200);
  assert.deepEqual(readback.jsonBody.warnings, ['card_delivery_unconfirmed']);
});

test('bounded ask uses a rollback-safe event for upgraded unbound targets only', async (t) => {
  const { store, ask, reply } = await createAskFixture(t, ['modern', 'legacy']);
  await store.upsertHost({ hostId: 'modern', version: '0.9.0' });
  const events = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    events.push(JSON.parse(options.body));
    return { ok: true, status: 202 };
  });
  const { jsonBody: { runId, run } } = await ask({ async: true, waitMode: 'fast', overallTimeoutMs: 65000 });
  assert.match(runId, /^smr_[0-9a-f]{60}$/);
  assert.equal(run.results.find((r) => r.hostId === 'legacy').executionState, 'unknown');
  assert.equal(run.results.find((r) => r.hostId === 'legacy').status, 'failed');
  assert.deepEqual(events.map((event) => event.type), ['super_master.ask_bounded']);
  assert.equal((await reply(runId, 'modern', { status: 'forbidden', error: 'Synthetic private diagnostic',
    answer: 'Synthetic answer that must not be retained', deadlineBound: true })).status, 200);
  const stored = await store.getSuperMasterRun(runId);
  assert.doesNotMatch(JSON.stringify(stored), /Synthetic private diagnostic|Synthetic answer that must not be retained/);
});

test('bounded ask rejects readback and new dispatch after the member loses the originating host', async (t) => {
  const { store, reply } = await createAskFixture(t, ['origin', 'source']);
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'reader', role: 'family', allowedHosts: ['origin', 'source'] }]);
  for (const id of ['origin', 'source']) await store.saveAgentNode({ agentId: id, adapterType: 'copilot-cli', allowedMembers: ['reader'] });
  await store.upsertHost({ hostId: 'source', version: '0.9.0' });
  const { sessionId } = await store.createSession({ sessionId: 'scoped', memberId: 'reader', hostId: 'origin', isSuperMaster: true });
  const { messageId } = await store.appendMessage(sessionId, { role: 'user', content: 'Synthetic', memberId: 'reader' });
  const headers = { cookie: makeAuthCookie('reader') };
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202 }));
  const request = (question) => makeReq({ headers, body: { superMasterSessionId: sessionId, sourceMessageId: messageId,
    targets: ['source'], question, async: true, waitMode: 'fast' } });
  const original = await handleSuperMasterAsk(request('Status'));
  assert.equal(original.status, 200);
  assert.equal(original.jsonBody.run.results[0].status, 'pending', JSON.stringify(original.jsonBody.run.results[0]));
  const { runId } = original.jsonBody;
  assert.equal((await reply(runId, 'source', { status: 'ok', answer: 'Private fixture answer' })).status, 200);
  await store.saveAgentNode({ agentId: 'origin', allowedMembers: [] });
  const results = await Promise.all([
    handleSuperMasterAsk(request('Status')),
    handleSuperMasterAsk(request('New question')),
    handleSuperMasterRunGet(makeReq({ headers, params: { runId } })),
  ]);
  assert.deepEqual(results.map((r) => r.status), [403, 403, 403]);
  assert.doesNotMatch(JSON.stringify(results), /Private fixture answer/);
});

test('async ask dispatches both adapter types without waiting, polls terminal results and upserts one card', async (t) => {
  const { store, cookie, session, ask, reply } = await createAskFixture(t, ['sm', 'dsh', 'copilot']);
  store.hosts.get('dsh').adapterType = 'dsh';
  const events = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    events.push(JSON.parse(options.body));
    return { ok: true, status: 202 };
  });
  const result = await ask({ targets: ['dsh', 'copilot'], async: true, timeoutMs: undefined, reasoningEffort: 'medium' });
  assert.equal(result.status, 200);
  assert.equal(result.jsonBody.pending, true);
  const { runId } = result.jsonBody;
  const run = await store.getSuperMasterRun(runId);
  assert.equal(run.status, 'running');
  assert.equal(run.overallTimeoutMs, 75000);
  assert.ok(Date.parse(run.deadlineAt) - Date.parse(run.createdAt) <= 75000);
  const dispatched = events.filter((e) => e.type === 'super_master.ask');
  assert.equal(dispatched.length, 2);
  for (const event of dispatched) {
    assert.equal(event.payload.requiredMcp, '');
    assert.equal(event.payload.deadlineAt, run.deadlineAt);
    assert.equal(event.payload.timeoutMs, 75000);
    assert.equal(event.payload.reasoningEffort, 'medium');
    assert.equal(event.payload.allowWrite, false);
    assert.equal(event.payload.disableSkills, true);
  }
  const poll = () => handleSuperMasterRunGet(makeReq({ headers: { cookie }, params: { runId } }));
  assert.equal((await poll()).jsonBody.pending, true);
  assert.equal((await handleSuperMasterRunGet(makeReq({
    headers: { cookie: makeAuthCookie('kid') }, params: { runId },
  }))).status, 403);
  assert.equal((await handleSuperMasterRunGet(makeReq({ params: { runId } }))).status, 401);
  assert.equal((await handleSuperMasterRunGet(makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'sm' }, params: { runId },
  }))).jsonBody.pending, true);
  assert.equal((await handleSuperMasterRunGet(makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'dsh' }, params: { runId },
  }))).status, 403);
  const receipts = await Promise.all(['dsh', 'copilot'].map((host) => reply(runId, host, {
    answer: `Verified ${host}`, deadlineBound: true,
  })));
  assert.deepEqual(receipts.map(({ status }) => status), [200, 200]);
  const receiptIds = (await store.getSuperMasterRun(runId)).results.map((r) => r.receiptId);
  assert.ok(receiptIds.every(Boolean));
  assert.equal(new Set(receiptIds).size, 2);
  const duplicate = await reply(runId, 'dsh', { status: 'error', error: 'Duplicate', deadlineBound: true });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.jsonBody.code, 'ASK_REPLY_CONFLICT');
  const finished = await poll();
  assert.equal(finished.jsonBody.ok, true);
  assert.equal(finished.jsonBody.pending, false);
  assert.equal(finished.jsonBody.run.status, 'completed');
  assert.equal(finished.jsonBody.run.okCount, 2);
  assert.ok(finished.jsonBody.run.results.every((r) => !('receiptId' in r)));
  await Promise.all([poll(), poll(), poll()]);
  const cards = (await store.listMessages(session.sessionId, 20)).filter((m) => m.superMasterRun);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].superMasterRun.okCount, 2);
  assert.equal(events.at(-1).type, 'super_master.run');
});

async function assertPendingDuringReplyWrite(t, delayedWrite) {
  const { store, cookie, ask, reply } = await createAskFixture(t, ['a']);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202 }));
  const result = await ask({ async: true, overallTimeoutMs: 75000 });
  const { runId } = result.jsonBody;
  const mutation = store.mutateSuperMasterRun.bind(store);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const deadline = Date.parse((await store.getSuperMasterRun(runId)).deadlineAt);
  let writes = 0;
  t.mock.method(store, 'mutateSuperMasterRun', async (...args) => {
    const updated = await mutation(...args);
    if (++writes === delayedWrite) {
      entered.resolve();
      await release.promise;
    }
    return updated;
  });
  const pending = reply(runId, 'a', { answer: 'Not visible', deadlineBound: true });
  try {
    await entered.promise;
    const poll = () => handleSuperMasterRunGet(makeReq({ headers: { cookie }, params: { runId } }));
    const before = await poll();
    assert.equal(before.jsonBody.run.results[0].status, 'pending');
    assert.doesNotMatch(JSON.stringify(before.jsonBody), /Not visible/);
    t.mock.method(Date, 'now', () => deadline + 1);
    assert.equal((await poll()).jsonBody.run.results[0].status, 'timeout');
  } finally {
    release.resolve();
  }
  assert.equal((await pending).status, 409);
  assert.equal((await store.getSuperMasterRun(runId)).results[0].status, 'timeout');
}

test('deadline-aware replies stay pending during unacknowledged reservation', (t) => assertPendingDuringReplyWrite(t, 1));
test('deadline-aware replies stay pending during unacknowledged payload write', (t) => assertPendingDuringReplyWrite(t, 2));
test('system prompt separates wait and execution budgets and directs the model to the original receipt', () => {
  const prompt = buildSuperMasterSystemPrompt();
  assert.match(prompt, /ask_agents.*25 秒.*waitMode=background.*75 秒.*120 秒/);
  assert.match(prompt, /receiptRunId.*不重新派发.*等待超时不证明执行停止/);
});

test('a late timeout promotion cannot claim a polling timeout with the same status', async (t) => {
  const { store, cookie, ask, reply } = await createAskFixture(t, ['a']);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202 }));
  const { jsonBody: { runId } } = await ask({ async: true, overallTimeoutMs: 75000 });
  const deadline = Date.parse((await store.getSuperMasterRun(runId)).deadlineAt);
  const mutate = store.mutateSuperMasterRun.bind(store);
  const save = store.saveSuperMasterRun.bind(store);
  let promotion = false;
  t.mock.method(store, 'saveSuperMasterRun', (run) => {
    if (run.results.some((r) => r.pendingReply?.promote)) {
      promotion = true;
      t.mock.method(Date, 'now', () => deadline + 1);
    }
    return save(run);
  });
  t.mock.method(store, 'mutateSuperMasterRun', async (...args) => {
    const updated = await mutate(...args);
    if (!promotion) return updated;
    promotion = false;
    await handleSuperMasterRunGet(makeReq({ headers: { cookie }, params: { runId } }));
    return store.getSuperMasterRun(runId);
  });
  assert.equal((await reply(runId, 'a', {
    status: 'timeout', error: 'Host timeout', deadlineBound: true,
  })).status, 409);
  const [stored] = (await store.getSuperMasterRun(runId)).results;
  assert.equal(stored.status, 'timeout');
  assert.equal(stored.receiptId, undefined);
  assert.match(stored.error, /overall query deadline/);
  for (const status of ['timeout', 'error']) {
    assert.equal((await reply(runId, 'a', { status, error: 'Late failure' })).status, 409);
  }
  assert.deepEqual((await store.getSuperMasterRun(runId)).results, [stored]);
});

test('deadline-aware promotion committed after deadline stays pending until timeout settlement', async (t) => {
  const { store, cookie, ask, reply } = await createAskFixture(t, ['a']);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202 }));
  const { jsonBody: { runId } } = await ask({ async: true, overallTimeoutMs: 75000 });
  const deadline = Date.parse((await store.getSuperMasterRun(runId)).deadlineAt);
  const save = store.saveSuperMasterRun.bind(store);
  t.mock.method(store, 'saveSuperMasterRun', (run) => {
    if (run.results.some((r) => r.pendingReply?.promote)) t.mock.method(Date, 'now', () => deadline + 1);
    return save(run);
  });
  const response = await reply(runId, 'a', { answer: 'Not visible', deadlineBound: true });
  assert.equal(response.status, 409);
  const polled = await handleSuperMasterRunGet(makeReq({ headers: { cookie }, params: { runId } }));
  assert.equal(polled.jsonBody.run.results[0].status, 'timeout');
  assert.doesNotMatch(JSON.stringify(polled.jsonBody), /Not visible/);
});

test('polling converges expired targets and late replies refresh status, stored card and broadcast', async (t) => {
  const { store, cookie, session, ask, reply } = await createAskFixture(t, ['a', 'b']);
  const events = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    events.push(JSON.parse(options.body));
    return { ok: true, status: 202 };
  });
  const result = await ask({ async: true, overallTimeoutMs: 120000 });
  const { runId } = result.jsonBody;
  const poll = () => handleSuperMasterRunGet(makeReq({ headers: { cookie }, params: { runId } }));
  await store.mutateSuperMasterRun(runId, (run) => ({ ...run, deadlineAt: '2020-01-01T00:00:00.000Z' }));
  const expired = await poll();
  assert.equal(expired.jsonBody.pending, false);
  assert.ok(expired.jsonBody.run.results.every((r) => r.status === 'timeout'));
  const [before] = (await store.listMessages(session.sessionId, 20)).filter((m) => m.superMasterRun);
  for (const body of [{ status: 'ok', answer: 'Expired modern reply' }, { status: 'error', error: 'Expired failure' }]) {
    const expiredReply = await reply(runId, 'a', { ...body, deadlineBound: true });
    assert.equal(expiredReply.status, 409);
    assert.equal(expiredReply.jsonBody.code, 'ASK_TIMEOUT');
    assert.equal((await store.getSuperMasterRun(runId)).results[0].status, 'timeout');
  }
  await reply(runId, 'a', { answer: 'Late answer A' });
  let latest = await store.getSuperMasterRun(runId);
  assert.equal(latest.status, 'partial');
  assert.equal(latest.results[0].status, 'ok');
  assert.equal(latest.results[1].status, 'timeout');
  assert.equal(events.at(-1).payload.run.okCount, 1);
  await reply(runId, 'b', { answer: 'Late answer B' });
  latest = await store.getSuperMasterRun(runId);
  assert.equal(latest.status, 'completed');
  assert.ok(latest.completedAt);
  const cards = (await store.listMessages(session.sessionId, 20)).filter((m) => m.superMasterRun);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].messageId, before.messageId);
  assert.equal(cards[0].seq, before.seq);
  assert.equal(cards[0].createdAt, before.createdAt);
  assert.equal(cards[0].superMasterRun.status, 'completed');
  assert.match(cards[0].content, /已完成/);
  assert.equal(events.at(-1).payload.run.status, 'completed');
  assert.equal((await poll()).jsonBody.run.okCount, 2);
});

test('async ask immediately finalizes all-offline and failed-delivery targets', async (t) => {
  const { store, ask } = await createAskFixture(t, ['worker']);
  store.hosts.get('worker').lastSeenAt = '2020-01-01T00:00:00Z';
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202 }));
  const offline = await ask({ async: true });
  assert.equal(offline.jsonBody.pending, false);
  assert.equal(offline.jsonBody.run.results[0].status, 'offline');
  store.hosts.get('worker').lastSeenAt = new Date().toISOString();
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const failed = await ask({ async: true });
  assert.equal(failed.jsonBody.pending, false);
  assert.equal(failed.jsonBody.run.results[0].status, 'failed');
  assert.match(failed.jsonBody.run.results[0].error, /pubsub_not_configured/);
});

test('async dispatch bounds hung transport to three seconds instead of the logical timeout', async (t) => {
  const { ask } = await createAskFixture(t, ['worker']);
  const sending = Promise.withResolvers();
  let signal;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (JSON.parse(options.body).type !== 'super_master.ask') return { ok: true, status: 202 };
    signal = options.signal;
    sending.resolve();
    return new Promise(() => {});
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const started = Date.now();
  const response = ask({ async: true, overallTimeoutMs: 120000 });
  await sending.promise;
  t.mock.timers.tick(3001);
  const result = await response;
  assert.equal(result.status, 200);
  assert.equal(result.jsonBody.pending, false);
  assert.equal(result.jsonBody.run.results[0].status, 'failed');
  assert.equal(Date.now() - started, 3001);
  assert.equal(signal.aborted, true);
});

test('a late synchronous reply updates the original card without changing the old ask response shape', async (t) => {
  const { store, session, ask, reply } = await createAskFixture(t, ['worker']);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202 }));
  const result = await ask();
  assert.equal(result.jsonBody.pending, undefined);
  assert.equal(result.jsonBody.run.results[0].status, 'timeout');
  await reply(result.jsonBody.run.runId, 'worker', { answer: 'Late verified answer' });
  const cards = (await store.listMessages(session.sessionId, 20)).filter((m) => m.superMasterRun);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].superMasterRun.status, 'completed');
});

test('synchronous finalization does not overwrite a receipt committed after the wait', async (t) => {
  const { store, ask, reply } = await createAskFixture(t, ['worker']);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202 }));
  const mutate = store.mutateSuperMasterRun.bind(store);
  let finalizing = false;
  t.mock.method(store, 'mutateSuperMasterRun', async (runId, fn) => {
    if (!finalizing) {
      finalizing = true;
      assert.equal((await reply(runId, 'worker', { answer: 'Verified during finalization' })).status, 200);
    }
    return mutate(runId, fn);
  });
  const result = await ask();
  assert.equal(result.status, 200);
  assert.equal(result.jsonBody.run.results[0].answer, 'Verified during finalization');
  const [stored] = (await store.getSuperMasterRun(result.jsonBody.run.runId)).results;
  assert.ok(stored.receiptId);
  assert.equal(stored.status, 'ok');
});

test('Azure run mutations retry etag conflicts against fresh receipts and surface storage errors', async () => {
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  let record = { runId: 'run_cas', results: [{ hostId: 'a', status: 'pending' }, { hostId: 'b', status: 'pending' }] };
  let attempts = 0;
  store.sessionsTable = {
    async getEntity() { return { payloadJson: JSON.stringify(record), etag: String(attempts) }; },
    async updateEntity(entity, mode, options) {
      assert.equal(mode, 'Replace');
      assert.equal(options.etag, String(attempts));
      if (attempts++ === 0) {
        record.results[1] = { hostId: 'b', status: 'ok', answer: 'B' };
        throw Object.assign(new Error('Conflict'), { statusCode: 412 });
      }
      record = JSON.parse(entity.payloadJson);
    },
  };
  await store.mutateSuperMasterRun('run_cas', (run) => ({
    ...run, results: run.results.map((r) => r.hostId === 'a' ? { ...r, status: 'ok', answer: 'A' } : r),
  }));
  assert.equal(attempts, 2);
  assert.ok(record.results.every((r) => r.status === 'ok'));
  store.sessionsTable.getEntity = async () => { throw Object.assign(new Error('Storage unavailable'), { statusCode: 503 }); };
  await assert.rejects(store.mutateSuperMasterRun('run_cas', () => null), /Storage unavailable/);
});

test('Azure run mutations compact overlapping provisional receipts without making them visible', async () => {
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  const targets = Array.from({ length: 8 }, (_, i) => ({ hostId: `host-${i}`, status: 'pending' }));
  let record = { runId: 'staged-answers', results: targets };
  store.sessionsTable = {
    async getEntity() { return { payloadJson: JSON.stringify(record), etag: 'etag' }; },
    async updateEntity(entity) { record = JSON.parse(entity.payloadJson); },
  };
  for (const { hostId } of targets) {
    await store.mutateSuperMasterRun(record.runId, (run) => ({
      ...run,
      results: run.results.map((r) => r.hostId === hostId
        ? { ...r, pendingReply: { id: hostId, receipt: {
          hostId, status: 'ok', answer: hostId.padEnd(4000, '"\\'),
          sources: Array.from({ length: 10 }, (_, i) => `${i}:${'source'.repeat(39)}`),
        } } }
        : r),
    }));
  }
  assert.ok(record.results.every(({ status }) => status === 'pending'));
  assert.ok(record.results.every(({ hostId, pendingReply }) => pendingReply.receipt.answer.startsWith(hostId)));
  assert.ok(record.results.some(({ pendingReply }) => pendingReply.receipt.answer.length < 4000));
});

test('eight concurrent complete Azure receipts fit storage and survive interleaved ETag conflicts', async () => {
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  const targets = Array.from({ length: 8 }, (_, i) => ({ hostId: `host-${i}`, status: 'pending' }));
  const writtenAt = '2026-01-01T00:00:00.000Z';
  let record = {
    runId: 'concurrent-receipts', async: true, status: 'running',
    deadlineAt: '2026-01-01T00:00:01.000Z', results: targets,
  };
  let etag = 0;
  let conflicts = 0;
  store.sessionsTable = {
    async getEntity() { return { payloadJson: JSON.stringify(record), etag: String(etag), timestamp: writtenAt }; },
    async updateEntity(entity, mode, options) {
      assert.equal(mode, 'Replace');
      if (options.etag !== String(etag)) {
        conflicts++;
        throw Object.assign(new Error('Conflict'), { statusCode: 412 });
      }
      for (const encoding of ['utf16le', 'utf8']) {
        assert.ok(Buffer.byteLength(entity.payloadJson, encoding) <= 64 * 1024, `property ${encoding}`);
        assert.ok(Buffer.byteLength(JSON.stringify(entity), encoding) < 1024 * 1024, `entity ${encoding}`);
      }
      record = JSON.parse(entity.payloadJson);
      etag++;
    },
  };
  const noise = '"\\\u0000\u0001😀漢';
  const receipts = targets.map(({ hostId }) => ({
    hostId, receiptId: `receipt-${hostId}`, status: 'ok', answer: `${hostId}:${noise.repeat(600)}`.slice(0, 4000),
    sources: Array.from({ length: 10 }, (_, i) => `${i}:${noise.repeat(20)}`.slice(0, 120)),
  }));
  await Promise.all(receipts.map(async (receipt) => {
    const { hostId, receiptId } = receipt;
    const write = (change) => store.mutateSuperMasterRun(record.runId, (run) => ({
      ...run,
      results: run.results.map((r) => r.hostId === hostId ? change(r) : r),
    }));
    await write((r) => ({ ...r, pendingReply: { id: receiptId } }));
    const staged = await write((r) => ({ ...r, pendingReply: { ...r.pendingReply, receipt } }));
    assert.equal(staged.results.find((r) => r.hostId === hostId).status, 'pending');
    const promoted = await write((r) => ({ ...r, pendingReply: { ...r.pendingReply, promote: true } }));
    assert.equal(promoted.results.find((r) => r.hostId === hostId).receiptId, receiptId);
  }));
  assert.ok(conflicts > 0);
  assert.equal(etag, 24);
  const latest = await store.getSuperMasterRun(record.runId);
  assert.equal(latest.status, 'completed');
  for (const [i, result] of latest.results.entries()) {
    assert.equal(result.receiptId, receipts[i].receiptId);
    assert.ok(result.answer.startsWith(receipts[i].hostId));
    assert.ok(result.sources.length > 0);
    assert.ok(result.sources.every((source, j) => receipts[i].sources[j].startsWith(source)));
  }
});

test('Azure run reads and subsequent writes honor the storage timestamp of receipt promotion', async () => {
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  const deadlineAt = '2026-01-01T00:00:02.000Z';
  const pending = {
    hostId: 'target', status: 'pending',
    pendingReply: { id: 'reservation', promote: true, receipt: { hostId: 'target', status: 'ok', answer: 'Confirmed' } },
  };
  let timestamp = deadlineAt;
  let record = { runId: 'timestamp-check', async: true, status: 'running', deadlineAt, results: [pending] };
  store.sessionsTable = {
    async getEntity() { return { payloadJson: JSON.stringify(record), timestamp, etag: 'etag' }; },
    async updateEntity(entity) { record = JSON.parse(entity.payloadJson); timestamp = deadlineAt; },
  };
  assert.deepEqual((await store.getSuperMasterRun(record.runId)).results, [{ hostId: 'target', status: 'pending' }]);
  timestamp = '2026-01-01T00:00:01.999Z';
  const folded = await store.mutateSuperMasterRun(record.runId, (run) => ({ ...run, unrelatedChange: true }));
  assert.equal(folded.status, 'completed');
  assert.equal((await store.getSuperMasterRun(record.runId)).results[0].answer, 'Confirmed');
});

test('ask isolates seven targets: success, SDK error, empty reply, transport rejection, exception, offline and timeout', async (t) => {
  const targets = ['ok', 'sdk', 'empty', 'rejected', 'exception', 'offline', 'slow'];
  const { store, ask, reply } = await createAskFixture(t, targets);
  store.hosts.get('offline').lastSeenAt = '2020-01-01T00:00:00Z';
  const dispatched = [];
  let replies = Promise.resolve();
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const event = JSON.parse(options.body);
    if (event.type !== 'super_master.ask') return { ok: true, status: 202 };
    const hostId = event.hostId;
    dispatched.push(hostId);
    assert.equal(event.payload.requiredMcp, '');
    assert.equal(typeof event.payload.timeoutMs, 'number');
    assert.equal(new Date(event.payload.deadlineAt).toISOString(), event.payload.deadlineAt);
    assert.equal(event.payload.reasoningEffort, 'high');
    assert.equal(event.payload.disableSkills, true);
    assert.equal(event.payload.allowWrite, false);
    assert.equal(event.payload.executionMode, 'readonly');
    assert.match(event.payload.prompt, /<readonly_contract>/);
    assert.match(event.payload.prompt, /<query>/);
    if (hostId === 'rejected') return { ok: false, status: 503, text: async () => 'Agent transport unavailable' };
    if (hostId === 'exception') throw new Error('SDK transport missing');
    if (hostId !== 'slow') {
      const body = hostId === 'ok' ? { status: 'ok', answer: 'Verified status', sources: ['host'], deadlineBound: true }
        : hostId === 'sdk' ? { status: 'error', error: 'SDK module not installed', deadlineBound: true } : { status: 'ok', answer: '' };
      replies = replies.then(() => reply(event.payload.runId, hostId, body));
      assert.equal((await replies).status, 200);
    }
    return { ok: true, status: 202 };
  });
  const result = await ask({ reasoningEffort: 'high' });
  assert.equal(result.status, 200);
  assert.equal(result.jsonBody.run.status, 'partial');
  const byHost = new Map(result.jsonBody.run.results.map((r) => [r.hostId, r]));
  assert.equal(byHost.get('ok').status, 'ok', byHost.get('ok').error);
  for (const host of ['sdk', 'empty', 'rejected', 'exception']) {
    assert.equal(byHost.get(host).status, 'failed', host);
    assert.ok(byHost.get(host).error, host);
  }
  assert.match(byHost.get('sdk').error, /SDK module/);
  assert.match(byHost.get('rejected').error, /transport unavailable/);
  assert.equal(byHost.get('offline').status, 'offline');
  assert.equal(byHost.get('slow').status, 'timeout');
  assert.equal(dispatched.length, 6);
  assert.equal(result.jsonBody.run.checkedCount, 7);
});

test('ask bounds hung delivery and hung polling by one shared 25-second deadline, not per-target waits', async (t) => {
  const { ask, store } = await createAskFixture(t, ['hung-send', 'hung-poll']);
  const polling = Promise.withResolvers();
  const signals = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const event = JSON.parse(options.body);
    if (event.type !== 'super_master.ask') return { ok: true, status: 202 };
    signals.push(options.signal);
    if (event.hostId === 'hung-send') return new Promise(() => {});
    return { ok: true, status: 202 };
  });
  t.mock.method(store, 'getSuperMasterRun', () => {
    polling.resolve();
    return new Promise(() => {});
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const startedAt = Date.now();
  const resultPromise = ask({ timeoutMs: 45000 });
  await polling.promise;
  t.mock.timers.tick(25001);
  const result = await resultPromise;
  assert.equal(result.status, 200);
  assert.equal(Date.now() - startedAt, 25001);
  assert.ok(result.jsonBody.run.results.every((r) => r.status === 'timeout'));
  assert.ok(signals.every((signal) => signal.aborted));
});

test('ask reports polling errors as target failures and does not wait when transport is unconfigured', async (t) => {
  const { ask, store } = await createAskFixture(t, ['host-a']);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202 }));
  t.mock.method(store, 'getSuperMasterRun', async () => { throw new Error('Receipt parse failed'); });
  const failed = await ask();
  assert.equal(failed.status, 200);
  assert.equal(failed.jsonBody.run.results[0].status, 'failed');
  assert.match(failed.jsonBody.run.results[0].error, /Receipt parse failed/);
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const unconfigured = await ask({ timeoutMs: 25000 });
  assert.equal(unconfigured.status, 200);
  assert.equal(unconfigured.jsonBody.run.results[0].status, 'failed');
  assert.match(unconfigured.jsonBody.run.results[0].error, /pubsub_not_configured/);
});

test('reply rejects malformed bodies and converts invalid or empty target answers into explicit failures', async (t) => {
  const { store, reply } = await createAskFixture(t, ['host-a']);
  await store.saveSuperMasterRun({ runId: 'run_reply', results: [{ hostId: 'host-a', status: 'pending' }] });
  for (const body of [null, [], 'invalid']) assert.equal((await reply('run_reply', 'host-a', body)).status, 400);
  for (const body of [{ status: 'nonsense', answer: 'text' }, { status: 'ok', answer: {} }, { answer: '' }]) {
    await store.saveSuperMasterRun({ runId: 'run_reply', results: [{ hostId: 'host-a', status: 'pending' }] });
    const result = await reply('run_reply', 'host-a', body);
    assert.equal(result.status, 200);
    assert.equal(result.jsonBody.status, 'failed');
    assert.ok((await store.getSuperMasterRun('run_reply')).results[0].error);
  }
});

test('ask bounds a hung live update and exposes notification warnings without discarding successful results', async (t) => {
  const { ask, reply } = await createAskFixture(t, ['host-a']);
  const updating = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const event = JSON.parse(options.body);
    if (event.type === 'super_master.ask') {
      await reply(event.payload.runId, event.hostId, { status: 'ok', answer: 'Verified' });
      return { ok: true, status: 202 };
    }
    updating.resolve();
    return new Promise(() => {});
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const resultPromise = ask();
  await updating.promise;
  t.mock.timers.tick(2001);
  const result = await resultPromise;
  assert.equal(result.status, 200);
  assert.equal(result.jsonBody.run.results[0].status, 'ok');
  assert.ok(result.jsonBody.warnings.some((w) => w.startsWith('live_update:')));
});

test('ask returns explicit storage unavailability rather than a success-shaped response when final persistence fails', async (t) => {
  const { ask, reply, store } = await createAskFixture(t, ['host-a']);
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const event = JSON.parse(options.body);
    await reply(event.payload.runId, event.hostId, { status: 'ok', answer: 'Verified' });
    return { ok: true, status: 202 };
  });
  const save = store.saveSuperMasterRun.bind(store);
  t.mock.method(store, 'saveSuperMasterRun', (run) => {
    if (run.completedAt) throw new Error('Storage unavailable');
    return save(run);
  });
  const result = await ask();
  assert.equal(result.status, 503);
  assert.equal(result.jsonBody.code, 'RUN_PERSIST_FAILED');
  assert.equal(result.jsonBody.run.results[0].status, 'ok');
});

test('GET /api/super-master/directory strictly enforces ACL and never leaks private chat bodies', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-secret-super-master-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const store = new MemoryStore();
  resetStoreForTest(store);

  try {
    const now = new Date().toISOString();
    await store.saveAgentNode({
      agentId: 'host-workiq',
      displayName: 'WorkIQ 办公节点',
      adapterType: 'copilot-cli',
      allowedMembers: ['owner', 'kid'],
      tokenHash: 'hash-workiq',
      hiddenWorkspaces: { kid: ['ws_secret'] },
    });
    await store.upsertHost({
      hostId: 'host-workiq',
      displayName: 'WorkIQ 办公节点',
      adapterType: 'copilot-cli',
      busy: false,
      activeTurnsCount: 0,
      workspaceTree: [
        { workspaceId: 'ws_work', title: 'work', path: 'C:\\Users\\kid\\work', git: { repo: 'org/work-repo', branch: 'main' } },
        { workspaceId: 'ws_secret', title: 'secret', path: 'C:\\secret-workspace', git: { repo: 'org/secret-repo', branch: 'main' } },
      ],
      mcpServers: [
        { serverId: 'workiq', displayName: 'WorkIQ', status: 'connected', authenticated: true, checkedAt: now },
      ],
      scheduledTasks: [
        {
          taskId: 'briefing-daily',
          title: '每日晨间简报',
          status: 'ok',
          lastSuccessAt: now,
          summary: '今日 10:00 有架构评审，无 P0 告警',
        },
      ],
    });

    await store.saveAgentNode({
      agentId: 'host-owner-only',
      displayName: 'Owner 私有节点',
      adapterType: 'dsh',
      allowedMembers: ['owner'],
      tokenHash: 'hash-owner',
    });
    await store.upsertHost({
      hostId: 'host-owner-only',
      displayName: 'Owner 私有节点',
      adapterType: 'dsh',
    });

    // Create Kid's private direct session with sensitive message body
    const kidDirect = await store.createSession({
      sessionId: 'sess_kid_direct',
      hostId: 'host-workiq',
      title: 'Kid 私聊',
      memberId: 'kid',
      kind: 'direct',
    });
    await store.appendMessage(kidDirect.sessionId, {
      role: 'user',
      content: '绝密私聊正文：薪资与绩效机密',
    });

    // Create Owner's private room
    await store.createSession({
      sessionId: 'sess_owner_room',
      hostId: 'room',
      title: 'Owner 私密群',
      memberId: 'owner',
      kind: 'room',
      participants: ['host-owner-only'],
    });

    // Create Kid's project room
    await store.createSession({
      sessionId: 'sess_kid_room',
      hostId: 'room',
      title: 'Agent Hub 开发群',
      memberId: 'kid',
      kind: 'room',
      participants: ['host-workiq'],
      projectRepo: { repo: 'alice/web-agent-hub', ref: 'main' },
    });

    const kidCookie = makeAuthCookie('kid');
    const res = await handleSuperMasterDirectory(
      makeReq({ headers: { cookie: kidCookie } }),
      { log() {} },
    );
    assert.equal(res.status, 200);
    const body = res.jsonBody;

    // Only Kid's accessible agent is returned, and hidden workspace is stripped
    assert.equal(body.agents.length, 1);
    assert.equal(body.agents[0].hostId, 'host-workiq');
    assert.equal(body.agents[0].workspaces.length, 1);
    assert.equal(body.agents[0].workspaces[0].path, 'C:\\Users\\kid\\work');
    assert.equal(body.agents[0].mcpServers[0].serverId, 'workiq');
    assert.equal(body.agents[0].mcpServers[0].status, 'connected');

    // Scheduled task summary is indexed
    assert.equal(body.scheduledTasks.length, 1);
    assert.match(body.scheduledTasks[0].summary, /架构评审/);

    // Only Kid's group is returned
    assert.equal(body.groups.length, 1);
    assert.equal(body.groups[0].title, 'Agent Hub 开发群');

    // Referenceable sessions contain metadata only — NEVER private message body
    const serialized = JSON.stringify(body);
    assert.doesNotMatch(serialized, /绝密私聊正文/);
    assert.doesNotMatch(serialized, /Owner 私密群/);
    assert.doesNotMatch(serialized, /host-owner-only/);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('Scenario 1: POST /api/super-master/ask aggregates online reply, offline, MCP auth_required, and ACL-forbidden receipts', async (t) => {
  const prevEnv = { ...process.env };
  const crypto = require('node:crypto');
  process.env.HUB_SESSION_SECRET = 'test-secret-super-master-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202 }));

  try {
    process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
    const now = new Date().toISOString();
    const rawOnlineToken = 'agent-online-secret-token';
    const onlineTokenHash = `sha256:${crypto.createHash('sha256').update(rawOnlineToken).digest('hex')}`;

    await store.saveAgentNode({
      agentId: 'host-sm',
      displayName: 'Super Master Host',
      adapterType: 'copilot-cli',
      allowedMembers: ['kid', 'owner'],
      tokenHash: 'hash-sm',
    });
    await store.upsertHost({ hostId: 'host-sm', displayName: 'Super Master Host', adapterType: 'copilot-cli' });

    await store.saveAgentNode({
      agentId: 'host-online',
      displayName: 'WorkIQ 在线节点',
      adapterType: 'copilot-cli',
      allowedMembers: ['kid', 'owner'],
      tokenHash: onlineTokenHash,
    });
    await store.upsertHost({
      hostId: 'host-online',
      displayName: 'WorkIQ 在线节点',
      adapterType: 'copilot-cli',
      mcpServers: [{ serverId: 'workiq', displayName: 'WorkIQ', status: 'connected', authenticated: true, checkedAt: now }],
    });

    await store.saveAgentNode({
      agentId: 'host-unauth',
      displayName: 'WorkIQ 未登录节点',
      adapterType: 'dsh',
      allowedMembers: ['kid', 'owner'],
      tokenHash: 'hash-unauth',
    });
    await store.upsertHost({
      hostId: 'host-unauth',
      displayName: 'WorkIQ 未登录节点',
      adapterType: 'dsh',
      mcpServers: [{ serverId: 'workiq', displayName: 'WorkIQ', status: 'auth_required', authenticated: false, checkedAt: now }],
      controlPlane: { scopedTools: true },
    });

    await store.saveAgentNode({
      agentId: 'host-offline',
      displayName: '离线办公本',
      adapterType: 'dsh',
      allowedMembers: ['kid', 'owner'],
      tokenHash: 'hash-offline',
    });
    store.hosts.set('host-offline', {
      hostId: 'host-offline',
      displayName: '离线办公本',
      adapterType: 'dsh',
      lastSeenAt: '2026-04-11T00:00:00.000Z',
    });

    await store.saveAgentNode({
      agentId: 'host-owner-only',
      displayName: 'Owner 私有节点',
      adapterType: 'dsh',
      allowedMembers: ['owner'],
      tokenHash: 'hash-owner',
    });
    await store.upsertHost({ hostId: 'host-owner-only', displayName: 'Owner 私有节点', adapterType: 'dsh' });

    const kidCookie = makeAuthCookie('kid');

    // Create Super Master session
    const createRes = await handleCreateSession(
      makeReq({
        headers: { cookie: kidCookie },
        body: { isSuperMaster: true, hostId: 'host-sm', title: 'Super Master' },
      }),
      { log() {} },
    );
    assert.equal(createRes.status, 201);
    const smSessionId = createRes.jsonBody.session.sessionId;
    assert.equal(createRes.jsonBody.session.isSuperMaster, true);

    // Human asks a question in Super Master session
    const userMsg = await store.appendMessage(smSessionId, {
      role: 'user',
      content: '我今天有什么紧急的工作要处理？',
      memberId: 'kid',
    });
    const sourceMessageId = userMsg.messageId;

    // Reject missing sourceMessageId
    const badRes = await handleSuperMasterAsk(
      makeReq({
        headers: { cookie: kidCookie },
        body: {
          superMasterSessionId: smSessionId,
          targets: ['host-online'],
          question: '查紧急事项',
        },
      }),
      { log() {} },
    );
    assert.equal(badRes.status, 403);

    // Execute 1-to-N ask in parallel with simulated online host reply
    const askPromise = handleSuperMasterAsk(
      makeReq({
        headers: { cookie: kidCookie },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId,
          targets: ['host-online', 'host-unauth', 'host-offline', 'host-owner-only'],
          question: '请只读查询今天高优先级邮件和会议',
          requiredMcp: 'workiq',
          timeoutMs: 3000,
        },
      }),
      { log() {} },
    );

    // Wait briefly until run is persisted, then submit reply from host-online
    let runId = '';
    for (let i = 0; i < 40; i++) {
      const runs = await store.listSuperMasterRuns(smSessionId, 5);
      if (runs.length > 0) {
        runId = runs[0].runId;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(runId, 'Super Master run should be created immediately');

    const unauthReplyRes = await handleSuperMasterRunReply(
      makeReq({
        headers: { authorization: 'Bearer wrong-token' },
        params: { runId },
        body: {
          hostId: 'host-online',
          status: 'ok',
          answer: 'should fail',
        },
      }),
      { log() {} },
    );
    assert.equal(unauthReplyRes.status, 401);

    const authedReplyRes = await handleSuperMasterRunReply(
      makeReq({
        headers: { authorization: `Bearer ${rawOnlineToken}` },
        params: { runId },
        body: {
          hostId: 'host-online',
          status: 'ok',
          answer: '今天 14:00 有生产发布评审，有一封来自老板的紧急邮件待回复。',
        },
      }),
      { log() {} },
    );
    assert.equal(authedReplyRes.status, 200);

    const askRes = await askPromise;
    assert.equal(askRes.status, 200);
    const run = askRes.jsonBody.run;
    assert.equal(run.checkedCount, 4);
    assert.equal(run.okCount, 1);
    assert.equal(run.unavailableCount, 3);

    const byHost = new Map(run.results.map((r) => [r.hostId, r]));
    assert.equal(byHost.get('host-online').status, 'ok');
    assert.match(byHost.get('host-online').answer, /生产发布评审/);
    assert.equal(byHost.get('host-unauth').status, 'mcp_unavailable');
    assert.equal(byHost.get('host-unauth').failureReason, 'mcp_auth_unverified');
    assert.match(byHost.get('host-unauth').error, /尚无法确认需要登录/);
    assert.equal(byHost.get('host-offline').status, 'offline');
    assert.equal(byHost.get('host-offline').failureReason, 'offline');
    assert.equal(byHost.get('host-owner-only').status, 'forbidden');
    assert.equal(byHost.get('host-owner-only').failureReason, 'forbidden');
    assert.equal(byHost.get('host-online').failureReason, undefined);

    // Verify persisted collaboration card message on the Super Master session
    const msgsRes = await handleListMessages(
      makeReq({ headers: { cookie: kidCookie }, params: { sessionId: smSessionId } }),
      { log() {} },
    );
    const cardMsg = msgsRes.jsonBody.messages.find((m) => m.superMasterRun && m.superMasterRun.runId === runId);
    assert.ok(cardMsg, 'Collaboration card message should be persisted on Super Master session');
    assert.doesNotMatch(cardMsg.content, /未登录/);
    assert.equal(cardMsg.superMasterRun.unavailableCount, 3);
    assert.equal(cardMsg.superMasterRun.results.find((r) => r.hostId === 'host-unauth').failureReason, 'mcp_auth_unverified');
    assert.match(cardMsg.superMasterRun.unavailableSources.find((r) => r.hostId === 'host-unauth').error,
      /尚无法确认需要登录/);

    // Verify GET /api/super-master/runs/{runId}
    const getRunRes = await handleSuperMasterRunGet(
      makeReq({ headers: { cookie: kidCookie }, params: { runId } }),
      { log() {} },
    );
    assert.equal(getRunRes.status, 200);
    assert.equal(getRunRes.jsonBody.run.runId, runId);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('Scenario 2 & Phase 1 delegation: Super Master can dispatch/append/stop work orders on target Group with workspace matching enforced', async () => {
  const prevEnv = { ...process.env };
  const crypto = require('node:crypto');
  process.env.HUB_SESSION_SECRET = 'test-secret-super-master-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const store = new MemoryStore();
  resetStoreForTest(store);

  try {
    const smRawToken = 'sm-host-token-xyz';
    const smTokenHash = `sha256:${crypto.createHash('sha256').update(smRawToken).digest('hex')}`;

    await store.saveAgentNode({
      agentId: 'host-sm',
      displayName: 'Super Master Host',
      adapterType: 'copilot-cli',
      allowedMembers: ['owner'],
      tokenHash: smTokenHash,
    });
    await store.upsertHost({ hostId: 'host-sm', displayName: 'Super Master Host', adapterType: 'copilot-cli' });

    await store.saveAgentNode({
      agentId: 'host-dev',
      displayName: 'Dev Worker',
      adapterType: 'dsh',
      allowedMembers: ['owner'],
      tokenHash: 'hash-dev',
    });
    await store.upsertHost({
      hostId: 'host-dev',
      displayName: 'Dev Worker',
      adapterType: 'dsh',
      workspaceTree: [
        {
          workspaceId: 'ws_hub',
          title: 'web-agent-hub',
          path: 'C:\\Users\\owner\\web-agent-hub',
          git: { repo: 'alice/web-agent-hub', branch: 'main', commit: '11112222', dirty: false },
        },
      ],
    });

    await store.saveAgentNode({
      agentId: 'host-wrong-repo',
      displayName: 'Wrong Repo Worker',
      adapterType: 'dsh',
      allowedMembers: ['owner'],
      tokenHash: 'hash-wrong',
    });
    await store.upsertHost({
      hostId: 'host-wrong-repo',
      displayName: 'Wrong Repo Worker',
      adapterType: 'dsh',
      workspaceTree: [
        {
          workspaceId: 'ws_other',
          title: 'other-repo',
          path: 'C:\\Users\\owner\\other-repo',
          git: { repo: 'org/other-repo', branch: 'main', commit: '99998888', dirty: false },
        },
      ],
    });

    const ownerCookie = makeAuthCookie('owner');

    // Create target project Group
    const room = await store.createSession({
      sessionId: 'sess_proj_room',
      hostId: 'room',
      title: 'Web Agent Hub 研发群',
      memberId: 'owner',
      kind: 'room',
      participants: ['host-dev', 'host-wrong-repo'],
      leadHostId: 'host-dev',
      projectRepo: { repo: 'alice/web-agent-hub', ref: 'main' },
    });

    // Create Super Master session & human turn
    const smCreate = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: { isSuperMaster: true, hostId: 'host-sm', title: 'Super Master' },
      }),
      { log() {} },
    );
    const smSessionId = smCreate.jsonBody.session.sessionId;
    const smMsg = await store.appendMessage(smSessionId, {
      role: 'user',
      content: '帮我派单到 Web Agent Hub 研发群执行检查',
      memberId: 'owner',
    });
    const sourceMessageId = smMsg.messageId;

    // 1. Dispatching to wrong-repo host must be blocked by NO_MATCHING_WORKSPACE
    const blockedRes = await handleCreateWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: room.sessionId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId,
          title: '检查进度',
          prompt: '核查仓库状态',
          executionMode: 'readonly',
          targetHostIds: ['host-wrong-repo'],
        },
      }),
      { log() {} },
    );
    assert.equal(blockedRes.status, 409);
    assert.equal(blockedRes.jsonBody.code, 'NO_MATCHING_WORKSPACE');

    // 2. Dispatching to matching host succeeds via Super Master delegation
    const okRes = await handleCreateWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: room.sessionId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId,
          title: '核查 Agent Hub 整体进度',
          prompt: '检查最近 commit、PR 和 CI 状态',
          executionMode: 'readonly',
          targetHostIds: ['host-dev'],
        },
      }),
      { log() {} },
    );
    assert.equal(okRes.status, 201);
    const workOrderId = okRes.jsonBody.workOrder.workOrderId;

    // 3. Super Master can append and stop the work order
    const appendRes = await handleAppendWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: room.sessionId, workOrderId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId,
          content: '补充检查部署状态',
          mode: 'steer',
        },
      }),
      { log() {} },
    );
    assert.equal(appendRes.status, 200);

    const stopRes = await handleStopWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: room.sessionId, workOrderId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId,
          reason: '验收完成',
        },
      }),
      { log() {} },
    );
    assert.equal(stopRes.status, 200);

    // 4. Host-authenticated Super Master directory query works (validates findMemberById)
    const hostDirRes = await handleSuperMasterDirectory(
      makeReq({
        url: `http://localhost/api/super-master/directory?superMasterSessionId=${encodeURIComponent(smSessionId)}&sourceMessageId=${encodeURIComponent(sourceMessageId)}`,
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
      }),
      { log() {} },
    );
    assert.equal(hostDirRes.status, 200);
    assert.ok(!hostDirRes.jsonBody.activeWorkOrders.some((w) => w.workOrderId === workOrderId),
      'Stopped orders remain in task history, not in the host-authenticated active directory');

    // 4b. Super Master can also dispatch to a Group whose leadHostId is the same host as Super Master
    const sameLeadRoom = await store.createSession({
      sessionId: 'sess_same_lead_room',
      hostId: 'room',
      title: 'Same Lead Group',
      memberId: 'owner',
      kind: 'room',
      participants: ['host-sm', 'host-dev'],
      leadHostId: 'host-sm',
      projectRepo: { repo: 'alice/web-agent-hub', ref: 'main' },
    });
    const sameLeadDispatchRes = await handleCreateWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: sameLeadRoom.sessionId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId,
          title: '同宿主群主派单验证',
          prompt: '验证 Super Master 宿主同时是目标群群主时仍按 Super Master 会话校验 sourceMessageId',
          executionMode: 'readonly',
          targetHostIds: ['host-dev'],
        },
      }),
      { log() {} },
    );
    assert.equal(sameLeadDispatchRes.status, 201);

    // 5. Super Master stays a single pinned session per member and keeps title 'Super Master'
    const smAgainRes = await handleCreateSession(
      makeReq({ headers: { cookie: ownerCookie }, body: { isSuperMaster: true } }),
      { log() {} },
    );
    assert.equal(smAgainRes.status, 200);
    assert.equal(smAgainRes.jsonBody.session.sessionId, smSessionId);
    assert.equal(smAgainRes.jsonBody.session.title, 'Super Master');

    const smSwitchHostRes = await handleCreateSession(
      makeReq({ headers: { cookie: ownerCookie }, body: { isSuperMaster: true, hostId: 'host-dev' } }),
      { log() {} },
    );
    assert.equal(smSwitchHostRes.status, 200);
    assert.equal(smSwitchHostRes.jsonBody.session.sessionId, smSessionId);
    assert.equal(smSwitchHostRes.jsonBody.session.hostId, 'host-dev');
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('Phase A: Opt-in permission guardrails (default-allow -> deny/confirm gates) + DoD ledger + auto-verification loop & 2-rejection circuit breaker', async () => {
  const prevEnv = { ...process.env };
  const crypto = require('node:crypto');
  process.env.HUB_SESSION_SECRET = 'test-secret-super-master-phase-a';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const store = new MemoryStore();
  resetStoreForTest(store);

  try {
    const smRawToken = 'sm-phase-a-token';
    const smTokenHash = `sha256:${crypto.createHash('sha256').update(smRawToken).digest('hex')}`;
    const devRawToken = 'dev-phase-a-token';
    const devTokenHash = `sha256:${crypto.createHash('sha256').update(devRawToken).digest('hex')}`;

    await store.saveAgentNode({
      agentId: 'host-sm',
      displayName: 'Super Master Host',
      adapterType: 'copilot-cli',
      allowedMembers: ['owner'],
      tokenHash: smTokenHash,
    });
    await store.upsertHost({ hostId: 'host-sm', displayName: 'Super Master Host', adapterType: 'copilot-cli' });

    await store.saveAgentNode({
      agentId: 'host-dev',
      displayName: 'Dev Worker',
      adapterType: 'dsh',
      allowedMembers: ['owner'],
      tokenHash: devTokenHash,
    });
    await store.upsertHost({
      hostId: 'host-dev',
      displayName: 'Dev Worker',
      adapterType: 'dsh',
      workspaceTree: [
        {
          workspaceId: 'ws_hub',
          title: 'web-agent-hub',
          path: 'C:\\Users\\owner\\web-agent-hub',
          git: { repo: 'alice/web-agent-hub', branch: 'main', commit: 'aaaa1111', dirty: false },
        },
      ],
    });

    const ownerCookie = makeAuthCookie('owner');

    // 1. Default policy is all-allow (0 active guards)
    const defaultPolicyRes = await handleSuperMasterPolicyGet(
      makeReq({ headers: { cookie: ownerCookie } }),
      { log() {} },
    );
    assert.equal(defaultPolicyRes.status, 200);
    assert.equal(defaultPolicyRes.jsonBody.activeGuardCount, 0);
    assert.equal(defaultPolicyRes.jsonBody.policy.actionRules.dispatch_task, 'allow');
    assert.match(buildSuperMasterSystemPrompt(defaultPolicyRes.jsonBody.policy), /默认自主推进/);

    // 2. Opt-in deny on dispatch_task blocks with 403 SUPER_MASTER_POLICY_DENIED
    const room = await store.createSession({
      sessionId: 'sess_phase_a_room',
      hostId: 'room',
      title: '派单',
      memberId: 'owner',
      kind: 'room',
      participants: ['host-sm', 'host-dev'],
      leadHostId: 'host-sm',
      projectRepo: { repo: 'alice/web-agent-hub', ref: 'main' },
    });
    const smCreate = await handleCreateSession(
      makeReq({ headers: { cookie: ownerCookie }, body: { isSuperMaster: true, hostId: 'host-sm' } }),
      { log() {} },
    );
    const smSessionId = smCreate.jsonBody.session.sessionId;
    const humanMsg = await store.appendMessage(smSessionId, {
      role: 'user',
      senderType: 'user',
      senderId: 'owner',
      content: '派给 host-dev 实现 Phase A 并验收',
    });

    const denyPutRes = await handleSuperMasterPolicyPut(
      makeReq({
        headers: { cookie: ownerCookie },
        body: {
          actionRules: { dispatch_task: 'deny' },
          customGuards: ['禁止自动向外部群发消息'],
        },
      }),
      { log() {} },
    );
    assert.equal(denyPutRes.status, 200);
    assert.equal(denyPutRes.jsonBody.activeGuardCount, 2);
    assert.match(buildSuperMasterSystemPrompt(denyPutRes.jsonBody.policy), /严格禁止.*dispatch_task/);
    assert.match(buildSuperMasterSystemPrompt(denyPutRes.jsonBody.policy), /禁止自动向外部群发消息/);

    const blockedDenyRes = await handleCreateWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: room.sessionId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId: humanMsg.messageId,
          title: '应被拒绝的派单',
          prompt: '测试 deny 门禁',
          executionMode: 'autopilot',
          targetHostIds: ['host-dev'],
        },
      }),
      { log() {} },
    );
    assert.equal(blockedDenyRes.status, 403);
    assert.equal(blockedDenyRes.jsonBody.code, 'SUPER_MASTER_POLICY_DENIED');

    // 3. Opt-in confirm requires explicitApproval: true (409 -> 201)
    await handleSuperMasterPolicyPut(
      makeReq({
        headers: { cookie: ownerCookie },
        body: { actionRules: { dispatch_task: 'confirm' }, customGuards: [] },
      }),
      { log() {} },
    );
    const blockedConfirmRes = await handleCreateWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: room.sessionId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId: humanMsg.messageId,
          title: '需确认的派单',
          prompt: '测试 confirm 门禁',
          executionMode: 'autopilot',
          targetHostIds: ['host-dev'],
        },
      }),
      { log() {} },
    );
    assert.equal(blockedConfirmRes.status, 409);
    assert.equal(blockedConfirmRes.jsonBody.code, 'SUPER_MASTER_POLICY_CONFIRM_REQUIRED');

    const approvedDispatchRes = await handleCreateWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: room.sessionId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId: humanMsg.messageId,
          explicitApproval: true,
          title: 'Phase A 交付工单',
          prompt: '实现 Opt-in 权限护栏与自动验收闭环',
          acceptanceCriteria: ['npm run test:ci 全绿', '已 push 到 origin/main'],
          executionMode: 'autopilot',
          targetHostIds: ['host-dev'],
        },
      }),
      { log() {} },
    );
    assert.equal(approvedDispatchRes.status, 201);
    const wo = approvedDispatchRes.jsonBody.workOrder;
    assert.equal(wo.dispatchedBySuperMasterSessionId, smSessionId);
    assert.deepEqual(wo.acceptanceCriteria, ['npm run test:ci 全绿', '已 push 到 origin/main']);
    assert.equal(wo.verificationStatus, 'pending_delivery');

    // Explicit rollback retains the legacy main-session verification route.
    await store.saveSuperMasterPolicy('owner', { ...(await store.getSuperMasterPolicy('owner')), parallelVerification: false });
    // 4. Worker finishes work order -> auto-marks pending_verification & pushes [工单交付待验收] to Super Master
    const devNode = wo.nodes['host-dev'];
    const sentPubSubEnvelopes = [];
    const origPubSubConn = process.env.WEB_PUBSUB_CONNECTION_STRING;
    const origFetch = globalThis.fetch;
    process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://unit-test.webpubsub.azure.com;AccessKey=unit-test-secret-key;Version=1.0;';
    globalThis.fetch = async (url, init) => {
      try {
        sentPubSubEnvelopes.push({ url: String(url), body: JSON.parse(String((init && init.body) || '{}')) });
      } catch {
        // ignore non-JSON
      }
      return { ok: true, status: 202, async text() { return ''; } };
    };
    let finishRes;
    try {
      finishRes = await handleAppendMessage(
        makeReq({
          headers: { authorization: `Bearer ${devRawToken}`, 'x-hub-host-id': 'host-dev' },
          params: { sessionId: devNode.execSessionId },
          body: {
            turnId: devNode.turnId,
            role: 'assistant',
            durationMs: 42,
            content: '已完成改动，commit abc1234，所有测试通过。',
          },
        }),
        { log() {} },
      );
    } finally {
      if (origPubSubConn === undefined) delete process.env.WEB_PUBSUB_CONNECTION_STRING;
      else process.env.WEB_PUBSUB_CONNECTION_STRING = origPubSubConn;
      globalThis.fetch = origFetch;
    }
    assert.equal(finishRes.status, 201);

    const smMsgsAfterFinish = await store.listMessages(smSessionId, 50);
    const verifyTriggerMsg = smMsgsAfterFinish.find(
      (m) => m && m.role === 'system' && m.superMasterVerificationMeta && m.superMasterVerificationMeta.workOrderId === wo.workOrderId,
    );
    assert.ok(verifyTriggerMsg, 'Super Master should receive auto-pushed verification status message');
    assert.equal(verifyTriggerMsg.superMasterVerificationMeta.workOrderTitle, 'Phase A 交付工单');
    assert.equal(verifyTriggerMsg.superMasterVerificationMeta.roomId, room.sessionId);
    assert.equal(verifyTriggerMsg.superMasterVerificationMeta.roomTitle, room.title);
    assert.equal(verifyTriggerMsg.superMasterVerificationMeta.status, 'completed');
    assert.equal(verifyTriggerMsg.superMasterVerificationMeta.targetHostId, 'host-dev');
    assert.ok(verifyTriggerMsg.superMasterVerificationMeta.targetHostName, 'superMasterVerificationMeta should include targetHostName');
    assert.match(verifyTriggerMsg.superMasterVerificationMeta.deliverySummary, /已完成改动，commit abc1234/);
    assert.ok(!verifyTriggerMsg.superMasterVerificationMeta.deliverySummary.includes('[工单交付待验收]'));
    assert.match(verifyTriggerMsg.content, /工单「Phase A 交付工单」已交付/);
    assert.ok(!verifyTriggerMsg.content.includes('[工单交付待验收]'), 'Chat message content must not expose raw internal tag');
    assert.ok(!verifyTriggerMsg.content.includes('请立即执行验收闭环'), 'Chat message content must not expose internal verification instructions');
    assert.ok(!verifyTriggerMsg.content.includes('极简验收回执'), 'Chat message content must not expose internal receipt prompt');

    // Verify real-time WebSocket broadcast uses 'session.message' (not undefined) with full metadata
    const smBroadcast = sentPubSubEnvelopes.find(
      (item) => item.body
        && item.body.sessionId === smSessionId
        && item.body.payload
        && item.body.payload.message
        && item.body.payload.message.messageId === verifyTriggerMsg.messageId,
    );
    assert.ok(smBroadcast, 'triggerSuperMasterVerification should broadcast verification message to Super Master session group');
    assert.equal(smBroadcast.body.type, 'session.message');
    assert.equal(smBroadcast.body.payload.message.superMasterVerificationMeta.targetHostId, 'host-dev');
    assert.ok(smBroadcast.body.payload.message.superMasterVerificationMeta.targetHostName);
    assert.match(smBroadcast.body.payload.message.superMasterVerificationMeta.deliverySummary, /已完成改动，commit abc1234/);

    // Verify turn.start envelope sent to host-sm retains the full internal triggerPrompt
    const smPendingTurns = await store.listPendingTurns('host-sm');
    const verifyTurnEnv = smPendingTurns
      .map((p) => p && p.envelope)
      .find((env) => env && env.payload && env.payload.sourceMessageId === verifyTriggerMsg.messageId);
    assert.ok(verifyTurnEnv, 'Super Master host should receive turn.start envelope for verification');
    assert.match(verifyTurnEnv.payload.prompt, /\[工单交付待验收\]/);
    assert.match(verifyTurnEnv.payload.prompt, /请立即执行验收闭环/);
    assert.match(verifyTurnEnv.payload.prompt, /npm run test:ci 全绿/);
    assert.match(verifyTurnEnv.payload.prompt, /极简验收回执/);
    assert.match(verifyTurnEnv.payload.prompt, /仅在命中真 L3 或显式 confirm 时请用户决策/);

    // Directory should expose delegatedWorkOrders & pendingVerifications
    const dirRes = await handleSuperMasterDirectory(
      makeReq({ headers: { cookie: ownerCookie } }),
      { log() {} },
    );
    assert.equal(dirRes.status, 200);
    assert.equal(dirRes.jsonBody.pendingVerifications.length, 1);
    assert.equal(dirRes.jsonBody.pendingVerifications[0].workOrderId, wo.workOrderId);

    // 5. Two rejected deliveries consume the budget; replaying the first trigger does not.
    const reject1 = await handleVerifyWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: room.sessionId, workOrderId: wo.workOrderId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId: verifyTriggerMsg.messageId,
          verdict: 'rejected',
          evidence: 'git log 显示尚未 push 到 origin/main',
        },
      }),
      { log() {} },
    );
    assert.equal(reject1.status, 200);
    assert.equal(reject1.jsonBody.verdict, 'rejected');
    assert.equal(reject1.jsonBody.verificationAttempts, 1);
    assert.equal(reject1.jsonBody.escalatedByCircuitBreaker, false);

    const replay = await handleVerifyWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: room.sessionId, workOrderId: wo.workOrderId },
        body: { superMasterSessionId: smSessionId, sourceMessageId: verifyTriggerMsg.messageId,
          verdict: 'rejected', evidence: 'Repeated result for the first delivery.' },
      }),
    );
    assert.equal(replay.status, 409);
    const nextDelivery = async (idempotencyKey, content) => {
      const append = await handleAppendWorkOrder(makeReq({
        headers: { cookie: ownerCookie }, params: { sessionId: room.sessionId, workOrderId: wo.workOrderId },
        body: { idempotencyKey, content: 'Repair the delivery and verify the acceptance criteria.' },
      }));
      assert.equal(append.status, 200);
      const finished = await handleAppendMessage(makeReq({
        headers: { authorization: `Bearer ${devRawToken}`, 'x-hub-host-id': 'host-dev' },
        params: { sessionId: devNode.execSessionId },
        body: { turnId: append.jsonBody.append.turnId, role: 'assistant', durationMs: 42, content },
      }));
      assert.equal(finished.status, 201);
      const order = await store.getWorkOrder(room.sessionId, wo.workOrderId);
      const trigger = (await store.listMessages(smSessionId, 50)).find((message) =>
        message.superMasterVerificationMeta?.deliveryKey === order.verificationNotifiedDeliveryKey);
      assert.ok(trigger);
      return trigger.messageId;
    };
    const reworkTriggerId = await nextDelivery('phase-a-rework', 'Reworked commit def1234; tests passed.');
    assert.notEqual(reworkTriggerId, verifyTriggerMsg.messageId);
    const reject2 = await handleVerifyWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: room.sessionId, workOrderId: wo.workOrderId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId: reworkTriggerId,
          verdict: 'rejected',
          evidence: '二次返工仍无 origin/main push 记录',
        },
      }),
      { log() {} },
    );
    assert.equal(reject2.status, 200);
    assert.equal(reject2.jsonBody.verdict, 'needs_lead_triage');
    assert.equal(reject2.jsonBody.verificationAttempts, 2);
    assert.equal(reject2.jsonBody.escalatedByCircuitBreaker, true);

    // 6. A fresh delivery can be verified and clears pendingVerifications.
    const finalTriggerId = await nextDelivery('phase-a-final-rework', 'Reworked commit abc1234; tests passed.');
    const passRes = await handleVerifyWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: room.sessionId, workOrderId: wo.workOrderId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId: finalTriggerId,
          verdict: 'verified',
          evidence: '已核验 origin/main commit abc1234 且 npm run test:ci 全绿',
        },
      }),
      { log() {} },
    );
    assert.equal(passRes.status, 200);
    assert.equal(passRes.jsonBody.verdict, 'verified');
    assert.ok(passRes.jsonBody.workOrder.verifiedAt);

    const dirAfterPass = await handleSuperMasterDirectory(
      makeReq({ headers: { cookie: ownerCookie } }),
      { log() {} },
    );
    assert.equal(dirAfterPass.jsonBody.pendingVerifications.length, 0);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('Workspace Git/Push health reporting in global directory & Work Order blocked status detection', async () => {
  const prevEnv = { ...process.env };
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    process.env.HUB_SESSION_SECRET = 'test-secret-blocked-git-health';
    process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
    delete process.env.WEB_PUBSUB_CONNECTION_STRING;

    const nodeCrypto = require('node:crypto');
    const smRawToken = 'sm-tok-health-001';
    const devRawToken = 'dev-tok-health-001';
    const smHash = `sha256:${nodeCrypto.createHash('sha256').update(smRawToken).digest('hex')}`;
    const devHash = `sha256:${nodeCrypto.createHash('sha256').update(devRawToken).digest('hex')}`;

    await store.saveAgentNode({
      agentId: 'host-sm',
      displayName: 'Super Master Host',
      adapterType: 'copilot-cli',
      allowedMembers: ['owner'],
      tokenHash: smHash,
    });
    await store.saveAgentNode({
      agentId: 'host-proxy',
      displayName: 'Proxy Blocked Host',
      adapterType: 'copilot-cli',
      allowedMembers: ['owner'],
      tokenHash: devHash,
    });
    await store.upsertHost({
      hostId: 'host-sm',
      displayName: 'Super Master Host',
      adapterType: 'copilot-cli',
      version: '0.2.39',
      workspaceTree: [
        {
          workspaceId: 'ws-ok',
          title: 'web-agent-hub',
          path: 'C:\\repo\\web-agent-hub',
          git: {
            repo: 'alice/web-agent-hub',
            branch: 'main',
            commit: '1111aaa',
            dirty: false,
            remoteHost: 'github.com',
            ghUser: 'alice',
            pushHealth: 'ok',
          },
        },
      ],
    });
    await store.upsertHost({
      hostId: 'host-proxy',
      displayName: 'Proxy Blocked Host',
      adapterType: 'copilot-cli',
      version: '0.2.39',
      workspaceTree: [
        {
          workspaceId: 'ws-proxy',
          title: 'web-agent-hub',
          path: 'C:\\proxy\\web-agent-hub',
          git: {
            repo: 'alice/web-agent-hub',
            branch: 'main',
            commit: '2222bbb',
            dirty: false,
            remoteHost: 'ghfast.top',
            pushHealth: 'blocked',
            pushHealthReason: 'origin 使用代理镜像 (ghfast.top)，无法直连推送',
          },
        },
      ],
    });

    const ownerCookie = makeAuthCookie('owner');

    // 1. Global directory exposes per-workspace Git/Push health metadata
    const dirRes = await handleSuperMasterDirectory(
      makeReq({ headers: { cookie: ownerCookie } }),
      { log() {} },
    );
    assert.equal(dirRes.status, 200);
    const proxyAgent = dirRes.jsonBody.agents.find((a) => a.hostId === 'host-proxy');
    assert.ok(proxyAgent);
    assert.equal(proxyAgent.workspaces[0].git.pushHealth, 'blocked');
    assert.equal(proxyAgent.workspaces[0].git.remoteHost, 'ghfast.top');
    assert.match(proxyAgent.workspaces[0].git.pushHealthReason, /ghfast\.top/);

    // 2. Work order reply reporting prerequisite blocker transitions to 'blocked' (not 'completed')
    // Exercise legacy delivery detection, not the strict pre-dispatch health gate.
    await store.saveSuperMasterPolicy('owner', { delegationMode: 'prefer_delegate' });
    const room = await store.createSession({
      sessionId: 'sess_blocked_room',
      hostId: 'room',
      title: '派单',
      memberId: 'owner',
      kind: 'room',
      participants: ['host-sm', 'host-proxy'],
      leadHostId: 'host-sm',
      projectRepo: { repo: 'alice/web-agent-hub', ref: 'main' },
    });
    const smCreate = await handleCreateSession(
      makeReq({ headers: { cookie: ownerCookie }, body: { isSuperMaster: true, hostId: 'host-sm' } }),
      { log() {} },
    );
    const smSessionId = smCreate.jsonBody.session.sessionId;
    const humanMsg = await store.appendMessage(smSessionId, {
      role: 'user',
      senderType: 'user',
      senderId: 'owner',
      content: '测试 blocked 状态识别',
    });

    const createRes = await handleCreateWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: room.sessionId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId: humanMsg.messageId,
          title: '测试环境阻塞识别',
          prompt: '修改并推送 main',
          executionMode: 'autopilot',
          targetHostIds: ['host-proxy'],
        },
      }),
      { log() {} },
    );
    assert.equal(createRes.status, 201);
    const wo = createRes.jsonBody.workOrder;
    const node = wo.nodes['host-proxy'];

    const replyRes = await handleAppendMessage(
      makeReq({
        headers: { authorization: `Bearer ${devRawToken}`, 'x-hub-host-id': 'host-proxy' },
        params: { sessionId: node.execSessionId },
        body: {
          role: 'assistant',
          turnId: node.turnId,
          durationMs: 42,
          content: '**前置条件未满足，未开始修改。** 当前 origin 指向第三方代理 ghfast.top，TLS 证书吊销检查失败，无法安全验证推送权限。工作区未修改。',
        },
      }),
      { log() {} },
    );
    assert.equal(replyRes.status, 201);

    const updatedWo = await store.getWorkOrder(room.sessionId, wo.workOrderId);
    assert.equal(updatedWo.status, 'blocked');
    assert.equal(updatedWo.nodes['host-proxy'].status, 'blocked');
    assert.equal(updatedWo.verificationStatus, 'needs_lead_triage');
    assert.equal(updatedWo.verificationAlertPending, false);
    assert.ok(updatedWo.triageWakeSessionId);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

async function chatPreferenceFixture(t) {
  const prevEnv = { ...process.env };
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => { process.env = prevEnv; resetStoreForTest(null); });
  process.env.HUB_SESSION_SECRET = 'chat-preferences-test-secret';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner' },
    { memberId: 'other', role: 'family', allowedHosts: ['desktop', 'worker'] },
  ]);
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).hostname, 'pubsub.example.test');
    sent.push(JSON.parse(options.body));
    return { ok: true, status: 202 };
  });
  const workspaceTree = [{ workspaceId: 'ws', sessions: [{ sessionId: 'copilot-watch' }] }];
  for (const [hostId, adapterType] of [['desktop', 'dsh'], ['worker', 'copilot-cli']]) {
    await store.upsertHost({ hostId, adapterType, workspaceTree, models: ['Legacy/Manual'],
      controlPlane: { sdkAvailable: true, readonlyCapable: true } });
  }
  const create = (sessionId, config = {}) => store.createSession({
    sessionId, memberId: 'owner', hostId: 'desktop', title: sessionId, ...config,
  });
  await create('single');
  await create('other-chat');
  await create('sm', { hostId: 'worker', isSuperMaster: true, preferredModel: 'Legacy/Manual' });
  const req = (sessionId, body, memberId = 'owner') => makeReq({
    headers: { cookie: makeAuthCookie(memberId) }, params: { sessionId }, body,
  });
  const update = (sessionId, chatPreferences, memberId) => handleUpdateSession(req(sessionId, { chatPreferences }, memberId));
  return { store, create, req, update, sent };
}

test('chat preferences dispatch the pinned model without changing the DSH or Copilot turn profile', async (t) => {
  const { store, create, req, update, sent } = await chatPreferenceFixture(t);
  const policy = await store.saveSuperMasterPolicy('owner', { reasoningEffort: 'xhigh', localEditPolicy: 'orchestrate_only' });
  const pinned = { mode: 'pinned', id: 'OtherProvider/SameModel' };
  const adaptive = { mode: 'adaptive' };
  const savedSingle = await update('single', { model: { expectedRevision: 0, value: pinned } });
  const savedSuperMaster = await update('sm', { reasoning: { expectedRevision: 0, value: adaptive } });
  assert.equal(savedSingle.status, 200);
  assert.equal(savedSuperMaster.status, 200);

  const list = await handleListSessions(req());
  const sessions = Object.fromEntries(list.jsonBody.sessions.map((session) => [session.sessionId, session]));
  assert.deepEqual(sessions.single.chatPreferences, { model: { revision: 1, value: pinned } });
  assert.equal(sessions['other-chat'].chatPreferences, undefined);
  assert.deepEqual(sessions.sm.chatPreferences, { reasoning: { revision: 1, value: adaptive } });
  assert.equal(sessions.sm.preferredModel, 'Legacy/Manual');
  assert.deepEqual(await store.getSuperMasterPolicy('owner'), policy);
  assert.equal(sent.length, 0, 'saving preferences must not dispatch a turn');

  assert.equal((await handleSubmitTurn(req('single', { prompt: 'Check the legacy single chat path' }))).status, 202);
  assert.equal((await handleSubmitTurn(req('sm', { prompt: 'Check the legacy Super Master path' }))).status, 202);
  const turns = sent.filter((event) => event.type === 'turn.start');
  assert.equal(turns.length, 2);
  assert.equal(turns[0].payload.foregroundInteractive, true);
  assert.equal(turns[0].payload.turnProfile, undefined);
  assert.equal(turns[1].payload.turnProfile, 'super_master_interactive');
  assert.deepEqual(turns.map((event) => [event.hostId, event.payload.model, event.payload.reasoningEffort]), [
    ['desktop', pinned.id, undefined], ['worker', 'Legacy/Manual', 'xhigh'],
  ]);
  assert.equal(turns[1].payload.executionMode, 'readonly');
  assert.ok(turns.every((event) => !Object.hasOwn(event.payload, 'chatPreferences')));
  await create('native-direct', { hostId: 'worker', dshSessionId: 'native-sid-1' });
  assert.equal((await handleSubmitTurn(req('native-direct', { prompt: 'Check native direct interactive flag' }))).status, 202);
  const nativeTurn = sent.filter((event) => event.type === 'turn.start').at(-1);
  assert.equal(nativeTurn.payload.foregroundInteractive, true);
  assert.equal(nativeTurn.payload.turnProfile, undefined);
});

test('Super Master model preferences agree across PATCH, GET and dispatch, including host fallback', async (t) => {
  const { req, update, sent } = await chatPreferenceFixture(t);
  for (const [revision, value, effectiveModel, fallback] of [
    [0, { mode: 'pinned', id: 'OtherProvider/SameModel' }, '', true],
    [1, { mode: 'pinned', id: 'Legacy/Manual' }, 'Legacy/Manual', false],
    [2, { mode: 'automatic' }, '', false],
    [3, null, 'Legacy/Manual', false],
  ]) {
    const saved = await update('sm', { model: { expectedRevision: revision, value } });
    const listed = (await handleListSessions(req())).jsonBody.sessions.find((session) => session.sessionId === 'sm');
    for (const session of [saved.jsonBody.session, listed]) {
      assert.equal(session.preferredModel, 'Legacy/Manual');
      assert.equal(session.effectiveModel, effectiveModel);
      assert.equal(Boolean(session.modelFallbackNotice), fallback);
    }
    const turn = await handleSubmitTurn(req('sm', { prompt: 'Check the selected model' }));
    assert.equal(turn.status, 202);
    assert.equal(sent.find((event) => event.type === 'turn.start' && event.turnId === turn.jsonBody.turnId).payload.model,
      effectiveModel || undefined);
  }
});

test('chat preferences merge disjoint concurrent edits and reject stale edits atomically', async (t) => {
  const { store, req, update } = await chatPreferenceFixture(t);
  const model = { expectedRevision: 0, value: { mode: 'automatic' } };
  const reasoning = { expectedRevision: 0, value: { mode: 'pinned', effort: 'xhigh' } };
  const results = await Promise.all([
    update('single', { model }),
    update('single', { reasoning }),
    handleUpdateSession(req('single', { blockedPeerSessionIds: ['blocked'] })),
  ]);
  assert.deepEqual(results.map((result) => result.status), [200, 200, 200]);
  const stale = await update('single', {
    model: { expectedRevision: 0, value: null },
    reasoning: { expectedRevision: 1, value: { mode: 'model-default' } },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.jsonBody.code, 'CHAT_PREFERENCES_CONFLICT');
  const { chatPreferences, blockedPeerSessionIds } = await store.getSession('single');
  assert.deepEqual(chatPreferences, {
    model: { revision: 1, value: model.value },
    reasoning: { revision: 1, value: reasoning.value },
  });
  assert.deepEqual(blockedPeerSessionIds, ['blocked']);

  const clear = await update('single', { model: { expectedRevision: 1, value: null } });
  assert.deepEqual(clear.jsonBody.session.chatPreferences.model, { revision: 2, value: null });
  assert.equal((await update('single', { model })).status, 409, 'clearing must not reset the revision');
});

test('chat preferences reject mixed, invalid and non-interactive writes', async (t) => {
  const { store, create, req, update } = await chatPreferenceFixture(t);
  const preferences = { model: { expectedRevision: 0, value: { mode: 'automatic' } } };
  for (const config of [
    { sessionId: 'room', kind: 'room' },
    { sessionId: 'watch', hostId: 'worker', dshSessionId: 'copilot-watch' },
    { sessionId: 'verifier', isSuperMaster: true, sessionRole: 'super_master_verifier' },
    { sessionId: 'work', workOrderId: 'bound-order' },
  ]) {
    await create(config.sessionId, config);
    assert.equal((await update(config.sessionId, preferences)).status, 403, config.sessionId);
  }
  await store.upsertHost({ hostId: 'worker', workspaceTree: [] });
  assert.equal((await update('watch', preferences)).status, 403, 'a persisted import stays outside the editable scope after discovery drops it');
  await store.updateSession('other-chat', { archivedAt: '2026-01-01T00:00:00Z' });
  assert.equal((await update('other-chat', preferences)).status, 403);
  assert.equal((await update('single', preferences, 'other')).status, 403);
  assert.equal((await handleUpdateSession(req('sm', { chatPreferences: preferences, preferredModel: 'Other' }))).status, 400);
  for (const bad of [
    {},
    { model: { value: { mode: 'automatic' } } },
    { model: { expectedRevision: 0, value: { mode: 'pinned', id: ' Provider/Model ' } } },
    { reasoning: { expectedRevision: 0, value: { mode: 'pinned', effort: 'auto' } } },
    { reasoning: { expectedRevision: 0, value: { mode: 'model-default', effort: 'low' } } },
  ]) assert.equal((await update('single', bad)).status, 400);
  assert.equal((await update('single!', preferences)).status, 400, 'never write to a normalized alias');
  assert.equal((await store.getSession('single')).chatPreferences, undefined);
  assert.equal((await store.getSession('sm')).preferredModel, 'Legacy/Manual');
});

test('single chat reasoning effort: Copilot CLI and DSH apply session preference, one-turn override, queue capture; unsupported runtimes fail closed', async (t) => {
  const { store, create, req, update, sent } = await chatPreferenceFixture(t);
  await store.upsertHost({
    hostId: 'legacy-node',
    adapterType: 'custom-legacy',
    workspaceTree: [],
    models: ['Legacy/Model'],
  });
  await create('copilot-direct', { hostId: 'worker', agentType: 'copilot-cli' });
  await create('legacy-direct', { hostId: 'legacy-node', agentType: 'custom-legacy' });

  // 1) Persisted session preference on copilot-cli forwards reasoningEffort on turn.start
  const pinHigh = await update('copilot-direct', {
    reasoning: { expectedRevision: 0, value: { mode: 'pinned', effort: 'high' } },
  });
  assert.equal(pinHigh.status, 200);

  assert.equal((await handleSubmitTurn(req('copilot-direct', { prompt: 'First direct turn' }))).status, 202);
  let turnStarts = sent.filter((e) => e.type === 'turn.start');
  assert.equal(turnStarts.at(-1).payload.reasoningEffort, 'high');

  // 2) One-turn override (concrete 'low') overrides session preference for one turn only
  assert.equal((await handleSubmitTurn(req('copilot-direct', { prompt: 'Quick check', reasoningEffort: 'low' }))).status, 202);
  turnStarts = sent.filter((e) => e.type === 'turn.start');
  assert.equal(turnStarts.at(-1).payload.reasoningEffort, 'low');

  // 3) One-turn 'auto' / 'model-default' clears pinned preference for that turn only
  assert.equal((await handleSubmitTurn(req('copilot-direct', { prompt: 'Use model default', reasoningEffort: 'auto' }))).status, 202);
  turnStarts = sent.filter((e) => e.type === 'turn.start');
  assert.equal(turnStarts.at(-1).payload.reasoningEffort, undefined);

  // Next turn without override resumes persisted 'high'
  assert.equal((await handleSubmitTurn(req('copilot-direct', { prompt: 'Back to pinned' }))).status, 202);
  turnStarts = sent.filter((e) => e.type === 'turn.start');
  assert.equal(turnStarts.at(-1).payload.reasoningEffort, 'high');

  // 4) Resetting session preference to model-default omits reasoningEffort
  const reset = await update('copilot-direct', {
    reasoning: { expectedRevision: 1, value: { mode: 'model-default' } },
  });
  assert.equal(reset.status, 200);
  assert.equal((await handleSubmitTurn(req('copilot-direct', { prompt: 'Default again' }))).status, 202);
  turnStarts = sent.filter((e) => e.type === 'turn.start');
  assert.equal(turnStarts.at(-1).payload.reasoningEffort, undefined);

  // 5) Invalid reasoningEffort (including Super Master-only 'adaptive') is rejected with 400
  //    without appending an orphaned user message or mutating default '新对话' title
  await create('fresh-direct', { hostId: 'worker', agentType: 'copilot-cli', title: '新对话' });
  for (const badEffort of ['adaptive', 'ultra']) {
    const badRes = await handleSubmitTurn(req('fresh-direct', { prompt: 'Bad effort prompt', reasoningEffort: badEffort }));
    assert.equal(badRes.status, 400);
    assert.equal(badRes.jsonBody.code, 'INVALID_REASONING_EFFORT');
  }
  assert.equal((await store.listMessages('fresh-direct')).length, 0, '400 rejection must not append an orphaned user message');
  assert.equal((await store.getSession('fresh-direct')).title, '新对话', '400 rejection must not mutate session title');

  // 6) DSH direct chat (supported since #283) forwards persisted preference and one-turn overrides cleanly
  const pinDsh = await update('single', {
    reasoning: { expectedRevision: 0, value: { mode: 'pinned', effort: 'high' } },
  });
  assert.equal(pinDsh.status, 200);
  assert.equal((await handleSubmitTurn(req('single', { prompt: 'DSH pinned' }))).status, 202);
  turnStarts = sent.filter((e) => e.type === 'turn.start');
  assert.equal(turnStarts.at(-1).hostId, 'desktop');
  assert.equal(turnStarts.at(-1).payload.reasoningEffort, 'high');

  assert.equal((await handleSubmitTurn(req('single', { prompt: 'DSH one-turn medium', reasoningEffort: 'medium' }))).status, 202);
  turnStarts = sent.filter((e) => e.type === 'turn.start');
  assert.equal(turnStarts.at(-1).payload.reasoningEffort, 'medium');

  // 7) Unsupported and missing/unknown runtimes reject explicit concrete reasoningEffort fail-closed and ignore saved pins
  assert.equal((await update('legacy-direct', {
    reasoning: { expectedRevision: 0, value: { mode: 'pinned', effort: 'high' } },
  })).status, 200);
  const legacyBefore = (await store.listMessages('legacy-direct')).length;
  const legacyExplicit = await handleSubmitTurn(req('legacy-direct', { prompt: 'Legacy explicit', reasoningEffort: 'high' }));
  assert.equal(legacyExplicit.status, 400);
  assert.equal(legacyExplicit.jsonBody.code, 'REASONING_EFFORT_UNSUPPORTED');
  assert.equal((await store.listMessages('legacy-direct')).length, legacyBefore);
  assert.equal((await handleSubmitTurn(req('legacy-direct', { prompt: 'Legacy normal' }))).status, 202);
  turnStarts = sent.filter((e) => e.type === 'turn.start');
  assert.equal(turnStarts.at(-1).hostId, 'legacy-node');
  assert.equal(turnStarts.at(-1).payload.reasoningEffort, undefined);

  await create('unknown-runtime', { hostId: 'missing-host', agentType: '', title: '新对话' });
  const unknownExplicit = await handleSubmitTurn(req('unknown-runtime', { prompt: 'Unknown explicit', reasoningEffort: 'high' }));
  assert.equal(unknownExplicit.status, 400);
  assert.equal(unknownExplicit.jsonBody.code, 'REASONING_EFFORT_UNSUPPORTED');
  assert.equal((await store.listMessages('unknown-runtime')).length, 0);

  // 8) End-to-end direct chat assistant reply persists reasoningMeta from turnTelemetry
  const nodeCrypto = require('node:crypto');
  const hostToken = 'direct-reasoning-meta-token';
  await store.saveAgentNode({
    agentId: 'worker',
    displayName: 'Worker',
    adapterType: 'copilot-cli',
    allowedMembers: ['owner'],
    tokenHash: `sha256:${nodeCrypto.createHash('sha256').update(hostToken).digest('hex')}`,
  });
  const appendRes = await handleAppendMessage(makeReq({
    headers: { authorization: `Bearer ${hostToken}`, 'x-hub-host-id': 'worker' },
    params: { sessionId: 'copilot-direct' },
    body: {
      role: 'assistant',
      turnId: 't_direct_meta',
      content: 'Direct chat reply with high effort.',
      durationMs: 1800,
      turnTelemetry: {
        requestedEffort: 'high',
        effectiveEffort: 'high',
        effortFallback: false,
        durationMs: 1800,
      },
    },
  }));
  assert.equal(appendRes.status, 201);
  const directMessages = await store.listMessages('copilot-direct');
  const savedReply = directMessages.find((m) => m.turnId === 't_direct_meta' && m.role === 'assistant');
  assert.ok(savedReply?.reasoningMeta);
  assert.equal(savedReply.reasoningMeta.requestedEffort, 'high');
  assert.equal(savedReply.reasoningMeta.effectiveEffort, undefined);
  assert.equal(savedReply.reasoningMeta.responseEvidence, undefined);
  assert.equal(savedReply.reasoningMeta.replyNodeAlias, 'Worker');

  // 9) Session queue captures direct chat reasoning intent on both Copilot CLI & DSH (with agentNode fallback),
  //    forwards captured reasoningEffort on drain, and rejects invalid/unsupported/unknown runtimes fail-closed
  const { createQueueService } = require('../src/lib/sessionQueue');
  const drainedSubmissions = [];
  const queueService = createQueueService({
    store,
    submit: async (_store, session, _member, body, opts) => {
      drainedSubmissions.push({ sessionId: session.sessionId, reasoningEffort: body.reasoningEffort });
      await opts.dispatch(_store, session.hostId, {
        type: 'turn.start',
        sessionId: session.sessionId,
        turnId: opts.turnId,
        hostId: session.hostId,
        payload: { prompt: body.prompt, ...(body.reasoningEffort ? { reasoningEffort: body.reasoningEffort } : {}) },
      });
      return { status: 202, jsonBody: { turnId: opts.turnId, message: { messageId: 'm_drained' } } };
    },
    dispatch: async () => ({ sent: true }),
    publish: async () => {},
    resolveMember: async () => ({ memberId: 'owner', role: 'owner' }),
  });
  const pinXhigh = await update('copilot-direct', {
    reasoning: { expectedRevision: 2, value: { mode: 'pinned', effort: 'xhigh' } },
  });
  assert.equal(pinXhigh.status, 200);
  await queueService.mutate('copilot-direct', { memberId: 'owner', role: 'owner' }, 'POST', '', {
    prompt: 'Queued inheriting session pin',
    clientItemId: 'c_direct_pin',
  });
  await queueService.mutate('copilot-direct', { memberId: 'owner', role: 'owner' }, 'POST', '', {
    prompt: 'Queued with one-turn low override',
    clientItemId: 'c_direct_low',
    reasoningEffort: 'low',
  });
  await queueService.mutate('copilot-direct', { memberId: 'owner', role: 'owner' }, 'POST', '', {
    prompt: 'Queued with one-turn model-default override',
    clientItemId: 'c_direct_auto',
    reasoningEffort: 'model-default',
  });
  const queued = (await store.getSession('copilot-direct')).queuedTurns;
  assert.deepEqual(queued.map((q) => q.reasoningEffort), ['xhigh', 'low', 'auto']);

  // Drain first queued item once session is idle and verify captured reasoningEffort reaches submit
  await store.updateSession('copilot-direct', { queueActiveTurns: {} });
  await queueService.drain('copilot-direct');
  assert.deepEqual(drainedSubmissions[0], { sessionId: 'copilot-direct', reasoningEffort: 'xhigh' });

  await queueService.mutate('single', { memberId: 'owner', role: 'owner' }, 'POST', '', {
    prompt: 'DSH queued inheriting session pin',
    clientItemId: 'c_dsh_pin',
  });
  assert.equal((await store.getSession('single')).queuedTurns[0].reasoningEffort, 'high');

  // AgentNode fallback when host heartbeat record is absent
  await store.saveAgentNode({
    agentId: 'node-only-copilot',
    displayName: 'Node Only',
    adapterType: 'copilot-cli',
    allowedMembers: ['owner'],
    tokenHash: `sha256:${nodeCrypto.createHash('sha256').update('tok-node-only').digest('hex')}`,
  });
  await create('node-only-direct', { hostId: 'node-only-copilot' });
  await queueService.mutate('node-only-direct', { memberId: 'owner', role: 'owner' }, 'POST', '', {
    prompt: 'Queued via agentNode fallback',
    clientItemId: 'c_node_only',
    reasoningEffort: 'medium',
  });
  assert.equal((await store.getSession('node-only-direct')).queuedTurns[0].reasoningEffort, 'medium');

  await assert.rejects(
    queueService.mutate('copilot-direct', { memberId: 'owner', role: 'owner' }, 'POST', '', {
      prompt: 'Bad queued effort',
      clientItemId: 'c_direct_bad',
      reasoningEffort: 'adaptive',
    }),
    { status: 400 },
  );
  await assert.rejects(
    queueService.mutate('legacy-direct', { memberId: 'owner', role: 'owner' }, 'POST', '', {
      prompt: 'Unsupported runtime queued effort',
      clientItemId: 'c_legacy_bad',
      reasoningEffort: 'high',
    }),
    { status: 400 },
  );
  await assert.rejects(
    queueService.mutate('unknown-runtime', { memberId: 'owner', role: 'owner' }, 'POST', '', {
      prompt: 'Missing runtime queued effort',
      clientItemId: 'c_unknown_bad',
      reasoningEffort: 'high',
    }),
    { status: 400 },
  );
});

test('Super Master preferredModel cross-host fallback & capabilityPacks policy validation and prompt injection', async () => {
  const prevEnv = { ...process.env };
  const nodeCrypto = require('node:crypto');
  process.env.HUB_SESSION_SECRET = 'test-secret-sm-model-caps';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const store = new MemoryStore();
  resetStoreForTest(store);

  try {
    const tokA = `sha256:${nodeCrypto.createHash('sha256').update('tok-a').digest('hex')}`;
    const tokB = `sha256:${nodeCrypto.createHash('sha256').update('tok-b').digest('hex')}`;
    await store.saveAgentNode({
      agentId: 'host-a',
      displayName: 'Host A',
      adapterType: 'copilot-cli',
      allowedMembers: ['owner'],
      tokenHash: tokA,
    });
    await store.saveAgentNode({
      agentId: 'host-b',
      displayName: 'Host B',
      adapterType: 'dsh',
      allowedMembers: ['owner'],
      tokenHash: tokB,
    });
    await store.upsertHost({
      hostId: 'host-a',
      displayName: 'Host A',
      adapterType: 'copilot-cli',
      models: ['claude-opus-4.6', 'gpt-5.3-codex'],
    });
    await store.upsertHost({
      hostId: 'host-b',
      displayName: 'Host B',
      adapterType: 'dsh',
      models: ['deepseek-reasoner'],
    });

    const cookie = makeAuthCookie('owner');

    // 1. Create Super Master on host-a and set preferredModel supported by host-a
    const createRes = await handleCreateSession(makeReq({
      headers: { cookie },
      body: { isSuperMaster: true, hostId: 'host-a', preferredModel: 'claude-opus-4.6' },
    }));
    assert.equal(createRes.status, 201);
    const smSession = createRes.jsonBody.session;
    assert.equal(smSession.preferredModel, 'claude-opus-4.6');

    // 2. PATCH preferredModel and verify effectiveModel
    const patchRes = await handleUpdateSession(makeReq({
      params: { sessionId: smSession.sessionId },
      headers: { cookie },
      body: { preferredModel: 'gpt-5.3-codex' },
    }));
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.jsonBody.session.preferredModel, 'gpt-5.3-codex');
    assert.equal(patchRes.jsonBody.session.effectiveModel, 'gpt-5.3-codex');
    assert.equal(patchRes.jsonBody.session.modelFallbackNotice, '');

    // 3. Switch Super Master host to host-b (does NOT support gpt-5.3-codex):
    //    must preserve preferredModel, fall back effectiveModel to '', and surface fallback notice
    const switchRes = await handleCreateSession(makeReq({
      headers: { cookie },
      body: { isSuperMaster: true, hostId: 'host-b' },
    }));
    assert.equal(switchRes.status, 200);
    assert.equal(switchRes.jsonBody.session.hostId, 'host-b');
    assert.equal(switchRes.jsonBody.session.preferredModel, 'gpt-5.3-codex');
    assert.equal(switchRes.jsonBody.session.effectiveModel, '');
    assert.match(switchRes.jsonBody.session.modelFallbackNotice, /不支持首选模型/);

    // 4. Submit turn on host-b should not pass incompatible model and should report fallback notice
    const turnRes = await handleSubmitTurn(makeReq({
      params: { sessionId: smSession.sessionId },
      headers: { cookie },
      body: { prompt: '查一下全局状态' },
    }));
    assert.equal(turnRes.status, 202);
    assert.equal(turnRes.jsonBody.effectiveModel, undefined);
    assert.match(turnRes.jsonBody.modelFallbackNotice, /不支持首选模型/);

    // 5. Reject unsafe capabilityPack repo / ref (git option injection)
    const badCapRes = await handleSuperMasterPolicyPut(makeReq({
      headers: { cookie },
      body: {
        capabilityPacks: [{ repo: 'alice/engineering-toolkit', ref: '--upload-pack=evil' }],
      },
    }));
    assert.equal(badCapRes.status, 400);
    assert.equal(badCapRes.jsonBody.code, 'INVALID_CAPABILITY_REF');

    // 6. Save valid capabilityPack and verify prompt injection
    const okCapRes = await handleSuperMasterPolicyPut(makeReq({
      headers: { cookie },
      body: {
        capabilityPacks: [
          { repo: 'ssh://git@github.com/Alice/Engineering-Toolkit.git', ref: 'main', enabled: true },
          { repo: 'https://github.com/alice/engineering-toolkit.git/', ref: 'main', enabled: true },
        ],
      },
    }));
    assert.equal(okCapRes.status, 200);
    assert.equal(okCapRes.jsonBody.policy.capabilityPacks.length, 1);
    assert.equal(okCapRes.jsonBody.policy.capabilityPacks[0].repo, 'alice/engineering-toolkit');
    assert.equal(okCapRes.jsonBody.policy.capabilityPacks[0].id, 'alice-engineering-toolkit');

    const promptText = buildSuperMasterSystemPrompt(okCapRes.jsonBody.policy);
    assert.match(promptText, /已挂载通用能力包/);
    assert.match(promptText, /alice\/engineering-toolkit@main/);
    assert.match(promptText, /\.hub-capabilities\/alice-engineering-toolkit/);
    assert.match(promptText, /Hub 安全红线与用户权限护栏 > Super Master 通用能力包 > 宿主本机全局配置/);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('Super Master 4 behavior configs: defaults, validation, persistence, turn.start mapping, and concise receipt prompt', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-secret-super-master-behavior-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const store = new MemoryStore();
  resetStoreForTest(store);

  try {
    const cookie = makeAuthCookie('owner');
    const now = new Date().toISOString();
    await store.saveAgentNode({
      agentId: 'host-sm',
      displayName: 'SM Node',
      adapterType: 'copilot-cli',
      allowedMembers: ['owner'],
      tokenHash: 'hash-sm',
    });
    await store.upsertHost({
      hostId: 'host-sm',
      displayName: 'SM Node',
      adapterType: 'copilot-cli',
      busy: false,
      lastSeenAt: now,
    });

    // 1. Default policy (and backward compatibility for legacy persisted policy without the 4 fields)
    await store.saveSuperMasterPolicy('owner', {
      actionRules: { dispatch_task: 'allow' },
      customGuards: [],
    });
    const getDef = await handleSuperMasterPolicyGet(makeReq({ headers: { cookie } }));
    assert.equal(getDef.status, 200);
    assert.equal(getDef.jsonBody.policy.reasoningEffort, 'high');
    assert.equal(getDef.jsonBody.policy.localEditPolicy, 'orchestrate_only');
    assert.equal(getDef.jsonBody.policy.delegationMode, 'strict');
    assert.equal(getDef.jsonBody.policy.verificationMode, 'strict');

    // 2. Validation rejects invalid enum values
    const badReasoning = await handleSuperMasterPolicyPut(makeReq({
      headers: { cookie },
      body: { reasoningEffort: 'ultra' },
    }));
    assert.equal(badReasoning.status, 400);
    assert.equal(badReasoning.jsonBody.code, 'INVALID_REASONING_EFFORT');

    const badLocalEdit = await handleSuperMasterPolicyPut(makeReq({
      headers: { cookie },
      body: { localEditPolicy: 'yolo' },
    }));
    assert.equal(badLocalEdit.status, 400);
    assert.equal(badLocalEdit.jsonBody.code, 'INVALID_LOCAL_EDIT_POLICY');

    const badDelegation = await handleSuperMasterPolicyPut(makeReq({
      headers: { cookie },
      body: { delegationMode: 'always_self' },
    }));
    assert.equal(badDelegation.status, 400);
    assert.equal(badDelegation.jsonBody.code, 'INVALID_DELEGATION_MODE');

    const badVerification = await handleSuperMasterPolicyPut(makeReq({
      headers: { cookie },
      body: { verificationMode: 'none' },
    }));
    assert.equal(badVerification.status, 400);
    assert.equal(badVerification.jsonBody.code, 'INVALID_VERIFICATION_MODE');

    // 3. System prompt reflects behavior config + concise receipt rules
    const defaultPrompt = buildSuperMasterSystemPrompt(getDef.jsonBody.policy);
    assert.match(defaultPrompt, /orchestrate_only/);
    assert.match(defaultPrompt, /严格派单/);
    assert.match(defaultPrompt, /严格证据验收/);
    assert.match(defaultPrompt, /极简验收回执/);
    assert.match(defaultPrompt, /verify_task\(evidence\)/);
    assert.match(defaultPrompt, /仅用 1 句话/);

    // 4. Create Super Master session & submit turn under default policy (orchestrate_only + high)
    const createRes = await handleCreateSession(makeReq({
      headers: { cookie },
      body: { isSuperMaster: true, hostId: 'host-sm' },
    }));
    assert.equal(createRes.status, 201);
    const smSessionId = createRes.jsonBody.session.sessionId;

    const turn1 = await handleSubmitTurn(makeReq({
      params: { sessionId: smSessionId },
      headers: { cookie },
      body: { prompt: '帮我查全局状态', executionMode: 'autopilot' },
    }));
    assert.equal(turn1.status, 202);
    const pending1 = await store.listPendingTurns('host-sm');
    const env1 = pending1.find((p) => p.turnId === turn1.jsonBody.turnId)?.envelope;
    assert.ok(env1);
    assert.equal(env1.payload.executionMode, 'readonly');
    assert.equal(env1.payload.autoApprove, false);
    assert.equal(env1.payload.localEditPolicy, 'orchestrate_only');
    assert.equal(env1.payload.reasoningEffort, 'high');

    // 5. Update policy to allow_edit + auto reasoning + prefer_delegate + light verification
    const putCustom = await handleSuperMasterPolicyPut(makeReq({
      headers: { cookie },
      body: {
        reasoningEffort: 'auto',
        localEditPolicy: 'allow_edit',
        delegationMode: 'prefer_delegate',
        verificationMode: 'light',
      },
    }));
    assert.equal(putCustom.status, 200);
    assert.equal(putCustom.jsonBody.policy.reasoningEffort, 'auto');
    assert.equal(putCustom.jsonBody.policy.localEditPolicy, 'allow_edit');
    assert.equal(putCustom.jsonBody.policy.delegationMode, 'prefer_delegate');
    assert.equal(putCustom.jsonBody.policy.verificationMode, 'light');

    const turn2 = await handleSubmitTurn(makeReq({
      params: { sessionId: smSessionId },
      headers: { cookie },
      body: { prompt: '允许本机编辑测试', executionMode: 'autopilot' },
    }));
    assert.equal(turn2.status, 202);
    const pending2 = await store.listPendingTurns('host-sm');
    const env2 = pending2.find((p) => p.turnId === turn2.jsonBody.turnId)?.envelope;
    assert.ok(env2);
    assert.equal(env2.payload.executionMode, 'autopilot');
    assert.equal(env2.payload.autoApprove, true);
    assert.equal(env2.payload.localEditPolicy, 'allow_edit');
    assert.equal(env2.payload.reasoningEffort, 'medium');
    assert.equal(env2.payload.reasoningEffortSource, 'auto:standard_coordination');
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('GET /api/super-master/directory retains pending verification and only the latest 15 terminal work orders across rooms', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-secret-global-ledger-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const store = new MemoryStore();
  resetStoreForTest(store);

  try {
    await store.saveAgentNode({
      agentId: 'host-dev',
      displayName: '开发机 A',
      adapterType: 'copilot-cli',
      allowedMembers: ['owner'],
      tokenHash: 'hash-dev',
    });
    await store.upsertHost({
      hostId: 'host-dev',
      displayName: '开发机 A',
      adapterType: 'copilot-cli',
    });

    await store.createSession({
      sessionId: 'room_alpha',
      hostId: 'room',
      title: 'web-agent-hub',
      memberId: 'owner',
      kind: 'room',
      participants: ['host-dev'],
      projectRepo: { repo: 'alice/web-agent-hub', ref: 'main' },
    });
    await store.createSession({
      sessionId: 'room_beta',
      hostId: 'room',
      title: 'example-toolkit',
      memberId: 'owner',
      kind: 'room',
      participants: ['host-dev'],
      projectRepo: { repo: 'alice/engineering-toolkit', ref: 'main' },
    });

    // Seed 52 work orders across two rooms (mix of super_master and room-direct origins)
    const baseMs = Date.parse('2026-12-11T10:00:00.000Z');
    for (let i = 0; i < 52; i += 1) {
      const isAlpha = i % 2 === 0;
      const roomId = isAlpha ? 'room_alpha' : 'room_beta';
      const isSm = i % 3 === 0;
      const ts = new Date(baseMs + i * 60000).toISOString();
      const woId = `wo_${String(i).padStart(2, '0')}`;
      await store.createWorkOrder(roomId, {
        workOrderId: woId,
        title: `工单 #${i}`,
        status: i >= 50 ? 'running' : 'done',
        executionMode: 'autopilot',
        targetHostIds: ['host-dev'],
        nodes: {
          'host-dev': {
            hostId: 'host-dev',
            displayName: '开发机 A',
            status: i === 51 ? 'running' : 'done',
          },
        },
        ...(isSm ? { dispatchedBySuperMasterSessionId: 'sess_sm_global', verificationStatus: 'pending_verification' } : {}),
        createdAt: ts,
      });
      store.workOrders.get(roomId).get(woId).updatedAt = ts;
    }

    const cookie = makeAuthCookie('owner');
    const res = await handleSuperMasterDirectory(
      makeReq({ headers: { cookie } }),
      { log() {} },
    );
    assert.equal(res.status, 200, JSON.stringify(res.jsonBody));
    const body = res.jsonBody;

    // All pending verifications and both running orders survive the wire budget.
    assert.ok(body.activeWorkOrders.length >= 19 && body.activeWorkOrders.length <= 34);
    assert.equal(body.activeWorkOrders[0].workOrderId, 'wo_51');
    assert.ok(body.activeWorkOrders.some((w) => w.workOrderId === 'wo_00'));
    assert.ok(body.activeWorkOrders.filter((w) => w.status === 'done' && w.verificationStatus !== 'pending_verification').length <= 15);

    // Verify origin tags & attribution metadata for both Super Master and room-direct work orders
    const latestSm = body.activeWorkOrders.find((w) => w.workOrderId === 'wo_51');
    assert.equal(latestSm.origin, 'super_master');
    assert.equal(latestSm.dispatchedBySuperMasterSessionId, 'sess_sm_global');
    assert.equal(latestSm.roomId, 'room_beta');
    assert.equal(latestSm.roomTitle, undefined);
    assert.equal(latestSm.projectRepo, 'alice/engineering-toolkit');
    assert.equal(latestSm.targetHostId, 'host-dev');
    assert.equal(latestSm.targetDisplayName, undefined);
    assert.equal(latestSm.status, 'running');
    assert.equal(latestSm.verificationStatus, 'pending_verification');

    const latestRoomDirect = body.activeWorkOrders.find((w) => w.workOrderId === 'wo_50');
    assert.equal(latestRoomDirect.origin, 'room');
    assert.equal(latestRoomDirect.dispatchedBySuperMasterSessionId, undefined);
    assert.equal(latestRoomDirect.roomId, 'room_alpha');
    assert.equal(latestRoomDirect.roomTitle, undefined);
    assert.equal(latestRoomDirect.projectRepo, 'alice/web-agent-hub');

    // Backward compatibility: delegatedWorkOrders & pendingVerifications still only contain Super Master work orders
    assert.ok(body.delegatedWorkOrders.length > 0);
    assert.ok(body.delegatedWorkOrders.every((reference) => {
      const order = body.activeWorkOrders.find((w) => w.workOrderId === reference.workOrderId);
      return order.origin === 'super_master' && Boolean(order.dispatchedBySuperMasterSessionId);
    }));
    assert.ok(body.pendingVerifications.length > 0);
    assert.ok(body.pendingVerifications.every((w) => w.verificationStatus === 'pending_verification'));
    assert.equal(body.pendingVerifications.length, 18);
    assert.equal(body.workOrderSummariesCompacted, true);
    assert.ok(Buffer.byteLength(JSON.stringify(body)) < 25000);
    const ledger = await handleSuperMasterWorkOrders(makeReq({ headers: { cookie }, url: 'http://localhost/api/super-master/work-orders?limit=100' }));
    assert.equal(ledger.jsonBody.total, 52);
    const fullSm = ledger.jsonBody.workOrders.find((w) => w.workOrderId === 'wo_51');
    assert.equal(fullSm.roomTitle, 'example-toolkit');
    assert.equal(fullSm.targetDisplayName, '开发机 A');
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('Super Master direct work order (decoupled from room): enforces projectRepo gate, supports list/get/append/stop/auto-verify, and appears in directory with ownerKind=super_master', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-secret-sm-direct-wo-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const store = new MemoryStore();
  resetStoreForTest(store);
  await store.saveSuperMasterPolicy('owner', { parallelVerification: false });

  try {
    const ownerCookie = makeAuthCookie('owner');
    const nowIso = new Date().toISOString();

    const smRawToken = 'sm_direct_token_1234567890';
    const smTokenHash = `sha256:${require('node:crypto').createHash('sha256').update(smRawToken).digest('hex')}`;
    const workerRawToken = 'worker_direct_token_1234567890';
    const workerTokenHash = `sha256:${require('node:crypto').createHash('sha256').update(workerRawToken).digest('hex')}`;

    await store.saveAgentNode({
      agentId: 'host-sm',
      displayName: 'SM Host',
      adapterType: 'dsh',
      allowedMembers: ['owner'],
      tokenHash: smTokenHash,
    });
    await store.upsertHost({
      hostId: 'host-sm',
      displayName: 'SM Host',
      adapterType: 'dsh',
      lastSeenAt: nowIso,
      workspaceTree: [],
    });

    await store.saveAgentNode({
      agentId: 'host-worker',
      displayName: 'Worker Node',
      adapterType: 'copilot-cli',
      allowedMembers: ['owner'],
      tokenHash: workerTokenHash,
    });
    await store.upsertHost({
      hostId: 'host-worker',
      displayName: 'Worker Node',
      adapterType: 'copilot-cli',
      lastSeenAt: nowIso,
      workspaceTree: [
        {
          workspaceId: 'ws_hub',
          title: 'web-agent-hub',
          path: 'C:\\repo\\web-agent-hub',
          git: { repo: 'alice/web-agent-hub', branch: 'main', commit: 'abc1234' },
        },
      ],
    });

    const smCreateRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: { hostId: 'host-sm', isSuperMaster: true, title: 'Super Master' },
      }),
      { log() {} },
    );
    assert.equal(smCreateRes.status, 201);
    const smSessionId = smCreateRes.jsonBody.session.sessionId;

    const smHumanMsg = await store.appendMessage(smSessionId, {
      role: 'user',
      senderType: 'user',
      senderId: 'owner',
      content: '直接帮我修 web-agent-hub 的 bug，无需建群',
    });

    // 1. Non-matching projectRepo must return 409 NO_MATCHING_WORKSPACE
    const mismatchRes = await handleCreateWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: smSessionId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId: smHumanMsg.messageId,
          targetHostId: 'host-worker',
          projectRepo: 'alice/other-unmounted-repo',
          title: '错误仓库派单',
          prompt: '修改不存在的仓库',
          acceptanceCriteria: ['目标仓库回归测试通过'],
          executionMode: 'autopilot',
        },
      }),
      { log() {} },
    );
    assert.equal(mismatchRes.status, 409);
    assert.equal(mismatchRes.jsonBody.code, 'NO_MATCHING_WORKSPACE');

    // 2. Matching projectRepo succeeds directly on smSessionId without any room!
    const createRes = await handleCreateWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: smSessionId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId: smHumanMsg.messageId,
          targetHostId: 'host-worker',
          projectRepo: 'alice/web-agent-hub',
          workspaceId: 'ws_hub',
          title: '直派修复任务',
          prompt: '完成直派修复并跑测试',
          acceptanceCriteria: ['npm run test:api 通过'],
          executionMode: 'autopilot',
        },
      }),
      { log() {} },
    );
    assert.equal(createRes.status, 201);
    const wo = createRes.jsonBody.workOrder;
    assert.equal(wo.ownerKind, 'super_master');
    assert.equal(wo.roomId, smSessionId);
    assert.equal(wo.dispatchedBySuperMasterSessionId, smSessionId);
    assert.equal(wo.configSnapshot.projectRepo.repo, 'alice/web-agent-hub');
    assert.equal(createRes.jsonBody.noticeMessage, undefined);

    // No raw system dispatch strip written to smSessionId
    const smMsgsAfterCreate = await store.listMessages(smSessionId, 50);
    assert.equal(smMsgsAfterCreate.filter((m) => m.dispatchMeta).length, 0);

    // 3. List & Get work orders on smSessionId work
    const listRes = await handleListWorkOrders(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: smSessionId },
        url: `http://localhost/api/sessions/${smSessionId}/work-orders?superMasterSessionId=${smSessionId}`,
      }),
      { log() {} },
    );
    assert.equal(listRes.status, 200);
    assert.equal(listRes.jsonBody.workOrders.length, 1);
    assert.equal(listRes.jsonBody.workOrders[0].workOrderId, wo.workOrderId);

    const getRes = await handleGetWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: smSessionId, workOrderId: wo.workOrderId },
        url: `http://localhost/api/sessions/${smSessionId}/work-orders/${wo.workOrderId}?superMasterSessionId=${smSessionId}`,
      }),
      { log() {} },
    );
    assert.equal(getRes.status, 200);
    assert.equal(getRes.jsonBody.workOrder.ownerKind, 'super_master');

    // 4. Append works on direct Super Master work order
    const appendRes = await handleAppendWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: smSessionId, workOrderId: wo.workOrderId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId: smHumanMsg.messageId,
          content: '顺便补充一条回归测试',
        },
      }),
      { log() {} },
    );
    assert.equal(appendRes.status, 200);
    assert.equal(appendRes.jsonBody.workOrder.appends.length, 1);

    // 5. Worker completes turn -> auto-triggers Super Master verification (without writing dispatchMeta summary strip)
    const execSessionId = wo.nodes['host-worker'].execSessionId;
    const initialTurnId = wo.nodes['host-worker'].turnId;
    await handleAppendMessage(
      makeReq({
        headers: { authorization: `Bearer ${workerRawToken}`, 'x-hub-host-id': 'host-worker' },
        params: { sessionId: execSessionId },
        body: {
          role: 'assistant',
          turnId: initialTurnId,
          durationMs: 42,
          content: '已完成修复，commit deadbeef，测试全绿。',
        },
      }),
      { log() {} },
    );
    const appendTurnId = appendRes.jsonBody.append.turnId;
    await handleAppendMessage(
      makeReq({
        headers: { authorization: `Bearer ${workerRawToken}`, 'x-hub-host-id': 'host-worker' },
        params: { sessionId: execSessionId },
        body: {
          role: 'assistant',
          turnId: appendTurnId,
          durationMs: 42,
          content: '回归测试也已补充并通过。',
        },
      }),
      { log() {} },
    );

    const smMsgsAfterDone = await store.listMessages(smSessionId, 50);
    assert.equal(smMsgsAfterDone.filter((m) => m.dispatchMeta).length, 0);
    const verifyTriggerMsg = smMsgsAfterDone.find(
      (m) => m.superMasterVerificationMeta && m.superMasterVerificationMeta.workOrderId === wo.workOrderId,
    );
    assert.ok(verifyTriggerMsg, 'Direct SM work order completion must trigger verification card');
    assert.equal(verifyTriggerMsg.superMasterVerificationMeta.roomTitle, '');

    // 6. Directory returns a pointer; the independent Web ledger retains display metadata.
    const dirRes = await handleSuperMasterDirectory(
      makeReq({ headers: { cookie: ownerCookie } }),
      { log() {} },
    );
    assert.equal(dirRes.status, 200);
    const dirWo = dirRes.jsonBody.activeWorkOrders.find((w) => w.workOrderId === wo.workOrderId);
    assert.ok(dirWo, 'Directory must include direct Super Master work order');
    assert.equal(dirWo.ownerKind, 'super_master');
    assert.equal(dirWo.origin, 'super_master');
    assert.equal(dirWo.roomId, smSessionId);
    assert.equal(dirWo.roomTitle, undefined);
    assert.equal(dirWo.projectRepo, 'alice/web-agent-hub');
    assert.equal(dirWo.workspaceTitle, undefined);
    assert.equal(dirWo.targetSessionId, undefined);
    const ledger = await handleSuperMasterWorkOrders(makeReq({ headers: { cookie: ownerCookie } }));
    const ledgerWo = ledger.jsonBody.workOrders.find((w) => w.workOrderId === wo.workOrderId);
    assert.equal(ledgerWo.roomTitle, '');
    assert.equal(ledgerWo.workspaceTitle, 'web-agent-hub');
    assert.equal(ledgerWo.targetSessionId, execSessionId);

    // 7. Verify works on direct work order without writing dispatchMeta strip
    const verifyRes = await handleVerifyWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: smSessionId, workOrderId: wo.workOrderId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId: verifyTriggerMsg.messageId,
          verdict: 'verified',
          evidence: '已核验 commit deadbeef，API 回归测试通过，交付结果与验收标准一致。',
        },
      }),
      { log() {} },
    );
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.jsonBody.verdict, 'verified');

    // 8. Stop works on direct work order (create a 2nd running work order and stop it)
    const createRes2 = await handleCreateWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: smSessionId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId: smHumanMsg.messageId,
          targetHostId: 'host-worker',
          projectRepo: 'alice/web-agent-hub',
          title: '待急停直派任务',
          prompt: '执行长任务',
          acceptanceCriteria: ['长任务可由用户急停且状态正确落盘'],
          executionMode: 'autopilot',
        },
      }),
      { log() {} },
    );
    assert.equal(createRes2.status, 201);
    const stopRes = await handleStopWorkOrder(
      makeReq({
        headers: { cookie: ownerCookie },
        params: { sessionId: smSessionId, workOrderId: createRes2.jsonBody.workOrder.workOrderId },
        body: {},
      }),
      { log() {} },
    );
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.jsonBody.stopped, true);
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('Super Master explicit roomId dispatch, completion receipt, and verify do not pollute target room messages', async () => {
  const prevEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-secret-sm-zero-room-pollution-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const store = new MemoryStore();
  resetStoreForTest(store);
  await store.saveSuperMasterPolicy('owner', { parallelVerification: false });

  try {
    const ownerCookie = makeAuthCookie('owner');
    const nowIso = new Date().toISOString();
    const smRawToken = 'sm_zero_pollute_token_1234567890';
    const smTokenHash = `sha256:${require('node:crypto').createHash('sha256').update(smRawToken).digest('hex')}`;
    const workerRawToken = 'worker_zero_pollute_token_1234567890';
    const workerTokenHash = `sha256:${require('node:crypto').createHash('sha256').update(workerRawToken).digest('hex')}`;

    await store.saveAgentNode({
      agentId: 'host-sm',
      displayName: 'SM Host',
      adapterType: 'dsh',
      allowedMembers: ['owner'],
      tokenHash: smTokenHash,
    });
    await store.upsertHost({
      hostId: 'host-sm',
      displayName: 'SM Host',
      adapterType: 'dsh',
      lastSeenAt: nowIso,
      workspaceTree: [],
    });
    await store.saveAgentNode({
      agentId: 'host-worker',
      displayName: 'Worker Node',
      adapterType: 'copilot-cli',
      allowedMembers: ['owner'],
      tokenHash: workerTokenHash,
    });
    await store.upsertHost({
      hostId: 'host-worker',
      displayName: 'Worker Node',
      adapterType: 'copilot-cli',
      lastSeenAt: nowIso,
      workspaceTree: [
        {
          workspaceId: 'ws_hub',
          title: 'web-agent-hub',
          path: 'C:\\repo\\web-agent-hub',
          git: { repo: 'alice/web-agent-hub', branch: 'main', commit: 'abc1234' },
        },
      ],
    });

    const smCreateRes = await handleCreateSession(
      makeReq({
        headers: { cookie: ownerCookie },
        body: { hostId: 'host-sm', isSuperMaster: true, title: 'Super Master' },
      }),
      { log() {} },
    );
    const smSessionId = smCreateRes.jsonBody.session.sessionId;

    const room = await store.createSession({
      memberId: 'owner',
      kind: 'room',
      title: 'web-agent-hub',
      participants: ['host-worker'],
      leadHostId: 'host-worker',
      projectRepo: { repo: 'alice/web-agent-hub', url: 'https://github.com/alice/web-agent-hub.git' },
    });
    const smHumanMsg = await store.appendMessage(smSessionId, {
      role: 'user',
      senderType: 'user',
      senderId: 'owner',
      content: '请向项目群派单修复问题',
    });

    const beforeMsgs = await store.listMessages(room.sessionId, 50);
    assert.equal(beforeMsgs.length, 0);

    // 1. Dispatch via Super Master to explicit roomId
    const dispatchRes = await handleCreateWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: room.sessionId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId: smHumanMsg.messageId,
          targetHostId: 'host-worker',
          title: '群内委托任务',
          prompt: '修复 bug',
          acceptanceCriteria: ['修复问题并通过回归测试，不污染项目群消息'],
          executionMode: 'autopilot',
        },
      }),
      { log() {} },
    );
    assert.equal(dispatchRes.status, 201);
    const wo = dispatchRes.jsonBody.workOrder;

    // 2. Worker completes -> triggers SM verification, must NOT post summary to room
    await handleAppendMessage(
      makeReq({
        headers: { authorization: `Bearer ${workerRawToken}`, 'x-hub-host-id': 'host-worker' },
        params: { sessionId: wo.nodes['host-worker'].execSessionId },
        body: {
          role: 'assistant',
          turnId: wo.nodes['host-worker'].turnId,
          durationMs: 42,
          content: '已修复完毕。',
        },
      }),
      { log() {} },
    );

    const smMsgs = await store.listMessages(smSessionId, 50);
    const verifyTriggerMsg = smMsgs.find(
      (m) => m.superMasterVerificationMeta && m.superMasterVerificationMeta.workOrderId === wo.workOrderId,
    );
    assert.ok(verifyTriggerMsg, 'Verification trigger should still be posted to Super Master session');

    // 3. Super Master verifies -> must NOT post verification strip to room
    const verifyRes = await handleVerifyWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: room.sessionId, workOrderId: wo.workOrderId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId: verifyTriggerMsg.messageId,
          verdict: 'verified',
          evidence: '已核验 commit abc1234，API 回归测试通过，项目群无额外派单或验收消息。',
        },
      }),
      { log() {} },
    );
    assert.equal(verifyRes.status, 200);

    // Target room discussion stream must remain 100% clean (0 messages added!)
    const afterMsgs = await store.listMessages(room.sessionId, 50);
    assert.equal(afterMsgs.length, 0, 'Target room must receive zero dispatch/receipt/verify system messages from Super Master');
  } finally {
    process.env = prevEnv;
    resetStoreForTest(null);
  }
});

test('Super Master autonomously decides non-L3 engineering tradeoffs without polling the user', () => {
  const prompt = buildSuperMasterSystemPrompt();
  assert.match(prompt, /\[L1\/L2 自主决策与 L3 唯一人类边界（对话层硬约束）\]/);
  assert.match(prompt, /Ask for guidance if uncertain/);
  assert.match(prompt, /禁止.*选择题.*伪.*轮询/);
  assert.match(prompt, /新增云资源.*ACL.*OAuth.*human-approval-paths\.json.*穷尽/);
  for (const [reply, code] of [
    ['选模式 1 还是模式 2？', 'engineering_choice'],
    ['请拍板选方案。', 'engineering_choice'],
    ['请选择方案 A 或方案 B。', 'engineering_choice'],
    ['请选择方案 A 或 B。', 'engineering_choice'],
    ['你选择方案 A 还是 B，由你决定。', 'engineering_choice'],
    ['是否需要我继续？', 'non_l3_confirmation'],
    ['请确认：是否继续执行。', 'non_l3_confirmation'],
    ['要不要我执行？', 'non_l3_confirmation'],
    ['过几分钟请回一句继续。', 'manual_polling'],
    ['请在几分钟后回复“继续”。', 'manual_polling'],
  ]) {
    assert.deepEqual(auditSuperMasterReplyForNonL3Prompt(reply), {
      ok: false, violations: [{ code, excerpt: reply }],
    });
    for (const guards of [{ hasPendingL3Boundary: true }, { hasConfirmGuard: true }]) {
      assert.deepEqual(auditSuperMasterReplyForNonL3Prompt(reply, guards), { ok: true, violations: [] });
    }
  }
  const report = '已选模式 1，因为成本不变。不会再问是否需要我继续。是否需要我继续取决于 CI 结果。'
    + '选择方案 A 还是方案 B 取决于 CI 结果。你选方案 A 还是 B 取决于 CI 结果。\n'
    + '> 是否需要我继续？\n```js\n// 请拍板选方案。\n```\n日志里出现了 `要不要我执行？`。';
  assert.deepEqual(auditSuperMasterReplyForNonL3Prompt(report), { ok: true, violations: [] });
  assert.equal(auditSuperMasterReplyForNonL3Prompt('已对比两种方案。你选方案 A 还是 B？').ok, false);
});

test('issue-171: remote read-only github-mcp-server ask with projectRepo does not fail workspace_unavailable without local checkout', async (t) => {
  const prevEnv = { ...process.env };
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202 }));
  try {
    process.env.HUB_SESSION_SECRET = 'test-secret-super-master-123456';
    process.env.HUB_OWNER_GITHUB_LOGIN = 'alice';
    process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
    const ownerCookie = makeAuthCookie('owner');
    const now = new Date().toISOString();
    await store.saveAgentNode({
      agentId: 'node_remote_mcp',
      displayName: 'Remote MCP Host',
      adapterType: 'copilot-cli',
      allowedMembers: ['owner'],
      tokenHash: 'hash-remote-mcp-171',
      enabled: true,
    });
    await store.upsertHost({
      hostId: 'node_remote_mcp',
      displayName: 'Remote MCP Host',
      adapterType: 'copilot-cli',
      version: '0.2.101',
      capabilities: { readonlyScopedTools: true },
      mcpServers: [{ serverId: 'github-mcp-server', displayName: 'GitHub MCP', status: 'connected', authenticated: true, checkedAt: now }],
      workspaces: [{ workspaceId: 'ws-other', path: '/workspace/other', git: { repo: 'example/other' } }],
    });
    const sm = await store.createSession({
      memberId: 'owner',
      hostId: 'node_remote_mcp',
      title: 'SM Remote MCP',
      isSuperMaster: true,
    });
    const userMsg = await store.appendMessage(sm.sessionId, {
      role: 'user',
      content: '查询 example/project 的开放 PR',
      memberId: 'owner',
    });

    // 1. Remote read-only github-mcp-server with requireLocalWorkspace=false proceeds without workspace_unavailable
    const remoteRes = await handleSuperMasterAsk(makeReq({
      method: 'POST',
      url: 'http://localhost/api/super-master/ask',
      headers: { cookie: ownerCookie },
      body: {
        superMasterSessionId: sm.sessionId,
        sourceMessageId: userMsg.messageId,
        targets: ['node_remote_mcp'],
        question: '列出开放 PR',
        requiredMcp: 'github-mcp-server',
        projectRepo: 'example/project',
        requireLocalWorkspace: false,
        async: true,
      },
    }));
    assert.equal(remoteRes.status, 200);
    assert.equal(remoteRes.jsonBody.run.results[0].status, 'pending');

    // 2. Default (requireLocalWorkspace omitted/true) still fails closed with workspace error even with github-mcp-server
    const localRes = await handleSuperMasterAsk(makeReq({
      method: 'POST',
      url: 'http://localhost/api/super-master/ask',
      headers: { cookie: ownerCookie },
      body: {
        superMasterSessionId: sm.sessionId,
        sourceMessageId: userMsg.messageId,
        targets: ['node_remote_mcp'],
        question: '检查本地代码',
        requiredMcp: 'github-mcp-server',
        projectRepo: 'example/project',
        async: true,
      },
    }));
    assert.equal(localRes.status, 200);
    assert.equal(localRes.jsonBody.run.results[0].status, 'failed');
    assert.match(localRes.jsonBody.run.results[0].error, /工作区/);
  } finally {
    process.env = prevEnv;
    resetStoreForTest();
  }
});

