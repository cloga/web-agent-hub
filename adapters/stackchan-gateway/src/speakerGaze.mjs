/**
 * Speaker gaze estimation and per-device head posture controller for StackChan.
 * Zero external runtime dependencies; uses optional ffmpeg stdin/stdout for JPEG decoding.
 */

import { spawn } from 'node:child_process';
import {
  GAZE_ARBITRATION_MODES,
  DEFAULT_GAZE_ARBITRATION_MODE,
  normalizeGazeArbitrationMode,
} from './doaTelemetry.mjs';

export { GAZE_ARBITRATION_MODES, DEFAULT_GAZE_ARBITRATION_MODE, normalizeGazeArbitrationMode };
export const DEFAULT_GAZE_PITCH = 22;
export const DEFAULT_IDLE_PITCH = 8;
export const DEFAULT_DOA_VISUAL_MIN_DELTA_DEG = 6;
export const DEFAULT_CAPTURE_FAILURE_THRESHOLD = 2;
export const DEFAULT_CAPTURE_BACKOFF_MS = 90_000;

const GRID_COLS = 8;
const GRID_ROWS = 6;
const GRID_SIZE = GRID_COLS * GRID_ROWS;

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const isBuf = (v) => Buffer.isBuffer(v) || v instanceof Uint8Array;

function isSkinToneRgb(r, g, b) {
  const y = 0.299 * r + 0.587 * g + 0.114 * b;
  const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
  return y >= 45 && y <= 240 && cb >= 77 && cb <= 127 && cr >= 133 && cr <= 173;
}

export function estimateSpeakerGazeFromRgb(rgb, width, height, currentPose = { yaw: 0, pitch: DEFAULT_GAZE_PITCH }, opts = {}) {
  const curYaw = Number.isFinite(Number(currentPose?.yaw)) ? Number(currentPose.yaw) : 0;
  const curPitch = Number.isFinite(Number(currentPose?.pitch)) ? Number(currentPose.pitch) : DEFAULT_GAZE_PITCH;
  if (!isBuf(rgb) || !Number.isInteger(width) || !Number.isInteger(height) || width < 8 || height < 8 || rgb.length < width * height * 3) {
    return { found: false, yaw: curYaw, pitch: curPitch, cx: 0.5, cy: 0.5, coverage: 0 };
  }

  const cellCount = new Uint32Array(GRID_SIZE);
  const cellSumX = new Float64Array(GRID_SIZE);
  const cellSumY = new Float64Array(GRID_SIZE);
  for (let y = 0; y < height; y += 1) {
    const gy = Math.min(GRID_ROWS - 1, Math.floor((y * GRID_ROWS) / height));
    const ny = (y + 0.5) / height;
    const rowOffset = y * width * 3;
    for (let x = 0; x < width; x += 1) {
      const idx = rowOffset + x * 3;
      if (!isSkinToneRgb(rgb[idx], rgb[idx + 1], rgb[idx + 2])) continue;
      const cell = gy * GRID_COLS + Math.min(GRID_COLS - 1, Math.floor((x * GRID_COLS) / width));
      cellCount[cell] += 1;
      cellSumX[cell] += (x + 0.5) / width;
      cellSumY[cell] += ny;
    }
  }

  // Strongest 8-connected coarse cluster with slight upper-half preference.
  const visited = new Uint8Array(GRID_SIZE);
  const queue = new Int32Array(GRID_SIZE);
  let bestScore = 0, bestPixels = 0, bestSumX = 0, bestSumY = 0;
  for (let start = 0; start < GRID_SIZE; start += 1) {
    if (visited[start] || cellCount[start] === 0) continue;
    visited[start] = 1;
    let qHead = 0, qTail = 0, pixels = 0, score = 0, sumX = 0, sumY = 0;
    queue[qTail++] = start;
    while (qHead < qTail) {
      const c = queue[qHead++];
      const cxCell = c % GRID_COLS, cyCell = (c - cxCell) / GRID_COLS, cnt = cellCount[c];
      pixels += cnt;
      score += cnt * (cyCell < GRID_ROWS / 2 ? 1.15 : 1.0);
      sumX += cellSumX[c];
      sumY += cellSumY[c];
      for (let dy = -1; dy <= 1; dy += 1) {
        const nyCell = cyCell + dy;
        if (nyCell < 0 || nyCell >= GRID_ROWS) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const nxCell = cxCell + dx;
          if ((dx === 0 && dy === 0) || nxCell < 0 || nxCell >= GRID_COLS) continue;
          const nb = nyCell * GRID_COLS + nxCell;
          if (!visited[nb] && cellCount[nb] > 0) { visited[nb] = 1; queue[qTail++] = nb; }
        }
      }
    }
    if (score > bestScore) { bestScore = score; bestPixels = pixels; bestSumX = sumX; bestSumY = sumY; }
  }

  const coverage = bestPixels / (width * height);
  if (bestPixels === 0 || coverage < (opts.minCoverage ?? 0.012)) {
    return { found: false, yaw: curYaw, pitch: curPitch, cx: 0.5, cy: 0.5, coverage };
  }
  const cx = bestSumX / bestPixels, cy = bestSumY / bestPixels, damping = opts.damping ?? 0.65;
  const yaw = clamp(Math.round(curYaw + (cx - 0.5) * (opts.hfov ?? 56) * damping), -45, 45);
  const pitch = clamp(Math.round(curPitch + ((opts.targetCy ?? 0.42) - cy) * (opts.vfov ?? 42) * damping), 10, 42);
  return { found: true, yaw, pitch, cx, cy, coverage };
}

