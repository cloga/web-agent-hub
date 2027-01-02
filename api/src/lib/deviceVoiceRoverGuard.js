'use strict';

const { isVoiceFrontDeskSession } = require('./chiefHandoffPolicy');
const { deniesChiefMutation } = require('./chiefTurnAccess');
const { isSessionBoundToStackChan, stackChanSessionDevices } = require('./directPhase');

async function roverGuard(store, caller, sourceTurnId, action) {
  const { sessionId, hostId, member } = caller;
  if (typeof sourceTurnId !== 'string' || !sourceTurnId) return null;

  async function activeUser(session) {
    const turns = session?.queueActiveTurns;
    const turn = turns?.[sourceTurnId];
    if (!turn || turn.cancelRequestedAt || turn.callbackWake || turn.completedAt
      || Object.keys(turns).length !== 1 || !Object.hasOwn(turns, sourceTurnId)
      || session.archivedAt || session.sessionId !== sessionId || session.hostId !== hostId
      || session.memberId !== member.memberId || turn.hostId !== hostId || turn.memberId !== member.memberId) return null;
    const user = (await store.listMessages(sessionId, 20)).findLast(message => message.role === 'user');
    if (user?.turnId !== sourceTurnId || user.executionMode === 'no_tools' || user.chiefReadonly
      || await deniesChiefMutation(store, session, user, action)) return null;
    return user;
  }

  function needsShortStep(session, user) {
    return session.executionMode === 'readonly' || !['hitl', 'autopilot'].includes(user.executionMode)
      || user.superMasterOrchestrateOnly || isVoiceFrontDeskSession(session) || user.voiceTurn === true
      || user.phaseProfile === 'stackchan' || String(user.content || '').includes('[StackChan 语音对话]')
      || Boolean(session.turnVoiceprintAttestations?.[sourceTurnId]);
  }

  const user = await activeUser(caller.session);
  if (!user) return null;
  const conservative = needsShortStep(caller.session, user)
    || await isSessionBoundToStackChan(store, sessionId, { failClosed: true });
  return {
    conservative,
    async permits(devices) {
      const latest = await store.getSession(sessionId);
      const current = await activeUser(latest);
      if (!current) return false;
      // Never enqueue a desktop payload under a newly restricted turn or StackChan binding.
      return conservative || (!needsShortStep(latest, current) && !stackChanSessionDevices(devices, sessionId).length);
    },
  };
}

module.exports = { roverGuard };
