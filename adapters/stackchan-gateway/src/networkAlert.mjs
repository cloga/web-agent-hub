import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STACKCHAN_MSG, encodeStackChanFrame, buildTtsState, buildEmotionMessage } from './protocol.mjs';
import { prepareDownlinkPackets, sendDownlinkAudio } from './audioCodec.mjs';
import { resolveFirmwareEmotion } from './deviceSpeaker.mjs';
import { cancelPhotoPose } from './photoPose.mjs';

export const OFFLINE_ALERT_PHRASES = Object.freeze({
  offline: '网络断开了，我连不上云端，请检查一下网络。',
  recovered: '网络恢复了，我重新连上了。',
});

export const OFFLINE_ALERT_BUBBLES = Object.freeze({
  offline: '网络已断开，正在重连…',
  turnOffline: '网络已断开，请检查网络连接。',
  recovered: '网络已恢复',
});

export const OFFLINE_ALERT_LED = Object.freeze({ red: 168, green: 36, blue: 0 });
export const CLEAR_ALERT_LED = Object.freeze({ red: 0, green: 0, blue: 0 });

export const DEFAULT_OFFLINE_THRESHOLD = 3;
export const DEFAULT_SPEAK_COOLDOWN_MS = 120_000;
export const DEFAULT_TURN_SPEAK_COOLDOWN_MS = 15_000;

const NETWORK_ERR_CODES = new Set([
  'ENOTFOUND',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const NETWORK_ERR_RE = /ENOTFOUND|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EAI_AGAIN|fetch failed|ws_error|ws_closed|connect_failed|timed?\s*out|\btimeout\b|network/i;

export function isNetworkError(err, status = null) {
  const httpStatus = Number(status ?? err?.status ?? err?.statusCode);
  if (Number.isFinite(httpStatus) && httpStatus > 0) {
    if (httpStatus === 502 || httpStatus === 503 || httpStatus === 504 || httpStatus === 408) {
      return true;
    }
    if (httpStatus >= 400 && httpStatus < 500) {
      return false;
    }
  }
  const code = String(err?.code || err?.cause?.code || '').trim().toUpperCase();
  if (code && NETWORK_ERR_CODES.has(code)) return true;
  if (String(err?.name || '').trim() === 'AbortError') return true;
  const msg = typeof err === 'string'
    ? err
    : String(err?.message || err?.cause?.message || err?.error || '').trim();
  if (!msg) return false;
  return NETWORK_ERR_RE.test(msg);
}

function defaultCacheDir() {
  return path.join(os.homedir(), '.web-agent-hub', 'stackchan-offline-cues');
}

function hashKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 16);
}

