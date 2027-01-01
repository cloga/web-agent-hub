import { randomUUID } from 'node:crypto';
import { HOMEWORK_PHOTO_PREFIX } from './visionUpload.mjs';

const STREAM_TOOL = 'self.camera.set_stream';
const STREAM_KEY = 'stream';

export function createSilentCamera({ devices, visionBuffer, hardwareCtrl, logger = console }) {
  const streams = new Map();
  let closed = false;

  const isOnline = (device) => Boolean(device?.conn?.readyState === 'open' && devices.get(device.id) === device);
  const supportsStream = (device) => device.mcpSupported && (!(device.mcpTools instanceof Set) || device.mcpTools.has(STREAM_TOOL));
  const check = (device) => {
    if (closed || !isOnline(device)) return 'device_unavailable';
    if (!supportsStream(device)) return 'silent_capture_unsupported';
    return null;
  };
  const selectDevice = () => {
    const connected = Array.from(devices.values()).filter(isOnline);
    return connected.find((dev) => !check(dev)) || connected[0];
  };

  function dispatch(device, enabled, settings = {}) {
    if (!isOnline(device)) return false;
    try {
      return hardwareCtrl.setCameraStream({ ...settings, enabled, deviceId: device.id }).deviceCount > 0;
    } catch (err) {
      logger?.warn?.(`[stackchan-camera] ${STREAM_TOOL} dispatch failed: ${err?.message || err}`);
      return false;
    }
  }

  function streamFor(device) {
    let stream = streams.get(device);
    if (!stream) {
      stream = { stage: false, captures: 0, disconnect: new AbortController() };
      streams.set(device, stream);
    }
    return stream;
  }

  function stopIfUnused(device, stream) {
    if (stream.stage || stream.captures > 0 || streams.get(device) !== stream) return;
    streams.delete(device);
    dispatch(device, false);
  }

  function setStageStream({ enabled, intervalMs, quality, maxDurationSec, deviceId }) {
    if (closed) return 0;
    let deviceCount = 0;
    if (enabled) {
      for (const device of devices.values()) {
        if ((deviceId && device.id !== deviceId) || !supportsStream(device)) continue;
        // Stage owns the longer-lived settings, including when it joins a short capture.
        if (!dispatch(device, true, { intervalMs, quality, maxDurationSec })) continue;
        streamFor(device).stage = true;
        deviceCount += 1;
      }
    } else {
      for (const [device, stream] of streams) {
        if (!stream.stage) continue;
        stream.stage = false;
        stopIfUnused(device, stream);
        if (isOnline(device)) deviceCount += 1;
      }
    }
    return deviceCount;
  }

  function acquire(device, { quality = 45, continuous = false } = {}) {
    const reason = check(device);
    if (reason) return { ok: false, reason };
    if (!streams.has(device) && !dispatch(device, true, { intervalMs: 300, quality, maxDurationSec: 10 })) {
      return { ok: false, reason: 'silent_capture_rejected' };
    }
    const stream = streamFor(device);
    const lease = new AbortController();
    const renewal = continuous && setInterval(() => {
      if (!stream.stage && !dispatch(device, true, { intervalMs: 300, quality, maxDurationSec: 10 })) lease.abort();
    }, 7000);
    renewal?.unref?.();
    stream.captures += 1;
    let released = false;
    return {
      ok: true,
      async capture({ signal, timeoutMs = 5000 } = {}) {
        const captureSignal = signal
          ? AbortSignal.any([signal, lease.signal, stream.disconnect.signal])
          : AbortSignal.any([lease.signal, stream.disconnect.signal]);
        if (captureSignal.aborted) return { reason: 'capture_cancelled' };
        const startedAt = Date.now();
        const [frame] = await visionBuffer.waitForFrame(startedAt, { timeoutMs, deviceId: device.id, signal: captureSignal, transientKey: STREAM_KEY });
        if (captureSignal.aborted) return { reason: 'capture_cancelled' };
        return frame ? { jpeg: frame.data, frame } : { reason: 'silent_capture_timeout' };
      },
      release() {
        if (released) return;
        released = true;
        clearInterval(renewal);
        lease.abort();
        stream.captures -= 1;
        stopIfUnused(device, stream);
      },
    };
  }

  async function captureFrame(device, { signal, timeoutMs = 5000 } = {}) {
    if (closed || signal?.aborted) return { reason: 'capture_cancelled' };
    const lease = acquire(device);
    if (!lease.ok) return { reason: lease.reason };
    try {
      return await lease.capture({ signal, timeoutMs });
    } finally {
      lease.release();
    }
  }

  async function captureLegacyHomeworkFrame(device, { signal, timeoutMs = 5000 } = {}) {
    if (closed || signal?.aborted || !isOnline(device) || !device.mcpSupported) return null;
    const requestId = randomUUID();
    const startedAt = Date.now();
    device.capturingPhotoCount = (device.capturingPhotoCount || 0) + 1;
    try {
      if (!hardwareCtrl.requestMcpPhoto(device, HOMEWORK_PHOTO_PREFIX + requestId)) return null;
      const [frame] = await visionBuffer.waitForFrame(startedAt, { timeoutMs, deviceId: device.id, signal, transientKey: requestId });
      return signal?.aborted ? null : (frame?.data || null);
    } finally {
      device.capturingPhotoCount -= 1;
    }
  }

  function routeUpload(jpeg, { deviceId, isStreamFrame, homeworkRequestId }) {
    if (homeworkRequestId || isStreamFrame) {
      visionBuffer.pushTransient(jpeg, { deviceId, key: homeworkRequestId || STREAM_KEY });
      // Unsolicited and late stream uploads must not reach the public ring or Stage.
      return !homeworkRequestId && streams.get(devices.get(deviceId))?.stage === true;
    }
    return true;
  }

  function disconnect(device) {
    const stream = streams.get(device);
    if (!stream) return;
    streams.delete(device);
    stream.disconnect.abort();
    dispatch(device, false);
  }

  function close() {
    closed = true;
    for (const device of streams.keys()) disconnect(device);
  }

  return { acquire, check, selectDevice, setStageStream, captureFrame, captureLegacyHomeworkFrame, routeUpload, disconnect, close };
}
