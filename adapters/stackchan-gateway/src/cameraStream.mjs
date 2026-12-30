/**
 * On-demand MJPEG camera stream hub for StackChan Companion Stage (/stage).
 *
 * Serves authenticated `multipart/x-mixed-replace` streams and latest JPEG snapshots,
 * drops frames on backpressured subscribers so slow clients cannot exhaust RAM,
 * and automatically starts/renews/stops firmware camera streaming based on live viewers.
 */

export const MJPEG_BOUNDARY = 'stackchan-frame';
export const MJPEG_PART_HEADER = Buffer.from(`--${MJPEG_BOUNDARY}\r\nContent-Type: image/jpeg\r\n\r\n`, 'ascii');

const DEFAULT_INTERVAL_MS = 400;
const DEFAULT_QUALITY = 35;
const DEFAULT_MAX_DURATION_SEC = 600;
const DEFAULT_MAX_SUBSCRIBERS = 8;
const DEFAULT_STOP_GRACE_MS = 3000;
const DEFAULT_ATTACH_GRACE_MS = 15_000;
const DEFAULT_KEEPALIVE_RENEWAL_MS = 240_000;
const MAX_BACKPRESSURE_BYTES = 256 * 1024;
const FPS_WINDOW_MS = 5000;

function clampInt(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sendJsonError(res, statusCode, message) {
  const body = JSON.stringify({ ok: false, error: message });
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function formatMjpegChunk(jpegBuf) {
  // Trailing boundary + part header terminates the current JPEG immediately so Blink/WebKit
  // decode and fire img.onload on Frame 1 (both live stream and single-shot snapshots).
  return Buffer.concat([jpegBuf, Buffer.from('\r\n', 'ascii'), MJPEG_PART_HEADER]);
}

export function createCameraStreamHub({
  visionBuffer = null,
  onStreamControl = null,
  onStateChange = null,
  defaultIntervalMs = DEFAULT_INTERVAL_MS,
  defaultQuality = DEFAULT_QUALITY,
  maxDurationSec = DEFAULT_MAX_DURATION_SEC,
  maxSubscribers = DEFAULT_MAX_SUBSCRIBERS,
  stopGraceMs = DEFAULT_STOP_GRACE_MS,
  attachGraceMs = DEFAULT_ATTACH_GRACE_MS,
  keepaliveRenewalMs = DEFAULT_KEEPALIVE_RENEWAL_MS,
  now = () => Date.now(),
  logger = console,
} = {}) {
  const subscribers = new Set();
  const frameTimestamps = [];
  let desiredStreaming = false;
  let manualForced = false;
  let intervalMs = clampInt(defaultIntervalMs, DEFAULT_INTERVAL_MS, 250, 5000);
  let quality = clampInt(defaultQuality, DEFAULT_QUALITY, 15, 60);
  let frameCount = 0;
  let lastFrameAtMs = 0;
  let lastFrameBytes = 0;
  let lastStateNotifyMs = 0;
  let stopTimer = null;
  let attachTimer = null;
  let renewalTimer = null;
  let closed = false;

  const clearStopTimer = () => {
    if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
  };

  const clearAttachTimer = () => {
    if (attachTimer) { clearTimeout(attachTimer); attachTimer = null; }
  };

  const clearRenewalTimer = () => {
    if (renewalTimer) { clearInterval(renewalTimer); renewalTimer = null; }
  };

  const computeFps = (ts = now()) => {
    const cutoff = ts - FPS_WINDOW_MS;
    while (frameTimestamps.length > 0 && frameTimestamps[0] < cutoff) frameTimestamps.shift();
    if (frameTimestamps.length === 0) return 0;
    const spanMs = Math.max(1000, ts - frameTimestamps[0]);
    return Number(((frameTimestamps.length * 1000) / spanMs).toFixed(1));
  };

  function getState() {
    const ts = now();
    const fps = computeFps(ts);
    const active = lastFrameAtMs > 0 && (ts - lastFrameAtMs) <= Math.max(4000, intervalMs * 4);
    return {
      streaming: desiredStreaming,
      active,
      viewers: subscribers.size,
      fps,
      frameCount,
      lastFrameAt: lastFrameAtMs > 0 ? new Date(lastFrameAtMs).toISOString() : '',
      lastFrameBytes,
      intervalMs,
      quality,
    };
  }

  function emitState({ force = false } = {}) {
    if (typeof onStateChange !== 'function') return;
    const ts = now();
    if (!force && ts - lastStateNotifyMs < 1000) return;
    lastStateNotifyMs = ts;
    try { onStateChange(getState()); } catch { /* ignore listener errors */ }
  }

  function dispatchFirmwareControl(enabled, reason = 'lifecycle', deviceId = '') {
    if (typeof onStreamControl !== 'function') return 0;
    try {
      return onStreamControl({
        enabled: Boolean(enabled),
        intervalMs,
        quality,
        maxDurationSec: clampInt(maxDurationSec, DEFAULT_MAX_DURATION_SEC, 10, 3600),
        reason,
        ...(deviceId ? { deviceId } : {}),
      }) || 0;
    } catch (err) {
      logger?.warn?.(`[stackchan-camera] stream control failed: ${err?.message || err}`);
      return 0;
    }
  }

  function ensureRenewalTimer() {
    if (renewalTimer || !desiredStreaming || closed) return;
    const period = Math.max(15_000, Number(keepaliveRenewalMs) || DEFAULT_KEEPALIVE_RENEWAL_MS);
    renewalTimer = setInterval(() => {
      if (closed || !desiredStreaming) {
        clearRenewalTimer();
        return;
      }
      if (subscribers.size === 0 && !manualForced) {
        setDesiredStreaming(false, { reason: 'no_viewers' });
        return;
      }
      dispatchFirmwareControl(true, 'keepalive_renew');
    }, period);
    renewalTimer.unref?.();
  }

  function scheduleAttachTimeoutIfEmpty() {
    clearAttachTimer();
    if (closed || manualForced || subscribers.size > 0 || !desiredStreaming) return;
    const waitMs = Math.max(0, Number(attachGraceMs) || 0);
    if (waitMs === 0) return;
    attachTimer = setTimeout(() => {
      attachTimer = null;
      if (!closed && !manualForced && subscribers.size === 0 && desiredStreaming) {
        setDesiredStreaming(false, { reason: 'no_viewers' });
      }
    }, waitMs);
    attachTimer.unref?.();
  }

  function setDesiredStreaming(enabled, opts = {}) {
    if (closed) return { ok: false, error: 'Camera stream hub is closed.' };
    if (opts.intervalMs !== undefined) intervalMs = clampInt(opts.intervalMs, intervalMs, 250, 5000);
    if (opts.quality !== undefined) quality = clampInt(opts.quality, quality, 15, 60);
    const next = Boolean(enabled);
    if (opts.manual !== undefined) manualForced = Boolean(opts.manual && next);
    else if (!next) manualForced = false;
    clearStopTimer();
    clearAttachTimer();
    desiredStreaming = next;
    if (next) {
      ensureRenewalTimer();
      scheduleAttachTimeoutIfEmpty();
    } else {
      clearRenewalTimer();
    }
    const deviceCount = dispatchFirmwareControl(next, opts.reason || (next ? 'start' : 'stop'));
    emitState({ force: true });
    return { ok: true, deviceCount, ...getState() };
  }

  function syncConnectedDevice(device) {
    if (closed || !desiredStreaming || !device?.mcpSupported) return false;
    if (subscribers.size === 0 && !manualForced) return false;
    dispatchFirmwareControl(true, 'device_reconnect', device.id);
    return true;
  }

  function scheduleStopIfIdle() {
    if (closed || manualForced || subscribers.size > 0 || !desiredStreaming) return;
    clearStopTimer();
    const delay = Math.max(0, Number(stopGraceMs) || 0);
    if (delay === 0) {
      setDesiredStreaming(false, { reason: 'no_viewers' });
      return;
    }
    stopTimer = setTimeout(() => {
      stopTimer = null;
      if (!closed && !manualForced && subscribers.size === 0 && desiredStreaming) {
        setDesiredStreaming(false, { reason: 'no_viewers' });
      }
    }, delay);
    stopTimer.unref?.();
  }

  function writeChunkToSubscriber(res, chunk) {
    if (!res || res.destroyed || res.writableEnded) {
      subscribers.delete(res);
      return false;
    }
    if (res.writableNeedDrain || Number(res.writableLength || 0) > MAX_BACKPRESSURE_BYTES) {
      return false;
    }
    try {
      res.write(chunk);
      return true;
    } catch {
      subscribers.delete(res);
      try { res.destroy(); } catch { /* ignore */ }
      return false;
    }
  }

  function pushFrame(jpegBuffer, meta = {}) {
    if (closed || !Buffer.isBuffer(jpegBuffer) || jpegBuffer.length === 0) return { ok: false, delivered: 0 };
    const ts = now();
    const wasActive = lastFrameAtMs > 0 && (ts - lastFrameAtMs) <= Math.max(4000, intervalMs * 4);
    frameCount += 1;
    lastFrameAtMs = ts;
    lastFrameBytes = jpegBuffer.length;
    frameTimestamps.push(ts);
    computeFps(ts);

    let delivered = 0;
    if (subscribers.size > 0) {
      const chunk = formatMjpegChunk(jpegBuffer);
      for (const res of Array.from(subscribers)) {
        if (writeChunkToSubscriber(res, chunk)) delivered += 1;
      }
    }
    emitState({ force: !wasActive || Boolean(meta.forceNotify) });
    return { ok: true, delivered, frameCount };
  }

  function attachMjpegResponse(req, res) {
    if (closed) return sendJsonError(res, 503, 'Camera stream shutting down.');
    const cap = Math.max(1, Number(maxSubscribers) || DEFAULT_MAX_SUBSCRIBERS);
    if (subscribers.size >= cap) {
      return sendJsonError(res, 503, 'Too many active camera stream viewers.');
    }
    res.writeHead(200, {
      'Content-Type': `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`,
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
      Connection: 'close',
      'X-Content-Type-Options': 'nosniff',
    });
    res.flushHeaders?.();
    subscribers.add(res);
    clearStopTimer();
    clearAttachTimer();

    const detach = () => {
      if (!subscribers.delete(res)) return;
      emitState({ force: true });
      scheduleStopIfIdle();
    };
    req?.on?.('close', detach);
    res.on('close', detach);
    res.on('error', detach);

    try {
      res.write(MJPEG_PART_HEADER);
    } catch {
      detach();
      try { res.destroy(); } catch { /* ignore */ }
      return false;
    }

    const latest = typeof visionBuffer?.latest === 'function' ? visionBuffer.latest() : null;
    if (latest?.data?.length > 0) {
      writeChunkToSubscriber(res, formatMjpegChunk(latest.data));
    }

    if (!desiredStreaming) {
      setDesiredStreaming(true, { reason: 'viewer_attached' });
    } else {
      emitState({ force: true });
    }
    return true;
  }

  function serveLatestSnapshot(req, res) {
    const latest = typeof visionBuffer?.latest === 'function' ? visionBuffer.latest() : null;
    if (!latest?.data?.length) {
      return sendJsonError(res, 404, 'No camera frame available yet.');
    }
    const isHead = String(req?.method || 'GET').toUpperCase() === 'HEAD';
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': String(latest.data.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    return isHead ? res.end() : res.end(latest.data);
  }

  function close() {
    closed = true;
    clearStopTimer();
    clearAttachTimer();
    clearRenewalTimer();
    if (desiredStreaming) {
      desiredStreaming = false;
      dispatchFirmwareControl(false, 'shutdown');
    }
    for (const res of Array.from(subscribers)) {
      try { res.end(); } catch { /* ignore */ }
    }
    subscribers.clear();
  }

  return {
    getState,
    setDesiredStreaming,
    syncConnectedDevice,
    pushFrame,
    attachMjpegResponse,
    serveLatestSnapshot,
    close,
  };
}
