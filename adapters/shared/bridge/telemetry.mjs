// Strictly metadata-only turn telemetry normalization, payload construction,
// runtime metric tracking, and fire-and-forget beacon delivery for both adapters.
// Never includes prompt text, assistant replies, or tool arguments/outputs.
import { safeToolIdentifier } from '../tool-telemetry.mjs';
import { contextFootprint } from '../contextFootprint.mjs';
import { reportedReasoningEffort } from '../reasoningFallback.mjs';

const MAX_TOKEN_COUNT = 1e9;
const DEFAULT_BEACON_TIMEOUT_MS = 5000;
const VALID_FINISH_REASONS = new Set(['completed', 'failed', 'stopped', 'timed_out']);
const VALID_STORAGE_MODES = new Set(['cloud', 'relay']);
const LOOP_WINDOW_SIZE = 12;

function safeInt(value, max = MAX_TOKEN_COUNT) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const n = Math.round(value);
  return n >= 0 && n <= max ? n : undefined;
}

function safeMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const n = Math.round(value);
  return n >= 0 && n <= 86_400_000 ? n : null;
}

function safeStr(value, max = 120) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return cleaned ? cleaned.slice(0, max) : null;
}

export function telemetryModelId(value) {
  // Truncating two model variants to the same prefix corrupts routing counts.
  return typeof value === 'string' && value.length <= 120 ? safeStr(value) : null;
}

function safeToken(value, max = 64) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[^a-zA-Z0-9._:/-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  return cleaned ? cleaned.slice(0, max) : null;
}

function pickInt(obj, keys) {
  for (const key of keys) {
    const val = safeInt(obj?.[key]);
    if (val !== undefined) return val;
  }
  return undefined;
}

export function normalizeTokenUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const currentTokens = pickInt(raw, ['currentTokens', 'current_tokens']);
  const inputTokens = pickInt(raw, ['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens']) ?? currentTokens;
  const cachedInputTokens = pickInt(raw, ['cachedInputTokens', 'cacheReadTokens', 'cache_read_input_tokens', 'cache_read_tokens']);
  const outputTokens = pickInt(raw, ['outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens']);
  const reasoningTokens = pickInt(raw, ['reasoningTokens', 'reasoning_tokens', 'thinkingTokens', 'thinking_tokens']);
  const contextLimit = pickInt(raw, ['contextLimit', 'tokenLimit', 'context_limit', 'maxContextTokens', 'promptTokenLimit']);

  let contextPct;
  if (currentTokens !== undefined && contextLimit !== undefined && contextLimit > 0) {
    contextPct = Math.min(100, Math.max(0, Math.round((currentTokens / contextLimit) * 1000) / 10));
  } else if (typeof raw.contextPct === 'number' && Number.isFinite(raw.contextPct)) {
    contextPct = Math.min(100, Math.max(0, Math.round(raw.contextPct * 10) / 10));
  } else if (contextLimit !== undefined && contextLimit > 0 && inputTokens !== undefined) {
    contextPct = Math.min(100, Math.max(0, Math.round((inputTokens / contextLimit) * 1000) / 10));
  }

  const out = {};
  if (inputTokens !== undefined) out.inputTokens = inputTokens;
  if (cachedInputTokens !== undefined) out.cachedInputTokens = cachedInputTokens;
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  if (reasoningTokens !== undefined) out.reasoningTokens = reasoningTokens;
  if (contextLimit !== undefined) out.contextLimit = contextLimit;
  if (contextPct !== undefined) out.contextPct = contextPct;
  return Object.keys(out).length > 0 ? out : null;
}

export function extractDshUsage(event) {
  // Upstream DSH session/turn events may omit token usage when the model provider does not report it.
  const data = event && typeof event === 'object' ? event.data : null;
  if (!data || typeof data !== 'object') return null;
  const raw = data.usage || data.tokenUsage || data.message?.usage || data.reason?.usage || null;
  return normalizeTokenUsage(raw);
}

export function extractSessionUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawCurrent = pickInt(raw, ['currentTokens', 'current_tokens']);
  const tokenLimit = pickInt(raw, ['tokenLimit', 'contextLimit', 'context_limit', 'maxContextTokens', 'promptTokenLimit']);
  const inputTokens = pickInt(raw, ['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens']);
  const outputTokens = pickInt(raw, ['outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens']);
  const currentTokens = rawCurrent ?? (tokenLimit !== undefined ? inputTokens : undefined);
  const out = {};
  if (currentTokens !== undefined) out.currentTokens = currentTokens;
  if (tokenLimit !== undefined) out.tokenLimit = tokenLimit;
  if (inputTokens !== undefined) out.inputTokens = inputTokens;
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  return Object.keys(out).length > 0 ? out : null;
}

