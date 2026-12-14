'use strict';

const crypto = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { performance } = require('node:perf_hooks');

const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === '@azure/functions') {
    return { app: { http() {}, timer() {} } };
  }
  return origLoad.apply(this, arguments);
};

const {
  SUPER_MASTER_REASONING_EFFORTS,
  DEFAULT_SUPER_MASTER_REASONING_EFFORT,
  classifySuperMasterTurnEffort,
  resolveSuperMasterTurnReasoning,
  resolveDerivedRoleReasoningEffort,
  sanitizeTurnTelemetry,
  buildMessageReasoningMeta,
  summarizeReasoningTelemetry,
  compactReasoningTelemetryForDreaming,
} = require('../src/lib/superMasterReasoning');
const {
  normalizeSuperMasterPolicy,
  validateSuperMasterPolicyInput,
} = require('../src/lib/superMaster');
const { AzureStorageStore, MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { handleSubmitTurn, handleAppendMessage, handleCreateWorkOrder } = require('../src/functions/sessions');
const { handleSessionQueue, settleSessionQueue } = require('../src/functions/sessionQueue');
const {
  handleSuperMasterAsk, handleSuperMasterReasoningTelemetry,
  handleSuperMasterPolicyGet, handleSuperMasterPolicyPut, handleSuperMasterPolicyPatch,
} = require('../src/functions/superMaster');
const { startIsolatedVerification } = require('../src/lib/superMasterVerifier');
const { wakeLeadTriage, LEAD_TRIAGE } = require('../src/lib/leadTriage');
const { runSuperMasterCadence } = require('../src/lib/superMasterCadence');

const TEST_SECRET = 'test-reasoning-secret-0123456789abcdef';

function makeMemberHeader(member = { memberId: 'owner-1', displayName: 'Owner', role: 'owner', workspaceKey: 'ws-1' }) {
  process.env.HUB_SESSION_SECRET = TEST_SECRET;
  process.env.HUB_MEMBERS_JSON = JSON.stringify([member]);
  const token = signSessionToken(member.memberId);
  const cookie = buildSessionCookie(token, { secure: false }).split(';')[0];
  return { cookie, member };
}

test('SUPER_MASTER_REASONING_EFFORTS includes adaptive and preserves existing persisted xhigh/high', () => {
  assert.deepEqual(SUPER_MASTER_REASONING_EFFORTS, ['adaptive', 'auto', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(DEFAULT_SUPER_MASTER_REASONING_EFFORT, 'high');
  assert.equal(normalizeSuperMasterPolicy({ reasoningEffort: 'xhigh' }).reasoningEffort, 'xhigh');
  assert.equal(normalizeSuperMasterPolicy({ reasoningEffort: 'adaptive' }).reasoningEffort, 'adaptive');
  assert.equal(normalizeSuperMasterPolicy({}).reasoningEffort, 'high');
  assert.equal(validateSuperMasterPolicyInput({ reasoningEffort: 'adaptive' }).ok, true);
  assert.equal(validateSuperMasterPolicyInput({ reasoningEffort: 'bogus' }).ok, false);
});

test('classifySuperMasterTurnEffort is deterministic, fail-high (>= medium), and < 2ms per call', () => {
  const quick = classifySuperMasterTurnEffort({ prompt: '好的' });
  assert.equal(quick.classifiedTier, 'medium');
  assert.equal(quick.classifierReason, 'quick_ack');

  const status = classifySuperMasterTurnEffort({ prompt: '看一下节点状态' });
  assert.equal(status.classifiedTier, 'medium');
  assert.equal(status.classifierReason, 'status_lookup');

  const withAttach = classifySuperMasterTurnEffort({ prompt: '看图', attachments: [{ name: 'err.png' }] });
  assert.equal(withAttach.classifiedTier, 'high');
  assert.equal(withAttach.classifierReason, 'has_attachments');

  const withWo = classifySuperMasterTurnEffort({ prompt: '汇报一下', hasWorkOrderContext: true });
  assert.equal(withWo.classifiedTier, 'high');
  assert.equal(withWo.classifierReason, 'work_order_synthesis');

  const review = classifySuperMasterTurnEffort({ prompt: '帮我审查 PR #42 的 diff 并对比两个方案' });
  assert.equal(review.classifiedTier, 'high');

  const longPrompt = classifySuperMasterTurnEffort({ prompt: 'a'.repeat(130) });
  assert.equal(longPrompt.classifiedTier, 'high');
  assert.equal(longPrompt.classifierReason, 'multi_part_or_long_prompt');

  const security = classifySuperMasterTurnEffort({ prompt: '排查 member ACL 权限门禁与脱敏逻辑' });
  assert.equal(security.classifiedTier, 'xhigh');
  assert.equal(security.classifierReason, 'security_or_acl_gate');

  const deploy = classifySuperMasterTurnEffort({ prompt: '准备生产部署发版并执行数据库迁移' });
  assert.equal(deploy.classifiedTier, 'xhigh');
  assert.equal(deploy.classifierReason, 'deploy_or_migration');

  const arch = classifySuperMasterTurnEffort({ prompt: '核心调度底座架构设计与重构' });
  assert.equal(arch.classifiedTier, 'xhigh');

  const triage = classifySuperMasterTurnEffort({ prompt: '继续', hasCriticRejection: true });
  assert.equal(triage.classifiedTier, 'xhigh');
  assert.equal(triage.classifierReason, 'failure_or_critic_triage');

  // Latency check: 200 calls must average well under 2ms
  const t0 = performance.now();
  for (let i = 0; i < 200; i += 1) {
    classifySuperMasterTurnEffort({ prompt: '排查并发竞态根因并拆成多 PR 并行派单' });
  }
  const avgMs = (performance.now() - t0) / 200;
  assert.ok(avgMs < 2, `Expected classifier avg < 2ms, got ${avgMs.toFixed(3)}ms`);
});

test('long history alone does not elevate acknowledgment, but short contextual instructions retain depth', () => {
  const recentMessages = Array.from({ length: 12 }, () => ({ role: 'assistant', content: '节点在线。' }));
  const classify = (prompt, extra = {}) => classifySuperMasterTurnEffort({ prompt, historyCount: 80, recentMessages, ...extra });
  assert.equal(classify('收到。').classifierReason, 'quick_ack');
  assert.equal(classify('继续').classifiedTier, 'high');
  assert.equal(classify('确认', { hasWorkOrderContext: true }).classifiedTier, 'high');
  assert.equal(classify('可以', { recentMessages: [{ role: 'assistant', content: '是否执行生产部署及回滚方案？' }] }).classifiedTier, 'xhigh');
});

test('policy writes from the same revision cannot overwrite each other, and effort patch preserves other fields', async () => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  const { cookie, member } = makeMemberHeader();
  const req = (body, tag) => ({
    headers: new Headers({ cookie, ...(tag ? { 'If-Match': tag } : {}) }),
    json: async () => body,
  });
  const initial = await handleSuperMasterPolicyPut(req({ parallelVerification: false, localEditPolicy: 'readonly' }));
  assert.equal(initial.status, 200);
  const firstView = await handleSuperMasterPolicyGet(req());
  const secondView = await handleSuperMasterPolicyGet(req());
  const tag = firstView.headers.ETag;
  assert.match(tag, /^"[^"]+"$/);
  assert.equal(tag, secondView.headers.ETag);
  assert.equal((await handleSuperMasterPolicyPatch(req({ reasoningEffort: 'auto' }))).status, 428);
  assert.equal((await handleSuperMasterPolicyPatch({ ...req({ reasoningEffort: 'auto' }, tag), headers: new Headers() })).status, 401);
  const changed = await handleSuperMasterPolicyPatch(req({ reasoningEffort: 'auto', parallelVerification: true }, tag));
  assert.equal(changed.status, 200);
  assert.equal(changed.jsonBody.policy.parallelVerification, false);
  assert.equal(changed.jsonBody.policy.localEditPolicy, 'readonly');
  assert.equal((await handleSuperMasterPolicyPut(req({ reasoningEffort: 'high' }, tag))).status, 412);
  assert.equal((await handleSuperMasterPolicyPatch(req({ reasoningEffort: 'bogus' }, changed.headers.ETag))).status, 400);
  const results = await Promise.all(['low', 'medium'].map((reasoningEffort) =>
    handleSuperMasterPolicyPatch(req({ reasoningEffort }, changed.headers.ETag))));
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 412]);
  assert.equal((await store.getSuperMasterPolicy(member.memberId)).parallelVerification, false);
});

