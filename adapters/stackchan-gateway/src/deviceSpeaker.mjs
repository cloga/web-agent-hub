import { STACKCHAN_MSG, encodeStackChanFrame, buildTtsState, buildEmotionMessage, buildMcpRequest } from './protocol.mjs';
import { extractSpokenSentences, coalesceSpokenSentences } from './spokenFilter.mjs';
import { createDownlinkPacer, prepareDownlinkPackets, sendDownlinkAudio } from './audioCodec.mjs';
import { canUseDirectStreamingTts, streamDirectTtsToDevice } from './streamingTtsPipe.mjs';
import { classifySpeechError, syncDiagnosticsLastError, buildTtsSynthOpts } from './speechErrors.mjs';
import { createPlaybackPauseTracker, createSentencePreparationWindow, PREFETCH_AHEAD } from './playbackPause.mjs';
import { recordPlaybackSentence } from './playbackBargeIn.mjs';
import { createDeviceMcpClient, extractMcpToolText, parseMcpJsonResult, formatUnhandledMcpError } from './deviceMcpClient.mjs';
import { fetchDeviceDoaStatus, applyDeviceDoaTracking } from './doaControl.mjs';
import { normalizeSpeakerVolume } from './speakerVolume.mjs';
import { prepareSpeechItem } from './ttsAudioCache.mjs';
import { createDeviceRebootHardware, DEVICE_REBOOT_TOOL } from './deviceReboot.mjs';
import { cancelPhotoPose, notePhotoPosePlaybackStop, prepareQueuedPhotoPosePlayback } from './photoPose.mjs';
import { startPhysicalFeedback } from './physicalInteraction.mjs';
export { formatUnhandledMcpError };

const LED_STATES = Object.freeze({
  idle: Object.freeze({ red: 0, green: 0, blue: 0, emotion: 'neutral' }),
  standby: Object.freeze({ red: 0, green: 0, blue: 0, emotion: 'neutral' }),
  listening: Object.freeze({ red: 0, green: 110, blue: 168, emotion: 'curious' }),
  silent: Object.freeze({ red: 28, green: 52, blue: 92, emotion: 'neutral' }),
  passive: Object.freeze({ red: 56, green: 28, blue: 92, emotion: 'neutral' }),
  speaking: Object.freeze({ red: 0, green: 155, blue: 56, emotion: 'happy' }),
  error: Object.freeze({ red: 168, green: 16, blue: 16, emotion: 'sad' }),
});
const THINKING_PULSE_COLORS = Object.freeze([
  Object.freeze({ red: 168, green: 96, blue: 0 }),
  Object.freeze({ red: 90, green: 32, blue: 168 }),
]);

export function deviceSupportsEmotion(device, emotion) {
  const clean = String(emotion || '').trim().toLowerCase();
  if (!clean || !device?.supportedEmotions) return false;
  const supported = device.supportedEmotions;
  if (supported instanceof Set) {
    if (supported.has(clean)) return true;
    for (const item of supported) {
      if (typeof item === 'string' && item.trim().toLowerCase() === clean) return true;
    }
    return false;
  }
  if (Array.isArray(supported)) {
    return supported.some((item) => typeof item === 'string' && item.trim().toLowerCase() === clean);
  }
  return false;
}

export function resolveFirmwareEmotion(emotion, device = null) {
  const clean = String(emotion || '').trim().toLowerCase();
  if (clean === 'thinking' && !deviceSupportsEmotion(device, clean)) return 'doubtful';
  return clean || 'neutral';
}

