'use strict';

const crypto = require('node:crypto');
const { redact } = require('./anomalyInbox');
const { JOURNAL_WARNING_BYTES } = require('./phaseRolloverPolicy');
const { sanitizeId } = require('./protocol');
const { safeToolIdentifier } = require('./toolTelemetry');
const { sanitizeEscalationMeta } = require('./adaptiveModelEscalation');
const { resolveTelemetryReasoningEffort } = require('./superMasterReasoning');
const { MAX_MODEL_ID_LENGTH } = require('./modelPolicy');

const TURN_RETENTION_MS = 30 * 86400000;
const EVENT_RETENTION_MS = 14 * 86400000;
const MAX_TELEMETRY_TURNS = 5000;
const MAX_TELEMETRY_EVENTS = 5000;
const MAX_EVENT_BATCH = 50;
const MAX_MS = 86400000;
const MAX_TOKENS = 100000000;
const MAX_JOURNAL_BYTES = 10 * 1024 * 1024 * 1024;
const MAX_COUNT = 10000;
const MAX_FAILURE_CLUSTERS = 15;

const ADAPTER_TYPES = Object.freeze(['dsh', 'copilot-sdk', 'copilot-acp', 'm365', 'unknown']);
const STORAGE_MODES = Object.freeze(['cloud', 'relay']);
const FINISH_REASONS = Object.freeze(['completed', 'failed', 'stopped', 'timed_out', 'unknown']);
const CLIENT_EVENT_TYPES = Object.freeze([
  'turn.stop_clicked', 'turn.steered', 'turn.queued', 'approval.decided', 'reply.copied',
  'deliverable.opened', 'model.switched', 'ws.reconnected', 'ws.fallback_polling', 'client.error',
]);

const SENSITIVE_META_KEY_RE = /(?:prompt|reply|content|body|message|arg|input|output|text|secret|token|password|cookie|auth|email|user)/i;
const SAFE_META_KEY_RE = /^[a-zA-Z0-9_.-]{1,40}$/;
const SAFE_HASH_RE = /^[a-f0-9]{8,64}$/i;

function safeShortString(value, limit = 80) {
  if (typeof value !== 'string') return '';
  const cleaned = redact(value, limit).replace(/[\r\n\t]+/g, ' ').trim();
  return cleaned.slice(0, limit);
}

function telemetryModel(value) {
  return typeof value === 'string' && value.length <= MAX_MODEL_ID_LENGTH
    ? safeShortString(value, MAX_MODEL_ID_LENGTH) : '';
}

function safeIdField(value, maxLen = 128) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const id = sanitizeId(trimmed);
  if (id) return id.slice(0, maxLen);
  return trimmed.replace(/[^a-zA-Z0-9_.:-]/g, '').slice(0, maxLen);
}

function nonNegInt(value, max = MAX_COUNT) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(Math.round(n), max);
}

function nonNegFloat(value, max = 100) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(Math.min(n, max) * 100) / 100;
}

function normalizeAdapterType(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (ADAPTER_TYPES.includes(s)) return s;
  if (s === 'copilot-cli' || s === 'copilot') return 'copilot-sdk';
  if (s === 'dsh-plugin' || s === 'dsh-desktop') return 'dsh';
  if (s === 'acp') return 'copilot-acp';
  return 'unknown';
}

function normalizeStorageMode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return STORAGE_MODES.includes(s) ? s : 'cloud';
}

function normalizeFinishReason(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (FINISH_REASONS.includes(s)) return s;
  if (s === 'timeout') return 'timed_out';
  if (s === 'cancelled' || s === 'canceled' || s === 'interrupted' || s === 'aborted') return 'stopped';
  if (s === 'error') return 'failed';
  if (s === 'success' || s === 'done' || s === 'ok') return 'completed';
  return 'unknown';
}

function normalizeIsoTimestamp(raw, fallbackMs) {
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

function sanitizeLatencyBreakdown(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    queueWaitMs: nonNegInt(src.queueWaitMs, MAX_MS),
    prepareMs: nonNegInt(src.prepareMs, MAX_MS),
    ttftMs: nonNegInt(src.ttftMs, MAX_MS),
    generationMs: nonNegInt(src.generationMs, MAX_MS),
    toolWaitMs: nonNegInt(src.toolWaitMs, MAX_MS),
    approvalWaitMs: nonNegInt(src.approvalWaitMs, MAX_MS),
    totalMs: nonNegInt(src.totalMs, MAX_MS),
  };
}

