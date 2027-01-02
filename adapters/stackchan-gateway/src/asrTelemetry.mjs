import fsSync, { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { classifyEmptyStream } from './speechErrors.mjs';

const DEFAULT_MAX_ENTRIES = 100;
const DEFAULT_MAX_LOG_BYTES = 1024 * 1024;
const DISK_REASONS = /^(?:fallback:)?(?:empty|empty_transcript|no_final_phrase|missing_final|aborted|ws_error|ws_closed|ws_timeout|timeout|finish_timeout|retry_failed|stream_unavailable|asr_error|provider_status)$/;
const RETRY_REASONS = new Set(['ws_error', 'ws_closed', 'ws_timeout', 'timeout', 'finish_timeout']);

function attemptMetrics(raw) {
  const retryCount = raw.retryCount === 1 ? 1 : 0;
  const fallbackReason = typeof raw.fallbackReason === 'string' && DISK_REASONS.test(raw.fallbackReason)
    ? raw.fallbackReason : 'asr_error';
  return {
    retryCount,
    retrySucceeded: retryCount === 1 && raw.retrySucceeded === true,
    ...(retryCount && RETRY_REASONS.has(raw.retryReason) ? { retryReason: raw.retryReason } : {}),
    ...(raw.fallbackUsed ? { fallbackReason } : {}),
  };
}

/**
 * Detect whether a streaming partial transcript revised/retracted earlier text
 * rather than cleanly extending the previous hypothesis.
 */
export function isPartialFlicker(prevText, nextText) {
  const prev = String(prevText || '').trim();
  const next = String(nextText || '').trim();
  if (!prev || !next || prev === next) return false;
  return !next.startsWith(prev);
}

function toFiniteNonNeg(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function segmentMetrics(raw = {}) {
  const fields = {};
  if (['server_vad', 'manual'].includes(raw.turnDetectionMode)) fields.turnDetectionMode = raw.turnDetectionMode;
  if (['items', 'smart', 'arrival'].includes(raw.stitchMode)) fields.stitchMode = raw.stitchMode;
  if (typeof raw.partialSafetyNetUsed === 'boolean') fields.partialSafetyNetUsed = raw.partialSafetyNetUsed;
  for (const key of ['vadSilenceMs', 'finalSegmentsCount', 'rotatedSessionsCount', 'tailWaitMs']) {
    if (Number.isSafeInteger(raw[key]) && raw[key] >= 0) fields[key] = raw[key];
  }
  return fields;
}

function computePercentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeSeries(values) {
  const clean = values.filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  if (clean.length === 0) return { count: 0, p50: null, p90: null, avg: null };
  clean.sort((a, b) => a - b);
  const sum = clean.reduce((acc, v) => acc + v, 0);
  return {
    count: clean.length,
    p50: computePercentile(clean, 50),
    p90: computePercentile(clean, 90),
    avg: Math.round(sum / clean.length),
  };
}

export function normalizeDenoiseMetrics(raw = {}) {
  const value = raw.denoiseMs;
  const ms = value == null || value === '' || typeof value === 'boolean' ? NaN : Number(value);
  return {
    denoiseMs: Number.isFinite(ms) && ms >= 0 ? Number(ms.toFixed(3)) : null,
    ...(Number.isInteger(raw.denoiseChunks) && raw.denoiseChunks >= 0 ? { denoiseChunks: raw.denoiseChunks } : {}),
    ...(typeof raw.denoiseApplied === 'boolean' ? { denoiseApplied: raw.denoiseApplied } : {}),
    ...(raw.denoiseBackend ? { denoiseBackend: String(raw.denoiseBackend).slice(0, 40) } : {}),
    ...(raw.denoiseMode ? { denoiseMode: String(raw.denoiseMode).slice(0, 40) } : {}),
    ...(typeof raw.denoiseDegraded === 'string' ? { denoiseDegraded: raw.denoiseDegraded.slice(0, 40) } : {}),
    ...Object.fromEntries(['rawRmsDb', 'denoisedRmsDb', 'denoiseAttenuationDb'].flatMap((key) => (
      Number.isFinite(raw[key]) ? [[key, raw[key]]] : []
    ))),
  };
}

export function updateLastDenoiseDiagnostics(diagnostics, raw) {
  const metrics = normalizeDenoiseMetrics(raw);
  Object.assign(diagnostics, {
    lastDenoiseMs: metrics.denoiseMs, lastDenoiseChunks: metrics.denoiseChunks ?? 0,
    lastDenoiseApplied: metrics.denoiseApplied ?? false, lastDenoiseBackend: metrics.denoiseBackend ?? '',
    lastDenoiseMode: metrics.denoiseMode ?? '', lastDenoiseDegraded: metrics.denoiseDegraded ?? '',
  });
  return metrics;
}

function toFiniteNumberOrNull(value, digits = 1) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

/**
 * Normalize a single ASR turn telemetry record into a safe, serializable shape.
 */
export function normalizeAsrTelemetryRecord(raw = {}, nowImpl = Date.now) {
  const provider = String(raw.provider || 'unknown').trim() || 'unknown';
  const model = String(raw.model || '').trim();
  const partialsCount = toFiniteNonNeg(raw.partialsCount) ?? 0;
  const partialFlickerCount = toFiniteNonNeg(raw.partialFlickerCount) ?? 0;
  const audioBytes = toFiniteNonNeg(raw.audioBytes) ?? 0;
  const estimatedAudioMs = audioBytes > 0 ? Math.round((audioBytes / 32000) * 1000) : null;
  const audioDurationMs = toFiniteNonNeg(raw.audioDurationMs) ?? estimatedAudioMs;
  const preDenoiseRmsDb = toFiniteNumberOrNull(raw.preDenoiseRmsDb, 1);
  const postDenoiseRmsDb = toFiniteNumberOrNull(raw.postDenoiseRmsDb, 1);
  const lastPartial = raw.lastPartial ? String(raw.lastPartial).replace(/[\r\n]+/g, ' ').trim().slice(0, 160) : '';
  return {
    ts: raw.ts ? String(raw.ts) : new Date(nowImpl()).toISOString(),
    provider,
    model: model || provider,
    ...(raw.delayProfile ? { delayProfile: String(raw.delayProfile) } : {}),
    ...(raw.mode ? { mode: String(raw.mode) } : {}),
    ...(raw.noiseSuppression === 0 || raw.noiseSuppression === 1 ? { noiseSuppression: raw.noiseSuppression } : {}),
    ...segmentMetrics(raw),
    ...attemptMetrics(raw),
    usedStreaming: Boolean(raw.usedStreaming),
    fallbackUsed: Boolean(raw.fallbackUsed),
    ...(raw.suspectedEmpty === true ? { suspectedEmpty: true } : {}),
    ok: Boolean(raw.ok),
    ...(raw.reason ? { reason: String(raw.reason).slice(0, 120) } : {}),
    ...(raw.errorCode ? { errorCode: String(raw.errorCode).slice(0, 80) } : {}),
    connectMs: toFiniteNonNeg(raw.connectMs),
    ttftMs: toFiniteNonNeg(raw.ttftMs),
    e2fMs: toFiniteNonNeg(raw.e2fMs),
    totalMs: toFiniteNonNeg(raw.totalMs),
    audioBytes,
    audioDurationMs,
    partialsCount,
    partialFlickerCount,
    ...(lastPartial ? { lastPartial } : {}),
    textChars: toFiniteNonNeg(raw.textChars) ?? 0,
    ...(raw.vadMethod ? { vadMethod: String(raw.vadMethod) } : {}),
    ...(preDenoiseRmsDb !== null ? { preDenoiseRmsDb } : {}),
    ...(postDenoiseRmsDb !== null ? { postDenoiseRmsDb } : {}),
    ...normalizeDenoiseMetrics(raw),
    ...(raw.streamingDenoise ? { streamingDenoise: normalizeDenoiseMetrics(raw.streamingDenoise) } : {}),
  };
}

const MAX_ASR_RELOAD_BYTES = 2 * 1024 * 1024;

/**
 * Rolling ASR telemetry collector with per-provider/model P50/P90 aggregation
 * and optional private, bounded JSONL persistence that reloads across restarts.
 */
export function createAsrTelemetryStore({
  maxEntries = DEFAULT_MAX_ENTRIES,
  logFile = '',
  maxLogBytes = DEFAULT_MAX_LOG_BYTES,
  logger = console,
  nowImpl = Date.now,
} = {}) {
  const cap = Math.max(10, Math.min(2000, Math.floor(Number(maxEntries) || DEFAULT_MAX_ENTRIES)));
  const resolvedLogFile = String(logFile || '').trim();
  const entries = [];
  const pending = [];
  let writeQueue = null;
  let logWarned = false;

  function loadPersistedEntries() {
    if (!resolvedLogFile) return;
    try {
      if (!fsSync.existsSync(resolvedLogFile)) return;
      const stat = fsSync.statSync(resolvedLogFile);
      if (!stat.isFile() || stat.size <= 0) return;
      let rawText = '';
      let truncatedHead = false;
      if (stat.size <= MAX_ASR_RELOAD_BYTES) {
        rawText = fsSync.readFileSync(resolvedLogFile, 'utf8');
      } else {
        truncatedHead = true;
        const fd = fsSync.openSync(resolvedLogFile, 'r');
        try {
          const buf = Buffer.allocUnsafe(MAX_ASR_RELOAD_BYTES);
          const bytesRead = fsSync.readSync(fd, buf, 0, MAX_ASR_RELOAD_BYTES, stat.size - MAX_ASR_RELOAD_BYTES);
          rawText = buf.subarray(0, bytesRead).toString('utf8');
        } finally {
          fsSync.closeSync(fd);
        }
      }
      const lines = rawText.split(/\r?\n/);
      if (truncatedHead && lines.length > 0) lines.shift();
      const loaded = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            loaded.push(normalizeAsrTelemetryRecord(parsed, nowImpl));
          }
        } catch { /* skip malformed line */ }
      }
      const tail = loaded.length > cap ? loaded.slice(-cap) : loaded;
      entries.push(...tail);
    } catch (err) {
      logger?.warn?.(`[asr-telemetry] failed to reload JSONL log (${resolvedLogFile}): ${err?.message || err}`);
    }
  }

  function warnOnce(err) {
    if (logWarned) return;
    logWarned = true;
    logger?.warn?.(`[asr-telemetry] local JSONL persistence failed (${err?.code || 'write_failed'})`);
  }
  function diskLine({ reason, errorCode, lastPartial: _omittedPartial, retryReason, fallbackReason, ...record }) {
    return `${JSON.stringify({
      ...record,
      ...attemptMetrics({ ...record, retryReason, fallbackReason }),
      ...(reason ? { reason: DISK_REASONS.test(reason) ? reason : record.ok ? 'provider_status' : 'asr_error' } : {}),
      ...(errorCode ? { errorCode: /^[A-Z][A-Z_0-9]{0,63}$/.test(errorCode) ? errorCode : 'provider_error' } : {}),
    })}\n`;
  }
  async function writeBatch(lines) {
    await fs.mkdir(path.dirname(resolvedLogFile), { recursive: true, mode: 0o700 });
    const handle = await fs.open(resolvedLogFile, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0), 0o600);
    let tail;
    try {
      const { size, mode, nlink } = await handle.stat();
      if (nlink !== 1 || (mode & constants.S_IFMT) !== constants.S_IFREG) throw new Error('Unsafe telemetry file');
      if (process.platform !== 'win32' && (mode & 0o777) !== 0o600) await handle.chmod(0o600);
      if (size + Buffer.byteLength(lines) <= maxLogBytes) {
        await handle.appendFile(lines);
        return;
      }
      const suffix = Buffer.alloc(Math.min(size, maxLogBytes));
      const { bytesRead } = await handle.read(suffix, 0, suffix.length, size - suffix.length);
      tail = suffix.subarray(0, bytesRead).toString('utf8').split('\n').filter(Boolean);
      if (size > suffix.length) tail.shift();
    } finally {
      await handle.close();
    }
    const keep = [];
    let bytes = 0;
    const previous = tail.flatMap((line) => {
      try {
        const row = JSON.parse(line);
        return row && typeof row === 'object' && !Array.isArray(row) ? [diskLine(normalizeAsrTelemetryRecord(row, nowImpl)).trimEnd()] : [];
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        return [];
      }
    });
    for (const line of [...previous, ...lines.trimEnd().split('\n')].slice(-cap).reverse()) {
      const len = Buffer.byteLength(line) + 1;
      if (bytes + len > maxLogBytes) break;
      keep.push(line);
      bytes += len;
    }
    const temp = `${resolvedLogFile}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, keep.length ? `${keep.reverse().join('\n')}\n` : '', { mode: 0o600, flag: 'wx' });
      await fs.rename(temp, resolvedLogFile);
    } finally {
      await fs.rm(temp, { force: true });
    }
  }
  function persistLine(record) {
    if (!resolvedLogFile) return;
    if (pending.length >= cap) {
      pending.shift();
      warnOnce({ code: 'queue_full' });
    }
    pending.push(record);
    writeQueue ??= Promise.resolve().then(async () => {
      while (pending.length) {
        try { await writeBatch(pending.splice(0).map(diskLine).join('')); } catch (err) { warnOnce(err); }
      }
      writeQueue = null;
    });
  }

  loadPersistedEntries();

  function record(raw) {
    const item = normalizeAsrTelemetryRecord(raw, nowImpl);
    entries.push(item);
    if (entries.length > cap) entries.splice(0, entries.length - cap);
    persistLine(item);
    return item;
  }

  function getSummary() {
    const groups = new Map();
    let okCount = 0;
    let failedCount = 0;
    let fallbackCount = 0;
    let retries = 0, retrySuccesses = 0;
    let emptyCount = 0, suspectedEmptyCount = 0;

    for (const item of entries) {
      if (item.ok) okCount += 1;
      else failedCount += 1;
      if (item.fallbackUsed) fallbackCount += 1;
      retries += item.retryCount;
      if (item.retrySucceeded) retrySuccesses++;
      if (item.ok && item.textChars === 0) emptyCount += 1;
      if (item.suspectedEmpty) suspectedEmptyCount += 1;

      const key = item.model && item.model !== item.provider
        ? `${item.provider}:${item.model}`
        : item.provider;
      let g = groups.get(key);
      if (!g) {
        g = {
          provider: item.provider,
          model: item.model,
          total: 0,
          ok: 0,
          failed: 0,
          fallbacks: 0,
          emptyCount: 0,
          partialsSum: 0,
          flickerSum: 0,
          totalAudioDurationMs: 0,
          connectMs: [],
          ttftMs: [],
          e2fMs: [],
          totalMs: [],
        };
        groups.set(key, g);
      }
      g.total += 1;
      if (item.ok) g.ok += 1;
      else g.failed += 1;
      if (item.fallbackUsed) g.fallbacks += 1;
      if (item.ok && item.textChars === 0) g.emptyCount += 1;
      g.partialsSum += item.partialsCount;
      g.flickerSum += item.partialFlickerCount;
      if (item.audioDurationMs !== null) g.totalAudioDurationMs += item.audioDurationMs;
      if (item.connectMs !== null) g.connectMs.push(item.connectMs);
      if (item.ttftMs !== null) g.ttftMs.push(item.ttftMs);
      if (item.e2fMs !== null) g.e2fMs.push(item.e2fMs);
      if (item.totalMs !== null) g.totalMs.push(item.totalMs);
    }

    const byProvider = {};
    for (const [key, g] of groups.entries()) {
      byProvider[key] = {
        provider: g.provider,
        model: g.model,
        total: g.total,
        ok: g.ok,
        failed: g.failed,
        fallbacks: g.fallbacks,
        emptyCount: g.emptyCount,
        avgPartials: g.total > 0 ? Number((g.partialsSum / g.total).toFixed(2)) : 0,
        avgFlickerRate: g.partialsSum > 0 ? Number((g.flickerSum / g.partialsSum).toFixed(3)) : 0,
        totalAudioDurationMs: g.totalAudioDurationMs,
        connectMs: summarizeSeries(g.connectMs),
        ttftMs: summarizeSeries(g.ttftMs),
        e2fMs: summarizeSeries(g.e2fMs),
        totalMs: summarizeSeries(g.totalMs),
      };
    }

    return {
      total: entries.length,
      ok: okCount,
      failed: failedCount,
      failureRate: entries.length ? failedCount / entries.length : 0,
      retries,
      retrySuccesses,
      retrySuccessRate: retries ? retrySuccesses / retries : 0,
      fallbacks: fallbackCount,
      emptyCount,
      suspectedEmptyCount,
      logFile: resolvedLogFile || null,
      lastAsr: entries.length > 0 ? { ...entries[entries.length - 1] } : null,
      byProvider,
    };
  }

  function getRecent(limit = 50) {
    const n = Math.max(1, Math.min(cap, Math.floor(Number(limit) || 50)));
    return entries.slice(-n).reverse();
  }

  function reset() {
    entries.length = 0;
  }

  return { record, getSummary, getRecent, reset, flush: () => writeQueue ?? Promise.resolve() };
}

/**
 * Helper to record a completed gateway ASR turn (streaming, fallback, or HTTP-only)
 * and return compact fields suitable for `telemetry.lastTurn`.
 */
export function recordGatewayAsrTurn(store, {
  streamRes = null,
  sttResult = null,
  usedFallback = false,
  sttMs = 0,
  wavLen = 0,
  transcript = '',
  speechProvider = null,
  vadMethod = '',
  denoiseMs = null,
  denoise = null,
  preDenoiseRmsDb = null,
  postDenoiseRmsDb = null,
  audioDurationMs = null,
  error = null,
} = {}) {
  if (!store || typeof store.record !== 'function') return null;
  const base = !usedFallback && streamRes?.metrics ? streamRes.metrics : null;
  const provider = String(
    sttResult?.provider || base?.provider || speechProvider?.getLastAsrProvider?.() || speechProvider?.getAsrProvider?.() || 'unknown',
  ).trim();
  const model = String(sttResult?.model || base?.model || provider).trim();
  const empty = classifyEmptyStream(streamRes, null, {
    audioDurationMs, preDenoiseRmsDb: preDenoiseRmsDb ?? denoise?.rawRmsDb, denoiseDegraded: denoise?.denoiseDegraded,
  });
  const isCleanSilence = !transcript && !usedFallback && !base?.fallbackUsed && (!streamRes || empty === 'silence');
  const ok = !error && (Boolean(transcript) || isCleanSilence);
  const reason = error
    ? String(error?.message || error).slice(0, 120)
    : (usedFallback && streamRes?.reason ? `fallback:${streamRes.reason}` : (base?.reason || streamRes?.reason || (ok ? '' : 'empty_transcript')));
  const denoiseMetrics = normalizeDenoiseMetrics(denoise ?? { ...base, denoiseMs: denoiseMs ?? base?.denoiseMs });
  const streamingDenoise = denoiseMetrics.denoiseMode === 'utterance' && streamRes?.metrics?.denoiseMode
    ? normalizeDenoiseMetrics(streamRes.metrics) : null;
  const lastPartial = String(streamRes?.lastPartial || base?.lastPartial || '').trim();
  const fallbackUsed = Boolean(usedFallback || base?.fallbackUsed);
  const attempts = attemptMetrics({
    ...streamRes?.metrics, fallbackUsed,
    fallbackReason: streamRes?.metrics?.fallbackReason || streamRes?.reason || streamRes?.metrics?.reason
      || (empty ? 'empty_transcript' : streamRes ? 'asr_error' : 'stream_unavailable'),
  });
  const rec = store.record({
    provider,
    model,
    delayProfile: base?.delayProfile,
    mode: base?.mode,
    noiseSuppression: base?.noiseSuppression,
    ...segmentMetrics(streamRes?.metrics ?? {}),
    usedStreaming: Boolean(base && base.usedStreaming !== false),
    fallbackUsed,
    suspectedEmpty: empty === 'suspected',
    ...attempts,
    ok,
    reason,
    errorCode: base?.errorCode || streamRes?.metrics?.errorCode || '',
    connectMs: base?.connectMs ?? null,
    ttftMs: base?.ttftMs ?? null,
    e2fMs: base?.e2fMs ?? (usedFallback || !base ? sttMs : null),
    totalMs: base?.totalMs ?? sttMs,
    audioBytes: base?.audioBytes || Math.max(0, wavLen - 44),
    audioDurationMs: audioDurationMs ?? base?.audioDurationMs ?? null,
    partialsCount: base?.partialsCount ?? streamRes?.partialsCount ?? 0,
    partialFlickerCount: base?.partialFlickerCount ?? 0,
    ...(lastPartial ? { lastPartial } : {}),
    textChars: String(transcript || '').length,
    vadMethod,
    ...(preDenoiseRmsDb !== null && preDenoiseRmsDb !== undefined ? { preDenoiseRmsDb } : {}),
    ...(postDenoiseRmsDb !== null && postDenoiseRmsDb !== undefined ? { postDenoiseRmsDb } : {}),
    ...denoiseMetrics,
    ...(streamingDenoise ? { streamingDenoise } : {}),
  });
  return {
    asrProvider: rec.provider,
    asrModel: rec.model,
    asrUsedStreaming: rec.usedStreaming,
    asrFallback: rec.fallbackUsed,
    ...attempts,
    ...segmentMetrics(rec),
    audioDurationMs: rec.audioDurationMs,
    sttMs: rec.totalMs,
    asrDurationMs: rec.totalMs,
    reason: rec.ok ? rec.reason || '' : 'asr_error',
    partialsCount: rec.partialsCount,
    ...(rec.lastPartial ? { lastPartial: rec.lastPartial } : {}),
    ...(rec.preDenoiseRmsDb !== undefined ? { preDenoiseRmsDb: rec.preDenoiseRmsDb } : {}),
    ...(rec.postDenoiseRmsDb !== undefined ? { postDenoiseRmsDb: rec.postDenoiseRmsDb } : {}),
    ...denoiseMetrics,
    ...(streamingDenoise ? { streamingDenoise } : {}),
    ...(rec.connectMs !== null ? { asrConnectMs: rec.connectMs } : {}),
    ...(rec.ttftMs !== null ? { asrTtftMs: rec.ttftMs } : {}),
    ...(rec.e2fMs !== null ? { asrE2fMs: rec.e2fMs } : {}),
  };
}
