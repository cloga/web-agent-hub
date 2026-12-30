export const DEFAULT_HIGH_WATER_BYTES = 8 * 1024 * 1024;
export const DEFAULT_LOW_WATER_BYTES = 1 * 1024 * 1024;
export const DEFAULT_STALL_TIMEOUT_MS = 60_000;
const MIN_TICK_MS = 10;
const MAX_TICK_MS = 1_000;

function readPositiveInt(value, fallback, min = 1) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.floor(n);
}

export function resolveFlowControlOptions(env = process.env, overrides = {}) {
  const highWaterBytes = readPositiveInt(
    overrides.highWaterBytes ?? env?.STACKCHAN_HIGH_WATER_BYTES,
    DEFAULT_HIGH_WATER_BYTES,
    64,
  );
  const rawLow = readPositiveInt(
    overrides.lowWaterBytes ?? env?.STACKCHAN_LOW_WATER_BYTES,
    Math.min(DEFAULT_LOW_WATER_BYTES, Math.max(16, Math.floor(highWaterBytes / 4))),
    1,
  );
  const lowWaterBytes = Math.min(rawLow, Math.max(1, highWaterBytes - 1));
  const envStallSec = Number(env?.STACKCHAN_STALL_TIMEOUT_S);
  const envStallMs = Number.isFinite(envStallSec) && envStallSec > 0 ? Math.floor(envStallSec * 1000) : undefined;
  const stallTimeoutMs = readPositiveInt(
    overrides.stallTimeoutMs ?? envStallMs,
    DEFAULT_STALL_TIMEOUT_MS,
    20,
  );
  const defaultTick = Math.max(MIN_TICK_MS, Math.min(MAX_TICK_MS, Math.floor(stallTimeoutMs / 4)));
  const tickMs = readPositiveInt(overrides.tickMs, defaultTick, MIN_TICK_MS);
  return { highWaterBytes, lowWaterBytes, stallTimeoutMs, tickMs };
}

function getBufferedBytes(socket) {
  const n = Number(socket?.writableLength);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function createSocketBackpressureGuard(socket, options = {}) {
  const { highWaterBytes, lowWaterBytes, stallTimeoutMs, tickMs } = resolveFlowControlOptions(process.env, options);
  const onStall = typeof options.onStall === 'function' ? options.onStall : null;
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;

  let backpressured = false;
  let stalledSince = 0;
  let lastProgressAt = 0;
  let lastObservedBuffered = 0;
  let timer = null;
  let cleaned = false;
  const stats = {
    pauses: 0,
    resumes: 0,
    stallCutoffs: 0,
    droppedFrames: 0,
    maxBufferedBytes: 0,
  };

  const stopTimer = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const enterBackpressure = (buffered) => {
    const now = Date.now();
    if (!backpressured) {
      backpressured = true;
      stalledSince = now;
      lastProgressAt = now;
      lastObservedBuffered = buffered;
      stats.pauses += 1;
      try { onEvent?.({ type: 'pause', bufferedBytes: buffered }); } catch {}
    }
    if (!timer && !cleaned) {
      timer = setInterval(checkHealth, tickMs);
      timer.unref?.();
    }
  };

  const exitBackpressure = (buffered) => {
    if (!backpressured) return;
    backpressured = false;
    stalledSince = 0;
    lastProgressAt = 0;
    lastObservedBuffered = buffered;
    stats.resumes += 1;
    stopTimer();
    try { onEvent?.({ type: 'resume', bufferedBytes: buffered }); } catch {}
  };

  function checkHealth() {
    if (cleaned || !socket || socket.destroyed) {
      cleanup();
      return;
    }
    const buffered = getBufferedBytes(socket);
    if (buffered > stats.maxBufferedBytes) stats.maxBufferedBytes = buffered;
    if (!backpressured) {
      if (buffered >= highWaterBytes) enterBackpressure(buffered);
      return;
    }
    if (buffered <= lowWaterBytes) {
      exitBackpressure(buffered);
      return;
    }
    const now = Date.now();
    if (buffered < lastObservedBuffered) {
      lastObservedBuffered = buffered;
      lastProgressAt = now;
      return;
    }
    lastObservedBuffered = buffered;
    if (now - lastProgressAt >= stallTimeoutMs) {
      stats.stallCutoffs += 1;
      const stalledMs = now - (stalledSince || lastProgressAt);
      const info = { type: 'stall_cutoff', bufferedBytes: buffered, stalledMs };
      cleanup();
      try { onEvent?.(info); } catch {}
      try { onStall?.(info); } catch {}
    }
  }

  function onDrain() {
    if (cleaned) return;
    const buffered = getBufferedBytes(socket);
    if (buffered <= lowWaterBytes) exitBackpressure(buffered);
    else {
      lastObservedBuffered = buffered;
      lastProgressAt = Date.now();
    }
  }

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    stopTimer();
    if (socket && typeof socket.off === 'function') {
      socket.off('drain', onDrain);
      socket.off('close', cleanup);
    } else if (socket && typeof socket.removeListener === 'function') {
      socket.removeListener('drain', onDrain);
      socket.removeListener('close', cleanup);
    }
  }

  if (socket && typeof socket.on === 'function') {
    socket.on('drain', onDrain);
    socket.on('close', cleanup);
  }

  function canWrite(nextBytes = 0) {
    if (cleaned || !socket || socket.destroyed || socket.writable === false) return false;
    const buffered = getBufferedBytes(socket);
    if (buffered > stats.maxBufferedBytes) stats.maxBufferedBytes = buffered;
    if (buffered >= highWaterBytes) {
      enterBackpressure(buffered);
      stats.droppedFrames += 1;
      return false;
    }
    if (backpressured) {
      if (buffered <= lowWaterBytes) {
        exitBackpressure(buffered);
      } else {
        stats.droppedFrames += 1;
        return false;
      }
    }
    return true;
  }

  function noteWrite() {
    if (cleaned || !socket || socket.destroyed) return;
    const buffered = getBufferedBytes(socket);
    if (buffered > stats.maxBufferedBytes) stats.maxBufferedBytes = buffered;
    if (buffered >= highWaterBytes) enterBackpressure(buffered);
  }

  return {
    canWrite,
    noteWrite,
    cleanup,
    isBackpressured: () => backpressured,
    getStats: () => ({ ...stats, backpressured, bufferedBytes: getBufferedBytes(socket) }),
  };
}

