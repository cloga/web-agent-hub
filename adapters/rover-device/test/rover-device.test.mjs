import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertSafeLanRoverUrl,
  voltageToBatteryPct,
  parseTelemetryResponse,
  createWaveshareRoverClient,
} from '../src/waveshare.mjs';
import { createRoverDeviceAdapter } from '../src/index.mjs';

test('assertSafeLanRoverUrl allows RFC1918/loopback HTTP and rejects public or non-HTTP URLs (#1579)', () => {
  assert.equal(assertSafeLanRoverUrl('http://192.168.31.38'), 'http://192.168.31.38');
  assert.equal(assertSafeLanRoverUrl('http://10.0.0.12:8080/'), 'http://10.0.0.12:8080');
  assert.equal(assertSafeLanRoverUrl('http://127.0.0.1:8000'), 'http://127.0.0.1:8000');
  assert.throws(() => assertSafeLanRoverUrl('http://8.8.8.8'), /private LAN/);
  assert.throws(() => assertSafeLanRoverUrl('http://169.254.169.254'), /private LAN/);
  assert.throws(() => assertSafeLanRoverUrl('https://192.168.31.38'), /http:\/\//);
  assert.throws(() => assertSafeLanRoverUrl('http://user:pass@192.168.31.38'), /credentials/);
});

test('parseTelemetryResponse converts WAVE ROVER T:130 voltage and Fahrenheit temperature cleanly (#1579)', () => {
  assert.equal(voltageToBatteryPct(12.6), 100);
  assert.equal(voltageToBatteryPct(9.6), 0);
  assert.equal(voltageToBatteryPct(11.1), 50);

  const parsed = parseTelemetryResponse('{"T":1001,"L":0,"R":0,"r":-20.98,"p":-23.42,"y":-76.73,"temp":68.33,"v":10.93}');
  assert.equal(parsed.voltage, 10.93);
  assert.equal(parsed.batteryPct, 44);
  assert.equal(parsed.tempC, 20.2);
  assert.deepEqual(parsed.imu, { roll: -21, pitch: -23.4, yaw: -76.7 });
});

test('createWaveshareRoverClient sends T:130, T:13, T:1, and T:132 without ever calling T:405 (#1579)', async () => {
  const seen = [];
  const client = createWaveshareRoverClient({
    baseUrl: 'http://192.168.31.38',
    fetchImpl: async (url) => {
      seen.push(decodeURIComponent(url));
      return {
        ok: true,
        status: 200,
        text: async () => '{"T":1001,"L":0,"R":0,"r":0,"p":0,"y":0,"temp":68,"v":11.1}',
      };
    },
  });

  const tele = await client.fetchTelemetry();
  assert.equal(tele.batteryPct, 50);
  await client.drive({ velocity: 0.25, angularVelocity: -0.5 });
  await client.stop();
  await client.setLed({ brightness: 200 });

  assert.equal(seen.length, 4);
  assert.match(seen[0], /"T":130/);
  assert.match(seen[1], /"T":13,"X":0\.25,"Z":-0\.5/);
  assert.match(seen[2], /"T":1,"L":0,"R":0/);
  assert.match(seen[3], /"T":132,"IO4":200,"IO5":200/);
  assert.equal(seen.some((u) => u.includes('"T":405')), false, 'must never fetch Wi-Fi password endpoint T:405');
});

test('createRoverDeviceAdapter enforces low-battery floor, auto-stops after durationMs, and reports commandResults (#1579)', async () => {
  const calls = [];
  let batteryPct = 65;
  const fakeRover = {
    baseUrl: 'http://192.168.31.38',
    fetchTelemetry: async () => ({ voltage: 11.4, batteryPct, tempC: 21, imu: { roll: 0, pitch: 0, yaw: 0 } }),
    drive: async (p) => { calls.push({ op: 'drive', ...p }); return p; },
    stop: async () => { calls.push({ op: 'stop' }); return { stopped: true }; },
    setLed: async (p) => { calls.push({ op: 'set_led', ...p }); return { pwm: 255 }; },
  };

  const heartbeats = [];
  let nextCommands = [
    { id: 'cmd_drive_1', action: 'drive', payload: { velocity: 0.3, angularVelocity: 0, durationMs: 60, watchdogTimeoutMs: 500 } },
    { id: 'cmd_led_1', action: 'set_led', payload: { brightness: 255 } },
  ];
  const adapter = createRoverDeviceAdapter({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-test',
    deviceId: 'rover-test',
    roverClient: fakeRover,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      heartbeats.push(body);
      const cmds = nextCommands;
      nextCommands = [];
      return { ok: true, status: 200, json: async () => ({ ok: true, commands: cmds }) };
    },
  });

  await adapter.heartbeatOnce();
  assert.equal(heartbeats[0].kind, 'mobile_robot');
  assert.deepEqual(heartbeats[0].supportedCommands, ['drive', 'stop', 'dock', 'set_led', 'get_diagnostics']);
  assert.equal(heartbeats[0].hardwareReachable, true);
  assert.equal(heartbeats[0].hardwareHealth.battery.level, 65);
  assert.equal(heartbeats[0].hardwareHealth.packVoltageV, 11.4);
  assert.equal(heartbeats[0].hardwareHealth.tempC, 21);
  assert.equal(calls.some((c) => c.op === 'drive' && c.velocity === 0.3), true);
  assert.equal(calls.some((c) => c.op === 'set_led'), true);

  // Wait for durationMs (60ms) auto-stop watchdog
  await new Promise((r) => setTimeout(r, 110));
  assert.equal(calls.some((c) => c.op === 'stop'), true, 'watchdog must auto-stop rover after durationMs');

  // Second heartbeat flushes commandResults
  await adapter.heartbeatOnce();
  assert.equal(heartbeats[1].commandResults.length, 2);
  assert.equal(heartbeats[1].commandResults[0].ok, true);
  assert.equal(heartbeats[1].commandResults[0].action, 'drive');
  assert.equal(heartbeats[1].commandResults[0].data.effectiveDurationMs, 60);

  // Low battery blocks drive
  batteryPct = 10;
  await adapter.refreshTelemetry();
  const lowRes = await adapter.executeCommand({
    id: 'cmd_low',
    action: 'drive',
    payload: { velocity: 0.2, durationMs: 200, watchdogTimeoutMs: 500, minBatteryPct: 15 },
  });
  assert.equal(lowRes.ok, false);
  assert.match(lowRes.error, /电量过低/);

  await adapter.stop();
});