export function createTurnRuntimeMetrics({ startedAt = Date.now() } = {}) {
  const originMs = Number.isFinite(startedAt) ? startedAt : Date.now();
  let firstOutputAt = null;
  let compactionCount = 0;
  let compactionTokensRemoved = 0;
  let subagentCount = 0;
  let subagentFailures = 0;
  let approvalCount = 0;
  let approvalRejects = 0;
  let approvalWaitMs = 0;
  let loopDetections = 0;
  let mergedUsage = null;
  const recentKeys = [];

  return {
    recordFirstOutput(at = Date.now()) {
      if (firstOutputAt === null && Number.isFinite(at)) firstOutputAt = at;
    },
    recordCompaction({ success = true, tokensRemoved } = {}) {
      if (!success) return;
      compactionCount += 1;
      const removed = safeInt(tokensRemoved);
      if (removed !== undefined) compactionTokensRemoved += removed;
    },
    recordSubagent(phase) {
      if (phase === 'started') subagentCount += 1;
      else if (phase === 'failed') subagentFailures += 1;
    },
    recordApproval(outcome, waitMs) {
      approvalCount += 1;
      if (outcome !== 'allowed-once' && outcome !== 'approve-once' && outcome !== 'approved') {
        approvalRejects += 1;
      }
      const ms = safeInt(waitMs, 86_400_000);
      if (ms !== undefined) approvalWaitMs += ms;
    },
    recordLoopCandidate(toolName, argsHash) {
      const name = safeToken(String(toolName || '').trim().toLowerCase(), 64);
      if (!name || argsHash === undefined || argsHash === null || argsHash === '') return false;
      const key = `${name}:${String(argsHash).slice(0, 64)}`;
      const prev = recentKeys.length > 0 ? recentKeys[recentKeys.length - 1] : '';
      let matches = 0;
      for (const item of recentKeys) if (item === key) matches += 1;
      recentKeys.push(key);
      if (recentKeys.length > LOOP_WINDOW_SIZE) recentKeys.shift();
      if (key === prev || matches >= 2) {
        loopDetections += 1;
        return true;
      }
      return false;
    },
    recordUsage(raw) {
      if (!raw || typeof raw !== 'object') return;
      mergedUsage = { ...(mergedUsage || {}), ...raw };
    },
    snapshot() {
      const tokenUsage = normalizeTokenUsage(mergedUsage);
      const ttftMs = firstOutputAt === null ? undefined : Math.max(0, Math.round(firstOutputAt - originMs));
      return {
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(tokenUsage ? { tokenUsage } : {}),
        ...(compactionCount > 0 ? { compactionCount } : {}),
        ...(compactionTokensRemoved > 0 ? { compactionTokensRemoved } : {}),
        ...(subagentCount > 0 ? { subagentCount } : {}),
        ...(subagentFailures > 0 ? { subagentFailures } : {}),
        ...(approvalCount > 0 ? { approvalCount } : {}),
        ...(approvalRejects > 0 ? { approvalRejects } : {}),
        ...(approvalWaitMs > 0 ? { approvalWaitMs } : {}),
        ...(loopDetections > 0 ? { loopDetections } : {}),
      };
    },
  };
}

function countRunawayLoops(runawaySnap) {
  if (!runawaySnap || typeof runawaySnap !== 'object') return 0;
  let count = 0;
  const alerts = Array.isArray(runawaySnap.alerts) ? runawaySnap.alerts : [];
  for (const alert of alerts) {
    if (typeof alert?.code === 'string' && /loop|non_converging/i.test(alert.code)) count += 1;
  }
  if (typeof runawaySnap.breach?.code === 'string' && /loop|non_converging/i.test(runawaySnap.breach.code) && count === 0) {
    count += 1;
  }
  return count;
}

