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
const {
  validateSuperMasterAskPayload,
  summarizeMcpHealth,
  buildSuperMasterSystemPrompt,
  auditSuperMasterReplyForNonL3Prompt,
  normalizeSuperMasterAskResult,
  evaluateStrictDelegationGate,
  evaluateStrictVerificationGate,
  ESCALATION_BLOCKER_CATEGORIES,
  normalizeEscalationMeta,
  normalizeControlPlaneTelemetry,
  compactSuperMasterDirectory,
  resolveReadonlyCapability,
  loadReadonlyCapabilityFailures,
} = require('../src/lib/superMaster');
const { handleHostHeartbeat, handleAdminUpdateAgent, ONLINE_TTL_MS, RECOMMENDED_ADAPTER_VERSIONS } = require('../src/functions/hosts');
const {
  handleSuperMasterDirectory,
  handleSuperMasterWorkOrders,
  handleSuperMasterPolicyGet,
  handleSuperMasterPolicyPut,
  handleSuperMasterAsk,
  handleSuperMasterRunReply,
  handleSuperMasterRunGet,
} = require('../src/functions/superMaster');
const {
  handleCreateSession,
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
    const result = await directory();
    assert.equal(result.status, 200);
    const card = result.jsonBody.agents.find((agent) => agent.hostId === hostId);
    assert.equal(card.sdkAvailable, true);
    assert.equal(card.readonlyCapable, adapterType === 'copilot-cli');
    assert.deepEqual(card.controlPlane, {
      autoUpdateCapable: true, canDispatchSelfHeal: true, runningVersion: '0.1.0',
      recommendedVersion: RECOMMENDED_ADAPTER_VERSIONS[adapterType], updateAvailable: true, ...expected,
    });
    assert.ok(Buffer.byteLength(JSON.stringify(card.controlPlane)) < 500);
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
  const { store, cookie, ask } = await createAskFixture(t, ['no-sdk', 'unscoped-dsh', 'recent-failure']);
  const missing = await handleHostHeartbeat(makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'no-sdk' },
    body: { controlPlane: { sdkAvailable: false, readonlyCapable: false, scopedTools: false } },
  }));
  assert.equal(missing.jsonBody.host.controlPlane.sdkAvailable, false);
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
  const result = await ask({ async: true });
  assert.equal(result.jsonBody.pending, false);
  for (const receipt of result.jsonBody.run.results) {
    assert.equal(receipt.status, 'failed');
    assert.match(receipt.error, /只读|SDK|scoped/);
  }
});

test('cadence failure is explicit but cannot block authenticated heartbeat and pending-turn discovery', async (t) => {
  await createAskFixture(t, ['worker']);
  const diagnostics = [];
  t.mock.method(console, 'error', (...args) => diagnostics.push(args));
  t.mock.method(require('../src/functions/sessions'), 'runSuperMasterAutomationTick', async () => {
    throw new Error('Cadence queue unavailable');
  });
  const response = await handleHostHeartbeat(makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'worker' },
    body: { activeTurnsCount: 1 },
  }));
  assert.equal(response.status, 200);
  assert.equal(response.jsonBody.host.activeTurnsCount, 1);
  assert.equal(typeof response.jsonBody.pendingTurnCount, 'number');
  assert.deepEqual(response.jsonBody.automation, { status: 'failed', code: 'CADENCE_FAILED' });
  assert.match(diagnostics[0].join(' '), /Cadence queue unavailable/);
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
  const paddingBytes = 24960 - Buffer.byteLength(JSON.stringify(initial.jsonBody)) + Buffer.byteLength(node.displayName);
  store.agentNodes.set('worker', {
    ...node, displayName: '中'.repeat(Math.floor(paddingBytes / 3)) + 'a'.repeat(paddingBytes % 3),
  });
  const baseline = await directory();
  assert.equal(Buffer.byteLength(JSON.stringify(baseline.jsonBody)), 24960);
  store.hosts.get('worker').controlPlane = {
    toolchains: { node: '22.14', git: '2.47', python: '3.12', gh: 'auth:alice', secret: 'must not appear' },
  };
  const compact = await directory();
  assert.equal(compact.status, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(compact.jsonBody)) < 25000);
  assert.equal(compact.jsonBody.toolchainsTruncated, undefined);
  assert.equal(compact.jsonBody.agents[0].controlPlane.toolchains.gh, 'auth:alice');
  assert.equal(compact.jsonBody.anomalies24h, undefined);
  assert.deepEqual(compact.jsonBody.referenceableSessions, baseline.jsonBody.referenceableSessions);
  assert.deepEqual(compact.jsonBody.activeWorkOrders, baseline.jsonBody.activeWorkOrders);
  assert.equal(compact.jsonBody.workOrderSummariesCompacted, true);
  store.agentNodes.get('worker').displayName += 'a'.repeat(39);
  const exact = await directory();
  assert.equal(exact.status, 200, 'the optional truncation marker must not cause an unnecessary 413');
  assert.ok(Buffer.byteLength(JSON.stringify(exact.jsonBody)) < 25000);
  assert.equal(exact.jsonBody.toolchainsTruncated, undefined);
  assert.deepEqual(exact.jsonBody.activeWorkOrders, baseline.jsonBody.activeWorkOrders);
  assert.deepEqual(exact.jsonBody.referenceableSessions, baseline.jsonBody.referenceableSessions);
});