function sanitizeTokenUsage(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const inputTokens = nonNegInt(src.inputTokens, MAX_TOKENS);
  const cachedInputTokens = nonNegInt(src.cachedInputTokens, MAX_TOKENS);
  const outputTokens = nonNegInt(src.outputTokens, MAX_TOKENS);
  const reasoningTokens = nonNegInt(src.reasoningTokens, MAX_TOKENS);
  const contextLimit = nonNegInt(src.contextLimit, MAX_TOKENS);
  let contextPct = nonNegFloat(src.contextPct, 100);
  if (contextPct === null && inputTokens !== null && contextLimit && contextLimit > 0) {
    contextPct = nonNegFloat((inputTokens / contextLimit) * 100, 100);
  }
  return {
    inputTokens,
    cachedInputTokens: cachedInputTokens !== null && inputTokens !== null
      ? Math.min(cachedInputTokens, inputTokens)
      : cachedInputTokens,
    outputTokens,
    reasoningTokens,
    contextLimit,
    contextPct,
  };
}

function sanitizeContextFootprint(raw) {
  const keys = ['fixedInstructions', 'toolSchemas', 'toolOutputs', 'historyMetadata', 'userInput'];
  const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e9;
  if (!['off', 'voice_tool_compact'].includes(raw?.slimmingMode) || !count(raw.toolOutputRawChars)
    || !keys.every(k => count(raw[k]?.chars) && count(raw[k].estimatedTokens))) return undefined;
  const total = keys.reduce((n, k) => n + raw[k].chars, 0);
  const out = {};
  for (const key of keys) {
    const { chars, estimatedTokens } = raw[key];
    out[key] = { chars, estimatedTokens, sharePct: total ? Math.round(chars / total * 10000) / 100 : 0 };
  }
  return { ...out, toolOutputRawChars: raw.toolOutputRawChars,
    toolOutputInlinedChars: out.toolOutputs.chars, slimmingMode: raw.slimmingMode };
}

function sanitizeFailureKinds(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let keys = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (keys >= 16) break;
    const key = safeShortString(k, 40).replace(/[^a-zA-Z0-9_.-]/g, '');
    const count = nonNegInt(v, MAX_COUNT);
    if (key && count && count > 0) {
      out[key] = count;
      keys += 1;
    }
  }
  return out;
}

function sanitizeTopTools(raw) {
  if (!Array.isArray(raw)) return [];
  const rows = [];
  const seen = new Set();
  for (const item of raw) {
    if (rows.length >= 10) break;
    if (!item || typeof item !== 'object') continue;
    const name = item.tool || item.name;
    const tool = safeToolIdentifier(typeof name === 'string' ? name.trim() : '');
    if (!tool || seen.has(tool)) continue;
    const calls = nonNegInt(item.calls, MAX_COUNT) ?? 0;
    if (calls <= 0) continue;
    const failures = Math.min(nonNegInt(item.failures, MAX_COUNT) ?? 0, calls);
    seen.add(tool);
    const row = { tool, calls, failures };
    for (const key of ['totalMs', 'maxMs', 'avgMs']) {
      const ms = nonNegInt(item[key], MAX_MS);
      if (ms !== null) row[key] = ms;
    }
    rows.push(row);
  }
  return rows;
}

function sanitizeToolSummary(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const calls = nonNegInt(src.calls, MAX_COUNT) ?? 0;
  const failures = Math.min(nonNegInt(src.failures, MAX_COUNT) ?? 0, Math.max(calls, MAX_COUNT));
  return {
    calls,
    failures,
    failureKinds: sanitizeFailureKinds(src.failureKinds),
    loopDetections: nonNegInt(src.loopDetections, 1000) ?? 0,
    traceIncomplete: src.traceIncomplete === true,
    topTools: sanitizeTopTools(src.topTools),
  };
}

