'use strict';

const crypto = require('node:crypto');
const { parseStorageConnectionString } = require('./storeShared');

const DURABLE_WORKFLOW_MODES = Object.freeze(['off', 'shadow', 'canary', 'on']);
const DEFAULT_DURABLE_WORKFLOW_MODE = 'off';
const ORCHESTRATION_ENGINES = Object.freeze({
  LEGACY_SWEEP: 'legacy_sweep',
  DURABLE_V1: 'durable_v1',
});
const DEFAULT_INGRESS_QUEUE = 'durable-wo-ingress';
const DEFAULT_REPLAY_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_QUEUE_TIMEOUT_MS = 2000;
const ENVELOPE_SCHEMA_VERSION = 1;
const AZURE_STORAGE_QUEUE_API_VERSION = '2021-08-06';

const DURABLE_EVENT_TYPES = Object.freeze({
  WORK_ORDER_CREATED: 'WorkOrderCreated',
  EXECUTION_RECEIPT: 'ExecutionReceipt',
  CI_STATUS_UPDATED: 'CiStatusUpdated',
  CRITIC_VERDICT: 'CriticVerdict',
  HUMAN_DECISION: 'HumanDecision',
  MERGE_RESULT: 'MergeResult',
  STOP_OR_SUPERSEDE: 'StopOrSupersede',
});

const ALLOWED_EVENT_TYPES = new Set(Object.values(DURABLE_EVENT_TYPES));

function normalizeDurableWorkflowMode(rawMode) {
  const normalized = String(rawMode || DEFAULT_DURABLE_WORKFLOW_MODE).trim().toLowerCase();
  return DURABLE_WORKFLOW_MODES.includes(normalized) ? normalized : DEFAULT_DURABLE_WORKFLOW_MODE;
}

function parseCsvList(raw, { lowercase = false } = {}) {
  return String(raw || '')
    .split(',')
    .map((entry) => {
      const trimmed = entry.trim();
      return lowercase ? trimmed.toLowerCase() : trimmed;
    })
    .filter(Boolean);
}

function getDurableWorkflowConfig(env = process.env) {
  const mode = normalizeDurableWorkflowMode(env?.HUB_DURABLE_WORKFLOW_MODE);
  const ingressQueueName = String(env?.HUB_DURABLE_INGRESS_QUEUE || DEFAULT_INGRESS_QUEUE).trim() || DEFAULT_INGRESS_QUEUE;
  const bridgeSecret = String(env?.HUB_DURABLE_BRIDGE_SECRET || '').trim();
  const storageConnectionString = String(
    env?.HUB_STORAGE_CONNECTION_STRING || env?.AzureWebJobsStorage || '',
  ).trim();
  const queueEndpoint = String(env?.HUB_DURABLE_QUEUE_ENDPOINT || '').trim();
  const canaryRepos = parseCsvList(
    env?.HUB_DURABLE_WORKFLOW_CANARY_REPOS ?? env?.HUB_DURABLE_CANARY_REPOS ?? '',
    { lowercase: true },
  );
  const canaryRooms = parseCsvList(
    env?.HUB_DURABLE_WORKFLOW_CANARY_ROOMS ?? env?.HUB_DURABLE_CANARY_ROOMS ?? '',
  );

  return {
    mode,
    enabled: mode !== 'off',
    shadowMode: mode === 'shadow',
    canaryRepos,
    canaryRooms,
    ingressQueueName,
    bridgeSecret,
    storageConnectionString,
    queueEndpoint,
  };
}

function matchesCanaryScope({ repo = '', roomId = '', config } = {}) {
  if (!config) return false;
  const normalizedRepo = String(repo || '').trim().toLowerCase();
  const cleanRoomId = String(roomId || '').trim();
  if (normalizedRepo && Array.isArray(config.canaryRepos) && config.canaryRepos.includes(normalizedRepo)) {
    return true;
  }
  if (cleanRoomId && Array.isArray(config.canaryRooms) && config.canaryRooms.includes(cleanRoomId)) {
    return true;
  }
  return false;
}