export function decodeJpegToRgb(jpegBuffer, { width = 64, height = 48, ffmpegPath = 'ffmpeg', timeoutMs = 2500 } = {}) {
  const expectedBytes = Number.isInteger(width) && Number.isInteger(height) ? width * height * 3 : 0;
  if (!isBuf(jpegBuffer) || jpegBuffer.length === 0 || expectedBytes <= 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false, child = null;
    const chunks = [];
    const finish = (result) => { if (settled) return; settled = true; clearTimeout(timer); resolve(result); };
    const timer = setTimeout(() => { try { child?.kill('SIGKILL'); } catch {} finish(null); }, timeoutMs);
    try {
      child = spawn(ffmpegPath, [
        '-hide_banner', '-loglevel', 'error', '-f', 'mjpeg', '-i', 'pipe:0',
        '-frames:v', '1', '-vf', `scale=${width}:${height}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
      ], { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch { return finish(null); }
    child.stdout?.on('data', (chunk) => chunks.push(chunk));
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      if (code !== 0) return finish(null);
      const out = Buffer.concat(chunks);
      finish(out.length >= expectedBytes ? out.subarray(0, expectedBytes) : null);
    });
    child.stdin?.on('error', () => {});
    try { child.stdin?.end(jpegBuffer); } catch { try { child.kill('SIGKILL'); } catch {} finish(null); }
  });
}

function extractJpegFromFrameResult(raw) {
  const frame = Array.isArray(raw) ? raw[raw.length - 1] : raw;
  const candidate = isBuf(frame) ? frame : (frame?.jpeg || frame?.data || null);
  return isBuf(candidate) && candidate.length > 0 ? candidate : null;
}

export function createSpeakerGazeController({
  moveHead,
  requestMcpPhoto = null,
  captureSilentFrame = null,
  setCameraStream = null,
  isCameraStreaming = null,
  waitForFrame = null,
  decodeJpeg = decodeJpegToRgb,
  isDeviceDoaActive = null,
  syncDoaStatus = null,
  enabled = true,
  visualTrackingEnabled = true,
  arbitrationMode = null,
  doaVisualMinDeltaDeg = DEFAULT_DOA_VISUAL_MIN_DELTA_DEG,
  defaultPitch = DEFAULT_GAZE_PITCH,
  idlePitch = DEFAULT_IDLE_PITCH,
  scanCooldownMs = 15_000,
  scanTimeoutMs = 3_500,
  captureFailureThreshold = DEFAULT_CAPTURE_FAILURE_THRESHOLD,
  captureBackoffMs = DEFAULT_CAPTURE_BACKOFF_MS,
  nowImpl = Date.now,
  logger = console,
} = {}) {
  const parseFiniteOr = (raw, fallback) => (
    raw !== '' && raw !== null && raw !== undefined && typeof raw !== 'boolean' && Number.isFinite(Number(raw))
      ? Number(raw) : fallback
  );
  const clampedDefaultPitch = clamp(Math.round(parseFiniteOr(defaultPitch, DEFAULT_GAZE_PITCH)), 8, 45);
  const clampedIdlePitch = clamp(Math.round(parseFiniteOr(idlePitch, DEFAULT_IDLE_PITCH)), 0, 45);
  const minVisualOverrideDeltaDeg = clamp(Math.round(parseFiniteOr(doaVisualMinDeltaDeg, DEFAULT_DOA_VISUAL_MIN_DELTA_DEG)), 0, 45);
  const failureThreshold = clamp(Math.round(parseFiniteOr(captureFailureThreshold, DEFAULT_CAPTURE_FAILURE_THRESHOLD)), 1, 20);
  const failureBackoffMs = Math.max(0, Math.round(parseFiniteOr(captureBackoffMs, DEFAULT_CAPTURE_BACKOFF_MS)));
  const now = typeof nowImpl === 'function' ? nowImpl : Date.now;
  const initialExplicitMode = normalizeGazeArbitrationMode(arbitrationMode);
  let currentArbitrationMode = initialExplicitMode || (visualTrackingEnabled ? DEFAULT_GAZE_ARBITRATION_MODE : 'doa_only');
  let runtimeArbitrationOverride = Boolean(initialExplicitMode);
  const devices = new Map();

  const makeDefaultState = () => ({
    yaw: 0, pitch: clampedDefaultPitch, lastSentYaw: null, lastSentPitch: null,
    lastState: '', thinkingFlip: false, lastVisualScanAt: 0, scanning: false,
    lastSource: 'state', lastDoaYaw: null, lastDoaAt: 0,
    lastVisualScan: null, turnVisualScan: null, turnVisualOverrodeDoa: false,
    turnHead: null, turnYawSynced: false,
    turnStartedAt: 0, visualOverrideCount: 0, pendingLeadTimer: null,
    consecutiveCaptureTimeouts: 0, visualBackoffUntil: 0,
  });

  const getOrCreate = (deviceId) => {
    const key = String(deviceId || 'default');
    let state = devices.get(key);
    if (!state) {
      state = makeDefaultState();
      devices.set(key, state);
    }
    return state;
  };

  const peekState = (deviceId) => devices.get(String(deviceId || 'default')) || makeDefaultState();

  const isDoaYawActiveForDevice = (device) => (
    currentArbitrationMode !== 'visual_only'
    && typeof isDeviceDoaActive === 'function'
    && Boolean(isDeviceDoaActive(device))
  );

  const cancelLeadTimer = (st) => {
    if (st?.pendingLeadTimer) {
      clearTimeout(st.pendingLeadTimer);
      st.pendingLeadTimer = null;
    }
  };

  const getArbitrationMode = () => currentArbitrationMode;

  const setArbitrationMode = (mode) => {
    const normalized = normalizeGazeArbitrationMode(mode);
    if (!normalized) {
      return { ok: false, error: `Invalid arbitrationMode; expected one of: ${GAZE_ARBITRATION_MODES.join(', ')}` };
    }
    currentArbitrationMode = normalized;
    runtimeArbitrationOverride = true;
    if (normalized === 'doa_only') {
      for (const st of devices.values()) cancelLeadTimer(st);
    }
    return { ok: true, arbitrationMode: currentArbitrationMode };
  };

  const recordDoaYaw = (deviceId, rawYaw, { at = Date.now(), turned = true, applyToPose = true } = {}) => {
    const parsedYaw = parseFiniteOr(rawYaw, null);
    if (parsedYaw === null) return null;
    const st = getOrCreate(deviceId);
    const clampedYaw = clamp(Math.round(parsedYaw), -45, 45);
    st.lastDoaYaw = clampedYaw;
    st.lastDoaAt = Number.isFinite(Number(at)) ? Number(at) : Date.now();
    if (turned && applyToPose && currentArbitrationMode !== 'visual_only') {
      st.yaw = clampedYaw;
      st.lastSentYaw = clampedYaw;
      st.lastSource = 'doa';
      st.turnYawSynced = true;
      if (!st.turnHead || (st.turnHead.source !== 'visual' && st.turnHead.source !== 'manual')) {
        st.turnHead = { yaw: clampedYaw, source: 'doa', visualOverrodeDoa: false };
      }
    }
    return { yaw: st.yaw, lastDoaYaw: st.lastDoaYaw, lastSource: st.lastSource };
  };

  const beginTurn = (deviceId) => {
    const st = getOrCreate(deviceId);
    cancelLeadTimer(st);
    st.turnStartedAt = Date.now();
    st.turnVisualScan = null;
    st.turnVisualOverrodeDoa = false;
    st.turnHead = null;
    st.turnYawSynced = false;
  };

  const getTarget = (deviceId) => {
    const st = peekState(deviceId);
    return {
      yaw: st.yaw,
      pitch: st.pitch,
      lastVisualScanAt: st.lastVisualScanAt,
      enabled: Boolean(enabled),
      lastSource: st.lastSource,
      arbitrationMode: currentArbitrationMode,
      visualOverrideCount: st.visualOverrideCount,
      lastVisualScan: st.lastVisualScan ? { ...st.lastVisualScan } : null,
    };
  };

  const buildSnapshot = (st, visualSlot, overrodeFlag, headOverride = null) => ({
    arbitrationMode: currentArbitrationMode,
    visualOverrideCount: st.visualOverrideCount,
    visual: visualSlot
      ? {
        attempted: Boolean(visualSlot.attempted),
        found: Boolean(visualSlot.found),
        yaw: visualSlot.yaw ?? null,
        latencyMs: visualSlot.latencyMs ?? null,
        reason: visualSlot.reason || '',
      }
      : {
        attempted: false,
        found: false,
        yaw: null,
        latencyMs: null,
        reason: currentArbitrationMode === 'doa_only' ? 'doa_only' : 'not_run',
      },
    finalHead: headOverride
      ? {
        yaw: headOverride.yaw,
        source: headOverride.source,
        visualOverrodeDoa: Boolean(headOverride.visualOverrodeDoa || overrodeFlag),
      }
      : {
        yaw: st.yaw,
        source: st.lastSource,
        visualOverrodeDoa: Boolean(overrodeFlag),
      },
  });

  const getDeviceTelemetry = (deviceId) => {
    const st = peekState(deviceId);
    return buildSnapshot(st, st.lastVisualScan, st.lastVisualScan?.visualOverrodeDoa);
  };

  const getTurnSnapshot = (deviceId) => {
    const st = peekState(deviceId);
    return buildSnapshot(st, st.turnVisualScan, st.turnVisualOverrodeDoa, st.turnHead);
  };

  const setTarget = (deviceId, { yaw, pitch, source = '' } = {}) => {
    const st = getOrCreate(deviceId);
    if (yaw !== undefined && yaw !== null && Number.isFinite(Number(yaw))) st.yaw = clamp(Math.round(Number(yaw)), -45, 45);
    if (pitch !== undefined && pitch !== null && Number.isFinite(Number(pitch))) st.pitch = clamp(Math.round(Number(pitch)), 0, 60);
    st.lastSentYaw = st.yaw;
    st.lastSentPitch = st.pitch;
    if (source && ['doa', 'visual', 'manual', 'state'].includes(source)) {
      st.lastSource = source;
      if (source === 'manual') {
        st.turnYawSynced = true;
        st.turnHead = { yaw: st.yaw, source: 'manual', visualOverrodeDoa: false };
      }
    }
    return { yaw: st.yaw, pitch: st.pitch };
  };

  const nudgeTarget = (deviceId, { deltaYaw = 0, deltaPitch = 0 } = {}) => {
    const st = getOrCreate(deviceId);
    st.yaw = clamp(Math.round(st.yaw + (Number(deltaYaw) || 0)), -45, 45);
    st.pitch = clamp(Math.round(st.pitch + (Number(deltaPitch) || 0)), 8, 45);
    st.lastSentYaw = st.yaw;
    st.lastSentPitch = st.pitch;
    st.lastSource = 'manual';
    st.turnYawSynced = true;
    st.turnHead = { yaw: st.yaw, source: 'manual', visualOverrodeDoa: false };
    moveHead?.({ yaw: st.yaw, pitch: st.pitch, speed: 180, deviceId });
    return { yaw: st.yaw, pitch: st.pitch };
  };

  const resetTarget = (deviceId) => {
    const st = getOrCreate(deviceId);
    st.yaw = 0; st.pitch = clampedDefaultPitch; st.lastSentYaw = 0; st.lastSentPitch = clampedDefaultPitch;
    st.lastSource = 'manual';
    st.turnYawSynced = true;
    st.turnHead = { yaw: 0, source: 'manual', visualOverrodeDoa: false };
    moveHead?.({ yaw: 0, pitch: clampedDefaultPitch, speed: 180, deviceId });
    return { yaw: 0, pitch: clampedDefaultPitch };
  };

  const applyStatePosture = (device, state, { force = false, pan = null, tilt = null } = {}) => {
    const hasExplicitPan = pan !== null && pan !== undefined && pan !== '' && typeof pan !== 'boolean' && Number.isFinite(Number(pan));
    const hasExplicitTilt = tilt !== null && tilt !== undefined && tilt !== '' && typeof tilt !== 'boolean' && Number.isFinite(Number(tilt));
    const hasExplicitMotion = hasExplicitPan || hasExplicitTilt;
    if ((!enabled && !hasExplicitMotion) || !device || device?.conn?.readyState !== 'open') return false;
    const st = getOrCreate(device.id);
    const normState = String(state || '').toLowerCase();
    const doaControlsYaw = !hasExplicitMotion && isDoaYawActiveForDevice(device);
    const preserveFirmwareYaw = doaControlsYaw && !st.turnYawSynced && st.lastSource !== 'visual' && st.lastSource !== 'manual';

    let desired = null;
    if (hasExplicitMotion) {
      desired = {
        yaw: hasExplicitPan ? clamp(Math.round(Number(pan)), -90, 90) : st.yaw,
        pitch: hasExplicitTilt ? clamp(Math.round(Number(tilt)), 0, 90) : st.pitch,
        speed: 200,
      };
      st.lastSource = 'manual';
      st.turnYawSynced = true;
      st.turnHead = { yaw: desired.yaw, source: 'manual', visualOverrodeDoa: false };
    } else if (normState === 'listening') {
      // When firmware DOA controls yaw, send pitch-only (firmware yaw=-9999) so listening
      // never snaps to a stale yaw or triggers firmware's 1500ms manual-pause blackout.
      desired = doaControlsYaw
        ? { pitch: st.pitch, speed: 220 }
        : { yaw: st.yaw, pitch: st.pitch, speed: 220 };
    } else if (normState === 'thinking') {
      if (st.lastState !== 'thinking') st.thinkingFlip = !st.thinkingFlip;
      desired = preserveFirmwareYaw
        ? { pitch: clamp(st.pitch + 4, 10, 42), speed: 150 }
        : { yaw: clamp(st.yaw + (st.thinkingFlip ? 8 : -8), -45, 45), pitch: clamp(st.pitch + 4, 10, 42), speed: 150 };
    } else if (normState === 'speaking') {
      desired = preserveFirmwareYaw
        ? { pitch: st.pitch, speed: 180 }
        : { yaw: st.yaw, pitch: st.pitch, speed: 180 };
    } else if (normState === 'error') {
      desired = preserveFirmwareYaw
        ? { pitch: clamp(st.pitch - 4, 8, 42), speed: 160 }
        : { yaw: st.yaw, pitch: clamp(st.pitch - 4, 8, 42), speed: 160 };
    } else if (normState === 'idle' || normState === 'standby') {
      desired = { yaw: 0, pitch: clampedIdlePitch, speed: 120 };
      st.lastSource = 'state';
    } else {
      return false;
    }

    const yawMatches = desired.yaw === undefined || (st.lastSentYaw !== null && Math.abs(desired.yaw - st.lastSentYaw) < 2);
    const pitchMatches = st.lastSentPitch !== null && Math.abs(desired.pitch - st.lastSentPitch) < 2;
    if (!force && yawMatches && pitchMatches) {
      st.lastState = normState;
      return false;
    }

    if (desired.yaw !== undefined) st.lastSentYaw = desired.yaw;
    st.lastSentPitch = desired.pitch;
    st.lastState = normState;
    moveHead?.({ ...(desired.yaw !== undefined ? { yaw: desired.yaw } : {}), pitch: desired.pitch, speed: desired.speed, deviceId: device.id });
    return true;
  };

  const trackSpeakerVisually = async (device, { force = false, doaYaw = null, syncDoa = syncDoaStatus } = {}) => {
    const key = String(device?.id || 'default');
    const st = getOrCreate(device?.id);
    const startedAt = Date.now();
    const recordScan = ({ attempted, found, yaw = null, reason = '', visualOverrodeDoa = false }) => {
      const entry = {
        at: Date.now(),
        attempted: Boolean(attempted),
        found: Boolean(found),
        yaw: found && Number.isFinite(Number(yaw)) ? Math.round(Number(yaw)) : null,
        latencyMs: attempted ? Math.max(0, Date.now() - startedAt) : 0,
        reason: String(reason || ''),
        visualOverrodeDoa: Boolean(visualOverrodeDoa),
      };
      st.lastVisualScan = entry;
      st.turnVisualScan = entry;
      if (visualOverrodeDoa) st.turnVisualOverrodeDoa = true;
      return entry;
    };

    if (currentArbitrationMode === 'doa_only') {
      recordScan({ attempted: false, found: false, reason: 'doa_only' });
      return { ok: false, found: false, yaw: st.yaw, pitch: st.pitch, reason: 'doa_only' };
    }
    const visualAllowed = Boolean(enabled) && (Boolean(visualTrackingEnabled) || runtimeArbitrationOverride);
    if (!visualAllowed) {
      recordScan({ attempted: false, found: false, reason: 'disabled' });
      return { ok: false, found: false, yaw: st.yaw, pitch: st.pitch, reason: 'disabled' };
    }
    if (!device || device?.conn?.readyState !== 'open' || !device.mcpSupported) {
      recordScan({ attempted: false, found: false, reason: 'device_unavailable' });
      return { ok: false, found: false, yaw: st.yaw, pitch: st.pitch, reason: 'device_unavailable' };
    }
    const hasSilentCapture = typeof captureSilentFrame === 'function';
    const hasLegacyStream = typeof setCameraStream === 'function' && typeof waitForFrame === 'function';
    if (!hasSilentCapture && !hasLegacyStream && (typeof requestMcpPhoto !== 'function' || typeof waitForFrame !== 'function')) {
      recordScan({ attempted: false, found: false, reason: 'capture_unavailable' });
      return { ok: false, found: false, yaw: st.yaw, pitch: st.pitch, reason: 'capture_unavailable' };
    }
    if (st.scanning) {
      return { ok: false, found: false, yaw: st.yaw, pitch: st.pitch, reason: 'scan_in_progress' };
    }

    const nowMs = now();
    if (!force && st.visualBackoffUntil > 0) {
      if (nowMs < st.visualBackoffUntil) {
        recordScan({ attempted: false, found: false, reason: 'capture_backoff' });
        return { ok: false, found: false, yaw: st.yaw, pitch: st.pitch, reason: 'capture_backoff' };
      }
      st.visualBackoffUntil = 0;
      st.consecutiveCaptureTimeouts = 0;
    }
    if (!force && st.lastVisualScanAt > 0 && nowMs - st.lastVisualScanAt < scanCooldownMs) {
      recordScan({ attempted: false, found: false, reason: 'cooldown' });
      return { ok: false, found: false, yaw: st.yaw, pitch: st.pitch, reason: 'cooldown' };
    }

    st.scanning = true;
    st.lastVisualScanAt = nowMs;
    let startedLegacyStream = false;
    let liveDoaTurnedThisTurn = false;
    try {
      if (currentArbitrationMode === 'doa_then_visual') {
        if (doaYaw !== null && doaYaw !== undefined && Number.isFinite(Number(doaYaw))) {
          recordDoaYaw(key, doaYaw, { at: nowMs, turned: true });
          liveDoaTurnedThisTurn = true;
        } else if (typeof syncDoa === 'function') {
          try {
            const liveDoa = await syncDoa(device);
            if (device?.conn?.readyState !== 'open' || devices.get(key) !== st) {
              return { ok: false, found: false, yaw: st.yaw, pitch: st.pitch, reason: 'device_disconnected' };
            }
            if (liveDoa?.active && liveDoa.yaw !== null && liveDoa.yaw !== undefined && Number.isFinite(Number(liveDoa.yaw))) {
              const turned = Boolean(liveDoa.turned);
              if (turned) {
                recordDoaYaw(key, liveDoa.yaw, { at: Date.now(), turned: true });
                liveDoaTurnedThisTurn = true;
              } else {
                // DOA did not turn on this utterance; align camera base yaw to physical servo pose (e.g. 0 after idle).
                st.yaw = st.lastSentYaw !== null ? clamp(Math.round(st.lastSentYaw), -45, 45) : 0;
              }
            }
          } catch { /* best-effort live DOA sync */ }
        }
      }

      let jpeg;
      if (hasSilentCapture) {
        const result = await captureSilentFrame(device, { timeoutMs: scanTimeoutMs });
        if (!result.jpeg) {
          const reason = result.reason || 'no_frame';
          if (reason === 'silent_capture_timeout' && failureBackoffMs > 0) {
            st.consecutiveCaptureTimeouts += 1;
            if (st.consecutiveCaptureTimeouts >= failureThreshold) {
              st.visualBackoffUntil = now() + failureBackoffMs;
              logger?.warn?.(`[speaker-gaze] ${key}: ${st.consecutiveCaptureTimeouts} consecutive silent_capture_timeout failures; backing off visual gaze for ${Math.round(failureBackoffMs / 1000)}s`);
            }
          }
          recordScan({ attempted: true, found: false, reason });
          return { ok: false, found: false, yaw: st.yaw, pitch: st.pitch, reason };
        }
        st.consecutiveCaptureTimeouts = 0;
        st.visualBackoffUntil = 0;
        jpeg = result.jpeg;
      } else if (hasLegacyStream) {
        const alreadyStreaming = Boolean(typeof isCameraStreaming === 'function' && isCameraStreaming());
        if (!alreadyStreaming) {
          const ctrlRes = await setCameraStream({ enabled: true, intervalMs: 300, quality: 30, maxDurationSec: 10, deviceId: device.id });
          if (ctrlRes === false || ctrlRes?.ok === false || ctrlRes?.deviceCount === 0) {
            recordScan({ attempted: true, found: false, reason: 'capture_rejected' });
            return { ok: false, found: false, yaw: st.yaw, pitch: st.pitch, reason: 'capture_rejected' };
          }
          startedLegacyStream = true;
        }
        jpeg = extractJpegFromFrameResult(await waitForFrame(nowMs, { seconds: 5, maxFrames: 1, timeoutMs: scanTimeoutMs, deviceId: device?.id || '' }));
      } else {
        if ((await requestMcpPhoto(device, 'Locate speaker face for gaze alignment.')) === false) {
          recordScan({ attempted: true, found: false, reason: 'capture_rejected' });
          return { ok: false, found: false, yaw: st.yaw, pitch: st.pitch, reason: 'capture_rejected' };
        }
        jpeg = extractJpegFromFrameResult(await waitForFrame(nowMs, { seconds: 5, maxFrames: 1, timeoutMs: scanTimeoutMs, deviceId: device?.id || '' }));
      }
      if (!jpeg) {
        recordScan({ attempted: true, found: false, reason: 'no_frame' });
        return { ok: false, found: false, yaw: st.yaw, pitch: st.pitch, reason: 'no_frame' };
      }

      const rgb = await decodeJpeg(jpeg, { width: 64, height: 48 });
      if (!rgb) {
        recordScan({ attempted: true, found: false, reason: 'decode_failed' });
        return { ok: false, found: false, yaw: st.yaw, pitch: st.pitch, reason: 'decode_failed' };
      }

      if (device?.conn?.readyState !== 'open' || devices.get(key) !== st) {
        return { ok: false, found: false, yaw: st.yaw, pitch: st.pitch, reason: 'device_disconnected' };
      }

      const gaze = estimateSpeakerGazeFromRgb(rgb, 64, 48, { yaw: st.yaw, pitch: st.pitch });
      if (!gaze.found) {
        // Never snap back to 0 deg when face is not found — preserve DOA or prior yaw.
        recordScan({ attempted: true, found: false, reason: 'no_face' });
        return { ok: true, found: false, yaw: st.yaw, pitch: st.pitch, reason: 'no_face' };
      }

      const hadActiveDoa = currentArbitrationMode === 'doa_then_visual'
        && (liveDoaTurnedThisTurn || st.lastSource === 'doa');
      const yawDeltaFromCurrent = Math.abs(gaze.yaw - st.yaw);
      const pitchDeltaFromCurrent = Math.abs(gaze.pitch - st.pitch);

      if (hadActiveDoa && yawDeltaFromCurrent < minVisualOverrideDeltaDeg && pitchDeltaFromCurrent < 4) {
        recordScan({ attempted: true, found: true, yaw: gaze.yaw, reason: 'within_doa_deadband', visualOverrodeDoa: false });
        return { ok: true, found: true, yaw: st.yaw, pitch: st.pitch, reason: 'within_doa_deadband', visualOverrodeDoa: false };
      }

      st.yaw = gaze.yaw; st.pitch = gaze.pitch;
      if (!force && (st.lastState === 'idle' || st.lastState === 'standby')) {
        recordScan({ attempted: true, found: true, yaw: gaze.yaw, reason: 'deferred_idle', visualOverrodeDoa: false });
        return { ok: true, found: true, yaw: gaze.yaw, pitch: gaze.pitch, deferred: true };
      }
      const visualOverrodeDoa = Boolean(hadActiveDoa && yawDeltaFromCurrent >= minVisualOverrideDeltaDeg);
      if (visualOverrodeDoa) st.visualOverrideCount += 1;
      st.lastSource = 'visual';
      st.turnYawSynced = true;
      st.turnHead = { yaw: gaze.yaw, source: 'visual', visualOverrodeDoa };
      st.lastSentYaw = gaze.yaw; st.lastSentPitch = gaze.pitch;
      recordScan({ attempted: true, found: true, yaw: gaze.yaw, reason: visualOverrodeDoa ? 'visual_override_doa' : 'ok', visualOverrodeDoa });
      moveHead?.({ yaw: gaze.yaw, pitch: gaze.pitch, speed: 180, deviceId: device.id });
      return { ok: true, found: true, yaw: gaze.yaw, pitch: gaze.pitch, source: 'visual', visualOverrodeDoa };
    } catch (err) {
      logger?.warn?.('[speaker-gaze] visual tracking failed:', err?.message || err);
      recordScan({ attempted: true, found: false, reason: 'error' });
      return { ok: false, found: false, yaw: st.yaw, pitch: st.pitch, reason: 'error' };
    } finally {
      if (startedLegacyStream && typeof setCameraStream === 'function' && !(typeof isCameraStreaming === 'function' && isCameraStreaming())) {
        try { await setCameraStream({ enabled: false, deviceId: device.id }); } catch { /* ignore */ }
      }
      st.scanning = false;
    }
  };

  const scheduleTurnVisualTrack = (device, { delayMs = 0, shouldStillRun = null, syncDoa = syncDoaStatus } = {}) => {
    if (!device || currentArbitrationMode === 'doa_only') return false;
    const st = getOrCreate(device.id);
    cancelLeadTimer(st);
    const waitMs = currentArbitrationMode === 'doa_then_visual' ? Math.max(0, Math.round(Number(delayMs) || 0)) : 0;
    const runNow = () => {
      st.pendingLeadTimer = null;
      if (device?.conn?.readyState !== 'open' || devices.get(String(device.id || 'default')) !== st) return;
      if (typeof shouldStillRun === 'function' && !shouldStillRun()) return;
      void trackSpeakerVisually(device, { syncDoa });
    };
    if (waitMs <= 0) {
      runNow();
      return true;
    }
    st.pendingLeadTimer = setTimeout(runNow, waitMs);
    st.pendingLeadTimer.unref?.();
    return true;
  };

  return {
    getTarget,
    setTarget,
    nudgeTarget,
    resetTarget,
    applyStatePosture,
    trackSpeakerVisually,
    scheduleTurnVisualTrack,
    getArbitrationMode,
    setArbitrationMode,
    recordDoaYaw,
    beginTurn,
    getDeviceTelemetry,
    getTurnSnapshot,
    clearDevice: (deviceId) => {
      const key = String(deviceId || 'default');
      cancelLeadTimer(devices.get(key));
      devices.delete(key);
    },
  };
}