test('directory retains blocked update reasons through tight compaction but omits healthy update fields', async (t) => {
  const { store, cookie } = await createAskFixture(t, ['dirty', 'busy', 'rollback', 'dsh-shell']);
  const dirty = await store.getAgentNode('dirty');
  store.agentNodes.set('dirty', { ...dirty, displayName: '中'.repeat(9000) });
  await store.upsertHost({
    hostId: 'dirty', lastSeenAt: new Date().toISOString(), version: RECOMMENDED_ADAPTER_VERSIONS['copilot-cli'],
    updateStatus: { lastResult: 'up-to-date', lastCheckedAt: '2026-01-02T03:04:04Z' },
    controlPlane: { updateLastResult: 'skipped', updateLastError: 'dirty-worktree', updateLastCheckedAt: '2026-01-02T03:04:05Z' },
  });
  await store.upsertHost({
    hostId: 'busy', lastSeenAt: new Date().toISOString(),
    updateStatus: { lastResult: 'skipped', lastError: 'active-turns', lastCheckedAt: '2026-01-02T03:04:05Z' },
    controlPlane: { updateLastResult: 'error', updateLastCheckedAt: '2026-01-02T03:04:04Z' },
  });
  await store.upsertHost({
    hostId: 'rollback', lastSeenAt: '2020-01-01T00:00:00Z',
    updateStatus: { lastResult: 'invalid-newer', lastCheckedAt: '2026-01-02T03:04:06Z' },
    controlPlane: { updateLastResult: 'rolled-back', updateLastError: 'rollback\n reason' },
  });
  const dsh = await store.getAgentNode('dsh-shell');
  store.agentNodes.set('dsh-shell', { ...dsh, adapterType: 'dsh' });
  await store.upsertHost({
    hostId: 'dsh-shell', lastSeenAt: new Date().toISOString(), version: RECOMMENDED_ADAPTER_VERSIONS.dsh,
    updateStatus: { lastResult: 'shell-upgrade-required' },
  });
  const response = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(response.status, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(response.jsonBody)) < 25000);
  assert.equal(response.jsonBody.agentCapabilitiesCompacted, true);
  const byId = Object.fromEntries(response.jsonBody.agents.map((agent) => [agent.hostId, agent]));
  assert.equal(byId.dirty.controlPlane.autoUpdateBlocked, true);
  assert.equal(byId.dirty.controlPlane.updateLastError, 'dirty-worktree');
  assert.equal(byId.rollback.controlPlane.updateLastError, 'rollback reason');
  assert.equal(byId['dsh-shell'].controlPlane.updateLastResult, 'error');
  assert.equal(byId['dsh-shell'].controlPlane.updateLastError, 'shell-upgrade-required');
  assert.equal(byId.busy.controlPlane.autoUpdateBlocked, undefined);
  assert.equal(byId.busy.controlPlane.updateLastResult, undefined);
});

test('control plane accepts only bounded, single-line update telemetry and detects real failures', () => {
  assert.deepEqual(normalizeControlPlaneTelemetry({
    updateLastResult: 'skipped', updateLastError: ' dirty-worktree\n', updateLastCheckedAt: '2026-01-02T03:04:05Z',
    autoUpdateBlocked: false,
  }), {
    updateLastResult: 'skipped', updateLastError: 'dirty-worktree', updateLastCheckedAt: '2026-01-02T03:04:05.000Z',
    autoUpdateBlocked: true,
  });
  assert.equal(normalizeControlPlaneTelemetry({
    updateLastResult: 'invented', updateLastCheckedAt: 'January 2 2026', autoUpdateBlocked: 'true',
  }), null);
  assert.equal(normalizeControlPlaneTelemetry({ updateLastResult: 'error' }).autoUpdateBlocked, true);
  assert.equal(normalizeControlPlaneTelemetry({ updateLastError: 'x'.repeat(240) }).updateLastError.length, 160);
  assert.equal(normalizeControlPlaneTelemetry({
    updateLastError: 'failed at /home/synthetic/repo\npassword: placeholder',
    updateLastCheckedAt: '2026-02-30T12:00:00Z',
  }).updateLastError, 'failed at [redacted] password: [redacted]');
  assert.equal(normalizeControlPlaneTelemetry({ updateLastCheckedAt: '2026-02-30T12:00:00Z' }), null);
  for (const [result, reason] of [['skipped', 'active-turns'], ['skipped', 'busy-or-stopped'], ['updated', 'dirty-worktree']]) {
    assert.equal(normalizeControlPlaneTelemetry({ updateLastResult: result, updateLastError: reason }).autoUpdateBlocked,
      undefined);
    assert.equal(normalizeControlPlaneTelemetry({
      updateLastResult: result, updateLastError: reason, autoUpdateBlocked: true,
    }).autoUpdateBlocked, false);
  }
  for (const reason of ['active-turns', 'busy-or-stopped']) {
    assert.equal(normalizeControlPlaneTelemetry({
      updateLastError: reason, autoUpdateBlocked: true,
    }).autoUpdateBlocked, false);
  }
});

