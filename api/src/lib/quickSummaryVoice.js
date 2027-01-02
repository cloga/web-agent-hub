'use strict';

const { isSessionBoundToStackChan } = require('./directPhase');
const { isStackChanKind } = require('./deviceRelayProjection');
const { confirmedOwnerProfileId } = require('./deviceVoiceprintOwner');

function matchedOwner(e, device, now) {
  // This read uses the device threshold, not consent or the stricter score floor for handoff.
  if (!e.profileId || confirmedOwnerProfileId(device) !== e.profileId || e.boundMemberId !== 'owner'
    || e.matched !== true || e.multiSpeaker !== false || e.stickyUsed !== false || e.reason !== 'matched'
    || e.complete !== true || e.hasEarlierAudio !== false
    || !Number.isInteger(e.segmentCount) || e.segmentCount < 1 || e.segmentCount > 8
    || e.rejectionReason === 'invalid_competitor' || e.rejectionReason === 'unsafe_audio') return false;
  if (![e.score, e.effectiveMinScore].every(n => Number.isFinite(n) && n >= 0 && n <= 1)
    || e.score < e.effectiveMinScore) return false;
  if (!Number.isFinite(e.minMargin) || e.minMargin < 0 || e.minMargin > 2) return false;
  if (e.secondBestScore !== null && (!Number.isFinite(e.secondBestScore) || e.secondBestScore < -1 || e.secondBestScore > 1
    || !Number.isFinite(e.margin) || e.margin > 2
    || e.margin < e.minMargin || e.score - e.secondBestScore + Number.EPSILON < e.minMargin)) return false;
  const age = now - Date.parse(e.verifiedAt);
  return age >= 0 && age <= 300_000;
}

async function allowsOrderDetails(store, { viaHost, session, member }, { sessionId, sourceTurnId }, now) {
  if (!viaHost) return true;
  try {
    // Use the same registry snapshot for voice detection and binding verification.
    const registry = await store.getDeviceRegistry();
    const devices = registry?.value?.devices;
    if (!devices || typeof devices !== 'object' || Array.isArray(devices)) return false;
    const snapshot = { getDeviceRegistry: async () => registry };
    const active = Object.keys(session.queueActiveTurns || {});
    const attestations = session.turnVoiceprintAttestations || {};
    // Revoking the last device grant must not reclassify an attested turn as a desktop read.
    if (session.phaseProfile !== 'stackchan'
      && !(sourceTurnId && Object.hasOwn(attestations, sourceTurnId))
      && !active.some(id => Object.hasOwn(attestations, id))
      && !await isSessionBoundToStackChan(snapshot, sessionId, { failClosed: true })) return true;
    if (member.role !== 'owner' || session.sessionId !== sessionId || session.archivedAt || session.rolloverTargetId) return false;
    const id = sourceTurnId || (active.length === 1 ? active[0] : '');
    const turn = session.queueActiveTurns?.[id];
    if (!/^[\w.-]{1,80}$/.test(id) || active.length !== 1 || active[0] !== id || !turn
      || turn.cancelRequestedAt || turn.callbackWake || turn.completedAt
      || (turn.memberId && turn.memberId !== member.memberId) || (turn.hostId && turn.hostId !== session.hostId)) return false;
    const e = attestations[id];
    if (!e?.deviceId || e.sourceSessionId !== sessionId || e.sourceTurnId !== id) return false;
    const device = devices[e.deviceId];
    const grant = device?.authorizedGrant;
    if (!grant || grant.revoked || grant.revokedAt || grant.memberId !== member.memberId
      || device.deviceId !== e.deviceId || typeof device.kind !== 'string' || !device.kind.trim() || !isStackChanKind(device.kind)
      || (grant.allowedHostId && grant.allowedHostId !== session.hostId)
      || ![grant.allowedSessionId, grant.createdSessionId].includes(sessionId) || !matchedOwner(e, device, now)) return false;
    const user = (await store.listMessages(sessionId, 20)).findLast(m => m.role === 'user');
    return user?.turnId === id && user.executionMode !== 'no_tools' && !user.chiefReadonly;
  } catch (error) {
    console.warn('[quick-summary] Cannot verify voice binding or active turn', error?.name);
    return false;
  }
}

module.exports = { allowsOrderDetails };