test('Azure policy patch uses conditional create and native ETag CAS without masking storage failures', async () => {
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  const conflict = (statusCode, code) => Object.assign(new Error(code), { statusCode, code });
  let entity = null;
  let n = 0;
  store.sessionsTable = {
    async getEntity() {
      if (!entity) throw conflict(404, 'EntityNotFound');
      return entity;
    },
    async createEntity(next) {
      if (entity) throw conflict(409, 'EntityAlreadyExists');
      entity = { ...next, etag: `W/"${++n}"` };
    },
    async updateEntity(next, mode, { etag }) {
      assert.equal(mode, 'Replace');
      if (etag !== entity.etag) throw conflict(412, 'UpdateConditionNotSatisfied');
      entity = { ...next, etag: `W/"${++n}"` };
    },
  };
  const write = (etag, input, patch) => store.writeSuperMasterPolicy('owner-1', input, { ifMatch: etag, patch });
  const empty = await store.getSuperMasterPolicySnapshot('owner-1');
  const creates = await Promise.all([write(empty.etag, { parallelVerification: false }), write(empty.etag, { parallelVerification: true })]);
  assert.equal(creates.filter(Boolean).length, 1);
  const current = await store.getSuperMasterPolicySnapshot('owner-1');
  const patches = await Promise.all(['auto', 'low'].map((reasoningEffort) => write(current.etag, { reasoningEffort }, true)));
  assert.equal(patches.filter(Boolean).length, 1);
  const saved = await store.getSuperMasterPolicySnapshot('owner-1');
  assert.equal(saved.policy.parallelVerification, current.policy.parallelVerification);
  store.sessionsTable.updateEntity = async () => { throw conflict(503, 'ServerBusy'); };
  await assert.rejects(write(saved.etag, { reasoningEffort: 'medium' }, true), /ServerBusy/);
});

