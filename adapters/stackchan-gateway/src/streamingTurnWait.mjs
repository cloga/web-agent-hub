import { isRealToolExecutionEvent } from './spokenFilter.mjs';
import { observeTool, voiceToolMetrics } from './toolTiming.mjs';

function finiteNonNeg(value) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

export function buildAgentTimingMetrics(msg, { firstRawDeltaAt, agentDispatchAt, replyReadyAt, observedToolCount, observedTools, handoffReason }) {
  const rm = msg?.reasoningMeta;
  return {
    agentTtftMs: firstRawDeltaAt !== null
      ? Math.max(0, firstRawDeltaAt - agentDispatchAt)
      : (finiteNonNeg(rm?.ttftMs) ?? finiteNonNeg(msg?.turnTelemetry?.ttftMs)),
    agentTotalMs: Math.max(0, replyReadyAt - agentDispatchAt),
    ...(handoffReason ? { handoffReason } : {}),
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
  // The activity lease can keep extending. These deadlines own only the local HTTP wait.
  const result = voiceBgHandoffMs > 0 ? Promise.withResolvers() : null;
  const poll = result ? new AbortController() : null;
  const pollSignal = poll && signal ? AbortSignal.any([signal, poll.signal]) : poll?.signal ?? signal;
  let toolRunning = false, terminal = false;
  let handoffReason;
  const deadline = agentDispatchAt + voiceBgHandoffMs;
  const noDeltaHandoffMs = Math.max(voiceBgHandoffMs + 20_000, 45_000);
  function checkHandoff(silentDeadline = false) {
    if (!result || terminal || pollSignal.aborted || Date.now() < deadline) return;
    const heavy = observedToolCount >= 2 || (observedToolCount >= 1 && toolRunning);
    if (!heavy && !silentDeadline) return;
    if (speaker.hasSentReplyAudio?.() || speaker.hasStartedReply?.()) return;
    handoffReason = heavy ? 'heavy_tools' : 'timeout';
    result.resolve({ status: 'background_handoff', content: '', message: null });
    poll.abort();
  }
  const timer = result ? setTimeout(checkHandoff, Math.max(0, deadline - Date.now())) : null;
  const noDeltaTimer = result ? setTimeout(() => checkHandoff(true), Math.max(0, agentDispatchAt + noDeltaHandoffMs - Date.now())) : null;
  try {
    const activityLease = typeof hubClient.createTurnLease === 'function' ? hubClient.createTurnLease() : null;
    if (typeof hubClient.subscribeTurnDeltas === 'function') {
      deltaSub = await hubClient.subscribeTurnDeltas(sessionId, turnId, {
        onDelta: (ev) => {
          if (pollSignal?.aborted) return;
          if (typeof ev?.delta === 'string' && ev.delta.trim().length > 0) {
            if (firstRawDeltaAt === null) {
              firstRawDeltaAt = Date.now();
              onFirstReplyDelta?.();
            }
            activityLease?.touch('delta');
          }
          speaker.pushDelta(ev);
        },
        onTool: (ev, reportedActiveCount = ev?.activeCount) => {
          if (pollSignal?.aborted) return;
          activityLease?.touch('tool');
          if (isRealToolExecutionEvent(ev)) {
            const prior = steps.get(ev.ordinal || ev.id);
            if (prior && Number.isInteger(ev.revision) && prior.revision >= ev.revision) return;
            observeTool(steps, ev);
            const total = finiteNonNeg(ev.totalCount);
            const start = String(ev.phase || '').trim().toLowerCase() === 'start';
            if (total) observedToolCount = Math.max(observedToolCount, total);
            else if (ev.ordinal || ev.id) observedToolCount = Math.max(observedToolCount, steps.size);
            else if (start) observedToolCount += 1;
            const active = finiteNonNeg(reportedActiveCount);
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
    const wait = async () => hubClient.waitForTurnReply(sessionId, turnId, {
      signal: pollSignal, wakeSource: deltaSub, ...(activityLease ? { activityLease } : {}),
    });
    // The subscription can hand off synchronously. Otherwise handle both outcomes
    // immediately, even if abort rejects a request after the foreground has left.
    if (result && !poll.signal.aborted) wait().then(result.resolve, result.reject);
    const reply = await (result ? result.promise : wait());
    return { reply, firstRawDeltaAt, observedToolCount, observedTools: [...steps.values()], handoffReason };
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    terminal = true;
    clearTimeout(timer);
    clearTimeout(noDeltaTimer);
    try {
      await deltaSub?.close?.();
    } catch (err) {
      if (!failed && !poll?.signal.aborted) throw err;
      logger?.warn?.('[stackchan-gateway] Failed to close voice turn delta subscription');
    }
  }
}