export function createHardwareController({ initialVolume = 70, devices, visionUrl = '', visionToken = '', thinkingPulseMs = 500, gazeCtrl: initialGazeCtrl = null, isGazeSuppressed: initialGazeSuppressed = null, logger = console } = {}) {
  let volume = normalizeSpeakerVolume(initialVolume) ?? 70;
  let gazeCtrl = initialGazeCtrl;
  let isGazeSuppressed = typeof initialGazeSuppressed === 'function' ? initialGazeSuppressed : null;
  let seq = 1;
  const nextId = () => seq++;
  const mcpClient = createDeviceMcpClient({ nextId, logger });
  const lastKnownBrightness = new Map();
  const wakeRestoreBrightness = new Map();
  const deviceKey = (device) => String(device?.id || '');
  const pulseTimers = new Map();
  const canApplyGaze = (device, skipGaze) => !skipGaze && Boolean(device?.mcpSupported) && !(isGazeSuppressed && isGazeSuppressed());

  const sendMcpToolCall = (device, name, args = {}, override = false) => {
    if (!device?.mcpSupported || device?.conn?.readyState !== 'open') return false;
    if (name === 'self.robot.set_led_color' && !override) {
      device.requestedLed = args;
      if (device.visionWatchIndicator) return true;
    }
    device.conn.sendJson(buildMcpRequest(nextId(), 'tools/call', { name, arguments: args }));
    return true;
  };

  const stopPulse = (device) => {
    const key = device?.id || device;
    const timer = pulseTimers.get(key);
    if (timer) {
      clearInterval(timer);
      pulseTimers.delete(key);
    }
  };

  const stopAllPulses = () => {
    for (const timer of pulseTimers.values()) clearInterval(timer);
    pulseTimers.clear();
  };

  const setFeedbackState = (device, state, { emitEmotion = true, skipGaze = false, preservePendingPose = false } = {}) => {
    if (emitEmotion) cancelPhotoPose(device, { includePending: !preservePendingPose });
    if (!device || device?.conn?.readyState !== 'open') {
      stopPulse(device);
      return false;
    }
    if (device.sleepTransition?.closing && state !== 'standby') return false;
    stopPulse(device);
    if (state === 'thinking') {
      if (emitEmotion && !device.onFeedbackEmotion?.(state)) device.conn.sendJson(buildEmotionMessage(resolveFirmwareEmotion('thinking', device)));
      let step = 0;
      sendMcpToolCall(device, 'self.robot.set_led_color', THINKING_PULSE_COLORS[0]);
      if (device.mcpSupported) {
        const period = Math.max(150, Number(thinkingPulseMs) || 650);
        const timer = setInterval(() => {
          if (device?.conn?.readyState !== 'open') { stopPulse(device); return; }
          step = (step + 1) % THINKING_PULSE_COLORS.length;
          sendMcpToolCall(device, 'self.robot.set_led_color', THINKING_PULSE_COLORS[step]);
        }, period);
        timer.unref?.();
        pulseTimers.set(device.id || device, timer);
      }
      if (canApplyGaze(device, skipGaze)) gazeCtrl?.applyStatePosture?.(device, state);
      return true;
    }
    const spec = LED_STATES[state] || LED_STATES.idle;
    if (emitEmotion && spec.emotion && !device.onFeedbackEmotion?.(state)) device.conn.sendJson(buildEmotionMessage(resolveFirmwareEmotion(spec.emotion, device)));
    sendMcpToolCall(device, 'self.robot.set_led_color', { red: spec.red, green: spec.green, blue: spec.blue });
    if (canApplyGaze(device, skipGaze)) gazeCtrl?.applyStatePosture?.(device, state);
    return true;
  };

  const initMcp = (device, overrideVisionUrl = '') => {
    if (!device?.mcpSupported || device?.conn?.readyState !== 'open') return false;
    const effectiveVisionUrl = String(overrideVisionUrl || visionUrl || '').trim();
    const capabilities = effectiveVisionUrl
      ? { vision: { url: effectiveVisionUrl, ...(visionToken ? { token: visionToken } : {}) } }
      : {};
    device.conn.sendJson(buildMcpRequest(nextId(), 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities,
      clientInfo: { name: 'web-agent-hub-stackchan-gateway', version: '0.1.0' },
    }));
    return true;
  };

  const syncDevice = (device, vol = volume) => sendMcpToolCall(device, 'self.audio_speaker.set_volume', { volume: vol });

  const pickTargets = (deviceId = '') => {
    if (!devices) return [];
    const list = Array.from(devices.values()).filter((d) => d?.conn?.readyState === 'open');
    return deviceId ? list.filter((d) => d.id === deviceId) : list;
  };

  const parseNum = (v) => (v !== '' && v !== null && v !== undefined && typeof v !== 'boolean' ? Number(v) : NaN);
  const checkMcpOpen = (device) => {
    if (!device || device?.conn?.readyState !== 'open') return { ok: false, unsupported: false, error: 'Device is not connected.' };
    if (!device.mcpSupported) return { ok: false, unsupported: true, error: 'Device does not support MCP.' };
    return null;
  };

  const getDeviceStatus = async (device, opts = {}) => {
    try {
      const status = parseMcpJsonResult(await mcpClient.callTool(device, 'self.get_device_status', {}, opts));
      if (!status || typeof status !== 'object' || Array.isArray(status)) return { ok: false, error: 'Invalid device status response.' };
      const br = Number(status?.screen?.brightness);
      if (Number.isFinite(br) && br > 0) lastKnownBrightness.set(deviceKey(device), Math.max(1, Math.min(100, Math.round(br))));
      return { ok: true, status };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  };

  const setScreenBrightness = (device, rawBrightness, { remember = true } = {}) => {
    const num = parseNum(rawBrightness);
    if (!Number.isFinite(num)) return { ok: false, error: 'brightness must be a number between 0 and 100.' };
    const connErr = checkMcpOpen(device);
    if (connErr) return { ok: false, error: connErr.error };
    const brightness = Math.max(0, Math.min(100, Math.round(num)));
    sendMcpToolCall(device, 'self.screen.set_brightness', { brightness });
    const key = deviceKey(device);
    if (remember && brightness > 0) {
      lastKnownBrightness.set(key, brightness);
      wakeRestoreBrightness.delete(key);
    }
    return { ok: true, brightness };
  };

  const getRememberedBrightness = (device, fallback = 80) => lastKnownBrightness.get(deviceKey(device)) || fallback;

  const rememberScreenOffForWake = (device, priorBrightness = null) => {
    const key = deviceKey(device);
    const parsedPrior = parseNum(priorBrightness);
    const base = Number.isFinite(parsedPrior) && parsedPrior > 0 ? parsedPrior : (lastKnownBrightness.get(key) || 80);
    const target = Math.max(10, Math.min(100, Math.round(base)));
    wakeRestoreBrightness.set(key, target);
    return target;
  };

  const restoreScreenOnWake = (device) => {
    const key = deviceKey(device);
    if (!device?.mcpSupported || device?.conn?.readyState !== 'open' || !wakeRestoreBrightness.has(key)) return { restored: false };
    const saved = wakeRestoreBrightness.get(key);
    wakeRestoreBrightness.delete(key);
    const res = setScreenBrightness(device, saved, { remember: true });
    return res.ok ? { restored: true, brightness: res.brightness } : { restored: false };
  };

  const setScreenTheme = (device, theme) => {
    const clean = String(theme || '').trim().toLowerCase();
    if (clean !== 'dark' && clean !== 'light') return { ok: false, error: 'theme must be "light" or "dark".' };
    const connErr = checkMcpOpen(device);
    if (connErr) return { ok: false, error: connErr.error };
    sendMcpToolCall(device, 'self.screen.set_theme', { theme: clean });
    return { ok: true, theme: clean };
  };

  const createReminder = async (device, { durationSeconds, message = "Time's up!", repeat = false } = {}, opts = {}) => {
    const numDur = parseNum(durationSeconds);
    if (!Number.isFinite(numDur)) return { ok: false, error: 'durationSeconds must be a number between 1 and 86400.' };
    const clampedSeconds = Math.max(1, Math.min(86400, Math.round(numDur)));
    const cleanMessage = String(message ?? "Time's up!").trim() || "Time's up!";
    const repeatBool = Boolean(repeat);
    try {
      const raw = await mcpClient.callTool(device, 'self.robot.create_reminder', { duration_seconds: clampedSeconds, message: cleanMessage, repeat: repeatBool }, opts);
      const parsedVal = parseMcpJsonResult(raw);
      let id = null;
      if (typeof parsedVal === 'number' && Number.isFinite(parsedVal)) id = parsedVal;
      else if (parsedVal && typeof parsedVal === 'object' && parsedVal.id !== undefined && Number.isFinite(Number(parsedVal.id))) id = Number(parsedVal.id);
      else {
        const txt = extractMcpToolText(raw).trim();
        if (txt !== '' && Number.isFinite(Number(txt))) id = Number(txt);
      }
      return { ok: true, id, durationSeconds: clampedSeconds, message: cleanMessage, repeat: repeatBool };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  };

  const getReminders = async (device, opts = {}) => {
    try {
      const parsedVal = parseMcpJsonResult(await mcpClient.callTool(device, 'self.robot.get_reminders', {}, opts));
      const reminders = Array.isArray(parsedVal) ? parsedVal : (Array.isArray(parsedVal?.reminders) ? parsedVal.reminders : null);
      return reminders ? { ok: true, reminders } : { ok: false, error: 'Invalid reminders response.' };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  };

  const stopReminder = async (device, id, opts = {}) => {
    const numId = parseNum(id);
    if (!Number.isFinite(numId)) return { ok: false, error: 'id must be a valid reminder number.' };
    try {
      const raw = await mcpClient.callTool(device, 'self.robot.stop_reminder', { id: numId }, opts);
      if (parseMcpJsonResult(raw) === false) return { ok: false, error: `Reminder ${numId} was not stopped.` };
      return { ok: true, id: numId };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  };

  const sleepDevice = async (device, { screenOff = false, statusTimeoutMs = 1200, signal = null } = {}) => {
    if (signal?.aborted || device?.conn?.readyState !== 'open') {
      return { ok: false, aborted: Boolean(signal?.aborted), screenOff: Boolean(screenOff), restoreBrightness: null };
    }
    setFeedbackState(device, 'standby', { skipGaze: true });
    sendMcpToolCall(device, 'self.robot.set_head_angles', { yaw: 0, pitch: 0, speed: 150 });
    const wantsScreenOff = Boolean(screenOff);
    let restoreBrightness = null;
    if (wantsScreenOff && device?.mcpSupported && device?.conn?.readyState === 'open') {
      let priorBrightness = null;
      try {
        const statusRes = await getDeviceStatus(device, { timeoutMs: statusTimeoutMs, ...(signal ? { signal } : {}) });
        if (statusRes?.ok) priorBrightness = statusRes.status?.screen?.brightness ?? null;
      } catch { /* best-effort snapshot */ }
      if (signal?.aborted || device?.conn?.readyState !== 'open') {
        return { ok: false, aborted: Boolean(signal?.aborted), screenOff: wantsScreenOff, restoreBrightness: null };
      }
      const offRes = setScreenBrightness(device, 0, { remember: false });
      if (offRes.ok) {
        restoreBrightness = rememberScreenOffForWake(device, priorBrightness);
      }
    }
    return { ok: true, screenOff: wantsScreenOff, restoreBrightness };
  };

  const powerOffDevice = async (device, { delayMs = 1000, timeoutMs = 3000, signal = null } = {}) => {
    if (signal?.aborted) return { ok: false, aborted: true, unsupported: false, error: 'Aborted' };
    const connErr = checkMcpOpen(device);
    if (connErr) return connErr;
    if (device.mcpTools instanceof Set && !device.mcpTools.has('self.system.power_off')) {
      return { ok: false, unsupported: true, error: 'Firmware does not expose self.system.power_off' };
    }
    stopPulse(device);
    sendMcpToolCall(device, 'self.robot.set_led_color', { red: 0, green: 0, blue: 0 });
    sendMcpToolCall(device, 'self.robot.set_head_angles', { yaw: 0, pitch: 0, speed: 150 });
    const parsedDelay = parseNum(delayMs);
    const safeDelayMs = Math.max(0, Math.min(10000, Math.round(Number.isFinite(parsedDelay) ? parsedDelay : 1000)));
    try {
      await mcpClient.callTool(device, 'self.system.power_off', { delay_ms: safeDelayMs }, { timeoutMs, ...(signal ? { signal } : {}) });
      return { ok: true };
    } catch (err) {
      const msg = err?.message || String(err);
      return { ok: false, unsupported: /Unknown tool/i.test(msg), error: msg };
    }
  };

  return {
    getVolume: () => volume,
    getGazeController: () => gazeCtrl,
    setGazeController(ctrl) { gazeCtrl = ctrl || null; },
    setGazeSuppressedCheck(fn) { isGazeSuppressed = typeof fn === 'function' ? fn : null; },
    initMcp,
    syncDevice,
    setFeedbackState,
    async setVisionWatchIndicator(device, enabled, text = '', signal) {
      if (enabled && !device.mcpTools?.has('self.robot.set_led_color')) return false;
      device.visionWatchIndicator = enabled;
      const color = enabled ? { red: 168, green: 40, blue: 96 } : (device.requestedLed || { red: 0, green: 0, blue: 0 });
      if (enabled) {
        const result = await mcpClient.callTool(device, 'self.robot.set_led_color', color, { signal, timeoutMs: 1200 }).catch(() => null);
        if (!result || extractMcpToolText(result).trim() === 'false' || signal?.aborted) return false;
      } else if (!sendMcpToolCall(device, 'self.robot.set_led_color', color, true)) return false;
      if (text !== null) device.conn.sendJson(buildTtsState('sentence_start', enabled ? text : ' '));
      return true;
    },
    showScreenBubble(device, text) {
      const clean = String(text || '').trim().slice(0, 80);
      if (!clean || !device || device?.conn?.readyState !== 'open') return false;
      device.conn.sendJson(buildTtsState('sentence_start', clean));
      return true;
    },
    stopPulse,
    stopAllPulses,
    requestMcpPhoto(device, question = '') {
      return sendMcpToolCall(device, 'self.camera.take_photo', {
        question: String(question || 'Capture current camera frame.').trim().slice(0, 200),
      });
    },
    setCameraStream({ enabled = false, intervalMs = 400, quality = 35, maxDurationSec = 600, deviceId = '' } = {}) {
      const targets = pickTargets(deviceId);
      let syncedDevices = 0;
      const args = {
        enabled: Boolean(enabled),
        interval_ms: Math.max(250, Math.min(5000, Math.round(Number(intervalMs) || 400))),
        quality: Math.max(15, Math.min(60, Math.round(Number(quality) || 35))),
        max_duration_sec: Math.max(10, Math.min(3600, Math.round(Number(maxDurationSec) || 600))),
      };
      for (const dev of targets) {
        if (sendMcpToolCall(dev, 'self.camera.set_stream', args)) syncedDevices += 1;
      }
      return { ok: true, deviceCount: syncedDevices, ...args };
    },
    setVolume(rawVolume) {
      const next = normalizeSpeakerVolume(rawVolume);
      if (next === null) return { ok: false, error: 'volume must be 0 (mute) or a percentage that rounds to 1–100.' };
      volume = next;
      let syncedDevices = 0;
      if (devices) { for (const dev of devices.values()) { if (syncDevice(dev, volume)) syncedDevices += 1; } }
      return { ok: true, volume, syncedDevices };
    },
    moveHead({ yaw, pitch, speed = 150, deviceId = '', fromGaze = false } = {}) {
      const hasYaw = yaw !== undefined && yaw !== null && yaw !== '' && typeof yaw !== 'boolean' && Number.isFinite(Number(yaw));
      const hasPitch = pitch !== undefined && pitch !== null && pitch !== '' && typeof pitch !== 'boolean' && Number.isFinite(Number(pitch));
      if (!hasYaw && !hasPitch) return { ok: false, error: 'yaw or pitch is required.' };
      const safeYaw = hasYaw ? Math.max(-128, Math.min(128, Math.round(Number(yaw)))) : -9999;
      const safePitch = hasPitch ? Math.max(0, Math.min(90, Math.round(Number(pitch)))) : -9999;
      const safeSpeed = Number.isFinite(Number(speed)) ? Math.max(100, Math.min(1000, Math.round(Number(speed)))) : 150;
      const targets = pickTargets(deviceId);
      if (targets.length === 0) return { ok: false, error: 'No connected StackChan devices.' };
      let syncedDevices = 0;
      for (const dev of targets) {
        if (fromGaze && dev.sleepTransition?.closing) continue;
        let moved = false;
        if (sendMcpToolCall(dev, 'self.robot.set_head_angles', { yaw: safeYaw, pitch: safePitch, speed: safeSpeed })) {
          syncedDevices += 1;
          moved = true;
        } else if (dev?.usesStackChanFrames !== false) {
          dev.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.CONTROL_MOTION, {
            ...(hasYaw ? { pan: safeYaw } : {}),
            ...(hasPitch ? { tilt: safePitch } : {}),
          }));
          syncedDevices += 1;
          moved = true;
        }
        if (moved && !fromGaze) {
          gazeCtrl?.setTarget?.(dev.id, { ...(hasYaw ? { yaw: safeYaw } : {}), ...(hasPitch ? { pitch: safePitch } : {}), source: 'manual' });
        }
      }
      return { ok: true, deviceCount: syncedDevices, ...(hasYaw ? { yaw: safeYaw } : {}), ...(hasPitch ? { pitch: safePitch } : {}), speed: safeSpeed };
    },
    setLed({ red, green, blue, deviceId = '' } = {}) {
      const nums = [red, green, blue].map((v) => (v !== '' && v !== null && v !== undefined && typeof v !== 'boolean' ? Number(v) : NaN));
      if (nums.some((n) => !Number.isFinite(n))) return { ok: false, error: 'red, green, and blue (0-168) are required.' };
      const [r, g, b] = nums.map((n) => Math.max(0, Math.min(168, Math.round(n))));
      const targets = pickTargets(deviceId);
      if (targets.length === 0) return { ok: false, error: 'No connected StackChan devices.' };
      let syncedDevices = 0;
      for (const dev of targets) {
        stopPulse(dev);
        if (sendMcpToolCall(dev, 'self.robot.set_led_color', { red: r, green: g, blue: b })) syncedDevices += 1;
      }
      return { ok: true, deviceCount: syncedDevices, red: r, green: g, blue: b };
    },
    setWerewolfHud(hudParams, { deviceId = '' } = {}) {
      const targets = pickTargets(deviceId);
      let syncedDevices = 0;
      for (const dev of targets) {
        if (sendMcpToolCall(dev, 'self.screen.set_werewolf_hud', hudParams)) syncedDevices += 1;
      }
      return { ok: true, deviceCount: syncedDevices };
    },
    ...createDeviceRebootHardware({ mcpClient, stopPulse, logger }),
    dispatchRelayHandoffReboot: (device) => sendMcpToolCall(device, DEVICE_REBOOT_TOOL, {}),
    handleMcpResponse(device, payload) {
      return mcpClient.handleMessage(device, payload);
    },
    clearDeviceMcp(device, reason) {
      return mcpClient.clearDevice(device, reason);
    },
    callDeviceMcp(device, name, args = {}, opts = {}) {
      return mcpClient.callTool(device, name, args, opts);
    },
    async discoverMcpTools(device, opts = {}) {
      try {
        return await mcpClient.listTools(device, opts);
      } catch (err) {
        if (err?.code !== 'DEVICE_DISCONNECTED' && err?.code !== 'ABORTED') {
          logger?.debug?.(`[stackchan-gateway] MCP tools/list failed for ${device?.id || 'device'}: ${err?.message || err}`);
        }
        return [];
      }
    },
    deviceHasMcpTool(device, toolName) {
      return Boolean(device?.mcpTools instanceof Set && device.mcpTools.has(toolName));
    },
    getDeviceStatus,
    getDoaStatus: (device, opts = {}) => fetchDeviceDoaStatus({ mcpClient, device, ...opts }),
    setDoaTracking: (device, params = {}) => applyDeviceDoaTracking({ mcpClient, device, ...params }),
    setScreenBrightness,
    getRememberedBrightness,
    rememberScreenOffForWake,
    restoreScreenOnWake,
    setScreenTheme,
    createReminder,
    getReminders,
    stopReminder,
    sleepDevice,
    powerOffDevice,
  };
}

export const createVolumeController = createHardwareController;

function createSubtitleDelay(ms, signal) {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs <= 0 || signal?.aborted) return { promise: Promise.resolve(), cancel() {} };
  let settled = false;
  let timer = null;
  let finish = () => {};
  const promise = new Promise((resolve) => {
    finish = () => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      signal?.removeEventListener?.('abort', finish);
      resolve();
    };
    timer = setTimeout(finish, waitMs);
    signal?.addEventListener?.('abort', finish, { once: true });
  });
  return { promise, cancel: finish };
}