test('invalid update timestamps cannot mask a valid blocker on the heartbeat or directory', async (t) => {
  const { cookie } = await createAskFixture(t, ['worker']);
  const heartbeat = (updateStatus, controlPlane) => handleHostHeartbeat(makeReq({
    headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': 'worker' },
    body: { updateStatus, controlPlane },
  }));
  const response = await heartbeat(
    { lastResult: 'up-to-date', lastCheckedAt: '2026-02-30T12:00:00Z' },
    { updateLastResult: 'skipped', updateLastError: 'dirty-worktree', updateLastCheckedAt: '2026-02-28T13:00:00+01:00' },
  );
  assert.equal(response.status, 200);
  assert.equal(response.jsonBody.host.updateStatus.lastCheckedAt, null);
  assert.equal(response.jsonBody.host.controlPlane.updateLastCheckedAt, '2026-02-28T12:00:00.000Z');
  const directory = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(directory.jsonBody.agents[0].controlPlane.updateLastError, 'dirty-worktree');

  const reverse = await heartbeat(
    { lastResult: 'rolled-back', lastCheckedAt: '2026-02-28T12:00:00Z' },
    { updateLastResult: 'up-to-date', updateLastCheckedAt: '2026-02-28T24:00:00Z' },
  );
  assert.equal(reverse.jsonBody.host.controlPlane.updateLastCheckedAt, undefined);
  const nextDirectory = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(nextDirectory.jsonBody.agents[0].controlPlane.updateLastResult, 'rolled-back');
});

test('tightest directory trims offline blocker cards before dropping their reasons', () => {
  const directory = {
    activeWorkOrders: [], delegatedWorkOrders: [], groups: [], referenceableSessions: [], scheduledTasks: [],
    agents: Array.from({ length: 130 }, (_, i) => ({
      hostId: `blocked-${i}`, displayName: `offline ${'中'.repeat(60)}`, adapterType: 'copilot-cli', online: false,
      controlPlane: i === 129
        ? { autoUpdateBlocked: true, updateLastResult: 'rolled-back', updateLastError: '' }
        : { autoUpdateBlocked: true, updateLastResult: 'skipped', updateLastError: 'dirty-worktree' },
      mcpServers: [], workspaces: [],
    })),
  };
  assert.equal(compactSuperMasterDirectory(directory, new Set()), true);
  assert.ok(Buffer.byteLength(JSON.stringify(directory)) < 25000);
  assert.equal(directory.agents.length, 130);
  assert.deepEqual(directory.agents.at(-2), {
    hostId: 'blocked-128', online: false, controlPlane: { autoUpdateBlocked: true, updateLastError: 'dirty-worktree' },
  });
  assert.deepEqual(directory.agents.at(-1), {
    hostId: 'blocked-129', online: false, controlPlane: { autoUpdateBlocked: true, updateLastError: 'rolled-back' },
  });
});

