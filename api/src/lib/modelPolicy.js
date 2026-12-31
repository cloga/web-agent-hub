'use strict';

/**
 * Single Source of Truth (SSOT) for agent LLM model ID sanitization,
 * host model-catalog extraction & entitlement matching, session preference
 * resolution, and work-order node model resolution.
 *
 * Architectural invariant: zero-cycle leaf module — must NOT require
 * superMaster.js, chatPreferences.js, sessionQueue.js, or workOrderFollowup*.js.
 */

const MAX_MODEL_ID_LENGTH = 120;
const AUTO_MODEL_TOKEN = 'auto';
const MODEL_ROUTING_MODES = Object.freeze(['tiered', 'host_default']);
const DEFAULT_MODEL_ROUTING_MODE = 'tiered';
const MODEL_TIERS = Object.freeze(['light', 'standard', 'strong']);

const MODEL_TIER_PREFERENCES = Object.freeze({
  light: Object.freeze([
    'gemini-4-neon',
    'gpt-6.1-terra',
    'mai-code-2-flash',
    'gpt-5.6-luna',
    'gpt-6-luna',
  ]),
  standard: Object.freeze([
    'gpt-6.2-sol',
    'gpt-6.3-astra',
    'gpt-6.2-astra',
    'gpt-6.1-sol',
    'gpt-6-sol',
    'claude-sonnet-4.6',
    'claude-sonnet-4.5',
    'gemini-4-neon',
  ]),
  strong: Object.freeze([
    'gpt-6.3-astra',
    'gpt-6.2-sol',
    'gpt-6.2-astra',
    'gpt-6.1-sol',
    'gpt-6.1-terra',
    'gpt-6-sol',
    'claude-opus-4.6',
    'claude-opus-4.5',
    'gemini-4-carbon',
  ]),
});

const AUTO_WAKE_LOW_RISK_MODEL = MODEL_TIER_PREFERENCES.light[0];
const AUTO_WAKE_HIGH_RISK_MODEL = MODEL_TIER_PREFERENCES.strong[0];
const HIGH_RISK_MODEL_PREFERENCES = MODEL_TIER_PREFERENCES.strong;

function isAutoModelId(raw) {
  return typeof raw === 'string' && raw.trim().toLowerCase() === AUTO_MODEL_TOKEN;
}

function sanitizeModelId(raw, { maxLength = MAX_MODEL_ID_LENGTH, rejectAuto = false } = {}) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!cleaned) return '';
  const bounded = maxLength > 0 ? cleaned.slice(0, maxLength).trim() : cleaned;
  if (!bounded) return '';
  if (rejectAuto && bounded.toLowerCase() === AUTO_MODEL_TOKEN) return '';
  return bounded;
}

function extractRawModelId(item, { maxLength = MAX_MODEL_ID_LENGTH, rejectAuto = false } = {}) {
  if (typeof item === 'string') return sanitizeModelId(item, { maxLength, rejectAuto });
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const raw = typeof item.id === 'string' && item.id.trim()
      ? item.id
      : (typeof item.name === 'string' ? item.name : '');
    return sanitizeModelId(raw, { maxLength, rejectAuto });
  }
  return '';
}

function extractHostModelIds(hostRecord, {
  liveOnly = false,
  excludeAuto = false,
  includeAvailableModels = false,
  maxLength = MAX_MODEL_ID_LENGTH,
  limit = 50,
} = {}) {
  if (!hostRecord || typeof hostRecord !== 'object') return [];
  if (liveOnly && (hostRecord.modelsSource !== 'live' || hostRecord.modelsTruncated === true)) {
    return [];
  }
  const sources = includeAvailableModels
    ? [
      ...(Array.isArray(hostRecord.availableModels) ? hostRecord.availableModels : []),
      ...(Array.isArray(hostRecord.models) ? hostRecord.models : []),
    ]
    : (Array.isArray(hostRecord.models) ? hostRecord.models : []);
  if (sources.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const item of sources) {
    const id = extractRawModelId(item, { maxLength, rejectAuto: excludeAuto });
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (limit > 0 && out.length >= limit) break;
  }
  return out;
}