export function enrichTurnTelemetry({
  baseTelemetry = {},
  result = null,
  rawTel = null,
  adapterType = '',
  adapterVersion = '',
  finishReason = 'completed',
  runawaySnap = null,
} = {}) {
  const tokenUsage = normalizeTokenUsage(rawTel?.tokenUsage || result?.tokenUsage || result?.copilotUsage);
  const compactionCount = safeInt(rawTel?.compactionCount ?? result?.nativeCompaction?.count);
  const compactionTokensRemoved = safeInt(rawTel?.compactionTokensRemoved ?? result?.nativeCompaction?.tokensRemoved);
  const subagentCount = safeInt(rawTel?.subagentCount);
  const subagentFailures = safeInt(rawTel?.subagentFailures);
  const approvalCount = safeInt(rawTel?.approvalCount);
  const approvalRejects = safeInt(rawTel?.approvalRejects);
  const approvalWaitMs = safeInt(rawTel?.approvalWaitMs, 86_400_000);
  const runnerLoops = safeInt(rawTel?.loopDetections) || 0;
  const guardLoops = countRunawayLoops(runawaySnap);
  const loopDetections = Math.max(runnerLoops, guardLoops);
  const normFinish = VALID_FINISH_REASONS.has(finishReason) ? finishReason : 'completed';
  const safeAdapterType = safeStr(adapterType, 40);
  const safeAdapterVersion = safeStr(adapterVersion, 40);

  return {
    ...baseTelemetry,
    ...(tokenUsage ? { tokenUsage } : {}),
    ...(compactionCount !== undefined ? { compactionCount } : {}),
    ...(compactionTokensRemoved !== undefined ? { compactionTokensRemoved } : {}),
    ...(subagentCount !== undefined ? { subagentCount } : {}),
    ...(subagentFailures !== undefined ? { subagentFailures } : {}),
    ...(approvalCount !== undefined ? { approvalCount } : {}),
    ...(approvalRejects !== undefined ? { approvalRejects } : {}),
    ...(approvalWaitMs !== undefined ? { approvalWaitMs } : {}),
    ...(loopDetections > 0 ? { loopDetections } : {}),
    finishReason: normFinish,
    ...(safeAdapterType ? { adapterType: safeAdapterType } : {}),
    ...(safeAdapterVersion ? { adapterVersion: safeAdapterVersion } : {}),
  };
}

function buildToolSummary(turnTelemetry = {}, toolTrace = null) {
  const breakdown = Array.isArray(turnTelemetry.toolBreakdown) ? turnTelemetry.toolBreakdown : [];
  const failureKinds = {};
  if (turnTelemetry.failureKinds && typeof turnTelemetry.failureKinds === 'object' && !Array.isArray(turnTelemetry.failureKinds)) {
    for (const [k, v] of Object.entries(turnTelemetry.failureKinds)) {
      const safeK = safeToken(k, 40);
      const safeV = safeInt(v);
      if (safeK && safeV !== undefined && safeV > 0) failureKinds[safeK] = safeV;
    }
  }
  const tools = breakdown
    .filter((row) => row && typeof row === 'object')
    .map((row) => {
      const name = safeToolIdentifier(row.tool || row.name || row.toolName) || 'tool';
      const calls = safeInt(row.calls) ?? 0;
      const failures = row.failures && typeof row.failures === 'object' && !Array.isArray(row.failures)
        ? Object.values(row.failures).reduce((sum, n) => sum + (safeInt(n) ?? 0), 0)
        : safeInt(row.failures) ?? 0;
      const totalMs = safeInt(row.latency?.totalMs ?? row.totalMs ?? row.durationMs, 86_400_000);
      const maxMs = safeInt(row.latency?.maxMs ?? row.maxMs, 86_400_000) ?? (calls === 1 ? totalMs : undefined);
      const avgMs = safeInt(row.avgMs, 86_400_000) ?? (totalMs !== undefined && calls > 0 ? Math.round(totalMs / calls) : null);
      return { name, calls, failures, ...(avgMs !== null ? { avgMs } : {}),
        ...(totalMs !== undefined ? { totalMs } : {}), ...(maxMs !== undefined ? { maxMs } : {}) };
    });

  return {
    calls: safeInt(turnTelemetry.toolCalls ?? toolTrace?.totalCount) ?? tools.reduce((sum, row) => sum + row.calls, 0),
    failures: safeInt(turnTelemetry.toolFailures) ?? tools.reduce((sum, row) => sum + row.failures, 0),
    failureKinds,
    loopDetections: safeInt(turnTelemetry.loopDetections) ?? 0,
    traceIncomplete: Boolean(toolTrace?.traceIncomplete || turnTelemetry.toolBreakdownTruncated),
    topTools: tools.slice(0, 10),
    breakdownMs: tools.reduce((sum, row) => row.totalMs === undefined ? sum : (sum ?? 0) + row.totalMs, null),
  };
}

