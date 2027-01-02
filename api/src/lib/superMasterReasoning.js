'use strict';

const { createHash } = require('node:crypto');
const { sanitizeToolExecutionTelemetry } = require('./toolTelemetry');

const SUPER_MASTER_REASONING_EFFORTS = Object.freeze(['adaptive', 'auto', 'low', 'medium', 'high', 'xhigh', 'max']);
const DEFAULT_SUPER_MASTER_REASONING_EFFORT = 'high';
const CONCRETE_REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

// API deployment does not include adapters/shared/reasoningFallback.mjs; parity tested together.
const MODEL_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const effortKey = value => typeof value === 'string' ? value.trim().toLowerCase() : '';

function supportedLevels(supportedEfforts) {
  if (!Array.isArray(supportedEfforts)) return [];
  const levels = supportedEfforts.map(effortKey);
  return MODEL_EFFORTS.filter(level => levels.includes(level));
}

function modelMinReasoningEffort(modelId, { supportedEfforts } = {}) {
  const [minimum] = supportedLevels(supportedEfforts);
  if (minimum) return minimum;
  const name = effortKey(modelId).split('/').pop();
  return /^(?:gemini-(?:4-(?:neon|carbon)|3|2\.5-pro)|claude-(?:opus|sonnet)-4|gpt-[56]|o[134])\b/.test(name)
    ? 'low' : 'none';
}

function normalizeReasoningEffortForModel(modelId, requestedEffort, options = {}) {
  const requested = effortKey(requestedEffort);
  const levels = supportedLevels(options.supportedEfforts);
  const minEffort = levels[0] || modelMinReasoningEffort(modelId);
  const rank = MODEL_EFFORTS.indexOf(requested);
  if (rank < 0) return { effort: '', mapped: false, minEffort };
  let effort = requested;
  if (requested === 'none') effort = minEffort;
  else if (levels.length && !levels.includes(requested)) {
    effort = levels.findLast(level => MODEL_EFFORTS.indexOf(level) <= rank) || minEffort;
  }
  return { effort, mapped: effort !== requested, minEffort };
}

const EFFORT_RANK = Object.freeze({
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
});

const XHIGH_TRIAGE_RE = /(?:连续失败|驳回|熔断|分诊|bounded\s*pivot|critic[\s\S]{0,24}(?:block|reject)|circuit\s*breaker|lead\s*triage)/i;
const XHIGH_ARCH_RE = /(?:架构设计|系统架构|核心重构|重构|调度底座|核心底座|architecture|architectural|refactor|redesign|core\s+scheduler)/i;
const XHIGH_SECURITY_RE = /(?:安全|acl\b|隐私|权限|门禁|认证|鉴权|脱敏|oauth|secret|token|security|privacy|permission|authz|authn|guardrail|rbac)/i;
const XHIGH_DEPLOY_RE = /(?:生产部署|发版|上线|发布|迁移|切仓|回滚|deploy(?:ment)?|release|migration|cutover|rollback|production)/i;
const XHIGH_MULTI_PR_RE = /(?:多\s*pr|并行拆单|拆分.{0,8}pr|拆成.{0,8}pr|parallel\s+pr|multi[- ]?pr)/i;
const XHIGH_ROOT_CAUSE_RE = /(?:根因|定因|死锁|竞态|超时架构|root\s*cause|deadlock|race\s+condition|timeout\s+diagnos)/i;

