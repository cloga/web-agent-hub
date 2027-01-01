'use strict';

const { ROLES } = require('./protocol');
const { isVoiceFrontDeskSession } = require('./chiefHandoffPolicy');
const { isSessionBoundToStackChan, stackChanSessionDevices } = require('./directPhase');

const VOICEPRINT_REQUIRED = Object.freeze({
  ok: false, code: 'ROVER_VOICEPRINT_REQUIRED', doNotRetry: true,
  error: '本轮未通过 Owner 单人声纹核验，已拒绝小车操作。请核对声纹绑定，切勿自动重试；急停无需声纹。',
});

function matchedOwner(e, now) {
  // Handoff opt-in and its shorter age limit are independent of physical command consent.
  if (!e || !['', 'disabled', 'stale'].includes(e.rejectionReason)
    || e.boundMemberId !== 'owner' || !e.profileId || e.matched !== true || e.multiSpeaker !== false
    || e.stickyUsed !== false || e.complete !== true || e.hasEarlierAudio !== false || e.reason !== 'matched'
    || !Number.isInteger(e.segmentCount) || e.segmentCount < 1 || e.segmentCount > 8) return false;
  if (![e.score, e.effectiveMinScore].every(n => Number.isFinite(n) && n >= 0 && n <= 1)
    || e.score < Math.max(0.68, e.effectiveMinScore)
    || !Number.isFinite(e.minMargin) || e.minMargin < 0 || e.minMargin > 2) return false;
  if (e.secondBestScore !== null) {
    const floor = Math.max(0.08, e.minMargin);
    if (!Number.isFinite(e.secondBestScore) || e.secondBestScore < -1 || e.secondBestScore > 1
      || !Number.isFinite(e.margin) || e.margin < floor || e.margin > 2
      || e.score - e.secondBestScore + Number.EPSILON < floor) return false;
  }
  const age = now - Date.parse(e.verifiedAt);
  return age >= 0 && age <= 300_000;
}

function confirmedBinding(devices, session, e) {
  const record = stackChanSessionDevices(devices, session.sessionId).find(d => d.deviceId === e.deviceId);
  const grant = record?.authorizedGrant;
  return grant?.memberId === session.memberId && (!grant.allowedHostId || grant.allowedHostId === session.hostId)
    && [grant.allowedSessionId, grant.createdSessionId].includes(session.sessionId)
    && record.desiredConfig?.ownerProfileId === e.profileId
    && record.diagnostics?.voiceprints?.ownerProfileId === e.profileId;
}

async function roverGuard(store, caller, sourceTurnId) {
  const { session, sessionId, member } = caller;
  const active = Object.keys(session.queueActiveTurns || {});
  const bound = await isSessionBoundToStackChan(store, sessionId, { failClosed: true });
  const user = (await store.listMessages(sessionId, 20)).findLast(message => message.role === 'user');
  const voice = bound || isVoiceFrontDeskSession(session) || user?.voiceTurn === true
    || user?.phaseProfile === 'stackchan' || String(user?.content || '').includes('[StackChan 语音对话]')
    || active.some(id => session.turnVoiceprintAttestations?.[id]);
  if (!voice) {
    const conservative = session.executionMode === 'readonly' || !user
      || (active.length && (active.length !== 1 || active[0] !== user.turnId))
      || !['hitl', 'autopilot'].includes(user.executionMode) || user.superMasterOrchestrateOnly;
    // A new binding between lookup and enqueue must not turn a desktop request into a voice grant.
    return { conservative, permits: devices => !stackChanSessionDevices(devices, sessionId).length };
  }
  if (!bound || member.role !== ROLES.OWNER || !sourceTurnId || user?.turnId !== sourceTurnId
    || user.executionMode === 'no_tools' || user.chiefReadonly
    || active.length !== 1 || active[0] !== sourceTurnId) return null;

  // Recheck the active turn and binding against every registry CAS attempt, not a projected device view.
  return {
    conservative: true,
    async permits(devices) {
      const latest = await store.getSession(sessionId);
      const turn = latest?.queueActiveTurns?.[sourceTurnId];
      const e = latest?.turnVoiceprintAttestations?.[sourceTurnId];
      return Boolean(turn && !turn.cancelRequestedAt && !turn.callbackWake
        && Object.keys(latest.queueActiveTurns).length === 1 && !latest.archivedAt
        && latest.sessionId === sessionId && latest.hostId === caller.hostId && latest.memberId === member.memberId
        && turn.hostId === caller.hostId && (!turn.memberId || turn.memberId === member.memberId)
        && e?.sourceSessionId === sessionId && e.sourceTurnId === sourceTurnId
        && matchedOwner(e, Date.now()) && confirmedBinding(devices, latest, e));
    },
  };
}

module.exports = { roverGuard, VOICEPRINT_REQUIRED };
