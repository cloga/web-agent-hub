'use strict';

const { isPlainObject } = require('./pageContext');
const { resolveSuperMasterEffectiveModel } = require('./superMaster');
const { CONCRETE_REASONING_EFFORTS } = require('./superMasterReasoning');

const DIRECT_CHAT_CONCRETE_EFFORTS = Object.freeze(['none', ...CONCRETE_REASONING_EFFORTS]);
const DIRECT_CHAT_REASONING_EFFORTS = Object.freeze([...DIRECT_CHAT_CONCRETE_EFFORTS, 'auto', 'model-default']);
const DIRECT_CHAT_REASONING_ADAPTERS = new Set(['copilot-cli', 'dsh']);
const CONTEXT_TIERS = Object.freeze(['default', 'long_context']);
const CONTEXT_TIER_ADAPTERS = new Set(['copilot-cli']);

function hasKeys(value, ...keys) {
  return isPlainObject(value) && Object.keys(value).length === keys.length
    && keys.every((key) => Object.hasOwn(value, key));
}

function isPreferenceValue(field, value) {
  if (value === null) return true;
  if (!isPlainObject(value)) return false;
  if (field === 'model') {
    if (value.mode === 'automatic') return hasKeys(value, 'mode');
    return value.mode === 'pinned' && hasKeys(value, 'mode', 'id')
      && typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 256
      && value.id.trim() === value.id && !/[\u0000-\u001f\u007f]/.test(value.id);
  }
  if (field === 'contextTier') {
    return CONTEXT_TIERS.includes(value.mode) && hasKeys(value, 'mode');
  }
  if (value.mode === 'adaptive' || value.mode === 'model-default') return hasKeys(value, 'mode');
  return value.mode === 'pinned' && hasKeys(value, 'mode', 'effort')
    && DIRECT_CHAT_CONCRETE_EFFORTS.includes(value.effort);
}

function parseChatPreferenceEdits(input) {
  if (!isPlainObject(input)) return null;
  const edits = Object.entries(input);
  return edits.length > 0 && edits.every(([field, edit]) =>
    (field === 'model' || field === 'reasoning' || field === 'contextTier') && hasKeys(edit, 'expectedRevision', 'value')
    && Number.isSafeInteger(edit.expectedRevision) && edit.expectedRevision >= 0
    && isPreferenceValue(field, edit.value)) ? edits : null;
}

function applyChatPreferenceEdits(current, edits) {
  const next = { ...current };
  for (const [field, { expectedRevision, value }] of edits) {
    const revision = current?.[field]?.revision ?? 0;
    if (revision !== expectedRevision) return null;
    next[field] = { revision: revision + 1, value };
  }
  return next;
}

function parseInitialChatPreferences(input) {
  const edits = parseChatPreferenceEdits(input);
  return edits ? applyChatPreferenceEdits(undefined, edits) : null;
}

function resolveSessionModelPreference({ session, host, bodyModel }) {
  const explicitModel = bodyModel ? String(bodyModel).trim().slice(0, 80) : '';
  if (explicitModel) return { explicitModel, effectiveModel: explicitModel };
  const preference = session.chatPreferences?.model?.value;
  if (preference?.mode === 'automatic') return { effectiveModel: '', useHostDefaultModel: true };
  const model = preference?.mode === 'pinned' ? preference.id : session.preferredModel || '';
  if (!session.isSuperMaster) return { effectiveModel: model };
  const result = resolveSuperMasterEffectiveModel(model, host);
  return { ...result, useHostDefaultModel: result.fallback && preference?.mode === 'pinned' };
}

function withSuperMasterEffectiveModel(session, host) {
  if (!session.isSuperMaster) return session;
  const { effectiveModel, reason } = resolveSessionModelPreference({ session, host });
  return { ...session, effectiveModel, modelFallbackNotice: reason || '' };
}