function resolveWorkOrderOrchestration({
  roomId = '',
  workOrderId = '',
  repo = '',
  sessionType = '',
  env = process.env,
} = {}) {
  const config = getDurableWorkflowConfig(env);
  if (String(sessionType || '').trim().toLowerCase() === 'direct') {
    return {
      orchestrationEngine: ORCHESTRATION_ENGINES.LEGACY_SWEEP,
      durableInstanceId: '',
      durableShadowMode: false,
      mode: config.mode,
      shouldEmit: false,
      reason: 'direct_chat_excluded',
    };
  }
  const cleanRoomId = String(roomId || '').trim();
  const cleanWorkOrderId = String(workOrderId || '').trim();
  const instanceId = cleanRoomId && cleanWorkOrderId
    ? buildWorkOrderInstanceId(cleanRoomId, cleanWorkOrderId)
    : '';

  if (config.mode === 'off') {
    return {
      orchestrationEngine: ORCHESTRATION_ENGINES.LEGACY_SWEEP,
      durableInstanceId: '',
      durableShadowMode: false,
      mode: config.mode,
      shouldEmit: false,
      reason: 'mode_off',
    };
  }
  if (config.mode === 'shadow') {
    return {
      orchestrationEngine: ORCHESTRATION_ENGINES.LEGACY_SWEEP,
      durableInstanceId: instanceId,
      durableShadowMode: true,
      mode: config.mode,
      shouldEmit: Boolean(instanceId),
      reason: 'shadow_mode',
    };
  }
  if (config.mode === 'canary') {
    if (matchesCanaryScope({ repo, roomId: cleanRoomId, config })) {
      return {
        orchestrationEngine: ORCHESTRATION_ENGINES.DURABLE_V1,
        durableInstanceId: instanceId,
        durableShadowMode: false,
        mode: config.mode,
        shouldEmit: Boolean(instanceId),
        reason: 'canary_matched',
      };
    }
    return {
      orchestrationEngine: ORCHESTRATION_ENGINES.LEGACY_SWEEP,
      durableInstanceId: '',
      durableShadowMode: false,
      mode: config.mode,
      shouldEmit: false,
      reason: 'canary_not_matched',
    };
  }
  return {
    orchestrationEngine: ORCHESTRATION_ENGINES.DURABLE_V1,
    durableInstanceId: instanceId,
    durableShadowMode: false,
    mode: config.mode,
    shouldEmit: Boolean(instanceId),
    reason: 'mode_on',
  };
}

function isDurableManagedWorkOrder(order) {
  return Boolean(
    order
    && order.orchestrationEngine === ORCHESTRATION_ENGINES.DURABLE_V1
    && order.durableShadowMode !== true,
  );
}

function sanitizeSegment(value, fallback = 'none') {
  const text = String(value ?? '').trim();
  if (!text) return fallback;
  return text.replace(/[\r\n\t\s]+/g, '_');
}

function buildWorkOrderInstanceId(roomId, workOrderId) {
  const cleanRoom = sanitizeSegment(roomId, '');
  const cleanOrder = sanitizeSegment(workOrderId, '');
  if (!cleanRoom || !cleanOrder) {
    throw new Error('roomId and workOrderId are required to build a durable instance ID.');
  }
  return `wo:${cleanRoom}:${cleanOrder}`;
}

