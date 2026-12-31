import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWebSocketServer, encodeWsFrame } from '../src/wsServer.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { resolveGatewayLivenessOptions } from '../src/wsLiveness.mjs';
import { WIFI_NO_SLEEP_MARKER, patchWifiNoSleepSource, patchWifiNoSleepFile } from '../scripts/patch-firmware-wifi-ps.mjs';

function openRawWsClient(port, reqPath = '/ws') {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    const key = crypto.randomBytes(16).toString('base64');
    let buf = Buffer.alloc(0);
    sock.once('error', reject);
    sock.once('connect', () => {
      sock.write(
        `GET ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx >= 0) {
        sock.off('data', onData);
        resolve(sock);
      }
    };
    sock.on('data', onData);
  });
}

function encodeMaskedClientFrame(opcode, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(body.length);
  for (let i = 0; i < body.length; i += 1) masked[i] = body[i] ^ mask[i & 3];
  const header = Buffer.from([0x80 | opcode, 0x80 | body.length]);
  return Buffer.concat([header, mask, masked]);
}

test('CLI forwards WebSocket timing overrides and explicit gateway opts take priority', () => {
  const env = {
    STACKCHAN_WS_PING_INTERVAL_MS: '175',
    STACKCHAN_WS_MAX_MISSED_PONGS: '4',
    STACKCHAN_INACTIVITY_PROBE_TIMEOUT_MS: '120',
    STACKCHAN_INACTIVITY_PROBE_ATTEMPTS: '3',
  };
  const expected = { wsPingIntervalMs: 175, wsMaxMissedPongs: 4, inactivityProbeTimeoutMs: 120, inactivityProbeAttempts: 3 };
  const cfg = loadConfigFromEnv(env, { networkInterfaces: () => ({}) });
  for (const [key, value] of Object.entries(expected)) assert.equal(cfg[key], value, key);
  assert.deepEqual(resolveGatewayLivenessOptions({ wsPingIntervalMs: 0, inactivityProbeAttempts: 1 }, env),
    { ...expected, wsPingIntervalMs: 0, inactivityProbeAttempts: 1 });
  assert.equal(resolveGatewayLivenessOptions({ inactivityProbeTimeoutMs: 35_000 }, env).inactivityProbeTimeoutMs, 30_000);
});

test('default WS probe settles on RX without a timer tick, even after 4.5s of jitter', async (t) => {
  const server = http.createServer();
  const wss = createWebSocketServer({ httpServer: server, pingIntervalMs: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const connection = once(wss, 'connection');
  const sock = await openRawWsClient(server.address().port);
  t.after(() => { sock.destroy(); wss.close(); server.close(); });
  const [conn] = await connection;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const pings = t.mock.method(conn, 'ping');

  const healthy = conn.probeAlive();
  conn._ingest(encodeMaskedClientFrame(0x0a));
  assert.equal(await healthy, true);
  assert.equal(pings.mock.callCount(), 1);

  const jitter = conn.probeAlive();
  t.mock.timers.tick(2_999);
  assert.equal(pings.mock.callCount(), 2);
  t.mock.timers.tick(1);
  assert.equal(pings.mock.callCount(), 3);
  t.mock.timers.tick(1_500);
  assert.equal(conn.readyState, 'open');
  conn._ingest(encodeMaskedClientFrame(0x02, Buffer.from([1])));
  assert.equal(await jitter, true);
  assert.equal(pings.mock.callCount(), 3);

  const dead = conn.probeAlive();
  const closed = once(conn, 'close');
  t.mock.timers.tick(3_000);
  t.mock.timers.tick(3_000);
  t.mock.timers.tick(2_999);
  assert.equal(conn.readyState, 'open');
  t.mock.timers.tick(1);
  assert.equal(await dead, false);
  const [event] = await closed;
  assert.equal(event.code, 1001);
  assert.equal(event.reason, 'Liveness probe timeout');
  assert.equal(event.probeTimeoutMs, 9_000);
  assert.equal(event.probeAttempts, 3);
});

test('wsServer tolerates a single missed pong (maxMissedPongs=2) and closes only after consecutive misses', async (t) => {
  const server = http.createServer();
  const wss = createWebSocketServer({ httpServer: server, pingIntervalMs: 60, maxMissedPongs: 2 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { wss.close(); server.close(); });

  const port = server.address().port;
  const connPromise = new Promise((resolve) => wss.once('connection', resolve));
  const sock = await openRawWsClient(port);
  t.after(() => sock.destroy());
  const conn = await connPromise;

  let closedEvt = null;
  conn.on('close', (ev) => { closedEvt = ev; });

  // After 1st ping interval (~80ms): missed 1 pong, must STILL be open!
  await new Promise((r) => setTimeout(r, 85));
  assert.equal(conn.readyState, 'open');
  assert.equal(closedEvt, null);

  // Send a client PONG frame to reset missedPongs -> stays open across another interval
  sock.write(encodeMaskedClientFrame(0x0a, Buffer.alloc(0)));
  await new Promise((r) => setTimeout(r, 85));
  assert.equal(conn.readyState, 'open');
  assert.equal(closedEvt, null);

  // Now stop responding: after 2+ missed ping intervals, closes with 1001 Ping timeout
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(conn.readyState, 'closed');
  assert.equal(closedEvt?.code, 1001);
  assert.equal(closedEvt?.reason, 'Ping timeout');
  assert.equal(closedEvt?.initiator, 'local_ping_timeout');
  assert.equal(typeof closedEvt?.durationMs, 'number');
  assert.ok(encodeWsFrame(0x09, Buffer.alloc(0)).length >= 2);
});

test('WS probe retries a lost ping and settles on the next inbound frame without waiting another window', async (t) => {
  const server = http.createServer();
  const wss = createWebSocketServer({ httpServer: server, pingIntervalMs: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const connection = once(wss, 'connection');
  const sock = await openRawWsClient(server.address().port);
  t.after(() => { sock.destroy(); wss.close(); server.close(); });
  const [conn] = await connection;

  for (const [retry, opcode] of [[false, 0x0a], [true, 0x01]]) {
    let pings = 0;
    const readPing = (buf) => {
      assert.equal(buf[0] & 0x0f, 0x09);
      if (++pings === (retry ? 2 : 1)) sock.write(encodeMaskedClientFrame(opcode));
    };
    sock.on('data', readPing);
    const started = performance.now();
    assert.equal(await conn.probeAlive({ timeoutMs: 240 }), true);
    assert.ok(performance.now() - started < (retry ? 215 : 100), 'the connection must settle on RX, not a timer');
    sock.off('data', readPing);
    assert.equal(pings, retry ? 2 : 1);
    assert.equal(conn.readyState, 'open');
  }

  const started = performance.now();
  assert.equal(await conn.probeAlive({ timeoutMs: 120 }), false);
  assert.ok(performance.now() - started < 215, 'retry windows share the explicit total budget');
});

test('patch-firmware-wifi-ps patches SetPowerSaveLevel idempotently and rejects incompatible source', (t) => {
  const sample = `    virtual void SetPowerSaveLevel(PowerSaveLevel level) override
    {
        if (level != PowerSaveLevel::LOW_POWER) {
            power_save_timer_->WakeUp();
        }
        WifiBoard::SetPowerSaveLevel(level);
    }`;
  const first = patchWifiNoSleepSource(sample);
  assert.equal(first.changed, true);
  assert.match(first.source, new RegExp(WIFI_NO_SLEEP_MARKER));
  assert.match(first.source, /WifiBoard::SetPowerSaveLevel\(PowerSaveLevel::PERFORMANCE\)/);
  assert.equal(patchWifiNoSleepSource(first.source).changed, false);
  assert.throws(() => patchWifiNoSleepSource('invalid'), /SetPowerSaveLevel/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-wifi-ps-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const boardDir = path.join(tmp, 'main', 'hal', 'board');
  fs.mkdirSync(boardDir, { recursive: true });
  fs.writeFileSync(path.join(boardDir, 'stackchan.cc'), sample, 'utf8');
  assert.equal(patchWifiNoSleepFile(tmp).changed, true);
  assert.equal(patchWifiNoSleepFile(tmp).changed, false);
});