test('resolveSuperMasterTurnReasoning enforces strict priority and Shadow classification', () => {
  // Adaptive drives effective effort from classifiedTier (>= medium)
  const adaptiveRes = resolveSuperMasterTurnReasoning({
    policyEffort: 'adaptive',
    prompt: '好的',
  });
  assert.equal(adaptiveRes.selectedMode, 'adaptive');
  assert.equal(adaptiveRes.requestedEffort, 'medium');
  assert.equal(adaptiveRes.classifiedTier, 'medium');
  assert.equal(adaptiveRes.isOneTurnOverride, false);

  // Manual lock strictly obeyed while Shadow classifier still runs
  const lockedRes = resolveSuperMasterTurnReasoning({
    policyEffort: 'low',
    prompt: '生产部署与 ACL 安全门禁重构',
  });
  assert.equal(lockedRes.selectedMode, 'low');
  assert.equal(lockedRes.requestedEffort, 'low');
  assert.equal(lockedRes.classifiedTier, 'xhigh');

  // One-turn override beats persisted policy
  const overrideRes = resolveSuperMasterTurnReasoning({
    policyEffort: 'xhigh',
    turnOverrideEffort: 'medium',
    prompt: '看一下状态',
  });
  assert.equal(overrideRes.policyMode, 'xhigh');
  assert.equal(overrideRes.selectedMode, 'medium');
  assert.equal(overrideRes.isOneTurnOverride, true);
  assert.equal(overrideRes.requestedEffort, 'medium');
  assert.equal(overrideRes.classifiedTier, 'medium');

  // Auto mode omits requestedEffort while still running shadow classifier
  const autoRes = resolveSuperMasterTurnReasoning({
    policyEffort: 'auto',
    prompt: '帮我审查这个 PR diff',
  });
  assert.equal(autoRes.requestedEffort, '');
  assert.equal(autoRes.classifiedTier, 'high');
});

