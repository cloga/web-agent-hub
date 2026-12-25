'use strict';

const crypto = require('node:crypto');
const { loadMembers } = require('./auth');
const { parseFavoriteKey } = require('./sessionFavorites');
const { isDirectSessionBusy } = require('./directPhase');

const PARTITION_KEY = 'host_prune_operations';
const OPERATION_TTL_MS = 5 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TERMINAL = new Set(['succeeded', 'failed', 'timed_out']);
const ERROR_CODES = new Set(['unsupported_adapter', 'host_busy', 'operation_failed', 'timeout']);

function isValidOperationId(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function sanitizeCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function sanitizePruneResult(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    supported: raw.supported !== false,
    dryRun: Boolean(raw.dryRun),
    emptyMaxAgeDays: clampInt(raw.emptyMaxAgeDays, 7, 1, 365),
    maxAgeDays: clampInt(raw.maxAgeDays, 30, 1, 3650),
    totalCount: sanitizeCount(raw.totalCount),
    candidateCount: sanitizeCount(raw.candidateCount),
    emptyCount: sanitizeCount(raw.emptyCount),
    staleCount: sanitizeCount(raw.staleCount),
    exemptCount: sanitizeCount(raw.exemptCount),
    reclaimableBytes: sanitizeCount(raw.reclaimableBytes),
    deletedCount: sanitizeCount(raw.deletedCount),
    deletedEmptyCount: sanitizeCount(raw.deletedEmptyCount),
    deletedStaleCount: sanitizeCount(raw.deletedStaleCount),
    freedBytes: sanitizeCount(raw.freedBytes),
    failedCount: sanitizeCount(raw.failedCount),
    remainingCandidates: sanitizeCount(raw.remainingCandidates),
    remainingTotalCount: sanitizeCount(raw.remainingTotalCount),
    batchLimit: clampInt(raw.batchLimit, 500, 1, 5000),
    truncated: Boolean(raw.truncated),
  };
}

function isLiveOperation(record, nowMs = Date.now()) {
  if (!record || TERMINAL.has(record.status)) return false;
  const expiresMs = Date.parse(record.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs > nowMs;
}

function projectOperation(record, nowMs = Date.now()) {
  if (!record) return null;
  const timedOut = !TERMINAL.has(record.status) && !(Date.parse(record.expiresAt) > nowMs);
  return {
    operationId: record.operationId,
    hostId: record.hostId,
    dryRun: Boolean(record.dryRun),
    status: timedOut ? 'timed_out' : record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    expiresAt: record.expiresAt,
    ...(record.result ? { result: record.result } : {}),
    ...(timedOut ? { error: 'timeout' } : (record.error ? { error: record.error } : {})),
    ...(record.message ? { message: record.message } : {}),
  };
}

async function readTableEntity(store, rowKey) {
  try {
    return await store.sessionsTable.getEntity(PARTITION_KEY, rowKey);
  } catch (err) {
    if (err?.statusCode === 404) return null;
    throw err;
  }
}

async function createPruneOperation(store, { hostId, requestedBy, dryRun, emptyMaxAgeDays, maxAgeDays, maxDelete }) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const record = {
    operationId: crypto.randomUUID(),
    hostId,
    requestedBy,
    dryRun: Boolean(dryRun),
    emptyMaxAgeDays: clampInt(emptyMaxAgeDays, 7, 1, 365),
    maxAgeDays: clampInt(maxAgeDays, 30, 1, 3650),
    maxDelete: clampInt(maxDelete, 500, 1, 5000),
    status: 'pending',
    createdAt: nowIso,
    updatedAt: nowIso,
    expiresAt: new Date(nowMs + OPERATION_TTL_MS).toISOString(),
    result: null,
    error: '',
    message: '',
  };

  const slotKey = `slot_${crypto.createHash('sha256').update(String(hostId)).digest('hex')}`;
  if (!store.sessionsTable) {
    store.hostPruneOperations ||= new Map();
    const existingId = store.hostPruneOperations.get(slotKey);
    if (existingId && isLiveOperation(store.hostPruneOperations.get(existingId), nowMs)) {
      return null;
    }
    store.hostPruneOperations.set(record.operationId, structuredClone(record));
    store.hostPruneOperations.set(slotKey, record.operationId);
    return structuredClone(record);
  }

  await store._ensureInit?.();
  const existingSlot = await readTableEntity(store, slotKey);
  if (existingSlot?.payloadJson) {
    try {
      if (isLiveOperation(JSON.parse(existingSlot.payloadJson), nowMs)) return null;
    } catch {}
  }
  const slotEntity = { partitionKey: PARTITION_KEY, rowKey: slotKey, payloadJson: JSON.stringify(record) };
  try {
    await store.sessionsTable.submitTransaction([
      ['create', { partitionKey: PARTITION_KEY, rowKey: record.operationId, slotKey }],
      existingSlot ? ['update', slotEntity, 'Replace', { etag: existingSlot.etag }] : ['create', slotEntity],
    ]);
  } catch (err) {
    if ([409, 412].includes(err?.statusCode)) return null;
    throw err;
  }
  return structuredClone(record);
}

