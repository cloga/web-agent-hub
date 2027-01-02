import { isContinuousListen } from './playbackBargeIn.mjs';

const WARN_INTERVAL_MS = 5 * 60_000;

function isActivelyCapturingSpeech(device) {
  return Boolean(device.listening && (!isContinuousListen(device.mode)
    || device.vad?.hasSpeech?.() || (device.asrSession && !device.asrDeferred)));
}

function isDeviceIdle(device) {
  return device?.mcpSupported && device.conn?.readyState === 'open'
    && !device.activeTurnAbort && !device._speakingNow && !device.replyPlayback
    && !device.capturingPhotoCount && !device.sleepTransition && !isActivelyCapturingSpeech(device);
}

// MCP errors can include raw transport details. Only expose a bounded reason.
function failureReason(error, fallback) {
  const message = String(error?.message ?? error ?? '');
  if (/timed? ?out/i.test(message)) return 'timeout';
  if (/disconnected|not connected|closed/i.test(message)) return 'disconnected';
  if (/unsupported|not supported|not found/i.test(message)) return 'unsupported';
  if (/invalid device status/i.test(message)) return 'invalid_response';
  return fallback;
}

export function createStatusSampler({
  getDeviceStatus, devices, initialDelayMs = 5000, intervalMs = 60_000, timeoutMs = 4000,
  logger = console, nowImpl = Date.now,
}, recordStatus) {
  const safeDelayMs = Math.max(10, Math.floor(Number(initialDelayMs) || 5000));
  const safeIntervalMs = Math.max(5000, Math.floor(Number(intervalMs) || 60_000));
  const pendingTimers = new Map();
  const inFlightDevices = new Set();
  const warnings = new WeakMap();
  const stats = { attempts: 0, successes: 0, failures: 0, lastAttemptAt: '', lastSuccessAt: '', lastError: '' };
  let pollTimer = null;

  function failed(device, reason) {
    stats.failures += 1;
    stats.lastError = reason;
    const now = nowImpl();
    const last = warnings.get(device) ?? new Map();
    if (!last.has(reason) || now - last.get(reason) >= WARN_INTERVAL_MS) {
      last.set(reason, now);
      warnings.set(device, last);
      logger?.warn?.(`[device-health] get_device_status failed: ${reason}`);
    }
    return false;
  }

  async function sampleDevice(device) {
    if (!isDeviceIdle(device) || typeof getDeviceStatus !== 'function' || inFlightDevices.has(device.id)) return false;
    inFlightDevices.add(device.id);
    stats.attempts += 1;
    stats.lastAttemptAt = new Date(nowImpl()).toISOString();
    try {
      const res = await getDeviceStatus(device, { timeoutMs });
      if (!res?.ok) return failed(device, failureReason(res?.error, 'request_failed'));
      if (devices.get(device.id) !== device || device.conn?.readyState !== 'open') return failed(device, 'superseded');
      if (!recordStatus(device, res.status)) return failed(device, 'invalid_response');
      stats.successes += 1;
      stats.lastSuccessAt = new Date(nowImpl()).toISOString();
      return true;
    } catch (err) {
      return failed(device, failureReason(err, 'exception'));
    } finally {
      inFlightDevices.delete(device.id);
    }
  }

  function clearDevice(device) {
    const timer = pendingTimers.get(device?.id);
    if (timer) { clearTimeout(timer); pendingTimers.delete(device.id); }
  }

  function scheduleOnHello(device) {
    if (!device?.mcpSupported) return;
    clearDevice(device);
    const t = setTimeout(() => {
      pendingTimers.delete(device.id);
      void sampleDevice(device);
    }, safeDelayMs);
    t.unref?.();
    pendingTimers.set(device.id, t);
  }

  function start() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      for (const device of devices?.values?.() || []) void sampleDevice(device);
    }, safeIntervalMs);
    pollTimer.unref?.();
  }

  function stop() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    for (const t of pendingTimers.values()) clearTimeout(t);
    pendingTimers.clear();
  }

  return { scheduleOnHello, clearDevice, sampleDevice, start, stop, getStats: () => ({ ...stats }) };
}
