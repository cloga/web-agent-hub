import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createGatewayRetirement } from '../src/supervisorDrain.mjs';

const logger = { info() {}, log() {}, warn() {} };

function openDevice(port, id) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?deviceId=${id}`);
  return once(ws, 'open').then(() => ws);
}

function attemptUpgrade(port) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/ws?deviceId=new', headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
    } });
    req.once('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.once('upgrade', (_res, socket) => { socket.destroy(); resolve(101); });
    req.once('error', reject);
  });
}

test('final rolling drain refuses new upgrades and finishes in-flight TTS before closing', { timeout: 5000 }, async (t) => {
  const enteredTts = Promise.withResolvers();
  const finishTts = Promise.withResolvers();
  const gateway = createStackChanGateway({
    port: 0, lanPresenceProbe: false, downlinkPacing: false, logger,
    vad: { noSpeechTimeoutMs: 500 },
    speechProvider: { configured: true, async synthesize() {
      enteredTts.resolve();
      await finishTts.promise;
      return { audio: Buffer.from('mock') };
    } },
    audioCodec: { async encodeAudioToOpus() { return [Buffer.from([0xf8, 0x21, 0x22])]; } },
  });
  const { port } = await gateway.start();
  t.after(() => { finishTts.resolve(); return gateway.stop(); });
  const ws = await openDevice(port, 'blue');
  t.after(() => ws.close());
  const events = [];
  ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') events.push(JSON.parse(data)); });
  const standby = await openDevice(port, 'standby');
  t.after(() => standby.close());
  const standbyEvents = [];
  standby.addEventListener('message', ({ data }) => { if (typeof data === 'string') standbyEvents.push(JSON.parse(data)); });
  standby.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
  const standbyDeadline = performance.now() + 2000;
  while (performance.now() < standbyDeadline && (
    !standbyEvents.some((msg) => msg.type === 'llm' && msg.emotion === 'curious') || gateway.getActivityState().busy
  )) await delay(20);
  assert.ok(standbyEvents.some((msg) => msg.type === 'llm' && msg.emotion === 'curious'));
  assert.equal(gateway.getActivityState().busy, false);
  assert.equal(gateway.getStatus().connectedDevices.find((dev) => dev.deviceId === 'standby')?.listening, true);

  const speech = gateway.speak({ text: 'finish this sentence', deviceId: 'blue' });
  await enteredTts.promise;
  assert.ok(gateway.getActivityState().reasons.includes('tts_playback'));

  const close = once(ws, 'close');
  let stopped = false;
  const stopping = gateway.stop({ reason: 'rolling_drain', drainTimeoutMs: 2000 }).then(() => { stopped = true; });
  assert.equal(await attemptUpgrade(port), 503);
  ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' }));
  standby.send(JSON.stringify({ type: 'listen', state: 'stop', text: 'do not start a new turn' }));
  await delay(120);
  assert.equal(stopped, false);
  assert.equal(gateway.getActivityState().listeningDevices, 0);
  assert.equal(ws.readyState, WebSocket.OPEN);

  finishTts.resolve();
  assert.equal((await speech).sentPackets, 1);
  const [{ code, reason }] = await close;
  await stopping;
  assert.deepEqual({ code, reason }, { code: 1001, reason: 'Rolling update drain' });
  assert.ok(events.some((msg) => msg.type === 'tts' && msg.state === 'stop'));
  assert.ok(!standbyEvents.some((msg) => msg.type === 'stt'), 'idle standby cannot start a turn during final drain');
});

test('expired preserve retirement defers busy Blue instead of terminating it', async (t) => {
  const proc = new EventEmitter();
  let busy = true;
  let stops = 0;
  const retirement = createGatewayRetirement({
    timeoutMs: 100, busyGraceMs: 100, policy: 'preserve', pollIntervalMs: 20,
    queryActivity: async () => ({ supported: true, busy, connectedDevices: 1, reasons: ['tts_playback'] }),
    getConnectedCount: () => 1,
    stopProc: async () => { stops += 1; },
    logger,
  });
  retirement.start(proc, 12345);
  t.after(() => retirement.stop());
  await delay(130);
  assert.equal(retirement.isExpired(), true);
  // Keep the event loop alive even if the implementation waits on an unref'ed grace timer.
  await Promise.all([retirement.retireNow(), delay(150)]);
  assert.equal(stops, 0);
  assert.equal(retirement.hasChild(), true);
  busy = false;
  await retirement.retireNow();
  assert.equal(stops, 1);
  assert.equal(retirement.hasChild(), false);
});

test('real child acknowledges IPC drain without aborting the current voice turn', { timeout: 12_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-ipc-drain-'));
  const child = fork(new URL('../src/index.mjs', import.meta.url), {
    silent: true,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
      STACKCHAN_PORT: '0', STACKCHAN_FIRMWARE_MANIFEST_URL: 'off', STACKCHAN_SPEECH_PROVIDER: 'mock',
      STACKCHAN_PIPELINE_MODE: 'echo', STACKCHAN_LAN_PROBE: 'false',
    },
  });
  child.stdout.resume();
  child.stderr.resume();
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const [ready] = await once(child, 'message', { signal: AbortSignal.timeout(6000) });
  assert.equal(ready.type, 'gateway_ready');
  const ws = await openDevice(ready.port, 'in-flight');
  t.after(() => ws.close());
  const messages = [];
  ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') messages.push(JSON.parse(data)); });
  const awaitMessage = async (testMessage) => {
    const deadline = performance.now() + 3000;
    while (!messages.some(testMessage) && performance.now() < deadline) await delay(15);
    assert.ok(messages.some(testMessage), JSON.stringify(messages));
  };
  ws.send(JSON.stringify({ type: 'hello', version: 1 }));
  await awaitMessage((msg) => msg.type === 'hello');
  ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' }));
  await awaitMessage((msg) => msg.type === 'llm' && msg.emotion === 'curious');

  const close = once(ws, 'close');
  child.send({ type: 'drain_and_shutdown', drainTimeoutMs: 2000 });
  const ack = once(child, 'message', { signal: AbortSignal.timeout(2500) });
  child.send({ type: 'query_activity', requestId: 'draining' });
  const [activity] = await ack;
  assert.equal(activity.requestId, 'draining');
  assert.equal(activity.busy, true);
  assert.equal(await attemptUpgrade(ready.port), 503);
  ws.send(JSON.stringify({ type: 'listen', state: 'stop', text: 'finish the original voice turn' }));
  const [{ code, reason }] = await close;
  assert.deepEqual({ code, reason }, { code: 1001, reason: 'Rolling update drain' });
  assert.ok(messages.some((msg) => msg.type === 'stt' && msg.text === 'finish the original voice turn'));
  assert.ok(messages.some((msg) => msg.type === 'tts' && msg.state === 'stop'));
  assert.deepEqual(await exited, [0, null]);
});
