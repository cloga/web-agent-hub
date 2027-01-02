import fs from 'node:fs';
import path from 'node:path';
import { normalizeDenoiseMetrics } from './asrTelemetry.mjs';
import { resolveTelemetryPresetKey } from './speedPresets.mjs';
import { normalizeReasoningEffortForModel, reportedReasoningEffort } from './reasoningFallback.mjs';
import { normalizePlaybackPause, PAUSE_SERIES, summarizePlaybackPause } from './playbackPause.mjs';
import { mergeToolRows, voiceToolMetrics } from './toolTiming.mjs';

const DEFAULT_MAX_ENTRIES = 100;
const RECENT_SUMMARY_LIMIT = 8;
const MAX_RELOAD_BYTES = 1024 * 1024;
const COMPACT_MULTIPLIER = 5;

function toFiniteNonNeg(value) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function cleanStr(value, maxLen = 80) {
  const s = String(value || '').trim();
  return s ? s.slice(0, maxLen) : '';
}

function safeEscalation(raw) {
  if (!['automatic', 'manual_upgrade', 'manual_downgrade', 'disabled', 'ineligible', 'base'].includes(raw?.mode)) return null;
  const model = (id) => typeof id === 'string' && /^[a-z0-9][a-z0-9._:/+-]{0,119}$/i.test(id) ? id : '';
  const effort = (e) => ['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(e) ? e : '';
  return {
    triggered: raw.triggered === true, mode: raw.mode, fromModel: model(raw.fromModel), toModel: model(raw.toModel),
    fromEffort: effort(raw.fromEffort), toEffort: effort(raw.toEffort),
    classifierMs: Number.isFinite(raw.classifierMs) ? Math.max(0, raw.classifierMs) : null,
    costTier: ['elevated', 'max'].includes(raw.costTier) ? raw.costTier : 'base',
  };
}

function summarizeEscalations(entries) {
  const known = entries.filter((row) => row.escalationMeta);
  const hits = known.filter((row) => row.escalationMeta.triggered);
  return {
    total: known.length, triggered: hits.length, hitRate: known.length ? hits.length / known.length : 0,
    automatic: hits.filter((row) => row.escalationMeta.mode === 'automatic').length,
    manual: hits.filter((row) => row.escalationMeta.mode === 'manual_upgrade').length,
    baseTtfaMs: summarizeLatencySeries(known.filter((row) => !row.escalationMeta.triggered).map((row) => row.ttfaMs)),
    escalatedTtfaMs: summarizeLatencySeries(hits.map((row) => row.ttfaMs)),
  };
}

function computePercentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function summarizeLatencySeries(values) {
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

/**
 * Normalize a single voice-turn end-to-end telemetry record (timings & metadata only; no raw speech/reply PII).
 */
export function normalizeE2eTurnRecord(raw = {}, nowImpl = Date.now) {
  const escalationMeta = safeEscalation(raw.escalationMeta);
  const audioBytes = toFiniteNonNeg(raw.audioBytes) ?? 0;
  const estimatedAudioMs = audioBytes > 0 ? Math.round((audioBytes / 32000) * 1000) : null;
  return {
    ts: raw.ts ? String(raw.ts) : new Date(nowImpl()).toISOString(),
    ok: Boolean(raw.ok),
    ...(raw.backgrounded === true ? { backgrounded: true, handoffReason: raw.handoffReason === 'heavy_tools' ? 'heavy_tools' : 'timeout' } : {}),
    ...(raw.error ? { error: 'turn_failed' } : {}),
    vadMethod: cleanStr(raw.vadMethod, 40),
    ...normalizeDenoiseMetrics(raw),
    ...(raw.streamingDenoise ? { streamingDenoise: normalizeDenoiseMetrics(raw.streamingDenoise) } : {}),
    asrProvider: cleanStr(raw.asrProvider, 40),
    asrModel: cleanStr(raw.asrModel, 80),
    asrUsedStreaming: Boolean(raw.asrUsedStreaming),
    asrFallback: Boolean(raw.asrFallback),
    asrConnectMs: toFiniteNonNeg(raw.asrConnectMs),
    asrTtftMs: toFiniteNonNeg(raw.asrTtftMs),
    asrE2fMs: toFiniteNonNeg(raw.asrE2fMs),
    sttMs: toFiniteNonNeg(raw.sttMs),
    audioBytes,
    audioDurationMs: toFiniteNonNeg(raw.audioDurationMs) ?? estimatedAudioMs,
    transcriptChars: toFiniteNonNeg(raw.transcriptChars) ?? 0,
    model: cleanStr(raw.model, 80),
    ...(escalationMeta ? { escalationMeta } : {}),
    speedPreset: cleanStr(raw.speedPreset, 32),
    reasoningEffort: cleanStr(raw.reasoningEffort, 32),
    executionMode: cleanStr(raw.executionMode, 32),
    agentTtftMs: toFiniteNonNeg(raw.agentTtftMs),
    agentTotalMs: toFiniteNonNeg(raw.agentTotalMs),
    ...voiceToolMetrics(raw),
    replyChars: toFiniteNonNeg(raw.replyChars) ?? 0,
    ttsProvider: cleanStr(raw.ttsProvider, 40),
    ttsVoice: cleanStr(raw.ttsVoice, 80),
    ttsFirstMs: toFiniteNonNeg(raw.ttsFirstMs),
    ttsTotalMs: toFiniteNonNeg(raw.ttsTotalMs),
    ...(raw.ttsMuted === true ? { ttsMuted: true } : {}),
    ttsUnderruns: toFiniteNonNeg(raw.ttsUnderruns),
    ttsMaxGapMs: toFiniteNonNeg(raw.ttsMaxGapMs),
    ...normalizePlaybackPause(raw),
    streamed: Boolean(raw.streamed),
    spokenSentences: toFiniteNonNeg(raw.spokenSentences) ?? 0,
    sentPackets: toFiniteNonNeg(raw.sentPackets) ?? 0,
    ttfaMs: toFiniteNonNeg(raw.ttfaMs),
    totalMs: toFiniteNonNeg(raw.totalMs),
  };
}

function summarizeTools(entries) {
  const ratio = (value, total) => total ? value / total : null;
  const toolTurnCount = entries.filter((item) => item.toolCalls > 0).length;
  const rows = mergeToolRows(entries.flatMap((item) => item.toolBreakdown));
  const sum = (key) => rows.reduce((n, row) => n + row[key], 0);
  return {
    toolTurnCount,
    toolTurnRatio: ratio(toolTurnCount, entries.length),
    avgToolCalls: ratio(entries.reduce((n, item) => n + (item.toolCalls ?? 0), 0), entries.length),
    failureRate: ratio(entries.filter((item) => !item.ok).length, entries.length),
    toolFailureRate: ratio(sum('failures'), sum('calls')),
    byTool: rows.sort((a, b) => (b.totalMs ?? -1) - (a.totalMs ?? -1) || b.calls - a.calls || a.tool.localeCompare(b.tool))
      .slice(0, 10).map((row) => ({ ...row, avgMs: row.totalMs === null ? null : Math.round(row.totalMs / row.calls) })),
  };
}

export function compareE2eTelemetryWindows(beforeEntries, afterEntries) {
  function windowSummary(raw) {
    const entries = raw.map((item) => normalizeE2eTurnRecord(item, () => 0));
    const ttfa = summarizeLatencySeries(entries.map((item) => item.ttfaMs));
    return { ...summarizeTools(entries), ttfaP50Ms: ttfa.p50, ttfaP90Ms: ttfa.p90 };
  }
  const before = windowSummary(beforeEntries);
  const after = windowSummary(afterEntries);
  const diff = (a, b) => a == null || b == null ? null : b - a;
  const delta = {};
  for (const key of ['ttfaP50Ms', 'ttfaP90Ms', 'toolTurnRatio', 'avgToolCalls', 'failureRate', 'toolFailureRate']) {
    delta[key] = diff(before[key], after[key]);
  }
  delta.byTool = [...new Set([...after.byTool, ...before.byTool].map((row) => row.tool))].map((tool) => {
    const a = before.byTool.find((row) => row.tool === tool);
    const b = after.byTool.find((row) => row.tool === tool);
    return { tool, calls: (b?.calls ?? 0) - (a?.calls ?? 0), failures: (b?.failures ?? 0) - (a?.failures ?? 0),
      totalMs: diff(a?.totalMs, b?.totalMs), avgMs: diff(a?.avgMs, b?.avgMs), maxMs: diff(a?.maxMs, b?.maxMs) };
  });
  return { before, after, delta };
}

/**
 * Rolling end-to-end (ASR + Agent + TTS) telemetry collector with P50/P90 series,
 * per-model & per-TTS-provider breakdowns, and optional JSONL persistence.
 */
export function createE2eTelemetryStore({
  maxEntries = DEFAULT_MAX_ENTRIES,
  logFile = '',
  logger = console,
  nowImpl = Date.now,
} = {}) {
  const cap = Math.max(10, Math.min(2000, Math.floor(Number(maxEntries) || DEFAULT_MAX_ENTRIES)));
  const resolvedLogFile = String(logFile || '').trim();
  const compactThreshold = Math.max(cap * COMPACT_MULTIPLIER, cap + 50);
  const entries = [];
  let dirReady = false;
  let logWarned = false;
  let persistedLines = 0;
  let needsLeadingNewline = false;

  function compactLogFile() {
    if (!resolvedLogFile) return;
    let tmpPath = '';
    try {
      if (!dirReady) {
        fs.mkdirSync(path.dirname(resolvedLogFile), { recursive: true });
        dirReady = true;
      }
      const payload = entries.length > 0 ? `${entries.map((e) => JSON.stringify(e)).join('\n')}\n` : '';
      tmpPath = `${resolvedLogFile}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, resolvedLogFile);
      tmpPath = '';
      persistedLines = entries.length;
      needsLeadingNewline = false;
    } catch (err) {
      if (tmpPath) {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
      }
      if (!logWarned) {
        logWarned = true;
        logger?.warn?.(`[e2e-telemetry] failed to compact JSONL log (${resolvedLogFile}): ${err?.message || err}`);
      }
    }
  }

  function loadPersistedEntries() {
    if (!resolvedLogFile) return;
    try {
      if (!fs.existsSync(resolvedLogFile)) return;
      const stat = fs.statSync(resolvedLogFile);
      if (!stat.isFile() || stat.size <= 0) return;
      let rawText = '';
      let truncatedHead = false;
      if (stat.size <= MAX_RELOAD_BYTES) {
        rawText = fs.readFileSync(resolvedLogFile, 'utf8');
      } else {
        truncatedHead = true;
        const fd = fs.openSync(resolvedLogFile, 'r');
        try {
          const buf = Buffer.allocUnsafe(MAX_RELOAD_BYTES);
          const bytesRead = fs.readSync(fd, buf, 0, MAX_RELOAD_BYTES, stat.size - MAX_RELOAD_BYTES);
          rawText = buf.subarray(0, bytesRead).toString('utf8');
        } finally {
          fs.closeSync(fd);
        }
      }
      const lines = rawText.split(/\r?\n/);
      if (truncatedHead && lines.length > 0) lines.shift();
      let malformed = 0;
      let nonEmptyLines = 0;
      const loaded = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        nonEmptyLines += 1;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            loaded.push(normalizeE2eTurnRecord(parsed, nowImpl));
          } else {
            malformed += 1;
          }
        } catch {
          malformed += 1;
        }
      }
      const tail = loaded.length > cap ? loaded.slice(-cap) : loaded;
      entries.push(...tail);
      persistedLines = nonEmptyLines;
      if (malformed > 0) {
        logger?.warn?.(`[e2e-telemetry] skipped ${malformed} malformed JSONL line(s) while reloading ${resolvedLogFile}`);
      }
      if (truncatedHead || nonEmptyLines >= compactThreshold) {
        compactLogFile();
      } else if (rawText.length > 0 && !rawText.endsWith('\n')) {
        needsLeadingNewline = true;
      }
    } catch (err) {
      logger?.warn?.(`[e2e-telemetry] failed to reload JSONL log (${resolvedLogFile}): ${err?.message || err}`);
    }
  }

  function persistLine(record) {
    if (!resolvedLogFile) return;
    try {
      if (!dirReady) {
        fs.mkdirSync(path.dirname(resolvedLogFile), { recursive: true });
        dirReady = true;
      }
      const prefix = needsLeadingNewline ? '\n' : '';
      fs.appendFileSync(resolvedLogFile, `${prefix}${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
      needsLeadingNewline = false;
      persistedLines += 1;
      if (persistedLines >= compactThreshold) {
        compactLogFile();
      }
    } catch (err) {
      if (!logWarned) {
        logWarned = true;
        logger?.warn?.(`[e2e-telemetry] failed to write JSONL log (${resolvedLogFile}): ${err?.message || err}`);
      }
    }
  }

  loadPersistedEntries();

  function record(raw) {
    const item = normalizeE2eTurnRecord(raw, nowImpl);
    entries.push(item);
    if (entries.length > cap) entries.splice(0, entries.length - cap);
    persistLine(item);
    return item;
  }

  function getSummary() {
    let okCount = 0;
    let failedCount = 0;
    let streamedCount = 0;
    const denoiseList = [];
    const sttList = [];
    const agentTtftList = [];
    const agentTotalList = [];
    const ttsFirstList = [];
    const ttfaList = [];
    const totalList = [];
    const modelGroups = new Map();
    const ttsGroups = new Map();
    const presetGroups = new Map();

    for (const item of entries) {
      if (item.ok) okCount += 1;
      else failedCount += 1;
      if (item.streamed) streamedCount += 1;

      if (item.denoiseMs !== null) denoiseList.push(item.denoiseMs);
      if (item.sttMs !== null) sttList.push(item.sttMs);
      if (item.agentTtftMs !== null) agentTtftList.push(item.agentTtftMs);
      if (item.agentTotalMs !== null) agentTotalList.push(item.agentTotalMs);
      if (item.ttsFirstMs !== null) ttsFirstList.push(item.ttsFirstMs);
      if (item.ttfaMs !== null) ttfaList.push(item.ttfaMs);
      if (item.totalMs !== null) totalList.push(item.totalMs);

      const mKey = item.model || 'default';
      let mg = modelGroups.get(mKey);
      if (!mg) {
        mg = { model: mKey, total: 0, ok: 0, failed: 0, agentTtftMs: [], agentTotalMs: [], ttfaMs: [], totalMs: [] };
        modelGroups.set(mKey, mg);
      }
      mg.total += 1;
      if (item.ok) mg.ok += 1;
      else mg.failed += 1;
      if (item.agentTtftMs !== null) mg.agentTtftMs.push(item.agentTtftMs);
      if (item.agentTotalMs !== null) mg.agentTotalMs.push(item.agentTotalMs);
      if (item.ttfaMs !== null) mg.ttfaMs.push(item.ttfaMs);
      if (item.totalMs !== null) mg.totalMs.push(item.totalMs);

      const tKey = item.ttsProvider || 'unknown';
      let tg = ttsGroups.get(tKey);
      if (!tg) {
        tg = { provider: tKey, total: 0, ok: 0, failed: 0, streamedCount: 0, ttsFirstMs: [], ttsTotalMs: [] };
        ttsGroups.set(tKey, tg);
      }
      tg.total += 1;
      if (item.ok) tg.ok += 1;
      else tg.failed += 1;
      if (item.streamed) tg.streamedCount += 1;
      if (item.ttsFirstMs !== null) tg.ttsFirstMs.push(item.ttsFirstMs);
      if (item.ttsTotalMs !== null) tg.ttsTotalMs.push(item.ttsTotalMs);

      const pKey = resolveTelemetryPresetKey(item.speedPreset);
      let pg = presetGroups.get(pKey);
      if (!pg) {
        pg = { preset: pKey, total: 0, ok: 0, failed: 0, sttMs: [], agentTtftMs: [], agentTotalMs: [], ttsFirstMs: [], ttfaMs: [], totalMs: [] };
        presetGroups.set(pKey, pg);
      }
      pg.total += 1;
      if (item.ok) pg.ok += 1;
      else pg.failed += 1;
      if (item.sttMs !== null) pg.sttMs.push(item.sttMs);
      if (item.agentTtftMs !== null) pg.agentTtftMs.push(item.agentTtftMs);
      if (item.agentTotalMs !== null) pg.agentTotalMs.push(item.agentTotalMs);
      if (item.ttsFirstMs !== null) pg.ttsFirstMs.push(item.ttsFirstMs);
      if (item.ttfaMs !== null) pg.ttfaMs.push(item.ttfaMs);
      if (item.totalMs !== null) pg.totalMs.push(item.totalMs);
    }

    const byModel = {};
    for (const [k, g] of modelGroups.entries()) {
      byModel[k] = {
        model: g.model,
        total: g.total,
        ok: g.ok,
        failed: g.failed,
        agentTtftMs: summarizeLatencySeries(g.agentTtftMs),
        agentTotalMs: summarizeLatencySeries(g.agentTotalMs),
        ttfaMs: summarizeLatencySeries(g.ttfaMs),
        totalMs: summarizeLatencySeries(g.totalMs),
      };
    }

    const byTtsProvider = {};
    for (const [k, g] of ttsGroups.entries()) {
      byTtsProvider[k] = {
        provider: g.provider,
        total: g.total,
        ok: g.ok,
        failed: g.failed,
        streamedCount: g.streamedCount,
        ttsFirstMs: summarizeLatencySeries(g.ttsFirstMs),
        ttsTotalMs: summarizeLatencySeries(g.ttsTotalMs),
      };
    }

    const byPreset = {};
    for (const [k, g] of presetGroups.entries()) {
      byPreset[k] = {
        preset: g.preset,
        total: g.total,
        ok: g.ok,
        failed: g.failed,
        sttMs: summarizeLatencySeries(g.sttMs),
        agentTtftMs: summarizeLatencySeries(g.agentTtftMs),
        agentTotalMs: summarizeLatencySeries(g.agentTotalMs),
        ttsFirstMs: summarizeLatencySeries(g.ttsFirstMs),
        ttfaMs: summarizeLatencySeries(g.ttfaMs),
        totalMs: summarizeLatencySeries(g.totalMs),
      };
    }

    return {
      total: entries.length,
      escalation: summarizeEscalations(entries),
      ok: okCount,
      failed: failedCount,
      streamedCount,
      ...summarizeTools(entries),
      ...summarizePlaybackPause(entries),
      logFile: resolvedLogFile || null,
      series: {
        ...Object.fromEntries(PAUSE_SERIES.map((key) => [key, summarizeLatencySeries(entries.map((item) => item[key]))])),
        denoiseMs: summarizeLatencySeries(denoiseList),
        sttMs: summarizeLatencySeries(sttList),
        agentTtftMs: summarizeLatencySeries(agentTtftList),
        agentTotalMs: summarizeLatencySeries(agentTotalList),
        toolWaitMs: summarizeLatencySeries(entries.map((item) => item.toolWaitMs)),
        ttsFirstMs: summarizeLatencySeries(ttsFirstList),
        ttfaMs: summarizeLatencySeries(ttfaList),
        totalMs: summarizeLatencySeries(totalList),
      },
      byModel,
      byTtsProvider,
      byPreset,
      lastTurn: entries.length > 0 ? { ...entries[entries.length - 1] } : null,
      recent: entries.slice(-RECENT_SUMMARY_LIMIT).reverse(),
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

/**
 * Record a completed or failed gateway voice turn and build the compact `telemetry.lastTurn` snapshot.
 */
export function recordGatewayE2eTurn(store, {
  turnStartedAt = 0,
  sttMs = 0,
  wavLen = 0,
  transcript = '',
  sttResult = null,
  asrTurnSummary = null,
  lastDiagnostics = null,
  computeBinding = null,
  speedPreset = '',
  executionMode = '',
  reasoningEffort = '',
  escalationMeta = null,
  speechProvider = null,
  reply = null,
  completed = false,
  turnMetrics = null,
  error = null,
  logger = null,
  nowImpl = Date.now,
} = {}) {
  const now = nowImpl();
  const totalMs = turnStartedAt > 0 ? Math.max(0, now - turnStartedAt) : null;
  const firstOutputAt = Number(turnMetrics?.firstAudioAt ?? turnMetrics?.firstSubtitleAt);
  const ttfaMs = turnStartedAt > 0 && Number.isFinite(firstOutputAt) && firstOutputAt >= turnStartedAt
    ? Math.max(0, firstOutputAt - turnStartedAt)
    : null;
  const usedAsr = cleanStr(asrTurnSummary?.asrProvider || sttResult?.provider || speechProvider?.getLastAsrProvider?.() || speechProvider?.getAsrProvider?.(), 40);
  const usedTts = cleanStr(speechProvider?.getLastTtsProvider?.() || speechProvider?.getTtsProvider?.(), 40);
  const ttsVoice = cleanStr(speechProvider?.getVoice?.(), 80);
  const msg = reply?.message || null;
  const rm = msg?.reasoningMeta || null;
  const model = cleanStr(
    turnMetrics?.model
    || msg?.effectiveModel
    || rm?.responseEvidence?.model
    || rm?.configuredModel
    || msg?.turnTelemetry?.effectiveModel
    || msg?.model
    || safeEscalation(escalationMeta)?.toModel
    || computeBinding?.model
    || '',
    80,
  );
  const tools = voiceToolMetrics(msg, turnMetrics ?? {});
  const effort = reportedReasoningEffort(msg?.turnTelemetry || {}, rm || {})
    || normalizeReasoningEffortForModel(model, safeEscalation(escalationMeta)?.toEffort
      || msg?.turnTelemetry?.requestedEffort || rm?.requestedEffort || reasoningEffort || computeBinding?.reasoningEffort).effort;
  const resolvedAgentTtftMs = turnMetrics?.agentTtftMs
    ?? toFiniteNonNeg(rm?.ttftMs)
    ?? toFiniteNonNeg(msg?.turnTelemetry?.ttftMs);
  const audioBytes = Math.max(0, Number(wavLen || 0) - 44);
  const recInput = {
    ts: new Date(now).toISOString(),
    ok: Boolean((completed || turnMetrics?.backgrounded) && !error),
    ...(turnMetrics?.backgrounded ? { backgrounded: true, handoffReason: turnMetrics.handoffReason ?? 'timeout' } : {}),
    ...(error ? { error: 'turn_failed' } : {}),
    vadMethod: lastDiagnostics?.lastVadMethod || '',
    ...normalizeDenoiseMetrics(asrTurnSummary?.denoiseMs != null ? asrTurnSummary : { denoiseMs: lastDiagnostics?.lastDenoiseMs }),
    ...(asrTurnSummary?.streamingDenoise ? { streamingDenoise: asrTurnSummary.streamingDenoise } : {}),
    asrProvider: usedAsr,
    asrModel: asrTurnSummary?.asrModel || '',
    asrUsedStreaming: Boolean(asrTurnSummary?.asrUsedStreaming),
    asrFallback: Boolean(asrTurnSummary?.asrFallback),
    asrConnectMs: asrTurnSummary?.asrConnectMs ?? null,
    asrTtftMs: asrTurnSummary?.asrTtftMs ?? null,
    asrE2fMs: asrTurnSummary?.asrE2fMs ?? null,
    sttMs,
    audioBytes,
    transcriptChars: String(transcript || '').length,
    escalationMeta,
    model,
    speedPreset: resolveTelemetryPresetKey(speedPreset || computeBinding),
    reasoningEffort: effort,
    executionMode: executionMode || 'readonly',
    agentTtftMs: resolvedAgentTtftMs,
    agentTotalMs: turnMetrics?.agentTotalMs ?? null,
    ...tools,
    replyChars: String(reply?.content || '').length,
    ttsProvider: usedTts,
    ttsVoice,
    ttsFirstMs: turnMetrics?.ttsFirstMs ?? null,
    ttsTotalMs: turnMetrics?.ttsTotalMs ?? null,
    ...(turnMetrics?.ttsMuted === true ? { ttsMuted: true } : {}),
    ttsUnderruns: turnMetrics?.ttsUnderruns ?? null,
    ttsMaxGapMs: turnMetrics?.ttsMaxGapMs ?? null,
    streamed: Boolean(turnMetrics?.streamed),
    spokenSentences: turnMetrics?.spokenSentences ?? 0,
    sentPackets: turnMetrics?.sentPackets ?? 0,
    ...normalizePlaybackPause(turnMetrics ?? {}),
    ttfaMs,
    totalMs,
  };
  const record = store && typeof store.record === 'function'
    ? store.record(recInput)
    : normalizeE2eTurnRecord(recInput, nowImpl);
  const lastTurn = {
    sttMs: record.sttMs,
    ttfaMs: record.ttfaMs,
    totalMs: record.totalMs,
    sttBytes: Math.max(0, Number(wavLen || 0)),
    ok: record.ok,
    ...(record.backgrounded ? { backgrounded: true, handoffReason: record.handoffReason } : {}),
    updatedAt: record.ts,
    ...(record.asrProvider ? { asrProvider: record.asrProvider } : {}),
    ...(record.asrModel ? { asrModel: record.asrModel } : {}),
    ...(record.ttsProvider ? { ttsProvider: record.ttsProvider } : {}),
    ...(record.ttsVoice ? { ttsVoice: record.ttsVoice } : {}),
    ...(record.model ? { model: record.model } : {}),
    ...(record.speedPreset ? { speedPreset: record.speedPreset } : {}),
    ...(record.executionMode ? { executionMode: record.executionMode } : {}),
    ...(record.reasoningEffort ? { reasoningEffort: record.reasoningEffort } : {}),
    ...(record.vadMethod ? { vadMethod: record.vadMethod } : {}),
    ...(record.denoiseMs !== null ? normalizeDenoiseMetrics(record) : {}),
    ...(record.streamingDenoise ? { streamingDenoise: record.streamingDenoise } : {}),
    ...(record.audioDurationMs !== null ? { audioDurationMs: record.audioDurationMs } : {}),
    ...(record.agentTtftMs !== null ? { agentTtftMs: record.agentTtftMs } : {}),
    ...(record.agentTotalMs !== null ? { agentTotalMs: record.agentTotalMs } : {}),
    ...(record.ttsFirstMs !== null ? { ttsFirstMs: record.ttsFirstMs } : {}),
    ...(record.ttsTotalMs !== null ? { ttsTotalMs: record.ttsTotalMs } : {}),
    ...(record.ttsMuted === true ? { ttsMuted: true } : {}),
    ...(record.ttsUnderruns !== null ? { ttsUnderruns: record.ttsUnderruns } : {}),
    ...(record.ttsMaxGapMs !== null ? { ttsMaxGapMs: record.ttsMaxGapMs } : {}),
    ...(record.toolCalls !== null ? { toolCalls: record.toolCalls } : {}),
    ...(record.toolBreakdown.length ? { toolBreakdown: record.toolBreakdown } : {}),
    ...(record.toolWaitMs !== null ? { toolWaitMs: record.toolWaitMs } : {}),
    ...(record.slowestTool ? { slowestTool: record.slowestTool, slowestToolMs: record.slowestToolMs } : {}),
    streamed: record.streamed,
    spokenSentences: record.spokenSentences,
    ...normalizePlaybackPause(record),
    ...(asrTurnSummary || {}),
  };
  if (lastTurn.pauseDiagnosis) {
    logger?.info?.(`[stackchan-gateway] playback diag: cause=${lastTurn.pauseDiagnosis} streamed=${lastTurn.streamed} preTtsWaitMs=${lastTurn.preTtsWaitMs ?? '-'} maxGapMs=${lastTurn.ttsMaxInterSentenceGapMs ?? '-'} underruns=${lastTurn.ttsUnderruns ?? '-'} suppressedByTool=${lastTurn.streamSuppressedByTool === true}`);
  }
  return { record, lastTurn };
}
