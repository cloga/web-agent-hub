'use strict';

const SUPER_MASTER_REASONING_EFFORTS = Object.freeze(['adaptive', 'auto', 'low', 'medium', 'high', 'xhigh', 'max']);
const DEFAULT_SUPER_MASTER_REASONING_EFFORT = 'high';
const CONCRETE_REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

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

const QUICK_ACK_RE = /^(?:好|好的|收到|确认|谢谢|多谢|行|可以|嗯|明白了|了解|ok|okay|yes|no|thanks|thx|lgtm)[!！。.,，\s]*$/i;
const CONTEXTUAL_INSTRUCTION_RE = /^(?:继续|取消|照做|按这个做|按方案执行|continue|cancel|proceed|do it)[!！。.,，\s]*$/i;

const PURE_DOCS_TWEAK_RE = /(?:纯文档|仅文档|文档微调|文案微调|改错别字|错别字|typo|copy\s*tweak|docs?\s*only|readme\s*only)/i;
const NON_DOC_WORK_RE = /(?:代码|接口|api\b|函数|测试|test\b|重构|架构|安全|acl\b|认证|权限|部署|发布|deploy|migration|scheduler|runner|bridge)/i;

const ASK_MEDIUM_RE = /(?:代码|源码|分析|日志|根因|报错|排查|异常|堆栈|对比|比对|跨仓|方案|核查|审查|diff\b|commit|pr\s*#?\d+|error|log\b|stack|root\s*cause|compare|review|diagnos|investigat)/i;

const CORRECTION_RE = /(?:不对|错了|重新|重来|不是这个|漏了|没修好|不对劲|再试|没解决|搞错了|返工|wrong|redo|retry|fix\s+again|missed|incorrect|not\s+what\s+i|try\s+again)/i;

function normalizeConcreteEffort(raw) {
  const val = String(raw || '').trim().toLowerCase();
  return CONCRETE_REASONING_EFFORTS.includes(val) ? val : '';
}

function normalizeSuperMasterEffort(raw) {
  const val = String(raw || '').trim().toLowerCase();
  return SUPER_MASTER_REASONING_EFFORTS.includes(val) ? val : '';
}

function parseSuperMasterTurnOverride(raw) {
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return '';
  return typeof raw === 'string' ? normalizeSuperMasterEffort(raw) || null : null;
}

function maxReasoningEffort(a, b) {
  const ea = normalizeConcreteEffort(a);
  const eb = normalizeConcreteEffort(b);
  if (!ea) return eb;
  if (!eb) return ea;
  return EFFORT_RANK[ea] >= EFFORT_RANK[eb] ? ea : eb;
}

function xhighTurnReason(text) {
  if (XHIGH_TRIAGE_RE.test(text)) return 'failure_or_critic_triage';
  if (XHIGH_SECURITY_RE.test(text)) return 'security_or_acl_gate';
  if (XHIGH_DEPLOY_RE.test(text)) return 'deploy_or_migration';
  if (XHIGH_ARCH_RE.test(text)) return 'architecture_or_refactor';
  if (XHIGH_MULTI_PR_RE.test(text)) return 'multi_pr_orchestration';
  if (XHIGH_ROOT_CAUSE_RE.test(text)) return 'root_cause_diagnosis';
  return '';
}

function classifySuperMasterTurnEffort(input = {}) {
  const text = String(input.prompt || '').trim();
  const attachments = Array.isArray(input.attachments) ? input.attachments : [];
  const historyCount = Math.max(0, Number(input.historyCount) || 0);
  const recentMessages = Array.isArray(input.recentMessages) ? input.recentMessages : [];
  const recentWorkOrderEfforts = Array.isArray(input.recentWorkOrderEfforts) ? input.recentWorkOrderEfforts : [];
  if (
    input.hasConsecutiveFailures
    || input.hasCriticRejection
    || input.hasCircuitBreaker
  ) {
    return { classifiedTier: 'xhigh', classifierReason: 'failure_or_critic_triage' };
  }
  const quickAck = QUICK_ACK_RE.test(text);
  const context = quickAck || CONTEXTUAL_INSTRUCTION_RE.test(text)
    ? [input.quotedContext, ...recentMessages.slice(-2).map((message) => message?.content)]
      .filter((value) => typeof value === 'string').map((value) => value.slice(0, 800)).join('\n')
    : '';
  const xhighReason = xhighTurnReason(text) || xhighTurnReason(context);
  if (xhighReason) {
    return { classifiedTier: 'xhigh', classifierReason: xhighReason };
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
  if (HIGH_ANALYSIS_RE.test(text) || HIGH_ANALYSIS_RE.test(context) || HIGH_WORK_ORDER_RE.test(context)) {
    return { classifiedTier: 'high', classifierReason: 'analysis_or_review' };
  }
  if (quickAck) {
    return { classifiedTier: 'medium', classifierReason: 'quick_ack' };
  }
  if (historyCount >= 12 || recentMessages.length >= 12) {
    return { classifiedTier: 'high', classifierReason: 'long_history_context' };
  }
  const questionBreaks = (text.match(/[?？]/g) || []).length;
  const listItems = (text.match(/(?:^|\n)\s*(?:\d+[.)、]|[-*•])\s+/g) || []).length;
  if (text.length >= 120 || questionBreaks >= 2 || listItems >= 2) {
    return { classifiedTier: 'high', classifierReason: 'multi_part_or_long_prompt' };
  }

  return { classifiedTier: 'medium', classifierReason: 'status_lookup' };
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
  if (XHIGH_SECURITY_RE.test(text) || XHIGH_DEPLOY_RE.test(text) || XHIGH_ARCH_RE.test(text)) return true;
  return false;
}

function resolveDerivedRoleReasoningEffort(role, context = {}) {
  const normalizedRole = String(role || '').trim().toLowerCase();
  const requested = normalizeConcreteEffort(context.requestedEffort);
  const combinedText = [
    context.title || '',
    context.prompt || '',
    context.question || '',
    context.purpose || '',
    ...(Array.isArray(context.acceptanceCriteria) ? context.acceptanceCriteria : []),
  ].filter(Boolean).join('\n');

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
    const floor = (reReview || hasHighRiskWorkOrderSignals(combinedText, context)) ? 'xhigh' : 'high';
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

function sanitizeTurnTelemetry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  const ttftMs = boundedInt(raw.ttftMs);
  if (ttftMs !== null) out.ttftMs = ttftMs;
  const durationMs = boundedInt(raw.durationMs);
  if (durationMs !== null) out.durationMs = durationMs;
  const toolCalls = boundedInt(raw.toolCalls, 10000);
  if (toolCalls !== null) out.toolCalls = toolCalls;
  const toolFailures = boundedInt(raw.toolFailures, 10000);
  if (toolFailures !== null) out.toolFailures = toolFailures;

  const reqEffort = normalizeSuperMasterEffort(raw.requestedEffort);
  if (reqEffort) out.requestedEffort = reqEffort;
  const effEffort = normalizeSuperMasterEffort(raw.effectiveEffort);
  if (effEffort) out.effectiveEffort = effEffort;
  if (typeof raw.effortFallback === 'boolean') out.effortFallback = raw.effortFallback;
  const delEffort = normalizeConcreteEffort(raw.delegatedMaxEffort);
  if (delEffort) out.delegatedMaxEffort = delEffort;

  return Object.keys(out).length > 0 ? out : null;
}

function buildMessageReasoningMeta({ routing = null, turnTelemetry = null, fallbackDurationMs = null } = {}) {
  const safeTelemetry = sanitizeTurnTelemetry(turnTelemetry);
  if (!routing && !safeTelemetry) return null;

  const meta = {};
  if (routing && typeof routing === 'object') {
    const policyMode = normalizeSuperMasterEffort(routing.policyMode);
    if (policyMode) meta.policyMode = policyMode;
    if (typeof routing.isOneTurnOverride === 'boolean') meta.isOneTurnOverride = routing.isOneTurnOverride;
    const selectedMode = normalizeSuperMasterEffort(routing.selectedMode);
    if (selectedMode) meta.selectedMode = selectedMode;
    const classifiedTier = normalizeConcreteEffort(routing.classifiedTier);
    if (classifiedTier) meta.classifiedTier = classifiedTier;
    const reason = String(routing.classifierReason || '').trim().replace(/[^a-z0-9_:-]/gi, '').slice(0, 40);
    if (reason) meta.classifierReason = reason;
    const req = normalizeConcreteEffort(routing.requestedEffort);
    if (req) meta.requestedEffort = req;
    else if (selectedMode === 'auto') meta.requestedEffort = 'auto';
  }

  if (safeTelemetry) {
    if (safeTelemetry.requestedEffort && !meta.requestedEffort) meta.requestedEffort = safeTelemetry.requestedEffort;
    if (safeTelemetry.effectiveEffort) meta.effectiveEffort = safeTelemetry.effectiveEffort;
    if (safeTelemetry.effortFallback === true) meta.effortFallback = true;
    if (safeTelemetry.ttftMs !== undefined) meta.ttftMs = safeTelemetry.ttftMs;
    if (safeTelemetry.durationMs !== undefined) meta.durationMs = safeTelemetry.durationMs;
    if (safeTelemetry.toolCalls !== undefined) meta.toolCalls = safeTelemetry.toolCalls;
    if (safeTelemetry.toolFailures !== undefined) meta.toolFailures = safeTelemetry.toolFailures;
    if (safeTelemetry.delegatedMaxEffort) meta.delegatedMaxEffort = safeTelemetry.delegatedMaxEffort;
  }

  if (!meta.effectiveEffort) {
    meta.effectiveEffort = meta.effortFallback ? 'auto' : (meta.requestedEffort || 'auto');
  }
  if (meta.durationMs === undefined && fallbackDurationMs !== null) {
    const dur = boundedInt(fallbackDurationMs);
    if (dur !== null) meta.durationMs = dur;
  }

  // Enforce strict < 400 byte budget
  if (Buffer.byteLength(JSON.stringify(meta)) >= 400) {
    delete meta.classifierReason;
  }
  return Object.keys(meta).length > 0 ? meta : null;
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
  const tierCounts = { low: 0, medium: 0, high: 0, xhigh: 0, auto: 0 };
  const ttfts = [];
  const durations = [];

  let sampleCount = 0;
  let underProvisionedCount = 0;
  let overProvisionedCount = 0;
  let effortFallbackCount = 0;
  let manualLockedCount = 0;
  let shadowDisagreementCount = 0;

  for (let i = 0; i < list.length; i += 1) {
    const msg = list[i];
    if (!msg || msg.role !== 'assistant' || !msg.reasoningMeta || typeof msg.reasoningMeta !== 'object') {
      continue;
    }
    const meta = msg.reasoningMeta;
    sampleCount += 1;

    const eff = Object.hasOwn(tierCounts, meta.effectiveEffort) ? meta.effectiveEffort : 'auto';
    tierCounts[eff] += 1;

    if (Number.isFinite(meta.ttftMs) && meta.ttftMs >= 0) ttfts.push(meta.ttftMs);
    const dur = Number.isFinite(meta.durationMs) ? meta.durationMs : (Number.isFinite(msg.durationMs) ? msg.durationMs : null);
    if (dur !== null && dur >= 0) durations.push(dur);
    if (meta.effortFallback === true) effortFallbackCount += 1;

    const selectedMode = meta.selectedMode || meta.policyMode || '';
    if (CONCRETE_REASONING_EFFORTS.includes(selectedMode)) {
      manualLockedCount += 1;
      if (meta.classifiedTier && meta.classifiedTier !== eff) {
        shadowDisagreementCount += 1;
      }
    }

    // Counterfactual under-provisioned check (no content persisted)
    const isLowOrMed = eff === 'low' || eff === 'medium' || meta.classifiedTier === 'medium';
    if (isLowOrMed) {
      let under = (Number(meta.toolFailures) || 0) >= 2;
      if (!under) {
        // Check immediate next user message within 10 minutes for correction keywords
        const msgTs = Date.parse(msg.createdAt || '');
        for (let j = i + 1; j < list.length; j += 1) {
          const next = list[j];
          if (!next) continue;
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
          if (next && next.role === 'assistant') {
            if (next.reasoningMeta && next.reasoningMeta.delegatedMaxEffort === meta.delegatedMaxEffort
              && (Number(next.reasoningMeta.toolFailures) || 0) >= 1) {
              under = true;
            }
            break;
          }
        }
      }
      if (under) underProvisionedCount += 1;
    }

    // Counterfactual over-provisioned check
    const isHighOrXhigh = eff === 'high' || eff === 'xhigh';
    const slowTurn = (dur !== null && dur > 20000) || (Number.isFinite(meta.ttftMs) && meta.ttftMs > 15000);
    const lowTools = (Number(meta.toolCalls) || 0) <= 1;
    const shortReply = String(msg.content || '').trim().length <= 240;
    if (isHighOrXhigh && slowTurn && lowTools && shortReply) {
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
    tiers: summary.tierCounts,
    ttftP50: summary.ttftMs?.p50 ?? null,
    durP95: summary.durationMs?.p95 ?? null,
    under: summary.underProvisionedRate,
    over: summary.overProvisionedRate,
    fb: summary.effortFallbackCount,
    diff: summary.shadowDisagreementRate,
  };
}

module.exports = {
  SUPER_MASTER_REASONING_EFFORTS,
  DEFAULT_SUPER_MASTER_REASONING_EFFORT,
  CONCRETE_REASONING_EFFORTS,
  EFFORT_RANK,
  maxReasoningEffort,
  normalizeConcreteEffort,
  normalizeSuperMasterEffort,
  parseSuperMasterTurnOverride,
  classifySuperMasterTurnEffort,
  resolveSuperMasterTurnReasoning,
  resolveDerivedRoleReasoningEffort,
  sanitizeTurnTelemetry,
  buildMessageReasoningMeta,
  summarizeReasoningTelemetry,
  compactReasoningTelemetryForDreaming,
};
