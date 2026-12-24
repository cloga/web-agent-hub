'use strict';

function finiteNonNeg(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined;
}

function boundedStr(value, max = 120) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

function extractTurnTelemetrySummary(turnTelemetry) {
  if (!turnTelemetry || typeof turnTelemetry !== 'object') return {};
  const out = {};
  const ttftMs = finiteNonNeg(turnTelemetry.ttftMs);
  if (ttftMs !== undefined) out.ttftMs = ttftMs;
  const persistMs = finiteNonNeg(turnTelemetry.persistMs);
  if (persistMs !== undefined) out.persistMs = persistMs;
  const queueWaitMs = finiteNonNeg(turnTelemetry.queueWaitMs);
  if (queueWaitMs !== undefined) out.queueWaitMs = queueWaitMs;
  const sessionOpenMs = finiteNonNeg(turnTelemetry.sessionOpenMs);
  if (sessionOpenMs !== undefined) out.sessionOpenMs = sessionOpenMs;
  const toolCalls = finiteNonNeg(turnTelemetry.toolCalls);
  if (toolCalls !== undefined) out.toolCalls = toolCalls;
  const toolFailures = finiteNonNeg(turnTelemetry.toolFailures);
  if (toolFailures !== undefined) out.toolFailures = toolFailures;
  if (turnTelemetry.effortFallback === true) out.effortFallback = true;
  if (turnTelemetry.agentModeFallback === true) out.agentModeFallback = true;
  const turnProfile = boundedStr(turnTelemetry.turnProfile, 60);
  if (turnProfile) out.turnProfile = turnProfile;
  const stepStats = turnTelemetry.stepStats || turnTelemetry.runaway?.stats;
  if (stepStats && typeof stepStats === 'object') {
    for (const key of ['subagentCount', 'totalSubagentSteps', 'maxSubagentSteps', 'leaseRenewals', 'nonConvergingStreaks']) {
      const val = finiteNonNeg(stepStats[key]);
      if (val !== undefined) out[key] = val;
    }
  }
  return out;
}

// Builds a strictly metadata-only structured trace record (never includes prompts, replies, or secrets).
function buildTurnTraceRecord(phase, fields = {}, now = new Date()) {
  const record = {
    schema: 'turn-trace.v1',
    ts: (now instanceof Date ? now : new Date(now)).toISOString(),
    source: 'api',
    phase: boundedStr(phase, 40) || 'unknown',
  };
  const turnId = boundedStr(fields.turnId, 128);
  if (turnId) record.turnId = turnId;
  const sessionId = boundedStr(fields.sessionId, 128);
  if (sessionId) record.sessionId = sessionId;
  const hostId = boundedStr(fields.hostId, 128);
  if (hostId) record.hostId = hostId;
  const transport = boundedStr(fields.transport, 40);
  if (transport) record.transport = transport;
  const status = boundedStr(fields.status, 32);
  if (status) record.status = status;
  const requestedModel = boundedStr(fields.requestedModel, 80);
  if (requestedModel) record.requestedModel = requestedModel;
  const effectiveModel = boundedStr(fields.effectiveModel, 80);
  if (effectiveModel) record.effectiveModel = effectiveModel;
  if (typeof fields.modelConfirmed === 'boolean') record.modelConfirmed = fields.modelConfirmed;
  const failurePhase = boundedStr(fields.failurePhase, 32);
  if (failurePhase) record.failurePhase = failurePhase;
  if (typeof fields.timedOut === 'boolean') record.timedOut = fields.timedOut;
  const durationMs = finiteNonNeg(fields.durationMs);
  if (durationMs !== undefined) record.durationMs = durationMs;
  const summary = extractTurnTelemetrySummary(fields.turnTelemetry || fields);
  return { ...record, ...summary };
}

function shouldEmitTurnTrace(env = process.env) {
  const flag = String(env.HUB_TURN_TRACE ?? '').trim().toLowerCase();
  if (flag === '0' || flag === 'false' || flag === 'off') return false;
  if (flag === '1' || flag === 'true' || flag === 'on') return true;
  return String(env.NODE_ENV || '').trim().toLowerCase() !== 'test' && !env.NODE_TEST_CONTEXT;
}

function emitTurnTrace(phase, fields = {}, { logger, env = process.env, now, forceEmit = false } = {}) {
  const record = buildTurnTraceRecord(phase, fields, now);
  if (!forceEmit && !shouldEmitTurnTrace(env)) return record;
  const line = `[turn-trace] ${JSON.stringify(record)}`;
  try {
    if (typeof logger === 'function') logger(line);
    else if (logger && typeof logger.info === 'function') logger.info(line);
    else if (logger && typeof logger.log === 'function') logger.log(line);
    else console.log(line);
  } catch {}
  return record;
}

function emitPersistedTurnTrace({ body, entry, sessionId, hostId, durationMs, failurePhase, logger, env } = {}) {
  if (!body?.turnId) return null;
  const phase = entry?.status === 'failed' ? 'failed' : 'persisted';
  return emitTurnTrace(phase, {
    turnId: body.turnId,
    sessionId,
    hostId,
    status: entry?.status || body.status || 'completed',
    durationMs,
    failurePhase,
    timedOut: body.timedOut,
    requestedModel: body.requestedModel,
    effectiveModel: body.effectiveModel,
    modelConfirmed: body.modelConfirmed,
    turnTelemetry: body.turnTelemetry,
  }, { logger, env });
}

module.exports = {
  buildTurnTraceRecord,
  emitTurnTrace,
  emitPersistedTurnTrace,
  extractTurnTelemetrySummary,
  shouldEmitTurnTrace,
};
