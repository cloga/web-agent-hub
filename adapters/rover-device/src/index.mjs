import { isIP } from 'node:net';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { assertSafeLanRoverUrl, createWaveshareRoverClient, clampNumber } from './waveshare.mjs';
import { startPubsubWakeup } from './pubsubWakeup.mjs';
import { createLocalControlServer } from './localControlServer.mjs';

const DEFAULT_POLL_MS = 1000;
const MIN_POLL_MS = 250;
const MAX_DRIVE_DURATION_MS = 5000;
const MAX_WATCHDOG_MS = 500;
const DEFAULT_MIN_BATTERY_PCT = 15;
const MAX_COMMAND_RESULTS_PER_BEAT = 8;
const SAFE_CAMERA_ID_RE = /^[\w.-]{1,80}$/;
const SUPPORTED = ['drive', 'stop', 'dock', 'set_led', 'set_oled', 'get_diagnostics'];

function validateMountedCameraId(raw) {
  const clean = String(raw ?? '').trim();
  if (!clean) return '';
  if (!SAFE_CAMERA_ID_RE.test(clean) || isIP(clean)) {
    throw new Error('ROVER_MOUNTED_CAMERA_ID must be a registered camera deviceId (1-80 word/dot/hyphen chars, not an IP).');
  }
  return clean;
}

// Equal steps on both edges give the same area as a linear trapezoid.
function profileStep(duration, elapsed, continuing, stream) {
  const ramp = duration >= 240 ? Math.min(180, Math.floor(duration / 4)) : 0;
  if (!ramp) return { scale: 1, next: duration };
  const count = Math.round(ramp / 60);
  const tail = stream ? duration : duration - ramp;
  if ((continuing || elapsed >= ramp) && elapsed < tail) return { scale: 1, next: tail };
  const offset = elapsed < ramp ? 0 : tail;
  const index = Math.floor((elapsed - offset) * count / ramp);
  return {
    scale: (offset ? count - index : index + 1) / (count + 1),
    next: offset + Math.ceil((index + 1) * ramp / count),
  };
}

const yawOf = telemetry => Number.isFinite(telemetry?.imu?.yaw) ? telemetry.imu.yaw : null;

function chassisFailure(err) {
  if (err?.code === 'ROVER_HTTP_ERROR') return { ok: false, errorCode: err.code, error: '底盘 HTTP 请求失败。' };
  if (err?.code === 'ROVER_INVALID_PAYLOAD') return { ok: false, errorCode: err.code, error: '车灯参数无效。' };
  return { ok: false, errorCode: 'ROVER_UNREACHABLE', error: '底盘失联或遥测不可用。' };
}

