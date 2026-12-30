import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_MAX_ENTRIES = 100;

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
  return {
    ts: raw.ts ? String(raw.ts) : new Date(nowImpl()).toISOString(),
    provider,
    model: model || provider,
    ...(raw.delayProfile ? { delayProfile: String(raw.delayProfile) } : {}),
    ...(raw.mode ? { mode: String(raw.mode) } : {}),
    ...(raw.noiseSuppression === 0 || raw.noiseSuppression === 1 ? { noiseSuppression: raw.noiseSuppression } : {}),
    usedStreaming: Boolean(raw.usedStreaming),
    fallbackUsed: Boolean(raw.fallbackUsed),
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
    textChars: toFiniteNonNeg(raw.textChars) ?? 0,
    ...(raw.vadMethod ? { vadMethod: String(raw.vadMethod) } : {}),
    ...normalizeDenoiseMetrics(raw),
    ...(raw.streamingDenoise ? { streamingDenoise: normalizeDenoiseMetrics(raw.streamingDenoise) } : {}),
  };
}

/**
 * Rolling ASR telemetry collector with per-provider/model P50/P90 aggregation
 * and optional append-only JSONL persistence for offline A/B analysis.
 */
export function createAsrTelemetryStore({
  maxEntries = DEFAULT_MAX_ENTRIES,
  logFile = '',
  logger = console,
  nowImpl = Date.now,
} = {}) {
  const cap = Math.max(10, Math.min(2000, Math.floor(Number(maxEntries) || DEFAULT_MAX_ENTRIES)));
  const resolvedLogFile = String(logFile || '').trim();
  const entries = [];
  let dirReady = false;
  let logWarned = false;

  function persistLine(record) {
    if (!resolvedLogFile) return;
    try {
      if (!dirReady) {
        fs.mkdirSync(path.dirname(resolvedLogFile), { recursive: true });
        dirReady = true;
      }
      fs.appendFileSync(resolvedLogFile, `${JSON.stringify(record)}\n`, 'utf8');
    } catch (err) {
      if (!logWarned) {
        logWarned = true;
        logger?.warn?.(`[asr-telemetry] failed to write JSONL log (${resolvedLogFile}): ${err?.message || err}`);
      }
    }
  }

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
    let emptyCount = 0;

    for (const item of entries) {
      if (item.ok) okCount += 1;
      else failedCount += 1;
      if (item.fallbackUsed) fallbackCount += 1;
      if (item.ok && item.textChars === 0) emptyCount += 1;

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
      fallbacks: fallbackCount,
      emptyCount,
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

  return { record, getSummary, getRecent, reset };
}

const SILENCE_ASR_REASONS = new Set(['empty', 'empty_transcript', 'no_final_phrase']);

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
  error = null,
} = {}) {
  if (!store || typeof store.record !== 'function') return null;
  const base = !usedFallback && streamRes?.metrics ? streamRes.metrics : null;
  const provider = String(
    sttResult?.provider || base?.provider || speechProvider?.getLastAsrProvider?.() || speechProvider?.getAsrProvider?.() || 'unknown',
  ).trim();
  const model = String(sttResult?.model || base?.model || provider).trim();
  const errorCode = base?.errorCode || streamRes?.metrics?.errorCode || streamRes?.errorCode || streamRes?.code || '';
  const hasStreamFault = Boolean(errorCode || streamRes?.error || streamRes?.status != null || streamRes?.upstreamStatus != null);
  const effectiveSilenceReason = String(base?.reason || streamRes?.reason || 'empty_transcript').trim();
  const isCleanSilence = !error && !transcript && !usedFallback && !hasStreamFault && SILENCE_ASR_REASONS.has(effectiveSilenceReason);
  const ok = !error && (Boolean(transcript) || isCleanSilence);
  const reason = error
    ? String(error?.message || error).slice(0, 120)
    : (usedFallback && streamRes?.reason ? `fallback:${streamRes.reason}` : (base?.reason || streamRes?.reason || (ok ? '' : 'empty_transcript')));
  const denoiseMetrics = normalizeDenoiseMetrics(denoise ?? { ...base, denoiseMs: denoiseMs ?? base?.denoiseMs });
  const streamingDenoise = denoiseMetrics.denoiseMode === 'utterance' && streamRes?.metrics?.denoiseMode
    ? normalizeDenoiseMetrics(streamRes.metrics) : null;
  const rec = store.record({
    provider,
    model,
    delayProfile: base?.delayProfile,
    mode: base?.mode,
    noiseSuppression: base?.noiseSuppression,
    usedStreaming: Boolean(base && !usedFallback),
    fallbackUsed: Boolean(usedFallback),
    ok,
    reason,
    errorCode: base?.errorCode || streamRes?.metrics?.errorCode || '',
    connectMs: base?.connectMs ?? null,
    ttftMs: base?.ttftMs ?? null,
    e2fMs: base?.e2fMs ?? (usedFallback || !base ? sttMs : null),
    totalMs: base?.totalMs ?? sttMs,
    audioBytes: base?.audioBytes || Math.max(0, wavLen - 44),
    audioDurationMs: base?.audioDurationMs ?? null,
    partialsCount: base?.partialsCount ?? streamRes?.partialsCount ?? 0,
    partialFlickerCount: base?.partialFlickerCount ?? 0,
    textChars: String(transcript || '').length,
    vadMethod,
    ...denoiseMetrics,
    ...(streamingDenoise ? { streamingDenoise } : {}),
  });
  return {
    asrProvider: rec.provider,
    asrModel: rec.model,
    asrUsedStreaming: rec.usedStreaming,
    asrFallback: rec.fallbackUsed,
    ...denoiseMetrics,
    ...(streamingDenoise ? { streamingDenoise } : {}),
    ...(rec.connectMs !== null ? { asrConnectMs: rec.connectMs } : {}),
    ...(rec.ttftMs !== null ? { asrTtftMs: rec.ttftMs } : {}),
    ...(rec.e2fMs !== null ? { asrE2fMs: rec.e2fMs } : {}),
  };
}
