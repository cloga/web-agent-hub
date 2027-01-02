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
  assert.equal(assertSafeLanRoverUrl('http://localhost'), 'http://localhost');
  assert.equal(assertSafeLanRoverUrl('http://10.0.0.12:8080/'), 'http://10.0.0.12:8080');
  assert.equal(assertSafeLanRoverUrl('http://127.0.0.1:8000'), 'http://127.0.0.1:8000');
  assert.throws(() => assertSafeLanRoverUrl('http://8.8.8.8'), /private LAN/);
  assert.throws(() => assertSafeLanRoverUrl('http://169.254.169.254'), /private LAN/);
  assert.throws(() => assertSafeLanRoverUrl('https://localhost'), /http:\/\//);
  assert.throws(() => assertSafeLanRoverUrl('http://user:pass@localhost'), /credentials/);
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

test('chassis defaults to differential motion and only uses safe endpoints', async () => {
  const seen = [];
  const client = createWaveshareRoverClient({
    baseUrl: 'http://localhost',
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
  assert.match(seen[1], /"T":1,"L":0\.5,"R":0/);
  assert.match(seen[2], /"T":1,"L":0,"R":0/);
  assert.match(seen[3], /"T":132,"IO4":200,"IO5":200/);
  assert.equal(seen.some((u) => u.includes('"T":405')), false, 'must never fetch Wi-Fi password endpoint T:405');
});

test('createRoverDeviceAdapter enforces low-battery floor, auto-stops after durationMs, and reports commandResults (#1579)', async () => {
  const calls = [];
  let batteryPct = 65;
  const fakeRover = {
    baseUrl: 'http://localhost',
    fetchTelemetry: async () => ({ voltage: 11.4, batteryPct, tempC: 21, imu: { roll: 0, pitch: 0, yaw: 0 } }),
    drive: async (p) => { calls.push({ op: 'drive', ...p }); return p; },
    stop: async () => { calls.push({ op: 'stop' }); return { stopped: true }; },
    setLed: async (p) => { calls.push({ op: 'set_led', ...p }); return { pwm: 255 }; },
    setOled: async (p) => { calls.push({ op: 'set_oled', ...p }); return p; },
  };

  const heartbeats = [];
  let nextCommands = [
    { id: 'cmd_drive_1', action: 'drive', payload: { velocity: 0.3, angularVelocity: 0, durationMs: 60, watchdogTimeoutMs: 500 } },
    { id: 'cmd_led_1', action: 'set_led', payload: { brightness: 255 } },
    { id: 'cmd_oled_1', action: 'set_oled', payload: { lineNum: 1, text: 'ROVER READY' } },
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
  assert.deepEqual(heartbeats[0].supportedCommands, ['drive', 'stop', 'dock', 'set_led', 'set_oled', 'get_diagnostics']);
  assert.equal(heartbeats[0].hardwareReachable, true);
  assert.equal(heartbeats[0].hardwareHealth.battery.level, 65);
  assert.equal(heartbeats[0].hardwareHealth.packVoltageV, 11.4);
  assert.equal(heartbeats[0].hardwareHealth.tempC, 21);
  assert.equal(calls.some((c) => c.op === 'drive' && c.velocity === 0.3), true);
  assert.equal(calls.some((c) => c.op === 'set_led'), true);
  assert.equal(calls.some((c) => c.op === 'set_oled' && c.lineNum === 1 && c.text === 'ROVER READY'), true);

  // Wait for durationMs (60ms) auto-stop watchdog
  await new Promise((r) => setTimeout(r, 110));
  assert.equal(calls.some((c) => c.op === 'stop'), true, 'watchdog must auto-stop rover after durationMs');

  // Second heartbeat flushes commandResults
  await adapter.heartbeatOnce();
  assert.equal(heartbeats[1].commandResults.length, 3);
  assert.equal(heartbeats[1].commandResults[0].ok, true);
  assert.equal(heartbeats[1].commandResults[0].action, 'drive');
  assert.equal(heartbeats[1].commandResults[0].data.effectiveDurationMs, 60);
  assert.equal(heartbeats[1].commandResults[2].ok, true);
  assert.equal(heartbeats[1].commandResults[2].action, 'set_oled');
  assert.equal(heartbeats[1].commandResults[2].commandId, 'cmd_oled_1');
  assert.equal(heartbeats[1].commandResults[2].data.lineNum, 1);
  for (const payload of [{ lineNum: 4, text: '' }, { lineNum: null, text: '' }, { lineNum: 1.5, text: '' },
    { text: 'x'.repeat(25) }, { text: 'bad\ntext' }, { text: 'ok', extra: true }]) {
    const invalid = await adapter.executeCommand({ commandId: 'cmd_invalid_oled', action: 'set_oled', payload });
    assert.equal(invalid.errorCode, 'ROVER_INVALID_PAYLOAD');
  }
  assert.equal(calls.filter(c => c.op === 'set_oled').length, 1, 'invalid OLED payloads must never reach the chassis');

  // Low battery blocks drive
  batteryPct = 10;
  await adapter.refreshTelemetry();
  const lowRes = await adapter.executeCommand({
    id: 'cmd_low',
    action: 'drive',
    payload: { velocity: 0.2, durationMs: 200, watchdogTimeoutMs: 500, minBatteryPct: 15 },
  });
  assert.equal(lowRes.ok, false);
  assert.equal(lowRes.errorCode, 'ROVER_LOW_BATTERY');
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
  const late = await pending;
  assert.equal(late.ok, false);
  assert.equal(late.errorCode, 'ROVER_LATE_ACK');
});

async function motionFixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const calls = [], warnings = [];
  const client = {
    fetchTelemetry: async () => ({ batteryPct: 60 }),
    drive: async ({ velocity }) => { calls.push(velocity); },
    stop: async () => { calls.push('stop'); },
  };
  const adapter = createRoverDeviceAdapter({
    hubUrl: 'https://hub.example', hostToken: 'fixture', roverClient: client, nowMs: Date.now,
    logger: { warn: entry => warnings.push(entry) },
  });
  await adapter.refreshTelemetry();
  const drive = (durationMs = 1500, watchdogTimeoutMs = 500, velocity = 0.2) => adapter.executeCommand({
    commandId: 'cmd_move', action: 'drive', payload: { velocity, durationMs, watchdogTimeoutMs },
  });
  const tick = async ms => { t.mock.timers.tick(ms); await new Promise(setImmediate); };
  return { adapter, client, calls, warnings, drive, tick };
}

test('drive renews through the full bounded duration and stops exactly at the deadline', async t => {
  const { adapter, calls, drive, tick } = await motionFixture(t);
  for (const [requested, watchdog, total, slice, renew] of [
    [1000, 500, 1000, 500, 400], [5100, 501, 5000, 500, 400], [120, 49, 120, 50, 25],
  ]) {
    calls.length = 0;
    const result = await drive(requested, watchdog);
    assert.deepEqual(result.data, { durationMs: total, effectiveDurationMs: total, watchdogTimeoutMs: slice, chassisRttMs: 0 });
    let elapsed = 0;
    while (total - elapsed > slice) {
      const count = calls.length;
      await tick(renew);
      assert.equal(calls.length, count + 1);
      assert.equal(calls.at(-1), 0.2);
      elapsed += renew;
    }
    await tick(total - elapsed - 1);
    assert.ok(adapter.getState().moving);
    assert.ok(!calls.includes('stop'));
    await tick(1);
    assert.equal(calls.at(-1), 'stop');
    assert.equal(adapter.getState().moving, false);
    const count = calls.length;
    await tick(6000);
    assert.equal(calls.length, count);
  }
});

test('stop, dock and shutdown preempt renewals; a replacement owns its own deadline', async t => {
  const { adapter, calls, drive, tick } = await motionFixture(t);
  for (const action of ['stop', 'dock', 'shutdown']) {
    calls.length = 0;
    await drive();
    await tick(400);
    if (action === 'shutdown') await adapter.stop();
    else await adapter.executeCommand({ action });
    await tick(5000);
    assert.deepEqual(calls, [0.05, 0.2, 'stop']);
  }
  calls.length = 0;
  await drive();
  await tick(300);
  await drive(600, 500, -0.1);
  await tick(400);
  await tick(200);
  await tick(5000);
  assert.deepEqual(calls, [0.05, 0.2, -0.025, -0.1, 'stop']);
});

test('a replacement waiting for telemetry cannot extend the previous slice or restart after expiry', async t => {
  const { client, drive, tick, calls } = await motionFixture(t);
  await tick(980);
  await drive(230);
  await tick(30);
  const refresh = Promise.withResolvers();
  client.fetchTelemetry = () => refresh.promise;
  const pending = drive(1500, 500, -0.1);
  await tick(199);
  assert.deepEqual(calls, [0.2, 'stop'], 'stop before waiting for a replacement battery check');
  await tick(1);
  assert.deepEqual(calls, [0.2, 'stop', 'stop']);
  refresh.resolve({ batteryPct: 60 });
  assert.equal((await pending).errorCode, 'ROVER_CANCELLED');
  await tick(2000);
  assert.deepEqual(calls, [0.2, 'stop', 'stop']);
});

test('a failed or stalled renewal stops within its own slice and never restarts', async t => {
  const { client, drive, tick, calls, warnings } = await motionFixture(t);
  const normal = client.drive;
  for (const late of [false, true]) {
    calls.length = 0;
    client.drive = normal;
    await drive();
    const ack = Promise.withResolvers();
    client.drive = async () => {
      calls.push('renew');
      if (!late) throw new Error('private');
      return ack.promise;
    };
    await tick(400);
    if (late) {
      await tick(499);
      assert.deepEqual(calls, [0.05, 'renew']);
      await tick(1);
    }
    assert.deepEqual(calls, [0.05, 'renew', 'stop']);
    ack.resolve();
    await tick(0);
    assert.deepEqual(warnings.at(-1), { event: 'rover.drive.renew_failed', commandId: 'cmd_move',
      errorCode: late ? 'ROVER_LATE_ACK' : 'ROVER_UNREACHABLE' });
    await tick(5000);
    assert.ok(calls.slice(2).every(c => c === 'stop'));
  }
});

test('a superseded drive ACK cannot cancel or renew over a newer drive', async t => {
  const { client, drive, tick, calls } = await motionFixture(t);
  const ack = Promise.withResolvers();
  const normal = client.drive;
  client.drive = () => ack.promise;
  const old = drive();
  client.drive = normal;
  await drive(600, 500, -0.1);
  ack.resolve();
  assert.equal((await old).errorCode, 'ROVER_LATE_ACK');
  await tick(400);
  await tick(200);
  assert.deepEqual(calls, [-0.025, -0.1, 'stop']);
});

test('renewals recheck fresh battery and cannot outlive a stop during telemetry refresh', async t => {
  const { adapter, client, drive, tick, calls, warnings } = await motionFixture(t);
  for (const low of [true, false]) {
    calls.length = 0;
    client.fetchTelemetry = async () => ({ batteryPct: 60 });
    await adapter.refreshTelemetry();
    await drive(2000);
    const refresh = Promise.withResolvers();
    client.fetchTelemetry = () => refresh.promise;
    for (let i = 0; i < 3; i++) await tick(400);
    if (!low) {
      await adapter.executeCommand({ action: 'stop' });
      client.fetchTelemetry = async () => ({ batteryPct: 14 });
      await adapter.refreshTelemetry();
    }
    refresh.resolve({ batteryPct: low ? 14 : 60 });
    await tick(0);
    if (low) assert.equal(warnings.at(-1).errorCode, 'ROVER_LOW_BATTERY');
    assert.equal(adapter.getState().lastTelemetry.batteryPct, 14, 'a cancelled renewal must not undo newer telemetry');
    await tick(5000);
    assert.deepEqual(calls, [0.05, 0.2, 0.2, 'stop']);
  }
});

test('T:1 gives opposed wheel power at every turn preset, scales arcs and supports inverted and T:13 calibration', async () => {
  const sent = [];
  const client = (options = {}) => createWaveshareRoverClient({
    baseUrl: 'http://localhost', ...options, fetchImpl: async url => {
      sent.push(JSON.parse(new URL(url).searchParams.get('json')));
      return new Response('');
    },
  });
  for (const [velocity, angularVelocity, left, right] of [
    [0, 0.45, -0.225, 0.225], [0, 0.7, -0.35, 0.35], [0, -1, 0.45, -0.45],
    [1, 0, 0.5, 0.5], [-1, 0, -0.5, -0.5], [0.4, 1, -0.029, 0.5],
  ]) {
    const result = await client().drive({ velocity, angularVelocity });
    assert.deepEqual(sent.at(-1), { T: 1, L: left, R: right });
    assert.deepEqual([result.protocol, result.left, result.right], ['t1', left, right]);
  }
  await client({ invertTurn: true }).drive({ angularVelocity: 0.7 });
  await client({ protocol: 't13' }).drive({ velocity: 0.25, angularVelocity: -0.5 });
  assert.deepEqual(sent.slice(-2), [{ T: 1, L: 0.35, R: -0.35 }, { T: 13, X: 0.25, Z: -0.5 }]);
});

test('T:132 validates a real HTTP 200 and reports each channel, brightness and legacy RGB', async () => {
  const sent = [];
  let status = 200;
  const client = createWaveshareRoverClient({ baseUrl: 'http://localhost', fetchImpl: async url => {
    sent.push(JSON.parse(new URL(url).searchParams.get('json')));
    return new Response(null, { status });
  } });
  const receipt = await client.setLed({ io4: 0, io5: 73, brightness: 255 });
  assert.deepEqual(receipt, { protocol: 't132', io4: 0, io5: 73, pwm: 73, httpStatus: 200 });
  await client.setLed({ brightness: 0, red: 168 });
  await client.setLed({ blue: 168 });
  assert.deepEqual(sent, [{ T: 132, IO4: 0, IO5: 73 }, { T: 132, IO4: 0, IO5: 0 }, { T: 132, IO4: 255, IO5: 255 }]);
  status = 202;
  await assert.rejects(client.setLed({ brightness: 255 }), { code: 'ROVER_HTTP_ERROR' });
});

test('structured command logs and failures exclude transport details and unknown payload fields', async () => {
  const lines = [];
  const log = entry => lines.push(entry);
  let status = 200;
  const adapter = createRoverDeviceAdapter({
    hubUrl: 'https://hub.example', hostToken: crypto.randomUUID(), roverBaseUrl: 'http://localhost',
    logger: { info: log, warn: log }, fetchImpl: async () => {
      if (!status) throw new Error('sensitive-string');
      return new Response('sensitive-string', { status });
    },
  });
  const led = () => adapter.executeCommand({ commandId: 'cmd_light', action: 'set_led', payload: { io4: 1, io5: 2, token: 'sensitive-string' } });
  const ok = await led();
  assert.equal(ok.data.io5, 2);
  assert.ok(Number.isFinite(Date.parse(ok.completedAt)));
  assert.equal(ok.action, 'set_led');
  assert.equal(lines.length, 2);
  assert.deepEqual([lines[1].commandId, lines[1].ok, lines[1].io4, lines[1].io5], ['cmd_light', true, 1, 2]);
  status = 503;
  const failed = await led();
  assert.equal(failed.errorCode, 'ROVER_HTTP_ERROR');
  status = 0;
  const lost = await led();
  assert.equal(lost.errorCode, 'ROVER_UNREACHABLE');
  assert.ok(lines.at(-1).elapsedMs >= 0);
  assert.doesNotMatch(JSON.stringify({ lines, failed, lost }), /sensitive-string|localhost/);
});

test('server-only PubSub hints pull and flush immediately; reconnect, refresh, fast polls and shutdown stay bounded', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 10000 });
  const sockets = [], beats = [];
  let telemetry = 0, commands = [];
  class Socket extends EventTarget {
    constructor(url, protocol) {
      super();
      assert.equal(protocol, 'json.webpubsub.azure.v1');
      sockets.push(this);
    }
    close() { this.closed = true; this.dispatchEvent(new Event('close')); }
    hint(deviceId, from = 'server') {
      const data = { type: 'device.command.pending', deviceId, commandId: 'cmd_light', action: 'set_led' };
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'message', from, dataType: 'json', data }) }));
    }
  }
  const adapter = createRoverDeviceAdapter({
    deviceId: 'car', hubUrl: 'https://hub.example', hostToken: crypto.randomUUID(), WebSocketImpl: Socket, nowMs: Date.now,
    roverClient: { baseUrl: 'http://localhost', fetchTelemetry: async () => { telemetry++; return { batteryPct: 50 }; },
      setLed: async () => ({ io4: 1, io5: 1 }), stop: async () => {} },
    fetchImpl: async (url, init) => {
      if (url.endsWith('/api/pubsub/negotiate')) return Response.json({ mode: 'webpubsub', url: 'wss://fixture.invalid',
        protocol: 'json.webpubsub.azure.v1', expiresAt: new Date(Date.now() + 120000).toISOString() });
      beats.push(JSON.parse(init.body));
      return Response.json({ commands: commands.splice(0) });
    },
  });
  const tick = async ms => { t.mock.timers.tick(ms); await new Promise(setImmediate); };
  adapter.start();
  t.after(() => adapter.stop());
  await tick(0);
  assert.equal(sockets.length, 1);
  sockets[0].hint('other');
  sockets[0].hint('car', 'group');
  await tick(0);
  assert.equal(beats.length, 1);
  commands.push({ action: 'set_led', commandId: 'cmd_light', payload: { brightness: 1 } });
  sockets[0].hint('car');
  await tick(0);
  await tick(0);
  assert.equal(beats[2].commandResults[0].commandId, 'cmd_light');
  assert.equal(telemetry, 1);
  await tick(299);
  assert.equal(beats.length, 3);
  await tick(1);
  assert.equal(beats.length, 4);
  commands.push({ action: 'get_diagnostics', commandId: 'cmd_diag' });
  sockets[0].hint('car');
  await tick(0);
  assert.equal(telemetry, 2);
  sockets[0].close();
  await tick(1000);
  assert.equal(sockets.length, 2);
  assert.ok(telemetry >= 3);
  await tick(119999);
  assert.ok(sockets.length >= 3 && sockets[1].closed);
  await adapter.stop();
  const counts = [sockets.length, beats.length];
  sockets.at(-1).hint('car');
  await tick(120000);
  assert.deepEqual([sockets.length, beats.length], counts);
});

