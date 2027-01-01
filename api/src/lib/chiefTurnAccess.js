'use strict';

const { isOrdinarySuperMaster } = require('./superMaster');
const { GENERIC_DEVICE_ACTIONS } = require('./deviceCapabilities');

const CHIEF_READONLY = Object.freeze({
  ok: false, status: 403, code: 'CHIEF_READONLY', error: 'This Chief turn only permits read-only queries.',
});

function restrictedSource(session, source, action) {
  if (source?.role !== 'user') return false;
  if (source.chiefReadonly === true || source.executionMode === 'no_tools'
    || session.chiefHandoffs?.some((receipt) => receipt.scope === 'readonly'
      && receipt.handoffTurnId && receipt.handoffTurnId === source.turnId)) return true;
  // Local edit restrictions on a direct Chief turn do not prohibit scoped device RPCs.
  return source.executionMode === 'readonly' && action !== 'screen_push' && !GENERIC_DEVICE_ACTIONS.includes(action);
}

// Some connectors only bind the session. A newer message or a different source ID must
// not grant write access while a readonly turn is still running on that session.
async function deniesChiefMutation(store, session, source, action) {
  if (!session || !isOrdinarySuperMaster(session)) return false;
  if (restrictedSource(session, source, action)) return true;
  const ledger = session.superMasterActiveTurns || {};
  if (Object.keys(session.queueActiveTurns || {}).some((id) => !ledger[id])) return true;
  const active = Object.values(ledger);
  for (const turn of active) {
    if (!turn?.sourceMessageId) return true;
    if (source?.messageId === turn.sourceMessageId) continue;
    const message = await store.getMessage(session.sessionId, turn.sourceMessageId);
    if (!message || restrictedSource(session, message, action)) return true;
  }
  if (source || active.length) return false;
  const recent = await store.listMessages(session.sessionId, 20);
  // Standalone decisions can precede the first prompt on a new Chief phase.
  if (action === 'decision' && !recent.length && !session.messageSeq && !session.chiefHandoffs?.length) return false;
  const last = recent.findLast((message) => message.role === 'user');
  return !last || restrictedSource(session, last, action);
}

module.exports = { CHIEF_READONLY, deniesChiefMutation };