test('directory fits long UTF-8 offline reasons without dropping online nodes or active work', () => {
  const reason = '中'.repeat(50);
  const offlineCount = 103;
  const online = { hostId: 'live', online: true, controlPlane: {}, mcpServers: [], workspaces: [] };
  const work = { workOrderId: 'active', roomId: 'room', status: 'running', targetHostId: 'live', summary: 'Keep live summary' };
  const directory = {
    activeWorkOrders: [work], delegatedWorkOrders: [], groups: [], referenceableSessions: [], scheduledTasks: [],
    agents: [online, ...Array.from({ length: offlineCount }, (_, i) => ({
      hostId: `blocked-${i}`, displayName: `offline ${i}`, adapterType: 'copilot-cli', online: false,
      controlPlane: { autoUpdateBlocked: true, updateLastResult: 'error', updateLastError: reason },
      mcpServers: [], workspaces: [],
    }))],
  };
  const withWorkspaceDetails = structuredClone(directory);
  withWorkspaceDetails.agents.splice(99);
  for (const agent of withWorkspaceDetails.agents.slice(1)) agent.controlPlane.updateLastError = '中'.repeat(40);
  withWorkspaceDetails.agents[0].workspaces = Array.from({ length: 20 }, (_, i) => ({
    workspaceId: `workspace-${i}`, path: `/synthetic/workspace-${i}/${'x'.repeat(200)}`,
    git: { repo: 'sample/repo', canGitPush: true, canCreatePr: true, pushHealth: 'ok' },
  }));
  directory.agents.push({
    hostId: 'offline-healthy', displayName: '中'.repeat(300), online: false, controlPlane: {}, mcpServers: [], workspaces: [],
  });
  const before = JSON.stringify(directory);
  assert.ok(Buffer.byteLength(before) >= 25000);
  assert.ok(compactSuperMasterDirectory(directory, new Set()));
  assert.ok(Buffer.byteLength(JSON.stringify(directory)) < 25000);
  assert.deepEqual(directory.activeWorkOrders, [work]);
  assert.deepEqual(directory.agents[0], online);
  assert.deepEqual(directory.agents.slice(1).map((agent) => [agent.hostId, agent.controlPlane]),
    Array.from({ length: offlineCount }, (_, i) => [`blocked-${i}`, { autoUpdateBlocked: true, updateLastError: reason }]));
  assert.ok(compactSuperMasterDirectory(withWorkspaceDetails, new Set()));
  assert.ok(Buffer.byteLength(JSON.stringify(withWorkspaceDetails)) < 25000);
  assert.equal(withWorkspaceDetails.agents[0].workspaces.length, 20);
  assert.ok(withWorkspaceDetails.agents[0].workspaces.every((ws) => ws.git.canGitPush && ws.git.canCreatePr));
  assert.equal(withWorkspaceDetails.activeWorkOrders[0].workOrderId, 'active');
  assert.deepEqual(withWorkspaceDetails.agents.slice(1).map((agent) => [agent.hostId, agent.controlPlane.updateLastError]),
    Array.from({ length: 98 }, (_, i) => [`blocked-${i}`, '中'.repeat(40)]));
});