test('resolveDerivedRoleReasoningEffort enforces bidirectional role floors', () => {
  // dispatch_task: impl/research/review floor >= high
  assert.equal(resolveDerivedRoleReasoningEffort('dispatch_task', { taskType: 'implementation', requestedEffort: 'low', prompt: '实现功能' }), 'high');
  assert.equal(resolveDerivedRoleReasoningEffort('dispatch_task', { taskType: 'research', requestedEffort: 'medium', prompt: '调研方案' }), 'high');
  assert.equal(resolveDerivedRoleReasoningEffort('dispatch_task', { taskType: 'review', prompt: '审查代码' }), 'high');
  // Pure docs/copy tweak allows medium
  assert.equal(resolveDerivedRoleReasoningEffort('dispatch_task', { taskType: 'implementation', requestedEffort: 'low', prompt: '纯文档 typo 微调' }), 'medium');
  // High-risk / security / ACL / deploy / pivot / continuation elevates to xhigh
  assert.equal(resolveDerivedRoleReasoningEffort('dispatch_task', { taskType: 'implementation', requestedEffort: 'high', prompt: '修改 ACL 认证逻辑' }), 'xhigh');
  assert.equal(resolveDerivedRoleReasoningEffort('dispatch_task', { taskType: 'implementation', boundedPivotCount: 1, prompt: '普通实现' }), 'xhigh');
  assert.equal(resolveDerivedRoleReasoningEffort('dispatch_task', { taskType: 'implementation', isContinuation: true, prompt: '续跑' }), 'xhigh');

  // Parallel Verifier: floor >= high, re-review / pivot / high-risk -> xhigh
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', { title: '普通 UI 修复', verificationAttempts: 0 }), 'high');
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', { title: '普通 UI 修复', verificationAttempts: 1 }), 'xhigh');
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', { title: 'ACL 安全门禁修改', verificationAttempts: 0 }), 'xhigh');
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', { title: '普通修复', boundedPivotCount: 1 }), 'xhigh');

  // Lead Triage: floor >= high
  assert.equal(resolveDerivedRoleReasoningEffort('lead_triage', {}), 'high');
  assert.equal(resolveDerivedRoleReasoningEffort('lead_triage', { requestedEffort: 'low' }), 'high');

  // ask_agents: explicit passthrough; implicit code/log -> medium, status -> low
  assert.equal(resolveDerivedRoleReasoningEffort('ask_agents', { requestedEffort: 'xhigh', question: '节点在线吗' }), 'xhigh');
  assert.equal(resolveDerivedRoleReasoningEffort('ask_agents', { requestedEffort: 'low', question: '分析日志报错根因' }), 'low');
  assert.equal(resolveDerivedRoleReasoningEffort('ask_agents', { question: '分析这份报错日志的根因并对比代码' }), 'medium');
  assert.equal(resolveDerivedRoleReasoningEffort('ask_agents', { question: '当前分支是什么' }), 'low');
});

test('sanitizeTurnTelemetry & buildMessageReasoningMeta strictly whitelist fields (< 400 bytes, zero private text)', () => {
  const sanitized = sanitizeTurnTelemetry({
    ttftMs: 1234.6,
    durationMs: 4567,
    toolCalls: 3,
    toolFailures: 1,
    requestedEffort: 'high',
    effectiveEffort: 'auto',
    effortFallback: true,
    delegatedMaxEffort: 'xhigh',
    prompt: 'SECRET_PROMPT_SHOULD_NOT_APPEAR',
    rawOutput: 'SECRET_OUTPUT',
  });
  assert.equal(sanitized.ttftMs, 1235);
  assert.equal(sanitized.effectiveEffort, 'auto');
  assert.equal(sanitized.effortFallback, true);
  assert.equal(sanitized.delegatedMaxEffort, 'xhigh');
  assert.equal('prompt' in sanitized, false);
  assert.equal('rawOutput' in sanitized, false);

  const meta = buildMessageReasoningMeta({
    routing: {
      policyMode: 'adaptive',
      selectedMode: 'adaptive',
      isOneTurnOverride: false,
      classifiedTier: 'high',
      classifierReason: 'analysis_or_review',
      requestedEffort: 'high',
    },
    turnTelemetry: sanitized,
  });
  const serialized = JSON.stringify(meta);
  assert.ok(Buffer.byteLength(serialized) < 400);
  assert.equal(serialized.includes('SECRET_'), false);
});