function resolveDirectChatReasoning({ session, hostAdapterType = '', bodyReasoningEffort } = {}) {
  const adapter = String(hostAdapterType || session?.agentType || '').trim().toLowerCase();
  const rawOverride = bodyReasoningEffort !== undefined && bodyReasoningEffort !== null
    ? String(bodyReasoningEffort).trim().toLowerCase()
    : '';
  if (rawOverride) {
    if (!DIRECT_CHAT_REASONING_EFFORTS.includes(rawOverride)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_REASONING_EFFORT',
        error: `单聊推理深度（reasoningEffort）无效（仅支持 ${DIRECT_CHAT_REASONING_EFFORTS.join(' / ')}）。`,
      };
    }
    if (DIRECT_CHAT_CONCRETE_EFFORTS.includes(rawOverride)) {
      if (!DIRECT_CHAT_REASONING_ADAPTERS.has(adapter)) {
        return {
          ok: false,
          status: 400,
          code: 'REASONING_EFFORT_UNSUPPORTED',
          error: '当前宿主机运行时暂不支持调整单聊推理深度。',
        };
      }
      return { ok: true, reasoningEffort: rawOverride, isOneTurnOverride: true, selectedMode: rawOverride };
    }
    return { ok: true, reasoningEffort: '', isOneTurnOverride: true, selectedMode: 'auto' };
  }
  const pref = session?.chatPreferences?.reasoning?.value;
  if (DIRECT_CHAT_REASONING_ADAPTERS.has(adapter) && pref && pref.mode === 'pinned' && DIRECT_CHAT_CONCRETE_EFFORTS.includes(pref.effort)) {
    return { ok: true, reasoningEffort: pref.effort, isOneTurnOverride: false, selectedMode: pref.effort };
  }
  return {
    ok: true,
    reasoningEffort: '',
    isOneTurnOverride: false,
    selectedMode: DIRECT_CHAT_REASONING_ADAPTERS.has(adapter) ? 'auto' : '',
  };
}

function resolveSessionContextTier({ session, hostAdapterType = '', bodyContextTier } = {}) {
  const adapter = String(hostAdapterType || session?.agentType || '').trim().toLowerCase();
  const rawOverride = bodyContextTier !== undefined && bodyContextTier !== null
    ? String(bodyContextTier).trim().toLowerCase()
    : '';
  if (rawOverride) {
    if (!CONTEXT_TIERS.includes(rawOverride)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_CONTEXT_TIER',
        error: `上下文窗口（contextTier）无效（仅支持 ${CONTEXT_TIERS.join(' / ')}）。`,
      };
    }
    if (rawOverride === 'long_context' && !CONTEXT_TIER_ADAPTERS.has(adapter)) {
      return {
        ok: false,
        status: 400,
        code: 'CONTEXT_TIER_UNSUPPORTED',
        error: '当前宿主机运行时暂不支持长上下文（1M）。',
      };
    }
    return { ok: true, contextTier: CONTEXT_TIER_ADAPTERS.has(adapter) ? rawOverride : '' };
  }
  const pref = session?.chatPreferences?.contextTier?.value;
  if (CONTEXT_TIER_ADAPTERS.has(adapter) && pref && CONTEXT_TIERS.includes(pref.mode)) {
    return { ok: true, contextTier: pref.mode };
  }
  return { ok: true, contextTier: '' };
}

function contextTierPayloadForSession(session, hostMap, nodeMap) {
  const adapter = hostMap?.get?.(session?.hostId)?.adapterType || nodeMap?.get?.(session?.hostId)?.adapterType || session?.agentType || '';
  const { contextTier } = resolveSessionContextTier({ session, hostAdapterType: adapter });
  return contextTier ? { contextTier } : {};
}

async function resolveQueuedContextTier(store, session, bodyContextTier) {
  if (bodyContextTier === undefined || bodyContextTier === null || String(bodyContextTier).trim() === '') {
    return { ok: true, contextTier: '' };
  }
  const host = typeof store?.getHost === 'function' ? await store.getHost(session.hostId).catch(() => null) : null;
  const node = !host?.adapterType && typeof store?.getAgentNode === 'function'
    ? await store.getAgentNode(session.hostId).catch(() => null) : null;
  return resolveSessionContextTier({
    session,
    hostAdapterType: host?.adapterType || node?.adapterType || session.agentType || '',
    bodyContextTier,
  });
}

function projectLeadReasoningMode(session, policyEffort) {
  const preference = session.chatPreferences?.reasoning?.value;
  if (preference?.mode === 'adaptive') return 'adaptive';
  if (preference?.mode === 'model-default') return 'auto';
  if (preference?.mode === 'pinned') return preference.effort;
  return policyEffort;
}

module.exports = {
  DIRECT_CHAT_REASONING_EFFORTS,
  DIRECT_CHAT_REASONING_ADAPTERS,
  CONTEXT_TIERS,
  CONTEXT_TIER_ADAPTERS,
  isPreferenceValue,
  parseChatPreferenceEdits,
  applyChatPreferenceEdits,
  parseInitialChatPreferences,
  resolveSessionModelPreference,
  withSuperMasterEffectiveModel,
  resolveDirectChatReasoning,
  resolveSessionContextTier,
  contextTierPayloadForSession,
  resolveQueuedContextTier,
  projectLeadReasoningMode,
};
