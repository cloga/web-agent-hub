import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createStackChanGateway } from '../src/gateway.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';
import { createLocalRoverClient } from '../src/roverVoiceControl.mjs';

const host = '192.168.1.2:18790';
const peer = '192.168.1.3';
const drive = { type: 'drive', velocity: 0.2, angularVelocity: 0, durationMs: 350,
  watchdogTimeoutMs: 400, stream: true, seq: 1, clientTs: 44 };
const flush = () => new Promise(setImmediate);

function fixture(t, enabled = true) {
  const calls = [];
  const controlToken = crypto.randomUUID();
  const client = {
    enabled,
    health: async () => ({ ok: true, reachable: true, batteryPct: 68, yawDeg: 15, moving: calls.at(-1)?.action === 'drive' }),
    command: async (action, payload) => {
      calls.push({ action, payload });
      return { ok: true, data: { chassisRttMs: 8, secret: 'not-for-browser' } };
    },
  };
  const gateway = createStackChanGateway({ localRoverClient: client, controlToken, hubUrl: 'https://hub.example',
    hostToken: 'not-for-browser', wsPingIntervalMs: 0 });
  t.after(() => gateway.stop());
  async function page(address = peer, headers = {}, url = '/rover') {
    const response = {};
    await gateway.handleHttpRequest({ method: 'GET', url, headers: { host, ...headers }, socket: { remoteAddress: address } }, {
      writeHead(status, headers) { Object.assign(response, { status, headers }); },
      end(body) { response.body = body; response.token = body.match(/name="rover-token" content="([a-f0-9]+)"/)?.[1]; },
    });
    return response;
  }
  async function connect(address = peer, headers = {}, url = '/rover/ws') {
    const socket = new EventEmitter();
    const messages = [];
    Object.assign(socket, {
      remoteAddress: address, writable: true, writableLength: 0,
      write(buf) {
        if (typeof buf === 'string') socket.status = Number(buf.split(' ')[1]);
        else if (buf[0] === 0x81) messages.push(JSON.parse(buf.subarray(buf[1] === 126 ? 4 : 2).toString()));
        return true;
      },
      destroy() { socket.destroyed = true; },
      end() { socket.writable = false; },
      send(frame) { socket.emit('data', encodeWsFrame(1, JSON.stringify(frame), { masked: true })); },
      messages,
    });
    gateway.httpServer.emit('upgrade', { url, socket, headers: {
      host, origin: `http://${host}`, upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers,
    } }, socket);
    await flush();
    return socket;
  }
  return { page, connect, calls, controlToken, client };
}

test('LAN console requires a configured client, private peer and Host, no proxy, same origin and a peer-bound first frame', async t => {
  const off = fixture(t, false);
  assert.equal((await off.page()).status, 404);
  assert.equal((await off.connect()).status, 404);
  const { page, connect, calls, controlToken } = fixture(t);
  for (const [addr, headers] of [['203.0.113.1', {}], ['127.0.0.1', {}], [peer, { host: 'public.example' }],
    [peer, { host: '' }], [peer, { 'x-forwarded-proto': 'http' }], [peer, { forwarded: 'for=10.0.0.1' }]]) {
    assert.equal((await page(addr, headers)).status, 403);
    assert.notEqual((await connect(addr, headers)).status, 101);
  }
  for (const origin of ['', 'null', 'https://public.example', `https://${host}`]) {
    assert.notEqual((await connect(peer, { origin, authorization: `Bearer ${controlToken}` })).status, 101);
  }
  const html = await page();
  assert.equal(html.status, 200);
  assert.match(html.headers['Content-Security-Policy'], /connect-src 'self'/);
  assert.doesNotMatch(html.headers['Content-Security-Policy'], /unsafe|ws:\s|\*/);
  assert.equal(html.headers['Cache-Control'], 'no-store');
  assert.ok(html.token && !html.body.includes(controlToken) && !html.body.includes('not-for-browser'));
  assert.notEqual((await connect(peer, {}, '/rover/ws?token=bad')).status, 101);
  for (const [address, frame] of [[peer, drive], [peer, { type: 'auth', token: 'no' }],
    ['192.168.1.4', { type: 'auth', token: html.token }]]) {
    const socket = await connect(address);
    socket.send(frame);
    assert.equal(socket.writable, false);
  }
  assert.deepEqual(calls, []);
});