export function attachBidirectionalFlowControl(socketA, socketB, options = {}) {
  const cfg = resolveFlowControlOptions(process.env, options);
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
  const onActivity = typeof options.onActivity === 'function' ? options.onActivity : null;

  let cleaned = false;
  const stats = {
    pauses: 0,
    resumes: 0,
    stallCutoffs: 0,
    bytesAtoB: 0,
    bytesBtoA: 0,
  };

  const directions = [
    { name: 'a->b', src: socketA, dst: socketB, paused: false, draining: false, stalledSince: 0, lastProgressAt: 0, lastBuffered: 0 },
    { name: 'b->a', src: socketB, dst: socketA, paused: false, draining: false, stalledSince: 0, lastProgressAt: 0, lastBuffered: 0 },
  ];
  const closedSockets = { a: false, b: false };

  let timer = null;
  const stopTimer = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const ensureTimer = () => {
    if (!timer && !cleaned) {
      timer = setInterval(tick, cfg.tickMs);
      timer.unref?.();
    }
  };

  const hasPendingOutbound = (sock) => Boolean(
    sock && !sock.destroyed && getBufferedBytes(sock) > 0 && sock.writableFinished !== true,
  );

  const destroyBoth = () => {
    const swallow = () => {};
    const guardA = socketA && typeof socketA.on === 'function';
    const guardB = socketB && typeof socketB.on === 'function';
    if (guardA) socketA.on('error', swallow);
    if (guardB) socketB.on('error', swallow);
    try {
      try { if (socketA && !socketA.destroyed) socketA.destroy(); } catch {}
      try { if (socketB && !socketB.destroyed) socketB.destroy(); } catch {}
    } finally {
      queueMicrotask(() => {
        if (guardA) (socketA.off || socketA.removeListener)?.call(socketA, 'error', swallow);
        if (guardB) (socketB.off || socketB.removeListener)?.call(socketB, 'error', swallow);
      });
    }
  };

  const pauseDir = (dir, buffered) => {
    if (dir.paused || cleaned) return;
    dir.paused = true;
    const now = Date.now();
    dir.stalledSince = now;
    dir.lastProgressAt = now;
    dir.lastBuffered = buffered;
    stats.pauses += 1;
    try { dir.src.pause?.(); } catch {}
    ensureTimer();
    try { onEvent?.({ type: 'pause', direction: dir.name, bufferedBytes: buffered }); } catch {}
  };

  const resumeDir = (dir, buffered) => {
    if (!dir.paused || cleaned) return;
    const now = Date.now();
    dir.paused = false;
    dir.lastBuffered = buffered;
    if (dir.draining && (buffered === 0 || dir.dst.writableFinished === true)) {
      dir.draining = false;
    }
    if (dir.draining) {
      if (!dir.stalledSince) dir.stalledSince = now;
      dir.lastProgressAt = now;
    } else {
      dir.stalledSince = 0;
      dir.lastProgressAt = 0;
    }
    stats.resumes += 1;
    try { if (!dir.src.destroyed) dir.src.resume?.(); } catch {}
    if (!directions.some((d) => d.paused || d.draining)) stopTimer();
    try { onEvent?.({ type: 'resume', direction: dir.name, bufferedBytes: buffered }); } catch {}
  };

  function tick() {
    if (cleaned) return;
    const now = Date.now();
    for (const dir of directions) {
      if (!dir.paused && !dir.draining) continue;
      if (dir.dst.destroyed) {
        cleanup();
        return;
      }
      const buffered = getBufferedBytes(dir.dst);
      if (dir.paused && buffered <= cfg.lowWaterBytes) {
        resumeDir(dir, buffered);
        continue;
      }
      if (dir.draining && (buffered === 0 || dir.dst.writableFinished === true)) {
        dir.draining = false;
        dir.stalledSince = 0;
        dir.lastProgressAt = 0;
        if (!directions.some((d) => d.paused || d.draining)) stopTimer();
        continue;
      }
      if (buffered < dir.lastBuffered) {
        dir.lastBuffered = buffered;
        dir.lastProgressAt = now;
        continue;
      }
      dir.lastBuffered = buffered;
      if (dir.lastProgressAt > 0 && now - dir.lastProgressAt >= cfg.stallTimeoutMs) {
        stats.stallCutoffs += 1;
        const stalledMs = now - (dir.stalledSince || dir.lastProgressAt);
        const info = { type: 'stall_cutoff', direction: dir.name, bufferedBytes: buffered, stalledMs };
        cleanup();
        destroyBoth();
        try { onEvent?.(info); } catch {}
        return;
      }
    }
  }

  const listeners = [];
  const bind = (emitter, event, fn) => {
    if (!emitter || typeof emitter.on !== 'function') return;
    emitter.on(event, fn);
    listeners.push([emitter, event, fn]);
  };

  for (const dir of directions) {
    bind(dir.src, 'data', (chunk) => {
      if (cleaned || dir.dst.destroyed || dir.dst.writable === false) return;
      try { onActivity?.(); } catch {}
      const len = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
      if (dir.name === 'a->b') stats.bytesAtoB += len;
      else stats.bytesBtoA += len;
      try {
        dir.dst.write(chunk);
      } catch {
        cleanup();
        destroyBoth();
        return;
      }
      const buffered = getBufferedBytes(dir.dst);
      if (buffered >= cfg.highWaterBytes) {
        pauseDir(dir, buffered);
      }
    });

    bind(dir.dst, 'drain', () => {
      if (cleaned) return;
      const buffered = getBufferedBytes(dir.dst);
      if (dir.paused && buffered <= cfg.lowWaterBytes) {
        resumeDir(dir, buffered);
      } else if (dir.paused || dir.draining) {
        dir.lastBuffered = buffered;
        dir.lastProgressAt = Date.now();
      }
    });

    bind(dir.src, 'end', () => {
      if (cleaned || dir.dst.destroyed) return;
      if (hasPendingOutbound(dir.dst)) {
        const now = Date.now();
        dir.draining = true;
        if (!dir.stalledSince) dir.stalledSince = now;
        dir.lastProgressAt = now;
        dir.lastBuffered = getBufferedBytes(dir.dst);
        ensureTimer();
      }
      try { if (!dir.dst.writableEnded) dir.dst.end?.(); } catch {}
    });
  }

  const onError = () => {
    cleanup();
    destroyBoth();
  };

  const handleClose = (which, peer, dirToPeer) => (hadError) => {
    closedSockets[which] = true;
    if (cleaned) return;
    if (hadError) {
      cleanup();
      destroyBoth();
      return;
    }
    if (closedSockets.a && closedSockets.b) {
      cleanup();
      return;
    }
    if (hasPendingOutbound(peer)) {
      const now = Date.now();
      dirToPeer.draining = true;
      if (!dirToPeer.stalledSince) dirToPeer.stalledSince = now;
      dirToPeer.lastProgressAt = now;
      dirToPeer.lastBuffered = getBufferedBytes(peer);
      ensureTimer();
      try { if (!peer.writableEnded) peer.end?.(); } catch {}
      return;
    }
    cleanup();
    try { if (peer && !peer.destroyed) peer.end?.(); } catch {}
  };

  bind(socketA, 'close', handleClose('a', socketB, directions[0]));
  bind(socketB, 'close', handleClose('b', socketA, directions[1]));
  bind(socketA, 'error', onError);
  bind(socketB, 'error', onError);

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    stopTimer();
    for (const [emitter, event, fn] of listeners) {
      if (typeof emitter.off === 'function') emitter.off(event, fn);
      else if (typeof emitter.removeListener === 'function') emitter.removeListener(event, fn);
    }
    listeners.length = 0;
  }

  return {
    cleanup,
    getStats: () => ({ ...stats }),
  };
}