function sanitizeTurnTelemetryRecord(input, now = Date.now()) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const traceId = safeIdField(src.traceId, 128) || `tr_${crypto.randomBytes(8).toString('hex')}`;
  const rawHash = typeof src.promptConfigHash === 'string' ? src.promptConfigHash.trim() : '';
  const promptConfigHash = SAFE_HASH_RE.test(rawHash) ? rawHash.toLowerCase() : '';
  const subagentCount = nonNegInt(src.subagentCount, 1000) ?? 0;
  const approvalCount = nonNegInt(src.approvalCount, 1000) ?? 0;
  const escalationMeta = sanitizeEscalationMeta(src.escalationMeta);
  const footprint = sanitizeContextFootprint(src.contextFootprint);

  return {
    traceId,
    sessionId: safeIdField(src.sessionId, 128),
    turnId: safeIdField(src.turnId, 128),
    hostId: safeIdField(src.hostId, 128),
    adapterType: normalizeAdapterType(src.adapterType),
    adapterVersion: safeShortString(src.adapterVersion, 40),
    storageMode: normalizeStorageMode(src.storageMode),
    modelRequested: telemetryModel(src.modelRequested),
    modelObserved: telemetryModel(src.modelObserved),
    ...(escalationMeta ? { escalationMeta } : {}),
    reasoningEffort: resolveTelemetryReasoningEffort(src),
    ...(src.effortFallback === true ? { effortFallback: true } : {}),
    ...(src.agentModeFallback === true ? { agentModeFallback: true } : {}),
    agentMode: safeShortString(src.agentMode, 32),
    finishReason: normalizeFinishReason(src.finishReason),
    errorKind: safeShortString(src.errorKind, 80),
    latencyBreakdown: sanitizeLatencyBreakdown(src.latencyBreakdown),
    tokenUsage: sanitizeTokenUsage(src.tokenUsage),
    ...(footprint ? { contextFootprint: footprint } : {}),
    toolSummary: sanitizeToolSummary(src.toolSummary),
    journalBytes: nonNegInt(src.journalBytes, MAX_JOURNAL_BYTES),
    compactionCount: nonNegInt(src.compactionCount, 1000) ?? 0,
    compactionTokensRemoved: nonNegInt(src.compactionTokensRemoved, MAX_TOKENS) ?? 0,
    subagentCount,
    subagentFailures: Math.min(nonNegInt(src.subagentFailures, 1000) ?? 0, Math.max(subagentCount, 1000)),
    approvalCount,
    approvalRejects: Math.min(nonNegInt(src.approvalRejects, 1000) ?? 0, Math.max(approvalCount, 1000)),
    promptConfigHash,
    recordedAt: normalizeIsoTimestamp(src.recordedAt, now),
  };
}

function sanitizeEventMeta(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let count = 0;
  for (const [key, val] of Object.entries(raw)) {
    if (count >= 12) break;
    if (!SAFE_META_KEY_RE.test(key) || SENSITIVE_META_KEY_RE.test(key)) continue;
    if (typeof val === 'boolean') {
      out[key] = val;
      count += 1;
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      out[key] = Math.round(val * 1000) / 1000;
      count += 1;
    } else if (typeof val === 'string') {
      const cleaned = safeShortString(val, 80);
      if (cleaned) {
        out[key] = cleaned;
        count += 1;
      }
    }
  }
  return out;
}

function sanitizeClientTelemetryEvents(events, now = Date.now()) {
  const list = Array.isArray(events)
    ? events
    : (events && typeof events === 'object' && Array.isArray(events.events) ? events.events : []);
  const out = [];
  for (const raw of list.slice(0, MAX_EVENT_BATCH)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const type = typeof raw.type === 'string' ? raw.type.trim() : '';
    if (!CLIENT_EVENT_TYPES.includes(type)) continue;
    out.push({
      eventId: safeIdField(raw.eventId, 128) || `ev_${crypto.randomBytes(6).toString('hex')}`,
      type,
      traceId: safeIdField(raw.traceId, 128),
      sessionId: safeIdField(raw.sessionId, 128),
      turnId: safeIdField(raw.turnId, 128),
      hostId: safeIdField(raw.hostId, 128),
      adapterType: raw.adapterType ? normalizeAdapterType(raw.adapterType) : 'unknown',
      model: safeShortString(raw.model, 80),
      meta: sanitizeEventMeta(raw.meta),
      recordedAt: normalizeIsoTimestamp(raw.recordedAt, now),
    });
  }
  return out;
}