function matchHostModel(hostRecord, candidate, {
  liveOnly = false,
  allowSuffixMatch = false,
  emptyCatalogPolicy = 'fail_open',
  maxLength = MAX_MODEL_ID_LENGTH,
} = {}) {
  const clean = sanitizeModelId(candidate, { maxLength, rejectAuto: true });
  if (!clean) {
    return { matched: false, modelId: '', catalogCount: 0, reason: 'empty_candidate' };
  }
  const catalog = extractHostModelIds(hostRecord, { liveOnly, excludeAuto: true, maxLength });
  if (catalog.length === 0) {
    if (emptyCatalogPolicy === 'fail_open') {
      return { matched: true, modelId: clean, catalogCount: 0, reason: 'empty_catalog_allowed' };
    }
    return {
      matched: false,
      modelId: '',
      catalogCount: 0,
      reason: liveOnly ? 'unconfirmed_live_catalog' : 'empty_catalog',
    };
  }
  const exact = catalog.find((m) => m === clean);
  if (exact) {
    return { matched: true, modelId: exact, catalogCount: catalog.length, reason: 'exact' };
  }
  if (allowSuffixMatch) {
    const suffix = `/${clean}`;
    const bySuffix = catalog.find((m) => m.endsWith(suffix));
    if (bySuffix) {
      return { matched: true, modelId: bySuffix, catalogCount: catalog.length, reason: 'suffix' };
    }
  }
  return { matched: false, modelId: '', catalogCount: catalog.length, reason: 'not_entitled' };
}

function readSessionConfiguredModel(session) {
  const pref = session && typeof session === 'object' ? session.chatPreferences?.model?.value : null;
  if (pref && typeof pref === 'object') {
    if (pref.mode === 'automatic') {
      return { mode: 'automatic', model: '', source: 'chatPreferences' };
    }
    if (pref.mode === 'pinned') {
      const id = sanitizeModelId(pref.id);
      if (isAutoModelId(id)) {
        return { mode: 'automatic', model: '', source: 'chatPreferences' };
      }
      if (id) {
        return { mode: 'pinned', model: id, source: 'chatPreferences' };
      }
    }
  }
  const legacy = sanitizeModelId(session && typeof session === 'object' ? session.preferredModel : '');
  if (isAutoModelId(legacy)) {
    return { mode: 'automatic', model: '', source: 'preferredModel' };
  }
  if (legacy) {
    return { mode: 'pinned', model: legacy, source: 'preferredModel' };
  }
  return { mode: 'unset', model: '', source: 'none' };
}

function resolveEffectiveHostModel(preferredModel, hostRecord = null, {
  allowSuffixMatch = false,
  emptyCatalogPolicy = 'fail_open',
  maxLength = MAX_MODEL_ID_LENGTH,
} = {}) {
  const pref = sanitizeModelId(preferredModel, { maxLength });
  if (!pref || isAutoModelId(pref)) {
    return { preferredModel: '', effectiveModel: '', fallback: false, reason: '' };
  }
  const matched = matchHostModel(hostRecord, pref, {
    liveOnly: false,
    allowSuffixMatch,
    emptyCatalogPolicy,
    maxLength,
  });
  if (matched.matched) {
    return { preferredModel: pref, effectiveModel: matched.modelId, fallback: false, reason: '' };
  }
  return {
    preferredModel: pref,
    effectiveModel: '',
    fallback: true,
    reason: `当前承载宿主不支持首选模型「${pref}」，已自动降级为宿主默认模型（原偏好已保留，切回支持节点后自动恢复）。`,
  };
}

