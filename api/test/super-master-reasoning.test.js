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
  sanitizeStepStats,
  sanitizeTurnTelemetry,
  buildMessageReasoningMeta,
  attachReplyReasoningMeta,
  summarizeReasoningTelemetry,
  compactReasoningTelemetryForDreaming,
} = require('../src/lib/superMasterReasoning');
const {
  normalizeSuperMasterPolicy,
  validateSuperMasterPolicyInput,
} = require('../src/lib/superMaster');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { handleSubmitTurn, handleAppendMessage, handleCreateWorkOrder } = require('../src/functions/sessions');
const { handleSuperMasterAsk, handleSuperMasterReasoningTelemetry } = require('../src/functions/superMaster');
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

test('classifySuperMasterTurnEffort is deterministic, stratifies low for routine/ack/status, and < 2ms per call', () => {
  const quick = classifySuperMasterTurnEffort({ prompt: '好的' });
  assert.equal(quick.classifiedTier, 'low');
  assert.equal(quick.classifierReason, 'quick_ack');

  const status = classifySuperMasterTurnEffort({ prompt: '看一下节点状态' });
  assert.equal(status.classifiedTier, 'low');
  assert.equal(status.classifierReason, 'status_lookup');

  const routine = classifySuperMasterTurnEffort({ prompt: '输出今日巡检简报' });
  assert.equal(routine.classifiedTier, 'low');
  assert.equal(routine.classifierReason, 'routine_low');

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

for (const [source, withHistory] of [
  ['historyCount', (count) => ({ historyCount: count })],
  ['recentMessages', (count) => ({
    recentMessages: Array.from({ length: count }, () => ({ role: 'user', content: 'Status update' })),
  })],
]) {
  for (const count of [11, 12, 48]) {
    test(`adaptive keeps acknowledgments at low with ${source}=${count}`, () => {
      for (const prompt of ['收到。', 'OK!']) {
        const { classifiedTier, classifierReason, requestedEffort } = resolveSuperMasterTurnReasoning({
          policyEffort: 'adaptive',
          prompt,
          ...withHistory(count),
        });
        assert.deepEqual({ classifiedTier, classifierReason, requestedEffort }, {
          classifiedTier: 'low', classifierReason: 'quick_ack', requestedEffort: 'low',
        }, prompt);
      }

      assert.deepEqual(classifySuperMasterTurnEffort({ prompt: 'OK, check status', ...withHistory(count) }), count >= 12
        ? { classifiedTier: 'high', classifierReason: 'long_history_context' }
        : { classifiedTier: 'low', classifierReason: 'status_lookup' });
    });
  }
}

test('long history calibration preserves independent escalation and reason precedence', () => {
  const paddedAck = `OK${'.'.repeat(118)}`;
  for (const [input, classifiedTier, classifierReason] of [
    [{ prompt: 'OK', attachments: [{ name: 'notes.txt' }], hasWorkOrderContext: true }, 'high', 'has_attachments'],
    [{ prompt: '收到', hasWorkOrderContext: true }, 'high', 'work_order_synthesis'],
    [{ prompt: 'OK', recentWorkOrderEfforts: ['medium', 'high'] }, 'high', 'work_order_synthesis'],
    [{ prompt: '收到', hasConsecutiveFailures: true, attachments: [{ name: 'notes.txt' }] }, 'xhigh', 'failure_or_critic_triage'],
    [{ prompt: 'OK, check permission' }, 'xhigh', 'security_or_acl_gate'],
    [{ prompt: 'OK, review the plan' }, 'high', 'analysis_or_review'],
    [{ prompt: paddedAck }, 'high', 'long_history_context'],
  ]) {
    assert.deepEqual(classifySuperMasterTurnEffort({ historyCount: 48, ...input }), {
      classifiedTier, classifierReason,
    }, classifierReason);
  }

  for (const prompt of [paddedAck, 'First? Second?', '- First\n- Second']) {
    assert.deepEqual(classifySuperMasterTurnEffort({ historyCount: 11, prompt }), {
      classifiedTier: 'high', classifierReason: 'multi_part_or_long_prompt',
    });
  }
});

test('long-history acknowledgment leaves manual, auto, and turn overrides in control', () => {
  for (const [policyEffort, turnOverrideEffort, requestedEffort] of [
    ['high', '', 'high'],
    ['auto', '', ''],
    ['high', 'adaptive', 'low'],
    ['adaptive', 'low', 'low'],
    ['adaptive', 'auto', ''],
  ]) {
    assert.deepEqual(resolveSuperMasterTurnReasoning({
      prompt: 'OK', historyCount: 48, policyEffort, turnOverrideEffort,
    }), {
      policyMode: policyEffort,
      selectedMode: turnOverrideEffort || policyEffort,
      isOneTurnOverride: Boolean(turnOverrideEffort),
      classifiedTier: 'low',
      classifierReason: 'quick_ack',
      requestedEffort,
    }, `${policyEffort} / ${turnOverrideEffort || 'no override'}`);
  }
});

test('resolveSuperMasterTurnReasoning enforces strict priority and Shadow classification', () => {
  // Adaptive drives effective effort from classifiedTier (low for routine/ack/status)
  const adaptiveRes = resolveSuperMasterTurnReasoning({
    policyEffort: 'adaptive',
    prompt: '好的',
  });
  assert.equal(adaptiveRes.selectedMode, 'adaptive');
  assert.equal(adaptiveRes.requestedEffort, 'low');
  assert.equal(adaptiveRes.classifiedTier, 'low');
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
  assert.equal(overrideRes.classifiedTier, 'low');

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

test('delivery reminders do not inflate effort or hide actual requirements in the same criterion', () => {
  const icon = { taskType: 'implementation', title: 'Change the queue icon', prompt: 'Use an SVG chevron.' };
  for (const role of ['dispatch_task', 'verifier']) {
    const grade = (criterion, extra) => resolveDerivedRoleReasoningEffort(role, {
      ...icon, acceptanceCriteria: [criterion], ...extra,
    });
    assert.equal(grade('保持现有门禁不变。'), 'high');
    assert.equal(grade('保持现有 CI 门禁不变。'), 'high');
    assert.equal(grade('允许未通过门禁的 PR 合并'), 'xhigh');
    assert.equal(grade('Keep all guardrails unchanged. CI: api-unit, adapters-guardrails.'), 'high');
    assert.equal(grade('No deployment.', { prompt: 'Update the glyph.\n交付门禁：通过本地门禁。' }), 'high');
    assert.equal(grade('Modify the adapters-guardrails job.'), 'xhigh');
    assert.equal(grade('node scripts/verify-repo-guardrails.mjs'), 'high');
    assert.equal(grade('Edit scripts/verify-repo-guardrails.mjs'), 'xhigh');
    assert.equal(grade('保持现有门禁不变，新增 ACL 权限校验。'), 'xhigh');
    assert.equal(grade('Keep existing gates intact and deploy the migration.'), 'xhigh');
    assert.equal(grade('Change security guardrail enforcement.'), 'xhigh');
    assert.equal(grade('Keep all guardrails unchanged.', { riskTier: 'L3' }), 'xhigh');
    assert.equal(grade('保持现有门禁不变', { requestedEffort: 'max' }), 'max');
  }
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', {
    ...icon, stage1Passed: true, riskTier: 'L1', changedFiles: ['README.md'],
    acceptanceCriteria: ['Preserve the existing security gates.'],
  }), 'medium');
  assert.equal(resolveSuperMasterTurnReasoning({
    policyEffort: 'adaptive', prompt: 'Change the queue icon. Keep all guardrails unchanged.',
  }).requestedEffort, 'low');
  assert.equal(classifySuperMasterTurnEffort({ prompt: '允许未通过门禁的 PR 合并' }).classifiedTier, 'xhigh');
  assert.equal(classifySuperMasterTurnEffort({ prompt: '保持现有 CI 门禁不变。' }).classifiedTier, 'low');
});

test('sanitizeTurnTelemetry & buildMessageReasoningMeta strictly whitelist fields (< 400 bytes, zero private text)', () => {
  const counts = { toolSpills: 2, toolCharsSaved: 160000, readCacheHits: 1, softBudgetNudges: 3 };
  assert.deepEqual(buildMessageReasoningMeta({ turnTelemetry: { ...counts, spillId: 'not-persisted' } }), counts);
  assert.equal(sanitizeTurnTelemetry({ readCacheHits: -1, toolSpills: 'text', toolCharsSaved: 1e12 }), null);
  const sanitized = sanitizeTurnTelemetry({
    ttftMs: 1234.6,
    durationMs: 4567,
    prepareMs: 42.4,
    clientStartMs: 0,
    sessionOpenMs: 95,
    persistMs: 18,
    toolCalls: 3,
    toolFailures: 1,
    requestedEffort: 'high',
    effectiveEffort: 'auto',
    effortFallback: true,
    requestedAgentMode: 'autopilot',
    effectiveAgentMode: 'interactive',
    agentModeFallback: true,
    delegatedMaxEffort: 'xhigh',
    prompt: 'SECRET_PROMPT_SHOULD_NOT_APPEAR',
    rawOutput: 'SECRET_OUTPUT',
  });
  assert.equal(sanitized.ttftMs, 1235);
  assert.equal(sanitized.prepareMs, 42);
  assert.equal(sanitized.clientStartMs, 0);
  assert.equal(sanitized.sessionOpenMs, 95);
  assert.equal(sanitized.persistMs, 18);
  assert.equal(sanitized.effectiveEffort, undefined);
  assert.equal(sanitized.effortFallback, true);
  assert.equal(sanitized.requestedAgentMode, 'autopilot');
  assert.equal(sanitized.effectiveAgentMode, 'interactive');
  assert.equal(sanitized.agentModeFallback, true);
  assert.equal(sanitized.delegatedMaxEffort, 'xhigh');
  assert.equal('prompt' in sanitized, false);
  assert.equal('rawOutput' in sanitized, false);
  assert.equal(sanitizeTurnTelemetry({ requestedAgentMode: 'invalid', effectiveAgentMode: 'bogus' }), null);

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

  // Worst-case interactive + agentModeFallback must stay strictly < 400 bytes
  const worstCase = buildMessageReasoningMeta({
    routing: {
      policyMode: 'adaptive',
      selectedMode: 'adaptive',
      isOneTurnOverride: true,
      classifiedTier: 'xhigh',
      classifierReason: 'architecture_or_refactor',
      requestedEffort: 'xhigh',
    },
    turnTelemetry: {
      ttftMs: 999999,
      durationMs: 999999,
      prepareMs: 99999,
      clientStartMs: 99999,
      sessionOpenMs: 99999,
      persistMs: 99999,
      toolCalls: 9999,
      toolFailures: 9999,
      requestedEffort: 'xhigh',
      effectiveEffort: 'auto',
      effortFallback: true,
      requestedAgentMode: 'autopilot',
      effectiveAgentMode: 'interactive',
      agentModeFallback: true,
      delegatedMaxEffort: 'xhigh',
      turnProfile: 'super_master_interactive',
      queueWaitMs: 999999,
      softWrap: true,
      queuePressure: 20,
      handoff: 'unconfirmed',
      probeCircuitBroken: true,
    },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(worstCase)) < 400, `worst-case meta exceeded 400 bytes: ${Buffer.byteLength(JSON.stringify(worstCase))}`);
});

test('reply provenance requires primary response evidence and keeps routing and legacy claims separate', () => {
  const fixtures = [
    { input: { fallbackDurationMs: 1200 }, expected: { durationMs: 1200 } },
    { input: { routing: { selectedMode: 'auto' }, fallbackDurationMs: 1200 },
      expected: { selectedMode: 'auto', requestedEffort: 'auto', durationMs: 1200 } },
    { input: { routing: { selectedMode: 'adaptive', classifiedTier: 'high', requestedEffort: 'high' },
      turnTelemetry: { configuredEffort: 'high', effortReported: true } },
      expected: { selectedMode: 'adaptive', classifiedTier: 'high', requestedEffort: 'high', configuredEffort: 'high', effectiveEffort: 'high' } },
    { input: { routing: { requestedEffort: 'high' },
      turnTelemetry: { responseEvidence: { source: 'primary-assistant-response', effort: 'medium', model: 'gpt-test', extra: 'ignore' } } },
      expected: { requestedEffort: 'high', responseEvidence: { source: 'primary-assistant-response', model: 'gpt-test', effort: 'medium' } } },
    { input: { turnTelemetry: { durationMs: 1200, effectiveEffort: 'xhigh', effortReported: true,
      responseEvidence: { source: 'sdk-configuration', effort: 'xhigh', model: 'sdk-selected' } } },
      expected: { durationMs: 1200 } },
  ];
  for (const { input, expected } of fixtures) assert.deepEqual(buildMessageReasoningMeta(input), expected);
  const legacy = { effectiveEffort: 'xhigh', effortReported: true };
  const summary = summarizeReasoningTelemetry([{ role: 'assistant', reasoningMeta: legacy }]);
  assert.equal(summary.tierCounts.xhigh, 0);
  assert.equal(summary.tierCounts.unconfirmed, 1);
  assert.deepEqual(legacy, { effectiveEffort: 'xhigh', effortReported: true });
});

test('reasoning summaries count observed max but not requested, configured or unknown tiers', () => {
  const message = (reasoningMeta) => ({
    role: 'assistant', content: 'Done.',
    reasoningMeta: { durationMs: 25000, toolCalls: 0, ...reasoningMeta },
  });
  const summary = summarizeReasoningTelemetry([
    message({ responseEvidence: { source: 'primary-assistant-response', effort: 'max' } }),
    message({ requestedEffort: 'max', configuredEffort: 'max',
      responseEvidence: { source: 'sdk-configuration', effort: 'max' } }),
    message({ responseEvidence: { source: 'primary-assistant-response', effort: '__proto__' } }),
  ]);
  assert.deepEqual(summary.tierCounts, { low: 0, medium: 0, high: 0, xhigh: 0, max: 1, unconfirmed: 2 });
  assert.deepEqual(summary.tierShare, { low: 0, medium: 0, high: 0, xhigh: 0, max: 0.333, unconfirmed: 0.667 });
  assert.equal(summary.overProvisionedCount, 1);
});

test('reasoning summaries do not treat an unknown tool count as zero', () => {
  const message = {
    role: 'assistant', content: 'Done.', ts: new Date().toISOString(),
    reasoningMeta: { responseEvidence: { source: 'primary-assistant-response', effort: 'high' }, durationMs: 25000 },
  };
  assert.equal(summarizeReasoningTelemetry([message]).overProvisionedCount, 0);
  message.reasoningMeta.toolCalls = 0;
  assert.equal(summarizeReasoningTelemetry([message]).overProvisionedCount, 1);
});

test('interactive percentiles exclude ordinary turns and credentials, including failed receipts', () => {
  const marker = 'SecretToken_123456';
  const samples = Array.from({ length: 20 }, (_, i) => ({
    role: i === 18 ? 'system' : 'assistant',
    ...(i === 18 ? { status: 'failed' } : {}),
    content: marker,
    reasoningMeta: buildMessageReasoningMeta({
      routing: { classifierReason: marker },
      turnTelemetry: {
        turnProfile: 'super_master_interactive',
        durationMs: (i + 1) * 100,
        queueWaitMs: i * 10,
        softWrap: i === 18,
        queuePressure: i === 17 ? 2 : 0,
        handoff: i === 17 ? 'registered' : i === 18 ? 'unconfirmed' : marker,
        probeCircuitBroken: i === 17,
        prompt: marker,
        toolArgs: { token: marker },
        toolResult: marker,
      },
    }),
  }));
  assert.doesNotMatch(JSON.stringify(samples.map((msg) => msg.reasoningMeta)), new RegExp(marker));
  assert.ok(samples.every((msg) => Buffer.byteLength(JSON.stringify(msg.reasoningMeta)) < 400));
  const result = summarizeReasoningTelemetry([
    ...samples, { role: 'assistant', reasoningMeta: { durationMs: 86400000 } },
  ]);
  assert.deepEqual(result.interactive, {
    sampleCount: 20,
    durationP95Ms: 1900,
    queueWaitP95Ms: 180,
    softWrapCount: 1,
    queuePressureCount: 1,
    handoffRegisteredCount: 1,
    handoffUnconfirmedCount: 1,
    probeCircuitBrokenCount: 1,
  });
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
        responseEvidence: { source: 'primary-assistant-response', effort: 'low' },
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
        responseEvidence: { source: 'primary-assistant-response', effort: 'medium' },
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
        responseEvidence: { source: 'primary-assistant-response', effort: 'xhigh' },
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
  assert.equal(summary.shadowDisagreementCount, 2);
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

  // 2. Host appends assistant message with turnTelemetry -> merged into whitelisted reasoningMeta
  const appendRes = await handleAppendMessage({
    params: { sessionId: smSession.sessionId },
    headers: { get: (name) => ({ 'x-hub-host-id': hostId, 'x-hub-host-token': hostToken })[name.toLowerCase()] },
    json: async () => ({
      turnId: turnRes.jsonBody.turnId,
      role: 'assistant',
      content: '已完成架构评估。',
      requestedModel: 'requested-model',
      effectiveModel: 'legacy-selected-model',
      modelConfirmed: true,
      durationMs: 5200,
      turnTelemetry: {
        ttftMs: 840,
        durationMs: 5200,
        toolCalls: 2,
        toolFailures: 0,
        requestedEffort: 'xhigh',
        effectiveEffort: 'xhigh',
        effortReported: true,
        responseEvidence: { source: 'primary-assistant-response', model: 'reported-model', effort: 'medium' },
        effortFallback: false,
        delegatedMaxEffort: 'high',
      },
    }),
  });
  assert.equal(appendRes.status, 201);
  const savedMeta = appendRes.jsonBody.message.reasoningMeta;
  assert.equal(savedMeta.policyMode, 'low');
  assert.equal(savedMeta.isOneTurnOverride, true);
  assert.equal(savedMeta.selectedMode, 'adaptive');
  assert.equal(savedMeta.classifiedTier, 'xhigh');
  assert.equal(savedMeta.effectiveEffort, undefined);
  assert.equal(savedMeta.replyNodeAlias, 'SM Host');
  assert.deepEqual(savedMeta.responseEvidence, { source: 'primary-assistant-response', model: 'reported-model', effort: 'medium' });
  assert.deepEqual((await store.getMessage(smSession.sessionId, appendRes.jsonBody.message.messageId)).reasoningMeta, savedMeta);
  assert.equal(savedMeta.ttftMs, 840);
  assert.equal(savedMeta.delegatedMaxEffort, 'high');

  // 3. GET /api/super-master/reasoning-telemetry requires auth and returns member-scoped privacy-free summary
  const unauthTel = await handleSuperMasterReasoningTelemetry({ headers: { get: () => null } });
  assert.equal(unauthTel.status, 401);
  const okTel = await handleSuperMasterReasoningTelemetry({
    headers: { get: (k) => (k.toLowerCase() === 'cookie' ? cookie : null) },
    query: new URLSearchParams('limit=50'),
  });
  assert.equal(okTel.status, 200);
  assert.equal(okTel.jsonBody.summary.sampleCount, 1);
  assert.equal(okTel.jsonBody.summary.tierCounts.medium, 1);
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
  const { envelope: woTurnStart } = await store.getPendingTurn(hostId, woRes.jsonBody.workOrder.nodes[hostId].turnId);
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

test('verifier caps Stage-1-passing L1 docs/tests-only work orders at medium and fails closed otherwise (#85)', () => {
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', {
    title: 'Update README', stage1Passed: true, riskTier: 'L1', changedFiles: ['README.md', 'docs/guide.md'],
  }), 'medium');
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', {
    title: 'Add unit tests', stage1Passed: true, changedFiles: ['api/test/foo.test.js', 'web/app.test.js'], requestedEffort: 'xhigh',
  }), 'medium');
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', {
    title: '纯测试补齐回归', stage1Passed: true,
  }), 'medium');
  // Fail-closed cases: mixed prod file, protected path, Stage-1 failed, high-risk, or re-review stay high/xhigh
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', {
    title: 'Mixed edit', stage1Passed: true, changedFiles: ['README.md', 'api/src/lib/workOrders.js'],
  }), 'high');
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', {
    title: 'Workflow edit', stage1Passed: true, changedFiles: ['.github/workflows/ci.yml'],
  }), 'high');
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', {
    title: 'Docs failed stage 1', stage1Passed: false, riskTier: 'L1', changedFiles: ['README.md'],
  }), 'high');
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', {
    title: 'Docs omitted stage 1', riskTier: 'L1', changedFiles: ['README.md'],
  }), 'high');
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', {
    title: 'Docs approval gated', stage1Passed: true, riskTier: 'L1', changedFiles: ['README.md'], requiresHumanApproval: true,
  }), 'high');
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', {
    title: 'Nested dot-slash workflow', stage1Passed: true, changedFiles: ['././.github/workflows/README.md'],
  }), 'high');
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', {
    title: 'Absolute path doc', stage1Passed: true, changedFiles: ['/etc/foo.md'],
  }), 'high');
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', {
    title: '纯测试补齐回归', stage1Passed: true, detectedFiles: ['api/src/lib/workOrders.js'],
  }), 'high');
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', {
    title: 'Docs ACL security note', stage1Passed: true, riskTier: 'L1', changedFiles: ['README.md'],
  }), 'xhigh');
  assert.equal(resolveDerivedRoleReasoningEffort('verifier', {
    title: 'Docs re-review', stage1Passed: true, riskTier: 'L1', changedFiles: ['README.md'], verificationAttempts: 1,
  }), 'xhigh');
});

