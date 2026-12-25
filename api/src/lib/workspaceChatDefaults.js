'use strict';

const {
  CONTEXT_TIERS,
  CONTEXT_TIER_ADAPTERS,
  DIRECT_CHAT_REASONING_ADAPTERS,
  isPreferenceValue,
} = require('./chatPreferences');
const { isPlainObject } = require('./pageContext');

const PREFERENCE_FIELDS = Object.freeze(['model', 'reasoning', 'contextTier']);
const MAX_DEFAULT_ENTRIES = 120;
const MAX_DEFAULTS_JSON_CHARS = 24_000;
const SAVE_MAX_RETRIES = 3;

function normalizeWorkspaceScope(workspaceId) {
  const clean = typeof workspaceId === 'string' ? workspaceId.trim().slice(0, 80) : '';
  return clean && clean !== '__ungrouped__' ? clean : '';
}

function hostDefaultKey(hostId) {
  return `host:${encodeURIComponent(String(hostId || '').trim())}`;
}

function workspaceDefaultKey(hostId, workspaceId) {
  const ws = normalizeWorkspaceScope(workspaceId);
  return ws ? `ws:${encodeURIComponent(String(hostId || '').trim())}:${encodeURIComponent(ws)}` : '';
}

function isDirectChatDefaultScope(session) {
  return Boolean(
    session
    && session.memberId
    && session.hostId
    && session.kind !== 'room'
    && !session.isSuperMaster
    && !session.sessionRole
    && !session.workOrderId
    && !session.dshSessionId
    && !session.archivedAt
    && !session.rolloverTargetId,
  );
}

function isDirectChatDefaultValue(field, value) {
  if (!PREFERENCE_FIELDS.includes(field) || !isPreferenceValue(field, value)) return false;
  if (value === null) return true;
  if (field === 'reasoning' && value.mode === 'adaptive') return false;
  return true;
}

function collectSupportedHostModels(hostRecord) {
  const ids = new Set();
  const add = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const id = typeof item === 'string' ? item.trim() : String(item?.id || item?.name || '').trim();
      if (id) ids.add(id);
    }
  };
  add(hostRecord?.models);
  if (Array.isArray(hostRecord?.subModes)) {
    for (const sub of hostRecord.subModes) add(sub?.models);
  }
  return ids;
}

function isCompatibleInheritedValue(field, value, { adapterType, supportedModels }) {
  if (!value || !isDirectChatDefaultValue(field, value)) return false;
  if (field === 'model') {
    if (value.mode === 'automatic') return true;
    if (value.mode !== 'pinned') return false;
    return supportedModels.size === 0 || supportedModels.has(value.id);
  }
  if (field === 'reasoning') {
    return DIRECT_CHAT_REASONING_ADAPTERS.has(adapterType);
  }
  if (field === 'contextTier') {
    return CONTEXT_TIER_ADAPTERS.has(adapterType) && CONTEXT_TIERS.includes(value.mode);
  }
  return false;
}

function pruneDefaultEntries(entries) {
  const pairs = Object.entries(isPlainObject(entries) ? entries : {})
    .filter(([, entry]) => isPlainObject(entry) && PREFERENCE_FIELDS.some((field) => entry[field] !== undefined));
  pairs.sort((a, b) => String(b[1].updatedAt || '').localeCompare(String(a[1].updatedAt || '')));
  const kept = pairs.slice(0, MAX_DEFAULT_ENTRIES);
  while (kept.length > 0 && JSON.stringify(Object.fromEntries(kept)).length > MAX_DEFAULTS_JSON_CHARS) {
    kept.pop();
  }
  return Object.fromEntries(kept);
}

function applyEditsToEntry(existing, edits, nowIso) {
  const next = isPlainObject(existing) ? { ...existing } : {};
  let touched = false;
  for (const [field, { value }] of edits) {
    if (!isDirectChatDefaultValue(field, value)) continue;
    if (value === null) delete next[field];
    else next[field] = value;
    touched = true;
  }
  if (!touched) return existing || null;
  if (!PREFERENCE_FIELDS.some((field) => next[field] !== undefined)) return null;
  next.updatedAt = nowIso;
  return next;
}

