function finiteNonNeg(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined;
}

function boundedStr(value, max = 120) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

export function shouldEmitHostTurnTrace(env = process.env) {
  const flag = String(env.HUB_TURN_TRACE ?? '').trim().toLowerCase();
  if (flag === '0' || flag === 'false' || flag === 'off') return false;
  if (flag === '1' || flag === 'true' || flag === 'on') return true;
  return String(env.NODE_ENV || '').trim().toLowerCase() !== 'test' && !env.NODE_TEST_CONTEXT;
}

// Structured JSON turn lifecycle tracker shared by both DSH and Copilot adapters.
// Strictly metadata-only: never logs prompt text, assistant output, or secrets.
export function createTurnTraceTracker({
  turnId,
  sessionId,
  hostId,
  adapterType,
  version,
  requestedModel,
  dispatchedAt,
  startedAt = Date.now(),
  transport,
  logger,
  env = process.env,
  now = () => Date.now(),
  forceEmit = false,
} = {}) {
  const enabled = forceEmit || shouldEmitHostTurnTrace(env);
  let firstDeltaAt = null;
  let deltaCount = 0;
  let deltaChars = 0;
  let finished = false;

  const base = {
    schema: 'turn-trace.v1',
    source: 'adapter',
    ...(boundedStr(turnId, 128) ? { turnId: boundedStr(turnId, 128) } : {}),
    ...(boundedStr(sessionId, 128) ? { sessionId: boundedStr(sessionId, 128) } : {}),
    ...(boundedStr(hostId, 128) ? { hostId: boundedStr(hostId, 128) } : {}),
    ...(boundedStr(adapterType, 40) ? { adapterType: boundedStr(adapterType, 40) } : {}),
    ...(boundedStr(version, 40) ? { version: boundedStr(version, 40) } : {}),
    ...(boundedStr(requestedModel, 80) ? { requestedModel: boundedStr(requestedModel, 80) } : {}),
    ...(boundedStr(transport, 40) ? { transport: boundedStr(transport, 40) } : {}),
  };

  const emit = (phase, extra = {}) => {
    const tsMs = now();
    const record = {
      ...base,
      ts: new Date(tsMs).toISOString(),
      phase,
      ...extra,
    };
    if (!enabled) return record;
    const line = `[turn-trace] ${JSON.stringify(record)}`;
    try {
      if (typeof logger === 'function') logger(line);
      else if (logger && typeof logger.info === 'function') logger.info(line);
      else if (logger && typeof logger.log === 'function') logger.log(line);
      else console.log(line);
    } catch {}
    return record;
  };

  const dispatchedMs = typeof dispatchedAt === 'number'
    ? dispatchedAt
    : (typeof dispatchedAt === 'string' ? Date.parse(dispatchedAt) : NaN);
  const ingressToHostMs = Number.isFinite(dispatchedMs) ? Math.max(0, Math.round(startedAt - dispatchedMs)) : undefined;
  emit('host.received', ingressToHostMs !== undefined ? { ingressToHostMs } : {});

  return {
    getTtftMs() {
      return firstDeltaAt === null ? null : Math.max(0, Math.round(firstDeltaAt - startedAt));
    },
    recordDelta(chars = 0) {
      const len = Number.isFinite(Number(chars)) && Number(chars) > 0 ? Math.round(Number(chars)) : 0;
      deltaCount += 1;
      deltaChars += len;
      if (firstDeltaAt === null && len > 0) {
        firstDeltaAt = now();
        return emit('host.first_delta', { ttftMs: Math.max(0, Math.round(firstDeltaAt - startedAt)) });
      }
      return null;
    },
    finish(fields = {}) {
      if (finished) return null;
      finished = true;
      const status = boundedStr(fields.status, 32) || 'completed';
      const phase = status === 'failed' ? 'host.failed' : 'host.completed';
      const ttftMs = firstDeltaAt === null ? undefined : Math.max(0, Math.round(firstDeltaAt - startedAt));
      const extra = {
        status,
        deltaCount,
        deltaChars,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(finiteNonNeg(fields.durationMs) !== undefined ? { durationMs: finiteNonNeg(fields.durationMs) } : {}),
        ...(finiteNonNeg(fields.persistMs) !== undefined ? { persistMs: finiteNonNeg(fields.persistMs) } : {}),
        ...(finiteNonNeg(fields.outputLength) !== undefined ? { outputLength: finiteNonNeg(fields.outputLength) } : {}),
        ...(finiteNonNeg(fields.toolCalls) !== undefined ? { toolCalls: finiteNonNeg(fields.toolCalls) } : {}),
        ...(finiteNonNeg(fields.toolFailures) !== undefined ? { toolFailures: finiteNonNeg(fields.toolFailures) } : {}),
        ...(boundedStr(fields.effectiveModel, 80) ? { effectiveModel: boundedStr(fields.effectiveModel, 80) } : {}),
        ...(typeof fields.modelConfirmed === 'boolean' ? { modelConfirmed: fields.modelConfirmed } : {}),
        ...(fields.effortFallback === true ? { effortFallback: true } : {}),
        ...(fields.agentModeFallback === true ? { agentModeFallback: true } : {}),
        ...(boundedStr(fields.failurePhase, 32) ? { failurePhase: boundedStr(fields.failurePhase, 32) } : {}),
        ...(typeof fields.timedOut === 'boolean' ? { timedOut: fields.timedOut } : {}),
        ...(typeof fields.zeroSideEffect === 'boolean' ? { zeroSideEffect: fields.zeroSideEffect } : {}),
        ...(boundedStr(fields.errorCode, 64) ? { errorCode: boundedStr(fields.errorCode, 64) } : {}),
      };
      return emit(phase, extra);
    },
  };
}
