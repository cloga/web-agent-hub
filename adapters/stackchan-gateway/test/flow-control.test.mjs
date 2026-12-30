import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import {
  DEFAULT_HIGH_WATER_BYTES,
  DEFAULT_LOW_WATER_BYTES,
  DEFAULT_STALL_TIMEOUT_MS,
  attachBidirectionalFlowControl,
  createSocketBackpressureGuard,
} from '../src/flowControl.mjs';
import { createSupervisorEdgeProxy } from '../src/supervisorProxy.mjs';
import { createWebSocketServer, encodeWsFrame } from '../src/wsServer.mjs';

function makeFakeSocket() {
  const sock = new EventEmitter();
  sock.writableLength = 0;
  sock.destroyed = false;
  sock.writable = true;
  sock.paused = false;
  sock.writes = [];
  sock.pause = () => { sock.paused = true; };
  sock.resume = () => { sock.paused = false; };
  sock.write = (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    sock.writes.push(buf);
    sock.writableLength += buf.length;
    return sock.writableLength < DEFAULT_HIGH_WATER_BYTES;
  };
  sock.drainTo = (bytes) => {
    sock.writableLength = Math.max(0, bytes);
    if (sock.writableLength === 0) sock.emit('drain');
  };
  sock.destroy = () => {
    if (sock.destroyed) return;
    sock.destroyed = true;
    sock.writable = false;
    sock.emit('close');
  };
  sock.end = () => sock.destroy();
  return sock;
}

test('flowControl defaults match 8 MiB / 1 MiB / 60s and enforce pause, resume, and stall cutoff', async () => {
  assert.equal(DEFAULT_HIGH_WATER_BYTES, 8 * 1024 * 1024);
  assert.equal(DEFAULT_LOW_WATER_BYTES, 1 * 1024 * 1024);
  assert.equal(DEFAULT_STALL_TIMEOUT_MS, 60_000);

  // 1. Pause above highWater, resume below lowWater
  const src = makeFakeSocket();
  const dst = makeFakeSocket();
  const events = [];
  const fc = attachBidirectionalFlowControl(src, dst, {
    highWaterBytes: 1000,
    lowWaterBytes: 200,
    stallTimeoutMs: 500,
    tickMs: 10,
    onEvent: (ev) => events.push(ev),
  });
  src.emit('data', Buffer.alloc(1200));
  assert.equal(src.paused, true, 'source socket must pause once destination buffer crosses highWater');
  assert.equal(fc.getStats().pauses, 1);

  dst.drainTo(500); // still above lowWater (200) -> remains paused
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(src.paused, true);

  dst.drainTo(100); // below lowWater -> resumes
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(src.paused, false);
  assert.equal(fc.getStats().resumes, 1);
  fc.cleanup();

  // 2. Stall cutoff destroys both sockets when destination drains nothing past stallTimeoutMs
  const stallSrc = makeFakeSocket();
  const stallDst = makeFakeSocket();
  const stallEvents = [];
  const stallFc = attachBidirectionalFlowControl(stallSrc, stallDst, {
    highWaterBytes: 100,
    lowWaterBytes: 20,
    stallTimeoutMs: 45,
    tickMs: 10,
    onEvent: (ev) => stallEvents.push(ev),
  });
  stallSrc.emit('data', Buffer.alloc(200));
  assert.equal(stallSrc.paused, true);
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(stallDst.destroyed, true, 'stalled socket must be cut off');
  assert.equal(stallSrc.destroyed, true, 'peer socket must also be cleaned up on stall cutoff');
  assert.equal(stallFc.getStats().stallCutoffs, 1);
  assert.ok(stallEvents.some((e) => e.type === 'stall_cutoff'));
});

test('createSocketBackpressureGuard bounds wsServer outbound writes and cuts off stalled clients', async () => {
  const sock = makeFakeSocket();
  let cutoffs = 0;
  const guard = createSocketBackpressureGuard(sock, {
    highWaterBytes: 500,
    lowWaterBytes: 100,
    stallTimeoutMs: 40,
    tickMs: 10,
    onStall: () => { cutoffs += 1; sock.destroy(); },
  });
  assert.equal(guard.canWrite(300), true);
  sock.write(Buffer.alloc(600));
  assert.equal(guard.canWrite(100), false, 'must signal backpressure above highWaterBytes');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(cutoffs, 1);
  assert.equal(sock.destroyed, true);
  guard.cleanup();
});