test('storage fallback polls after one second and enforces the 250ms floor', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
  for (const [pollIntervalMs, expected] of [[undefined, 1000], [1, 250]]) {
    let beats = 0;
    const adapter = createRoverDeviceAdapter({
      hubUrl: 'https://hub.example', hostToken: crypto.randomUUID(), pollIntervalMs,
      roverClient: { baseUrl: 'http://localhost', fetchTelemetry: async () => ({ batteryPct: 50 }), stop: async () => {} },
      fetchImpl: async url => {
        if (url.endsWith('/negotiate')) return Response.json({ mode: 'storage_fallback' });
        beats++;
        return Response.json({ commands: [] });
      },
    });
    adapter.start();
    await new Promise(setImmediate);
    t.mock.timers.tick(expected - 1);
    await new Promise(setImmediate);
    assert.equal(beats, 1);
    t.mock.timers.tick(1);
    await new Promise(setImmediate);
    assert.equal(beats, 2);
    await adapter.stop();
  }
});

test('mountedCameraId is validated and reported in rover heartbeats (#1656)', async () => {
  const beats = [];
  const roverClient = {
    baseUrl: 'http://localhost',
    fetchTelemetry: async () => ({ voltage: 11.5, batteryPct: 60, tempC: 22 }),
    stop: async () => {},
  };
  const adapter = createRoverDeviceAdapter({
    hubUrl: 'https://hub.example',
    hostToken: crypto.randomUUID(),
    deviceId: 'rover-dell-7400',
    mountedCameraId: 'camera-rover-eye',
    roverClient,
    fetchImpl: async (_url, init) => {
      beats.push(JSON.parse(init.body));
      return Response.json({ ok: true, commands: [] });
    },
  });
  await adapter.heartbeatOnce();
  assert.equal(beats[0].mountedCameraId, 'camera-rover-eye');
  assert.equal(adapter.getState().mountedCameraId, 'camera-rover-eye');

  for (const invalid of ['192.168.31.210', 'rtsp://192.168.31.210/stream1', 'bad id', 'a'.repeat(81)]) {
    assert.throws(() => createRoverDeviceAdapter({
      hubUrl: 'https://hub.example',
      hostToken: crypto.randomUUID(),
      mountedCameraId: invalid,
      roverClient,
    }), /ROVER_MOUNTED_CAMERA_ID/);
  }
});
