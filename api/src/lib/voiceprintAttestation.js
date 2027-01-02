'use strict';

const { ROLES } = require('./protocol');
const { findMemberById } = require('./auth');
const { isPlainObject } = require('./pageContext');
const { isStackChanKind } = require('./deviceRelayProjection');
const { confirmedOwnerSettings } = require('./deviceVoiceprintOwner');

const MAX_AGE_MS = 60_000;
const IN_TURN_MAX_AGE_MS = 300_000;
const MAX_TURNS = 30;
const ONNX_MIN_SCORE = 0.56;
const ONNX_MIN_MARGIN = 0.10;
const LEGACY_MIN_SCORE = 0.68;
const LEGACY_MIN_MARGIN = 0.08;
const reasons = new Set(['matched', 'sticky_followup', 'partial_coverage', 'ambiguous_speaker',
  'multi_speaker', 'mixed_speakers', 'below_threshold', 'low_rms']);
const number = (n, min = 0, max = 1) => Number.isFinite(n) && n >= min && n <= max ? n : null;
const flag = (value) => typeof value === 'boolean' ? value : null;
const text = (s, limit) => typeof s === 'string' && s.length <= limit && !/[\x00-\x1f\x7f]/.test(s) ? s : '';

function parseTimestamp(value) {
  if (Number.isSafeInteger(value)) return Math.abs(value) <= 8.64e15 ? new Date(value).toISOString() : '';
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return '';
  const ms = Date.parse(value);
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : '';
}

function identityRejection(e, auth, ownerProfileId, now, maxAgeMs = MAX_AGE_MS) {
  if (!e.deviceId || e.deviceId !== auth.deviceId || !isStackChanKind(auth.deviceKind)) return 'device_mismatch';
  if (e.boundMemberId !== 'owner' || !e.profileId || e.profileId !== ownerProfileId) return 'not_bound';
  if (e.matched !== true || e.multiSpeaker !== false || e.stickyUsed !== false || e.complete !== true
    || e.hasEarlierAudio !== false || e.reason !== 'matched' || !e.segmentCount) return 'unsafe_audio';
  const isOnnx = auth.voiceprintBackend === 'sherpa-onnx';
  const scoreFloor = isOnnx ? ONNX_MIN_SCORE : LEGACY_MIN_SCORE;
  const marginFloor = isOnnx ? ONNX_MIN_MARGIN : LEGACY_MIN_MARGIN;
  if (e.score === null || e.effectiveMinScore === null || e.score < Math.max(scoreFloor, e.effectiveMinScore)) return 'low_score';
  if (e.minMargin === null) return 'invalid_margin';
  if (e.secondBestScore !== null && e.secondBestScore >= 0) {
    const floor = Math.max(marginFloor, e.minMargin);
    if (e.margin === null || e.margin < floor || e.score - e.secondBestScore + Number.EPSILON < floor) return 'low_margin';
  }
  const age = now - Date.parse(e.verifiedAt);
  if (!Number.isFinite(age) || age < -MAX_AGE_MS || age > maxAgeMs) return 'stale';
  return '';
}

function rejection(e, auth, now, scope = null) {
  const readonly = e.autoReadonlyEnabled === true && auth.desiredConfig?.voiceprintAutoReadonlyHandoff === true;
  const lowRisk = auth.desiredConfig?.voiceprintAutoDevIntakeHandoff === true;
  const enabled = scope === null ? readonly || lowRisk : scope === 'readonly' ? readonly : scope === 'action' && lowRisk;
  if (!enabled) return 'disabled';
  return identityRejection(e, auth, auth.desiredConfig.ownerProfileId, now, scope ? IN_TURN_MAX_AGE_MS : MAX_AGE_MS);
}

// Identity is not consent. This transient result never enters the handoff ledger.
function routingVoiceprint(evidence, auth, now = Date.now()) {
  if (!evidence || auth?.member?.role !== ROLES.OWNER) return null;
  return { verifiedOwner: evidence.rejectionReason !== 'invalid_competitor'
    && !identityRejection(evidence, auth, auth.routingOwnerProfileId, now) };
}

