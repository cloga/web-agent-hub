'use strict';

const UPGRADE_STAGES = Object.freeze([
  'check',
  'download',
  'verify',
  'stage',
  'drain',
  'apply',
  'handoff',
  'activate',
  'health',
  'register',
  'commit',
]);

const UPGRADE_OUTCOMES = Object.freeze([
  'pending',
  'in_progress',
  'succeeded',
  'deferred',
  'blocked',
  'failed',
  'restored',
  'committed',
  'skipped',
]);

const UPGRADE_ERROR_CODES = Object.freeze([
  'NONE',
  'EACCES',
  'EPERM',
  'ENOENT',
  'ENOSPC',
  'ETIMEDOUT',
  'SHA_MISMATCH',
  'SIG_INVALID',
  'SEQ_ROLLBACK',
  'HEALTH_TIMEOUT',
  'EARLY_EXIT',
  'REGISTER_TIMEOUT',
  'BUSY_DEFERRED',
  'IPC_FAILED',
  'MANIFEST_INVALID',
  'HTTP_ERROR',
  'INCOMPATIBLE_SHELL',
  'UNKNOWN',
]);

const STAGE_SET = new Set(UPGRADE_STAGES);
const OUTCOME_SET = new Set(UPGRADE_OUTCOMES);
const ERROR_CODE_SET = new Set(UPGRADE_ERROR_CODES);
const TRIGGER_SET = new Set(['automatic', 'manual']);
const MAX_HISTORY_ITEMS = 12;
const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

function sanitizeIso(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function sanitizeDurationMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.min(MAX_DURATION_MS, Math.round(value));
}

function sanitizeVersion(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  const cleaned = s.replace(/[^a-zA-Z0-9._+-]/g, '').slice(0, 40);
  return cleaned;
}

function sanitizeShaPrefix(value) {
  const s = String(value || '').trim().toLowerCase();
  return /^[0-9a-f]{7,64}$/.test(s) ? s.slice(0, 12) : '';
}

function sanitizeAttemptId(value) {
  const s = String(value || '').trim();
  return /^[a-zA-Z0-9._-]{1,64}$/.test(s) ? s : '';
}

function sanitizeErrorCode(value) {
  if (!value) return null;
  const upper = String(value).trim().toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 32);
  return ERROR_CODE_SET.has(upper) && upper !== 'NONE' ? upper : null;
}

function sanitizeHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const stage = STAGE_SET.has(entry.stage) ? entry.stage : null;
  const outcome = OUTCOME_SET.has(entry.outcome) ? entry.outcome : null;
  if (!stage || !outcome) return null;
  const durationMs = sanitizeDurationMs(entry.durationMs);
  const errorCode = sanitizeErrorCode(entry.errorCode);
  const at = sanitizeIso(entry.at);
  return {
    stage,
    outcome,
    ...(durationMs !== null ? { durationMs } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(at ? { at } : {}),
  };
}

function sanitizeUpgradeHealth(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const stage = STAGE_SET.has(raw.stage) ? raw.stage : null;
  const outcome = OUTCOME_SET.has(raw.outcome) ? raw.outcome : null;
  if (!stage || !outcome) return null;

  const attemptId = sanitizeAttemptId(raw.attemptId);
  const trigger = TRIGGER_SET.has(raw.trigger) ? raw.trigger : 'automatic';
  const fromVersion = sanitizeVersion(raw.fromVersion);
  const toVersion = sanitizeVersion(raw.toVersion);
  const fromSha = sanitizeShaPrefix(raw.fromSha);
  const toSha = sanitizeShaPrefix(raw.toSha);
  const errorCode = sanitizeErrorCode(raw.errorCode);
  const startedAt = sanitizeIso(raw.startedAt);
  const updatedAt = sanitizeIso(raw.updatedAt);
  const stageStartedAt = sanitizeIso(raw.stageStartedAt);
  const stageDurationMs = sanitizeDurationMs(raw.stageDurationMs);
  const totalDurationMs = sanitizeDurationMs(raw.totalDurationMs);
  const committedAt = stage === 'commit' && outcome === 'committed' ? (sanitizeIso(raw.committedAt) || updatedAt) : null;
  const restoredAt = outcome === 'restored' ? (sanitizeIso(raw.restoredAt) || updatedAt) : null;
  const history = Array.isArray(raw.history)
    ? raw.history.map(sanitizeHistoryEntry).filter(Boolean).slice(-MAX_HISTORY_ITEMS)
    : [];

  return {
    ...(attemptId ? { attemptId } : {}),
    trigger,
    ...(fromVersion ? { fromVersion } : {}),
    ...(toVersion ? { toVersion } : {}),
    ...(fromSha ? { fromSha } : {}),
    ...(toSha ? { toSha } : {}),
    stage,
    outcome,
    ...(errorCode ? { errorCode } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(stageStartedAt ? { stageStartedAt } : {}),
    ...(stageDurationMs !== null ? { stageDurationMs } : {}),
    ...(totalDurationMs !== null ? { totalDurationMs } : {}),
    committedAt,
    restoredAt,
    ...(history.length ? { history } : {}),
  };
}

function summarizeFleetUpgradeHealth(hosts = []) {
  const byStage = {};
  let observedHosts = 0;
  let committed = 0;
  let inProgress = 0;
  let deferred = 0;
  let blocked = 0;
  let restored = 0;
  let failed = 0;
  const attention = [];

  for (const host of Array.isArray(hosts) ? hosts : []) {
    const uh = sanitizeUpgradeHealth(host?.upgradeHealth || host?.updateStatus?.upgradeHealth);
    if (!uh) continue;
    observedHosts += 1;
    byStage[uh.stage] = (byStage[uh.stage] || 0) + 1;

    if (uh.outcome === 'committed') committed += 1;
    else if (uh.outcome === 'blocked') blocked += 1;
    else if (uh.outcome === 'restored') restored += 1;
    else if (uh.outcome === 'failed') failed += 1;
    else if (uh.outcome === 'deferred') deferred += 1;
    else if (uh.outcome === 'in_progress' || uh.outcome === 'pending' || (uh.outcome === 'succeeded' && uh.stage !== 'commit')) {
      inProgress += 1;
    }

    if (['blocked', 'restored', 'failed', 'deferred'].includes(uh.outcome)
      || (uh.outcome === 'in_progress' && uh.stage !== 'check')) {
      attention.push({
        ...(host?.hostId ? { hostId: host.hostId } : {}),
        stage: uh.stage,
        outcome: uh.outcome,
        ...(uh.errorCode ? { errorCode: uh.errorCode } : {}),
        ...(uh.toVersion ? { toVersion: uh.toVersion } : {}),
        ...(uh.updatedAt ? { updatedAt: uh.updatedAt } : {}),
      });
    }
  }

  return {
    observedHosts,
    committed,
    inProgress,
    deferred,
    blocked,
    restored,
    failed,
    byStage,
    ...(attention.length ? { attention } : {}),
  };
}

module.exports = {
  UPGRADE_STAGES,
  UPGRADE_OUTCOMES,
  UPGRADE_ERROR_CODES,
  sanitizeUpgradeHealth,
  summarizeFleetUpgradeHealth,
};