async function recordDirectChatPreferenceDefaults(store, session, edits) {
  if (!isDirectChatDefaultScope(session) || !Array.isArray(edits) || edits.length === 0) return false;
  if (typeof store?.getChatPreferenceDefaults !== 'function'
    || typeof store?.saveChatPreferenceDefaults !== 'function') return false;

  const keys = [hostDefaultKey(session.hostId)];
  const wsKey = workspaceDefaultKey(session.hostId, session.workspaceId);
  if (wsKey) keys.push(wsKey);

  const nowIso = new Date().toISOString();
  for (let attempt = 0; attempt < SAVE_MAX_RETRIES; attempt++) {
    try {
      const record = await store.getChatPreferenceDefaults(session.memberId);
      const revision = Number(record?.revision || 0);
      const nextEntries = isPlainObject(record?.entries) ? { ...record.entries } : {};
      for (const key of keys) {
        const merged = applyEditsToEntry(nextEntries[key], edits, nowIso);
        if (merged) nextEntries[key] = merged;
        else delete nextEntries[key];
      }
      const saved = await store.saveChatPreferenceDefaults(
        session.memberId,
        revision,
        pruneDefaultEntries(nextEntries),
      );
      if (saved) return true;
    } catch (error) {
      console.warn('[chat-defaults] Failed to persist direct-chat preference defaults:', error.message);
      return false;
    }
  }
  return false;
}

async function resolveInheritedChatPreferences(store, {
  memberId,
  hostId,
  workspaceId = '',
  hostRecord = null,
  resolvedAdapterType = '',
  explicitChatPreferences = null,
  isSuperMaster = false,
  dshSessionId = '',
  sessionRole = '',
} = {}) {
  const base = isPlainObject(explicitChatPreferences) ? { ...explicitChatPreferences } : {};
  if (isSuperMaster || dshSessionId || sessionRole || !memberId || !hostId) {
    return Object.keys(base).length > 0 ? base : null;
  }
  if (typeof store?.getChatPreferenceDefaults !== 'function') {
    return Object.keys(base).length > 0 ? base : null;
  }

  let record;
  try {
    record = await store.getChatPreferenceDefaults(memberId);
  } catch (error) {
    console.warn('[chat-defaults] Failed to load direct-chat preference defaults:', error.message);
    return Object.keys(base).length > 0 ? base : null;
  }
  const entries = isPlainObject(record?.entries) ? record.entries : null;
  if (!entries) return Object.keys(base).length > 0 ? base : null;

  const wsKey = workspaceDefaultKey(hostId, workspaceId);
  const wsEntry = wsKey && isPlainObject(entries[wsKey]) ? entries[wsKey] : null;
  const hostEntry = isPlainObject(entries[hostDefaultKey(hostId)]) ? entries[hostDefaultKey(hostId)] : null;
  if (!wsEntry && !hostEntry) return Object.keys(base).length > 0 ? base : null;

  const adapterType = String(resolvedAdapterType || '').trim().toLowerCase();
  const supportedModels = collectSupportedHostModels(hostRecord);

  for (const field of PREFERENCE_FIELDS) {
    if (Object.hasOwn(base, field)) continue;
    const candidates = [wsEntry?.[field], hostEntry?.[field]];
    for (const candidate of candidates) {
      if (candidate === undefined) continue;
      if (isCompatibleInheritedValue(field, candidate, { adapterType, supportedModels })) {
        base[field] = { revision: 1, value: structuredClone(candidate) };
        break;
      }
    }
  }
  return Object.keys(base).length > 0 ? base : null;
}

module.exports = {
  MAX_DEFAULT_ENTRIES,
  MAX_DEFAULTS_JSON_CHARS,
  normalizeWorkspaceScope,
  hostDefaultKey,
  workspaceDefaultKey,
  isDirectChatDefaultScope,
  recordDirectChatPreferenceDefaults,
  resolveInheritedChatPreferences,
};