async function getPruneOperation(store, operationId) {
  if (!isValidOperationId(operationId)) return null;
  if (!store.sessionsTable) {
    const found = store.hostPruneOperations?.get(operationId);
    return found ? structuredClone(found) : null;
  }
  await store._ensureInit?.();
  const index = await readTableEntity(store, operationId);
  if (!index?.slotKey) return null;
  const slot = await readTableEntity(store, index.slotKey);
  if (!slot?.payloadJson) return null;
  try {
    const parsed = JSON.parse(slot.payloadJson);
    return parsed?.operationId === operationId ? parsed : null;
  } catch {
    return null;
  }
}

async function completePruneOperation(store, operationId, hostId, update) {
  if (!isValidOperationId(operationId)) return null;
  if (!store.sessionsTable) {
    const existing = await getPruneOperation(store, operationId);
    if (!existing || existing.hostId !== hostId) return null;
    if (TERMINAL.has(existing.status)) return existing;
    const status = update?.status === 'succeeded' ? 'succeeded' : 'failed';
    const next = {
      ...existing,
      status,
      updatedAt: new Date().toISOString(),
      result: sanitizePruneResult(update?.result),
      error: status === 'failed'
        ? (ERROR_CODES.has(update?.error) ? update.error : 'operation_failed')
        : '',
      message: typeof update?.message === 'string' ? update.message.slice(0, 200) : '',
    };
    store.hostPruneOperations ||= new Map();
    store.hostPruneOperations.set(operationId, structuredClone(next));
    return structuredClone(next);
  }
  await store._ensureInit?.();
  const index = await readTableEntity(store, operationId);
  if (!index?.slotKey) return null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const slot = await readTableEntity(store, index.slotKey);
    if (!slot?.payloadJson) return null;
    let existing;
    try { existing = JSON.parse(slot.payloadJson); } catch { return null; }
    if (!existing || existing.operationId !== operationId || existing.hostId !== hostId) return null;
    if (TERMINAL.has(existing.status)) return existing;
    const status = update?.status === 'succeeded' ? 'succeeded' : 'failed';
    const next = {
      ...existing,
      status,
      updatedAt: new Date().toISOString(),
      result: sanitizePruneResult(update?.result),
      error: status === 'failed'
        ? (ERROR_CODES.has(update?.error) ? update.error : 'operation_failed')
        : '',
      message: typeof update?.message === 'string' ? update.message.slice(0, 200) : '',
    };
    try {
      await store.sessionsTable.updateEntity(
        { partitionKey: PARTITION_KEY, rowKey: index.slotKey, payloadJson: JSON.stringify(next) },
        'Replace',
        { etag: slot.etag },
      );
      return next;
    } catch (err) {
      if ([409, 412].includes(err?.statusCode)) continue;
      throw err;
    }
  }
  return null;
}

async function collectHostPruneExemptions(store, hostId, hostRecord = null) {
  const members = loadMembers();
  const memberIds = Array.isArray(members) && members.length > 0
    ? [...new Set(members.map((m) => m?.memberId).filter(Boolean))]
    : [];

  const exemptSessionIds = new Set();
  const activeSessionIds = new Set();
  if (Array.isArray(hostRecord?.activeSessionIds)) {
    for (const id of hostRecord.activeSessionIds) {
      if (typeof id === 'string' && id.trim()) activeSessionIds.add(id.trim());
    }
  }

  for (const memberId of memberIds) {
    let favRecord;
    try {
      favRecord = typeof store.getSessionFavorites === 'function'
        ? await store.getSessionFavorites(memberId)
        : { refs: [] };
    } catch {
      return { ok: false, error: 'favorites_unavailable' };
    }
    if (!favRecord || typeof favRecord !== 'object') {
      return { ok: false, error: 'favorites_unavailable' };
    }

    let sessions = [];
    try {
      sessions = await store.listSessionsForMember(memberId, true);
    } catch {
      return { ok: false, error: 'sessions_unavailable' };
    }
    const byId = new Map();
    for (const s of sessions) {
      if (!s || s.hostId !== hostId) continue;
      byId.set(s.sessionId, s);
      if (isDirectSessionBusy(s, hostRecord)) {
        activeSessionIds.add(s.sessionId);
        if (s.dshSessionId) activeSessionIds.add(s.dshSessionId);
      }
    }

    for (const ref of Array.isArray(favRecord.refs) ? favRecord.refs : []) {
      if (!ref || typeof ref !== 'object') continue;
      if (ref.sessionId && byId.has(ref.sessionId)) {
        exemptSessionIds.add(ref.sessionId);
        const linked = byId.get(ref.sessionId);
        if (linked?.dshSessionId) exemptSessionIds.add(linked.dshSessionId);
      }
      const parts = parseFavoriteKey(ref.key);
      if (parts?.length === 1 && byId.has(parts[0])) {
        exemptSessionIds.add(parts[0]);
        const linked = byId.get(parts[0]);
        if (linked?.dshSessionId) exemptSessionIds.add(linked.dshSessionId);
      } else if (parts?.length === 2 && parts[0] === hostId && parts[1]) {
        exemptSessionIds.add(parts[1]);
      }
    }
  }

  return {
    ok: true,
    exemptSessionIds: [...exemptSessionIds],
    activeSessionIds: [...activeSessionIds],
  };
}

module.exports = {
  OPERATION_TTL_MS,
  isValidOperationId,
  sanitizePruneResult,
  projectOperation,
  createPruneOperation,
  getPruneOperation,
  completePruneOperation,
  collectHostPruneExemptions,
};
