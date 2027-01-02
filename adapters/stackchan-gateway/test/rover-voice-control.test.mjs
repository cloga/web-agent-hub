import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalRoverClient, createRoverVoiceControl } from '../src/roverVoiceControl.mjs';
import { classifyInterruption, createTurnCommandParser } from '../src/bargeInGate.mjs';

test('local client pins the numeric loopback, isolates credentials and never follows redirects', async () => {
  const calls = [];
  const options = {
    url: 'http://localhost:18794/', token: crypto.randomUUID(), hostToken: crypto.randomUUID(),
    fetchImpl: async (url, init) => { calls.push({ url, init }); return Response.json({ ok: true }); },
  };
  for (const invalid of [{ token: '' }, { token: options.hostToken }, { token: 'bad token' },
    ...['', 'off', 'https://localhost:18794', 'http://localhost:18794/path', 'http://user@localhost:18794',
      'http://127.1:18794', 'http://127.0.0.1:18793', 'http://localhost:65536', 'http://localhost.example:18794']
      .map(url => ({ url }))]) {
    const client = createLocalRoverClient({ ...options, ...invalid });
    assert.equal(client.enabled, false);
    assert.equal((await client.command('stop')).ok, false);
  }
  assert.equal(calls.length, 0);
  const client = createLocalRoverClient(options);
  await client.command('drive', { velocity: 0.2 });
  await client.command('stop');
  await client.health();
  assert.deepEqual(calls.map(c => c.url), ['command', 'command', 'health'].map(path => `http://127.0.0.1:18794/local/rover/${path}`));
  assert.ok(JSON.parse(calls[0].init.body).waitForCompletion);
  for (const { init } of calls) {
    assert.ok(init.headers.Authorization === `Bearer ${options.token}`);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
  }
});

function fixture() {
  let time = 0;
  const calls = [], replies = [];
  const client = {
    enabled: true,
    health: async () => ({ ok: true, calibration: { linearScale: 1.25, yawDegPerRadSec: 60 } }),
    command: async (action, payload) => {
      calls.push({ action, ...payload });
      return { ok: true, data: { estimatedDistanceCm: 9, distanceSource: 'calibrated_speed_integral',
        measuredYawDeltaDeg: -23.4, yawSource: 'imu' } };
    },
  };
  const roverControl = createRoverVoiceControl({ client, now: () => time });
  const parseCommand = createTurnCommandParser({ roverControl, musicActive: () => true });
  const say = async (text, id = 'first') => {
    const cmd = parseCommand({ id }, text);
    assert.equal(cmd.command, 'rover');
    await roverControl.execute(cmd, { device: { id }, speakToDevice: async (_, reply) => replies.push(reply) });
    return replies.at(-1);
  };
  return { client, calls, replies, parseCommand, say, advance: ms => { time += ms; } };
}

test('follow-up parsing is side-effect free, device-local and bounded; speed changes never trigger a drive', async () => {
  const { calls, say, parseCommand, advance } = fixture();
  const bare = () => parseCommand({ id: 'first' }, '前进').command;
  parseCommand({ id: 'first' }, '小车前进');
  assert.notEqual(bare(), 'rover');
  await say('小车快一点');
  await say('再快一点');
  assert.equal(calls.length, 0);
  assert.notEqual(parseCommand({ id: 'second' }, '前进').command, 'rover');
  await say('前进');
  await say('右转');
  await say('小车后退', 'second');
  assert.deepEqual(calls.map(c => [c.velocity, c.angularVelocity]), [[0.25, 0], [0, -1.2], [-0.2, 0]]);
  await say('慢一点');
  await say('慢一点');
  await say('慢一点');
  await say('往后走');
  await say('左转');
  assert.equal(calls[3].velocity, -0.14);
  assert.equal(calls[4].angularVelocity, 0.7);
  advance(19999);
  assert.equal(bare(), 'rover');
  advance(1);
  assert.notEqual(bare(), 'rover');
  assert.notEqual(parseCommand({ id: 'first' }, '停一下').command, 'rover');
  assert.equal(classifyInterruption({ transcript: '小车停下', speakerMatch: { shouldDrop: true } },
    { device: { id: 'first' }, parseCommand, musicActive: () => true }), 'accept');
});

test('distance/angle planning accounts for calibration and ramp but speech uses only the returned measurements', async () => {
  const { calls, say, client } = fixture();
  assert.match(await say('小车前进十厘米'), /估算.*9厘米/);
  assert.match(await say('往右转三十度'), /实测.*23.4度/);
  assert.match(await say('前进1米'), /最多一秒半/);
  assert.deepEqual(calls.map(c => c.durationMs), [533, 667, 1500]);
  assert.ok(calls.every(c => c.minBatteryPct >= 15 && c.watchdogTimeoutMs <= 500));
  await say('前进零厘米');
  await say('左转十厘米');
  assert.equal(calls.length, 3);
  client.command = async () => ({ ok: true, data: { measuredYawDeltaDeg: null, yawSource: 'imu' } });
  assert.match(await say('左转45度'), /没有可用的实测转角/);
});

test('stop preempts even a pending calibration read or motion receipt, without delayed movement or stale speech', async () => {
  const { client, calls, say, replies } = fixture();
  const health = Promise.withResolvers();
  client.health = () => health.promise;
  const planned = say('小车前进10厘米');
  await say('停');
  health.resolve({ ok: true, calibration: { linearScale: 1 } });
  await planned;
  assert.deepEqual(calls.map(c => c.action), ['stop']);
  const done = Promise.withResolvers();
  const command = client.command;
  client.command = action => action === 'drive' ? done.promise : command(action);
  const pending = say('前进');
  await say('停一下');
  done.resolve({ ok: true, data: { interrupted: true } });
  await pending;
  assert.deepEqual(replies, ['小车已停车。', '小车已停车。']);
});