function stableStringify(value) {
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

function buildEventIdempotencyKey(eventType, { roomId, workOrderId, payload = {} }) {
  const instanceId = buildWorkOrderInstanceId(roomId, workOrderId);
  const p = payload && typeof payload === 'object' ? payload : {};

  switch (eventType) {
    case DURABLE_EVENT_TYPES.WORK_ORDER_CREATED:
      return `${instanceId}:created:${sanitizeSegment(p.generationKey, 'g0')}`;
    case DURABLE_EVENT_TYPES.EXECUTION_RECEIPT:
      return `${instanceId}:receipt:${sanitizeSegment(p.generationKey, 'g0')}:${sanitizeSegment(p.turnId)}:${sanitizeSegment(p.seq, '0')}`;
    case DURABLE_EVENT_TYPES.CI_STATUS_UPDATED:
      return `${instanceId}:ci:${sanitizeSegment(p.repo)}:${sanitizeSegment(p.prNumber)}:${sanitizeSegment(p.headSha)}:${sanitizeSegment(p.runId)}`;
    case DURABLE_EVENT_TYPES.CRITIC_VERDICT:
      return `${instanceId}:critic:${sanitizeSegment(p.verificationRunId)}:${sanitizeSegment(p.reviewedHeadSha)}`;
    case DURABLE_EVENT_TYPES.HUMAN_DECISION:
      return `${instanceId}:decision:${sanitizeSegment(p.decisionId)}:${sanitizeSegment(p.approvedHeadSha)}`;
    case DURABLE_EVENT_TYPES.MERGE_RESULT:
      return `${instanceId}:merge:${sanitizeSegment(p.mergeAttemptId)}:${sanitizeSegment(p.headSha)}:${sanitizeSegment(p.mergeCommitSha)}`;
    case DURABLE_EVENT_TYPES.STOP_OR_SUPERSEDE:
      return `${instanceId}:stop:${sanitizeSegment(p.stoppedAt)}`;
    default:
      throw new Error(`Unsupported durable event type: ${eventType}`);
  }
}

function computeEnvelopeSignature(unsignedEnvelope, secret) {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) {
    throw new Error('HUB_DURABLE_BRIDGE_SECRET is required to sign durable workflow envelopes.');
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

function createSignedEventEnvelope({
  eventType,
  roomId,
  workOrderId,
  payload = {},
  mode = 'shadow',
  secret,
  nowMs = Date.now(),
  idempotencyKey,
}) {
  if (!ALLOWED_EVENT_TYPES.has(eventType)) {
    throw new Error(`Unsupported durable event type: ${eventType}`);
  }
  const cleanRoomId = String(roomId || '').trim();
  const cleanWorkOrderId = String(workOrderId || '').trim();
  const instanceId = buildWorkOrderInstanceId(cleanRoomId, cleanWorkOrderId);
  const normalizedMode = normalizeDurableWorkflowMode(mode);
  const timestampMs = Number.isFinite(Number(nowMs)) ? Math.trunc(Number(nowMs)) : Date.now();
  const sanitizedPayload = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const resolvedIdempotencyKey = String(idempotencyKey || '').trim()
    || buildEventIdempotencyKey(eventType, {
      roomId: cleanRoomId,
      workOrderId: cleanWorkOrderId,
      payload: sanitizedPayload,
    });

  const unsignedEnvelope = {
    schemaVersion: ENVELOPE_SCHEMA_VERSION,
    eventType,
    instanceId,
    roomId: cleanRoomId,
    workOrderId: cleanWorkOrderId,
    idempotencyKey: resolvedIdempotencyKey,
    mode: normalizedMode,
    shadowMode: normalizedMode === 'shadow',
    emittedAt: new Date(timestampMs).toISOString(),
    emittedAtMs: timestampMs,
    payload: sanitizedPayload,
  };

  return {
    ...unsignedEnvelope,
    signature: computeEnvelopeSignature(unsignedEnvelope, secret),
  };
}

function verifySignedEventEnvelope(envelope, {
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

function buildQueueSharedKeyHeader({
  accountName,
  accountKey,
  queueName,
  xMsDate,
  contentLength = '',
  contentType = 'application/xml; charset=utf-8',
}) {
  const stringToSign = [
    'POST',
    '',
    '',
    String(contentLength),
    '',
    contentType,
    '',
    '',
    '',
    '',
    '',
    '',
    `x-ms-date:${xMsDate}`,
    `x-ms-version:${AZURE_STORAGE_QUEUE_API_VERSION}`,
    `/${accountName}/${queueName}/messages`,
  ].join('\n');

  const keyBytes = Buffer.from(accountKey, 'base64');
  const signature = crypto.createHmac('sha256', keyBytes).update(stringToSign, 'utf8').digest('base64');
  return `SharedKey ${accountName}:${signature}`;
}

function createAzureStorageQueueSender({
  connectionString,
  queueEndpoint = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_QUEUE_TIMEOUT_MS,
} = {}) {
  const { accountName, accountKey } = parseStorageConnectionString(connectionString);
  if (!accountName || !accountKey) {
    return null;
  }

  return async function sendToAzureStorageQueue({ queueName, envelope }) {
    if (typeof fetchImpl !== 'function') {
      throw new Error('fetch is unavailable for Azure Storage Queue ingress.');
    }
    const cleanQueue = encodeURIComponent(String(queueName || DEFAULT_INGRESS_QUEUE).trim());
    const baseEndpoint = queueEndpoint
      ? queueEndpoint.replace(/\/+$/, '')
      : `https://${accountName}.queue.core.windows.net`;
    const url = `${baseEndpoint}/${cleanQueue}/messages`;
    const encodedMessage = Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64');
    const xmlBody = `<QueueMessage><MessageText>${encodedMessage}</MessageText></QueueMessage>`;
    const contentType = 'application/xml; charset=utf-8';
    const contentLength = String(Buffer.byteLength(xmlBody, 'utf8'));
    const xMsDate = new Date().toUTCString();
    const authorization = buildQueueSharedKeyHeader({
      accountName,
      accountKey,
      queueName: cleanQueue,
      xMsDate,
      contentLength,
      contentType,
    });

    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': contentType,
        'Content-Length': contentLength,
        'x-ms-date': xMsDate,
        'x-ms-version': AZURE_STORAGE_QUEUE_API_VERSION,
        Authorization: authorization,
      },
      body: xmlBody,
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });

    if (!response || !response.ok) {
      throw new Error(`Azure Storage Queue enqueue failed with status ${response ? response.status : 'unknown'}.`);
    }
    return { ok: true, status: response.status };
  };
}

async function emitDurableWorkflowEvent({
  eventType,
  roomId,
  workOrderId,
  repo,
  orchestrationEngine,
  sessionType,
  payload = {},
  idempotencyKey,
  allowWhenOff = false,
  forceEmit = false,
  env = process.env,
  nowMs,
  queueSender,
  logger,
} = {}) {
  const config = getDurableWorkflowConfig(env);
  const allowStopWhileOff = allowWhenOff === true && eventType === DURABLE_EVENT_TYPES.STOP_OR_SUPERSEDE;
  if (!config.enabled && !allowStopWhileOff) {
    return { emitted: false, mode: config.mode, skippedReason: 'mode_off' };
  }
  if (String(sessionType || '').trim().toLowerCase() === 'direct') {
    return { emitted: false, mode: config.mode, skippedReason: 'direct_chat_excluded' };
  }
  if (!String(roomId || '').trim() || !String(workOrderId || '').trim()) {
    return { emitted: false, mode: config.mode, skippedReason: 'not_work_order' };
  }
  if (config.mode === 'canary' && !forceEmit && !allowStopWhileOff) {
    const effectiveRepo = repo || payload?.repo || '';
    const isDurableOrder = orchestrationEngine === ORCHESTRATION_ENGINES.DURABLE_V1;
    if (!isDurableOrder && !matchesCanaryScope({ repo: effectiveRepo, roomId, config })) {
      return { emitted: false, mode: config.mode, skippedReason: 'canary_not_matched' };
    }
  }
  if (!config.bridgeSecret) {
    return { emitted: false, mode: config.mode, skippedReason: 'missing_bridge_secret' };
  }

  let envelope;
  try {
    envelope = createSignedEventEnvelope({
      eventType,
      roomId,
      workOrderId,
      payload,
      mode: config.mode,
      secret: config.bridgeSecret,
      nowMs: nowMs ?? Date.now(),
      idempotencyKey,
    });
  } catch (error) {
    if (typeof logger?.warn === 'function') {
      logger.warn('durableWorkflowBridge envelope creation failed (fail-open)', { error: error.message });
    }
    return { emitted: false, mode: config.mode, skippedReason: 'envelope_error', error: error.message };
  }

  const resolvedSender = typeof queueSender === 'function'
    ? queueSender
    : createAzureStorageQueueSender({
      connectionString: config.storageConnectionString,
      queueEndpoint: config.queueEndpoint,
    });

  if (!resolvedSender) {
    return {
      emitted: false,
      mode: config.mode,
      skippedReason: 'missing_queue_sender',
      envelope,
    };
  }

  try {
    await resolvedSender({
      queueName: config.ingressQueueName,
      envelope,
    });
    return {
      emitted: true,
      mode: config.mode,
      shadowMode: config.shadowMode,
      queueName: config.ingressQueueName,
      instanceId: envelope.instanceId,
      idempotencyKey: envelope.idempotencyKey,
      envelope,
    };
  } catch (error) {
    if (typeof logger?.warn === 'function') {
      logger.warn('durableWorkflowBridge enqueue failed (fail-open)', {
        instanceId: envelope.instanceId,
        eventType: envelope.eventType,
        error: error.message,
      });
    }
    return {
      emitted: false,
      mode: config.mode,
      skippedReason: 'enqueue_failed',
      instanceId: envelope.instanceId,
      idempotencyKey: envelope.idempotencyKey,
      error: error.message,
    };
  }
}

function scheduleDurableWorkflowEvent(options = {}) {
  const config = getDurableWorkflowConfig(options.env);
  const allowStopWhileOff = options.allowWhenOff === true
    && options.eventType === DURABLE_EVENT_TYPES.STOP_OR_SUPERSEDE;
  if (!config.enabled && !allowStopWhileOff) {
    return { scheduled: false, mode: config.mode, skippedReason: 'mode_off' };
  }
  if (String(options.sessionType || '').trim().toLowerCase() === 'direct') {
    return { scheduled: false, mode: config.mode, skippedReason: 'direct_chat_excluded' };
  }
  if (!String(options.roomId || '').trim() || !String(options.workOrderId || '').trim()) {
    return { scheduled: false, mode: config.mode, skippedReason: 'not_work_order' };
  }
  if (config.mode === 'canary' && !options.forceEmit && !allowStopWhileOff) {
    const effectiveRepo = options.repo || options.payload?.repo || '';
    const isDurableOrder = options.orchestrationEngine === ORCHESTRATION_ENGINES.DURABLE_V1;
    if (!isDurableOrder && !matchesCanaryScope({ repo: effectiveRepo, roomId: options.roomId, config })) {
      return { scheduled: false, mode: config.mode, skippedReason: 'canary_not_matched' };
    }
  }

  const task = new Promise((resolve) => {
    setImmediate(() => {
      emitDurableWorkflowEvent(options).then(resolve).catch((error) => {
        resolve({ emitted: false, mode: config.mode, skippedReason: 'unexpected_error', error: error.message });
      });
    });
  });

  return { scheduled: true, mode: config.mode, promise: task };
}

module.exports = {
  DURABLE_WORKFLOW_MODES,
  DEFAULT_DURABLE_WORKFLOW_MODE,
  ORCHESTRATION_ENGINES,
  DEFAULT_INGRESS_QUEUE,
  DEFAULT_REPLAY_WINDOW_MS,
  DEFAULT_QUEUE_TIMEOUT_MS,
  ENVELOPE_SCHEMA_VERSION,
  DURABLE_EVENT_TYPES,
  normalizeDurableWorkflowMode,
  parseCsvList,
  getDurableWorkflowConfig,
  matchesCanaryScope,
  resolveWorkOrderOrchestration,
  isDurableManagedWorkOrder,
  buildWorkOrderInstanceId,
  stableStringify,
  buildEventIdempotencyKey,
  computeEnvelopeSignature,
  createSignedEventEnvelope,
  verifySignedEventEnvelope,
  buildQueueSharedKeyHeader,
  createAzureStorageQueueSender,
  emitDurableWorkflowEvent,
  scheduleDurableWorkflowEvent,
};
