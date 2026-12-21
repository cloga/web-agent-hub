'use strict';

const crypto = require('node:crypto');
const { buildWorkOrderInstanceId, stableStringify } = require('./durableWorkflowBridge');

const DURABLE_ACTION_SCHEMA_VERSION = 1;
const DURABLE_ACTION_REPLAY_WINDOW_MS = 5 * 60 * 1000;

const DURABLE_LIVE_ACTIONS = Object.freeze({
  PROBE_EVIDENCE: 'ProbeEvidence',
  CHECK_CI_STATUS: 'CheckCiStatus',
  DISPATCH_CRITIC_TURN: 'DispatchCriticTurn',
  DISPATCH_REWORK_TURN: 'DispatchReworkTurn',
  DISPATCH_ZERO_LLM_MERGE: 'DispatchZeroLlmMerge',
  READ_GITHUB_MERGE: 'ReadGitHubMerge',
  VERIFY_DEPLOY_PROOF: 'VerifyDeployProof',
  PROJECT_BLOCKED_HANDOFF: 'ProjectBlockedHandoff',
  EMIT_FOLLOWUP_WAKE: 'EmitFollowupWake',
});

const ALLOWED_LIVE_ACTIONS = new Set(Object.values(DURABLE_LIVE_ACTIONS));

function computeDurableActionSignature(unsignedBody, secret) {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) {
    throw new Error('HUB_DURABLE_BRIDGE_SECRET is required to verify durable workflow actions.');
  }
  const canonical = stableStringify({
    schemaVersion: unsignedBody.schemaVersion,
    action: unsignedBody.action,
    instanceId: unsignedBody.instanceId,
    roomId: unsignedBody.roomId,
    workOrderId: unsignedBody.workOrderId,
    idempotencyKey: unsignedBody.idempotencyKey,
    emittedAt: unsignedBody.emittedAt,
    emittedAtMs: unsignedBody.emittedAtMs,
    payload: unsignedBody.payload,
  });
  const hex = crypto.createHmac('sha256', cleanSecret).update(canonical, 'utf8').digest('hex');
  return `sha256=${hex}`;
}

function readHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '').trim();
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === lower) return String(value || '').trim();
  }
  return '';
}

function verifySignedDurableAction(body, {
  secret,
  nowMs = Date.now(),
  maxSkewMs = DURABLE_ACTION_REPLAY_WINDOW_MS,
  headers = null,
} = {}) {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) {
    return { valid: false, status: 503, code: 'BRIDGE_SECRET_UNCONFIGURED', reason: 'missing_secret' };
  }
  if (!body || typeof body !== 'object') {
    return { valid: false, status: 400, code: 'INVALID_REQUEST', reason: 'invalid_body' };
  }
  if (body.schemaVersion !== DURABLE_ACTION_SCHEMA_VERSION) {
    return { valid: false, status: 400, code: 'INVALID_REQUEST', reason: 'unsupported_schema_version' };
  }
  if (!ALLOWED_LIVE_ACTIONS.has(body.action)) {
    return { valid: false, status: 400, code: 'INVALID_REQUEST', reason: 'unsupported_action' };
  }
  let expectedInstanceId;
  try {
    expectedInstanceId = buildWorkOrderInstanceId(body.roomId, body.workOrderId);
  } catch {
    return { valid: false, status: 400, code: 'INVALID_REQUEST', reason: 'invalid_identifiers' };
  }
  if (body.instanceId !== expectedInstanceId) {
    return { valid: false, status: 400, code: 'INVALID_REQUEST', reason: 'instance_id_mismatch' };
  }
  if (!String(body.idempotencyKey || '').trim()) {
    return { valid: false, status: 400, code: 'INVALID_REQUEST', reason: 'missing_idempotency_key' };
  }

  const emittedAtMs = Number(body.emittedAtMs);
  if (!Number.isFinite(emittedAtMs)) {
    return { valid: false, status: 401, code: 'INVALID_TIMESTAMP', reason: 'invalid_timestamp' };
  }
  if (Math.abs(Number(nowMs) - emittedAtMs) > Number(maxSkewMs)) {
    return { valid: false, status: 401, code: 'REPLAY_WINDOW_EXCEEDED', reason: 'replay_window_exceeded' };
  }

  const headerTimestamp = readHeader(headers, 'x-hub-durable-timestamp');
  if (headerTimestamp && Number(headerTimestamp) !== emittedAtMs) {
    return { valid: false, status: 401, code: 'INVALID_TIMESTAMP', reason: 'header_timestamp_mismatch' };
  }

  const providedSig = String(body.signature || readHeader(headers, 'x-hub-durable-signature') || '');
  if (!providedSig.startsWith('sha256=')) {
    return { valid: false, status: 401, code: 'INVALID_SIGNATURE', reason: 'invalid_signature_format' };
  }
  const headerSig = readHeader(headers, 'x-hub-durable-signature');
  if (headerSig && body.signature && headerSig !== body.signature) {
    return { valid: false, status: 401, code: 'INVALID_SIGNATURE', reason: 'header_signature_mismatch' };
  }

  const expectedSig = computeDurableActionSignature(body, cleanSecret);
  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return { valid: false, status: 401, code: 'INVALID_SIGNATURE', reason: 'signature_mismatch' };
  }

  return { valid: true, status: 200, code: null, reason: null };
}

module.exports = {
  DURABLE_ACTION_SCHEMA_VERSION,
  DURABLE_ACTION_REPLAY_WINDOW_MS,
  DURABLE_LIVE_ACTIONS,
  computeDurableActionSignature,
  verifySignedDurableAction,
};