test('rover watchdog runs even before the drive acknowledgement, never drives on missing telemetry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const ack = Promise.withResolvers();
  const adapter = createRoverDeviceAdapter({
    hubUrl: 'https://hub.example', hostToken: crypto.randomUUID(), roverClient: {
      baseUrl: 'http://localhost', fetchTelemetry: async () => ({ batteryPct: 80 }),
      drive: () => { calls.push('drive'); return ack.promise; }, stop: async () => calls.push('stop'),
    },
  });
  const drive = () => adapter.executeCommand({ action: 'drive', payload: { velocity: 0.1, durationMs: 5000, watchdogTimeoutMs: 100 } });
  const unknown = drive();
  await new Promise(setImmediate);
  assert.ok(!calls.includes('drive'));
  assert.equal((await unknown).ok, false);
  await adapter.refreshTelemetry();
  for (const payload of [{ angularVelocity: 1 }, { velocity: '0.1' }, { velocity: 0.1, angularVelocity: 2.1 }]) {
    assert.equal((await adapter.executeCommand({ action: 'drive', payload })).ok, false);
  }
  assert.ok(!calls.includes('drive'));
  calls.length = 0;
  const pending = drive();
  t.mock.timers.tick(100);
  assert.deepEqual(calls, ['drive', 'stop']);
  ack.resolve({});
  assert.equal((await pending).ok, false);
});