const HIGH_WORK_ORDER_RE = /(?:验收|工单.{0,12}(?:结论|汇总|状态)|回执|综合.{0,8}结论|work\s*order|verif(?:y|ication)|acceptance\s*criteria)/i;
const HIGH_ANALYSIS_RE = /(?:对比|比较|排查|报错|异常|派单|拆解|方案|审查|代码评审|review|diff\b|pr\s*#?\d+|bug\b|error\b|stack\s*trace|traceback|compare|troubleshoot|dispatch)/i;

const QUICK_ACK_RE = /^(?:好|好的|收到|确认|谢谢|多谢|行|可以|继续|嗯|明白了|了解|取消|ok|okay|yes|no|thanks|thx|lgtm|cancel|continue)[!！。.,，\s]*$/i;

const PURE_DOCS_TWEAK_RE = /(?:纯文档|仅文档|文档微调|文案微调|改错别字|错别字|typo|copy\s*tweak|docs?\s*only|readme\s*only)/i;
const NON_DOC_WORK_RE = /(?:代码|接口|api\b|函数|测试|test\b|重构|架构|安全|acl\b|认证|权限|部署|发布|deploy|migration|scheduler|runner|bridge)/i;
const PURE_TESTS_ONLY_RE = /(?:纯测试|仅测试|仅补单测|补单测|tests?\s*[- ]?only|only\s+tests?|unit\s+tests?\s+only)/i;
const NON_TEST_PROD_WORK_RE = /(?:api\/src|web\/app|adapters\/[^/\s]+\/src|生产代码|业务逻辑|接口|重构|架构|安全|acl\b|认证|权限|部署|发布|deploy|migration|scheduler|runner|bridge)/i;

const ASK_MEDIUM_RE = /(?:代码|源码|分析|日志|根因|报错|排查|异常|堆栈|对比|比对|跨仓|方案|核查|审查|diff\b|commit|pr\s*#?\d+|error|log\b|stack|root\s*cause|compare|review|diagnos|investigat)/i;

const CORRECTION_RE = /(?:不对|错了|重新|重来|不是这个|漏了|没修好|不对劲|再试|没解决|搞错了|返工|wrong|redo|retry|fix\s+again|missed|incorrect|not\s+what\s+i|try\s+again)/i;

const INTERACTIVE_PROFILE = 'super_master_interactive';
const NATIVE_AGENT_MODES = new Set(['interactive', 'plan', 'autopilot']);
const HANDOFF_OUTCOMES = new Set(['none', 'registered', 'unconfirmed', 'partial', 'closed']);
const CLASSIFIER_REASONS = new Set([
  'failure_or_critic_triage', 'security_or_acl_gate', 'deploy_or_migration', 'architecture_or_refactor',
  'multi_pr_orchestration', 'root_cause_diagnosis', 'has_attachments', 'work_order_synthesis', 'analysis_or_review',
  'long_history_context', 'multi_part_or_long_prompt', 'routine_low', 'quick_ack', 'status_lookup',
]);

const LOW_ROUTINE_RE = /(?:巡检|patrol|简报|日报|周报|汇总|摘要|summary|digest|typo|拼写|格式微调|lint\s*fix)/i;

function normalizeConcreteEffort(raw) {
  const val = String(raw || '').trim().toLowerCase();
  return CONCRETE_REASONING_EFFORTS.includes(val) ? val : '';
}

const PRESERVE_GATES_ZH = /^(?:保持|保留|维持|沿用|遵守|通过|不(?:得|要)?(?:降低|放宽|弱化|绕过|跳过))\s*(?:现有|既有|原有|所有|全部)?\s*(?:安全|质量|审批|交付|合并|验收|本地|CI)?\s*(?:门禁|护栏)(?:\s*不变|\s*不降级)?$/i;
const PRESERVE_GATES_EN = /^(?:keep|retain|preserve|maintain|respect|do not (?:weaken|bypass|skip))\s+(?:(?:all|the|existing|current|security|quality|CI|approval|merge)\s+){0,5}(?:gates?|guardrails?)(?:\s+(?:unchanged|intact))?$/i;
const NO_ROLLOUT = /^(?:(?:no|do not)\s+(?:deployment|deploy|release)|(?:无需|禁止|不得)(?:生产部署|发布|上线))$/i;

// Match complete reminders, never substrings in requirements such as "allow merging without passing gates".
function taskScope(text) {
  return text
    .replace(/^[ \t]*(?:[-*][ \t]+)?`?node[ \t]+scripts[\\/]verify-repo-guardrails\.mjs`?[ \t]*$/gim, ' ')
    .replace(/^[ \t#*-]*(?:交付|验收|合并)门禁[ \t]*[:：]/gim, ' ')
    .replace(/(\b(?:ci|checks?|api-unit)\b[ `,，:：]+)adapters-guardrails\b/gi, '$1')
    .replace(/[^.。!?！？,，;；:：\r\n]+/g, (part) => {
      const clause = part.trim().replace(/^[-*]\s+/, '').replace(/\s+/g, ' ');
      return PRESERVE_GATES_ZH.test(clause) || PRESERVE_GATES_EN.test(clause) || NO_ROLLOUT.test(clause) ? ' ' : part;
    });
}

function normalizeSuperMasterEffort(raw) {
  const val = String(raw || '').trim().toLowerCase();
  return SUPER_MASTER_REASONING_EFFORTS.includes(val) ? val : '';
}

function maxReasoningEffort(a, b) {
  const ea = normalizeConcreteEffort(a);
  const eb = normalizeConcreteEffort(b);
  if (!ea) return eb;
  if (!eb) return ea;
  return EFFORT_RANK[ea] >= EFFORT_RANK[eb] ? ea : eb;
}

function minReasoningEffort(a, b) {
  const ea = normalizeConcreteEffort(a);
  const eb = normalizeConcreteEffort(b);
  if (!ea) return eb;
  if (!eb) return ea;
  return EFFORT_RANK[ea] <= EFFORT_RANK[eb] ? ea : eb;
}

function classifySuperMasterTurnEffort(input = {}) {
  const text = taskScope(String(input.prompt || '')).trim();
  const attachments = Array.isArray(input.attachments) ? input.attachments : [];
  const historyCount = Math.max(0, Number(input.historyCount) || 0);
  const recentMessages = Array.isArray(input.recentMessages) ? input.recentMessages : [];
  const recentWorkOrderEfforts = Array.isArray(input.recentWorkOrderEfforts) ? input.recentWorkOrderEfforts : [];

  if (
    input.hasConsecutiveFailures
    || input.hasCriticRejection
    || input.hasCircuitBreaker
    || XHIGH_TRIAGE_RE.test(text)
  ) {
    return { classifiedTier: 'xhigh', classifierReason: 'failure_or_critic_triage' };
  }
  if (XHIGH_SECURITY_RE.test(text)) {
    return { classifiedTier: 'xhigh', classifierReason: 'security_or_acl_gate' };
  }
  if (XHIGH_DEPLOY_RE.test(text)) {
    return { classifiedTier: 'xhigh', classifierReason: 'deploy_or_migration' };
  }
  if (XHIGH_ARCH_RE.test(text)) {
    return { classifiedTier: 'xhigh', classifierReason: 'architecture_or_refactor' };
  }
  if (XHIGH_MULTI_PR_RE.test(text)) {
    return { classifiedTier: 'xhigh', classifierReason: 'multi_pr_orchestration' };
  }
  if (XHIGH_ROOT_CAUSE_RE.test(text)) {
    return { classifiedTier: 'xhigh', classifierReason: 'root_cause_diagnosis' };
  }

  if (attachments.length > 0) {
    return { classifiedTier: 'high', classifierReason: 'has_attachments' };
  }
  if (
    input.hasWorkOrderContext
    || recentWorkOrderEfforts.some((e) => e === 'high' || e === 'xhigh')
    || HIGH_WORK_ORDER_RE.test(text)
  ) {
    return { classifiedTier: 'high', classifierReason: 'work_order_synthesis' };
  }
  if (HIGH_ANALYSIS_RE.test(text)) {
    return { classifiedTier: 'high', classifierReason: 'analysis_or_review' };
  }
  const isLongPrompt = text.length >= 120;
  const isQuickAck = !isLongPrompt && QUICK_ACK_RE.test(text);
  if (!isQuickAck && (historyCount >= 12 || recentMessages.length >= 12)) {
    return { classifiedTier: 'high', classifierReason: 'long_history_context' };
  }
  const questionBreaks = (text.match(/[?？]/g) || []).length;
  const listItems = (text.match(/(?:^|\n)\s*(?:\d+[.)、]|[-*•])\s+/g) || []).length;
  if (isLongPrompt || questionBreaks >= 2 || listItems >= 2) {
    return { classifiedTier: 'high', classifierReason: 'multi_part_or_long_prompt' };
  }

  if (isQuickAck) {
    return { classifiedTier: 'low', classifierReason: 'quick_ack' };
  }
  if (LOW_ROUTINE_RE.test(text)) {
    return { classifiedTier: 'low', classifierReason: 'routine_low' };
  }
  return { classifiedTier: 'low', classifierReason: 'status_lookup' };
}

function resolveSuperMasterTurnReasoning({
  policyEffort = DEFAULT_SUPER_MASTER_REASONING_EFFORT,
  turnOverrideEffort = '',
  ...classifierInput
} = {}) {
  const policyMode = normalizeSuperMasterEffort(policyEffort) || DEFAULT_SUPER_MASTER_REASONING_EFFORT;
  const normalizedOverride = normalizeSuperMasterEffort(turnOverrideEffort);
  const isOneTurnOverride = Boolean(normalizedOverride);
  const selectedMode = isOneTurnOverride ? normalizedOverride : policyMode;

  // Always run Shadow classification synchronously (< 2ms, zero model cost)
  const { classifiedTier, classifierReason } = classifySuperMasterTurnEffort(classifierInput);

  let requestedEffort = '';
  if (selectedMode === 'adaptive') {
    requestedEffort = classifiedTier; // Guaranteed >= 'medium'
  } else if (selectedMode === 'auto') {
    requestedEffort = '';
  } else {
    requestedEffort = selectedMode; // Strictly obey manual lock
  }

  return {
    policyMode,
    selectedMode,
    isOneTurnOverride,
    classifiedTier,
    classifierReason,
    requestedEffort,
  };
}

function hasHighRiskWorkOrderSignals(text, context = {}) {
  if (Number(context.boundedPivotCount || 0) > 0) return true;
  if (context.isContinuation === true || context.isRework === true) return true;
  if (context.taskType === 'refactor' || context.riskTier === 'L3') return true;
  if (XHIGH_SECURITY_RE.test(text) || XHIGH_DEPLOY_RE.test(text) || XHIGH_ARCH_RE.test(text)) return true;
  return false;
}

function isL1DocOrTestPath(rawPath) {
  const norm = String(rawPath || '').trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
  if (!norm || norm.startsWith('/') || /^[a-z]:/i.test(norm) || norm.includes('..')
    || norm.startsWith('.github/workflows/') || norm === 'config/human-approval-paths.json') {
    return false;
  }
  if (/\.md$/i.test(norm)) return true;
  if (/^docs\//i.test(norm) && !/\.(?:[cm]?[jt]sx?|sh|ps1|bat|cmd|py|rb|go|rs|yml|yaml|json)$/i.test(norm)) return true;
  if (/^web\/[^/]+\.test\.[cm]?js$/i.test(norm)) return true;
  if (/^(?:(?:api|scripts)\/test|adapters\/[^/]+\/test)\//i.test(norm)) return true;
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(norm)) return true;
  return false;
}

function isL1DocsOrTestsOnly(combinedText, context = {}) {
  if (context.stage1Passed !== true) return false;
  if (context.requiresHumanApproval === true || context.pendingHumanApproval === true) return false;
  if (hasHighRiskWorkOrderSignals(combinedText, context)) return false;
  const tier = String(context.riskTier || '').trim().toUpperCase();
  if (tier && tier !== 'L1') return false;
  const changedFiles = Array.isArray(context.changedFiles)
    ? context.changedFiles.map((f) => String(f || '').trim()).filter(Boolean)
    : [];
  if (changedFiles.length > 0) return changedFiles.every(isL1DocOrTestPath);
  const detectedFiles = Array.isArray(context.detectedFiles)
    ? context.detectedFiles.map((f) => String(f || '').trim()).filter(Boolean)
    : [];
  if (detectedFiles.some((file) => !isL1DocOrTestPath(file))) return false;
  if (tier === 'L1') return true;
  const isPureDocs = context.pureDocsTweak === true
    || (PURE_DOCS_TWEAK_RE.test(combinedText) && !NON_DOC_WORK_RE.test(combinedText));
  const isPureTests = context.pureTestsOnly === true
    || (PURE_TESTS_ONLY_RE.test(combinedText) && !NON_TEST_PROD_WORK_RE.test(combinedText));
  return isPureDocs || isPureTests;
}

function resolveDerivedRoleReasoningEffort(role, context = {}) {
  const normalizedRole = String(role || '').trim().toLowerCase();
  const requested = normalizeConcreteEffort(context.requestedEffort);
  const taskText = [
    context.title || '',
    context.prompt || '',
    context.question || '',
    context.purpose || '',
    ...(Array.isArray(context.acceptanceCriteria) ? context.acceptanceCriteria : []),
  ].filter(Boolean).join('\n');
  const combinedText = normalizedRole === 'dispatch_task' || normalizedRole === 'verifier'
    ? taskScope(taskText) : taskText;

  if (normalizedRole === 'dispatch_task') {
    const taskType = String(context.taskType || 'implementation').trim().toLowerCase();
    let floor = 'high';
    if (hasHighRiskWorkOrderSignals(combinedText, context)) {
      floor = 'xhigh';
    } else if (['implementation', 'research', 'review'].includes(taskType)) {
      const isPureDocs = context.pureDocsTweak === true
        || (PURE_DOCS_TWEAK_RE.test(combinedText) && !NON_DOC_WORK_RE.test(combinedText));
      floor = isPureDocs ? 'medium' : 'high';
    } else {
      floor = 'medium';
    }
    return maxReasoningEffort(requested, floor);
  }

  if (normalizedRole === 'verifier') {
    const reReview = Number(context.verificationAttempts || 0) >= 1;
    if (reReview || hasHighRiskWorkOrderSignals(combinedText, context)) {
      return maxReasoningEffort(requested, 'xhigh');
    }
    if (isL1DocsOrTestsOnly(combinedText, context)) {
      return minReasoningEffort(requested || 'medium', 'medium');
    }
    const floor = 'high';
    return maxReasoningEffort(requested, floor);
  }

  if (normalizedRole === 'lead_triage') {
    return maxReasoningEffort(requested, 'high');
  }

  if (normalizedRole === 'ask_agents') {
    if (requested) return requested;
    return ASK_MEDIUM_RE.test(combinedText) ? 'medium' : 'low';
  }

  return requested || 'high';
}

function boundedInt(value, max = 86400000) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > max) return null;
  return Math.round(n);
}

function sanitizeReplyModel(value) {
  const model = typeof value === 'string' ? value.trim() : '';
  return /^[\w./:@+-]{1,80}$/.test(model) && model.toLowerCase() !== 'auto' ? model : '';
}

const normalizeTelemetryEffort = value => MODEL_EFFORTS.includes(effortKey(value)) ? effortKey(value) : '';
const normalizeTelemetryRequestedEffort = value => normalizeTelemetryEffort(value) || normalizeSuperMasterEffort(value);

// Routing telemetry includes applied settings; only responseEvidence proves a response tier.
function resolveTelemetryReasoningEffort(tel, meta = {}, fallback = '') {
  const reported = [sanitizeResponseEvidence(tel.responseEvidence)?.effort, sanitizeResponseEvidence(meta.responseEvidence)?.effort,
    tel.effectiveEffort, meta.effectiveEffort, tel.configuredEffort, meta.configuredEffort, tel.reasoningEffort];
  if (tel.effortFallback === true || meta.effortFallback === true) reported.push('auto');
  reported.push(tel.requestedEffort, meta.requestedEffort, fallback);
  return reported.map(effortKey).find(value => value === 'auto' || MODEL_EFFORTS.includes(value)) || '';
}

function sanitizeResponseEvidence(raw) {
  if (raw?.source !== 'primary-assistant-response') return null;
  const model = sanitizeReplyModel(raw.model);
  const effort = normalizeTelemetryEffort(raw.effort);
  return model || effort ? { source: raw.source, ...(model ? { model } : {}), ...(effort ? { effort } : {}) } : null;
}

const STEP_STATS_INT_KEYS = Object.freeze([
  'rootToolCalls',
  'subagentCount',
  'totalSubagentSteps',
  'maxSubagentSteps',
  'maxCriticSubagentSteps',
  'criticRounds',
  'leaseRenewals',
  'budgetRenewals',
  'containedSubagents',
  'maxZeroProgressWindows',
  'nonConvergingStreaks',
  'checkpointsEmitted',
]);
const STEP_STATS_ROLES = Object.freeze(['critic', 'explore', 'implementation', 'general']);
const MAX_STEP_STAT = 100000;

function sanitizeStepStats(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  let anyNonZero = false;
  for (const key of STEP_STATS_INT_KEYS) {
    const val = raw[key];
    if (Number.isSafeInteger(val) && val >= 0 && val <= MAX_STEP_STAT) {
      out[key] = val;
      if (val > 0) anyNonZero = true;
    }
  }
  if (raw.subagentStepsByRole && typeof raw.subagentStepsByRole === 'object' && !Array.isArray(raw.subagentStepsByRole)) {
    const byRole = {};
    for (const role of STEP_STATS_ROLES) {
      const val = raw.subagentStepsByRole[role];
      if (Number.isSafeInteger(val) && val > 0 && val <= MAX_STEP_STAT) {
        byRole[role] = val;
        anyNonZero = true;
      }
    }
    if (Object.keys(byRole).length > 0) out.subagentStepsByRole = byRole;
  }
  return anyNonZero ? out : null;
}

const TOOL_EFFICIENCY_COUNTS = ['toolSpills', 'toolCharsSaved', 'readCacheHits', 'softBudgetNudges'];

function sanitizeTurnTelemetry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  const ttftMs = boundedInt(raw.ttftMs);
  if (ttftMs !== null) out.ttftMs = ttftMs;
  const durationMs = boundedInt(raw.durationMs);
  if (durationMs !== null) out.durationMs = durationMs;
  for (const key of ['prepareMs', 'clientStartMs', 'sessionOpenMs', 'persistMs']) {
    const val = boundedInt(raw[key]);
    if (val !== null) out[key] = val;
  }
  const toolCalls = boundedInt(raw.toolCalls, 10000);
  if (toolCalls !== null) out.toolCalls = toolCalls;
  const toolFailures = boundedInt(raw.toolFailures, 10000);
  if (toolFailures !== null) out.toolFailures = toolFailures;
  for (const key of TOOL_EFFICIENCY_COUNTS) {
    if (!Number.isSafeInteger(raw[key])) continue;
    const count = boundedInt(raw[key], key === 'toolCharsSaved' ? 1_000_000_000 : 10000);
    if (count !== null) out[key] = count;
  }
  Object.assign(out, sanitizeToolExecutionTelemetry(raw, toolFailures ?? 0));
  const stepStats = sanitizeStepStats(raw.stepStats);
  if (stepStats) out.stepStats = stepStats;

  const reqEffort = normalizeTelemetryRequestedEffort(raw.requestedEffort);
  if (reqEffort) out.requestedEffort = reqEffort;
  const configuredEffort = normalizeTelemetryEffort(raw.configuredEffort);
  if (configuredEffort) out.configuredEffort = configuredEffort;
  const configuredModel = sanitizeReplyModel(raw.configuredModel);
  if (configuredModel) out.configuredModel = configuredModel;
  const responseEvidence = sanitizeResponseEvidence(raw.responseEvidence);
  if (responseEvidence) out.responseEvidence = responseEvidence;
  if (typeof raw.effortFallback === 'boolean') out.effortFallback = raw.effortFallback;
  const reqAgentMode = String(raw.requestedAgentMode || '').trim().toLowerCase();
  if (NATIVE_AGENT_MODES.has(reqAgentMode)) out.requestedAgentMode = reqAgentMode;
  const effAgentMode = String(raw.effectiveAgentMode || '').trim().toLowerCase();
  if (NATIVE_AGENT_MODES.has(effAgentMode)) out.effectiveAgentMode = effAgentMode;
  if (typeof raw.agentModeFallback === 'boolean') out.agentModeFallback = raw.agentModeFallback;
  const delEffort = normalizeConcreteEffort(raw.delegatedMaxEffort);
  if (delEffort) out.delegatedMaxEffort = delEffort;
  if (typeof raw.copilotAccount === 'string') {
    const cleanAcct = raw.copilotAccount.trim().replace(/^@/, '');
    if (/^[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,62}[a-zA-Z0-9])?$/.test(cleanAcct)) out.copilotAccount = cleanAcct;
  }

  if (raw.turnProfile === INTERACTIVE_PROFILE) {
    out.turnProfile = INTERACTIVE_PROFILE;
    const queueWaitMs = Number.isFinite(raw.queueWaitMs) ? boundedInt(raw.queueWaitMs) : null;
    if (queueWaitMs !== null) out.queueWaitMs = queueWaitMs;
    if (typeof raw.softWrap === 'boolean') out.softWrap = raw.softWrap;
    if (Number.isSafeInteger(raw.queuePressure) && raw.queuePressure >= 0 && raw.queuePressure <= 20) {
      out.queuePressure = raw.queuePressure;
    }
    if (HANDOFF_OUTCOMES.has(raw.handoff)) out.handoff = raw.handoff;
    if (typeof raw.probeCircuitBroken === 'boolean') out.probeCircuitBroken = raw.probeCircuitBroken;
  }

  return Object.keys(out).length > 0 ? out : null;
}

function buildMessageReasoningMeta({ routing = null, turnTelemetry = null, fallbackDurationMs = null, replyNodeAlias = '' } = {}) {
  const safeTelemetry = sanitizeTurnTelemetry(turnTelemetry);

  const meta = {};
  if (routing && typeof routing === 'object') {
    const policyMode = normalizeSuperMasterEffort(routing.policyMode);
    if (policyMode) meta.policyMode = policyMode;
    if (typeof routing.isOneTurnOverride === 'boolean') meta.isOneTurnOverride = routing.isOneTurnOverride;
    const selectedMode = normalizeSuperMasterEffort(routing.selectedMode);
    if (selectedMode) meta.selectedMode = selectedMode;
    const classifiedTier = normalizeConcreteEffort(routing.classifiedTier);
    if (classifiedTier) meta.classifiedTier = classifiedTier;
    if (CLASSIFIER_REASONS.has(routing.classifierReason)) meta.classifierReason = routing.classifierReason;
    const req = normalizeConcreteEffort(routing.requestedEffort);
    if (req) meta.requestedEffort = req;
    else if (selectedMode === 'auto') meta.requestedEffort = 'auto';
  }

  if (safeTelemetry) {
    if (safeTelemetry.requestedEffort && !meta.requestedEffort) meta.requestedEffort = safeTelemetry.requestedEffort;
    if (safeTelemetry.configuredEffort) meta.effectiveEffort = safeTelemetry.configuredEffort;
    else if (safeTelemetry.effortFallback === true) meta.effectiveEffort = 'auto';
    if (safeTelemetry.effortFallback === true) meta.effortFallback = true;
    if (safeTelemetry.requestedAgentMode) meta.requestedAgentMode = safeTelemetry.requestedAgentMode;
    if (safeTelemetry.effectiveAgentMode) meta.effectiveAgentMode = safeTelemetry.effectiveAgentMode;
    if (safeTelemetry.agentModeFallback === true) meta.agentModeFallback = true;
    if (safeTelemetry.ttftMs !== undefined) meta.ttftMs = safeTelemetry.ttftMs;
    if (safeTelemetry.durationMs !== undefined) meta.durationMs = safeTelemetry.durationMs;
    for (const key of ['prepareMs', 'clientStartMs', 'sessionOpenMs', 'persistMs']) {
      if (safeTelemetry[key] !== undefined) meta[key] = safeTelemetry[key];
    }
    if (safeTelemetry.toolCalls !== undefined) meta.toolCalls = safeTelemetry.toolCalls;
    if (safeTelemetry.toolFailures !== undefined) meta.toolFailures = safeTelemetry.toolFailures;
    if (safeTelemetry.delegatedMaxEffort) meta.delegatedMaxEffort = safeTelemetry.delegatedMaxEffort;
    for (const key of ['turnProfile', 'queueWaitMs', 'softWrap', 'queuePressure', 'handoff', 'probeCircuitBroken']) {
      if (safeTelemetry[key] !== undefined) meta[key] = safeTelemetry[key];
    }
  }

  if (meta.durationMs === undefined && fallbackDurationMs !== null) {
    const dur = boundedInt(fallbackDurationMs);
    if (dur !== null) meta.durationMs = dur;
  }

  // Keep the existing routing/timing budget; bounded reply provenance and tool data are separate.
  for (const key of ['persistMs', 'prepareMs', 'sessionOpenMs', 'clientStartMs', 'requestedAgentMode', 'agentModeFallback', 'classifierReason', 'delegatedMaxEffort', 'ttftMs', 'effectiveAgentMode']) {
    if (Buffer.byteLength(JSON.stringify(meta)) < 400) break;
    delete meta[key];
  }
  if (replyNodeAlias) meta.replyNodeAlias = replyNodeAlias;
  for (const key of ['configuredEffort', 'configuredModel', 'copilotAccount', 'responseEvidence',
    'toolBreakdown', 'failureKinds', 'actionableToolFailures', 'toolBreakdownTruncated',
    'subagentToolBreakdown', 'subagentToolBreakdownTruncated', 'stepStats', ...TOOL_EFFICIENCY_COUNTS]) {
    if (safeTelemetry?.[key] !== undefined) meta[key] = safeTelemetry[key];
  }
  return Object.keys(meta).length > 0 ? meta : null;
}

const DIRECT_REASONING_ADAPTERS = new Set(['copilot-cli', 'dsh']);

function attachReplyReasoningMeta(entry, {
  session, hostAuth, sessionId, turnTelemetry, fallbackDurationMs, allowResponseEvidence, leasedSuperMaster, routing,
}) {
  const isAssistant = entry.role === 'assistant';
  const replyNodeAlias = isAssistant && allowResponseEvidence
    ? (hostAuth.agentNode?.displayName?.trim().slice(0, 80)
      || `Node ${createHash('sha256').update(JSON.stringify([sessionId, hostAuth.hostId])).digest('hex').slice(0, 8)}`)
    : '';
  const directAdapter = String(hostAuth?.adapterType || hostAuth?.agentNode?.adapterType || session?.agentType || '').trim().toLowerCase();
  const effectiveRouting = routing || (
    !leasedSuperMaster && isAssistant && allowResponseEvidence && !session?.isSuperMaster
    && DIRECT_REASONING_ADAPTERS.has(directAdapter)
    && !turnTelemetry?.requestedEffort && !turnTelemetry?.effortFallback
      ? { selectedMode: 'auto', requestedEffort: 'auto' }
      : null
  );
  const input = {
    ...(effectiveRouting ? { routing: effectiveRouting } : {}),
    turnTelemetry: replyNodeAlias || !turnTelemetry ? turnTelemetry : { ...turnTelemetry, responseEvidence: undefined },
    fallbackDurationMs,
    replyNodeAlias,
  };
  if (!leasedSuperMaster && isAssistant && (
    replyNodeAlias
    || effectiveRouting
    || Array.isArray(turnTelemetry?.toolBreakdown)
    || Array.isArray(turnTelemetry?.subagentToolBreakdown)
    || Boolean(turnTelemetry?.stepStats)
  )) {
    entry.reasoningMeta = buildMessageReasoningMeta(input);
  }
  return input;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function roundRate(count, total) {
  if (!total) return 0;
  return Math.round((count / total) * 1000) / 1000;
}

function summarizeReasoningTelemetry(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const tierCounts = Object.fromEntries([...CONCRETE_REASONING_EFFORTS, 'unconfirmed'].map((tier) => [tier, 0]));
  const ttfts = [];
  const durations = [];
  const interactiveDurations = [];
  const interactiveQueueWaits = [];
  const interactive = {
    sampleCount: 0, softWrapCount: 0, queuePressureCount: 0,
    handoffRegisteredCount: 0, handoffUnconfirmedCount: 0, probeCircuitBrokenCount: 0,
  };

  let sampleCount = 0;
  let underProvisionedCount = 0;
  let overProvisionedCount = 0;
  let effortFallbackCount = 0;
  let manualLockedCount = 0;
  let shadowDisagreementCount = 0;

  for (let i = 0; i < list.length; i += 1) {
    const msg = list[i];
    const meta = msg?.reasoningMeta;
    if (!meta || typeof meta !== 'object') continue;
    if (meta.turnProfile === INTERACTIVE_PROFILE && (msg.role === 'assistant' || (msg.role === 'system' && msg.status === 'failed'))) {
      interactive.sampleCount += 1;
      if (Number.isFinite(meta.durationMs) && meta.durationMs >= 0) interactiveDurations.push(meta.durationMs);
      if (Number.isFinite(meta.queueWaitMs) && meta.queueWaitMs >= 0) interactiveQueueWaits.push(meta.queueWaitMs);
      if (meta.softWrap === true) interactive.softWrapCount += 1;
      if (meta.queuePressure > 0) interactive.queuePressureCount += 1;
      if (['registered', 'partial', 'closed'].includes(meta.handoff)) interactive.handoffRegisteredCount += 1;
      if (['unconfirmed', 'partial'].includes(meta.handoff)) interactive.handoffUnconfirmedCount += 1;
      if (meta.probeCircuitBroken === true) interactive.probeCircuitBrokenCount += 1;
    }
    if (msg.role !== 'assistant') {
      continue;
    }
    sampleCount += 1;

    const observedEffort = sanitizeResponseEvidence(meta.responseEvidence)?.effort;
    const eff = observedEffort && Object.hasOwn(tierCounts, observedEffort) ? observedEffort : 'unconfirmed';
    tierCounts[eff] += 1;

    if (Number.isFinite(meta.ttftMs) && meta.ttftMs >= 0) ttfts.push(meta.ttftMs);
    const dur = Number.isFinite(meta.durationMs) ? meta.durationMs : (Number.isFinite(msg.durationMs) ? msg.durationMs : null);
    if (dur !== null && dur >= 0) durations.push(dur);
    if (meta.effortFallback === true) effortFallbackCount += 1;

    const selectedMode = meta.selectedMode || meta.policyMode || '';
    if (CONCRETE_REASONING_EFFORTS.includes(selectedMode)) {
      manualLockedCount += 1;
      if (meta.classifiedTier && meta.classifiedTier !== selectedMode) {
        shadowDisagreementCount += 1;
      }
    }

    // Counterfactual under-provisioned check (no content persisted)
    const isLowOrMed = eff === 'low' || eff === 'medium';
    if (isLowOrMed) {
      let under = (Number(meta.actionableToolFailures ?? meta.toolFailures) || 0) >= 2;
      if (!under) {
        // Check immediate next user message within 10 minutes for correction keywords
        const msgTs = Date.parse(msg.createdAt || '');
        for (let j = i + 1; j < list.length; j += 1) {
          const next = list[j];
          if (!next) continue;
          if (next.sessionId !== msg.sessionId) break;
          if (next.role === 'user') {
            const nextTs = Date.parse(next.createdAt || '');
            const withinWindow = !Number.isFinite(msgTs) || !Number.isFinite(nextTs)
              || (nextTs >= msgTs && nextTs - msgTs <= 10 * 60 * 1000);
            if (withinWindow && CORRECTION_RE.test(String(next.content || ''))) {
              under = true;
            }
            break;
          }
          if (next.role === 'assistant') break;
        }
      }
      if (!under && meta.delegatedMaxEffort) {
        // Check immediate next assistant turn for repeated redispatch
        for (let j = i + 1; j < list.length; j += 1) {
          const next = list[j];
          if (next && next.sessionId !== msg.sessionId) break;
          if (next && next.role === 'assistant') {
            if (next.reasoningMeta && next.reasoningMeta.delegatedMaxEffort === meta.delegatedMaxEffort
              && (Number(next.reasoningMeta.actionableToolFailures ?? next.reasoningMeta.toolFailures) || 0) >= 1) {
              under = true;
            }
            break;
          }
        }
      }
      if (under) underProvisionedCount += 1;
    }

    // Counterfactual over-provisioned check
    const isHighOrAbove = EFFORT_RANK[eff] >= EFFORT_RANK.high;
    const slowTurn = (dur !== null && dur > 20000) || (Number.isFinite(meta.ttftMs) && meta.ttftMs > 15000);
    const lowTools = Number.isFinite(meta.toolCalls) && meta.toolCalls <= 1;
    const shortReply = String(msg.content || '').trim().length <= 240;
    if (isHighOrAbove && slowTurn && lowTools && shortReply) {
      overProvisionedCount += 1;
    }
  }

  const tierShare = {};
  for (const [k, v] of Object.entries(tierCounts)) {
    tierShare[k] = roundRate(v, sampleCount);
  }

  return {
    sampleCount,
    tierCounts,
    tierShare,
    ttftMs: { p50: percentile(ttfts, 50), p95: percentile(ttfts, 95) },
    durationMs: { p50: percentile(durations, 50), p95: percentile(durations, 95) },
    interactive: {
      ...interactive,
      durationP95Ms: percentile(interactiveDurations, 95),
      queueWaitP95Ms: percentile(interactiveQueueWaits, 95),
    },
    underProvisionedCount,
    underProvisionedRate: roundRate(underProvisionedCount, sampleCount),
    overProvisionedCount,
    overProvisionedRate: roundRate(overProvisionedCount, sampleCount),
    effortFallbackCount,
    manualLockedCount,
    shadowDisagreementCount,
    shadowDisagreementRate: roundRate(shadowDisagreementCount, manualLockedCount),
  };
}

function compactReasoningTelemetryForDreaming(summary) {
  if (!summary || !summary.sampleCount) return null;
  return {
    n: summary.sampleCount,
    tiers: Object.fromEntries(Object.entries(summary.tierCounts).filter(([, count]) => count > 0)),
    ttftP50: summary.ttftMs?.p50 ?? null,
    durP95: summary.durationMs?.p95 ?? null,
    under: summary.underProvisionedRate,
    over: summary.overProvisionedRate,
    fb: summary.effortFallbackCount,
    diff: summary.shadowDisagreementRate,
  };
}

module.exports = {
  modelMinReasoningEffort,
  normalizeReasoningEffortForModel,
  resolveTelemetryReasoningEffort,
  SUPER_MASTER_REASONING_EFFORTS,
  DEFAULT_SUPER_MASTER_REASONING_EFFORT,
  CONCRETE_REASONING_EFFORTS,
  EFFORT_RANK,
  maxReasoningEffort,
  minReasoningEffort,
  isL1DocOrTestPath,
  isL1DocsOrTestsOnly,
  normalizeConcreteEffort,
  normalizeSuperMasterEffort,
  classifySuperMasterTurnEffort,
  resolveSuperMasterTurnReasoning,
  resolveDerivedRoleReasoningEffort,
  sanitizeStepStats,
  sanitizeTurnTelemetry,
  buildMessageReasoningMeta,
  attachReplyReasoningMeta,
  summarizeReasoningTelemetry,
  compactReasoningTelemetryForDreaming,
};