test('single controller, bounded frames, telemetry, priority stop on displacement, timeout and disconnect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { page, connect, calls, controlToken } = fixture(t);
  const open = async () => {
    const socket = await connect();
    socket.send({ type: 'auth', token: (await page()).token });
    await flush();
    assert.equal(socket.messages[0].type, 'ready');
    return socket;
  };
  const a = await open();
  a.send(drive);
  await flush();
  assert.deepEqual(calls[0], { action: 'drive', payload: { velocity: 0.2, angularVelocity: 0,
    durationMs: 350, watchdogTimeoutMs: 400, stream: true, minBatteryPct: 15 } });
  const ack = a.messages.at(-1);
  assert.ok(Number.isInteger(ack.gatewayMs));
  assert.deepEqual(ack, { type: 'ack', seq: 1, clientTs: 44, ok: true, gatewayMs: ack.gatewayMs,
    chassisRttMs: 8, moving: true, batteryPct: 68, yawDeg: 15 });
  const b = await open();
  assert.equal(a.writable, false);
  assert.equal(calls.at(-1).action, 'stop');
  a.send(drive);
  assert.equal(calls.length, 2);
  b.send({ type: 'ping', seq: 1, clientTs: 0 });
  await flush();
  assert.equal(b.messages.at(-1).reachable, true);
  b.send({ type: 'set_led', brightness: 255, seq: 2, clientTs: 1 });
  await flush();
  assert.deepEqual(calls.at(-1), { action: 'set_led', payload: { brightness: 255 } });
  b.send({ ...drive, seq: 3 });
  b.emit('close');
  assert.equal(calls.at(-1).action, 'stop');
  await flush();
  const c = await connect(peer, { authorization: `Bearer ${controlToken}` });
  c.send(drive);
  await flush();
  t.mock.timers.tick(449);
  assert.equal(calls.at(-1).action, 'drive');
  c.send({ type: 'ping', seq: 2, clientTs: 99 });
  t.mock.timers.tick(1);
  assert.equal(calls.at(-1).action, 'stop');
  await flush();
  const d = await open();
  d.send(drive);
  d.send({ type: 'stop', seq: 2, clientTs: 100 });
  assert.equal(calls.at(-1).action, 'stop');
  await flush();
  d.send({ type: 'ping', padding: 'a'.repeat(1024) });
  assert.equal(d.writable, false);
});

test('expired tokens, malformed velocities and out-of-range PWM cannot actuate hardware', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { page, connect, calls } = fixture(t);
  const { token } = await page();
  t.mock.timers.tick(1800001);
  const expired = await connect();
  expired.send({ type: 'auth', token });
  assert.equal(expired.writable, false);
  for (const fields of [{ velocity: 0.26 }, { angularVelocity: -1.3 }, { watchdogTimeoutMs: 501 },
    { stream: 1 }, { durationMs: 501 }, { type: 'set_led', brightness: 256 }]) {
    const socket = await connect();
    socket.send({ type: 'auth', token: (await page()).token });
    await flush();
    socket.send({ ...drive, ...fields });
    await flush();
    socket.emit('close');
  }
  assert.ok(calls.every(c => c.action === 'stop'));
});

test('local browser drives never wait for motion completion or send a loopback token to the browser', async () => {
  const client = createLocalRoverClient({ url: 'http://127.0.0.1:18794', token: crypto.randomUUID(),
    fetchImpl: async (url, options) => {
      assert.equal(url, 'http://127.0.0.1:18794/local/rover/command');
      return Response.json(JSON.parse(options.body));
    } });
  assert.equal((await client.command('drive', {}, { waitForCompletion: false })).waitForCompletion, false);
  assert.equal((await client.command('drive', {})).waitForCompletion, true);
});