function resolveSessionModel({
  session,
  host = null,
  bodyModel = '',
  validateAgainstHost = null,
  validateExplicit = false,
} = {}) {
  const shouldValidate = validateAgainstHost === null
    ? Boolean(session && session.isSuperMaster)
    : Boolean(validateAgainstHost);
  const rawExplicit = sanitizeModelId(bodyModel);
  if (rawExplicit) {
    if (isAutoModelId(rawExplicit)) {
      return {
        explicitModel: '',
        effectiveModel: '',
        useHostDefaultModel: true,
        fallback: false,
        reason: '',
        source: 'explicit_auto',
      };
    }
    if (validateExplicit && shouldValidate) {
      const checked = resolveEffectiveHostModel(rawExplicit, host);
      return {
        ...checked,
        explicitModel: checked.effectiveModel,
        useHostDefaultModel: Boolean(checked.fallback),
        source: 'explicit',
      };
    }
    return {
      explicitModel: rawExplicit,
      effectiveModel: rawExplicit,
      useHostDefaultModel: false,
      fallback: false,
      reason: '',
      source: 'explicit',
    };
  }

  const configured = readSessionConfiguredModel(session);
  if (configured.mode === 'automatic') {
    return {
      explicitModel: '',
      effectiveModel: '',
      useHostDefaultModel: true,
      fallback: false,
      reason: '',
      source: configured.source,
    };
  }
  if (configured.mode === 'unset') {
    return {
      explicitModel: '',
      effectiveModel: '',
      useHostDefaultModel: false,
      fallback: false,
      reason: '',
      source: 'none',
    };
  }
  if (!shouldValidate) {
    return {
      explicitModel: '',
      effectiveModel: configured.model,
      useHostDefaultModel: false,
      fallback: false,
      reason: '',
      source: configured.source,
    };
  }
  const checked = resolveEffectiveHostModel(configured.model, host);
  return {
    ...checked,
    explicitModel: '',
    useHostDefaultModel: Boolean(checked.fallback && configured.source === 'chatPreferences'),
    source: configured.source,
  };
}

function resolveWorkOrderNodeModel({
  hostId = '',
  modelOverride = '',
  modelOverrides = null,
  participantModel = '',
  maxLength = MAX_MODEL_ID_LENGTH,
} = {}) {
  const hid = typeof hostId === 'string' ? hostId.trim() : '';
  if (hid && modelOverrides && typeof modelOverrides === 'object' && !Array.isArray(modelOverrides)) {
    const perHost = sanitizeModelId(modelOverrides[hid], { maxLength, rejectAuto: true });
    if (perHost) return perHost;
  }
  const single = sanitizeModelId(modelOverride, { maxLength, rejectAuto: true });
  if (single) return single;
  return sanitizeModelId(participantModel, { maxLength, rejectAuto: true });
}

function resolveHostDefaultModel(hostRecord, {
  allowFirstFallback = false,
  maxLength = MAX_MODEL_ID_LENGTH,
} = {}) {
  const explicit = sanitizeModelId(hostRecord && typeof hostRecord === 'object' ? hostRecord.defaultModel : '', {
    maxLength,
    rejectAuto: true,
  });
  if (explicit) return explicit;
  if (!allowFirstFallback) return '';
  const models = extractHostModelIds(hostRecord, {
    excludeAuto: true,
    includeAvailableModels: true,
    maxLength,
  });
  return models[0] || '';
}

function normalizeModelRoutingMode(raw) {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return MODEL_ROUTING_MODES.includes(val) ? val : DEFAULT_MODEL_ROUTING_MODE;
}