test('last directory tier fits 98 blockers, five online capabilities, and live work without dropping readiness', async (t) => {
  const reason = '中'.repeat(47);
  const blockers = Array.from({ length: 98 }, (_, i) => ({
    hostId: `blocked-${i}`, online: false, controlPlane: { autoUpdateBlocked: true, updateLastError: reason },
  }));
  const checkedAt = '2026-02-28T12:00:00.000Z';
  const mcp = { serverId: 'mcp', status: 'auth_required', authenticated: false, checkedAt };
  const git = { repo: 'alice/repo', canGitPush: true, pushHealth: 'ok', ghUser: 'alice', canCreatePr: true };
  const toolchains = { git: '2.47', gh: 'auth:alice' };
  const online = Array.from({ length: 5 }, (_, i) => ({
    hostId: `online-${i}`, displayName: '中'.repeat(60), online: true, sdkAvailable: true, readonlyCapable: true,
    controlPlane: { toolchains, canCreatePr: true }, mcpServers: [{ ...mcp, displayName: 'MCP status' }],
    workspaces: [{ workspaceId: `workspace-${i}`, git }],
  }));
  const order = { workOrderId: 'live', roomId: 'room', status: 'running', targetHostId: 'online-0' };
  const directory = {
    agents: [...blockers, ...online], activeWorkOrders: [order], delegatedWorkOrders: [], groups: [],
    referenceableSessions: [], scheduledTasks: [],
  };
  assert.ok(compactSuperMasterDirectory(directory, new Set()), `${Buffer.byteLength(JSON.stringify(directory))} UTF-8 bytes`);
  assert.ok(Buffer.byteLength(JSON.stringify(directory)) < 25000);
  assert.equal(directory.agentCapabilitiesCompacted, true);
  assert.equal(directory.directoryMetadataTruncated, true);
  assert.deepEqual(directory.activeWorkOrders, [order]);
  assert.deepEqual(directory.agents.slice(0, 98).map(({ hostId, controlPlane }) => [hostId, controlPlane]),
    blockers.map(({ hostId, controlPlane }) => [hostId, controlPlane]));
  const cards = directory.agents.slice(98);
  assert.deepEqual(cards.map((card) => card.hostId), online.map((card) => card.hostId));
  for (const [i, card] of cards.entries()) {
    assert.equal(card.online, true);
    assert.equal(card.sdkAvailable, true);
    assert.equal(card.readonlyCapable, true);
    assert.deepEqual(card.controlPlane.toolchains, toolchains);
    assert.deepEqual(card.mcpServers, [mcp]);
    assert.deepEqual(card.workspaces, [{ workspaceId: `workspace-${i}`, git }]);
    assert.equal(card.displayName, undefined);
    assert.equal(card.mcpSummary, undefined);
  }

  const { store, cookie, session } = await createAskFixture(t, online.map((card) => card.hostId));
  const endpointReason = '中'.repeat(41);
  for (const card of online) {
    const node = await store.getAgentNode(card.hostId);
    await store.saveAgentNode({ ...node, displayName: card.displayName });
    await store.upsertHost({
      hostId: card.hostId, controlPlane: { ...card.controlPlane, sdkAvailable: true, readonlyCapable: true },
      mcpServers: card.mcpServers,
      workspaceTree: card.workspaces.map((ws) => ({ ...ws, git: { ...ws.git, remoteHost: 'github.com' } })),
    });
  }
  for (const blocker of blockers) {
    await store.saveAgentNode({ agentId: blocker.hostId, displayName: blocker.hostId, adapterType: 'copilot-cli', allowedMembers: ['owner'] });
    const snapshot = await store.upsertHost({
      hostId: blocker.hostId,
      updateStatus: { lastResult: 'error', lastError: endpointReason },
    });
    store.hosts.set(blocker.hostId, { ...snapshot, lastSeenAt: '2020-01-01T00:00:00Z' });
  }
  await store.createWorkOrder(session.sessionId, {
    workOrderId: order.workOrderId, status: order.status, targetHostIds: [order.targetHostId], ownerKind: 'super_master',
  });
  const response = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(response.status, 200, JSON.stringify(response.jsonBody).slice(0, 250));
  const bytes = Buffer.byteLength(JSON.stringify(response.jsonBody));
  assert.ok(bytes < 25000);
  assert.equal(response.jsonBody.agentCapabilitiesCompacted, true);
  assert.equal(response.jsonBody.directoryMetadataTruncated, true);
  assert.ok(response.jsonBody.activeWorkOrders.some((entry) => entry.workOrderId === order.workOrderId));
  const returned = new Map(response.jsonBody.agents.map((card) => [card.hostId, card]));
  assert.equal(returned.size, 103);
  for (const card of online) {
    const value = returned.get(card.hostId);
    assert.equal(value.online, true);
    assert.deepEqual(value.mcpServers, [mcp]);
    assert.deepEqual(value.controlPlane.toolchains, toolchains);
    assert.equal(value.workspaces[0].git.canGitPush, true);
    assert.equal(value.workspaces[0].git.canCreatePr, true);
  }
  for (const blocker of blockers) {
    assert.deepEqual(returned.get(blocker.hostId).controlPlane, {
      autoUpdateBlocked: true, updateLastError: endpointReason,
    });
  }
  t.diagnostic(`Directory HTTP 200: ${bytes} UTF-8 bytes; 98 blockers, 5 online hosts, 1 live order`);
  const secondMcp = { serverId: 'other', status: 'connected', authenticated: true, checkedAt: '2026-02-28T13:00:00.000Z' };
  for (const card of online) await store.upsertHost({ hostId: card.hostId, mcpServers: [mcp, secondMcp] });
  const sharedResponse = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(sharedResponse.status, 200);
  const shared = sharedResponse.jsonBody;
  assert.ok(Buffer.byteLength(JSON.stringify(shared)) < 25000);
  assert.equal(shared.agentCapabilitiesCompacted, true);
  assert.deepEqual(shared.updateBlockerReasons, [endpointReason]);
  assert.ok(shared.activeWorkOrders.some((entry) => entry.workOrderId === order.workOrderId));
  const byId = new Map(shared.agents.map((card) => [card.hostId, card]));
  assert.equal(byId.size, 103);
  for (const blocker of blockers) {
    const telemetry = byId.get(blocker.hostId).controlPlane;
    assert.equal(telemetry.autoUpdateBlocked, true);
    assert.equal(telemetry.updateLastError ?? shared.updateBlockerReasons[telemetry.updateLastErrorRef], endpointReason);
  }
  for (const card of online) assert.deepEqual(byId.get(card.hostId).mcpServers, [mcp, secondMcp]);
  t.diagnostic(`Directory HTTP 200 with distinct MCP check times: ${Buffer.byteLength(JSON.stringify(shared))} UTF-8 bytes`);

  const distinctReasons = new Map(blockers.map(({ hostId }, i) => [
    hostId, `dirty-worktree: ${String(i).padStart(2, '0')} `.padEnd(160, 'x'),
  ]));
  for (const [hostId, lastError] of distinctReasons) {
    const snapshot = await store.upsertHost({ hostId, updateStatus: { lastResult: 'skipped', lastError } });
    store.hosts.set(hostId, { ...snapshot, lastSeenAt: '2020-01-01T00:00:00Z' });
  }
  const distinctResponse = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(distinctResponse.status, 200, JSON.stringify(distinctResponse.jsonBody));
  const distinct = distinctResponse.jsonBody;
  const distinctBytes = Buffer.byteLength(JSON.stringify(distinct));
  assert.ok(distinctBytes < 25000);
  assert.equal(distinct.offlineBlockedReasonsTruncated, true);
  assert.equal(distinct.omittedOfflineBlockedAgentCount, undefined);
  assert.equal(distinct.updateBlockerReasons, undefined);
  assert.deepEqual(distinct.activeWorkOrders, shared.activeWorkOrders);
  assert.deepEqual(distinct.agents.filter((card) => card.online), shared.agents.filter((card) => card.online));
  assert.deepEqual(new Map(distinct.agents.filter((card) => !card.online).map(({ hostId, controlPlane }) => [
    hostId, controlPlane,
  ])), new Map([...distinctReasons].map(([hostId, lastError]) => [
    hostId, { autoUpdateBlocked: true, updateLastError: lastError.slice(0, 40) },
  ])));
  t.diagnostic(`Directory HTTP 200: ${distinctBytes} UTF-8 bytes; 98 distinct long offline reasons`);
});