export function createRoverDeviceAdapter({
  hubUrl = process.env.HUB_URL || '',
  hostToken = process.env.HUB_HOST_TOKEN || '',
  deviceId = process.env.ROVER_DEVICE_ID || `rover-${os.hostname().toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}`,
  displayName = process.env.ROVER_DISPLAY_NAME || '微雪越野小车',
  roverBaseUrl = process.env.ROVER_BASE_URL,
  mountedCameraId = process.env.ROVER_MOUNTED_CAMERA_ID || '',
  lanUrl = process.env.ROVER_LAN_URL || process.env.STACKCHAN_LAN_URL || '',
  pollIntervalMs = Number(process.env.ROVER_POLL_INTERVAL_MS || DEFAULT_POLL_MS),
  pubsubWakeup = !/^(0|false)$/i.test(process.env.ROVER_PUBSUB_WAKEUP || ''),
  WebSocketImpl = globalThis.WebSocket,
  fetchImpl = globalThis.fetch,
  roverClient = null,
  localControl = {},
  linearCalibrationScale = process.env.ROVER_LINEAR_CALIBRATION_SCALE || 1,
  yawDegPerRadSec = process.env.ROVER_YAW_DEG_PER_RAD_SEC || 57.3,
  nowMs = () => Math.floor(performance.now()),
  logger = console,
} = {}) {
  const cleanHubUrl = String(hubUrl || '').trim().replace(/\/+$/, '');
  const cleanToken = String(hostToken || '').trim();
  if (!cleanHubUrl) throw new Error('HUB_URL is required');
  if (!cleanToken) throw new Error('HUB_HOST_TOKEN is required');
  const resolvedMountedCameraId = validateMountedCameraId(mountedCameraId);

  const client = roverClient || createWaveshareRoverClient({ baseUrl: roverBaseUrl, fetchImpl });
  const calibration = {
    linearScale: clampNumber(linearCalibrationScale, 0.2, 3, 1),
    yawDegPerRadSec: clampNumber(yawDegPerRadSec, 15, 180, 57.3),
  };
  const headers = { 'Content-Type': 'application/json', 'X-Hub-Host-Token': cleanToken };
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const intervalMs = Math.max(MIN_POLL_MS, Number.isFinite(pollIntervalMs) ? pollIntervalMs : DEFAULT_POLL_MS);

  let activeSessionId = '';
  let lastTelemetry = null;
  let telemetryAt = -Infinity;
  let roverReachable = false;
  let lastError = '';
  let motionSeq = 0;
  let stopTimer = null;
  let stopAt = 0;
  let renewTimer = null;
  let motion = null;
  let telemetryController;
  let lastMotion = null;
  let moving = false;
  let pendingResults = [];
  let running = false;
  let heartbeatTimer = null;
  let activeUntil = 0;
  let stopWakeup;
  let beatController;
  let inFlightBeat = false;
  let flushRequested = false;

  function invalidateMotion() {
    clearTimeout(renewTimer);
    clearTimeout(stopTimer);
    renewTimer = stopTimer = null;
    telemetryController?.abort();
    return ++motionSeq;
  }

  async function sendStop(reason, seq) {
    const started = nowMs();
    try {
      await client.stop();
      if (seq === motionSeq) moving = false;
      return { ok: true, reason, chassisRttMs: Math.round(nowMs() - started) };
    } catch (err) {
      const failure = chassisFailure(err);
      lastError = failure.errorCode;
      logger.warn?.(`[rover-device] stop failed (${reason}): ${lastError}`);
      return failure;
    }
  }

  function emergencyStop(reason, failure) {
    const seq = invalidateMotion();
    const ending = motion;
    const stopped = sendStop(reason, seq);
    if (ending) {
      ending.freeze();
      // Settle the original failure before stop or post-motion telemetry can mask it.
      if (reason !== 'duration_complete') ending.finish(failure);
      // Don't block stop receipts on IMU I/O. A later command owns its own telemetry.
      void stopped.then(async result => {
        if (seq !== motionSeq) return;
        if (!result.ok) ending.finish(result);
        const post = ending.wait && ending.started && reason !== 'adapter_shutdown'
          ? await motionTelemetry(seq) : null;
        if (seq !== motionSeq) return;
        if (reason === 'duration_complete' && result.ok) ending.finish(result, post);
        else if (post) lastMotion = ending.summary(true, post);
      });
    }
    return stopped;
  }

  function motionTelemetry(seq) {
    telemetryController = new AbortController();
    return refreshTelemetry(seq, AbortSignal.any([telemetryController.signal, AbortSignal.timeout(300)]));
  }

  async function refreshTelemetry(forMotion, signal) {
    try {
      const fresh = await client.fetchTelemetry(signal);
      if (forMotion !== undefined && forMotion !== motionSeq) return null;
      signal?.throwIfAborted();
      lastTelemetry = fresh;
      telemetryAt = nowMs();
      roverReachable = true;
      lastError = '';
      return lastTelemetry;
    } catch (err) {
      if (forMotion !== undefined && forMotion !== motionSeq) return null;
      roverReachable = false;
      lastTelemetry = null;
      lastError = chassisFailure(err).errorCode;
      return null;
    }
  }

  async function drive(payload, signal, commandId, wait, stream) {
    const replacedExpiry = stopTimer ? stopAt : 0;
    const { velocity, angularVelocity = 0 } = payload;
    // A stream may change direction at cruise; an ordinary hold must match both axes.
    const continuing = !wait && replacedExpiry > nowMs() && motion?.acknowledged
      && (stream ? moving && motion.stream
        : motion.command.velocity === velocity && motion.command.angularVelocity === angularVelocity);
    const seq = invalidateMotion();
    motion?.finish();
    const durationMs = Math.round(clampNumber(payload.durationMs ?? 500, 50, MAX_DRIVE_DURATION_MS, 500));
    const watchdogTimeoutMs = Math.round(clampNumber(payload.watchdogTimeoutMs ?? MAX_WATCHDOG_MS, 50, MAX_WATCHDOG_MS, MAX_WATCHDOG_MS));
    const minBat = clampNumber(payload.minBatteryPct ?? DEFAULT_MIN_BATTERY_PCT, DEFAULT_MIN_BATTERY_PCT, 100, DEFAULT_MIN_BATTERY_PCT);
    const cancelled = { ok: false, errorCode: 'ROVER_CANCELLED', error: 'Drive cancelled.' };
    const lateAck = { ok: false, errorCode: 'ROVER_LATE_ACK', error: 'Drive acknowledgement arrived after stop.' };
    const timeout = { ok: false, errorCode: 'ROVER_TIMEOUT', error: 'Drive timed out.' };
    const done = Promise.withResolvers();
    let deadline, startedAtMs, startYawDeg = null, endedAt, waitTimer;
    let speed = 0, integrated = 0, lastWrite;
    let receipt;
    function integrate(now) {
      if (lastWrite !== undefined) integrated += speed * (now - lastWrite);
      lastWrite = now;
    }
    const current = motion = {
      wait, stream,
      get started() { return startedAtMs !== undefined; },
      freeze() {
        if (endedAt !== undefined) return;
        endedAt = nowMs();
        integrate(endedAt);
      },
      summary(interrupted, post) {
        const endYawDeg = yawOf(post);
        return {
          actualDurationMs: this.started ? endedAt - startedAtMs : 0, interrupted,
          startYawDeg, endYawDeg, yawSource: 'imu',
          measuredYawDeltaDeg: startYawDeg === null || endYawDeg === null ? null
            : Math.round((((endYawDeg - startYawDeg) % 360 + 540) % 360 - 180) * 10) / 10,
          estimatedDistanceCm: Math.round(integrated * calibration.linearScale / 10),
          distanceSource: 'calibrated_speed_integral', batteryPct: post?.batteryPct ?? null,
        };
      },
      finish(result = cancelled, post) {
        if (motion !== this) return;
        motion = null;
        clearTimeout(waitTimer);
        this.freeze();
        const summary = this.summary(!result.ok, post);
        if (this.started) lastMotion = summary;
        done.resolve({ ...(result.ok ? { ok: true } : result), data: { ...receipt, ...summary } });
      },
    };

    function armStop(expiry, reason) {
      clearTimeout(stopTimer);
      stopAt = expiry;
      const timer = setTimeout(() => {
        if (seq === motionSeq && stopTimer === timer) {
          if (current.started && !current.acknowledged) return emergencyStop('late_drive_ack', lateAck);
          return emergencyStop(reason, reason === 'watchdog' ? timeout : undefined);
        }
      }, expiry - nowMs());
      stopTimer = timer;
      return timer;
    }

    async function runSlice(previousExpiry) {
      try {
        return await slice(previousExpiry);
      } catch (err) {
        const failure = chassisFailure(err);
        if (seq === motionSeq) await emergencyStop('drive_error', failure);
        return failure;
      }
    }

    async function slice(previousExpiry) {
      if (seq !== motionSeq) return cancelled;
      const pre = wait && !current.started;
      if (pre || (roverReachable && nowMs() - telemetryAt >= 1000)) {
        // A hold can only borrow the unexpired guard. Stop before changing direction.
        if (!current.started && replacedExpiry) armStop(replacedExpiry, 'watchdog');
        if (!current.started && moving && !continuing) {
          const stopped = await sendStop('replacement', seq);
          if (seq !== motionSeq) return cancelled;
          if (!stopped.ok) {
            await emergencyStop('replacement_error', stopped);
            return stopped;
          }
        }
        const fresh = await motionTelemetry(seq);
        if (pre) startYawDeg = yawOf(fresh);
      }
      if (seq !== motionSeq) return cancelled;
      if (signal?.aborted) {
        await emergencyStop('cancelled');
        return cancelled;
      }
      const currentBat = lastTelemetry?.batteryPct;
      if (!roverReachable || !Number.isFinite(currentBat) || currentBat > 100 || currentBat < minBat) {
        const errorCode = roverReachable && Number.isFinite(currentBat) && currentBat <= 100
          ? 'ROVER_LOW_BATTERY' : lastError || 'ROVER_UNREACHABLE';
        const failure = { ok: false, errorCode, error: '电量过低或遥测不可用，已拒绝驱动并请求急停。' };
        await emergencyStop('low_battery', failure);
        return failure;
      }

      const now = nowMs();
      if (previousExpiry && now >= previousExpiry) {
        await emergencyStop('watchdog', timeout);
        return wait ? timeout : cancelled;
      }
      deadline ??= now + durationMs;
      startedAtMs ??= now;
      const step = profileStep(durationMs, now - startedAtMs, continuing, stream);
      const command = { velocity: velocity * step.scale, angularVelocity: angularVelocity * step.scale };
      const sliceMs = Math.min(deadline - now, watchdogTimeoutMs);
      const expiry = now + sliceMs;
      moving = velocity !== 0 || angularVelocity !== 0;
      integrate(now);
      speed = Math.abs(command.velocity);
      current.command = command;
      current.acknowledged = false;
      const timer = armStop(expiry, expiry === deadline ? 'duration_complete' : 'watchdog');
      const writeStarted = nowMs();
      const driven = await client.drive(command);
      const chassisRttMs = Math.round(nowMs() - writeStarted);
      if (seq !== motionSeq || stopTimer !== timer || nowMs() >= expiry) {
        // Reassert a stop after a late write, without cancelling a newer drive.
        if (seq === motionSeq) await emergencyStop('late_drive_ack', lateAck);
        else if (!stopTimer) await sendStop('late_drive_ack', seq);
        return lateAck;
      }
      current.acknowledged = true;
      if (expiry < deadline || step.next < durationMs) {
        // Leave renewal headroom even for a 50 ms watchdog. ACK latency is
        // part of this slice, never extra time added to its deadline.
        const renewAt = Math.min(startedAtMs + step.next,
          expiry < deadline ? expiry - Math.min(100, Math.floor(sliceMs / 2)) : deadline);
        renewTimer = setTimeout(async () => {
          const result = await runSlice(expiry);
          if (!result.ok) logger.warn?.({ event: 'rover.drive.renew_failed', commandId, errorCode: result.errorCode });
        }, Math.max(0, renewAt - nowMs()));
      }
      receipt ??= { ...driven, durationMs, effectiveDurationMs: durationMs, watchdogTimeoutMs, chassisRttMs };
      return { ok: true, data: receipt };
    }

    if (!wait) return runSlice(replacedExpiry);
    waitTimer = setTimeout(() => {
      if (motion === current) void emergencyStop('completion_timeout', timeout);
    }, durationMs + 700);
    void runSlice(replacedExpiry);
    return done.promise;
  }

  async function perform(action, payload, signal, commandId, wait = false, stream = false) {
    try {
      if (action === 'stop' || action === 'dock') {
        const res = await emergencyStop(action);
        return res.ok ? { ok: true, data: { stopped: true, protocol: 't1', left: 0, right: 0, chassisRttMs: res.chassisRttMs } } : res;
      }

      if (action === 'drive') {
        // Keep the manual controller's wider envelope, but never infer motion from malformed input.
        if (!Number.isFinite(payload.velocity) || Math.abs(payload.velocity) > 1
          || Object.keys(payload).some(key => !['velocity', 'angularVelocity', 'durationMs', 'watchdogTimeoutMs', 'minBatteryPct'].includes(key))
          || ('angularVelocity' in payload && (!Number.isFinite(payload.angularVelocity) || Math.abs(payload.angularVelocity) > 2))
          || ['durationMs', 'watchdogTimeoutMs', 'minBatteryPct'].some(key => key in payload && !Number.isInteger(payload[key]))) {
          await emergencyStop('invalid_drive');
          return { ok: false, errorCode: 'ROVER_INVALID_PAYLOAD', error: 'Invalid drive payload.' };
        }
        return drive(payload, signal, commandId, wait, stream);
      }

      if (action === 'set_led') {
        const res = await client.setLed({
          io4: payload.io4,
          io5: payload.io5,
          red: payload.red,
          green: payload.green,
          blue: payload.blue,
          brightness: payload.brightness,
        });
        return { ok: true, data: res };
      }

      if (action === 'set_oled') {
        const lineNum = payload.lineNum === undefined ? 0 : payload.lineNum;
        if (!Number.isInteger(lineNum) || lineNum < 0 || lineNum > 3 || typeof payload.text !== 'string'
          || payload.text.length > 24 || /[\x00-\x1f\x7f]/.test(payload.text)
          || Object.keys(payload).some(key => !['lineNum', 'text'].includes(key))) {
          return { ok: false, errorCode: 'ROVER_INVALID_PAYLOAD', error: 'Invalid OLED payload.' };
        }
        const res = await client.setOled({
          lineNum,
          text: payload.text,
        });
        return { ok: true, data: res };
      }

      if (action === 'bind_session') {
        activeSessionId = String(payload.sessionId || '').trim();
        return { ok: true, data: { sessionId: activeSessionId } };
      }

      if (action === 'get_diagnostics') {
        const fresh = await refreshTelemetry();
        return {
          ok: Boolean(fresh),
          ...(!fresh && { errorCode: lastError, error: '底盘遥测不可用。' }),
          data: {
            reachable: roverReachable,
            moving,
            batteryPct: fresh?.batteryPct,
            voltage: fresh?.voltage,
            tempC: fresh?.tempC,
            yawDeg: yawOf(fresh),
            lastMotion,
          },
        };
      }

      return { ok: false, errorCode: 'ROVER_UNSUPPORTED', error: 'Unsupported rover command.' };
    } catch (err) {
      const failure = chassisFailure(err);
      if (action === 'drive') await emergencyStop('drive_error', failure);
      return failure;
    }
  }

  async function executeCommand(cmd, signal) {
    const started = Date.now();
    const id = cmd?.commandId || cmd?.id;
    const commandId = typeof id === 'string' && /^cmd_[\w-]{1,100}$/.test(id) ? id : '';
    const action = SUPPORTED.includes(cmd?.action) || cmd?.action === 'bind_session' ? cmd.action : 'unknown';
    logger.info?.({ event: 'rover.command.received', commandId, action });
    const result = await perform(action, cmd?.payload ?? {}, signal, commandId);
    const entry = { event: 'rover.command.completed', commandId, action, ok: result.ok,
      errorCode: result.errorCode, elapsedMs: Date.now() - started };
    for (const key of ['left', 'right', 'io4', 'io5', 'pwm', 'chassisRttMs']) {
      if (Number.isFinite(result.data?.[key])) entry[key] = result.data[key];
    }
    if (result.ok) logger.info?.(entry);
    else logger.warn?.(entry);
    return { commandId, action, ...result, completedAt: new Date().toISOString() };
  }

  function buildHeartbeatPayload() {
    const nowIso = new Date().toISOString();
    const batch = pendingResults.slice(0, MAX_COMMAND_RESULTS_PER_BEAT);
    const battery = roverReachable && Number.isFinite(lastTelemetry?.batteryPct) ? { level: lastTelemetry.batteryPct } : null;
    return {
      batchCount: batch.length,
      body: {
        deviceId,
        kind: 'mobile_robot',
        supportedCommands: SUPPORTED,
        displayName,
        version: '0.1.0',
        startedAt,
        activeSessionId,
        ...(server && gatewayOrigin ? { lanUrl: gatewayOrigin } : {}),
        ...(resolvedMountedCameraId ? { mountedCameraId: resolvedMountedCameraId } : {}),
        hardwareReachable: roverReachable,
        connectedHardware: roverReachable
          ? [{ id: 'chassis', mode: 'wifi-http', listening: false, lastSeenAt: nowIso }]
          : [],
        hardwareHealth: {
          uptimeS: Math.floor((Date.now() - startedMs) / 1000),
          moving,
          ...(battery ? { battery } : {}),
          ...(typeof lastTelemetry?.voltage === 'number' ? { packVoltageV: lastTelemetry.voltage } : {}),
          ...(typeof lastTelemetry?.tempC === 'number' ? { tempC: lastTelemetry.tempC } : {}),
          ...(lastTelemetry?.imu ? { imu: lastTelemetry.imu } : {}),
        },
        ...(batch.length > 0 ? { commandResults: batch } : {}),
      },
    };
  }

  async function heartbeatOnce() {
    if (inFlightBeat) {
      flushRequested = true;
      return null;
    }
    inFlightBeat = true;
    clearTimeout(heartbeatTimer);
    beatController = new AbortController();
    const { signal } = beatController;
    try {
      if (!roverReachable || nowMs() - telemetryAt >= 1000) await refreshTelemetry();
      if (signal.aborted) return null;
      const { batchCount, body } = buildHeartbeatPayload();
      const res = await fetchImpl(`${cleanHubUrl}/api/devices/heartbeat`, {
        method: 'POST', headers, redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`Hub heartbeat HTTP ${res.status}`);
      const data = await res.json();
      if (batchCount > 0) {
        pendingResults = pendingResults.slice(batchCount);
      }
      const commands = Array.isArray(data?.commands) ? data.commands : [];
      for (const cmd of commands) {
        if (signal.aborted) break;
        pendingResults.push(await executeCommand(cmd, signal));
        activeUntil = Date.now() + 5000;
      }
      if (pendingResults.length && running) flushRequested = true;
      return data;
    } finally {
      inFlightBeat = false;
      if (running) {
        const delay = Date.now() < activeUntil ? Math.min(intervalMs, 300) : intervalMs;
        heartbeatTimer = setTimeout(wake, flushRequested ? 0 : delay);
        flushRequested = false;
      }
    }
  }

  function wake() {
    if (running) heartbeatOnce().catch(() => {
      if (running) logger.warn?.('[rover-device] heartbeat failed; retrying');
    });
  }

  const server = createLocalControlServer({
    ...localControl, hostToken: cleanToken, logger,
    health: () => ({ reachable: roverReachable, moving, batteryPct: lastTelemetry?.batteryPct ?? null,
      yawDeg: yawOf(lastTelemetry), calibration }),
    execute: (action, payload, wait, stream) => perform(action, payload, undefined, '', wait, stream),
  });
  let gatewayOrigin = '';
  if (server && lanUrl) {
    try {
      const origin = assertSafeLanRoverUrl(lanUrl);
      if (/^http:\/\/(?:127\.|localhost)/.test(origin)) throw new Error('Loopback is not a LAN gateway');
      gatewayOrigin = origin;
    } catch {
      logger.warn?.('[rover-device] invalid LAN console URL; cloud control only');
    }
  }

  function start() {
    if (running) return;
    running = true;
    server?.start();
    wake();
    if (pubsubWakeup && WebSocketImpl) {
      stopWakeup = startPubsubWakeup({ hubUrl: cleanHubUrl, headers, deviceId, fetchImpl, WebSocketImpl, wake, logger });
    }
  }

  async function stop() {
    running = false;
    flushRequested = false;
    stopWakeup?.();
    beatController?.abort();
    clearTimeout(heartbeatTimer);
    await Promise.all([emergencyStop('adapter_shutdown'), server?.stop()]);
  }

  return {
    deviceId,
    start,
    stop,
    heartbeatOnce,
    executeCommand,
    refreshTelemetry,
    localAddress: () => server?.address(),
    getState: () => ({
      deviceId,
      roverReachable,
      moving,
      lastTelemetry,
      lastError,
      activeSessionId,
      ...(resolvedMountedCameraId ? { mountedCameraId: resolvedMountedCameraId } : {}),
      pendingResultsCount: pendingResults.length,
    }),
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const adapter = createRoverDeviceAdapter();
  const shutdown = async (sig) => {
    console.log(`[rover-device] received ${sig}, stopping rover safely...`);
    await adapter.stop();
    process.exit(0);
  };
  process.on('SIGTERM', () => { shutdown('SIGTERM'); });
  process.on('SIGINT', () => { shutdown('SIGINT'); });
  console.log('[rover-device] starting');
  adapter.start();
}
