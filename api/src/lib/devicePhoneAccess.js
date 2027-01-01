'use strict';

const { ROLES } = require('./protocol');
const { isVoiceFrontDeskSession } = require('./chiefHandoffPolicy');
const { isSessionBoundToStackChan } = require('./directPhase');

const writable = mode => mode === 'hitl' || mode === 'autopilot';

async function canUsePhoneTools(store, session, member, executionMode, user) {
  if (member?.role !== ROLES.OWNER || !session || session.memberId !== member.memberId
    || session.archivedAt || session.hidden || session.kind === 'room' || session.workOrderId
    || (session.sessionRole && session.sessionRole !== 'super_master')
    || isVoiceFrontDeskSession(session) || (session.executionMode && !writable(session.executionMode))
    || user?.voiceTurn === true || String(user?.content || '').includes('[StackChan 语音对话]')
    || !writable(executionMode)) return false;
  return !await isSessionBoundToStackChan(store, session.sessionId, { failClosed: true });
}

async function phoneAccessError(store, caller, action) {
  if (caller.member.role !== ROLES.OWNER) return { code: 'PHONE_OWNER_REQUIRED', error: 'Owner role required.' };
  if (!caller.viaHost || action === 'phone_status') return null;
  const { session, member, sessionId } = caller;
  // Execution mode normally lives on the submitted user turn, not the session.
  const messages = await store.listMessages(sessionId, 20);
  const user = messages.findLast(message => message.role === 'user');
  const active = Object.keys(session.queueActiveTurns || {});
  const mode = user ? user.executionMode : session.executionMode;
  if ((!active.length || (active.length === 1 && active[0] === user?.turnId))
    && !user?.superMasterOrchestrateOnly && await canUsePhoneTools(store, session, member, mode, user)) {
    if (!session.isSuperMaster) return null;
    const { loadSuperMasterPolicy } = require('./superMasterVerificationHandlers');
    if ((await loadSuperMasterPolicy(store, member)).localEditPolicy === 'allow_edit') return null;
  }
  return { code: 'PHONE_VOICE_APPROVAL_REQUIRED', error: 'Phone access requires a writable owner session. Request human approval.' };
}

module.exports = { canUsePhoneTools, phoneAccessError };
