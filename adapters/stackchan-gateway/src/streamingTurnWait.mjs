import { isRealToolExecutionEvent } from './spokenFilter.mjs';
import { observeTool, voiceToolMetrics } from './toolTiming.mjs';

function finiteNonNeg(value) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

export function buildAgentTimingMetrics(msg, { firstRawDeltaAt, agentDispatchAt, replyReadyAt, observedToolCount, observedTools }) {
  const rm = msg?.reasoningMeta;
  return {
    agentTtftMs: firstRawDeltaAt !== null
      ? Math.max(0, firstRawDeltaAt - agentDispatchAt)
      : (finiteNonNeg(rm?.ttftMs) ?? finiteNonNeg(msg?.turnTelemetry?.ttftMs)),
    agentTotalMs: Math.max(0, replyReadyAt - agentDispatchAt),
    ...voiceToolMetrics(msg, { toolCalls: observedToolCount || null, toolBreakdown: observedTools }),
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

export async function waitForVoiceTurnReply({
  hubClient, sessionId, turnId, signal, speaker, onFirstReplyDelta, onToolEvent, logger,
  agentDispatchAt = Date.now(), voiceBgHandoffMs = 0,
}) {
  let firstRawDeltaAt = null, observedToolCount = 0, deltaSub = null, failed = false;
  const steps = new Map();
  // The activity lease can keep extending. This separate deadline owns only the local HTTP wait.
  const handoff = voiceBgHandoffMs > 0 ? Promise.withResolvers() : null;
  const poll = handoff ? new AbortController() : null;
  const pollSignal = poll && signal ? AbortSignal.any([signal, poll.signal]) : poll?.signal ?? signal;
  let toolRunning = false, terminal = false;
  const deadline = agentDispatchAt + voiceBgHandoffMs;
  function checkHandoff() {
    if (!handoff || terminal || pollSignal.aborted || Date.now() < deadline) return;
    const heavy = observedToolCount >= 3 || (observedToolCount >= 2 && toolRunning);
    if (!heavy) return;
    if (speaker.hasSentReplyAudio?.() || speaker.hasStartedReply?.()) return;
    handoff.resolve({ status: 'background_handoff', content: '', message: null });
  }
  const timer = handoff ? setTimeout(checkHandoff, Math.max(0, deadline - Date.now())) : null;
  try {
    const activityLease = typeof hubClient.createTurnLease === 'function' ? hubClient.createTurnLease() : null;
    if (typeof hubClient.subscribeTurnDeltas === 'function') {
      deltaSub = await hubClient.subscribeTurnDeltas(sessionId, turnId, {
        onDelta: (ev) => {
          if (typeof ev?.delta === 'string' && ev.delta.trim().length > 0) {
            if (firstRawDeltaAt === null) {
              firstRawDeltaAt = Date.now();
              onFirstReplyDelta?.();
            }
            activityLease?.touch('delta');
          }
          speaker.pushDelta(ev);
        },
        onTool: (ev) => {
          activityLease?.touch('tool');
          if (!signal?.aborted && isRealToolExecutionEvent(ev)) {
            observeTool(steps, ev);
            const total = finiteNonNeg(ev.totalCount);
            const start = String(ev.phase || '').trim().toLowerCase() === 'start';
            if (total) observedToolCount = Math.max(observedToolCount, total);
            else if (ev.ordinal || ev.id) observedToolCount = Math.max(observedToolCount, steps.size);
            else if (start) observedToolCount += 1;
            const active = finiteNonNeg(ev.activeCount);
            toolRunning = active !== null ? active > 0 : start || [...steps.values()].some((step) => step.running);
            try { onToolEvent?.(ev); } catch { logger?.warn?.('[stackchan-gateway] Voice turn tool progress callback failed'); }
          }
          speaker.notifyTool(ev);
          checkHandoff();
        },
        onTerminalHint: ({ type }) => {
          if (type === 'turn.done' || type === 'turn.error' || type === 'turn.state') terminal = true;
        },
        onActivity: () => { activityLease?.touch('state'); },
        signal,
      });
    }
    const waiting = hubClient.waitForTurnReply(sessionId, turnId, { signal: pollSignal, wakeSource: deltaSub, ...(activityLease ? { activityLease } : {}) });
    const reply = await (handoff ? Promise.race([waiting, handoff.promise]) : waiting);
    if (reply.status === 'background_handoff') poll?.abort();
    return { reply, firstRawDeltaAt, observedToolCount, observedTools: [...steps.values()] };
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    clearTimeout(timer);
    try {
      deltaSub?.close?.();
    } catch (err) {
      if (!failed) throw err;
      logger?.warn?.('[stackchan-gateway] Failed to close delta subscription after voice turn error');
    }
  }
}