export function buildTurnTelemetryPayload(ctx = {}) {
  const tel = ctx.turnTelemetry && typeof ctx.turnTelemetry === 'object' ? ctx.turnTelemetry : {};
  const finishReason = VALID_FINISH_REASONS.has(ctx.finishReason || tel.finishReason)
    ? (ctx.finishReason || tel.finishReason)
    : 'completed';
  const storageMode = VALID_STORAGE_MODES.has(ctx.storageMode) ? ctx.storageMode : 'cloud';
  const totalMs = safeMs(ctx.durationMs ?? tel.durationMs);
  const ttftMs = safeMs(tel.ttftMs);
  const prepareMs = safeMs(tel.prepareMs);
  const queueWaitMs = safeMs(ctx.queueWaitMs ?? tel.queueWaitMs);
  const approvalWaitMs = safeMs(tel.approvalWaitMs);
  const { breakdownMs, ...toolSummary } = buildToolSummary(tel, ctx.toolTrace);
  const toolWaitMs = safeMs(tel.toolWaitMs) ?? safeMs(breakdownMs);
  const generationMs = totalMs !== null && ttftMs !== null && totalMs >= ttftMs
    ? Math.max(0, totalMs - ttftMs - (toolWaitMs || 0) - (approvalWaitMs || 0))
    : null;

  return {
    traceId: safeStr(ctx.traceId || ctx.turnId, 128) || '',
    sessionId: safeStr(ctx.sessionId, 128) || '',
    turnId: safeStr(ctx.turnId, 128) || '',
    hostId: safeStr(ctx.hostId, 128) || '',
    adapterType: safeStr(ctx.adapterType || tel.adapterType, 40) || '',
    adapterVersion: safeStr(ctx.adapterVersion || tel.adapterVersion, 40) || '',
    storageMode,
    modelRequested: telemetryModelId(ctx.modelRequested || tel.requestedModel),
    modelObserved: telemetryModelId(ctx.modelObserved || tel.effectiveModel),
    reasoningEffort: safeStr(reportedReasoningEffort(tel) || tel.requestedEffort || ctx.reasoningEffort, 32),
    ...(tel.effortFallback === true ? { effortFallback: true } : {}),
    agentMode: safeStr(ctx.agentMode || tel.effectiveAgentMode || tel.requestedAgentMode, 40),
    finishReason,
    errorKind: safeToken(ctx.errorKind, 64),
    latencyBreakdown: {
      queueWaitMs,
      prepareMs,
      ttftMs,
      generationMs,
      toolWaitMs,
      approvalWaitMs,
      totalMs,
    },
    tokenUsage: normalizeTokenUsage(ctx.tokenUsage || tel.tokenUsage),
    contextFootprint: contextFootprint(tel.contextFootprint),
    toolSummary,
    compactionCount: safeInt(tel.compactionCount) ?? 0,
    compactionTokensRemoved: safeInt(tel.compactionTokensRemoved) ?? 0,
    subagentCount: safeInt(tel.subagentCount) ?? 0,
    subagentFailures: safeInt(tel.subagentFailures) ?? 0,
    approvalCount: safeInt(tel.approvalCount) ?? 0,
    approvalRejects: safeInt(tel.approvalRejects) ?? 0,
    recordedAt: safeStr(ctx.recordedAt, 40) || new Date().toISOString(),
  };
}

export async function postTurnTelemetryBeacon({
  apiBase,
  hostId,
  hostToken,
  fetchImpl = globalThis.fetch,
  payload,
  timeoutMs = DEFAULT_BEACON_TIMEOUT_MS,
} = {}) {
  const base = String(apiBase || '').trim().replace(/\/+$/, '');
  if (!base || typeof fetchImpl !== 'function' || !payload || typeof payload !== 'object') {
    return { ok: false, skipped: true };
  }
  const url = `${base}/api/telemetry/turn`;
  const headers = { 'Content-Type': 'application/json' };
  if (hostId) {
    headers['X-Hub-Host-Id'] = String(hostId);
    headers['x-host-id'] = String(hostId);
  }
  if (hostToken) {
    headers['X-Hub-Host-Token'] = String(hostToken);
    headers['x-host-token'] = String(hostToken);
    headers.Authorization = `Bearer ${hostToken}`;
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), Math.max(200, Number(timeoutMs) || DEFAULT_BEACON_TIMEOUT_MS)) : null;
  timer?.unref?.();
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      ...(controller ? { signal: controller.signal } : {}),
    });
    return { ok: Boolean(res && res.ok), status: res ? res.status : 0 };
  } catch {
    return { ok: false, status: 0 };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function emitTurnTelemetryBeacon(bridge, ctx) {
  if (!bridge || !bridge.hubUrl) return Promise.resolve({ ok: false, skipped: true });
  const payload = buildTurnTelemetryPayload({
    hostId: bridge.hostId,
    adapterType: bridge.adapterType,
    adapterVersion: bridge.version,
    ...ctx,
  });
  return postTurnTelemetryBeacon({
    apiBase: bridge.hubUrl,
    hostId: bridge.hostId,
    hostToken: bridge.hostToken,
    fetchImpl: bridge.fetchImpl,
    payload,
  });
}