test('directory summarizes offline blocker overflow without evicting online capabilities or pending work', () => {
  const offline = Array.from({ length: 230 }, (_, i) => ({
    hostId: `blocked-${i}`, online: false, controlPlane: {
      autoUpdateBlocked: true,
      updateLastError: `dirty-worktree: ${i} ${'中'.repeat(80)}`,
    },
  }));
  const online = {
    hostId: 'live', online: true, controlPlane: { toolchains: { gh: 'auth:alice' } },
    mcpServers: [{ serverId: 'mcp', status: 'connected', authenticated: true, checkedAt: '2026-02-28T12:00:00.000Z' }],
    workspaces: [{ workspaceId: 'ws', git: { repo: 'alice/repo', canGitPush: true, canCreatePr: true } }],
  };
  const active = { workOrderId: 'active', roomId: 'room', status: 'running', targetHostId: 'live' };
  const pending = { workOrderId: 'pending', roomId: 'room', status: 'completed', verificationStatus: 'pending_verification' };
  const directory = {
    agents: [...offline, online], activeWorkOrders: [active, pending], delegatedWorkOrders: [],
    pendingVerifications: [{ workOrderId: 'pending' }], groups: [], referenceableSessions: [], scheduledTasks: [],
  };
  const sharedPrefix = 'dirty-worktree: '.padEnd(40, 'x');
  const matchingPrefixes = structuredClone(directory);
  for (const [i, agent] of matchingPrefixes.agents.slice(0, -1).entries()) {
    agent.controlPlane.updateLastError = `${sharedPrefix}${i}`.padEnd(160, 'x');
  }
  assert.ok(compactSuperMasterDirectory(matchingPrefixes, new Set(['completed'])));
  assert.ok(Buffer.byteLength(JSON.stringify(matchingPrefixes)) < 25000);
  assert.equal(matchingPrefixes.agents.length, offline.length + 1);
  assert.equal(matchingPrefixes.omittedOfflineBlockedAgentCount, undefined);
  assert.deepEqual(matchingPrefixes.updateBlockerReasons, [sharedPrefix]);

  assert.ok(compactSuperMasterDirectory(directory, new Set(['completed'])));
  assert.ok(Buffer.byteLength(JSON.stringify(directory)) < 25000);
  assert.equal(directory.offlineBlockedAgentsTruncated, true);
  assert.equal(directory.offlineBlockedReasonsTruncated, true);
  assert.deepEqual(directory.activeWorkOrders, [active, pending]);
  assert.deepEqual(directory.pendingVerifications, [{ workOrderId: 'pending' }]);
  assert.deepEqual(directory.agents.filter((agent) => agent.online), [online]);
  const retained = directory.agents.filter((agent) => !agent.online);
  assert.ok(retained.length > 0 && retained.length < offline.length);
  assert.equal(directory.omittedOfflineBlockedAgentCount, offline.length - retained.length);
  assert.deepEqual(retained, offline.slice(0, retained.length).map(({ hostId, controlPlane }) => ({
    hostId, controlPlane: { autoUpdateBlocked: true, updateLastError: controlPlane.updateLastError.slice(0, 40) },
  })));

  const indexed = {
    agents: offline.map(({ hostId }, i) => ({
      hostId: hostId.padEnd(25, 'x'), online: false, controlPlane: {
        autoUpdateBlocked: true,
        updateLastError: `${i < 20 ? `${String(Math.floor(i / 2)).padStart(2, '0')}${sharedPrefix.slice(2)}` : sharedPrefix}${i}`.padEnd(160, 'x'),
      },
    })),
    activeWorkOrders: [], delegatedWorkOrders: [], pendingVerifications: [],
    groups: [], referenceableSessions: [], scheduledTasks: [],
  };
  const hostIds = indexed.agents.map((agent) => agent.hostId);
  assert.ok(compactSuperMasterDirectory(indexed, new Set()));
  assert.ok(Buffer.byteLength(JSON.stringify(indexed)) < 25000);
  assert.deepEqual(indexed.agents.map((agent) => agent.hostId), hostIds);
  assert.equal(indexed.updateBlockerReasons[indexed.agents.at(-1).controlPlane.updateLastErrorRef], sharedPrefix);

  const orders = Array.from({ length: 180 }, (_, i) => ({
    workOrderId: `order-${i}`, roomId: 'r'.repeat(i === 0 ? 74 : 54), status: 'running', targetHostId: 'online',
  }));
  const noBlockerCardsFit = {
    ...indexed, agents: structuredClone(offline.slice(0, 98)), activeWorkOrders: orders,
  };
  delete noBlockerCardsFit.updateBlockerReasons;
  delete noBlockerCardsFit.offlineBlockedReasonsTruncated;
  assert.ok(compactSuperMasterDirectory(noBlockerCardsFit, new Set()));
  assert.equal(Buffer.byteLength(JSON.stringify(noBlockerCardsFit)), 24999);
  assert.deepEqual(noBlockerCardsFit.activeWorkOrders, orders);
  assert.deepEqual(noBlockerCardsFit.agents, []);
  assert.equal(noBlockerCardsFit.omittedOfflineBlockedAgentCount, 98);
  assert.equal(noBlockerCardsFit.offlineBlockedReasonsTruncated, undefined);
});

