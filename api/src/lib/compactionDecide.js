'use strict';

const { readSessionConfiguredModel } = require('./modelPolicy');

const DEFAULT_THRESHOLD_RATIO = 0.8;
const STACKCHAN_THRESHOLD_RATIO = 0.6;
const MAX_REARM_GROWTH_TOKENS = 50_000;
const REARM_CEILING_RATIO = 0.95;

function finiteNonNeg(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function finitePos(value) {
  const num = finiteNonNeg(value);
  return num !== null && num > 0 ? num : null;
}

function matchFamilySegment(segment) {
  if (!segment) return '';
  if (/\bclaude\b|claude[-_.\s]|(?:^|[-_./:])(?:opus|sonnet|haiku)[-_.\s]?\d/i.test(segment)) return 'claude';
  if (/\bgemini\b|gemini[-_.\s]/i.test(segment)) return 'gemini';
  if (/\bdeepseek\b|deepseek[-_.\s]/i.test(segment)) return 'deepseek';
  if (/\bqwen\b|qwen[-_.\s\d]|\bqwq\b|qwq[-_.\s\d]/i.test(segment)) return 'qwen';
  if (/\bglm\b|glm[-_.\s\d]|chatglm/i.test(segment)) return 'glm';
  if (/\bgrok\b|grok[-_.\s\d]/i.test(segment)) return 'grok';
  if (/\bmai[-_.\s]?code\b/i.test(segment)) return 'mai-code';
  if (/\bgpt\b|gpt[-_.\s\d]|\bchatgpt\b|\bcodex\b|(?:^|[-_./:\s])o[134](?:$|[-_.\s])/i.test(segment)) return 'openai';
  return '';
}

function matchProviderFallback(provider) {
  if (!provider) return '';
  if (/anthropic/.test(provider)) return 'claude';
  if (/google|gemini/.test(provider)) return 'gemini';
  if (/deepseek/.test(provider)) return 'deepseek';
  if (/qwen|dashscope|alibaba/.test(provider)) return 'qwen';
  if (/zhipu|glm|bigmodel/.test(provider)) return 'glm';
  if (/openai/.test(provider)) return 'openai';
  return '';
}

// Classifies provider/model IDs (`provider:model` or raw model) into coarse tokenizer families.
function modelTokenizerFamily(model) {
  if (typeof model !== 'string') return '';
  const trimmed = model.trim().toLowerCase();
  if (!trimmed) return '';

  // Inspect model segment first so aggregator prefixes (e.g. openrouter:anthropic/claude-sonnet-4
  // or copilot:claude-opus-4.6) never shadow the underlying model tokenizer family.
  const colonIdx = trimmed.indexOf(':');
  const providerPart = colonIdx >= 0 ? trimmed.slice(0, colonIdx) : '';
  const modelPart = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed;
  const slashParts = modelPart.split('/');
  const leafModel = slashParts[slashParts.length - 1] || modelPart;

  return (
    matchFamilySegment(leafModel)
    || matchFamilySegment(modelPart)
    || matchProviderFallback(slashParts.length > 1 ? slashParts[0] : '')
    || matchProviderFallback(providerPart)
    || ''
  );
}

function isCrossModelFamily(prevModel, nextModel) {
  const prev = modelTokenizerFamily(prevModel);
  const next = modelTokenizerFamily(nextModel);
  return Boolean(prev && next && prev !== next);
}

function thrashReArmGrowthTokens(contextWindow) {
  const cw = finitePos(contextWindow);
  if (cw === null) return 1;
  return Math.min(MAX_REARM_GROWTH_TOKENS, Math.max(1, Math.floor(cw * 0.1)));
}

// Computes the token count required to re-arm compaction after entering anti-thrash suspension.
// Guarantees at least max(1, floor(growth * 0.25)) headroom above suspendedAtTokens
// (or suspendedAtTokens + 1 when at/near ceiling) so steady-state near threshold never thrashes.
function thrashReArmThresholdTokens(contextWindow, suspendedAtTokens) {
  const cw = Math.max(1, Math.floor(finitePos(contextWindow) ?? 1));
  const suspended = Math.max(0, Math.floor(finiteNonNeg(suspendedAtTokens) ?? 0));
  const growth = thrashReArmGrowthTokens(cw);
  const ceiling95 = Math.floor(cw * REARM_CEILING_RATIO);
  const minHeadroom = Math.max(1, Math.floor(growth * 0.25));
  const target = Math.min(ceiling95, suspended + growth);
  const withMinHeadroom = Math.min(cw, Math.max(target, suspended + minHeadroom));
  return Math.max(suspended + 1, withMinHeadroom);
}

function decideTurnCompaction(input = {}) {
  const {
    estimatedTokens,
    storedUsageTokens,
    wireRatio,
    contextWindow,
    thresholdRatio = DEFAULT_THRESHOLD_RATIO,
    prevModel = '',
    nextModel = '',
    thrashPhase = 'normal',
    thrashSuspendedAtTokens = null,
  } = input || {};

  const crossModelFamily = isCrossModelFamily(prevModel, nextModel);
  const rawWireRatio = finitePos(wireRatio);
  // On a cross-model tokenizer family switch, discard stale wireRatio from the previous family.
  const effectiveWireRatio = crossModelFamily ? 1.0 : (rawWireRatio ?? 1.0);

  const estimated = finiteNonNeg(estimatedTokens) ?? 0;
  const stored = finiteNonNeg(storedUsageTokens);
  const calibratedEstimate = Math.round(estimated * effectiveWireRatio);

  // Same-family: trust the higher of calibrated heuristic estimate and observed provider usage.
  // Cross-family: unconditionally discard the previous family's stale stored token count and use
  // only the fresh heuristic estimate (never falling back to previous-family stored usage).
  let effectiveTokens;
  if (crossModelFamily) {
    effectiveTokens = Math.round(estimated);
  } else if (stored !== null && stored > 0) {
    effectiveTokens = Math.max(Math.round(stored), calibratedEstimate);
  } else {
    effectiveTokens = calibratedEstimate;
  }

  const cw = finitePos(contextWindow);
  const parsedRatio = Number(thresholdRatio);
  const effectiveThresholdRatio = (Number.isFinite(parsedRatio) && parsedRatio > 0 && parsedRatio <= 1)
    ? parsedRatio
    : DEFAULT_THRESHOLD_RATIO;

  const isSuspended = String(thrashPhase || '').trim().toLowerCase() === 'suspended';
  const suspendedAt = finiteNonNeg(thrashSuspendedAtTokens);

  if (cw === null) {
    return {
      shouldCompact: false,
      effectiveTokens,
      effectiveWireRatio,
      crossModelFamily,
      nextThrashPhase: isSuspended ? 'suspended' : 'normal',
      nextSuspendedAtTokens: isSuspended ? (suspendedAt !== null ? Math.round(suspendedAt) : null) : null,
      reason: 'invalid_context_window',
    };
  }

  const thresholdTokens = Math.floor(cw * effectiveThresholdRatio);

  if (isSuspended) {
    const anchorTokens = suspendedAt !== null ? Math.round(suspendedAt) : thresholdTokens;
    // A stale suspension anchor from a larger previous-family context window cannot
    // meaningfully gate a smaller-window model; expire it and fall through to normal evaluation.
    if (!(crossModelFamily && anchorTokens > cw)) {
      const reArmThreshold = thrashReArmThresholdTokens(cw, anchorTokens);

      if (effectiveTokens < thresholdTokens) {
        return {
          shouldCompact: false,
          effectiveTokens,
          effectiveWireRatio,
          crossModelFamily,
          nextThrashPhase: 'normal',
          nextSuspendedAtTokens: null,
          reason: crossModelFamily ? 'cross_model_below_threshold_rearmed' : 'below_threshold_rearmed',
        };
      }

      if (effectiveTokens >= reArmThreshold) {
        return {
          shouldCompact: true,
          effectiveTokens,
          effectiveWireRatio,
          crossModelFamily,
          nextThrashPhase: 'normal',
          nextSuspendedAtTokens: null,
          reason: crossModelFamily ? 'rearmed_cross_model_threshold' : 'rearmed_threshold',
        };
      }

      return {
        shouldCompact: false,
        effectiveTokens,
        effectiveWireRatio,
        crossModelFamily,
        nextThrashPhase: 'suspended',
        nextSuspendedAtTokens: anchorTokens,
        reason: 'thrash_suspended',
      };
    }
  }

  if (effectiveTokens >= thresholdTokens) {
    return {
      shouldCompact: true,
      effectiveTokens,
      effectiveWireRatio,
      crossModelFamily,
      nextThrashPhase: 'normal',
      nextSuspendedAtTokens: null,
      reason: crossModelFamily ? 'cross_model_threshold_exceeded' : 'threshold_exceeded',
    };
  }

  return {
    shouldCompact: false,
    effectiveTokens,
    effectiveWireRatio,
    crossModelFamily,
    nextThrashPhase: 'normal',
    nextSuspendedAtTokens: null,
    reason: crossModelFamily ? 'cross_model_below_threshold' : 'below_threshold',
  };
}

function extractMessageModel(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const candidates = [
    msg.effectiveModel,
    msg.turnTelemetry?.modelObserved,
    msg.model,
    msg.requestedModel,
    msg.turnTelemetry?.modelRequested,
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function resolveUsageAcrossSources(sources = [], fallbackContextWindow = null) {
  let currentTokens = null;
  let inputTokens = null;
  let contextWindow = null;
  let contextPct = null;
  for (const src of sources) {
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    if (currentTokens === null) currentTokens = finiteNonNeg(src.currentTokens ?? src.current_tokens);
    if (inputTokens === null) inputTokens = finiteNonNeg(src.inputTokens ?? src.input_tokens ?? src.promptTokens ?? src.prompt_tokens);
    if (contextWindow === null) contextWindow = finitePos(src.contextLimit ?? src.tokenLimit ?? src.context_limit ?? src.maxContextTokens ?? src.promptTokenLimit);
    if (contextPct === null) {
      const pct = finiteNonNeg(src.contextPct);
      if (pct !== null && pct <= 100) contextPct = pct;
    }
  }
  const effectiveWindow = contextWindow ?? finitePos(fallbackContextWindow);
  let storedUsageTokens = currentTokens;
  if (storedUsageTokens === null) {
    if (contextPct !== null && effectiveWindow !== null) {
      const fromPct = Math.round((contextPct / 100) * effectiveWindow);
      storedUsageTokens = inputTokens !== null ? Math.max(Math.round(inputTokens), fromPct) : fromPct;
    } else {
      storedUsageTokens = inputTokens;
    }
  }
  if (storedUsageTokens === null && contextWindow === null) return null;
  return { storedUsageTokens, contextWindow };
}

function extractMessageTokenUsage(msg) {
  if (!msg || typeof msg !== 'object') return null;
  return resolveUsageAcrossSources([
    msg.sessionUsage,
    msg.copilotUsage,
    msg.turnTelemetry?.tokenUsage,
  ]);
}

function extractSessionCompactionContext(session, messages = [], options = {}) {
  const explicit = options && typeof options === 'object'
    ? (options.compaction && typeof options.compaction === 'object' ? options.compaction : options)
    : null;
  const fromSession = session && typeof session === 'object'
    ? (session.compactionState || session.compactionTelemetry || null)
    : null;

  const hasExplicitCompactionField = Boolean(explicit && (
    explicit.contextWindow !== undefined
    || explicit.estimatedTokens !== undefined
    || explicit.storedUsageTokens !== undefined
    || explicit.wireRatio !== undefined
    || explicit.thrashPhase !== undefined
    || explicit.thrashSuspendedAtTokens !== undefined
    || explicit.prevModel !== undefined
    || explicit.nextModel !== undefined
  ));
  if (!hasExplicitCompactionField && !fromSession) return null;

  const merged = { ...(fromSession || {}), ...(explicit || {}) };

  let lastAssistantModel = '';
  let lastUsage = null;
  if (Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (!m || m.role !== 'assistant' || m.status === 'failed') continue;
      if (!lastAssistantModel) lastAssistantModel = extractMessageModel(m);
      if (!lastUsage) lastUsage = extractMessageTokenUsage(m);
      if (lastAssistantModel && lastUsage) break;
    }
  }

  return {
    estimatedTokens: merged.estimatedTokens,
    storedUsageTokens: merged.storedUsageTokens !== undefined
      ? merged.storedUsageTokens
      : lastUsage?.storedUsageTokens,
    wireRatio: merged.wireRatio,
    contextWindow: merged.contextWindow !== undefined
      ? merged.contextWindow
      : lastUsage?.contextWindow,
    thresholdRatio: merged.thresholdRatio !== undefined
      ? merged.thresholdRatio
      : options?.defaultThresholdRatio,
    prevModel: merged.prevModel || lastAssistantModel || '',
    nextModel: merged.nextModel || readSessionConfiguredModel(session).model || lastAssistantModel || '',
    thrashPhase: merged.thrashPhase,
    thrashSuspendedAtTokens: merged.thrashSuspendedAtTokens,
  };
}

function buildSessionCompactionStatePatch(session, body = {}, entry = null, options = {}) {
  if (!entry || entry.role !== 'assistant') return null;
  if (['failed', 'cancelled', 'stopped', 'interrupted'].includes(entry.status)) return null;

  const prev = session?.compactionState && typeof session.compactionState === 'object'
    ? session.compactionState
    : {};
  const observedModel = String(
    entry.effectiveModel
    || body?.effectiveModel
    || body?.turnTelemetry?.effectiveModel
    || body?.turnTelemetry?.modelObserved
    || '',
  ).trim().slice(0, 120);
  const prevModel = String(prev.prevModel || '').trim();
  const switchedFamily = Boolean(prevModel && observedModel && isCrossModelFamily(prevModel, observedModel));
  const inheritedWindow = !switchedFamily ? finitePos(prev.contextWindow) : null;

  const resolvedUsage = resolveUsageAcrossSources([
    body?.sessionUsage,
    body?.copilotUsage,
    body?.turnTelemetry?.tokenUsage,
  ], inheritedWindow);
  if (!resolvedUsage) return null;

  const storedUsageTokens = resolvedUsage.storedUsageTokens;
  const reportedContextWindow = resolvedUsage.contextWindow;
  const nextContextWindow = reportedContextWindow ?? inheritedWindow;
  const nextStored = storedUsageTokens !== null
    ? Math.round(storedUsageTokens)
    : (!switchedFamily ? finiteNonNeg(prev.storedUsageTokens) : null);

  const rawProfile = String(options?.phaseProfile || session?.phaseProfile || '').trim().toLowerCase();
  const explicitDefault = Number(options?.defaultThresholdRatio);
  const fallbackRatio = Number.isFinite(explicitDefault) && explicitDefault > 0 && explicitDefault <= 1
    ? explicitDefault
    : (rawProfile === 'stackchan' || rawProfile === 'voice' ? STACKCHAN_THRESHOLD_RATIO : DEFAULT_THRESHOLD_RATIO);
  const effectiveRatio = (Number.isFinite(Number(prev.thresholdRatio)) && Number(prev.thresholdRatio) > 0 && Number(prev.thresholdRatio) <= 1)
    ? Number(prev.thresholdRatio)
    : fallbackRatio;

  const patch = {
    ...(finitePos(prev.wireRatio) !== null && !switchedFamily ? { wireRatio: finitePos(prev.wireRatio) } : {}),
    ...(Number.isFinite(Number(prev.thresholdRatio)) && Number(prev.thresholdRatio) > 0 && Number(prev.thresholdRatio) <= 1
      ? { thresholdRatio: Number(prev.thresholdRatio) } : {}),
    ...(nextStored !== null ? { storedUsageTokens: Math.round(nextStored) } : {}),
    ...(nextContextWindow !== null ? { contextWindow: Math.round(nextContextWindow) } : {}),
    ...(observedModel ? { prevModel: observedModel } : (prevModel ? { prevModel } : {})),
    updatedAt: new Date().toISOString(),
  };

  if (String(prev.thrashPhase || '').trim().toLowerCase() === 'suspended') {
    const droppedBelow = nextStored !== null && nextContextWindow !== null
      && nextStored < Math.floor(nextContextWindow * effectiveRatio);
    const staleCrossWindow = switchedFamily && nextContextWindow !== null
      && finiteNonNeg(prev.thrashSuspendedAtTokens) !== null
      && finiteNonNeg(prev.thrashSuspendedAtTokens) > nextContextWindow;
    if (!droppedBelow && !staleCrossWindow) {
      patch.thrashPhase = 'suspended';
      if (finiteNonNeg(prev.thrashSuspendedAtTokens) !== null) {
        patch.thrashSuspendedAtTokens = Math.round(finiteNonNeg(prev.thrashSuspendedAtTokens));
      }
    }
  }

  return patch;
}

module.exports = {
  DEFAULT_THRESHOLD_RATIO,
  STACKCHAN_THRESHOLD_RATIO,
  MAX_REARM_GROWTH_TOKENS,
  REARM_CEILING_RATIO,
  modelTokenizerFamily,
  isCrossModelFamily,
  thrashReArmGrowthTokens,
  thrashReArmThresholdTokens,
  decideTurnCompaction,
  extractSessionCompactionContext,
  buildSessionCompactionStatePatch,
};
