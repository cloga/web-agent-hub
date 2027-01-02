'use strict';

const { safeToolIdentifier } = require('./toolTelemetry');

const MAX_STORED_E2E_HISTORY = 50;
const RECENT_SUMMARY_LIMIT = 8;
const ALLOWED_PRESETS = new Set(['fast', 'balanced', 'deep']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PAUSE_DIAGNOSES = new Set(['smooth', 'gen_wait_tool', 'gen_wait_llm', 'playback_synth_gap', 'playback_underrun', 'mixed']);
const SUPPRESSION_REASONS = new Set(['', 'tool', 'epoch_reset', 'missed_prefix', 'no_delta']);
const PAUSE_SERIES = ['preTtsWaitMs', 'ttsSentenceFirstMaxMs', 'ttsMaxInterSentenceGapMs'];
const TURN_PAUSE_COUNTS = ['streamSuppressCount', 'streamToolSuppressCount', 'ttsPrefetchCount', 'ttsPrefetchHits'];
const PAUSE_COUNTS = [...TURN_PAUSE_COUNTS, 'streamSuppressedCount', 'streamSuppressedByToolCount', 'ttsUnderrunsTotal', 'playbackStallCount'];

function isPlainObjectLocal(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cleanText(value, maxLen = 120) {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, maxLen) : '';
}

function sanitizeIsoLocal(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function sanitizeSafeMapKey(raw, maxLen = 80) {
  const safeKey = cleanText(raw, maxLen);
  if (!safeKey || FORBIDDEN_KEYS.has(safeKey)) return '';
  return safeKey;
}

function sanitizeBoundedNonNegInt(value, max = 1_000_000) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(max, Math.round(n));
}

function resolvePresetKey(raw) {
  const clean = cleanText(raw, 32).toLowerCase();
  return ALLOWED_PRESETS.has(clean) ? clean : 'custom';
}

function computePercentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeLatencySeries(values) {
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

function sanitizeLatencySeries(raw, maxMs = 3_600_000) {
  if (!isPlainObjectLocal(raw)) return null;
  return {
    count: sanitizeBoundedNonNegInt(raw.count) ?? 0,
    p50: sanitizeBoundedNonNegInt(raw.p50, maxMs),
    p90: sanitizeBoundedNonNegInt(raw.p90, maxMs),
    avg: sanitizeBoundedNonNegInt(raw.avg, maxMs),
  };
}

function sanitizePlaybackPause(raw) {
  const metrics = {};
  const integer = (value, cap) => typeof value === 'number' ? sanitizeBoundedNonNegInt(value, cap) : null;
  for (const key of [...PAUSE_SERIES, 'fallbackSynthWaitMs', 'ttsTotalInterSentenceGapMs', 'interSentenceSynthWaitMaxMs', 'interSentenceLlmWaitMaxMs']) {
    const value = integer(raw[key], 3_600_000);
    if (value !== null) metrics[key] = value;
  }
  for (const key of TURN_PAUSE_COUNTS) {
    const value = integer(raw[key], 10_000);
    if (value !== null) metrics[key] = value;
  }
  for (const key of ['sentenceFirstWaitMs', 'interSentenceGapsMs']) {
    if (Array.isArray(raw[key])) metrics[key] = raw[key].slice(0, 12).map((v) => integer(v, 3_600_000)).filter((v) => v !== null);
  }
  for (const key of ['streamSuppressed', 'streamSuppressedByTool']) {
    if (typeof raw[key] === 'boolean') metrics[key] = raw[key];
  }
  if (SUPPRESSION_REASONS.has(raw.streamSuppressReason)) metrics.streamSuppressReason = raw.streamSuppressReason;
  if (PAUSE_DIAGNOSES.has(raw.pauseDiagnosis)) metrics.pauseDiagnosis = raw.pauseDiagnosis;
  return metrics;
}

function sanitizePauseSummary(raw) {
  const summary = {};
  for (const key of PAUSE_COUNTS) {
    const value = typeof raw[key] === 'number' ? sanitizeBoundedNonNegInt(raw[key]) : null;
    if (value !== null) summary[key] = value;
  }
  if (isPlainObjectLocal(raw.pauseBreakdown)) {
    summary.pauseBreakdown = {};
    for (const key of PAUSE_DIAGNOSES) {
      const value = raw.pauseBreakdown[key];
      const count = typeof value === 'number' ? sanitizeBoundedNonNegInt(value) : null;
      if (count !== null) summary.pauseBreakdown[key] = count;
    }
  }
  return summary;
}

const MAX_TOOL_MS = 86_400_000;

function sanitizeToolRows(raw, summary = false) {
  if (!Array.isArray(raw)) return [];
  const rows = new Map();
  for (const item of raw.slice(0, summary ? 10 : 16)) {
    if (!isPlainObjectLocal(item)) continue;
    const tool = safeToolIdentifier(item.tool);
    const calls = sanitizeBoundedNonNegInt(item.calls, summary ? 1_000_000 : 1000);
    if (!tool || !calls || rows.has(tool)) continue;
    rows.set(tool, {
      tool, calls, failures: Math.min(calls, sanitizeBoundedNonNegInt(item.failures) ?? 0),
      totalMs: sanitizeBoundedNonNegInt(item.totalMs, summary ? MAX_TOOL_MS * 2000 : MAX_TOOL_MS),
      maxMs: sanitizeBoundedNonNegInt(item.maxMs, MAX_TOOL_MS),
      ...(summary ? { avgMs: sanitizeBoundedNonNegInt(item.avgMs, MAX_TOOL_MS) } : {}),
    });
  }
  return [...rows.values()];
}

function sanitizeVoiceToolTiming(raw) {
  const toolBreakdown = sanitizeToolRows(raw.toolBreakdown);
  const toolWaitMs = sanitizeBoundedNonNegInt(raw.toolWaitMs, MAX_TOOL_MS);
  const slowestTool = safeToolIdentifier(raw.slowestTool);
  const slowestToolMs = sanitizeBoundedNonNegInt(raw.slowestToolMs, MAX_TOOL_MS);
  return {
    ...(toolBreakdown.length ? { toolBreakdown } : {}),
    ...(toolWaitMs !== null ? { toolWaitMs } : {}),
    ...(slowestTool ? { slowestTool, slowestToolMs } : {}),
  };
}

function sanitizeToolRates(raw) {
  const rates = {};
  for (const key of ['toolTurnRatio', 'avgToolCalls', 'failureRate', 'toolFailureRate']) {
    const n = raw[key];
    if (n === null || (Number.isFinite(n) && n >= 0 && n <= (key === 'avgToolCalls' ? 1000 : 1))) rates[key] = n;
  }
  return rates;
}

function summarizeVoiceTools(entries) {
  const tools = new Map();
  let attributedCalls = 0;
  let failures = 0;
  for (const item of entries) {
    for (const row of item.toolBreakdown ?? []) {
      const tool = tools.get(row.tool) ?? { tool: row.tool, calls: 0, failures: 0, totalMs: null, maxMs: null };
      tool.calls += row.calls;
      tool.failures += row.failures;
      attributedCalls += row.calls;
      failures += row.failures;
      if (row.totalMs !== null) tool.totalMs = (tool.totalMs ?? 0) + row.totalMs;
      if (row.maxMs !== null) tool.maxMs = Math.max(tool.maxMs ?? 0, row.maxMs);
      tools.set(row.tool, tool);
    }
  }
  return {
    toolFailureRate: attributedCalls ? failures / attributedCalls : null,
    byTool: [...tools.values()]
      .sort((a, b) => (b.totalMs ?? -1) - (a.totalMs ?? -1) || b.calls - a.calls || a.tool.localeCompare(b.tool))
      .slice(0, 10).map((row) => ({ ...row, avgMs: row.totalMs === null ? null : Math.round(row.totalMs / row.calls) })),
  };
}

function sanitizeE2eRecentRecord(raw) {
  if (!isPlainObjectLocal(raw)) return null;
  const errText = cleanText(raw.error, 120);
  const vadMethod = cleanText(raw.vadMethod, 40);
  return {
    ts: sanitizeIsoLocal(raw.ts),
    ok: Boolean(raw.ok),
    ...(errText ? { error: 'turn_failed' } : {}),
    ...(vadMethod ? { vadMethod } : {}),
    asrProvider: cleanText(raw.asrProvider, 40),
    asrModel: cleanText(raw.asrModel, 80),
    asrUsedStreaming: Boolean(raw.asrUsedStreaming),
    asrFallback: Boolean(raw.asrFallback),
    denoiseMs: sanitizeBoundedNonNegInt(raw.denoiseMs, 60_000),
    sttMs: sanitizeBoundedNonNegInt(raw.sttMs, 3_600_000),
    audioDurationMs: sanitizeBoundedNonNegInt(raw.audioDurationMs, 3_600_000),
    transcriptChars: sanitizeBoundedNonNegInt(raw.transcriptChars, 100_000) ?? 0,
    model: cleanText(raw.model, 80),
    speedPreset: cleanText(raw.speedPreset, 32),
    executionMode: cleanText(raw.executionMode, 32),
    reasoningEffort: cleanText(raw.reasoningEffort, 32),
    agentTtftMs: sanitizeBoundedNonNegInt(raw.agentTtftMs, 3_600_000),
    agentTotalMs: sanitizeBoundedNonNegInt(raw.agentTotalMs, 3_600_000),
    toolCalls: sanitizeBoundedNonNegInt(raw.toolCalls, 1000),
    ...(raw.backgrounded === true ? { backgrounded: true,
      handoffReason: raw.handoffReason === 'heavy_tools' ? 'heavy_tools' : 'timeout' } : {}),
    ...sanitizeVoiceToolTiming(raw),
    replyChars: sanitizeBoundedNonNegInt(raw.replyChars, 100_000) ?? 0,
    ttsProvider: cleanText(raw.ttsProvider, 40),
    ttsVoice: cleanText(raw.ttsVoice, 80),
    ttsFirstMs: sanitizeBoundedNonNegInt(raw.ttsFirstMs, 3_600_000),
    ttsTotalMs: sanitizeBoundedNonNegInt(raw.ttsTotalMs, 3_600_000),
    ...(raw.ttsMuted === true ? { ttsMuted: true } : {}),
    ...(sanitizeBoundedNonNegInt(raw.ttsUnderruns, 10_000) !== null ? { ttsUnderruns: sanitizeBoundedNonNegInt(raw.ttsUnderruns, 10_000) } : {}),
    ...(sanitizeBoundedNonNegInt(raw.ttsMaxGapMs, 3_600_000) !== null ? { ttsMaxGapMs: sanitizeBoundedNonNegInt(raw.ttsMaxGapMs, 3_600_000) } : {}),
    ...sanitizePlaybackPause(raw),
    streamed: Boolean(raw.streamed),
    spokenSentences: sanitizeBoundedNonNegInt(raw.spokenSentences, 1000) ?? 0,
    ttfaMs: sanitizeBoundedNonNegInt(raw.ttfaMs, 3_600_000),
    totalMs: sanitizeBoundedNonNegInt(raw.totalMs, 3_600_000),
  };
}

function sanitizeE2eTelemetry(raw) {
  if (!isPlainObjectLocal(raw)) return null;
  const seriesRaw = isPlainObjectLocal(raw.series) ? raw.series : {};
  const series = {
    denoiseMs: sanitizeLatencySeries(seriesRaw.denoiseMs),
    sttMs: sanitizeLatencySeries(seriesRaw.sttMs),
    agentTtftMs: sanitizeLatencySeries(seriesRaw.agentTtftMs),
    agentTotalMs: sanitizeLatencySeries(seriesRaw.agentTotalMs),
    toolWaitMs: sanitizeLatencySeries(seriesRaw.toolWaitMs, MAX_TOOL_MS),
    ttsFirstMs: sanitizeLatencySeries(seriesRaw.ttsFirstMs),
    ttfaMs: sanitizeLatencySeries(seriesRaw.ttfaMs),
    totalMs: sanitizeLatencySeries(seriesRaw.totalMs),
    ...Object.fromEntries(PAUSE_SERIES.map((key) => [key, sanitizeLatencySeries(seriesRaw[key])])),
  };
  const byModel = {};
  if (isPlainObjectLocal(raw.byModel)) {
    for (const [k, v] of Object.entries(raw.byModel).slice(0, 8)) {
      if (!isPlainObjectLocal(v)) continue;
      const safeKey = sanitizeSafeMapKey(k, 80);
      if (!safeKey) continue;
      byModel[safeKey] = {
        model: cleanText(v.model, 80) || safeKey,
        total: sanitizeBoundedNonNegInt(v.total) ?? 0,
        ok: sanitizeBoundedNonNegInt(v.ok) ?? 0,
        failed: sanitizeBoundedNonNegInt(v.failed) ?? 0,
        agentTtftMs: sanitizeLatencySeries(v.agentTtftMs),
        agentTotalMs: sanitizeLatencySeries(v.agentTotalMs),
        ttfaMs: sanitizeLatencySeries(v.ttfaMs),
        totalMs: sanitizeLatencySeries(v.totalMs),
      };
    }
  }
  const byTtsProvider = {};
  if (isPlainObjectLocal(raw.byTtsProvider)) {
    for (const [k, v] of Object.entries(raw.byTtsProvider).slice(0, 8)) {
      if (!isPlainObjectLocal(v)) continue;
      const safeKey = sanitizeSafeMapKey(k, 80);
      if (!safeKey) continue;
      byTtsProvider[safeKey] = {
        provider: cleanText(v.provider, 40) || safeKey,
        total: sanitizeBoundedNonNegInt(v.total) ?? 0,
        ok: sanitizeBoundedNonNegInt(v.ok) ?? 0,
        failed: sanitizeBoundedNonNegInt(v.failed) ?? 0,
        streamedCount: sanitizeBoundedNonNegInt(v.streamedCount) ?? 0,
        ttsFirstMs: sanitizeLatencySeries(v.ttsFirstMs),
        ttsTotalMs: sanitizeLatencySeries(v.ttsTotalMs),
      };
    }
  }
  const byPreset = {};
  if (isPlainObjectLocal(raw.byPreset)) {
    for (const [k, v] of Object.entries(raw.byPreset).slice(0, 6)) {
      if (!isPlainObjectLocal(v)) continue;
      const safeKey = sanitizeSafeMapKey(k, 32);
      if (!safeKey) continue;
      byPreset[safeKey] = {
        preset: cleanText(v.preset, 32) || safeKey,
        total: sanitizeBoundedNonNegInt(v.total) ?? 0,
        ok: sanitizeBoundedNonNegInt(v.ok) ?? 0,
        failed: sanitizeBoundedNonNegInt(v.failed) ?? 0,
        sttMs: sanitizeLatencySeries(v.sttMs),
        agentTtftMs: sanitizeLatencySeries(v.agentTtftMs),
        agentTotalMs: sanitizeLatencySeries(v.agentTotalMs),
        ttsFirstMs: sanitizeLatencySeries(v.ttsFirstMs),
        ttfaMs: sanitizeLatencySeries(v.ttfaMs),
        totalMs: sanitizeLatencySeries(v.totalMs),
      };
    }
  }
  const recent = Array.isArray(raw.recent)
    ? raw.recent.slice(0, RECENT_SUMMARY_LIMIT).map(sanitizeE2eRecentRecord).filter(Boolean)
    : [];
  return {
    total: sanitizeBoundedNonNegInt(raw.total) ?? 0,
    ok: sanitizeBoundedNonNegInt(raw.ok) ?? 0,
    failed: sanitizeBoundedNonNegInt(raw.failed) ?? 0,
    streamedCount: sanitizeBoundedNonNegInt(raw.streamedCount) ?? 0,
    toolTurnCount: sanitizeBoundedNonNegInt(raw.toolTurnCount) ?? 0,
    ...sanitizeToolRates(raw),
    byTool: sanitizeToolRows(raw.byTool, true),
    ...sanitizePauseSummary(raw),
    ...(isPlainObjectLocal(raw.lastTurn) ? { lastTurn: sanitizeE2eRecentRecord(raw.lastTurn) } : {}),
    series,
    byModel,
    byTtsProvider,
    byPreset,
    recent,
  };
}

function buildE2eDedupKey(rec) {
  return [
    rec.ts,
    rec.totalMs ?? '',
    rec.sttMs ?? '',
    rec.ttfaMs ?? '',
    rec.model || '',
    rec.ttsProvider || '',
  ].join('|');
}

function mergeE2eHistory(existingHistory, incomingRecords, { cap = MAX_STORED_E2E_HISTORY } = {}) {
  const safeCap = Math.max(8, Math.min(200, Math.floor(Number(cap) || MAX_STORED_E2E_HISTORY)));
  const byKey = new Map();
  const ingest = (list) => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      const rec = sanitizeE2eRecentRecord(raw);
      if (!rec || !rec.ts) continue;
      const key = buildE2eDedupKey(rec);
      const previous = byKey.get(key);
      byKey.set(key, previous ? {
        ...sanitizePlaybackPause(previous), ...sanitizeVoiceToolTiming(previous), ...rec,
        toolCalls: rec.toolCalls ?? previous.toolCalls,
      } : rec);
    }
  };
  ingest(existingHistory);
  ingest(incomingRecords);
  if (byKey.size === 0) return [];
  const merged = [...byKey.values()].sort((a, b) => {
    const dt = (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0);
    if (dt !== 0) return dt;
    return buildE2eDedupKey(a).localeCompare(buildE2eDedupKey(b));
  });
  return merged.length > safeCap ? merged.slice(-safeCap) : merged;
}