function buildTurnRecordFromMessage({
  body = {},
  escalationMeta = null,
  entry = {},
  message = null,
  session = null,
  host = null,
  hostId = '',
  durationMs = null,
  failurePhase = '',
  now = Date.now(),
} = {}) {
  const tel = body.turnTelemetry && typeof body.turnTelemetry === 'object' ? body.turnTelemetry : {};
  const msg = message || entry || {};
  const rawStatus = msg.status || body.status || '';
  const finishReason = body.timedOut === true || rawStatus === 'timed_out'
    ? 'timed_out'
    : (rawStatus ? normalizeFinishReason(rawStatus) : 'completed');

  const reasoningMeta = msg.reasoningMeta && typeof msg.reasoningMeta === 'object' ? msg.reasoningMeta : {};
  const breakdown = Array.isArray(reasoningMeta.toolBreakdown) ? reasoningMeta.toolBreakdown : [];
  const summary = tel.toolSummary ?? {};
  const topTools = sanitizeTopTools(summary.topTools ?? tel.topTools ?? breakdown.slice(0, 10).filter(Boolean).map((row) => {
    const totalMs = nonNegInt(row.latency?.totalMs ?? row.totalMs, MAX_MS);
    const calls = nonNegInt(row.calls);
    return {
      tool: row.tool || row.name, calls, totalMs, maxMs: row.latency?.maxMs ?? row.maxMs,
      avgMs: row.avgMs ?? (totalMs !== null && calls ? Math.round(totalMs / calls) : null),
      failures: row.failures && typeof row.failures === 'object'
        ? Object.values(row.failures).reduce((sum, n) => sum + (nonNegInt(n) ?? 0), 0)
        : row.failures,
    };
  }));
  const toolCalls = nonNegInt(summary.calls ?? tel.toolCalls ?? msg.toolCallCount ?? body.toolCallCount, MAX_COUNT)
    ?? topTools.reduce((sum, row) => sum + row.calls, 0);
  const toolFailures = nonNegInt(summary.failures ?? tel.toolFailures, MAX_COUNT)
    ?? topTools.reduce((sum, row) => sum + row.failures, 0);
  const usageSrc = (tel.tokenUsage && typeof tel.tokenUsage === 'object' ? tel.tokenUsage : null)
    || (body.tokenUsage && typeof body.tokenUsage === 'object' ? body.tokenUsage : null)
    || (body.usage && typeof body.usage === 'object' ? body.usage : null)
    || {};
  const latencySrc = tel.latencyBreakdown && typeof tel.latencyBreakdown === 'object' ? tel.latencyBreakdown : tel;

  return sanitizeTurnTelemetryRecord({
    traceId: tel.traceId || body.traceId || (body.turnId ? `tr_${safeIdField(body.turnId, 96)}` : ''),
    sessionId: session?.sessionId || msg.sessionId || body.sessionId || '',
    turnId: body.turnId || msg.turnId || '',
    hostId: hostId || host?.hostId || session?.hostId || '',
    adapterType: tel.adapterType || entry.senderAdapterType || host?.adapterType || session?.agentType || 'unknown',
    adapterVersion: tel.adapterVersion || host?.version || '',
    storageMode: 'cloud',
    modelRequested: body.requestedModel || msg.requestedModel || session?.model || '',
    modelObserved: body.effectiveModel || msg.effectiveModel || '',
    escalationMeta: escalationMeta || msg.escalationMeta || tel.escalationMeta,
    reasoningEffort: resolveTelemetryReasoningEffort(tel, reasoningMeta, session?.reasoningEffort),
    effortFallback: tel.effortFallback ?? reasoningMeta.effortFallback,
    agentModeFallback: tel.agentModeFallback ?? reasoningMeta.agentModeFallback,
    agentMode: tel.agentMode || reasoningMeta.agentMode || session?.agentMode || '',
    finishReason,
    errorKind: tel.errorKind || body.errorKind || body.errorCode || (finishReason === 'timed_out' ? 'timeout' : failurePhase),
    contextFootprint: tel.contextFootprint,
    latencyBreakdown: {
      queueWaitMs: latencySrc.queueWaitMs,
      prepareMs: latencySrc.prepareMs ?? latencySrc.sessionOpenMs,
      ttftMs: latencySrc.ttftMs,
      generationMs: latencySrc.generationMs,
      toolWaitMs: nonNegInt(latencySrc.toolWaitMs, MAX_MS)
        ?? topTools.reduce((sum, row) => row.totalMs === undefined ? sum : (sum ?? 0) + row.totalMs, null),
      approvalWaitMs: latencySrc.approvalWaitMs,
      totalMs: latencySrc.totalMs ?? durationMs ?? msg.durationMs,
    },
    tokenUsage: {
      inputTokens: usageSrc.inputTokens ?? usageSrc.promptTokens,
      cachedInputTokens: usageSrc.cachedInputTokens ?? usageSrc.cacheReadTokens,
      outputTokens: usageSrc.outputTokens ?? usageSrc.completionTokens,
      reasoningTokens: usageSrc.reasoningTokens,
      contextLimit: usageSrc.contextLimit ?? session?.contextPressure?.contextLimit,
      contextPct: usageSrc.contextPct ?? session?.contextPressure?.usedPct,
    },
    toolSummary: {
      calls: toolCalls,
      failures: toolFailures,
      failureKinds: summary.failureKinds || tel.failureKinds || reasoningMeta.failureKinds || {},
      loopDetections: summary.loopDetections ?? tel.loopDetections ?? 0,
      traceIncomplete: (summary.traceIncomplete ?? tel.traceIncomplete) === true,
      topTools,
    },
    journalBytes: body.journalBytes ?? tel.journalBytes ?? session?.journalBytes,
    compactionCount: tel.compactionCount ?? (body.nativeCompaction?.count || 0),
    compactionTokensRemoved: tel.compactionTokensRemoved ?? 0,
    subagentCount: tel.subagentCount ?? 0,
    subagentFailures: tel.subagentFailures ?? 0,
    approvalCount: tel.approvalCount ?? 0,
    approvalRejects: tel.approvalRejects ?? 0,
    promptConfigHash: tel.promptConfigHash || '',
    recordedAt: msg.createdAt || new Date(now).toISOString(),
  }, now);
}

