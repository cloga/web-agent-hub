import { randomUUID } from 'node:crypto';
import { HOMEWORK_PHOTO_PREFIX } from './visionUpload.mjs';

const STREAM_TOOL = 'self.camera.set_stream';
const STREAM_KEY = 'stream';

export function createSilentCamera({ devices, visionBuffer, hardwareCtrl, logger = console }) {
  const streams = new Map();
  let closed = false;

  const isOnline = (device) => Boolean(device?.conn?.readyState === 'open' && devices.get(device.id) === device);
  const supportsStream = (device) => device.mcpSupported && (!(device.mcpTools instanceof Set) || device.mcpTools.has(STREAM_TOOL));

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

  async function captureFrame(device, { signal, timeoutMs = 5000 } = {}) {
    if (closed || signal?.aborted) return { reason: 'capture_cancelled' };
    if (!isOnline(device)) return { reason: 'device_unavailable' };
    if (!supportsStream(device)) return { reason: 'silent_capture_unsupported' };
    const startedAt = Date.now();
    if (!streams.has(device) && !dispatch(device, true, { intervalMs: 300, quality: 45, maxDurationSec: 10 })) {
      return { reason: 'silent_capture_rejected' };
    }
    const stream = streamFor(device);
    stream.captures += 1;
    const captureSignal = signal ? AbortSignal.any([signal, stream.disconnect.signal]) : stream.disconnect.signal;
    try {
      const [frame] = await visionBuffer.waitForFrame(startedAt, { timeoutMs, deviceId: device.id, signal: captureSignal, transientKey: STREAM_KEY });
      if (captureSignal.aborted) return { reason: 'capture_cancelled' };
      return frame ? { jpeg: frame.data } : { reason: 'silent_capture_timeout' };
    } finally {
      stream.captures -= 1;
      stopIfUnused(device, stream);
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

  return { setStageStream, captureFrame, captureLegacyHomeworkFrame, routeUpload, disconnect, close };
}