function sanitizeVoiceprintAttestation(raw, deviceAuth, now = Date.now()) {
  if (deviceAuth?.member?.role !== ROLES.OWNER || !isPlainObject(raw)) return null;
  const e = {
    deviceId: text(raw.deviceId, 80), profileId: text(raw.profileId, 64), profileName: text(raw.profileName, 64),
    boundMemberId: raw.boundMemberId === 'owner' ? 'owner' : '', autoReadonlyEnabled: flag(raw.autoReadonlyEnabled),
    matched: flag(raw.matched), multiSpeaker: flag(raw.multiSpeaker), stickyUsed: flag(raw.stickyUsed),
    complete: flag(raw.complete), hasEarlierAudio: flag(raw.hasEarlierAudio), reason: reasons.has(raw.reason) ? raw.reason : '',
    score: number(raw.score), effectiveMinScore: number(raw.effectiveMinScore), secondBestScore: number(raw.secondBestScore, -1),
    margin: number(raw.margin, 0, 2), minMargin: number(raw.minMargin, 0, 2),
    segmentCount: Number.isInteger(raw.segmentCount) ? number(raw.segmentCount, 1, 8) : null,
    verifiedAt: parseTimestamp(raw.verifiedAt),
  };
  // An invalid or absent competitor field must not become the explicit "no competitor" sentinel.
  const rejectionReason = raw.secondBestScore !== null && e.secondBestScore === null
    ? 'invalid_competitor' : rejection(e, deviceAuth, now);
  return { ...e, verifiedOwner: !rejectionReason, rejectionReason };
}

function voiceprintTurnPatch(session, turnId, evidence) {
  if (!evidence) return {};
  const entries = Object.entries(session.turnVoiceprintAttestations || {}).slice(1 - MAX_TURNS);
  return { turnVoiceprintAttestations: {
    ...Object.fromEntries(entries),
    [turnId]: { ...evidence, sourceSessionId: session.sessionId, sourceTurnId: turnId, recordedAt: new Date().toISOString() },
  } };
}

// Historical evidence does not grant ongoing consent. Recheck the current binding on every use.
function verifiedOwnerTurn(session, sourceTurnId, record, scope = 'readonly') {
  const sourceSessionId = session?.sessionId;
  const e = session?.turnVoiceprintAttestations?.[sourceTurnId];
  if (e?.verifiedOwner !== true || e.sourceSessionId !== sourceSessionId || e.sourceTurnId !== sourceTurnId
    || e.handoffClaim || !Number.isFinite(Date.parse(e.verifiedAt))) return null;
  const grant = record?.authorizedGrant;
  if (!grant || grant.memberId !== session.memberId || findMemberById(grant.memberId)?.role !== ROLES.OWNER
    || (grant.allowedHostId && grant.allowedHostId !== session.hostId)
    || (grant.allowedSessionId !== sourceSessionId && grant.createdSessionId !== sourceSessionId)) return null;
  const auth = {
    deviceId: record.deviceId,
    deviceKind: record.kind,
    desiredConfig: confirmedOwnerSettings(record),
    voiceprintBackend: record.diagnostics?.voiceprints?.backend || '',
  };
  return rejection(e, auth, Date.now(), scope) ? null : e;
}

async function readVerifiedOwnerTurn(store, sourceSessionId, sourceTurnId) {
  const session = await store.getSession(sourceSessionId);
  const e = session?.turnVoiceprintAttestations?.[sourceTurnId];
  if (!e || session.sessionId !== sourceSessionId) return null;
  return verifiedOwnerTurn(session, sourceTurnId, (await store.getDeviceRegistry())?.value?.devices?.[e.deviceId]);
}

module.exports = { sanitizeVoiceprintAttestation, routingVoiceprint, voiceprintTurnPatch, readVerifiedOwnerTurn, verifiedOwnerTurn };
