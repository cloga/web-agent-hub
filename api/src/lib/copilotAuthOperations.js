'use strict';

const crypto = require('node:crypto');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPERATION_TTL_MS = 10 * 60 * 1000;
const OPERATION_STATUSES = Object.freeze(['pending', 'code_ready', 'succeeded', 'failed', 'cancelled', 'timed_out']);
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timed_out']);
const ERROR_CODES = new Set([
  'cli_unavailable',
  'code_timeout',
  'timeout',
  'host_busy',
  'unsupported_adapter',
  'login_failed',
  'operation_failed',
]);
const PARTITION_KEY = 'copilot_operations';

const ALLOWED_GHE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com$/i;
const validUuid = (value) => typeof value === 'string' && UUID_RE.test(value);
const slotKey = (hostId) => `host_${crypto.createHash('sha256').update(String(hostId || '')).digest('hex')}`;
const effectiveExpiryMs = (record) => {
  const base = Date.parse(record?.expiresAt);
  const stateExpiry = record?.state?.status === 'code_ready' ? Date.parse(record?.state?.expiresAt) : NaN;
  if (!Number.isFinite(base)) return NaN;
  return Number.isFinite(stateExpiry) ? Math.min(base, stateExpiry) : base;
};
const live = (record) => Boolean(record && effectiveExpiryMs(record) > Date.now() && !TERMINAL.has(record.state?.status));
const conflict = (err) => [409, 412].includes(err?.statusCode);

function canonicalizeVerificationUri(uri) {
  if (typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) return '';
    if (parsed.pathname !== '/login/device') return '';
    const hostname = parsed.hostname.toLowerCase();
    if (hostname !== 'github.com' && !ALLOWED_GHE_HOST_RE.test(hostname)) return '';
    const canonical = `https://${hostname}/login/device`;
    return trimmed.toLowerCase() === canonical ? canonical : '';
  } catch {
    return '';
  }
}

function isValidVerificationUri(uri) {
  return Boolean(canonicalizeVerificationUri(uri));
}

function safeCopilotOperationState(raw, record) {
  const status = OPERATION_STATUSES.includes(raw?.status) ? raw.status : 'failed';
  const state = {
    operationId: record.operationId,
    hostId: record.hostId,
    ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    status,
    expiresAt: record.expiresAt,
    updatedAt: new Date().toISOString(),
  };
  if (status === 'code_ready') {
    const uri = canonicalizeVerificationUri(raw?.verificationUri);
    const code = typeof raw?.userCode === 'string' ? raw.userCode.trim().toUpperCase() : '';
    if (!uri || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
      return null;
    }
    state.verificationUri = uri;
    state.userCode = code;
    const rawExpiry = Date.parse(raw?.expiresAt);
    const recordExpiry = Date.parse(record.expiresAt);
    if (Number.isFinite(rawExpiry) && Number.isFinite(recordExpiry) && rawExpiry > Date.now()) {
      state.expiresAt = new Date(Math.min(rawExpiry, recordExpiry)).toISOString();
    }
  }
  if (status === 'failed' || status === 'timed_out') {
    state.error = ERROR_CODES.has(raw?.error)
      ? raw.error
      : (status === 'timed_out' ? 'timeout' : 'operation_failed');
  }
  return state;
}

async function entity(store, key) {
  try { return await store.sessionsTable.getEntity(PARTITION_KEY, key); }
  catch (err) { if (err.statusCode === 404) return null; throw err; }
}

async function createCopilotAuthOperation(store, record) {
  const key = slotKey(record.hostId);
  if (!store.sessionsTable) {
    store.copilotAuthOperations ||= new Map();
    if (live(store.copilotAuthOperations.get(store.copilotAuthOperations.get(key)))) return null;
    store.copilotAuthOperations.set(record.operationId, structuredClone(record));
    store.copilotAuthOperations.set(key, record.operationId);
    return structuredClone(record);
  }
  await store._ensureInit();
  const previous = await entity(store, key);
  if (previous) {
    const existing = await entity(store, previous.operationId);
    if (existing && live(JSON.parse(existing.payloadJson))) return null;
  }
  const slot = { partitionKey: PARTITION_KEY, rowKey: key, operationId: record.operationId };
  try {
    await store.sessionsTable.submitTransaction([
      ['create', { partitionKey: PARTITION_KEY, rowKey: record.operationId, payloadJson: JSON.stringify(record) }],
      previous ? ['update', slot, 'Replace', { etag: previous.etag }] : ['create', slot],
    ]);
  } catch (err) {
    if (conflict(err)) return null;
    throw err;
  }
  return structuredClone(record);
}

async function getCopilotAuthOperation(store, id) {
  if (!validUuid(id)) return null;
  if (!store.sessionsTable) {
    store.copilotAuthOperations ||= new Map();
    return structuredClone(store.copilotAuthOperations.get(id) || null);
  }
  await store._ensureInit();
  const row = await entity(store, id);
  return row ? JSON.parse(row.payloadJson) : null;
}

async function getActiveCopilotAuthOperation(store, hostId) {
  const key = slotKey(hostId);
  if (!store.sessionsTable) {
    store.copilotAuthOperations ||= new Map();
    const record = store.copilotAuthOperations.get(store.copilotAuthOperations.get(key));
    return live(record) ? structuredClone(record) : null;
  }
  await store._ensureInit();
  const slot = await entity(store, key);
  if (!slot?.operationId) return null;
  const row = await entity(store, slot.operationId);
  if (!row) return null;
  const record = JSON.parse(row.payloadJson);
  return live(record) ? record : null;
}

async function updateCopilotAuthOperation(store, id, mutate) {
  if (!validUuid(id)) return null;
  if (!store.sessionsTable) {
    store.copilotAuthOperations ||= new Map();
    const record = store.copilotAuthOperations.get(id);
    if (!record) return null;
    const next = mutate(structuredClone(record));
    if (!next) return null;
    store.copilotAuthOperations.set(id, structuredClone(next));
    return structuredClone(next);
  }
  await store._ensureInit();
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await entity(store, id);
    if (!row) return null;
    const next = mutate(JSON.parse(row.payloadJson));
    if (!next) return null;
    try {
      await store.sessionsTable.updateEntity(
        { partitionKey: PARTITION_KEY, rowKey: id, payloadJson: JSON.stringify(next) },
        'Replace',
        { etag: row.etag },
      );
      return next;
    } catch (err) {
      if (err.statusCode !== 412) throw err;
    }
  }
  throw new Error('Copilot auth operation update contention.');
}

module.exports = {
  OPERATION_TTL_MS,
  OPERATION_STATUSES,
  TERMINAL,
  ERROR_CODES,
  isValidVerificationUri,
  safeCopilotOperationState,
  createCopilotAuthOperation,
  getCopilotAuthOperation,
  getActiveCopilotAuthOperation,
  updateCopilotAuthOperation,
};
