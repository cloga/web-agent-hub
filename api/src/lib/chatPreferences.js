'use strict';

const { isPlainObject } = require('./pageContext');
const { CONCRETE_REASONING_EFFORTS, SUPER_MASTER_REASONING_EFFORTS } = require('./superMasterReasoning');

const DIRECT_CHAT_REASONING_EFFORTS = Object.freeze([...CONCRETE_REASONING_EFFORTS, 'auto', 'model-default']);
const DIRECT_CHAT_REASONING_ADAPTERS = new Set(['copilot-cli', 'dsh']);
const COMPUTE_AXES = Object.freeze(['account', 'model', 'reasoningEffort']);
const ACCOUNT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const isModelId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 256
  && id.trim() === id && !/[\u0000-\u001f\u007f]/.test(id);

function normalizeComputeEffort(effort) {
  if (typeof effort !== 'string') return effort ?? undefined;
  const normalized = effort.trim().toLowerCase();
  return normalized === 'adaptive' || normalized === 'model-default' ? 'auto' : normalized || undefined;
}

function hasKeys(value, ...keys) {
  return isPlainObject(value) && Object.keys(value).length === keys.length
    && keys.every((key) => Object.hasOwn(value, key));
}

function isPreferenceValue(field, value) {
  if (value === null) return true;
  if (!isPlainObject(value)) return false;
  if (field === 'model' || field === 'account') {
    if (value.mode === 'automatic') return hasKeys(value, 'mode');
    return value.mode === 'pinned' && hasKeys(value, 'mode', 'id')
      && value.id !== 'auto' && (field === 'account'
        ? typeof value.id === 'string' && ACCOUNT_ID.test(value.id) : isModelId(value.id));
  }
  if (value.mode === 'adaptive' || value.mode === 'model-default') return hasKeys(value, 'mode');
  return value.mode === 'pinned' && hasKeys(value, 'mode', 'effort')
    && CONCRETE_REASONING_EFFORTS.includes(value.effort);
}

function parseChatPreferenceEdits(input) {
  if (!isPlainObject(input)) return null;
  const edits = Object.entries(input);
  return edits.length > 0 && edits.every(([field, edit]) =>
    (field === 'account' || field === 'model' || field === 'reasoning') && hasKeys(edit, 'expectedRevision', 'value')
    && Number.isSafeInteger(edit.expectedRevision) && edit.expectedRevision >= 0
    && isPreferenceValue(field, edit.value)) ? edits : null;
}

function mergeComputeSelection(body = {}, preferences, preferredModel = '') {
  const nested = body.computeSelection;
  const accountPref = preferences?.account?.value;
  if ((!Object.hasOwn(body, 'account') || body.account == null)
    && !Object.hasOwn(body, 'computeSelection') && !accountPref) return { ok: true };
  const invalid = (axis) => ({
    ok: false, status: 400, code: 'INVALID_COMPUTE_SELECTION', axis,
    error: 'Invalid or conflicting Account / Model / Reasoning selection.',
  });
  if (Object.hasOwn(body, 'computeSelection')
    && (!isPlainObject(nested) || Object.keys(nested).some((key) => !COMPUTE_AXES.includes(key)))) return invalid();
  const modelPref = preferences?.model?.value;
  const reasoningPref = preferences?.reasoning?.value;
  const defaults = {
    account: accountPref?.mode === 'pinned' ? accountPref.id : 'auto',
    model: modelPref?.mode === 'pinned' ? modelPref.id
      : (!modelPref && isModelId(preferredModel) ? preferredModel : 'auto'),
    reasoningEffort: reasoningPref?.mode === 'pinned' ? reasoningPref.effort : 'auto',
  };
  const selection = {};
  for (const axis of COMPUTE_AXES) {
    const top = axis === 'reasoningEffort' ? normalizeComputeEffort(body[axis]) : body[axis] === '' ? undefined : body[axis] ?? undefined;
    const inner = axis === 'reasoningEffort' ? normalizeComputeEffort(nested?.[axis]) : nested?.[axis] ?? undefined;
    if (top !== undefined && inner !== undefined && top !== inner) return invalid(axis);
    const value = inner !== undefined ? inner : top !== undefined ? top : defaults[axis];
    if (value !== 'auto' && !(typeof value === 'string' && (axis === 'account' ? ACCOUNT_ID.test(value)
      : axis === 'model' ? isModelId(value) : CONCRETE_REASONING_EFFORTS.includes(value)))) return invalid(axis);
    selection[axis] = value;
  }
  return { ok: true, selection };
}

function supportsComputeSelection(host) {
  return host?.adapterType === 'copilot-cli' && host.controlPlane?.copilotComputeRouting === true;
}

function computeConflictMeta(value) {
  const { axis, reason } = value || {};
  return COMPUTE_AXES.includes(axis) && typeof reason === 'string' && /^[a-z_]{1,48}$/.test(reason)
    ? { axis, reason } : null;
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
    if (CONCRETE_REASONING_EFFORTS.includes(rawOverride)) {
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
  if (DIRECT_CHAT_REASONING_ADAPTERS.has(adapter) && pref && pref.mode === 'pinned' && CONCRETE_REASONING_EFFORTS.includes(pref.effort)) {
    return { ok: true, reasoningEffort: pref.effort, isOneTurnOverride: false, selectedMode: pref.effort };
  }
  return { ok: true, reasoningEffort: '', isOneTurnOverride: false, selectedMode: '' };
}

function resolveTurnCompute({ body, session, host, nodeAdapterType, isDirectChatTurn, deliveryMode }) {
  const compute = mergeComputeSelection(body, session.chatPreferences, session.preferredModel);
  if (!compute.ok) return compute;
  const { selection } = compute;
  if (selection && (!supportsComputeSelection(host)
    || (!isDirectChatTurn && !session.isSuperMaster) || deliveryMode === 'steer')) {
    return { ok: false, status: 409, code: 'COPILOT_COMPUTE_CONFLICT',
      axis: 'account', reason: 'unsupported_runtime', error: 'This turn requires a host with scoped Copilot compute routing.' };
  }
  const superMasterTurnReasoningOverride = session.isSuperMaster
    ? (selection?.reasoningEffort ?? String(body.reasoningEffort ?? '').trim().toLowerCase())
    : '';
  if (!selection && superMasterTurnReasoningOverride
    && !SUPER_MASTER_REASONING_EFFORTS.includes(superMasterTurnReasoningOverride)) {
    return {
      ok: false, status: 400, code: 'INVALID_REASONING_EFFORT',
      error: `推理深度（reasoningEffort）无效（仅支持 ${SUPER_MASTER_REASONING_EFFORTS.join(' / ')}）。`,
    };
  }
  let directChatReasoningEffort = '';
  if (isDirectChatTurn && !selection) {
    const direct = resolveDirectChatReasoning({
      session,
      hostAdapterType: host?.adapterType || nodeAdapterType || session.agentType,
      bodyReasoningEffort: body.reasoningEffort,
    });
    if (!direct.ok) return direct;
    directChatReasoningEffort = direct.reasoningEffort;
  }
  return { ok: true, selection, superMasterTurnReasoningOverride, directChatReasoningEffort };
}

module.exports = {
  DIRECT_CHAT_REASONING_EFFORTS,
  COMPUTE_AXES,
  parseChatPreferenceEdits,
  applyChatPreferenceEdits,
  mergeComputeSelection,
  supportsComputeSelection,
  computeConflictMeta,
  resolveDirectChatReasoning,
  resolveTurnCompute,
};
