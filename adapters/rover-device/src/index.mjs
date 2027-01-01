import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { createWaveshareRoverClient, clampNumber } from './waveshare.mjs';

const DEFAULT_POLL_MS = 3000;
const MIN_POLL_MS = 1000;
const MAX_DRIVE_DURATION_MS = 5000;
const MAX_WATCHDOG_MS = 500;
const DEFAULT_MIN_BATTERY_PCT = 15;
const MAX_COMMAND_RESULTS_PER_BEAT = 8;

export function createRoverDeviceAdapter({
  hubUrl = process.env.HUB_URL || '',
  hostToken = process.env.HUB_HOST_TOKEN || '',
  deviceId = process.env.ROVER_DEVICE_ID || `rover-${os.hostname().toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}`,
  displayName = process.env.ROVER_DISPLAY_NAME || '微雪越野小车',
  roverBaseUrl = process.env.ROVER_BASE_URL || 'http://192.168.31.38',
  pollIntervalMs = Number(process.env.ROVER_POLL_INTERVAL_MS || DEFAULT_POLL_MS),
  fetchImpl = globalThis.fetch,
  roverClient = null,
  logger = console,
} = {}) {
  const cleanHubUrl = String(hubUrl || '').trim().replace(/\/+$/, '');
  const cleanToken = String(hostToken || '').trim();
  if (!cleanHubUrl) throw new Error('HUB_URL is required');
  if (!cleanToken) throw new Error('HUB_HOST_TOKEN is required');

  const client = roverClient || createWaveshareRoverClient({ baseUrl: roverBaseUrl, fetchImpl });
  const roverHost = new URL(client.baseUrl).host;
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const intervalMs = Math.max(MIN_POLL_MS, Number.isFinite(pollIntervalMs) ? pollIntervalMs : DEFAULT_POLL_MS);

  let activeSessionId = '';
  let lastTelemetry = null;
  let roverReachable = false;
  let lastError = '';
  let stopTimer = null;
  let moving = false;
  let pendingResults = [];
  let running = false;
  let heartbeatTimer = null;
  let flushTimer = null;
  let inFlightBeat = false;
  let flushRequested = false;

  function clearWatchdog() {
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
  }

  async function emergencyStop(reason = 'watchdog') {
    clearWatchdog();
    try {
      await client.stop();
      moving = false;
      return { ok: true, reason };
    } catch (err) {
      lastError = err?.message || String(err);
      logger.warn?.(`[rover-device] stop failed (${reason}): ${lastError}`);
      return { ok: false, error: lastError };
    }
  }

  async function refreshTelemetry() {
    try {
      lastTelemetry = await client.fetchTelemetry();
      roverReachable = true;
      lastError = '';
      return lastTelemetry;
    } catch (err) {
      roverReachable = false;
      lastError = err?.message || String(err);
      return null;
    }
  }

  async function executeCommand(cmd) {
    const id = String(cmd?.id || cmd?.commandId || '').trim();
    const action = String(cmd?.action || '').trim();
    const payload = (cmd?.payload && typeof cmd.payload === 'object') ? cmd.payload : {};

    if (!action) {
      return { commandId: id, ok: false, error: 'Missing command action' };
    }

    try {
      if (action === 'stop' || action === 'dock') {
        const res = await emergencyStop(action);
        return { commandId: id, ok: res.ok, ...(res.ok ? { data: { stopped: true, action } } : { error: res.error }) };
      }

      if (action === 'drive') {
        // Keep the manual controller's wider envelope, but never infer motion from malformed input.
        if (!Number.isFinite(payload.velocity) || Math.abs(payload.velocity) > 1
          || Object.keys(payload).some(key => !['velocity', 'angularVelocity', 'durationMs', 'watchdogTimeoutMs', 'minBatteryPct'].includes(key))
          || ('angularVelocity' in payload && (!Number.isFinite(payload.angularVelocity) || Math.abs(payload.angularVelocity) > 2))
          || ['durationMs', 'watchdogTimeoutMs', 'minBatteryPct'].some(key => key in payload && !Number.isInteger(payload[key]))) {
          await emergencyStop('invalid_drive');
          return { commandId: id, ok: false, error: 'Invalid drive payload.' };
        }
        const minBat = clampNumber(payload.minBatteryPct ?? DEFAULT_MIN_BATTERY_PCT, DEFAULT_MIN_BATTERY_PCT, 100, DEFAULT_MIN_BATTERY_PCT);
        const currentBat = lastTelemetry?.batteryPct;
        if (!roverReachable || !Number.isFinite(currentBat) || currentBat > 100 || currentBat < minBat) {
          await emergencyStop('low_battery');
          return {
            commandId: id,
            ok: false,
            error: '电量过低或遥测不可用，已拒绝驱动并请求急停。',
          };
        }

        const { velocity, angularVelocity = 0 } = payload;
        const durationMs = Math.round(clampNumber(payload.durationMs ?? 500, 50, MAX_DRIVE_DURATION_MS, 500));
        const watchdogTimeoutMs = Math.round(clampNumber(payload.watchdogTimeoutMs ?? MAX_WATCHDOG_MS, 50, MAX_WATCHDOG_MS, MAX_WATCHDOG_MS));

        // Arm before sending: a stalled acknowledgement must not extend the motion window.
        const stopAfterMs = Math.min(durationMs, watchdogTimeoutMs);
        clearWatchdog();
        moving = velocity !== 0 || angularVelocity !== 0;
        const timer = setTimeout(() => emergencyStop('watchdog'), stopAfterMs);
        stopTimer = timer;
        const driven = await client.drive({ velocity, angularVelocity });
        if (stopTimer !== timer) {
          await emergencyStop('late_drive_ack');
          return { commandId: id, ok: false, error: 'Drive acknowledgement arrived after stop.' };
        }

        return {
          commandId: id,
          ok: true,
          data: {
            ...driven,
            durationMs: stopAfterMs,
            effectiveDurationMs: stopAfterMs,
            watchdogTimeoutMs,
          },
        };
      }

      if (action === 'set_led') {
        const res = await client.setLed({
          red: payload.red,
          green: payload.green,
          blue: payload.blue,
          brightness: payload.brightness,
        });
        return { commandId: id, ok: true, data: res };
      }

      if (action === 'bind_session') {
        activeSessionId = String(payload.sessionId || '').trim();
        return { commandId: id, ok: true, data: { sessionId: activeSessionId } };
      }

      if (action === 'get_diagnostics') {
        const fresh = await refreshTelemetry();
        return {
          commandId: id,
          ok: Boolean(fresh),
          data: {
            reachable: roverReachable,
            moving,
            batteryPct: fresh?.batteryPct,
            voltage: fresh?.voltage,
            tempC: fresh?.tempC,
          },
        };
      }

      return { commandId: id, ok: false, error: `Unsupported rover command: ${action}` };
    } catch (err) {
      const message = err?.message || String(err);
      if (action === 'drive') await emergencyStop('drive_error');
      return { commandId: id, ok: false, error: message };
    }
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
        supportedCommands: ['drive', 'stop', 'dock', 'set_led', 'get_diagnostics'],
        displayName,
        version: '0.1.0',
        startedAt,
        activeSessionId,
        hardwareReachable: roverReachable,
        connectedHardware: roverReachable
          ? [{ id: roverHost, mode: 'wifi-http', listening: false, lastSeenAt: nowIso }]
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
    try {
      await refreshTelemetry();
      const { batchCount, body } = buildHeartbeatPayload();
      const res = await fetchImpl(`${cleanHubUrl}/api/devices/heartbeat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Host-Token': cleanToken,
        },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Hub heartbeat HTTP ${res.status}: ${errText.slice(0, 160)}`);
      }
      if (batchCount > 0) {
        pendingResults = pendingResults.slice(batchCount);
      }
      const data = await res.json().catch(() => ({}));
      const commands = Array.isArray(data?.commands) ? data.commands : [];
      for (const cmd of commands) {
        const result = await executeCommand(cmd);
        pendingResults.push({ ...result, action: cmd.action });
      }
      if (commands.length > 0 && running) {
        flushRequested = true;
      }
      return data;
    } finally {
      inFlightBeat = false;
      if (flushRequested && running) {
        flushRequested = false;
        if (flushTimer) clearTimeout(flushTimer);
        flushTimer = setTimeout(() => {
          flushTimer = null;
          if (!running) return;
          heartbeatOnce().catch((e) => logger.warn?.(`[rover-device] flush error: ${e.message}`));
        }, 150);
      }
    }
  }

  function start() {
    if (running) return;
    running = true;
    heartbeatOnce().catch((e) => logger.warn?.(`[rover-device] initial heartbeat error: ${e.message}`));
    heartbeatTimer = setInterval(() => {
      heartbeatOnce().catch((e) => logger.warn?.(`[rover-device] heartbeat error: ${e.message}`));
    }, intervalMs);
  }

  async function stop() {
    running = false;
    flushRequested = false;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    await emergencyStop('adapter_shutdown');
  }

  return {
    deviceId,
    start,
    stop,
    heartbeatOnce,
    executeCommand,
    refreshTelemetry,
    getState: () => ({
      deviceId,
      roverReachable,
      moving,
      lastTelemetry,
      lastError,
      activeSessionId,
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
  console.log(`[rover-device] starting deviceId=${adapter.deviceId} target=${process.env.ROVER_BASE_URL || 'http://192.168.31.38'}`);
  adapter.start();
}
