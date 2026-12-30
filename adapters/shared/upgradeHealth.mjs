import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const UPGRADE_STAGES = Object.freeze([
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

export const UPGRADE_OUTCOMES = Object.freeze([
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

export const UPGRADE_ERROR_CODES = Object.freeze([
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
const TERMINAL_OUTCOMES = new Set(['committed', 'restored', 'failed', 'blocked', 'skipped']);
const MAX_HISTORY_ITEMS = 12;

function cleanVersion(value) {
  return String(value || '').trim().replace(/[^a-zA-Z0-9._+-]/g, '').slice(0, 40);
}

function cleanSha(value) {
  const s = String(value || '').trim().toLowerCase();
  return /^[0-9a-f]{7,64}$/.test(s) ? s.slice(0, 12) : '';
}

function cleanErrorCode(value) {
  if (!value) return null;
  const upper = String(value).trim().toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 32);
  return ERROR_CODE_SET.has(upper) && upper !== 'NONE' ? upper : null;
}

function cleanIso(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function sanitizeUpgradeHealthSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const stage = STAGE_SET.has(raw.stage) ? raw.stage : null;
  const outcome = OUTCOME_SET.has(raw.outcome) ? raw.outcome : null;
  if (!stage || !outcome) return null;
  const attemptId = typeof raw.attemptId === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(raw.attemptId.trim()) ? raw.attemptId.trim() : '';
  const errorCode = cleanErrorCode(raw.errorCode);
  const updatedAt = cleanIso(raw.updatedAt);
  const history = Array.isArray(raw.history)
    ? raw.history.filter((e) => e && STAGE_SET.has(e.stage) && OUTCOME_SET.has(e.outcome)).slice(-MAX_HISTORY_ITEMS).map((e) => ({
      stage: e.stage,
      outcome: e.outcome,
      ...(typeof e.durationMs === 'number' && Number.isFinite(e.durationMs) && e.durationMs >= 0 ? { durationMs: Math.round(e.durationMs) } : {}),
      ...(cleanErrorCode(e.errorCode) ? { errorCode: cleanErrorCode(e.errorCode) } : {}),
      ...(cleanIso(e.at) ? { at: cleanIso(e.at) } : {}),
    }))
    : [];
  return {
    ...(attemptId ? { attemptId } : {}),
    trigger: raw.trigger === 'manual' ? 'manual' : 'automatic',
    ...(cleanVersion(raw.fromVersion) ? { fromVersion: cleanVersion(raw.fromVersion) } : {}),
    ...(cleanVersion(raw.toVersion) ? { toVersion: cleanVersion(raw.toVersion) } : {}),
    ...(cleanSha(raw.fromSha) ? { fromSha: cleanSha(raw.fromSha) } : {}),
    ...(cleanSha(raw.toSha) ? { toSha: cleanSha(raw.toSha) } : {}),
    stage,
    outcome,
    ...(errorCode ? { errorCode } : {}),
    ...(cleanIso(raw.startedAt) ? { startedAt: cleanIso(raw.startedAt) } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(cleanIso(raw.stageStartedAt) ? { stageStartedAt: cleanIso(raw.stageStartedAt) } : {}),
    ...(typeof raw.stageDurationMs === 'number' && Number.isFinite(raw.stageDurationMs) && raw.stageDurationMs >= 0 ? { stageDurationMs: Math.round(raw.stageDurationMs) } : {}),
    ...(typeof raw.totalDurationMs === 'number' && Number.isFinite(raw.totalDurationMs) && raw.totalDurationMs >= 0 ? { totalDurationMs: Math.round(raw.totalDurationMs) } : {}),
    committedAt: stage === 'commit' && outcome === 'committed' ? (cleanIso(raw.committedAt) || updatedAt) : null,
    restoredAt: outcome === 'restored' ? (cleanIso(raw.restoredAt) || updatedAt) : null,
    ...(history.length ? { history } : {}),
  };
}

export function classifyUpgradeError(err) {
  const rawCode = String(err?.code || '').trim().toUpperCase();
  if (rawCode === 'EACCES' || rawCode === 'EPERM') return { outcome: 'blocked', errorCode: rawCode };
  if (rawCode === 'ENOENT' || rawCode === 'ENOSPC' || rawCode === 'ETIMEDOUT') {
    return { outcome: 'failed', errorCode: rawCode };
  }
  const msg = String(err?.message || err || '');
  if (/\bEACCES\b/i.test(msg)) return { outcome: 'blocked', errorCode: 'EACCES' };
  if (/\bEPERM\b/i.test(msg) || /permission denied/i.test(msg)) return { outcome: 'blocked', errorCode: 'EPERM' };
  if (/signature|ed25519/i.test(msg)) return { outcome: 'failed', errorCode: 'SIG_INVALID' };
  if (/rollback|anti-rollback|seq\b/i.test(msg)) return { outcome: 'failed', errorCode: 'SEQ_ROLLBACK' };
  if (/sha-?256|mismatch|digest/i.test(msg)) return { outcome: 'failed', errorCode: 'SHA_MISMATCH' };
  if (/healthz?|warmup timed out/i.test(msg)) return { outcome: 'failed', errorCode: 'HEALTH_TIMEOUT' };
  if (/exited|crash/i.test(msg)) return { outcome: 'failed', errorCode: 'EARLY_EXIT' };
  if (/shell|minShellVersion/i.test(msg)) return { outcome: 'blocked', errorCode: 'INCOMPATIBLE_SHELL' };
  if (/http\s+\d{3}/i.test(msg)) return { outcome: 'failed', errorCode: 'HTTP_ERROR' };
  if (/timed?\s*out|timeout|aborted/i.test(msg)) return { outcome: 'failed', errorCode: 'ETIMEDOUT' };
  if (/manifest/i.test(msg)) return { outcome: 'failed', errorCode: 'MANIFEST_INVALID' };
  if (/ipc|activate_ipc/i.test(msg)) return { outcome: 'failed', errorCode: 'IPC_FAILED' };
  return { outcome: 'failed', errorCode: 'UNKNOWN' };
}

function writeJsonAtomic(filePath, data) {
  if (!filePath) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    try {
      fs.renameSync(tmp, filePath);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
    }
  } catch {
    // Diagnostics persistence must never block or fail a live update.
  }
}

function readPersistedState(filePath) {
  if (!filePath) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (!STAGE_SET.has(parsed.stage) || !OUTCOME_SET.has(parsed.outcome)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function createUpgradeHealthTracker({ statePath = '', now = Date.now } = {}) {
  let state = readPersistedState(statePath);

  const persist = () => {
    if (state) writeJsonAtomic(statePath, state);
  };

  function beginAttempt({
    fromVersion = '',
    toVersion = '',
    fromSha = '',
    toSha = '',
    trigger = 'automatic',
    stage = 'check',
  } = {}) {
    const ts = Number(now());
    const iso = new Date(ts).toISOString();
    const validStage = STAGE_SET.has(stage) ? stage : 'check';
    const attemptId = `upg_${crypto.randomBytes(8).toString('hex')}`;
    state = {
      attemptId,
      trigger: trigger === 'manual' ? 'manual' : 'automatic',
      fromVersion: cleanVersion(fromVersion),
      toVersion: cleanVersion(toVersion),
      fromSha: cleanSha(fromSha),
      toSha: cleanSha(toSha),
      stage: validStage,
      outcome: 'in_progress',
      errorCode: null,
      startedAt: iso,
      updatedAt: iso,
      stageStartedAt: iso,
      stageDurationMs: 0,
      totalDurationMs: 0,
      committedAt: null,
      restoredAt: null,
      history: [{ stage: validStage, outcome: 'in_progress', durationMs: 0, at: iso }],
    };
    persist();
    return attemptId;
  }

  function ensureAttempt(meta = {}) {
    if (!state || TERMINAL_OUTCOMES.has(state.outcome)) {
      beginAttempt(meta);
    } else {
      if (meta.toVersion && !state.toVersion) state.toVersion = cleanVersion(meta.toVersion);
      if (meta.toSha && !state.toSha) state.toSha = cleanSha(meta.toSha);
      if (meta.fromVersion && !state.fromVersion) state.fromVersion = cleanVersion(meta.fromVersion);
      if (meta.fromSha && !state.fromSha) state.fromSha = cleanSha(meta.fromSha);
    }
    return state.attemptId;
  }

  function recordStage(stage, outcome = 'in_progress', { errorCode = null, toVersion = '', toSha = '', allowTerminalTransition = false } = {}) {
    if (!STAGE_SET.has(stage) || !OUTCOME_SET.has(outcome)) return null;
    if (!allowTerminalTransition || !state || state.outcome === 'committed') {
      ensureAttempt({ toVersion, toSha, stage });
    }
    const ts = Number(now());
    const iso = new Date(ts).toISOString();
    const prevStageStartMs = Date.parse(state.stageStartedAt || state.startedAt);
    const startMs = Date.parse(state.startedAt);
    const isSameStage = state.stage === stage;
    const stageDurationMs = isSameStage && Number.isFinite(prevStageStartMs)
      ? Math.max(0, Math.round(ts - prevStageStartMs))
      : 0;
    const totalDurationMs = Number.isFinite(startMs) ? Math.max(0, Math.round(ts - startMs)) : 0;
    const cleanCode = cleanErrorCode(errorCode);

    if (toVersion) state.toVersion = cleanVersion(toVersion);
    if (toSha) state.toSha = cleanSha(toSha);
    state.stage = stage;
    state.outcome = outcome;
    state.errorCode = cleanCode;
    state.updatedAt = iso;
    if (!isSameStage) state.stageStartedAt = iso;
    state.stageDurationMs = stageDurationMs;
    state.totalDurationMs = totalDurationMs;
    if (stage === 'commit' && outcome === 'committed') {
      state.committedAt = iso;
    } else if (outcome === 'restored') {
      state.restoredAt = iso;
      state.committedAt = null;
    }

    const hist = Array.isArray(state.history) ? state.history.slice(-(MAX_HISTORY_ITEMS - 1)) : [];
    hist.push({
      stage,
      outcome,
      durationMs: stageDurationMs,
      ...(cleanCode ? { errorCode: cleanCode } : {}),
      at: iso,
    });
    state.history = hist;
    persist();
    return getSnapshot();
  }

  function recordError(stage, err, extra = {}) {
    const { outcome, errorCode } = classifyUpgradeError(err);
    return recordStage(stage, outcome, { ...extra, errorCode });
  }

  function recordRollback({ stage = 'health', errorCode = 'EARLY_EXIT', restoredVersion = '' } = {}) {
    const validStage = STAGE_SET.has(stage) ? stage : 'health';
    const cleanCode = cleanErrorCode(errorCode) || 'UNKNOWN';
    if (!state || state.outcome === 'committed') {
      beginAttempt({ fromVersion: restoredVersion, stage: validStage });
    }
    return recordStage(validStage, 'restored', { errorCode: cleanCode, allowTerminalTransition: true });
  }

  function hasPendingAttempt() {
    return Boolean(state && !TERMINAL_OUTCOMES.has(state.outcome));
  }

  const ACTIVATION_STAGES = new Set(['apply', 'handoff', 'activate', 'health']);
  function isReadyForActivation(targetSha = '') {
    if (!hasPendingAttempt() || !ACTIVATION_STAGES.has(state.stage)) return false;
    if (state.outcome !== 'in_progress' && state.outcome !== 'succeeded') return false;
    const targetPrefix = cleanSha(targetSha);
    if (state.toSha && state.toSha !== targetPrefix) return false;
    return true;
  }

  let commitTimer = null;

  function clearCommitWindow() {
    if (commitTimer) {
      clearTimeout(commitTimer);
      commitTimer = null;
    }
  }

  function armCommitWindow({ delayMs, targetVersion = '', targetSha = '', isStillActive, onCommitted } = {}) {
    clearCommitWindow();
    if (!isReadyForActivation(targetSha)) return false;
    recordStage('activate', 'succeeded', { toVersion: targetVersion, toSha: targetSha });
    recordStage('health', 'in_progress');
    commitTimer = setTimeout(() => {
      commitTimer = null;
      if (typeof isStillActive === 'function' && !isStillActive()) return;
      recordStage('health', 'succeeded');
      recordStage('register', 'succeeded');
      recordStage('commit', 'committed');
      try { onCommitted?.(getSnapshot()); } catch {}
    }, Math.max(0, Number(delayMs) || 0));
    commitTimer.unref?.();
    return true;
  }

  function getSnapshot() {
    if (!state) return null;
    return {
      ...state,
      history: Array.isArray(state.history) ? state.history.map((h) => ({ ...h })) : [],
    };
  }

  return {
    beginAttempt,
    ensureAttempt,
    recordStage,
    recordError,
    recordRollback,
    hasPendingAttempt,
    isReadyForActivation,
    armCommitWindow,
    clearCommitWindow,
    getSnapshot,
  };
}
