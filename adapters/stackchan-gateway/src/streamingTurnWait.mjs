import { isRealToolExecutionEvent } from './spokenFilter.mjs';

function finiteNonNeg(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

export function buildAgentTimingMetrics(msg, { firstRawDeltaAt, agentDispatchAt, replyReadyAt, observedToolCount }) {
  const rm = msg?.reasoningMeta;
  return {
    agentTtftMs: firstRawDeltaAt !== null
      ? Math.max(0, firstRawDeltaAt - agentDispatchAt)
      : (finiteNonNeg(rm?.ttftMs) ?? finiteNonNeg(msg?.turnTelemetry?.ttftMs)),
    agentTotalMs: Math.max(0, replyReadyAt - agentDispatchAt),
    toolCalls: finiteNonNeg(rm?.toolCalls)
      ?? finiteNonNeg(msg?.toolCallCount)
      ?? finiteNonNeg(msg?.turnTelemetry?.toolCalls)
      ?? finiteNonNeg(msg?.toolTrace?.totalCount)
      ?? (Array.isArray(msg?.toolEvents) && msg.toolEvents.length > 0 ? msg.toolEvents.length : null)
      ?? (observedToolCount > 0 ? observedToolCount : null),
    model: String(
      msg?.effectiveModel
      || rm?.responseEvidence?.model
      || rm?.configuredModel
      || msg?.turnTelemetry?.effectiveModel
      || msg?.model
      || '',
    ).trim(),
  };
}

export async function waitForVoiceTurnReply({ hubClient, sessionId, turnId, signal, speaker, onToolEvent, logger }) {
  let firstRawDeltaAt = null, observedToolCount = 0, deltaSub = null, failed = false;
  try {
    const activityLease = typeof hubClient.createTurnLease === 'function' ? hubClient.createTurnLease() : null;
    if (typeof hubClient.subscribeTurnDeltas === 'function') {
      deltaSub = await hubClient.subscribeTurnDeltas(sessionId, turnId, {
        onDelta: (ev) => {
          if (typeof ev?.delta === 'string' && ev.delta.trim().length > 0) {
            firstRawDeltaAt ??= Date.now();
            activityLease?.touch('delta');
          }
          speaker.pushDelta(ev);
        },
        onTool: (ev) => {
          activityLease?.touch('tool');
          if (!signal?.aborted && isRealToolExecutionEvent(ev)) {
            const count = finiteNonNeg(ev?.totalCount);
            if (count !== null) observedToolCount = Math.max(observedToolCount, count);
            else if (String(ev?.phase || '').trim().toLowerCase() === 'start') observedToolCount += 1;
            try { onToolEvent?.(ev); } catch { logger?.warn?.('[stackchan-gateway] Voice turn tool progress callback failed'); }
          }
          speaker.notifyTool(ev);
        },
        onActivity: () => { activityLease?.touch('state'); },
        signal,
      });
    }
    const reply = await hubClient.waitForTurnReply(sessionId, turnId, { signal, wakeSource: deltaSub, ...(activityLease ? { activityLease } : {}) });
    return { reply, firstRawDeltaAt, observedToolCount };
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    try {
      deltaSub?.close?.();
    } catch (err) {
      if (!failed) throw err;
      logger?.warn?.('[stackchan-gateway] Failed to close delta subscription after voice turn error');
    }
  }
}