function classifyTaskModelTier({
  role = 'dispatch_task',
  tier = '',
  reasoningEffort = '',
  riskClass = '',
  isHighRisk = false,
  isLight = false,
} = {}) {
  const explicitTier = typeof tier === 'string' ? tier.trim().toLowerCase() : '';
  if (MODEL_TIERS.includes(explicitTier)) {
    return { tier: explicitTier, reason: 'explicit_tier' };
  }
  const cleanRisk = typeof riskClass === 'string' ? riskClass.trim().toLowerCase() : '';
  if (cleanRisk === 'high' || isHighRisk === true) {
    return { tier: 'strong', reason: cleanRisk === 'high' ? 'high_risk_class' : 'high_risk_signal' };
  }
  if (cleanRisk === 'low' || isLight === true) {
    return { tier: 'light', reason: cleanRisk === 'low' ? 'low_risk_class' : 'light_signal' };
  }
  const cleanRole = typeof role === 'string' ? role.trim().toLowerCase() : 'dispatch_task';
  const effort = typeof reasoningEffort === 'string' ? reasoningEffort.trim().toLowerCase() : '';

  if (cleanRole === 'ask_agents') {
    if (effort === 'xhigh' || effort === 'max') return { tier: 'strong', reason: 'ask_xhigh' };
    if (effort === 'medium' || effort === 'high') return { tier: 'standard', reason: 'ask_analysis' };
    return { tier: 'light', reason: 'ask_lookup' };
  }
  if (cleanRole === 'auto_wake') {
    if (effort === 'high' || effort === 'xhigh' || effort === 'max') return { tier: 'strong', reason: 'wake_high_risk' };
    return { tier: 'light', reason: 'wake_low_risk' };
  }
  if (cleanRole === 'lead_triage') {
    if (effort === 'xhigh' || effort === 'max') return { tier: 'strong', reason: 'triage_xhigh' };
    if (effort === 'low') return { tier: 'light', reason: 'triage_low' };
    return { tier: 'standard', reason: 'triage_standard' };
  }
  // dispatch_task / verifier / default
  if (effort === 'xhigh' || effort === 'max') return { tier: 'strong', reason: `${cleanRole}_xhigh` };
  if (effort === 'low' || effort === 'medium') return { tier: 'light', reason: `${cleanRole}_light` };
  return { tier: 'standard', reason: `${cleanRole}_standard` };
}

