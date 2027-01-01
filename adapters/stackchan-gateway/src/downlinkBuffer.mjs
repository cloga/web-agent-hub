export function createDevicePacketSender(device, { encodeFrame, opusMsgType } = {}) {
  const useStackChanEnvelope = device?.usesStackChanFrames === true
    || (device?.usesStackChanFrames !== false && device?.protocolVersion !== 1);
  return (pkt) => {
    if (useStackChanEnvelope && typeof encodeFrame === 'function') {
      device.conn.sendBinary(encodeFrame(opusMsgType, pkt));
    } else {
      device.conn.sendBinary(pkt);
    }
    device.onFirstPlaybackPacket?.();
  };
}

export const DEFAULT_STREAM_PREBUFFER_MAX_WAIT_MS = 180;
export const DEFAULT_STREAM_REFILL_MAX_WAIT_MS = 180;

/**
 * Consume Opus frames from a live streaming encoder with true prebuffer accumulation
 * (on initial start after `onBeforeFirstPacket`) and post-underrun burst refill,
 * using a single in-flight iterator promise so timed-out waits never drop packets.
 */
export async function streamPrebufferedOpusPackets({
  encoder,
  pacer,
  prebufferFrames = 5,
  refillFrames = null,
  prebufferMaxWaitMs = DEFAULT_STREAM_PREBUFFER_MAX_WAIT_MS,
  refillMaxWaitMs = DEFAULT_STREAM_REFILL_MAX_WAIT_MS,
  pacing = true,
  signal = null,
  isStaleOrAborted = () => Boolean(signal?.aborted),
  onBeforeFirstPacket = null,
  onPacketSent = null,
  sendPacket,
  nowImpl = Date.now,
} = {}) {
  const safePrebuffer = Math.max(1, Math.min(20, Math.floor(Number(prebufferFrames) || 5)));
  const safeRefill = refillFrames != null && Number.isFinite(Number(refillFrames))
    ? Math.max(1, Math.min(safePrebuffer, Math.floor(Number(refillFrames))))
    : Math.max(1, Math.min(safePrebuffer, 4));
  const parsedPrebufWait = Number(prebufferMaxWaitMs);
  const safePrebufWaitMs = Number.isFinite(parsedPrebufWait) && parsedPrebufWait >= 0
    ? Math.min(2000, Math.floor(parsedPrebufWait))
    : DEFAULT_STREAM_PREBUFFER_MAX_WAIT_MS;
  const parsedRefillWait = Number(refillMaxWaitMs);
  const safeRefillWaitMs = Number.isFinite(parsedRefillWait) && parsedRefillWait >= 0
    ? Math.min(2000, Math.floor(parsedRefillWait))
    : DEFAULT_STREAM_REFILL_MAX_WAIT_MS;

  let sentPackets = 0;
  let beforeHookRan = false;

  if (!pacing) {
    for await (const opusPkt of encoder) {
      if (isStaleOrAborted()) break;
      if (!beforeHookRan) {
        beforeHookRan = true;
        if (typeof onBeforeFirstPacket === 'function') {
          const proceed = await onBeforeFirstPacket();
          if (proceed === false || isStaleOrAborted()) break;
        }
      }
      await pacer.paceNext(signal);
      if (isStaleOrAborted()) break;
      sendPacket(opusPkt);
      sentPackets += 1;
      onPacketSent?.({ sentPackets });
    }
    return { sentPackets, beforeHookRan };
  }

  const iter = encoder[Symbol.asyncIterator]();
  let pendingNext = null;
  let streamEnded = false;

  const pullNext = () => {
    if (!pendingNext) {
      pendingNext = iter.next();
      // Prevent unhandled rejection warnings if aborted or timed out before the next await consumes it.
      pendingNext.catch(() => {});
    }
    return pendingNext;
  };

  const takeNext = async (deadlineAt = null) => {
    if (streamEnded || isStaleOrAborted()) return { kind: 'stop' };
    const p = pullNext();
    if (deadlineAt === null && !signal) {
      const r = await p;
      if (pendingNext === p) pendingNext = null;
      if (r.done) { streamEnded = true; return { kind: 'done' }; }
      return { kind: 'value', value: r.value };
    }
    const remainingMs = deadlineAt !== null ? Math.max(0, deadlineAt - nowImpl()) : null;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        signal?.removeEventListener?.('abort', onAbort);
      };
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(outcome);
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onAbort = () => finish({ kind: 'aborted' });
      if (signal?.aborted) { finish({ kind: 'aborted' }); return; }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      if (remainingMs !== null) {
        timer = setTimeout(() => finish({ kind: 'timeout' }), remainingMs);
      }
      p.then(
        (r) => {
          if (settled) return;
          if (pendingNext === p) pendingNext = null;
          if (r.done) { streamEnded = true; finish({ kind: 'done' }); }
          else finish({ kind: 'value', value: r.value });
        },
        (err) => {
          if (settled) return;
          if (pendingNext === p) pendingNext = null;
          fail(err);
        },
      );
    });
  };

  const collectBurst = async (firstPkt, targetCount, maxWaitMs) => {
    const burst = [firstPkt];
    if (targetCount <= 1 || streamEnded || isStaleOrAborted()) return burst;
    const deadlineAt = maxWaitMs > 0 ? nowImpl() + maxWaitMs : nowImpl();
    while (burst.length < targetCount && !streamEnded && !isStaleOrAborted()) {
      const outcome = await takeNext(deadlineAt);
      if (outcome.kind === 'value') {
        burst.push(outcome.value);
      } else {
        break;
      }
    }
    return burst;
  };

  const emitBurst = async (burst) => {
    for (const pkt of burst) {
      if (isStaleOrAborted()) return false;
      await pacer.paceNext(signal);
      if (isStaleOrAborted()) return false;
      sendPacket(pkt);
      sentPackets += 1;
      onPacketSent?.({ sentPackets });
    }
    return true;
  };

  while (!streamEnded && !isStaleOrAborted()) {
    const next = await takeNext(null);
    if (next.kind !== 'value') break;
    const firstPkt = next.value;
    if (isStaleOrAborted()) break;
    if (!beforeHookRan) {
      beforeHookRan = true;
      if (typeof onBeforeFirstPacket === 'function') {
        const proceed = await onBeforeFirstPacket();
        if (proceed === false || isStaleOrAborted()) break;
      }
      const initialBurst = await collectBurst(firstPkt, safePrebuffer, safePrebufWaitMs);
      if (isStaleOrAborted()) break;
      if (!await emitBurst(initialBurst)) break;
      continue;
    }
    if (sentPackets > 0 && typeof pacer.isUnderrun === 'function' && pacer.isUnderrun()) {
      const refillBurst = await collectBurst(firstPkt, safeRefill, safeRefillWaitMs);
      if (isStaleOrAborted()) break;
      if (!await emitBurst(refillBurst)) break;
      continue;
    }
    if (!await emitBurst([firstPkt])) break;
  }

  return { sentPackets, beforeHookRan };
}