test('direct-chat reply persistence records model-default selectedMode=auto for copilot-cli and dsh (#733)', async (t) => {
  const { handlePostMessage } = require('../src/functions/sessions');
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  for (const adapterType of ['copilot-cli', 'dsh']) {
    const hostId = `host-direct-${adapterType}`;
    const hostToken = `tok-direct-${adapterType}`;
    await store.upsertHost({ hostId, displayName: `Direct ${adapterType}`, adapterType, online: true });
    await store.saveAgentNode({
      agentId: hostId,
      displayName: `Direct ${adapterType}`,
      adapterType,
      enabled: true,
      tokenHash: `sha256:${crypto.createHash('sha256').update(hostToken).digest('hex')}`,
      allowedMembers: ['owner-direct'],
    });
    const session = await store.createSession({
      hostId,
      ownerMemberId: 'owner-direct',
      title: `Direct ${adapterType}`,
      agentType: adapterType,
    });
    const hostHeaders = {
      get: (k) => {
        const low = k.toLowerCase();
        if (low === 'x-hub-host-id') return hostId;
        if (low === 'x-hub-host-token') return hostToken;
        return null;
      },
    };
    const defaultRes = await handlePostMessage({
      params: { sessionId: session.sessionId },
      headers: hostHeaders,
      json: async () => ({
        turnId: `t-default-${adapterType}`,
        role: 'assistant',
        content: 'Default reply',
        turnTelemetry: {
          durationMs: 1200,
          responseEvidence: { source: 'primary-assistant-response', model: 'gemini-4-neon' },
        },
      }),
    });
    assert.equal(defaultRes.status, 201);
    assert.equal(defaultRes.jsonBody.message.reasoningMeta.selectedMode, 'auto');
    assert.equal(defaultRes.jsonBody.message.reasoningMeta.requestedEffort, 'auto');
    assert.equal(defaultRes.jsonBody.message.reasoningMeta.responseEvidence.model, 'gemini-4-neon');

    const pinnedRes = await handlePostMessage({
      params: { sessionId: session.sessionId },
      headers: hostHeaders,
      json: async () => ({
        turnId: `t-pinned-${adapterType}`,
        role: 'assistant',
        content: 'Pinned reply',
        turnTelemetry: {
          durationMs: 1500,
          requestedEffort: 'high',
          configuredEffort: 'high',
        },
      }),
    });
    assert.equal(pinnedRes.status, 201);
    assert.equal(pinnedRes.jsonBody.message.reasoningMeta.selectedMode, undefined);
    assert.equal(pinnedRes.jsonBody.message.reasoningMeta.requestedEffort, 'high');
    assert.equal(pinnedRes.jsonBody.message.reasoningMeta.configuredEffort, 'high');

    const fallbackRes = await handlePostMessage({
      params: { sessionId: session.sessionId },
      headers: hostHeaders,
      json: async () => ({
        turnId: `t-fallback-${adapterType}`,
        role: 'assistant',
        content: 'Fallback reply',
        turnTelemetry: {
          durationMs: 900,
          effortFallback: true,
        },
      }),
    });
    assert.equal(fallbackRes.status, 201);
    assert.equal(fallbackRes.jsonBody.message.reasoningMeta.selectedMode, undefined);
    assert.equal(fallbackRes.jsonBody.message.reasoningMeta.effortFallback, true);
  }
});