test('directory budget preserves live work while compacting empty details and old references, and fails explicitly if irreducible', async (t) => {
  const { store, cookie, session } = await createAskFixture(t, ['worker']);
  const initial = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  const node = await store.getAgentNode('worker');
  const paddingBytes = 24999 - Buffer.byteLength(JSON.stringify(initial.jsonBody)) + Buffer.byteLength(node.displayName);
  const boundaryName = '中'.repeat(Math.floor(paddingBytes / 3)) + 'a'.repeat(paddingBytes % 3);
  store.agentNodes.set('worker', { ...node, displayName: boundaryName });
  const boundary = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.equal(boundary.status, 200);
  assert.equal(Buffer.byteLength(JSON.stringify(boundary.jsonBody)), 24999);
  store.agentNodes.set('worker', { ...node, displayName: boundaryName + 'a' });
  const atLimit = await handleSuperMasterDirectory(makeReq({ headers: { cookie } }));
  assert.ok(Buffer.byteLength(JSON.stringify(atLimit.jsonBody)) < 25000);
  store.agentNodes.set('worker', node);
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
  assert.ok(Buffer.byteLength(JSON.stringify(compact.jsonBody)) < 25000);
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
  assert.equal(oversized.status, 413);
  assert.equal(oversized.jsonBody.code, 'DIRECTORY_BUDGET_EXCEEDED');
  assert.ok(Buffer.byteLength(JSON.stringify(oversized.jsonBody)) < 25000);
  assert.equal((await store.listWorkOrders(session.sessionId, 200, { includeAll: true })).length, 241);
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

test('heartbeat throttles super-master cadence per host and isolates recoverHostQueues failures', async (t) => {
  await createAskFixture(t, ['worker']);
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
  assert.ok(activeWorkOrders.length >= 3 && activeWorkOrders.length <= 18);
  assert.equal(delegatedWorkOrders.length, activeWorkOrders.length);
  assert.equal(result.jsonBody.workOrderHistoryTruncated, true);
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
      assert.equal(response.status, 200);
      assert.ok(bytes < 25000);
      assert.deepEqual(new Set(response.jsonBody.activeWorkOrders.map((order) => order.workOrderId)), new Set(ids));
      assert.equal(response.jsonBody.delegatedWorkOrders.length, i + 1);
      assert.equal(response.jsonBody.pendingVerifications.length, (i + 1) / 2);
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
    ['active', ['live', 'queued']],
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
    assert.equal(response.jsonBody.activeWorkOrders.length, 20);
    assert.deepEqual(response.jsonBody.referenceableSessions, []);
    assert.deepEqual(response.jsonBody.agents, []);
    assert.deepEqual(response.jsonBody.scheduledTasks, []);
    assert.equal(response.jsonBody.policyActions, undefined);
    assert.ok(response.jsonBody.policy.actionRules);
    assert.ok(Buffer.byteLength(JSON.stringify(response.jsonBody)) < 25000);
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
  assert.ok(Buffer.byteLength(JSON.stringify(skeleton.jsonBody)) < 25000);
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

test('24 live orders preserve every online capability card under heavy metadata and terminal history pressure', async (t) => {
  const hosts = Array.from({ length: 12 }, (_, i) => `capable-${i}`);
  const { store, cookie, session } = await createAskFixture(t, hosts);
  for (const [index, hostId] of hosts.entries()) {
    await store.saveAgentNode({ ...await store.getAgentNode(hostId), adapterType: index % 2 ? 'dsh' : 'copilot-cli',
      roles: ['verifier', 'ci'], mutedDefects: ['gh_unauth:alice'] });
    const heartbeat = await handleHostHeartbeat(makeReq({
      headers: { authorization: 'Bearer batch1-host-token', 'x-hub-host-id': hostId },
      body: {
        hostId, adapterType: index % 2 ? 'dsh' : 'copilot-cli', activeTurnsCount: index % 3,
        controlPlane: { sdkAvailable: true, scopedTools: true, autoUpdateEnabled: true,
          toolchains: { node: '22.14', git: '2.47', python: '3.12', gh: 'auth:alice', dotnet: '10.0', playwright: '1.57' },
          ghPrOwners: ['alice'], canCreatePr: true },
        workspaceTree: Array.from({ length: 5 }, (_, i) => ({
          workspaceId: `workspace-${i}`, title: 'Workspace', path: `/synthetic/workspace-${i}/${'long/'.repeat(40)}`,
          git: { repo: `alice/project-${i}`, remoteHost: 'github.com', canGitPush: true, pushHealth: 'ok', ghUser: 'alice' },
        })),
        models: Array.from({ length: 20 }, (_, i) => `model-${i}-${'x'.repeat(200)}`),
        mcpServers: Array.from({ length: 20 }, (_, i) => ({
          serverId: `server-${i}`, displayName: 'Connected MCP'.repeat(20),
          ...(index === 0 && i === 19
            ? { authenticated: false, status: 'auth_required', checkedAt: '2026-02-28T12:00:00Z' }
            : { authenticated: true, status: 'connected' }),
        })),
        scheduledTasks: [{ taskId: `task-${hostId}`, title: 'Task', summary: 'metadata'.repeat(500) }],
      },
    }));
    assert.equal(heartbeat.status, 200);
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
  assert.equal(response.status, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(response.jsonBody)) < 25000);
  assert.equal(response.jsonBody.agentCapabilitiesCompacted, true);
  assert.deepEqual(new Set(response.jsonBody.agents.map((agent) => agent.hostId)), new Set(hosts));
  const liveIds = Array.from({ length: 24 }, (_, i) => `pressure-${i}`);
  assert.ok(liveIds.every((id) => response.jsonBody.activeWorkOrders.some((order) => order.workOrderId === id)));
  assert.equal(response.jsonBody.pendingVerifications.length, 12);
  assert.ok(liveIds.every((id) => response.jsonBody.delegatedWorkOrders.some((order) => order.workOrderId === id)));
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
    assert.equal(card.workspaces.length, 5);
    assert.ok(card.workspaces.every((ws) => ws.git.canGitPush && ws.git.canCreatePr));
    const readiness = card.mcpServers || card.mcpReadiness.flatMap(({ serverIds, ...health }) =>
      serverIds.map((serverId) => ({ serverId, ...health })));
    assert.equal(readiness.length, 20);
    assert.deepEqual(readiness.map((server) => server.serverId), Array.from({ length: 20 }, (_, i) => `server-${i}`));
    for (const [i, server] of readiness.entries()) {
      if (card.hostId === hosts[0] && i === 19) {
        assert.deepEqual(server, {
          serverId: 'server-19', authenticated: false, status: 'auth_required', checkedAt: '2026-02-28T12:00:00.000Z',
        });
      } else {
        assert.equal(server.authenticated, true);
        assert.equal(server.status, 'connected');
        assert.ok(Number.isFinite(Date.parse(server.checkedAt)));
      }
    }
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
test('system prompt describes the async ask polling budget and timeout semantics', () => {
  const prompt = buildSuperMasterSystemPrompt();
  assert.match(prompt, /ask_agents.*poll.*overallTimeoutMs.*75 seconds by default.*120 seconds maximum/);
  assert.match(prompt, /a timeout is not proof that the target stopped/);
  assert.doesNotMatch(prompt, /ask_agents waits at most 25 seconds/);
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
    assert.equal(byHost.get('host-offline').status, 'offline');
    assert.equal(byHost.get('host-owner-only').status, 'forbidden');

    // Verify persisted collaboration card message on the Super Master session
    const msgsRes = await handleListMessages(
      makeReq({ headers: { cookie: kidCookie }, params: { sessionId: smSessionId } }),
      { log() {} },
    );
    const cardMsg = msgsRes.jsonBody.messages.find((m) => m.superMasterRun && m.superMasterRun.runId === runId);
    assert.ok(cardMsg, 'Collaboration card message should be persisted on Super Master session');
    assert.equal(cardMsg.superMasterRun.unavailableCount, 3);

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
    const woEntry = hostDirRes.jsonBody.activeWorkOrders.find((w) => w.workOrderId === workOrderId);
    assert.ok(woEntry, 'Host-authenticated Super Master directory should return latest work orders');
    assert.ok(['failed', 'stopped', 'cancelled'].includes(woEntry.status));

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

    // 5. Super Master calls verify_task using triggerMsg.messageId: 1st reject -> rejected, 2nd reject -> auto-escalated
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

    const reject2 = await handleVerifyWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: room.sessionId, workOrderId: wo.workOrderId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId: verifyTriggerMsg.messageId,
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

    // 6. Verified verdict persists evidence & clears pendingVerifications
    const passRes = await handleVerifyWorkOrder(
      makeReq({
        headers: { authorization: `Bearer ${smRawToken}`, 'x-hub-host-id': 'host-sm' },
        params: { sessionId: room.sessionId, workOrderId: wo.workOrderId },
        body: {
          superMasterSessionId: smSessionId,
          sourceMessageId: verifyTriggerMsg.messageId,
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
          { repo: 'https://github.com/alice/engineering-toolkit.git', ref: 'main', enabled: true },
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
