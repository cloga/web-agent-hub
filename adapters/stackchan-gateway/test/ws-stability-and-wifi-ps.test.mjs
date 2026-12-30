import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWebSocketServer, encodeWsFrame } from '../src/wsServer.mjs';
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
