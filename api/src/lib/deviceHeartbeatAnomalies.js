'use strict';

const { isStackChanKind } = require('./deviceRelayProjection');
const { sanitizeUpgradeHealth } = require('./upgradeHealth');

const ASR_DEGRADED_THRESHOLD = 3;

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cleanText(raw, maxLen = 120) {
  return typeof raw === 'string' ? raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, maxLen) : '';
}

function sanitizeIso(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function sanitizeBoundedNonNegInt(raw, max = 1_000_000_000) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.min(max, Math.floor(num));
}

const ALLOWED_RETIREMENT_STATES = new Set(['draining', 'retained', 'retiring', 'migrating', 'restarting', 'retired', 'reclaimed']);
const ALLOWED_RETIREMENT_POLICIES = new Set(['preserve', 'idle_migrate', 'restart']);
const ALLOWED_ROLLING_DEVICE_STATUSES = new Set(['online', 'preserved', 'reconnecting']);
const MAX_ROLLING_DURATION_MS = 365 * 86400 * 1000;

function sanitizeRollingUpdate(raw) {
  if (!isPlainObject(raw)) return null;
  const cutovers = sanitizeBoundedNonNegInt(raw.cutovers, 100_000) ?? 0;
  const lastCutoverAt = sanitizeIso(raw.lastCutoverAt);
  let retirement = null;
  if (isPlainObject(raw.retirement)) {
    const r = raw.retirement;
    const rState = cleanText(String(r.state || ''), 24).toLowerCase();
    const rPolicy = cleanText(String(r.policy || ''), 24).toLowerCase();
    const rPort = sanitizeBoundedNonNegInt(r.port, 65535);
    const startedAt = sanitizeIso(r.startedAt);
    const deadlineAt = sanitizeIso(r.deadlineAt);
    const finishedAt = sanitizeIso(r.finishedAt);
    const connectedDevices = sanitizeBoundedNonNegInt(r.connectedDevices, 1024) ?? 0;
    if (ALLOWED_RETIREMENT_STATES.has(rState)) {
      retirement = {
        state: rState,
        ...(rPort !== null ? { port: rPort } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(deadlineAt ? { deadlineAt } : {}),
        ...(finishedAt ? { finishedAt } : {}),
        ...(ALLOWED_RETIREMENT_POLICIES.has(rPolicy) ? { policy: rPolicy } : {}),
        connectedDevices,
      };
    }
  }
  const devices = Array.isArray(raw.devices)
    ? raw.devices.slice(0, 64).map((d) => {
      if (!isPlainObject(d)) return null;
      const deviceId = cleanText(String(d.deviceId || ''), 64);
      if (!deviceId) return null;
      const connected = Boolean(d.connected);
      const rawStatus = cleanText(String(d.status || ''), 24).toLowerCase();
      const status = ALLOWED_ROLLING_DEVICE_STATUSES.has(rawStatus)
        ? rawStatus
        : (connected ? 'online' : 'reconnecting');
      const port = sanitizeBoundedNonNegInt(d.port, 65535);
      const reconnectCount = sanitizeBoundedNonNegInt(d.reconnectCount, 100_000) ?? 0;
      const disconnectedMs = sanitizeBoundedNonNegInt(d.disconnectedMs, MAX_ROLLING_DURATION_MS) ?? 0;
      const lastDisconnectDurationMs = sanitizeBoundedNonNegInt(d.lastDisconnectDurationMs, MAX_ROLLING_DURATION_MS);
      const connectedAt = sanitizeIso(d.connectedAt);
      const disconnectedAt = sanitizeIso(d.disconnectedAt);
      return {
        deviceId,
        connected,
        status,
        ...(port !== null ? { port } : {}),
        reconnectCount,
        disconnectedMs,
        lastDisconnectDurationMs,
        ...(connectedAt ? { connectedAt } : {}),
        ...(disconnectedAt ? { disconnectedAt } : {}),
      };
    }).filter(Boolean)
    : [];
  if (cutovers === 0 && !lastCutoverAt && !retirement && devices.length === 0) return null;
  return {
    cutovers,
    ...(lastCutoverAt ? { lastCutoverAt } : {}),
    retirement,
    devices,
  };
}

function sanitizeUpdateStatus(raw) {
  if (typeof raw === 'string') return cleanText(raw, 80) || null;
  if (!isPlainObject(raw)) return null;
  const out = {};
  if (raw.state !== undefined && raw.state !== null) out.state = cleanText(String(raw.state), 40);
  if (raw.available !== undefined) out.available = Boolean(raw.available);
  if (raw.targetVersion !== undefined && raw.targetVersion !== null) out.targetVersion = cleanText(String(raw.targetVersion), 40);
  if (raw.targetSha !== undefined && raw.targetSha !== null) out.targetSha = cleanText(String(raw.targetSha), 64);
  if (raw.currentSha !== undefined && raw.currentSha !== null) out.currentSha = cleanText(String(raw.currentSha), 64);
  if (raw.failedSha !== undefined && raw.failedSha !== null) out.failedSha = cleanText(String(raw.failedSha), 64);
  if (raw.error !== undefined && raw.error !== null) out.error = cleanText(String(raw.error), 240);
  if (raw.lastError !== undefined && raw.lastError !== null) out.lastError = cleanText(String(raw.lastError), 240);
  if (raw.updatedAt !== undefined && raw.updatedAt !== null) out.updatedAt = sanitizeIso(String(raw.updatedAt));
  if (raw.lastCheckedAt !== undefined && raw.lastCheckedAt !== null) out.lastCheckedAt = sanitizeIso(String(raw.lastCheckedAt));
  if (raw.lastUpdatedAt !== undefined && raw.lastUpdatedAt !== null) out.lastUpdatedAt = sanitizeIso(String(raw.lastUpdatedAt));
  const rollingUpdate = sanitizeRollingUpdate(raw.rollingUpdate);
  if (rollingUpdate) out.rollingUpdate = rollingUpdate;
  const upgradeHealth = sanitizeUpgradeHealth(raw.upgradeHealth);
  if (upgradeHealth) out.upgradeHealth = upgradeHealth;
  return Object.keys(out).length ? out : null;
}

function sanitizeAsrHealth(raw) {
  if (!isPlainObject(raw)) return null;
  const total = sanitizeBoundedNonNegInt(raw.total);
  const ok = sanitizeBoundedNonNegInt(raw.ok);
  const failed = sanitizeBoundedNonNegInt(raw.failed);
  const consecutiveFailures = sanitizeBoundedNonNegInt(raw.consecutiveFailures);
  const lastError = cleanText(raw.lastError, 240);
  const lastProvider = cleanText(raw.lastProvider, 40);
  const lastFailedAt = sanitizeIso(raw.lastFailedAt);
  if (total === null && ok === null && failed === null && consecutiveFailures === null && !lastError && !lastProvider && !lastFailedAt) {
    return null;
  }
  return {
    total: total ?? 0,
    ok: ok ?? 0,
    failed: failed ?? 0,
    consecutiveFailures: consecutiveFailures ?? 0,
    lastError,
    lastProvider,
    lastFailedAt,
  };
}

function resolveAnomalyKindMeta(kind) {
  if (isStackChanKind(kind)) {
    return {
      prefix: 'stackchan',
      source: 'stackchan_device_heartbeat',
      updateSubject: 'StackChan gateway',
      asrSubject: 'StackChan ASR',
      crashSubject: 'StackChan relay',
    };
  }
  const prefix = cleanText(kind, 40).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'device';
  return {
    prefix,
    source: `${prefix}_device_heartbeat`,
    updateSubject: `Device (${prefix})`,
    asrSubject: `Device (${prefix}) ASR`,
    crashSubject: `Device (${prefix})`,
  };
}

function getUpdateStatusError(us) {
  if (!isPlainObject(us)) return '';
  return cleanText(us.lastError || us.error, 240);
}

function getUpdateAnomalyKind(us, prefix = 'stackchan') {
  if (!isPlainObject(us)) return '';
  const state = cleanText(us.state, 40).toLowerCase();
  if (state === 'rolled_back') return `${prefix}_update_rolled_back`;
  if (state === 'error' && getUpdateStatusError(us)) return `${prefix}_update_failed`;
  return '';
}

function isUpdateStatusHealthy(us) {
  if (!isPlainObject(us)) return false;
  const state = cleanText(us.state, 40).toLowerCase();
  return (state === 'up_to_date' || state === 'updated') && !getUpdateStatusError(us);
}

async function emitDeviceHeartbeatAnomalies(store, { existing, record, now }) {
  if (!store || !record) return;
  const meta = resolveAnomalyKindMeta(record.kind);
  const deviceId = record.deviceId;
  const hostId = record.hostId || deviceId;
  const canRecord = typeof store.recordAnomaly === 'function';
  const canResolve = typeof store.resolveAnomaly === 'function';

  const prevUpdate = existing?.updateStatus;
  const nextUpdate = record.updateStatus;
  const prevUpdateKind = getUpdateAnomalyKind(prevUpdate, meta.prefix);
  const nextUpdateKind = getUpdateAnomalyKind(nextUpdate, meta.prefix);

  if (nextUpdateKind && canRecord) {
    const nextErr = getUpdateStatusError(nextUpdate);
    const prevErr = getUpdateStatusError(prevUpdate);
    const nextFailedSha = cleanText(nextUpdate?.failedSha, 64);
    const prevFailedSha = cleanText(prevUpdate?.failedSha, 64);
    const unchanged = prevUpdateKind === nextUpdateKind
      && prevFailedSha === nextFailedSha
      && prevErr === nextErr;
    if (!unchanged) {
      const label = nextUpdateKind === `${meta.prefix}_update_rolled_back` ? 'rolled back' : 'failed';
      try {
        await store.recordAnomaly({
          category: 'host_upgrade_issue',
          severity: 'error',
          source: meta.source,
          signalKey: `${nextUpdateKind}:${deviceId}`,
          hostId,
          message: `${meta.updateSubject} update ${label} (${deviceId})${nextErr ? `: ${nextErr}` : ''}`,
          sample: {
            deviceId,
            kind: nextUpdateKind,
            state: nextUpdate.state,
            currentSha: cleanText(nextUpdate.currentSha, 64),
            failedSha: nextFailedSha,
            lastError: nextErr,
            lastCheckedAt: sanitizeIso(nextUpdate.lastCheckedAt),
            lastUpdatedAt: sanitizeIso(nextUpdate.lastUpdatedAt),
          },
        }, now);
      } catch {
        // Non-fatal: anomaly persistence must never fail a device heartbeat.
      }
    }
  } else if (prevUpdateKind && isUpdateStatusHealthy(nextUpdate) && canResolve) {
    try {
      await store.resolveAnomaly({
        category: 'host_upgrade_issue',
        source: meta.source,
        signalKey: `${prevUpdateKind}:${deviceId}`,
        hostId,
      }, now);
    } catch {
      // Non-fatal
    }
  }

  const prevAsr = existing?.asrHealth;
  const nextAsr = record.asrHealth;
  const prevConsec = Number(prevAsr?.consecutiveFailures) || 0;
  const nextConsec = Number(nextAsr?.consecutiveFailures) || 0;

  if (nextAsr && nextConsec >= ASR_DEGRADED_THRESHOLD && canRecord) {
    const unchanged = prevConsec >= ASR_DEGRADED_THRESHOLD
      && prevConsec === nextConsec
      && (Number(prevAsr?.failed) || 0) === (Number(nextAsr.failed) || 0)
      && cleanText(prevAsr?.lastError, 240) === cleanText(nextAsr.lastError, 240);
    if (!unchanged) {
      try {
        await store.recordAnomaly({
          category: 'silent_degradation',
          severity: 'warning',
          source: meta.source,
          signalKey: `${meta.prefix}_asr_degraded:${deviceId}`,
          hostId,
          message: `${meta.asrSubject} degraded (${deviceId}: ${nextConsec} consecutive failures)`,
          sample: {
            deviceId,
            consecutiveFailures: nextConsec,
            total: nextAsr.total,
            ok: nextAsr.ok,
            failed: nextAsr.failed,
            lastProvider: nextAsr.lastProvider,
            lastError: nextAsr.lastError,
            lastFailedAt: nextAsr.lastFailedAt,
          },
        }, now);
      } catch {
        // Non-fatal: anomaly persistence must never fail a device heartbeat.
      }
    }
  } else if (prevConsec >= ASR_DEGRADED_THRESHOLD && nextAsr && nextConsec === 0 && (Number(nextAsr.ok) || 0) > 0 && canResolve) {
    try {
      await store.resolveAnomaly({
        category: 'silent_degradation',
        source: meta.source,
        signalKey: `${meta.prefix}_asr_degraded:${deviceId}`,
        hostId,
      }, now);
    } catch {
      // Non-fatal
    }
  }

  const prevRec = existing?.availabilityState?.lastRecovery;
  const nextRec = record?.availabilityState?.lastRecovery;
  if (nextRec?.reason === 'program_crash' && canRecord) {
    const unchanged = prevRec?.reason === 'program_crash' && prevRec?.recoveredAt === nextRec.recoveredAt;
    if (!unchanged) {
      try {
        await store.recordAnomaly({
          category: 'silent_degradation',
          severity: 'error',
          source: meta.source,
          signalKey: `${meta.prefix}_relay_crash:${deviceId}`,
          hostId,
          message: `${meta.crashSubject} crashed and restarted (${deviceId})`,
          sample: {
            deviceId,
            reason: 'program_crash',
            recoveredAt: sanitizeIso(nextRec.recoveredAt),
            offlineDurationMs: sanitizeBoundedNonNegInt(nextRec.offlineDurationMs) ?? 0,
          },
        }, now);
      } catch {
        // Non-fatal
      }
    }
  } else if (prevRec?.reason === 'program_crash' && nextRec?.reason !== 'program_crash' && canResolve) {
    try {
      await store.resolveAnomaly({
        category: 'silent_degradation',
        source: meta.source,
        signalKey: `${meta.prefix}_relay_crash:${deviceId}`,
        hostId,
      }, now);
    } catch {
      // Non-fatal
    }
  }
}

module.exports = {
  ASR_DEGRADED_THRESHOLD,
  sanitizeUpdateStatus,
  sanitizeAsrHealth,
  emitDeviceHeartbeatAnomalies,
  emitStackChanHeartbeatAnomalies: emitDeviceHeartbeatAnomalies,
};