test('supervisorProxy GET /__hub/ping returns 204/404/502 three-state reachability with loopback/token gating', async (t) => {
  const backend = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const wss = createWebSocketServer({
    httpServer: backend,
    pathMatcher: (p) => p === '/ws',
  });
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const backendPort = backend.address().port;
  t.after(() => { wss.close(); backend.close(); });

  const proxy = createSupervisorEdgeProxy({
    host: '127.0.0.1',
    port: 0,
    proxySecret: '0123456789abcdef0123456789abcdef',
    targetWaitTimeoutMs: 50,
    logger: { log() {}, warn() {}, error() {} },
  });
  const addr = await proxy.start();
  t.after(() => proxy.close());
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // 1. No backend target -> 502 GATEWAY_UNAVAILABLE
  const res502 = await fetch(`${baseUrl}/__hub/ping`);
  assert.equal(res502.status, 502);
  assert.equal(res502.headers.get('cache-control'), 'no-store');
  assert.equal((await res502.json()).code, 'GATEWAY_UNAVAILABLE');

  // 2. Backend ready -> 204 No Content
  proxy.setTarget({ host: '127.0.0.1', port: backendPort });
  const res204 = await fetch(`${baseUrl}/__hub/ping`);
  assert.equal(res204.status, 204);
  assert.equal(res204.headers.get('cache-control'), 'no-store');

  // 3. Backend ready, target deviceId offline (loopback caller allowed) -> 404 DEVICE_OFFLINE
  const res404 = await fetch(`${baseUrl}/__hub/ping?deviceId=stackchan-1`);
  assert.equal(res404.status, 404);
  assert.equal((await res404.json()).code, 'DEVICE_OFFLINE');

  // 4. Proxied public request with X-Forwarded-For cannot enumerate deviceId without control token (falls back to 204)
  const resPublic = await fetch(`${baseUrl}/__hub/ping?deviceId=stackchan-1`, {
    headers: { 'x-forwarded-for': '203.0.113.10' },
  });
  assert.equal(resPublic.status, 204);

  // 5. Connect hardware WS for stackchan-1 -> /__hub/ping?deviceId=stackchan-1 returns 204
  const wsReq = http.request({
    host: '127.0.0.1',
    port: addr.port,
    path: '/ws?deviceId=stackchan-1',
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
      'Sec-WebSocket-Version': '13',
    },
  });
  const upgradedSocket = await new Promise((resolve, reject) => {
    wsReq.on('upgrade', (_res, socket) => resolve(socket));
    wsReq.on('error', reject);
    wsReq.end();
  });
  t.after(() => { try { upgradedSocket.destroy(); } catch {} });
  await new Promise((r) => setTimeout(r, 30));

  const resDevOnline = await fetch(`${baseUrl}/__hub/ping?deviceId=stackchan-1`);
  assert.equal(resDevOnline.status, 204);
  upgradedSocket.write(encodeWsFrame(0x8, Buffer.alloc(0), { masked: true }));
});

test('supervisorProxy WS tunnel preserves full buffered burst on clean backend half-close without truncation', async (t) => {
  const payloadSize = 512 * 1024;
  const burstPayload = crypto.randomBytes(payloadSize);
  const backend = http.createServer();
  backend.on('upgrade', (req, sock) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    sock.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sock.write(burstPayload);
    sock.end();
  });
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const backendPort = backend.address().port;
  t.after(() => backend.close());

  const proxy = createSupervisorEdgeProxy({
    host: '127.0.0.1',
    port: 0,
    proxySecret: '0123456789abcdef0123456789abcdef',
    logger: { log() {}, warn() {}, error() {} },
  });
  const addr = await proxy.start();
  proxy.setTarget({ host: '127.0.0.1', port: backendPort });
  t.after(() => proxy.close());

  const received = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: addr.port,
      path: '/ws?deviceId=half-close-test',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        'Sec-WebSocket-Version': '13',
      },
    });
    req.on('upgrade', (_res, sock, head) => {
      sock.pause();
      const chunks = [];
      if (head && head.length > 0) chunks.push(head);
      sock.on('data', (c) => chunks.push(c));
      sock.on('error', reject);
      sock.on('end', () => resolve(Buffer.concat(chunks)));
      setTimeout(() => sock.resume(), 150);
    });
    req.on('error', reject);
    req.end();
  });

  assert.equal(received.length, payloadSize, 'clean half-close must deliver all 512 KiB without truncation');
  assert.equal(Buffer.compare(received, burstPayload), 0);

  // Also verify attachBidirectionalFlowControl never emits unhandled error during peer teardown
  const errA = makeFakeSocket();
  const errB = makeFakeSocket();
  errB.destroy = () => {
    if (errB.destroyed) return;
    errB.destroyed = true;
    errB.emit('error', new Error('simulated ECONNRESET during teardown'));
    errB.emit('close', true);
  };
  attachBidirectionalFlowControl(errA, errB, { highWaterBytes: 1000, lowWaterBytes: 200, stallTimeoutMs: 500 });
  assert.doesNotThrow(() => errA.emit('error', new Error('boom')));

  // Regression: paused + draining direction draining into 0 < writableLength <= lowWaterBytes
  // must NOT trigger premature stall_cutoff while stallTimeoutMs has not elapsed
  const pdSrc = makeFakeSocket();
  const pdDst = makeFakeSocket();
  pdDst.writableEnded = false;
  pdDst.end = () => { pdDst.writableEnded = true; };
  const pdEvents = [];
  const pdFc = attachBidirectionalFlowControl(pdSrc, pdDst, {
    highWaterBytes: 1000,
    lowWaterBytes: 200,
    stallTimeoutMs: 60_000,
    tickMs: 10,
    onEvent: (ev) => pdEvents.push(ev),
  });
  pdSrc.emit('data', Buffer.alloc(1200));
  assert.equal(pdSrc.paused, true);
  pdSrc.emit('end');
  pdDst.drainTo(150); // drops below lowWaterBytes (200) while still > 0 and draining
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(pdDst.destroyed, false, 'draining below lowWater must not prematurely destroy dst');
  assert.equal(pdFc.getStats().stallCutoffs, 0);
  assert.equal(pdEvents.some((e) => e.type === 'stall_cutoff'), false);
  pdDst.drainTo(0);
  await new Promise((r) => setTimeout(r, 25));
  pdFc.cleanup();
});
