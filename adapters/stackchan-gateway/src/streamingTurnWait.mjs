import { isRealToolExecutionEvent } from './spokenFilter.mjs';
import { finiteNonNeg } from './playbackPause.mjs';

export async function waitForVoiceTurnReply({ hubClient, sessionId, turnId, signal, speaker, onToolEvent, logger }) {
  let firstRawDeltaAt = null, observedToolCount = 0, deltaSub = null, failed = false;
  try {
    const activityLease = hubClient.createTurnLease?.();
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
