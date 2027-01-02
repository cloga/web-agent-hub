'use strict';

const MAX_ITEMS = 8;
const MAX_AUDIO_MS = 45_000;
const REASONS = new Set([
  'matched', 'sticky_followup', 'below_threshold', 'low_rms', 'multi_speaker',
  'mixed_speakers', 'ambiguous_speaker', 'partial_coverage',
]);
const UNSAFE_TURN_LABELS = new Set(['mixed_speakers', 'ambiguous_speaker', 'partial_coverage']);

const own = (value, key) => Object.hasOwn(value, key) ? value[key] : undefined;
const asScore = (value) => Number.isFinite(value) && value >= 0 && value <= 1 ? Math.round(value * 10_000) / 10_000 : null;
const asReason = (value) => REASONS.has(value) ? value : '';
const asList = (raw) => Array.isArray(raw) ? raw.slice(0, MAX_ITEMS) : [];

function timeSpan(raw) {
  const start = own(raw, 'startMs'), end = own(raw, 'endMs');
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > MAX_AUDIO_MS) return null;
  const startMs = Math.round(start), endMs = Math.round(end);
  return endMs > startMs ? { startMs, endMs } : null;
}

function sanitizeSegment(raw, { isPlainObject, cleanText }) {
  const span = isPlainObject(raw) && timeSpan(raw);
  if (!span) return null;
  const speakerName = own(raw, 'matched') === true ? cleanText(own(raw, 'speakerName'), 64) : '';
  return {
    ...span, durationMs: span.endMs - span.startMs, matched: Boolean(speakerName), speakerName,
    score: asScore(own(raw, 'score')), reason: asReason(own(raw, 'reason')),
  };
}

function sanitizeSpeaker(raw, { isPlainObject, cleanText }) {
  const span = isPlainObject(raw) && timeSpan(raw);
  if (!span) return null;
  const name = cleanText(own(raw, 'name'), 64);
  const count = own(raw, 'segmentsCount'), duration = own(raw, 'durationMs');
  if (!name || !Number.isInteger(count) || count < 1 || count > MAX_ITEMS
    || !Number.isFinite(duration) || duration <= 0 || duration > span.endMs - span.startMs) return null;
  return { ...span, name, durationMs: Math.round(duration), segmentsCount: count, score: asScore(own(raw, 'score')) };
}

function sanitizeLastSpeaker(raw, helpers) {
  const { isPlainObject, cleanText, sanitizeIso, sanitizePolicy } = helpers;
  if (!isPlainObject(raw)) return null;
  const speakers = asList(own(raw, 'speakers')).map((item) => sanitizeSpeaker(item, helpers)).filter(Boolean);
  const segments = asList(own(raw, 'segments')).map((item) => sanitizeSegment(item, helpers)).filter(Boolean);
  const reason = asReason(own(raw, 'reason'));
  const uncertain = UNSAFE_TURN_LABELS.has(reason);
  const multiSpeaker = !uncertain && (own(raw, 'multiSpeaker') === true || reason === 'multi_speaker');
  const name = multiSpeaker || uncertain ? '' : cleanText(own(raw, 'name'), 64);
  const score = asScore(own(raw, 'score'));
  const minScore = asScore(own(raw, 'minScore'));
  const effectiveMinScore = asScore(own(raw, 'effectiveMinScore'));
  const gatePolicy = sanitizePolicy(own(raw, 'gatePolicy'));
  const at = sanitizeIso(own(raw, 'at'));
  const matched = own(raw, 'matched'), shouldDrop = own(raw, 'shouldDrop');
  const hasFlags = typeof matched === 'boolean' || typeof shouldDrop === 'boolean' || multiSpeaker;
  if (!name && score === null && minScore === null && effectiveMinScore === null && !gatePolicy && !at
    && !hasFlags && !reason && !speakers.length && !segments.length) return null;
  return {
    name, score, minScore, matched: matched === true && !uncertain, shouldDrop: shouldDrop === true, gatePolicy, at,
    ...(typeof own(raw, 'multiSpeaker') === 'boolean' || multiSpeaker ? { multiSpeaker } : {}),
    ...(reason ? { reason } : {}),
    ...(effectiveMinScore !== null ? { effectiveMinScore } : {}),
    ...(speakers.length ? { speakers } : {}),
    ...(segments.length ? { segments } : {}),
  };
}

function sanitizeRecentSpeakers(raw, helpers) {
  return (Array.isArray(raw) ? raw.slice(0, MAX_ITEMS * 2) : [])
    .map((item) => sanitizeLastSpeaker(item, helpers)).filter((item) => item?.at).slice(0, MAX_ITEMS);
}

function sanitizeSpeakerDiagnostics(raw, helpers) {
  const lastSpeaker = sanitizeLastSpeaker(own(raw, 'lastSpeaker'), helpers);
  const recentSpeakers = sanitizeRecentSpeakers(own(raw, 'recentSpeakers'), helpers);
  return {
    ...(lastSpeaker ? { lastSpeaker } : {}),
    ...(recentSpeakers.length ? { recentSpeakers } : {}),
  };
}

module.exports = { sanitizeSpeakerDiagnostics };