export function createNetworkAlertController({
  speechProvider = null,
  audioCodec = null,
  getDevices = () => [],
  setLed = null,
  getVolume = () => null,
  stage = null,
  getActiveSession = () => null,
  cacheDir = defaultCacheDir(),
  offlineThreshold = DEFAULT_OFFLINE_THRESHOLD,
  speakCooldownMs = DEFAULT_SPEAK_COOLDOWN_MS,
  turnSpeakCooldownMs = DEFAULT_TURN_SPEAK_COOLDOWN_MS,
  downlinkPacing = true,
  downlinkPrebufferFrames = 5,
  enabled = true,
  now = () => Date.now(),
  logger = console,
} = {}) {
  const isEnabled = Boolean(enabled);
  const threshold = Math.max(1, Math.floor(Number(offlineThreshold) || DEFAULT_OFFLINE_THRESHOLD));
  const cooldownMs = Math.max(0, Number(speakCooldownMs) || 0);
  const turnCooldownMs = Math.max(0, Number(turnSpeakCooldownMs) || 0);
  const resolvedCacheDir = typeof cacheDir === 'string' ? cacheDir.trim() : '';

  const memoryCache = new Map(); // kind -> { key, packets }
  const inFlightWarm = new Map();

  let online = true;
  let alertActive = false;
  let consecutiveFailures = 0;
  let offlineSince = '';
  let lastError = '';
  let lastOfflineSpeakAt = 0;
  let lastTurnSpeakAt = 0;

  function getVoiceSignature(kind) {
    const provider = String(
      (typeof speechProvider?.getTtsProvider === 'function' ? speechProvider.getTtsProvider() : '')
      || (typeof speechProvider?.getProvider === 'function' ? speechProvider.getProvider() : '')
      || speechProvider?.provider
      || 'default',
    ).trim() || 'default';
    const voice = String(typeof speechProvider?.getVoice === 'function' ? speechProvider.getVoice() : '').trim();
    const speed = typeof speechProvider?.getSpeed === 'function' ? String(speechProvider.getSpeed() ?? 1) : '1';
    const pitch = typeof speechProvider?.getPitch === 'function' ? String(speechProvider.getPitch() ?? 0) : '0';
    return `${provider}:${voice}:${speed}:${pitch}:${OFFLINE_ALERT_PHRASES[kind] || kind}`;
  }

  function diskPathFor(kind) {
    if (!resolvedCacheDir) return '';
    return path.join(resolvedCacheDir, `${kind}.json`);
  }

  function loadFromDisk(kind) {
    const file = diskPathFor(kind);
    if (!file) return null;
    try {
      if (!fs.existsSync(file)) return null;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || !Array.isArray(parsed.packets) || parsed.packets.length === 0) return null;
      const packets = parsed.packets
        .filter((b64) => typeof b64 === 'string' && b64.length > 0)
        .map((b64) => Buffer.from(b64, 'base64'));
      if (packets.length === 0) return null;
      return { key: String(parsed.key || ''), packets };
    } catch {
      return null;
    }
  }

  function saveToDisk(kind, key, packets) {
    const file = diskPathFor(kind);
    if (!file || !Array.isArray(packets) || packets.length === 0) return;
    try {
      fs.mkdirSync(resolvedCacheDir, { recursive: true });
      const tmp = `${file}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({
        kind,
        key,
        keyHash: hashKey(key),
        phrase: OFFLINE_ALERT_PHRASES[kind] || '',
        cachedAt: new Date().toISOString(),
        packets: packets.map((buf) => Buffer.from(buf).toString('base64')),
      }), 'utf8');
      fs.renameSync(tmp, file);
    } catch (err) {
      logger?.debug?.(`[stackchan-network-alert] disk cache write skipped (${kind}): ${err?.message || err}`);
    }
  }

  // Hydrate disk-cached cues on startup so offline boot can still speak immediately.
  if (resolvedCacheDir) {
    for (const kind of ['offline', 'recovered']) {
      const diskHit = loadFromDisk(kind);
      if (diskHit) memoryCache.set(kind, diskHit);
    }
  }

  function getCachedPackets(kind) {
    const entry = memoryCache.get(kind);
    if (entry && Array.isArray(entry.packets) && entry.packets.length > 0) {
      return entry.packets;
    }
    const diskHit = loadFromDisk(kind);
    if (diskHit) {
      memoryCache.set(kind, diskHit);
      return diskHit.packets;
    }
    return null;
  }

  function warmCue(kind, { device = null, volume = null } = {}) {
    const phrase = OFFLINE_ALERT_PHRASES[kind];
    if (!isEnabled || !phrase || !speechProvider?.configured || typeof speechProvider.synthesize !== 'function') {
      return Promise.resolve(null);
    }
    const key = getVoiceSignature(kind);
    const existing = memoryCache.get(kind);
    if (existing && existing.key === key && existing.packets.length > 0) {
      return Promise.resolve(existing.packets);
    }
    if (inFlightWarm.has(kind)) return inFlightWarm.get(kind);

    const prepDevice = device
      ? {
        audioFormat: device.audioFormat || 'opus',
        audioSampleRate: device.audioSampleRate || 16000,
        audioChannels: device.audioChannels || 1,
        audioFrameDurationMs: device.audioFrameDurationMs || 60,
        mcpSupported: device.mcpSupported,
      }
      : {
        audioFormat: 'opus',
        audioSampleRate: 16000,
        audioChannels: 1,
        audioFrameDurationMs: 60,
        mcpSupported: true,
      };

    const task = (async () => {
      try {
        const synth = await speechProvider.synthesize(phrase);
        if (!synth?.audio?.length) return null;
        const packets = await prepareDownlinkPackets(prepDevice, synth.audio, {
          codec: audioCodec,
          volume: volume ?? getVolume?.(),
          logger,
        });
        if (Array.isArray(packets) && packets.length > 0) {
          memoryCache.set(kind, { key, packets });
          saveToDisk(kind, key, packets);
          return packets;
        }
        return null;
      } catch (err) {
        logger?.debug?.(`[stackchan-network-alert] cue warmup skipped (${kind}): ${err?.message || err}`);
        return null;
      } finally {
        inFlightWarm.delete(kind);
      }
    })();

    inFlightWarm.set(kind, task);
    return task;
  }

  function warmUp({ device = null, volume = null } = {}) {
    if (!isEnabled || !speechProvider?.configured) return Promise.resolve([]);
    return Promise.allSettled([
      warmCue('offline', { device, volume }),
      warmCue('recovered', { device, volume }),
    ]);
  }

  function listOpenDevices(targetDevice = null) {
    if (targetDevice) {
      return targetDevice?.conn?.readyState === 'open' ? [targetDevice] : [];
    }
    const raw = typeof getDevices === 'function' ? getDevices() : [];
    return Array.from(raw || []).filter((d) => d?.conn?.readyState === 'open');
  }

  function applyLed(rgb, deviceId = '') {
    if (typeof setLed !== 'function') return;
    try {
      setLed({ red: rgb.red, green: rgb.green, blue: rgb.blue, ...(deviceId ? { deviceId } : {}) });
    } catch { /* ignore */ }
  }

  async function deliverLocalCueToDevice(device, { kind, bubbleText, emotion, led, speakAudio = true }) {
    if (!device || device?.conn?.readyState !== 'open') return { ok: false, spoke: false };
    const applyVisuals = () => {
      if (device?.conn?.readyState !== 'open') return;
      if (led) applyLed(led, device.id);
      if (emotion) {
        try {
          cancelPhotoPose(device);
          device.conn.sendJson(buildEmotionMessage(resolveFirmwareEmotion(emotion, device)));
        } catch { /* ignore */ }
      }
    };
    const persistOfflineVisualsAfterTtsStop = () => {
      // Firmware tts:stop -> STANDBY resets RGB LED to (0,0,0) and emotion to neutral,
      // so re-apply the persistent offline amber-red LED and sad face afterward.
      if (kind === 'offline' && alertActive) applyVisuals();
      else if (kind === 'recovered' && led && device?.conn?.readyState === 'open') applyLed(led, device.id);
    };

    applyVisuals();

    const busy = Boolean(device._speakingNow || device.listening);
    const packets = speakAudio ? getCachedPackets(kind) : null;
    if (!speakAudio || busy || !Array.isArray(packets) || packets.length === 0) {
      if (bubbleText && !busy) {
        try {
          device.conn.sendJson(buildTtsState('start'));
          device.conn.sendJson(buildTtsState('sentence_start', bubbleText));
          device.conn.sendJson(buildTtsState('stop'));
        } catch { /* ignore */ }
        persistOfflineVisualsAfterTtsStop();
      }
      return { ok: true, spoke: false, bubbleOnly: !busy };
    }

    const epoch = (Number(device.audioEpoch) || 0) + 1;
    device.audioEpoch = epoch;
    device._speakingNow = true;
    try {
      device.conn.sendJson(buildTtsState('start'));
      device.conn.sendJson(buildTtsState('sentence_start', bubbleText || OFFLINE_ALERT_PHRASES[kind] || ''));
      await sendDownlinkAudio(device, Buffer.alloc(0), {
        encodeFrame: encodeStackChanFrame,
        opusMsgType: STACKCHAN_MSG.OPUS,
        codec: audioCodec,
        volume: getVolume?.(),
        preparedPackets: packets,
        pacing: downlinkPacing,
        prebufferFrames: downlinkPrebufferFrames,
        expectedAudioEpoch: epoch,
        drain: true,
        logger,
      });
      if (device?.conn?.readyState === 'open' && Number(device.audioEpoch || 0) === epoch) {
        device.conn.sendJson(buildTtsState('sentence_end', bubbleText || OFFLINE_ALERT_PHRASES[kind] || ''));
        device.conn.sendJson(buildTtsState('stop'));
        persistOfflineVisualsAfterTtsStop();
      }
      return { ok: true, spoke: true };
    } catch (err) {
      logger?.debug?.(`[stackchan-network-alert] local cue delivery failed (${kind}): ${err?.message || err}`);
      if (device?.conn?.readyState === 'open' && Number(device.audioEpoch || 0) === epoch) {
        try { device.conn.sendJson(buildTtsState('stop')); } catch { /* ignore */ }
        persistOfflineVisualsAfterTtsStop();
      }
      return { ok: false, spoke: false };
    } finally {
      device._speakingNow = false;
    }
  }

  async function broadcastOffline({ forceSpeak = false, targetDevice = null, bubbleText = OFFLINE_ALERT_BUBBLES.offline } = {}) {
    if (!isEnabled) return { ok: false, skipped: true };
    const ts = now();
    const canSpeak = forceSpeak || (ts - lastOfflineSpeakAt >= cooldownMs);
    if (canSpeak) lastOfflineSpeakAt = ts;

    stage?.updateSubtitle?.({
      author: '网络状态',
      text: bubbleText,
      emotion: 'sad',
      session: getActiveSession?.() || null,
    });

    const targets = listOpenDevices(targetDevice);
    if (targets.length === 0) return { ok: true, deviceCount: 0, spoke: false };
    const results = await Promise.all(
      targets.map((dev) => deliverLocalCueToDevice(dev, {
        kind: 'offline',
        bubbleText,
        emotion: 'sad',
        led: OFFLINE_ALERT_LED,
        speakAudio: canSpeak,
      })),
    );
    return { ok: true, deviceCount: targets.length, spoke: results.some((r) => r.spoke) };
  }

  async function broadcastRecovered() {
    if (!isEnabled) return { ok: false, skipped: true };
    stage?.updateSubtitle?.({
      author: '网络状态',
      text: OFFLINE_ALERT_BUBBLES.recovered,
      emotion: 'happy',
      session: getActiveSession?.() || null,
    });
    const targets = listOpenDevices();
    if (targets.length === 0) return { ok: true, deviceCount: 0, spoke: false };
    const results = await Promise.all(
      targets.map((dev) => deliverLocalCueToDevice(dev, {
        kind: 'recovered',
        bubbleText: OFFLINE_ALERT_BUBBLES.recovered,
        emotion: 'happy',
        led: CLEAR_ALERT_LED,
        speakAudio: true,
      })),
    );
    return { ok: true, deviceCount: targets.length, spoke: results.some((r) => r.spoke) };
  }

  function recordHeartbeatResult({ ok = false, status = null, error = '' } = {}) {
    if (!isEnabled) return getState();
    if (ok) {
      const wasAlertActive = alertActive;
      online = true;
      alertActive = false;
      consecutiveFailures = 0;
      offlineSince = '';
      lastError = '';
      if (wasAlertActive) {
        logger?.info?.('[stackchan-network-alert] cloud connectivity recovered; notifying connected device(s).');
        void broadcastRecovered();
      }
      return getState();
    }

    if (!isNetworkError(error, status)) {
      return getState();
    }

    consecutiveFailures += 1;
    lastError = String(error?.message || error || (status ? `HTTP ${status}` : 'network_error')).slice(0, 200);
    if (online && consecutiveFailures >= threshold) {
      online = false;
      alertActive = true;
      offlineSince = new Date(now()).toISOString();
      logger?.warn?.(`[stackchan-network-alert] cloud offline after ${consecutiveFailures} consecutive network failures (${lastError}).`);
      void broadcastOffline({ forceSpeak: false });
    }
    return getState();
  }

  async function notifyTurnNetworkError(device, { error = '' } = {}) {
    if (!isEnabled) return { ok: false, skipped: true };
    const ts = now();
    const errText = String(error?.message || error || 'network_error').slice(0, 200);
    if (errText) lastError = errText;
    alertActive = true;
    if (online) {
      online = false;
      offlineSince = new Date(ts).toISOString();
    }
    const canSpeak = ts - lastTurnSpeakAt >= turnCooldownMs;
    if (canSpeak) lastTurnSpeakAt = ts;

    stage?.updateSubtitle?.({
      author: '网络状态',
      text: OFFLINE_ALERT_BUBBLES.turnOffline,
      emotion: 'sad',
      session: getActiveSession?.() || null,
    });

    if (!device || device?.conn?.readyState !== 'open') {
      return { ok: true, deviceCount: 0, spoke: false };
    }
    const res = await deliverLocalCueToDevice(device, {
      kind: 'offline',
      bubbleText: OFFLINE_ALERT_BUBBLES.turnOffline,
      emotion: 'sad',
      led: OFFLINE_ALERT_LED,
      speakAudio: canSpeak,
    });
    return { ok: true, deviceCount: 1, spoke: res.spoke };
  }

  function onDeviceConnected(device) {
    if (!isEnabled || !alertActive || !device || device?.conn?.readyState !== 'open') return;
    void deliverLocalCueToDevice(device, {
      kind: 'offline',
      bubbleText: OFFLINE_ALERT_BUBBLES.offline,
      emotion: 'sad',
      led: OFFLINE_ALERT_LED,
      speakAudio: false,
    });
  }

  function getState() {
    return {
      online,
      alertActive,
      consecutiveFailures,
      offlineSince,
      lastError,
      cachedCues: {
        offline: Boolean(getCachedPackets('offline')),
        recovered: Boolean(getCachedPackets('recovered')),
      },
    };
  }

  return {
    warmCue,
    warmUp,
    recordHeartbeatResult,
    notifyTurnNetworkError,
    onDeviceConnected,
    getState,
  };
}

export function createGatewayNetworkAlert({
  options = {},
  speechProvider,
  audioCodec,
  devices,
  setLed,
  getVolume,
  stage,
  sessionRouter,
  downlinkPacing,
  downlinkPrebufferFrames,
  logger,
} = {}) {
  return options.networkAlertController || createNetworkAlertController({
    speechProvider,
    audioCodec,
    getDevices: () => devices.values(),
    setLed,
    getVolume,
    stage,
    getActiveSession: () => sessionRouter.getActiveSession(),
    ...(options.offlineCueCacheDir !== undefined ? { cacheDir: options.offlineCueCacheDir } : {}),
    ...(options.networkOfflineThreshold !== undefined ? { offlineThreshold: options.networkOfflineThreshold } : {}),
    ...(options.networkAlertCooldownMs !== undefined ? { speakCooldownMs: options.networkAlertCooldownMs } : {}),
    downlinkPacing,
    downlinkPrebufferFrames,
    enabled: options.networkAlert !== undefined
      ? Boolean(options.networkAlert)
      : !['0', 'false', 'off', 'no'].includes(String(process.env.STACKCHAN_NETWORK_ALERT ?? 'true').trim().toLowerCase()),
    logger,
  });
}

export async function speakErrorWithNetworkFallback({
  networkAlert,
  speakToDevice,
  device,
  message,
  err,
  signal,
} = {}) {
  const netErr = isNetworkError(err, err?.status);
  if (netErr && networkAlert && networkAlert.getState?.().online === false) {
    await networkAlert.notifyTurnNetworkError(device, { error: err });
    return;
  }
  const speakRes = await speakToDevice(device, message, {
    emotion: 'sad',
    ...(signal ? { signal } : {}),
    preservePrimaryError: true,
  }).catch(() => ({ ttsErrors: 1, sentPackets: 0 }));
  if (netErr && networkAlert && (speakRes?.ttsErrors > 0 || speakRes?.sentPackets === 0)) {
    await networkAlert.notifyTurnNetworkError(device, { error: err });
  }
}