test('work-order execution replies preserve responseEvidence, configuredModel, replyNodeAlias, and auto effort for copilot-cli and dsh (#1550)', async (t) => {
  const { handlePostMessage, handleAppendMessage } = require('../src/functions/sessions');
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));

  for (const { adapterType, displayName, telemetry, expectModel } of [
    {
      adapterType: 'copilot-cli',
      displayName: 'Dell 7400 Copilot',
      telemetry: {
        durationMs: 2400,
        requestedEffort: 'xhigh',
        configuredEffort: 'xhigh',
        responseEvidence: { source: 'primary-assistant-response', model: 'gpt-6.3-astra' },
        stepStats: { rootToolCalls: 2, subagentCount: 0, totalSubagentSteps: 0 },
      },
      expectModel: { field: 'responseEvidence', value: { source: 'primary-assistant-response', model: 'gpt-6.3-astra' } },
    },
    {
      adapterType: 'dsh',
      displayName: 'Dell 7400 DSH',
      telemetry: {
        durationMs: 1800,
        configuredModel: 'deepseek-official/deepseek-flash',
        stepStats: { rootToolCalls: 1, subagentCount: 0, totalSubagentSteps: 0 },
      },
      expectModel: { field: 'configuredModel', value: 'deepseek-official/deepseek-flash' },
    },
  ]) {
    const hostId = `host-wo-prov-${adapterType}`;
    const hostToken = `tok-wo-prov-${adapterType}`;
    await store.upsertHost({ hostId, displayName, adapterType, online: true });
    await store.saveAgentNode({
      agentId: hostId,
      displayName,
      adapterType,
      enabled: true,
      tokenHash: `sha256:${crypto.createHash('sha256').update(hostToken).digest('hex')}`,
      allowedMembers: ['owner-wo-prov'],
    });
    const roomId = `sm_room_${adapterType}`;
    const workOrderId = `wo_prov_${adapterType}`;
    const turnId = `t_wo_prov_${adapterType}`;
    const session = await store.createSession({
      hostId,
      ownerMemberId: 'owner-wo-prov',
      title: `[派单] ${displayName}`,
      agentType: adapterType,
      workOrderId,
      workOrderRoomId: roomId,
    });
    await store.createWorkOrder(roomId, {
      workOrderId,
      roomId,
      status: 'running',
      nodes: {
        [hostId]: {
          hostId,
          status: 'running',
          turnId,
          execSessionId: session.sessionId,
          startedAt: new Date().toISOString(),
        },
      },
    });
    const hostHeaders = {
      get: (k) => {
        const low = k.toLowerCase();
        if (low === 'x-hub-host-id') return hostId;
        if (low === 'x-hub-host-token') return hostToken;
        return null;
      },
    };
    const res = await handlePostMessage({
      params: { sessionId: session.sessionId },
      headers: hostHeaders,
      json: async () => ({
        turnId,
        role: 'assistant',
        status: 'completed',
        deliveryState: 'has_result',
        content: 'Work order completed.',
        durationMs: telemetry.durationMs,
        effectiveModel: 'legacy-hint-must-not-be-promoted',
        modelConfirmed: true,
        turnTelemetry: telemetry,
      }),
    });
    assert.equal(res.status, 201);
    const meta = res.jsonBody.message.reasoningMeta;
    assert.ok(meta, `expected reasoningMeta for ${adapterType} work-order execution reply`);
    assert.equal(meta.replyNodeAlias, displayName);
    if (expectModel.field === 'responseEvidence') {
      assert.deepEqual(meta.responseEvidence, expectModel.value);
      assert.equal(meta.requestedEffort, 'xhigh');
      assert.equal(meta.configuredEffort, 'xhigh');
      assert.equal(meta.selectedMode, undefined);
    } else {
      assert.equal(meta.configuredModel, expectModel.value);
      assert.equal(meta.responseEvidence, undefined);
      assert.equal(meta.selectedMode, 'auto');
      assert.equal(meta.requestedEffort, 'auto');
    }
    const stored = await store.listMessages(session.sessionId);
    const saved = stored.find((m) => m.turnId === turnId && m.role === 'assistant');
    assert.equal(saved?.reasoningMeta?.replyNodeAlias, displayName);

    // Ensure non-terminal in_flight wait notices (workOrderWait: true) never fabricate auto effort or provenance
    const waitTurnId = `t_wo_prov_wait_${adapterType}`;
    await store.mutateWorkOrder(roomId, workOrderId, (cur) => ({
      patch: {
        appends: [{
          appendId: `app_wait_${adapterType}`,
          hostId,
          execSessionId: session.sessionId,
          turnId: waitTurnId,
          status: 'running',
        }],
      },
    }));
    const waitRes = await handlePostMessage({
      params: { sessionId: session.sessionId },
      headers: hostHeaders,
      json: async () => ({
        turnId: waitTurnId,
        role: 'assistant',
        deliveryState: 'in_flight',
        content: 'Waiting for background Critic and CI checks.',
        backgroundWait: {
          kind: 'critic',
          ref: `critic_${adapterType}`,
          status: 'in_progress',
          source: { authoritative: true, deliveryBound: true, readOnlyScopeVerified: true },
        },
      }),
    });
    assert.equal(waitRes.status, 201);
    assert.equal(waitRes.jsonBody.message.workOrderWait, true);
    assert.equal(waitRes.jsonBody.message.reasoningMeta, undefined);

    // Ensure failed assistant work-order receipts do not fabricate auto effort or attach responseEvidence/replyNodeAlias
    const failTurnId = `t_wo_prov_fail_${adapterType}`;
    await store.mutateWorkOrder(roomId, workOrderId, (cur) => ({
      patch: {
        appends: [...(cur.appends || []), {
          appendId: `app_fail_${adapterType}`,
          hostId,
          execSessionId: session.sessionId,
          turnId: failTurnId,
          status: 'running',
        }],
      },
    }));
    const failRes = await handlePostMessage({
      params: { sessionId: session.sessionId },
      headers: hostHeaders,
      json: async () => ({
        turnId: failTurnId,
        role: 'assistant',
        status: 'failed',
        deliveryState: 'failed_or_timed_out',
        content: 'Execution failed.',
        durationMs: 700,
        turnTelemetry: {
          durationMs: 700,
          responseEvidence: { source: 'primary-assistant-response', model: 'should-be-stripped-on-fail' },
          stepStats: { rootToolCalls: 1, subagentCount: 0, totalSubagentSteps: 0 },
        },
      }),
    });
    assert.equal(failRes.status, 201);
    assert.deepEqual(failRes.jsonBody.message.reasoningMeta?.stepStats, { rootToolCalls: 1, subagentCount: 0, totalSubagentSteps: 0 });
    assert.equal(failRes.jsonBody.message.reasoningMeta?.selectedMode, undefined);
    assert.equal(failRes.jsonBody.message.reasoningMeta?.requestedEffort, undefined);
    assert.equal(failRes.jsonBody.message.reasoningMeta?.replyNodeAlias, undefined);
    assert.equal(failRes.jsonBody.message.reasoningMeta?.responseEvidence, undefined);

    // Ensure legacy effectiveModel is never promoted to responseEvidence when responseEvidence is absent
    const appendTurnId = `t_wo_prov_noev_${adapterType}`;
    await store.mutateWorkOrder(roomId, workOrderId, (cur) => ({
      patch: {
        appends: [...(cur.appends || []), {
          appendId: `app_noev_${adapterType}`,
          hostId,
          execSessionId: session.sessionId,
          turnId: appendTurnId,
          status: 'running',
        }],
      },
    }));
    const noEvRes = await handlePostMessage({
      params: { sessionId: session.sessionId },
      headers: hostHeaders,
      json: async () => ({
        turnId: appendTurnId,
        role: 'assistant',
        status: 'completed',
        deliveryState: 'has_result',
        content: 'Append reply without responseEvidence.',
        durationMs: 900,
        effectiveModel: 'legacy-hint-must-not-be-promoted',
        modelConfirmed: true,
        turnTelemetry: { durationMs: 900 },
      }),
    });
    assert.equal(noEvRes.status, 201);
    assert.equal(noEvRes.jsonBody.message.reasoningMeta?.replyNodeAlias, displayName);
    assert.equal(noEvRes.jsonBody.message.reasoningMeta?.responseEvidence, undefined);
    assert.equal(noEvRes.jsonBody.message.reasoningMeta?.configuredModel, undefined);

    // Ensure synthetic orphanRecovery still omits provenance on work-order execution sessions
    const orphanTurnId = `t_wo_prov_orphan_${adapterType}`;
    await store.mutateWorkOrder(roomId, workOrderId, (cur) => ({
      patch: {
        appends: [...(cur.appends || []), {
          appendId: `app_orphan_${adapterType}`,
          hostId,
          execSessionId: session.sessionId,
          turnId: orphanTurnId,
          status: 'running',
        }],
      },
    }));
    const orphanRes = await handleAppendMessage({
      params: { sessionId: session.sessionId },
      headers: hostHeaders,
      json: async () => ({
        turnId: orphanTurnId,
        role: 'assistant',
        status: 'completed',
        deliveryState: 'has_result',
        content: 'Orphan recovery receipt.',
        durationMs: 500,
        turnTelemetry: {
          durationMs: 500,
          responseEvidence: { source: 'primary-assistant-response', model: 'should-be-stripped' },
          stepStats: { rootToolCalls: 1, subagentCount: 0, totalSubagentSteps: 0 },
        },
      }),
    }, { orphanedAt: Date.now() });
    assert.equal(orphanRes.status, 201);
    assert.equal(orphanRes.jsonBody.message.reasoningMeta, undefined);
  }

  // Non-vacuous regression for !orphanRecovery guard: leasedSuperMaster orphan recovery persists reasoningMeta
  // via attachReplyReasoningMeta/buildMessageReasoningMeta while stripping responseEvidence and replyNodeAlias.
  const smHostId = 'host-wo-prov-sm';
  const smHostToken = 'tok-wo-prov-sm';
  await store.upsertHost({ hostId: smHostId, displayName: 'SM Orphan Host', adapterType: 'copilot-cli', online: true });
  await store.saveAgentNode({
    agentId: smHostId,
    displayName: 'SM Orphan Host',
    adapterType: 'copilot-cli',
    enabled: true,
    tokenHash: `sha256:${crypto.createHash('sha256').update(smHostToken).digest('hex')}`,
    allowedMembers: ['owner-wo-prov'],
  });
  const smOrphanTurnId = 't_sm_orphan_guard';
  const smSession = await store.createSession({
    hostId: smHostId,
    ownerMemberId: 'owner-wo-prov',
    title: 'SM Orphan Provenance Guard',
    agentType: 'copilot-cli',
    isSuperMaster: true,
  });
  await store.updateSession(smSession.sessionId, {
    superMasterActiveTurns: { [smOrphanTurnId]: { hostId: smHostId, sourceMessageId: 'm_src_orphan' } },
    queueActiveTurns: { [smOrphanTurnId]: { hostId: smHostId, deliveredAt: new Date().toISOString() } },
  });
  const smOrphanRes = await handleAppendMessage({
    params: { sessionId: smSession.sessionId },
    headers: {
      get: (k) => (k.toLowerCase() === 'x-hub-host-id' ? smHostId : k.toLowerCase() === 'x-hub-host-token' ? smHostToken : null),
    },
    json: async () => ({
      turnId: smOrphanTurnId,
      role: 'assistant',
      content: 'Super Master orphan recovery receipt.',
      durationMs: 500,
      turnTelemetry: {
        durationMs: 500,
        responseEvidence: { source: 'primary-assistant-response', model: 'should-be-stripped-on-orphan' },
        stepStats: { rootToolCalls: 1, subagentCount: 0, totalSubagentSteps: 0 },
      },
    }),
  }, { orphanedAt: Date.now() });
  assert.equal(smOrphanRes.status, 201);
  assert.deepEqual(smOrphanRes.jsonBody.message.reasoningMeta?.stepStats, { rootToolCalls: 1, subagentCount: 0, totalSubagentSteps: 0 });
  assert.equal(smOrphanRes.jsonBody.message.reasoningMeta?.replyNodeAlias, undefined);
  assert.equal(smOrphanRes.jsonBody.message.reasoningMeta?.responseEvidence, undefined);

  // Ensure group rooms still strip responseEvidence and replyNodeAlias (non-vacuous: stepStats proves reasoningMeta persisted)
  const roomHostId = 'host-wo-prov-room';
  const roomHostToken = 'tok-wo-prov-room';
  await store.upsertHost({ hostId: roomHostId, displayName: 'Room Host', adapterType: 'copilot-cli', online: true });
  await store.saveAgentNode({
    agentId: roomHostId,
    displayName: 'Room Host',
    adapterType: 'copilot-cli',
    enabled: true,
    tokenHash: `sha256:${crypto.createHash('sha256').update(roomHostToken).digest('hex')}`,
    allowedMembers: ['owner-wo-prov'],
  });
  const roomSession = await store.createSession({
    hostId: roomHostId,
    ownerMemberId: 'owner-wo-prov',
    title: 'Room Provenance Guard',
    kind: 'room',
    participants: [roomHostId],
  });
  const roomRes = await handlePostMessage({
    params: { sessionId: roomSession.sessionId },
    headers: {
      get: (k) => (k.toLowerCase() === 'x-hub-host-id' ? roomHostId : k.toLowerCase() === 'x-hub-host-token' ? roomHostToken : null),
    },
    json: async () => ({
      turnId: 't_room_guard',
      role: 'assistant',
      content: 'Room reply.',
      durationMs: 600,
      turnTelemetry: {
        durationMs: 600,
        responseEvidence: { source: 'primary-assistant-response', model: 'should-be-stripped-in-room' },
        stepStats: { rootToolCalls: 1, subagentCount: 0, totalSubagentSteps: 0 },
      },
    }),
  });
  assert.equal(roomRes.status, 201);
  assert.deepEqual(roomRes.jsonBody.message.reasoningMeta?.stepStats, { rootToolCalls: 1, subagentCount: 0, totalSubagentSteps: 0 });
  assert.equal(roomRes.jsonBody.message.reasoningMeta?.replyNodeAlias, undefined);
  assert.equal(roomRes.jsonBody.message.reasoningMeta?.responseEvidence, undefined);
});