test('summarizeReasoningTelemetry computes counterfactual under/over-provisioned signals and shadow disagreement', () => {
  const t0 = Date.parse('2026-12-14T00:00:00Z');
  const messages = [
    // Turn 1: under-provisioned (low effort + 2 tool failures)
    {
      role: 'assistant',
      content: '已尝试处理。',
      createdAt: new Date(t0).toISOString(),
      reasoningMeta: {
        policyMode: 'low',
        selectedMode: 'low',
        classifiedTier: 'xhigh',
        requestedEffort: 'low',
        effectiveEffort: 'low',
        ttftMs: 900,
        durationMs: 4000,
        toolCalls: 3,
        toolFailures: 2,
      },
    },
    // Turn 2: under-provisioned via short-window user correction
    {
      role: 'assistant',
      content: '状态正常。',
      createdAt: new Date(t0 + 60000).toISOString(),
      reasoningMeta: {
        policyMode: 'adaptive',
        selectedMode: 'adaptive',
        classifiedTier: 'medium',
        requestedEffort: 'medium',
        effectiveEffort: 'medium',
        ttftMs: 1200,
        durationMs: 3000,
        toolCalls: 1,
        toolFailures: 0,
      },
    },
    {
      role: 'user',
      content: '不对，漏了测试，重新查一下',
      createdAt: new Date(t0 + 120000).toISOString(),
    },
    // Turn 3: over-provisioned (xhigh + slow > 20s + <=1 tool + short reply)
    {
      role: 'assistant',
      content: '是的，已经上线。',
      createdAt: new Date(t0 + 180000).toISOString(),
      reasoningMeta: {
        policyMode: 'xhigh',
        selectedMode: 'xhigh',
        classifiedTier: 'medium',
        requestedEffort: 'xhigh',
        effectiveEffort: 'xhigh',
        ttftMs: 16500,
        durationMs: 25000,
        toolCalls: 0,
        toolFailures: 0,
      },
    },
    // Turn 4: fallback sample
    {
      role: 'assistant',
      content: '详细分析结果：' + '内容'.repeat(200),
      createdAt: new Date(t0 + 240000).toISOString(),
      reasoningMeta: {
        policyMode: 'high',
        selectedMode: 'high',
        classifiedTier: 'high',
        requestedEffort: 'high',
        effectiveEffort: 'auto',
        effortFallback: true,
        ttftMs: 1500,
        durationMs: 8000,
        toolCalls: 2,
        toolFailures: 0,
      },
    },
  ];

  const summary = summarizeReasoningTelemetry(messages);
  assert.equal(summary.sampleCount, 4);
  assert.equal(summary.underProvisionedCount, 2);
  assert.equal(summary.underProvisionedRate, 0.5);
  assert.equal(summary.overProvisionedCount, 1);
  assert.equal(summary.overProvisionedRate, 0.25);
  assert.equal(summary.effortFallbackCount, 1);
  assert.equal(summary.manualLockedCount, 3);
  assert.equal(summary.shadowDisagreementCount, 3);
  assert.equal(summary.ttftMs.p50, 1200);
  assert.equal(summary.durationMs.p95, 25000);

  const compact = compactReasoningTelemetryForDreaming(summary);
  assert.ok(compact && compact.n === 4);
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) < 220);
});

