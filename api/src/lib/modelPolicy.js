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

module.exports = {
  MAX_MODEL_ID_LENGTH,
  AUTO_MODEL_TOKEN,
  isAutoModelId,
  sanitizeModelId,
  extractHostModelIds,
  matchHostModel,
  readSessionConfiguredModel,
  resolveEffectiveHostModel,
  resolveSessionModel,
  resolveWorkOrderNodeModel,
  resolveHostDefaultModel,
};