test('sanitizeStepStats, buildMessageReasoningMeta, and attachReplyReasoningMeta persist bounded stepStats and subagentToolBreakdown (#762)', () => {
  assert.equal(sanitizeStepStats(null), null);
  assert.equal(sanitizeStepStats({ rootToolCalls: 0, subagentCount: 0, subagentStepsByRole: { critic: 0 } }), null);

  const sanitized = sanitizeStepStats({
    rootToolCalls: 12,
    subagentCount: 3,
    totalSubagentSteps: 45,
    maxSubagentSteps: 22,
    maxCriticSubagentSteps: 18,
    criticRounds: 2,
    leaseRenewals: 4,
    budgetRenewals: 1,
    containedSubagents: 1,
    maxZeroProgressWindows: 2,
    nonConvergingStreaks: 1,
    checkpointsEmitted: 3,
    unknownKey: 99,
    subagentStepsByRole: { critic: 18, explore: 12, implementation: 15, general: 0, rogue: 99 },
  });
  assert.deepEqual(sanitized, {
    rootToolCalls: 12,
    subagentCount: 3,
    totalSubagentSteps: 45,
    maxSubagentSteps: 22,
    maxCriticSubagentSteps: 18,
    criticRounds: 2,
    leaseRenewals: 4,
    budgetRenewals: 1,
    containedSubagents: 1,
    maxZeroProgressWindows: 2,
    nonConvergingStreaks: 1,
    checkpointsEmitted: 3,
    subagentStepsByRole: { critic: 18, explore: 12, implementation: 15 },
  });
  assert.equal(sanitizeStepStats({ rootToolCalls: -1, subagentCount: 100001, totalSubagentSteps: 1.5 }), null);

  const meta = buildMessageReasoningMeta({
    routing: {
      policyMode: 'adaptive',
      selectedMode: 'adaptive',
      isOneTurnOverride: false,
      classifiedTier: 'xhigh',
      classifierReason: 'architecture_or_refactor',
      requestedEffort: 'xhigh',
    },
    turnTelemetry: {
      ttftMs: 1200,
      durationMs: 42000,
      prepareMs: 100,
      clientStartMs: 200,
      sessionOpenMs: 300,
      persistMs: 50,
      requestedAgentMode: 'autopilot',
      effectiveAgentMode: 'autopilot',
      agentModeFallback: true,
      delegatedMaxEffort: 'xhigh',
      stepStats: sanitized,
      subagentToolBreakdown: [{ tool: 'grep', calls: 9, failures: { timeout: 1 } }],
      subagentToolBreakdownTruncated: true,
    },
  });
  assert.deepEqual(meta.stepStats, sanitized);
  assert.deepEqual(meta.subagentToolBreakdown, [{ tool: 'grep', calls: 9, failures: { timeout: 1 } }]);
  assert.equal(meta.subagentToolBreakdownTruncated, true);

  const entryStepOnly = { role: 'assistant', content: 'done' };
  attachReplyReasoningMeta(entryStepOnly, {
    session: { isSuperMaster: false },
    hostAuth: { hostId: 'h1' },
    sessionId: 's1',
    turnTelemetry: { stepStats: { rootToolCalls: 4, subagentCount: 1, totalSubagentSteps: 6 } },
    fallbackDurationMs: 500,
    allowResponseEvidence: false,
    leasedSuperMaster: false,
    routing: null,
  });
  assert.deepEqual(entryStepOnly.reasoningMeta.stepStats, { rootToolCalls: 4, subagentCount: 1, totalSubagentSteps: 6 });

  const entrySubagentToolsOnly = { role: 'assistant', content: 'done' };
  attachReplyReasoningMeta(entrySubagentToolsOnly, {
    session: { isSuperMaster: false },
    hostAuth: { hostId: 'h1' },
    sessionId: 's1',
    turnTelemetry: { subagentToolBreakdown: [{ tool: 'view', calls: 3 }] },
    fallbackDurationMs: 500,
    allowResponseEvidence: false,
    leasedSuperMaster: false,
    routing: null,
  });
  assert.deepEqual(entrySubagentToolsOnly.reasoningMeta.subagentToolBreakdown, [{ tool: 'view', calls: 3 }]);
});

