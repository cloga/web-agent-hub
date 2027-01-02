import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createRoverDeviceAdapter } from '../src/index.mjs';
import { createLocalControlServer } from '../src/localControlServer.mjs';
import { parseTelemetryResponse } from '../src/waveshare.mjs';

const payload = { velocity: 0.2, angularVelocity: -1, durationMs: 1000, watchdogTimeoutMs: 500, minBatteryPct: 15 };
const drive = { action: 'drive', payload, waitForCompletion: true };

async function fixture(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const token = crypto.randomUUID();
  const calls = [];
  const roverClient = {
    fetchTelemetry: async () => ({ batteryPct: 67, imu: { yaw: 179.2 } }),
    drive: async cmd => { calls.push(cmd); return cmd; },
    stop: async () => { calls.push('stop'); },
  };
  const adapter = createRoverDeviceAdapter({
    hubUrl: 'https://hub.example', hostToken: crypto.randomUUID(), logger: {}, pubsubWakeup: false,
    nowMs: Date.now, pollIntervalMs: 10000, fetchImpl: async () => Response.json({}),
    localControl: { token, port: 0, host: 'localhost' }, roverClient, ...options,
  });
  adapter.start();
  t.after(() => adapter.stop());
  const tick = async ms => { t.mock.timers.tick(ms); await new Promise(setImmediate); };
  await tick(0);
  const { address, port } = adapter.localAddress();
  assert.equal(address, '127.0.0.1');
  function send(body, auth = token) {
    return new Promise((resolve, reject) => {
      const req = request({ host: address, port, path: `/local/rover/${body ? 'command' : 'health'}`,
        method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
      }, res => {
        let text = '';
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(text) }));
      });
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  async function startDrive(body = drive) {
    const written = Promise.withResolvers();
    const write = roverClient.drive;
    roverClient.drive = cmd => { written.resolve(); return write(cmd); };
    const result = send(body);
    await written.promise;
    roverClient.drive = write;
    await tick(0);
    return { result };
  }
  return { send, startDrive, tick, calls, roverClient, adapter };
}

test('loopback requires a dedicated token, an exact endpoint and a strict bounded command', async t => {
  const hostToken = crypto.randomUUID();
  for (const token of [hostToken, '', 'contains whitespace']) {
    assert.equal(createLocalControlServer({ token, hostToken }), null);
  }
  for (const config of [{ host: '0.0.0.0' }, { port: 18792 }, { port: 18793 }]) {
    assert.throws(() => createLocalControlServer({ token: crypto.randomUUID(), ...config }), /endpoint/);
  }
  const { send, calls } = await fixture(t, { linearCalibrationScale: 6, yawDegPerRadSec: 0 });
  assert.equal((await send(undefined, hostToken)).status, 401);
  assert.equal((await send(drive, hostToken)).status, 401);
  assert.deepEqual(await send(), { status: 200, ok: true, reachable: true, moving: false, batteryPct: 67,
    yawDeg: 179.2, calibration: { linearScale: 3, yawDegPerRadSec: 15 } });
  for (const invalid of [{ action: 'dock' }, { action: 'set_led', payload: { io4: 256 } },
    { action: 'stop', payload: { extra: true } }, { ...drive, unknown: 1 }, { ...drive, waitForCompletion: 1 },
    ...[{ velocity: -0.251 }, { velocity: '0' }, { angularVelocity: 1.21 }, { minBatteryPct: 14 }, { minBatteryPct: 101 },
      { watchdogTimeoutMs: 49 }, { watchdogTimeoutMs: 501 }, { durationMs: 49 }, { durationMs: 1501 },
      { durationMs: 50.5 }, { unknown: 1 }].map(fields => ({ ...drive, payload: { ...payload, ...fields } }))]) {
    assert.equal((await send(invalid)).status, 400);
  }
  assert.equal((await send({ action: 'stop', padding: 'x'.repeat(4096) })).status, 413);
  assert.deepEqual(calls, []);
});

test('waited drive integrates both ramps, wraps fresh yaw across ±180 and retains the summary', async t => {
  const { startDrive, tick, send, calls, roverClient } = await fixture(t, { linearCalibrationScale: 1.5 });
  roverClient.fetchTelemetry = async () => ({ batteryPct: 58, imu: { yaw: 179.4 } });
  const { result } = await startDrive();
  roverClient.fetchTelemetry = async () => ({ batteryPct: 57, imu: { yaw: -177.5 } });
  for (const ms of [60, 60, 60, 400, 240, 60, 60, 59]) await tick(ms);
  assert.deepEqual(calls.map(({ angularVelocity }) => angularVelocity), [-0.25, -0.5, -0.75, -1, -1, -0.75, -0.5, -0.25]);
  assert.deepEqual(calls.map(({ velocity }) => Math.round(velocity * 100)), [5, 10, 15, 20, 20, 15, 10, 5]);
  await tick(1);
  assert.equal(calls.at(-1), 'stop');
  const completed = await result;
  assert.equal(completed.ok, true);
  const summary = (await send({ action: 'get_diagnostics' })).data.lastMotion;
  assert.deepEqual(summary, { startYawDeg: 179.4, endYawDeg: -177.5, measuredYawDeltaDeg: 3.1, yawSource: 'imu',
    estimatedDistanceCm: 25, distanceSource: 'calibrated_speed_integral', actualDurationMs: 1000,
    batteryPct: 57, interrupted: false });
  for (const key of Object.keys(summary)) assert.equal(completed.data[key], summary[key]);
});

test('stop and replacement wake pending drives without waiting for ACK or telemetry; no stale restart', async t => {
  const { startDrive, tick, send, calls, roverClient } = await fixture(t);
  const ack = Promise.withResolvers();
  roverClient.drive = cmd => { calls.push(cmd); return ack.promise; };
  const { result } = await startDrive();
  await tick(35);
  assert.equal((await send({ action: 'stop' })).ok, true);
  assert.equal(calls[1], 'stop');
  const cancelled = await result;
  assert.equal(cancelled.data.interrupted, true);
  assert.equal(cancelled.data.actualDurationMs, 35);
  ack.resolve({});
  await tick(0);
  const pre = Promise.withResolvers();
  roverClient.fetchTelemetry = signal => { pre.resolve(signal); return new Promise(() => {}); };
  const old = send(drive);
  const signal = await pre.promise;
  roverClient.fetchTelemetry = async () => ({ batteryPct: 60 });
  const next = await startDrive({ ...drive, payload: { ...payload, durationMs: 70 } });
  assert.ok(signal.aborted);
  assert.equal((await old).data.interrupted, true);
  await tick(70);
  const final = await next.result;
  assert.equal(final.ok, true);
  assert.equal(final.data.measuredYawDeltaDeg, null);
  for (const y of [null, '', false]) assert.equal(parseTelemetryResponse(JSON.stringify({ y })).imu.yaw, null);
  const count = calls.length;
  await tick(2000);
  assert.equal(calls.length, count);
});

test('a stalled final stop cannot keep a local drive waiting past duration + 700 ms', async t => {
  const { startDrive, tick, roverClient, calls } = await fixture(t);
  const { result } = await startDrive({ ...drive, payload: { ...payload, durationMs: 50 } });
  const stop = roverClient.stop;
  roverClient.stop = () => { calls.push('stop'); return new Promise(() => {}); };
  await tick(50);
  assert.equal(calls[1], 'stop');
  roverClient.stop = stop;
  await tick(700);
  assert.equal((await result).data.interrupted, true);
  assert.equal(calls[2], 'stop');
});
