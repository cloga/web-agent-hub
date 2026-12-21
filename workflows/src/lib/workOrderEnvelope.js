import crypto from 'node:crypto';

export const ENVELOPE_SCHEMA_VERSION = 1;
export const DEFAULT_REPLAY_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_INGRESS_QUEUE = 'durable-wo-ingress';

export const DURABLE_EVENT_TYPES = Object.freeze({
  WORK_ORDER_CREATED: 'WorkOrderCreated',
  EXECUTION_RECEIPT: 'ExecutionReceipt',
  CI_STATUS_UPDATED: 'CiStatusUpdated',
  CRITIC_VERDICT: 'CriticVerdict',
  HUMAN_DECISION: 'HumanDecision',
  MERGE_RESULT: 'MergeResult',
  STOP_OR_SUPERSEDE: 'StopOrSupersede',
});

export const WORK_ORDER_STATES = Object.freeze({
  DISPATCHED: 'Dispatched',
  AWAITING_EXECUTION: 'AwaitingExecution',
  EXECUTION_INCONCLUSIVE: 'ExecutionInconclusive',
  VERIFY_PRECHECK: 'VerifyPrecheck',
  AWAITING_CI: 'AwaitingCI',
  CRITIC_REVIEW: 'CriticReview',
  REWORK_LOOP: 'ReworkLoop',
  L3_APPROVAL_GATE: 'L3ApprovalGate',
  ZERO_LLM_MERGE: 'ZeroLlmMerge',
  TIER1_BRANCH_SYNC: 'Tier1BranchSync',
  MERGE_RECONCILING: 'MergeReconciling',
  POST_MERGE_DEPLOY_PROOF: 'PostMergeDeployProof',
  FOLLOWUP_SIGNAL: 'FollowupSignal',
  BLOCKED_HANDOFF: 'BlockedHandoff',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
});

const ALLOWED_EVENT_TYPES = new Set(Object.values(DURABLE_EVENT_TYPES));

function sanitizeSegment(value, fallback = 'none') {
  const text = String(value ?? '').trim();
  if (!text) return fallback;
  return text.replace(/[\r\n\t\s]+/g, '_');
}

export function buildWorkOrderInstanceId(roomId, workOrderId) {
  const cleanRoom = sanitizeSegment(roomId, '');
  const cleanOrder = sanitizeSegment(workOrderId, '');
  if (!cleanRoom || !cleanOrder) {
    throw new Error('roomId and workOrderId are required to build a durable instance ID.');
  }
  return `wo:${cleanRoom}:${cleanOrder}`;
}

export function buildActivityIdempotencyKey({ roomId, workOrderId, generationKey = 'g0', stage, attempt = 0 }) {
  const instanceId = buildWorkOrderInstanceId(roomId, workOrderId);
  return `${instanceId}:${sanitizeSegment(generationKey, 'g0')}:${sanitizeSegment(stage)}:${Number(attempt) || 0}`;
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : stableStringify(item))).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const entries = [];
  for (const key of keys) {
    if (value[key] === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${stableStringify(value[key])}`);
  }
  return `{${entries.join(',')}}`;
}

export function computeEnvelopeSignature(unsignedEnvelope, secret) {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) {
    throw new Error('HUB_DURABLE_BRIDGE_SECRET is required to verify durable workflow envelopes.');
  }
  const canonical = stableStringify({
    schemaVersion: unsignedEnvelope.schemaVersion,
    eventType: unsignedEnvelope.eventType,
    instanceId: unsignedEnvelope.instanceId,
    roomId: unsignedEnvelope.roomId,
    workOrderId: unsignedEnvelope.workOrderId,
    idempotencyKey: unsignedEnvelope.idempotencyKey,
    mode: unsignedEnvelope.mode,
    shadowMode: unsignedEnvelope.shadowMode,
    emittedAt: unsignedEnvelope.emittedAt,
    emittedAtMs: unsignedEnvelope.emittedAtMs,
    payload: unsignedEnvelope.payload,
  });
  const hex = crypto.createHmac('sha256', cleanSecret).update(canonical, 'utf8').digest('hex');
  return `sha256=${hex}`;
}

export function verifySignedEnvelope(envelope, {
  secret,
  nowMs = Date.now(),
  maxSkewMs = DEFAULT_REPLAY_WINDOW_MS,
} = {}) {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) {
    return { valid: false, reason: 'missing_secret' };
  }
  if (!envelope || typeof envelope !== 'object') {
    return { valid: false, reason: 'invalid_envelope' };
  }
  if (envelope.schemaVersion !== ENVELOPE_SCHEMA_VERSION) {
    return { valid: false, reason: 'unsupported_schema_version' };
  }
  if (!ALLOWED_EVENT_TYPES.has(envelope.eventType)) {
    return { valid: false, reason: 'unsupported_event_type' };
  }
  let expectedInstanceId;
  try {
    expectedInstanceId = buildWorkOrderInstanceId(envelope.roomId, envelope.workOrderId);
  } catch {
    return { valid: false, reason: 'invalid_identifiers' };
  }
  if (envelope.instanceId !== expectedInstanceId) {
    return { valid: false, reason: 'instance_id_mismatch' };
  }
  if (!String(envelope.idempotencyKey || '').trim()) {
    return { valid: false, reason: 'missing_idempotency_key' };
  }
  const emittedAtMs = Number(envelope.emittedAtMs);
  if (!Number.isFinite(emittedAtMs)) {
    return { valid: false, reason: 'invalid_timestamp' };
  }
  if (Math.abs(Number(nowMs) - emittedAtMs) > Number(maxSkewMs)) {
    return { valid: false, reason: 'replay_window_exceeded' };
  }
  const providedSig = String(envelope.signature || '');
  if (!providedSig.startsWith('sha256=')) {
    return { valid: false, reason: 'invalid_signature_format' };
  }
  const expectedSig = computeEnvelopeSignature(envelope, cleanSecret);
  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return { valid: false, reason: 'signature_mismatch' };
  }
  return { valid: true, reason: null };
}

export function buildShadowParityEntry({
  instanceId,
  fromState,
  toState,
  intent,
  idempotencyKey,
  observedLegacyState = null,
  timestampIso,
  detail = null,
}) {
  const hasLegacyComparison = Boolean(observedLegacyState);
  const diverged = hasLegacyComparison ? observedLegacyState !== toState : false;
  return {
    kind: 'durableShadowParity',
    shadowMode: true,
    sideEffectExecuted: false,
    instanceId,
    fromState,
    toState,
    intent,
    idempotencyKey,
    observedLegacyState: observedLegacyState || null,
    parityStatus: hasLegacyComparison ? (diverged ? 'diverged' : 'matched') : 'unobserved',
    diverged,
    timestampIso,
    detail,
  };
}
