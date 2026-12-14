'use strict';

const { isPlainObject } = require('./pageContext');
const { CONCRETE_REASONING_EFFORTS } = require('./superMasterReasoning');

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
  if (value.mode === 'adaptive' || value.mode === 'model-default') return hasKeys(value, 'mode');
  return value.mode === 'pinned' && hasKeys(value, 'mode', 'effort')
    && CONCRETE_REASONING_EFFORTS.includes(value.effort);
}

function parseChatPreferenceEdits(input) {
  if (!isPlainObject(input)) return null;
  const edits = Object.entries(input);
  return edits.length > 0 && edits.every(([field, edit]) =>
    (field === 'model' || field === 'reasoning') && hasKeys(edit, 'expectedRevision', 'value')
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

module.exports = { parseChatPreferenceEdits, applyChatPreferenceEdits };