export async function speakToDevice(
  device,
  text,
  {
    emotion = 'neutral',
    style = '',
    voice = '',
    rate = '',
    speed = null,
    pitch = '',
    volume = null,
    audio = null,
    pan = null,
    signal = null,
    speechProvider = null,
    audioCodec = null,
    ttsAudioCache = null, cacheable = false, lang = '',
    downlinkPacing = true,
    downlinkPrebufferFrames = 5,
    ttsStartSubtitleDelayMs = 80,
    subtitlePrefix = '',
    postState = '',
    preserveEmotion = false,
    skipFeedbackState = false,
    physicalFeedback = false,
    hardwareCtrl = null, gazeCtrl = null, agentTrace = null,
    lastDiagnostics = null, preservePrimaryError = false, logger = console,
  } = {},
) {
  if (signal?.aborted || device?.conn?.readyState !== 'open') return { spokenSentences: 0, sentPackets: 0, ttsFirstMs: null, ttsTotalMs: 0, firstAudioAt: null, ttsErrors: 0 };
  const cleanText = String(text || '').trim();
  const preAudio = Buffer.isBuffer(audio) ? audio : (audio instanceof Uint8Array ? Buffer.from(audio) : null);
  const hasPreAudio = Boolean(preAudio && preAudio.length > 0);
  const { sentences } = hasPreAudio ? { sentences: [] } : extractSpokenSentences(cleanText);
  const coalesced = hasPreAudio ? [] : coalesceSpokenSentences(sentences);
  const items = hasPreAudio ? [cleanText] : (coalesced.length > 0 ? coalesced : [cleanText].filter(Boolean));
  if (items.length === 0 && !hasPreAudio) return { spokenSentences: 0, sentPackets: 0, ttsFirstMs: null, ttsTotalMs: 0, firstAudioAt: null, ttsErrors: 0 };
  const markPerformancePlayback = physicalFeedback ? null : prepareQueuedPhotoPosePlayback(device, signal);
  const sendTts = (state, text) => {
    if (state === 'sentence_start') {
      if (!physicalFeedback) recordPlaybackSentence(device, text);
      if (agentTrace) agentTrace.spoken += text;
    }
    return !physicalFeedback && device.conn.sendJson(buildTtsState(state, text));
  };
  const prefix = String(subtitlePrefix || '');
  const formatSubtitle = (chunk) => {
    const body = String(chunk || '').trim();
    if (!body) return '';
    return prefix && !body.startsWith(prefix) ? `${prefix}${body}` : body;
  };
  const hasPan = pan !== undefined && pan !== null && Number.isFinite(Number(pan));
  const activeGaze = gazeCtrl || hardwareCtrl?.getGazeController?.() || null;
  let panApplied = false;
  if (hasPan) {
    if (activeGaze && device?.mcpSupported) {
      activeGaze.applyStatePosture?.(device, 'speaking', { pan: Number(pan), force: true });
      panApplied = true;
    } else if (!device?.mcpSupported && device?.usesStackChanFrames !== false) {
      device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.CONTROL_MOTION, { pan: Number(pan) }));
      panApplied = true;
    }
  }
  const myEpoch = (Number(device.audioEpoch) || 0) + 1;
  device.audioEpoch = myEpoch;
  markPerformancePlayback?.(myEpoch);
  const isAborted = () => Boolean(signal?.aborted) || Number(device?.audioEpoch || 0) !== myEpoch;
  const spokenEmotion = emotion && emotion !== 'neutral' ? emotion : 'happy';
  const endPhysicalFeedback = physicalFeedback ? startPhysicalFeedback(device, myEpoch, signal) : null;
  // Send tts:start before touching LVGL so firmware can prepare its decoder.
  if (!physicalFeedback) {
    device.activePlaybackText = '';
    device.onReplyPlayback?.(true);
    sendTts('start');
  }
  const startDelay = createSubtitleDelay(ttsStartSubtitleDelayMs, signal);
  const startDelayPromise = startDelay.promise;
  try {
    if (!physicalFeedback) device.conn.sendJson(buildEmotionMessage(resolveFirmwareEmotion(spokenEmotion, device)));
    if (!physicalFeedback && !skipFeedbackState) {
      hardwareCtrl?.setFeedbackState?.(device, spokenEmotion === 'sad' ? 'error' : 'speaking', { emitEmotion: false, skipGaze: panApplied });
    }
  } catch (err) {
    startDelay.cancel();
    throw err;
  }

  const speakStartAt = Date.now();
  let spokenSentences = 0;
  let sentPackets = 0;
  let firstAudioAt = null, firstSubtitleAt = null;
  let ttsFirstMs = null;
  let ttsErrors = 0;
  const frameDurationMs = device?.audioFrameDurationMs || 60;
  const pacer = createDownlinkPacer({
    frameDurationMs,
    prebufferFrames: downlinkPrebufferFrames,
    pacing: downlinkPacing,
  });
  const pauses = createPlaybackPauseTracker(pacer);
  let ttsPrefetchCount = 0, ttsPrefetchHits = 0;
  const downlinkOpts = {
    encodeFrame: encodeStackChanFrame,
    opusMsgType: STACKCHAN_MSG.OPUS,
    codec: audioCodec,
    volume,
    pacer,
    drain: false,
    signal,
    logger,
    pacing: downlinkPacing,
    prebufferFrames: downlinkPrebufferFrames,
    expectedAudioEpoch: myEpoch,
  };
  const subtitleTimers = [];
  const clearSubtitleTimers = () => {
    while (subtitleTimers.length > 0) clearTimeout(subtitleTimers.pop());
  };
  const onSignalAbort = () => clearSubtitleTimers();
  signal?.addEventListener?.('abort', onSignalAbort, { once: true });
  let pendingPreAudioEndText = '';

  try {
    if (hasPreAudio) {
      const [preparedPackets] = await Promise.all([
        prepareDownlinkPackets(device, preAudio, { codec: audioCodec, volume, logger }),
        startDelayPromise,
      ]);
      if (!isAborted() && device.conn.readyState === 'open') {
        const rawChunks = cleanText
          ? extractSpokenSentences(cleanText, { maxChars: 2000, maxSentences: 30 }).sentences
          : [];
        const subtitleChunks = (rawChunks.length > 0 ? rawChunks : (cleanText ? [cleanText] : []))
          .map(formatSubtitle)
          .filter(Boolean);
        const firstSubtitle = subtitleChunks[0] ?? formatSubtitle(cleanText);
        sendTts('sentence_start', firstSubtitle);
        pendingPreAudioEndText = subtitleChunks[subtitleChunks.length - 1] ?? firstSubtitle;
        const totalDurationMs = Array.isArray(preparedPackets) && preparedPackets.length > 0
          ? preparedPackets.length * frameDurationMs
          : 0;
        if (subtitleChunks.length > 1 && downlinkPacing && totalDurationMs > 0) {
          const weights = subtitleChunks.map((c) => Math.max(1, c.length));
          const totalWeight = weights.reduce((sum, w) => sum + w, 0);
          let cumWeight = weights[0];
          for (let idx = 1; idx < subtitleChunks.length; idx += 1) {
            const delayMs = Math.max(1, Math.min(totalDurationMs - 1, Math.round((totalDurationMs * cumWeight) / totalWeight)));
            const chunkText = subtitleChunks[idx];
            const timer = setTimeout(() => {
              if (!isAborted() && device.conn.readyState === 'open') {
                sendTts('sentence_start', chunkText);
              }
            }, delayMs);
            timer.unref?.();
            subtitleTimers.push(timer);
            cumWeight += weights[idx];
          }
        }
        if (ttsFirstMs === null) ttsFirstMs = 0;
        sentPackets += await sendDownlinkAudio(device, preAudio, {
          ...downlinkOpts,
          ...(preparedPackets ? { preparedPackets } : {}),
          onFirstPacket: (at) => { firstAudioAt = at; },
        });
        spokenSentences = Math.max(1, subtitleChunks.length);
      }
    } else {
      const canSynth = Boolean(speechProvider?.configured && typeof speechProvider.synthesize === 'function');
      const synthOpts = buildTtsSynthOpts({ style, voice, rate, speed, pitch, speechProvider });
      if (lang) synthOpts.lang = lang;
      const useCache = sentence => device.audioFormat === 'opus' && ttsAudioCache?.accepts(sentence, cacheable);
      const prepareItem = async (sentence) => {
        if ((!canSynth && !useCache(sentence)) || isAborted() || device.conn.readyState !== 'open') return { audio: null, preparedPackets: null, synthMs: null };
        const synthStart = Date.now();
        try {
          if (useCache(sentence)) return await ttsAudioCache.prepare(sentence, { device, volume, synthOpts, signal, cacheable });
          return await prepareSpeechItem(sentence, { device, volume, synthOpts, speechProvider, audioCodec, logger,
            isAborted: () => isAborted() || device.conn.readyState !== 'open' });
        } catch (err) {
          return { audio: null, preparedPackets: null, synthMs: Math.max(0, Date.now() - synthStart), error: err };
        }
      };

      const allowDirectStream = canSynth && !useCache(items[0]) && canUseDirectStreamingTts({ device, speechProvider, audioCodec });
      const recordSpeakTtsFailure = (err) => {
        ttsErrors += 1;
        const ttsProvider = String(
          err?.provider
          || (typeof speechProvider?.getTtsProvider === 'function' ? speechProvider.getTtsProvider() : '')
          || (typeof speechProvider?.getProvider === 'function' ? speechProvider.getProvider() : '')
          || speechProvider?.provider
          || '',
        ).trim();
        const classified = classifySpeechError(err, { stage: 'tts', provider: ttsProvider });
        if (lastDiagnostics) {
          lastDiagnostics.lastTtsError = classified;
          if (!preservePrimaryError) lastDiagnostics.lastError = classified.summary;
        }
        logger.warn?.(`[stackchan-gateway] TTS synthesis failed (${classified.summary}): ${err?.message || err}`);
      };

      const queueAt = Date.now();
      const { jobs, fill: fillWindow } = createSentencePreparationWindow(items, prepareItem,
        () => !isAborted() && device.conn.readyState === 'open', () => { if (canSynth) ttsPrefetchCount += 1; });
      fillWindow(allowDirectStream ? 1 : 0, PREFETCH_AHEAD, 0);
      for (let i = 0; i < items.length; i += 1) {
        if (isAborted() || device.conn.readyState !== 'open') break;
        const sentence = items[i];
        const subtitle = formatSubtitle(sentence);
        if (i === 0 && allowDirectStream) {
          const chunk = pauses.startChunk(queueAt);
          let sentenceStarted = false;
          let handledByStream = false;
          try {
            const streamOut = await streamDirectTtsToDevice({
              device, text: sentence, synthOpts, speechProvider, audioCodec,
              volume, pacer,
              encodeFrame: encodeStackChanFrame, opusMsgType: STACKCHAN_MSG.OPUS,
              expectedAudioEpoch: myEpoch,
              signal,
              pacing: downlinkPacing,
              prebufferFrames: downlinkPrebufferFrames,
              drain: false,
              logger,
              onBeforeFirstPacket: async () => {
                await startDelayPromise;
                if (isAborted() || device.conn.readyState !== 'open') return false;
                sendTts('sentence_start', subtitle);
                sentenceStarted = true;
                return true;
              },
              onChunkStarted: () => agentTrace?.spokenChunks?.push(sentence),
              onFirstPacket: ({ firstPacketMs }) => {
                if (ttsFirstMs === null && typeof firstPacketMs === 'number') ttsFirstMs = firstPacketMs;
                const at = Date.now();
                firstAudioAt ??= at;
                chunk.firstPacket(at, at - firstPacketMs);
              },
            });
            if (streamOut.handled) {
              handledByStream = true;
              sentPackets += streamOut.sentPackets;
              if (sentenceStarted && !isAborted() && device.conn.readyState === 'open') {
                sendTts('sentence_end', subtitle);
                spokenSentences += 1;
              }
            }
          } catch (streamErr) {
            handledByStream = true;
            if (isAborted() || device.conn.readyState !== 'open') break;
            if (!sentenceStarted) {
              await startDelayPromise;
              if (isAborted() || device.conn.readyState !== 'open') break;
              sendTts('sentence_start', subtitle);
              sentenceStarted = true;
            }
            recordSpeakTtsFailure(streamErr);
            if (!isAborted() && device.conn.readyState === 'open') {
              sendTts('sentence_end', subtitle);
              spokenSentences += 1;
            }
          } finally { chunk.end(); }
          if (handledByStream) {
            continue;
          }
          fillWindow(0, 1, 0);
        }

        const job = jobs.get(i);
        if (!job) break;
        if (i > 0 && job.hasAudio) ttsPrefetchHits += 1;
        const prepared = await job.promise;
        jobs.delete(i);
        if (i === 0 && ttsFirstMs === null && typeof prepared.synthMs === 'number') ttsFirstMs = prepared.synthMs;
        if (i === 0) await startDelayPromise;
        if (isAborted() || device.conn.readyState !== 'open') break;
        fillWindow(i + 1, i + 1 + PREFETCH_AHEAD, i);
        sendTts('sentence_start', subtitle);
        if (prepared.error) {
          recordSpeakTtsFailure(prepared.error);
        } else if (prepared.preparedPackets?.length || prepared.audio?.length > 0) {
          const chunk = pauses.startChunk(queueAt);
          sentPackets += await sendDownlinkAudio(device, prepared.audio, {
            ...downlinkOpts,
            preparedPackets: prepared.preparedPackets,
            onFirstPacket: (at) => {
              agentTrace?.spokenChunks?.push(sentence);
              firstAudioAt ??= at;
              chunk.firstPacket(at, job.startedAt, job.readyAt);
            },
          });
          chunk.end();
        } else if (!canSynth) {
          firstSubtitleAt ??= Date.now(); agentTrace?.spokenChunks?.push(sentence);
        }
        if (isAborted() || device.conn.readyState !== 'open') break;
        sendTts('sentence_end', subtitle);
        spokenSentences += 1;
      }
    }
  } finally {
    if (sentPackets > 0) {
      device.downlinkPackets = (device.downlinkPackets || 0) + sentPackets;
      if (lastDiagnostics) {
        lastDiagnostics.lastTtsPackets = sentPackets;
        lastDiagnostics.lastTtsAt = new Date().toISOString();
        lastDiagnostics.lastTtsMuted = volume === 0;
        if (ttsErrors === 0) { lastDiagnostics.lastTtsError = null; syncDiagnosticsLastError(lastDiagnostics); }
      }
    }
    const connectedBeforeDrain = device.conn.readyState === 'open';
    if (connectedBeforeDrain && !isAborted()) await pacer.drain(signal);
    clearSubtitleTimers();
    if (!connectedBeforeDrain) hardwareCtrl?.stopPulse?.(device);
    if (connectedBeforeDrain && !isAborted() && device.conn.readyState === 'open') {
      if (hasPreAudio && spokenSentences > 0) sendTts('sentence_end', pendingPreAudioEndText);
      // Closing the audio channel ends the farewell in idle; tts:stop would restart the firmware mic.
      if (!device.sleepTransition) {
        if (preserveEmotion) notePhotoPosePlaybackStop(device, signal);
        sendTts('stop');
        if (!preserveEmotion && !physicalFeedback) {
          const nextState = postState || (device.listening ? 'listening' : 'idle');
          if (!skipFeedbackState && hardwareCtrl?.setFeedbackState) hardwareCtrl.setFeedbackState(device, nextState, { preservePendingPose: true });
          else device.conn.sendJson(buildEmotionMessage(resolveFirmwareEmotion(nextState === 'listening' ? 'curious' : (nextState === 'thinking' ? 'thinking' : 'neutral'), device)));
        }
      }
    }
    endPhysicalFeedback?.(isAborted()); startDelay.cancel();
    signal?.removeEventListener?.('abort', onSignalAbort);
    if (!physicalFeedback && device.audioEpoch === myEpoch) {
      device.activePlaybackText = '';
      device.onReplyPlayback?.(false);
    }
  }
  return {
    spokenSentences, sentPackets, ttsFirstMs, firstAudioAt, firstSubtitleAt, ttsErrors,
    ttsTotalMs: Math.max(0, Date.now() - speakStartAt),
    ttsMuted: sentPackets > 0 && volume === 0,
    ...pauses.getMetrics(),
    ttsPrefetchCount,
    ttsPrefetchHits,
    ttsMaxGapMs: pacer.getStats().maxGapMs,
  };
}