async function recordCloudTurnTelemetry(store, params) {
  if (!store || typeof store.appendTelemetryTurn !== 'function') return Promise.resolve(null);
  if (!params?.body?.turnId && !params?.message?.turnId) return Promise.resolve(null);
  try {
    // Replies may arrive on a different instance. Join by exact user row, off the dispatch path.
    const turnId = params.body?.turnId || params.message?.turnId;
    const sessionId = params.session?.sessionId;
    const source = sessionId && /^t_[\w-]+$/.test(turnId) && store.getMessage
      ? await store.getMessage(sessionId, `m_${turnId}`).catch(() => null) : null;
    const rec = buildTurnRecordFromMessage({
      ...params, escalationMeta: source?.role === 'user' && source.turnId === turnId ? source.escalationMeta : null,
    });
    return Promise.resolve(store.appendTelemetryTurn(rec)).catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function average(values) {
  if (!values.length) return null;
  return Math.round(values.reduce((sum, n) => sum + n, 0) / values.length);
}

function rate(numerator, denominator) {
  if (!denominator || denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 10000) / 10000;
}

function summarizeEscalations(turns) {
  const byMode = {};
  const switches = {};
  const base = [];
  const elevated = [];
  const midTurnLatency = [];
  let total = 0;
  let triggered = 0;
  for (const turn of turns) {
    const meta = sanitizeEscalationMeta(turn?.escalationMeta);
    if (!meta) continue;
    total++;
    byMode[meta.mode] = (byMode[meta.mode] || 0) + 1;
    if (meta.triggered) {
      triggered++;
      if (meta.mode === 'mid_turn_agent' && Number.isFinite(meta.latencyMs)) midTurnLatency.push(meta.latencyMs);
      if (meta.fromModel !== meta.toModel) {
        const key = `${meta.fromModel || 'default'} -> ${meta.toModel}`;
        switches[key] = (switches[key] || 0) + 1;
      }
    }
    const ms = turn.latencyBreakdown?.totalMs;
    if (Number.isFinite(ms)) (meta.triggered ? elevated : base).push(ms);
  }
  return { total, triggered, hitRate: rate(triggered, total), byMode, switches,
    ...(midTurnLatency.length ? { midTurnDecisionP50Ms: percentile(midTurnLatency, 50) } : {}),
    baseP50Ms: percentile(base, 50), escalatedP50Ms: percentile(elevated, 50) };
}

function topFailureKindOf(failureKinds) {
  if (!failureKinds || typeof failureKinds !== 'object') return '';
  let best = '';
  let bestCount = 0;
  for (const [k, v] of Object.entries(failureKinds)) {
    const n = Number(v) || 0;
    if (n > bestCount || (n === bestCount && n > 0 && k < best)) {
      best = k;
      bestCount = n;
    }
  }
  return best;
}

function buildTelemetrySummary(turns = [], events = [], { windowHours = 24, now = Date.now() } = {}) {
  const safeTurns = Array.isArray(turns) ? turns : [];
  const safeEvents = Array.isArray(events) ? events : [];
  const byFinishReason = {};
  const byStorageMode = {};
  const byAdapterType = {};
  const ttfts = [];
  const totals = [];
  const toolWaits = [];
  const approvalWaits = [];
  const generations = [];
  const contextPcts = [];
  const journalSizes = [];
  let over250MbTurns = 0;

  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let compactionCount = 0;
  let totalCalls = 0;
  let totalFailures = 0;
  let loopDetections = 0;
  let traceIncompleteTurns = 0;

  const clusterMap = new Map();

  for (const t of safeTurns) {
    if (!t || typeof t !== 'object') continue;
    const fr = t.finishReason || 'unknown';
    byFinishReason[fr] = (byFinishReason[fr] || 0) + 1;
    const sm = t.storageMode || 'cloud';
    byStorageMode[sm] = (byStorageMode[sm] || 0) + 1;
    const at = t.adapterType || 'unknown';
    byAdapterType[at] = (byAdapterType[at] || 0) + 1;

    const lb = t.latencyBreakdown || {};
    if (Number.isFinite(lb.ttftMs)) ttfts.push(lb.ttftMs);
    if (Number.isFinite(lb.totalMs)) totals.push(lb.totalMs);
    if (Number.isFinite(lb.toolWaitMs)) toolWaits.push(lb.toolWaitMs);
    if (Number.isFinite(lb.approvalWaitMs)) approvalWaits.push(lb.approvalWaitMs);
    if (Number.isFinite(lb.generationMs)) generations.push(lb.generationMs);

    const tu = t.tokenUsage || {};
    if (Number.isFinite(tu.inputTokens)) inputTokens += tu.inputTokens;
    if (Number.isFinite(tu.cachedInputTokens)) cachedInputTokens += tu.cachedInputTokens;
    if (Number.isFinite(tu.outputTokens)) outputTokens += tu.outputTokens;
    if (Number.isFinite(tu.reasoningTokens)) reasoningTokens += tu.reasoningTokens;
    if (Number.isFinite(tu.contextPct)) contextPcts.push(tu.contextPct);
    if (Number.isFinite(t.journalBytes) && t.journalBytes >= 0) {
      journalSizes.push(t.journalBytes);
      if (t.journalBytes >= JOURNAL_WARNING_BYTES) over250MbTurns += 1;
    }
    if (Number.isFinite(t.compactionCount)) compactionCount += t.compactionCount;

    const ts = t.toolSummary || {};
    if (Number.isFinite(ts.calls)) totalCalls += ts.calls;
    if (Number.isFinite(ts.failures)) totalFailures += ts.failures;
    if (Number.isFinite(ts.loopDetections)) loopDetections += ts.loopDetections;
    if (ts.traceIncomplete === true) traceIncompleteTurns += 1;

    const topToolFailure = topFailureKindOf(ts.failureKinds);
    const hasFailure = fr !== 'completed' || Boolean(t.errorKind) || (Number(ts.failures) || 0) > 0;
    if (hasFailure) {
      const model = t.modelObserved || t.modelRequested || 'unknown';
      const errKind = t.errorKind || topToolFailure || 'unspecified';
      const signature = `${at}|${model}|${fr}|${errKind}`;
      let entry = clusterMap.get(signature);
      if (!entry) {
        entry = { signature, adapterType: at, model, finishReason: fr, errorKind: errKind, count: 0, sampleTraceIds: [] };
        clusterMap.set(signature, entry);
      }
      entry.count += 1;
      if (t.traceId && entry.sampleTraceIds.length < 5 && !entry.sampleTraceIds.includes(t.traceId)) {
        entry.sampleTraceIds.push(t.traceId);
      }
    }
  }

  let stopClicked = 0;
  let steered = 0;
  let queued = 0;
  let approvalDecided = 0;
  let approvalRejected = 0;
  const eventApprovalWaits = [];
  let replyCopied = 0;
  let deliverableOpened = 0;
  let modelSwitched = 0;
  let wsReconnected = 0;
  let wsFallbackPolling = 0;
  let clientErrors = 0;

  for (const ev of safeEvents) {
    if (!ev || typeof ev !== 'object') continue;
    switch (ev.type) {
      case 'turn.stop_clicked': stopClicked += 1; break;
      case 'turn.steered': steered += 1; break;
      case 'turn.queued': queued += 1; break;
      case 'approval.decided': {
        approvalDecided += 1;
        const decision = String(ev.meta?.decision || '').toLowerCase();
        if (ev.meta?.rejected === true || ev.meta?.approved === false || decision === 'reject' || decision === 'rejected' || decision === 'deny' || decision === 'denied') {
          approvalRejected += 1;
        }
        if (Number.isFinite(ev.meta?.waitMs) && ev.meta.waitMs >= 0) eventApprovalWaits.push(ev.meta.waitMs);
        break;
      }
      case 'reply.copied': replyCopied += 1; break;
      case 'deliverable.opened': deliverableOpened += 1; break;
      case 'model.switched': modelSwitched += 1; break;
      case 'ws.reconnected': wsReconnected += 1; break;
      case 'ws.fallback_polling': wsFallbackPolling += 1; break;
      case 'client.error': clientErrors += 1; break;
      default: break;
    }
  }

  const totalTurns = safeTurns.length;
  const completedTurns = byFinishReason.completed || 0;
  const avgContextPct = contextPcts.length
    ? Math.round((contextPcts.reduce((s, n) => s + n, 0) / contextPcts.length) * 100) / 100
    : null;
  const failureClusters = [...clusterMap.values()]
    .sort((a, b) => b.count - a.count || a.signature.localeCompare(b.signature))
    .slice(0, MAX_FAILURE_CLUSTERS);

  return {
    windowHours,
    generatedAt: new Date(now).toISOString(),
    turns: {
      total: totalTurns,
      escalation: summarizeEscalations(safeTurns),
      byFinishReason,
      completionRate: rate(completedTurns, totalTurns),
      byStorageMode,
      byAdapterType,
      latency: {
        ttftP50Ms: percentile(ttfts, 50),
        ttftP95Ms: percentile(ttfts, 95),
        totalP50Ms: percentile(totals, 50),
        totalP95Ms: percentile(totals, 95),
        avgTtftMs: average(ttfts),
        avgToolWaitMs: average(toolWaits),
        avgApprovalWaitMs: average(approvalWaits),
        avgGenerationMs: average(generations),
      },
      tokens: {
        inputTokens,
        cachedInputTokens,
        outputTokens,
        reasoningTokens,
        cacheHitRate: rate(cachedInputTokens, inputTokens),
        avgContextPct,
        compactionCount,
      },
      tools: {
        totalCalls,
        totalFailures,
        loopDetections,
        traceIncompleteTurns,
      },
      journal: {
        samples: journalSizes.length,
        avgBytes: average(journalSizes),
        p95Bytes: percentile(journalSizes, 95),
        maxBytes: journalSizes.length ? Math.max(...journalSizes) : null,
        over250MbTurns,
      },
    },
    friction: {
      totalEvents: safeEvents.length,
      stopClicked,
      stopRate: rate(stopClicked, totalTurns),
      steered,
      queued,
      approvalDecided,
      approvalRejected,
      approvalRejectRate: rate(approvalRejected, approvalDecided),
      avgApprovalWaitMs: average(eventApprovalWaits.length ? eventApprovalWaits : approvalWaits),
      replyCopied,
      deliverableOpened,
      modelSwitched,
      wsReconnected,
      wsFallbackPolling,
      clientErrors,
    },
    failureClusters,
  };
}

const { formatTelemetryExport } = require('./turnTelemetryExport');

module.exports = {
  TURN_RETENTION_MS,
  EVENT_RETENTION_MS,
  MAX_TELEMETRY_TURNS,
  MAX_TELEMETRY_EVENTS,
  MAX_EVENT_BATCH,
  ADAPTER_TYPES,
  STORAGE_MODES,
  FINISH_REASONS,
  CLIENT_EVENT_TYPES,
  normalizeAdapterType,
  normalizeStorageMode,
  normalizeFinishReason,
  sanitizeTurnTelemetryRecord,
  sanitizeClientTelemetryEvents,
  buildTurnRecordFromMessage,
  recordCloudTurnTelemetry,
  buildTelemetrySummary,
  formatTelemetryExport,
};