test('chatPreferences contextTier parses, persists, and resolves for copilot-cli vs non-copilot hosts (#804)', () => {
  const {
    parseChatPreferenceEdits,
    applyChatPreferenceEdits,
    resolveSessionContextTier,
  } = require('../src/lib/chatPreferences');

  const edits = parseChatPreferenceEdits({
    contextTier: { expectedRevision: 0, value: { mode: 'long_context' } },
  });
  assert.ok(edits);
  const saved = applyChatPreferenceEdits(undefined, edits);
  assert.deepEqual(saved.contextTier, { revision: 1, value: { mode: 'long_context' } });

  const resetEdits = parseChatPreferenceEdits({
    contextTier: { expectedRevision: 1, value: null },
  });
  assert.ok(resetEdits);
  assert.deepEqual(applyChatPreferenceEdits(saved, resetEdits).contextTier, { revision: 2, value: null });

  assert.equal(parseChatPreferenceEdits({
    contextTier: { expectedRevision: 0, value: { mode: '2M' } },
  }), null);
  assert.equal(parseChatPreferenceEdits({
    contextTier: { expectedRevision: 0, value: { mode: 'long_context', extra: true } },
  }), null);

  const session = { agentType: 'copilot-cli', chatPreferences: saved };
  assert.deepEqual(resolveSessionContextTier({ session, hostAdapterType: 'copilot-cli' }), {
    ok: true,
    contextTier: 'long_context',
  });
  assert.deepEqual(resolveSessionContextTier({ session, hostAdapterType: 'dsh' }), {
    ok: true,
    contextTier: '',
  });
  const unsupported = resolveSessionContextTier({
    session,
    hostAdapterType: 'dsh',
    bodyContextTier: 'long_context',
  });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.code, 'CONTEXT_TIER_UNSUPPORTED');
  const invalid = resolveSessionContextTier({
    session,
    hostAdapterType: 'copilot-cli',
    bodyContextTier: 'ultra',
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'INVALID_CONTEXT_TIER');
});