function summarizeE2eHistory(history) {
  const entries = Array.isArray(history) ? history.map(sanitizeE2eRecentRecord).filter(Boolean) : [];
  if (entries.length === 0) return null;
  let okCount = 0;
  let failedCount = 0;
  let streamedCount = 0;
  let toolTurnCount = 0;
  const pauseBreakdown = {};
  const pauseCounts = Object.fromEntries(PAUSE_COUNTS.map((key) => [key, 0]));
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
    if (typeof item.toolCalls === 'number' && item.toolCalls > 0) toolTurnCount += 1;
    if (item.streamSuppressed === true) pauseCounts.streamSuppressedCount += 1;
    if (item.streamSuppressedByTool === true) pauseCounts.streamSuppressedByToolCount += 1;
    for (const key of TURN_PAUSE_COUNTS) pauseCounts[key] += item[key] ?? 0;
    pauseCounts.ttsUnderrunsTotal += item.ttsUnderruns ?? 0;
    if (PAUSE_DIAGNOSES.has(item.pauseDiagnosis)) {
      pauseBreakdown[item.pauseDiagnosis] = (pauseBreakdown[item.pauseDiagnosis] ?? 0) + 1;
      if (item.pauseDiagnosis === 'mixed' || item.pauseDiagnosis.startsWith('playback_')) pauseCounts.playbackStallCount += 1;
    }

    if (item.denoiseMs !== null && item.denoiseMs !== undefined) denoiseList.push(item.denoiseMs);
    if (item.sttMs !== null && item.sttMs !== undefined) sttList.push(item.sttMs);
    if (item.agentTtftMs !== null && item.agentTtftMs !== undefined) agentTtftList.push(item.agentTtftMs);
    if (item.agentTotalMs !== null && item.agentTotalMs !== undefined) agentTotalList.push(item.agentTotalMs);
    if (item.ttsFirstMs !== null && item.ttsFirstMs !== undefined) ttsFirstList.push(item.ttsFirstMs);
    if (item.ttfaMs !== null && item.ttfaMs !== undefined) ttfaList.push(item.ttfaMs);
    if (item.totalMs !== null && item.totalMs !== undefined) totalList.push(item.totalMs);

    const mKey = sanitizeSafeMapKey(item.model, 80) || 'default';
    let mg = modelGroups.get(mKey);
    if (!mg) {
      mg = { model: mKey, total: 0, ok: 0, failed: 0, agentTtftMs: [], agentTotalMs: [], ttfaMs: [], totalMs: [] };
      modelGroups.set(mKey, mg);
    }
    mg.total += 1;
    if (item.ok) mg.ok += 1;
    else mg.failed += 1;
    if (item.agentTtftMs !== null && item.agentTtftMs !== undefined) mg.agentTtftMs.push(item.agentTtftMs);
    if (item.agentTotalMs !== null && item.agentTotalMs !== undefined) mg.agentTotalMs.push(item.agentTotalMs);
    if (item.ttfaMs !== null && item.ttfaMs !== undefined) mg.ttfaMs.push(item.ttfaMs);
    if (item.totalMs !== null && item.totalMs !== undefined) mg.totalMs.push(item.totalMs);

    const tKey = sanitizeSafeMapKey(item.ttsProvider, 40) || 'unknown';
    let tg = ttsGroups.get(tKey);
    if (!tg) {
      tg = { provider: tKey, total: 0, ok: 0, failed: 0, streamedCount: 0, ttsFirstMs: [], ttsTotalMs: [] };
      ttsGroups.set(tKey, tg);
    }
    tg.total += 1;
    if (item.ok) tg.ok += 1;
    else tg.failed += 1;
    if (item.streamed) tg.streamedCount += 1;
    if (item.ttsFirstMs !== null && item.ttsFirstMs !== undefined) tg.ttsFirstMs.push(item.ttsFirstMs);
    if (item.ttsTotalMs !== null && item.ttsTotalMs !== undefined) tg.ttsTotalMs.push(item.ttsTotalMs);

    const pKey = resolvePresetKey(item.speedPreset);
    let pg = presetGroups.get(pKey);
    if (!pg) {
      pg = { preset: pKey, total: 0, ok: 0, failed: 0, sttMs: [], agentTtftMs: [], agentTotalMs: [], ttsFirstMs: [], ttfaMs: [], totalMs: [] };
      presetGroups.set(pKey, pg);
    }
    pg.total += 1;
    if (item.ok) pg.ok += 1;
    else pg.failed += 1;
    if (item.sttMs !== null && item.sttMs !== undefined) pg.sttMs.push(item.sttMs);
    if (item.agentTtftMs !== null && item.agentTtftMs !== undefined) pg.agentTtftMs.push(item.agentTtftMs);
    if (item.agentTotalMs !== null && item.agentTotalMs !== undefined) pg.agentTotalMs.push(item.agentTotalMs);
    if (item.ttsFirstMs !== null && item.ttsFirstMs !== undefined) pg.ttsFirstMs.push(item.ttsFirstMs);
    if (item.ttfaMs !== null && item.ttfaMs !== undefined) pg.ttfaMs.push(item.ttfaMs);
    if (item.totalMs !== null && item.totalMs !== undefined) pg.totalMs.push(item.totalMs);
  }

  const byModel = {};
  for (const [k, g] of [...modelGroups.entries()].slice(0, 8)) {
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
  for (const [k, g] of [...ttsGroups.entries()].slice(0, 8)) {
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
  for (const [k, g] of [...presetGroups.entries()].slice(0, 6)) {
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
    ok: okCount,
    failed: failedCount,
    streamedCount,
    toolTurnCount,
    toolTurnRatio: toolTurnCount / entries.length,
    avgToolCalls: entries.reduce((sum, entry) => sum + (entry.toolCalls ?? 0), 0) / entries.length,
    failureRate: failedCount / entries.length,
    ...summarizeVoiceTools(entries),
    ...pauseCounts,
    pauseBreakdown,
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
    lastTurn: entries.at(-1),
    recent: entries.slice(-RECENT_SUMMARY_LIMIT).reverse(),
  };
}

function buildLastTurnFromE2eRecord(rec) {
  if (!rec || !rec.ts) return null;
  return {
    sttMs: rec.sttMs ?? null,
    ttfaMs: rec.ttfaMs ?? null,
    totalMs: rec.totalMs ?? null,
    sttBytes: null,
    ok: Boolean(rec.ok),
    updatedAt: rec.ts,
    ...(rec.asrProvider ? { asrProvider: rec.asrProvider } : {}),
    ...(rec.asrModel ? { asrModel: rec.asrModel } : {}),
    ...(typeof rec.asrUsedStreaming === 'boolean' ? { asrUsedStreaming: rec.asrUsedStreaming } : {}),
    ...(typeof rec.asrFallback === 'boolean' ? { asrFallback: rec.asrFallback } : {}),
    ...(rec.ttsProvider ? { ttsProvider: rec.ttsProvider } : {}),
    ...(rec.ttsVoice ? { ttsVoice: rec.ttsVoice } : {}),
    ...(rec.model ? { model: rec.model } : {}),
    ...(rec.speedPreset ? { speedPreset: rec.speedPreset } : {}),
    ...(rec.executionMode ? { executionMode: rec.executionMode } : {}),
    ...(rec.reasoningEffort ? { reasoningEffort: rec.reasoningEffort } : {}),
    ...(rec.vadMethod ? { vadMethod: rec.vadMethod } : {}),
    ...(rec.denoiseMs !== null && rec.denoiseMs !== undefined ? { denoiseMs: rec.denoiseMs } : {}),
    ...(rec.audioDurationMs !== null && rec.audioDurationMs !== undefined ? { audioDurationMs: rec.audioDurationMs } : {}),
    ...(rec.agentTtftMs !== null && rec.agentTtftMs !== undefined ? { agentTtftMs: rec.agentTtftMs } : {}),
    ...(rec.agentTotalMs !== null && rec.agentTotalMs !== undefined ? { agentTotalMs: rec.agentTotalMs } : {}),
    ...(rec.ttsFirstMs !== null && rec.ttsFirstMs !== undefined ? { ttsFirstMs: rec.ttsFirstMs } : {}),
    ...(rec.ttsTotalMs !== null && rec.ttsTotalMs !== undefined ? { ttsTotalMs: rec.ttsTotalMs } : {}),
    ...(rec.ttsMuted === true ? { ttsMuted: true } : {}),
    ...(rec.ttsUnderruns !== null && rec.ttsUnderruns !== undefined ? { ttsUnderruns: rec.ttsUnderruns } : {}),
    ...(rec.ttsMaxGapMs !== null && rec.ttsMaxGapMs !== undefined ? { ttsMaxGapMs: rec.ttsMaxGapMs } : {}),
    ...sanitizePlaybackPause(rec),
    ...sanitizeVoiceToolTiming(rec),
    ...(rec.toolCalls !== null && rec.toolCalls !== undefined ? { toolCalls: rec.toolCalls } : {}),
    streamed: Boolean(rec.streamed),
    spokenSentences: rec.spokenSentences ?? 0,
  };
}

function resolveEffectiveE2eTelemetry(liveE2e, history, { hasExternalRecords = false } = {}) {
  const safeHistory = Array.isArray(history) ? history : [];
  if (safeHistory.length === 0) return liveE2e || null;
  const liveTotal = liveE2e?.total || 0;
  if (!liveE2e || liveTotal === 0 || safeHistory.length > liveTotal || hasExternalRecords) {
    return summarizeE2eHistory(safeHistory);
  }
  const liveRecent = Array.isArray(liveE2e.recent) ? liveE2e.recent : [];
  // A legacy heartbeat can replay the same turns without their stored timing.
  if (safeHistory.length === liveTotal && !liveE2e.byTool?.length && safeHistory.some((r) => r.toolBreakdown?.length)) {
    const keys = new Set(safeHistory.map(buildE2eDedupKey));
    if (liveRecent.every((r) => keys.has(buildE2eDedupKey(r)))) return summarizeE2eHistory(safeHistory);
  }
  if (liveRecent.length > 0) {
    const liveRecentKeys = new Set(liveRecent.map(buildE2eDedupKey));
    const minLiveRecentMs = Math.min(...liveRecent.map((r) => Date.parse(r?.ts || '') || Infinity));
    if (Number.isFinite(minLiveRecentMs)) {
      const hasUnseenRecent = safeHistory.some((r) => {
        const ms = Date.parse(r?.ts || '') || 0;
        return ms >= minLiveRecentMs && !liveRecentKeys.has(buildE2eDedupKey(r));
      });
      if (hasUnseenRecent) return summarizeE2eHistory(safeHistory);
    }
  }
  return liveE2e;
}

function mergeEffectiveTelemetry(liveTelemetry, effectiveE2e) {
  if (!effectiveE2e || !effectiveE2e.total || !Array.isArray(effectiveE2e.recent) || effectiveE2e.recent.length === 0) {
    return liveTelemetry || null;
  }
  const latestRec = effectiveE2e.recent[0];
  const latestRecMs = Date.parse(latestRec?.ts || '') || 0;
  const liveLast = liveTelemetry?.lastTurn || null;
  const liveLastMs = Date.parse(liveLast?.updatedAt || '') || 0;
  const lastTurn = (!liveLast || latestRecMs > liveLastMs)
    ? (buildLastTurnFromE2eRecord(latestRec) || liveLast)
    : latestRecMs === liveLastMs ? {
      ...sanitizePlaybackPause(latestRec), ...sanitizeVoiceToolTiming(latestRec),
      ...(latestRec.toolCalls != null ? { toolCalls: latestRec.toolCalls } : {}), ...liveLast,
    } : liveLast;
  return {
    turns: Math.max(liveTelemetry?.turns ?? 0, effectiveE2e.total),
    sttErrors: liveTelemetry?.sttErrors ?? 0,
    ttsErrors: liveTelemetry?.ttsErrors ?? 0,
    overlaps: liveTelemetry?.overlaps ?? 0,
    disconnects: liveTelemetry?.disconnects ?? 0,
    ...(liveTelemetry?.noiseFiltered !== undefined ? { noiseFiltered: liveTelemetry.noiseFiltered } : {}),
    lastTurn,
  };
}

function applyDeviceE2eProjection(sanitizedDiag, sanitizedTel, rawHistory) {
  const storedHistory = mergeE2eHistory(rawHistory, sanitizedDiag?.e2eTelemetry?.recent);
  const effectiveE2e = resolveEffectiveE2eTelemetry(sanitizedDiag?.e2eTelemetry || null, storedHistory);
  const diagnostics = effectiveE2e ? { ...(sanitizedDiag || {}), e2eTelemetry: effectiveE2e } : sanitizedDiag;
  const telemetry = mergeEffectiveTelemetry(sanitizedTel, effectiveE2e);
  return { diagnostics, telemetry, storedHistory };
}

module.exports = {
  MAX_STORED_E2E_HISTORY,
  RECENT_SUMMARY_LIMIT,
  summarizeLatencySeries,
  sanitizeLatencySeries,
  sanitizePlaybackPause,
  sanitizeVoiceToolTiming,
  sanitizeE2eRecentRecord,
  sanitizeE2eTelemetry,
  buildE2eDedupKey,
  mergeE2eHistory,
  summarizeE2eHistory,
  buildLastTurnFromE2eRecord,
  resolveEffectiveE2eTelemetry,
  mergeEffectiveTelemetry,
  applyDeviceE2eProjection,
};