function resolveTaskModelRouting({
  role = 'dispatch_task',
  tier = '',
  reasoningEffort = '',
  riskClass = '',
  isHighRisk = false,
  isLight = false,
  hostRecord = null,
  explicitModel = '',
  participantModel = '',
  session = null,
  policy = null,
  preferSessionPinned = false,
} = {}) {
  const classified = classifyTaskModelTier({ role, tier, reasoningEffort, riskClass, isHighRisk, isLight });
  const targetTier = classified.tier;

  // 1. Explicit per-dispatch override always wins.
  const cleanExplicit = sanitizeModelId(explicitModel, { rejectAuto: true });
  if (cleanExplicit) {
    return {
      model: cleanExplicit,
      tier: targetTier,
      source: 'explicit_override',
      code: 'OK',
      requestedModel: cleanExplicit,
      useHostDefaultModel: false,
      reason: 'explicit_model_override',
    };
  }

  // 2. Group-room static participant config wins over automatic tiering.
  const cleanParticipant = sanitizeModelId(participantModel, { rejectAuto: true });
  if (cleanParticipant) {
    return {
      model: cleanParticipant,
      tier: targetTier,
      source: 'participant_config',
      code: 'OK',
      requestedModel: cleanParticipant,
      useHostDefaultModel: false,
      reason: 'participant_config',
    };
  }

  // 3. Optional session pinned preference (e.g., Chief/Project Lead Verifier or Lead Triage).
  const configured = preferSessionPinned && session ? readSessionConfiguredModel(session) : { mode: 'unset', model: '', source: 'none' };
  let sessionFallbackFromPinned = false;
  if (preferSessionPinned && configured.mode === 'pinned' && configured.model) {
    const checked = resolveEffectiveHostModel(configured.model, hostRecord, { emptyCatalogPolicy: 'fail_open' });
    if (!checked.fallback && checked.effectiveModel) {
      return {
        model: checked.effectiveModel,
        tier: targetTier,
        source: 'session_pinned',
        code: 'OK',
        requestedModel: configured.model,
        useHostDefaultModel: false,
        reason: configured.source,
      };
    }
    sessionFallbackFromPinned = true;
  }
  const wantsHostDefaultFlag = configured.mode === 'automatic'
    || (sessionFallbackFromPinned && configured.source === 'chatPreferences');

  // 4. Owner policy switch: allow reverting all automatic tiering back to host default.
  const routingMode = normalizeModelRoutingMode(policy?.modelRoutingMode);
  if (routingMode === 'host_default') {
    return {
      model: '',
      tier: targetTier,
      source: 'host_default_policy',
      code: 'HOST_DEFAULT_POLICY',
      requestedModel: '',
      useHostDefaultModel: wantsHostDefaultFlag,
      reason: 'policy_host_default',
    };
  }

  // 5. Live-entitlement-verified tier selection (safe fallback to host default when not live).
  const liveCatalog = extractHostModelIds(hostRecord, { liveOnly: true, excludeAuto: true });
  const preferences = MODEL_TIER_PREFERENCES[targetTier] || MODEL_TIER_PREFERENCES.standard;
  const preferredPrimary = preferences[0] || '';
  if (liveCatalog.length === 0) {
    return {
      model: '',
      tier: targetTier,
      source: 'host_default_fallback',
      code: 'MODEL_ENTITLEMENT_UNCONFIRMED',
      requestedModel: preferredPrimary,
      useHostDefaultModel: wantsHostDefaultFlag,
      reason: 'models_not_live',
    };
  }

  for (let i = 0; i < preferences.length; i += 1) {
    const candidate = preferences[i];
    const matched = matchHostModel(hostRecord, candidate, {
      liveOnly: true,
      allowSuffixMatch: true,
      emptyCatalogPolicy: 'fail_closed',
    });
    if (matched.matched && matched.modelId) {
      return {
        model: matched.modelId,
        tier: targetTier,
        source: 'auto_tier',
        code: i === 0 ? 'OK' : 'OK_TIER_FALLBACK',
        requestedModel: candidate,
        useHostDefaultModel: false,
        reason: classified.reason,
      };
    }
  }

  return {
    model: '',
    tier: targetTier,
    source: 'host_default_fallback',
    code: 'TIER_MODEL_UNENTITLED',
    requestedModel: preferredPrimary,
    useHostDefaultModel: wantsHostDefaultFlag,
    reason: 'no_entitled_tier_model',
  };
}

function summarizeModelRouting(routing) {
  if (!routing || typeof routing !== 'object') return undefined;
  return {
    tier: routing.tier || 'standard',
    source: routing.source || 'host_default_fallback',
    code: routing.code || 'OK',
    ...(routing.model ? { model: routing.model } : {}),
    ...(routing.reason ? { reason: routing.reason } : {}),
  };
}

module.exports = {
  MAX_MODEL_ID_LENGTH,
  AUTO_MODEL_TOKEN,
  MODEL_ROUTING_MODES,
  DEFAULT_MODEL_ROUTING_MODE,
  MODEL_TIERS,
  MODEL_TIER_PREFERENCES,
  AUTO_WAKE_LOW_RISK_MODEL,
  AUTO_WAKE_HIGH_RISK_MODEL,
  HIGH_RISK_MODEL_PREFERENCES,
  isAutoModelId,
  sanitizeModelId,
  extractHostModelIds,
  matchHostModel,
  readSessionConfiguredModel,
  resolveEffectiveHostModel,
  resolveSessionModel,
  resolveWorkOrderNodeModel,
  resolveHostDefaultModel,
  normalizeModelRoutingMode,
  classifyTaskModelTier,
  resolveTaskModelRouting,
  summarizeModelRouting,
};