test('Pure Relay turns and sessionQueue validate and persist contextTier (#804)', async (t) => {
  const { resolveQueuedContextTier } = require('../src/lib/chatPreferences');
  const store = new MemoryStore();
  resetStoreForTest(store);
  const dispatched = [];
  const prevFetch = globalThis.fetch;
  const prevConn = process.env.WEB_PUBSUB_CONNECTION_STRING;
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://test.webpubsub.azure.com;AccessKey=test-key;Version=1.0;';
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('webpubsub.azure.com')) {
      dispatched.push({ url: String(url), message: init.body ? JSON.parse(init.body) : null });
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
  await store.upsertHost({ hostId: 'h-relay-ctx', displayName: 'Relay Copilot', adapterType: 'copilot-cli', online: true });
  await store.upsertHost({ hostId: 'h-dsh-ctx', displayName: 'Relay DSH', adapterType: 'dsh', online: true });
  const relaySession = await store.createSession({
    hostId: 'h-relay-ctx',
    ownerMemberId: member.memberId,
    title: 'Relay Long Context',
    agentType: 'copilot-cli',
    relayOnly: true,
    chatPreferences: { contextTier: { revision: 1, value: { mode: 'long_context' } } },
  });
  const dshSession = await store.createSession({
    hostId: 'h-dsh-ctx',
    ownerMemberId: member.memberId,
    title: 'DSH Session',
    agentType: 'dsh',
    relayOnly: true,
  });
  const makeReq = (sessionId, body) => ({
    params: { sessionId },
    headers: { get: (k) => (k.toLowerCase() === 'cookie' ? cookie : null) },
    json: async () => body,
  });

  const resOk = await handleSubmitTurn(makeReq(relaySession.sessionId, { prompt: 'hello relay' }));
  assert.equal(resOk.status, 202);
  const startEnv1 = dispatched.find((d) => d.message?.type === 'turn.start')?.message;
  assert.equal(startEnv1?.payload?.contextTier, 'long_context');

  dispatched.length = 0;
  const resSteer = await handleSubmitTurn(makeReq(relaySession.sessionId, { prompt: 'steer relay', deliveryMode: 'steer', contextTier: 'default' }));
  assert.equal(resSteer.status, 202);
  const startEnv2 = dispatched.find((d) => d.message?.type === 'turn.start')?.message;
  assert.equal(startEnv2?.payload?.contextTier, 'default');

  const resBad = await handleSubmitTurn(makeReq(dshSession.sessionId, { prompt: 'bad', contextTier: 'long_context' }));
  assert.equal(resBad.status, 400);

  assert.deepEqual(await resolveQueuedContextTier(store, relaySession, undefined), { ok: true, contextTier: '' });
  assert.deepEqual(await resolveQueuedContextTier(store, relaySession, 'long_context'), { ok: true, contextTier: 'long_context' });
  assert.deepEqual(await resolveQueuedContextTier(store, relaySession, 'default'), { ok: true, contextTier: 'default' });
  assert.equal((await resolveQueuedContextTier(store, dshSession, 'long_context')).ok, false);
  assert.equal((await resolveQueuedContextTier(store, relaySession, 'invalid')).ok, false);
});