test('End-to-end Super Master turn routing, reasoningMeta persistence, ACL telemetry endpoint, and derived role floors', async (t) => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  const published = [];
  const prevFetch = globalThis.fetch;
  const prevConn = process.env.WEB_PUBSUB_CONNECTION_STRING;
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://unit.webpubsub.azure.com;AccessKey=test-access-key-0123456789abcdef;Version=1.0;';
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('webpubsub.azure.com')) {
      const msg = init.body ? JSON.parse(init.body) : null;
      published.push({ url: String(url), message: msg });
      return { ok: true, status: 202, text: async () => '' };
    }
    return prevFetch(url, init);
  };
  t.after(() => {
    globalThis.fetch = prevFetch;
    if (prevConn === undefined) delete process.env.WEB_PUBSUB_CONNECTION_STRING;
    else process.env.WEB_PUBSUB_CONNECTION_STRING = prevConn;
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
    resetStoreForTest(null);
  });

  const { cookie, member } = makeMemberHeader();
  const hostId = 'host-sm-1';
  await store.upsertHost({
    hostId,
    displayName: 'SM Host',
    adapterType: 'copilot-cli',
    online: true,
    lastSeenAt: new Date().toISOString(),
    capabilities: { readonly: true, superMaster: true, sdkAvailable: true, readonlyCapable: true, github: true },
    workspaceTree: [{
      workspaceId: 'ws-hub',
      title: 'web-agent-hub',
      path: 'C:\\repo\\web-agent-hub',
      git: { repo: 'cloga/web-agent-hub', pushHealth: 'ready', canGitPush: true },
    }],
  });
  const hostToken = 'host-secret-token-reasoning-test';
  await store.saveAgentNode({
    agentId: hostId,
    displayName: 'SM Host',
    adapterType: 'copilot-cli',
    enabled: true,
    tokenHash: `sha256:${crypto.createHash('sha256').update(hostToken).digest('hex')}`,
    allowedMembers: [member.memberId],
  });
  await store.saveSuperMasterPolicy(member.memberId, {
    reasoningEffort: 'low', // User manually locked SM to low — must NOT downgrade derived roles!
    localEditPolicy: 'orchestrate_only',
    delegationMode: 'strict',
    verificationMode: 'strict',
  });
  const smSession = await store.createSession({
    sessionId: 'sm-test-1',
    hostId,
    memberId: member.memberId,
    title: 'Super Master',
    agentType: 'copilot-cli',
    isSuperMaster: true,
  });

  // 1. Submit turn with one-turn override 'adaptive' on an architecture prompt -> resolves xhigh
  const turnRes = await handleSubmitTurn({
    params: { sessionId: smSession.sessionId },
    headers: { get: (k) => (k.toLowerCase() === 'cookie' ? cookie : null) },
    json: async () => ({ prompt: '重构核心调度底座并加强 ACL 安全门禁', reasoningEffort: 'adaptive' }),
  });
  assert.equal(turnRes.status, 202);
  const turnStartEnv = published.find((p) => p.message?.type === 'turn.start')?.message;
  assert.equal(turnStartEnv.payload.reasoningEffort, 'xhigh');
  const origin = (await store.listMessages(smSession.sessionId)).find((msg) => msg.turnId === turnRes.jsonBody.turnId);
  assert.equal(origin.reasoningEffort, 'adaptive', 'persist the selection, not the classified tier');

  // 2. Host appends assistant message with turnTelemetry -> merged into whitelisted reasoningMeta
  const appendRes = await handleAppendMessage({
    params: { sessionId: smSession.sessionId },
    headers: { get: () => null },
    json: async () => ({
      turnId: turnRes.jsonBody.turnId,
      role: 'assistant',
      content: '已完成架构评估。',
      durationMs: 5200,
      turnTelemetry: {
        ttftMs: 840,
        durationMs: 5200,
        toolCalls: 2,
        toolFailures: 0,
        requestedEffort: 'xhigh',
        effectiveEffort: 'xhigh',
        effortFallback: false,
        delegatedMaxEffort: 'high',
      },
    }),
  }, { authenticatedHost: { hostId } });
  assert.equal(appendRes.status, 201);
  const savedMeta = appendRes.jsonBody.message.reasoningMeta;
  assert.equal(savedMeta.policyMode, 'low');
  assert.equal(savedMeta.isOneTurnOverride, true);
  assert.equal(savedMeta.selectedMode, 'adaptive');
  assert.equal(savedMeta.classifiedTier, 'xhigh');
  assert.equal(savedMeta.effectiveEffort, 'xhigh');
  assert.equal(savedMeta.ttftMs, 840);
  assert.equal(savedMeta.delegatedMaxEffort, 'high');

  const queuedSession = await store.createSession({
    sessionId: 'sm-queue-test', hostId, memberId: member.memberId, title: 'Queue test', isSuperMaster: true,
  });
  const queuedRequest = (body) => ({
    method: 'POST', params: { sessionId: queuedSession.sessionId }, headers: new Headers({ cookie }),
    json: async () => body,
  });
  const bad = { prompt: 'Invalid input', clientItemId: 'invalid-effort', reasoningEffort: ['low'] };
  assert.equal((await handleSessionQueue(queuedRequest(bad))).status, 400);
  assert.equal((await handleSubmitTurn(queuedRequest(bad))).status, 400);
  assert.equal((await store.listMessages(queuedSession.sessionId)).length, 0);
  const autoQueued = { prompt: '评审生产部署回滚方案', clientItemId: 'auto-effort', reasoningEffort: 'auto' };
  assert.equal((await handleSessionQueue(queuedRequest(autoQueued))).status, 201);
  const autoStart = published.find(({ message }) =>
    message?.type === 'turn.start' && message.sessionId === queuedSession.sessionId)?.message;
  assert.ok(autoStart);
  assert.equal(Object.hasOwn(autoStart.payload, 'reasoningEffort'), false, 'auto leaves the model default even for risky text');
  assert.equal((await store.listMessages(queuedSession.sessionId))[0].reasoningEffort, 'auto');
  const queueNext = await handleSessionQueue(queuedRequest({ prompt: 'next', clientItemId: 'no-effort' }));
  assert.equal(queueNext.status, 201);
  const nextItem = queueNext.jsonBody.queuedTurns.find((item) => item.clientItemId === 'no-effort');
  assert.ok(nextItem);
  assert.equal(Object.hasOwn(nextItem, 'reasoningEffort'), false);
  await settleSessionQueue(store, queuedSession.sessionId, [autoStart.turnId], hostId);
  const nextStart = published.find(({ message }) =>
    message?.type === 'turn.start' && message.sessionId === queuedSession.sessionId && message.turnId !== autoStart.turnId)?.message;
  assert.equal(nextStart?.payload.reasoningEffort, 'low', 'the next dispatched turn uses persisted policy');

  // 3. GET /api/super-master/reasoning-telemetry requires auth and returns member-scoped privacy-free summary
  const unauthTel = await handleSuperMasterReasoningTelemetry({ headers: { get: () => null } });
  assert.equal(unauthTel.status, 401);
  const okTel = await handleSuperMasterReasoningTelemetry({
    headers: { get: (k) => (k.toLowerCase() === 'cookie' ? cookie : null) },
    query: new URLSearchParams('limit=50'),
  });
  assert.equal(okTel.status, 200);
  assert.equal(okTel.jsonBody.summary.sampleCount, 1);
  assert.equal(okTel.jsonBody.summary.tierCounts.xhigh, 1);
  assert.equal(JSON.stringify(okTel.jsonBody).includes('已完成架构评估'), false);

  // 4. dispatch_task with SM locked to 'low' and requestedEffort='low' STILL enforces floor >= high (and xhigh for security)
  published.length = 0;
  const woRes = await handleCreateWorkOrder({
    params: { sessionId: smSession.sessionId },
    headers: { get: (k) => (k.toLowerCase() === 'cookie' ? cookie : null) },
    json: async () => ({
      targetHostId: hostId,
      projectRepo: 'cloga/web-agent-hub',
      title: '实现推理开关',
      prompt: '实现聊天栏内联推理开关',
      taskType: 'implementation',
      executionMode: 'autopilot',
      reasoningEffort: 'low',
      acceptanceCriteria: ['所有单测通过'],
    }),
  });
  assert.equal(woRes.status, 201);
  assert.equal(woRes.jsonBody.workOrder.reasoningEffort, 'high');
  const woTurnStart = published.find((p) => p.message?.type === 'turn.start')?.message;
  assert.equal(woTurnStart.payload.reasoningEffort, 'high');

  // 5. Parallel Verifier TURN_START passes >= high (and xhigh on re-review)
  const verifierEnvelopes = [];
  const baseWo = {
    ...woRes.jsonBody.workOrder,
    status: 'completed',
    resultPreview: 'commit abcdef1 PASS',
    verificationAttempts: 1, // re-review -> xhigh
  };
  await store.mutateWorkOrder(smSession.sessionId, baseWo.workOrderId, () => ({ patch: baseWo }));
  await startIsolatedVerification({
    store,
    roomId: smSession.sessionId,
    workOrder: baseWo,
    smSession,
    policy: { reasoningEffort: 'low' },
    hosts: await store.listHosts(),
    member,
    dispatch: async (_s, _h, env) => { verifierEnvelopes.push(env); return { sent: true }; },
    send: async () => ({ sent: true }),
  });
  assert.equal(verifierEnvelopes.length, 1);
  assert.equal(verifierEnvelopes[0].payload.reasoningEffort, 'xhigh');

  // 6. Lead Triage TURN_START passes reasoningEffort: 'high'
  const triageEnvelopes = [];
  const triageWo = {
    ...baseWo,
    workOrderId: 'wo_triage_1',
    triageState: LEAD_TRIAGE,
    verificationStatus: LEAD_TRIAGE,
    triageAttempts: 1,
    triageDeliveredAttempt: 0,
    lastTriagedAt: new Date().toISOString(),
    triageReason: '验收节点超时',
    triageHistory: [],
  };
  await store.createWorkOrder(smSession.sessionId, triageWo);
  await wakeLeadTriage({
    store,
    order: triageWo,
    dispatch: async (_s, _h, env) => { triageEnvelopes.push(env); return { sent: true }; },
    buildRunnerContext: async () => ({ member, superMasterSystemPrompt: 'sys' }),
    authorizeRunner: async () => true,
  });
  assert.equal(triageEnvelopes.length, 1);
  assert.equal(triageEnvelopes[0].payload.reasoningEffort, 'high');

  // 7. ask_agents: code/log diagnosis auto-elevates to medium; pure status stays low
  const hostHeaders = {
    get: (k) => {
      const low = k.toLowerCase();
      if (low === 'x-hub-host-id') return hostId;
      if (low === 'x-hub-host-token') return hostToken;
      return null;
    },
  };
  published.length = 0;
  const askDiag = await handleSuperMasterAsk({
    headers: hostHeaders,
    json: async () => ({
      superMasterSessionId: smSession.sessionId,
      sourceMessageId: turnRes.jsonBody.message.messageId,
      targets: [hostId],
      question: '分析这份报错日志的根因',
      async: true,
    }),
  });
  assert.equal(askDiag.status, 200);
  const askDiagEnv = published.find((p) => p.message?.type === 'super_master.ask')?.message;
  assert.equal(askDiagEnv.payload.reasoningEffort, 'medium');

  published.length = 0;
  const askSimple = await handleSuperMasterAsk({
    headers: hostHeaders,
    json: async () => ({
      superMasterSessionId: smSession.sessionId,
      sourceMessageId: turnRes.jsonBody.message.messageId,
      targets: [hostId],
      question: '当前在线吗',
      async: true,
    }),
  });
  assert.equal(askSimple.status, 200);
  const askSimpleEnv = published.find((p) => p.message?.type === 'super_master.ask')?.message;
  assert.equal(askSimpleEnv.payload.reasoningEffort, 'low');

  // 8. Weekly Dreaming includes compact reasoningTelemetry and strictly keeps prompt.length <= 1800
  const dreamingDispatches = [];
  await runSuperMasterCadence({
    store,
    nowMs: Date.now(),
    members: [member],
    dispatch: async ({ body }) => {
      dreamingDispatches.push(body);
      return { status: 201, jsonBody: { workOrder: { workOrderId: 'wo_dream_1' } } };
    },
    repair: async () => ({ status: 200, jsonBody: { workOrder: { workOrderId: 'wo_rep' } } }),
  });
  const dreamBody = dreamingDispatches.find((b) => b.automationMeta?.kind === 'dreaming');
  assert.ok(dreamBody, 'Weekly Dreaming should dispatch');
  assert.ok(dreamBody.prompt.length <= 1800, `Dreaming prompt exceeded 1800: ${dreamBody.prompt.length}`);
  assert.ok(dreamBody.prompt.includes('"reasoningTelemetry"'), 'Dreaming metadata should include reasoningTelemetry');
});