test('chatPreferences accepts reasoningEffort=none for dsh and copilot-cli direct chats without altering Super Master policy (#1039)', () => {
  const {
    DIRECT_CHAT_REASONING_EFFORTS,
    parseChatPreferenceEdits,
    applyChatPreferenceEdits,
    resolveDirectChatReasoning,
  } = require('../src/lib/chatPreferences');

  assert.equal(DIRECT_CHAT_REASONING_EFFORTS.includes('none'), true);

  const edits = parseChatPreferenceEdits({
    reasoning: { expectedRevision: 0, value: { mode: 'pinned', effort: 'none' } },
  });
  assert.ok(edits);
  const saved = applyChatPreferenceEdits(undefined, edits);
  assert.deepEqual(saved.reasoning, { revision: 1, value: { mode: 'pinned', effort: 'none' } });

  for (const adapterType of ['dsh', 'copilot-cli']) {
    const pinnedSession = { agentType: adapterType, chatPreferences: saved };
    assert.deepEqual(
      resolveDirectChatReasoning({ session: pinnedSession, hostAdapterType: adapterType }),
      { ok: true, reasoningEffort: 'none', isOneTurnOverride: false, selectedMode: 'none' },
    );
    assert.deepEqual(
      resolveDirectChatReasoning({
        session: { agentType: adapterType },
        hostAdapterType: adapterType,
        bodyReasoningEffort: 'none',
      }),
      { ok: true, reasoningEffort: 'none', isOneTurnOverride: true, selectedMode: 'none' },
    );
  }

  // Unsupported runtime still rejects explicit 'none' fail-closed and ignores pinned 'none'
  const unsupportedOverride = resolveDirectChatReasoning({
    session: { agentType: 'legacy' },
    hostAdapterType: 'legacy',
    bodyReasoningEffort: 'none',
  });
  assert.equal(unsupportedOverride.ok, false);
  assert.equal(unsupportedOverride.code, 'REASONING_EFFORT_UNSUPPORTED');
  assert.deepEqual(
    resolveDirectChatReasoning({ session: { agentType: 'legacy', chatPreferences: saved }, hostAdapterType: 'legacy' }),
    { ok: true, reasoningEffort: '', isOneTurnOverride: false, selectedMode: '' },
  );

  // Super Master reasoning policy remains strictly unchanged (does not accept 'none')
  assert.equal(validateSuperMasterPolicyInput({ reasoningEffort: 'none' }).ok, false);

  // Cloud-persisted direct-chat telemetry preserves 'none' for reply provenance
  const entryNone = { role: 'assistant', content: 'fast reply' };
  attachReplyReasoningMeta(entryNone, {
    session: { isSuperMaster: false, agentType: 'dsh' },
    hostAuth: { hostId: 'h-dsh', adapterType: 'dsh', agentNode: { displayName: 'Work DSH' } },
    sessionId: 's-direct-none',
    turnTelemetry: {
      durationMs: 120,
      requestedEffort: 'none',
      configuredEffort: 'none',
      configuredModel: 'deepseek-official/deepseek-flash',
      effortFallback: false,
      responseEvidence: { source: 'primary-assistant-response', model: 'deepseek-official/deepseek-flash', effort: 'none' },
    },
    fallbackDurationMs: 120,
    allowResponseEvidence: true,
    leasedSuperMaster: false,
    routing: null,
  });
  assert.equal(entryNone.reasoningMeta.requestedEffort, 'none');
  assert.equal(entryNone.reasoningMeta.configuredEffort, 'none');
  assert.equal(entryNone.reasoningMeta.responseEvidence.effort, 'none');
});

