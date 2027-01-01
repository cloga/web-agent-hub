import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { createWebSocketServer, encodeWsFrame } from '../src/wsServer.mjs';
import { logDeviceClose } from '../src/wsLiveness.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createSupervisorEdgeProxy } from '../src/supervisorProxy.mjs';

function connectRawWs({ port, path = '/ws?deviceId=sc-test-1', headers = {} }) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    let upgraded = false;
    let recvBuf = Buffer.alloc(0);

    socket.on('connect', () => {
      const extraHeaders = Object.entries(headers).map(([k, v]) => `${k}: ${v}`);
      socket.write([
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        ...extraHeaders,
      ].join('\r\n') + '\r\n\r\n');
    });

    socket.on('data', (chunk) => {
      if (upgraded) return;
      recvBuf = Buffer.concat([recvBuf, chunk]);
      const idx = recvBuf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      const head = recvBuf.subarray(0, idx).toString('latin1');
      if (!/^HTTP\/1\.[01] 101\b/.test(head)) {
        reject(new Error(`Upgrade rejected: ${head.split('\r\n')[0]}`));
        return;
      }
      upgraded = true;
      resolve({
        socket,
        sendText(text) {
          socket.write(encodeWsFrame(0x1, Buffer.from(String(text), 'utf8'), { masked: true }));
        },
        sendPong(payload = Buffer.alloc(0)) {
          socket.write(encodeWsFrame(0xa, payload, { masked: true }));
        },
        sendClose(code = 1000, reason = '') {
          const reasonBuf = reason ? Buffer.from(reason, 'utf8') : Buffer.alloc(0);
          const body = Buffer.allocUnsafe(2 + reasonBuf.length);
          body.writeUInt16BE(code, 0);
          if (reasonBuf.length > 0) reasonBuf.copy(body, 2);
          socket.write(encodeWsFrame(0x8, body, { masked: true }));
        },
      });
    });

    socket.on('error', reject);
  });
}

function waitForEvent(emitter, event, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), timeoutMs);
    emitter.once(event, (payload) => {
      clearTimeout(t);
      resolve(payload);
    });
  });
}

test('wsServer attributes local_ping_timeout, local_shutdown, local_close, remote_close_frame, remote_eof, and tcp_error', async (t) => {
  const httpServer = http.createServer();
  const wss = createWebSocketServer({ httpServer, pingIntervalMs: 40 });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  t.after(async () => {
    wss.close();
    await new Promise((resolve) => httpServer.close(resolve));
  });

  await t.test('unmasked text closes with a header-only 1002 warning', async () => {
    const connPromise = waitForEvent(wss, 'connection');
    const client = await connectRawWs({ port });
    const conn = await connPromise;
    const closePromise = waitForEvent(conn, 'close');
    const payload = Buffer.from('synthetic-payload');
    const frame = encodeWsFrame(0x1, payload);
    client.socket.write(frame);
    const ev = await closePromise;
    client.socket.destroy();

    assert.equal(ev.code, 1002);
    assert.equal(ev.reason, 'Client frames must be masked');
    assert.ok(ev.protocolDiag?.bufferedBytes >= 2 && ev.protocolDiag.bufferedBytes <= frame.length);
    assert.deepEqual(ev.protocolDiag, {
      frameHex: frame.subarray(0, 2).toString('hex'), opcode: 1, fin: true, masked: false,
      payloadLenByte: payload.length, bufferedBytes: ev.protocolDiag.bufferedBytes,
    });
    const warn = [], info = [];
    const close = logDeviceClose({ conn, id: 'sc-test' }, ev, {
      warn: (line) => warn.push(line), info: (line) => info.push(line),
    });
    assert.deepEqual(close.protocolDiag, ev.protocolDiag);
    assert.equal(info.length, 0);
    assert.equal(warn.length, 1);
    assert.ok(warn[0].endsWith(`diag=hex=${ev.protocolDiag.frameHex} op=1 fin=1 mask=0 len=${payload.length} buf=${ev.protocolDiag.bufferedBytes}`));
    assert.ok(!warn[0].includes(payload.toString()) && !warn[0].includes(payload.subarray(0, 4).toString('hex')));
  });

  await t.test('buffered continuation reports its own extended header, not the following frame', async () => {
    const connPromise = waitForEvent(wss, 'connection');
    const client = await connectRawWs({ port });
    const conn = await connPromise;
    const closePromise = waitForEvent(conn, 'close');
    const frame = encodeWsFrame(0x0, Buffer.alloc(126, 0x58), { masked: true });
    const following = encodeWsFrame(0x1, Buffer.from('synthetic'), { masked: true });
    const chunk = Buffer.concat([frame, following]);
    conn._ingest(chunk);
    const ev = await closePromise;
    client.socket.destroy();
    assert.equal(ev.code, 1002);
    assert.equal(ev.reason, 'Unexpected continuation frame');
    assert.deepEqual(ev.protocolDiag, {
      frameHex: frame.subarray(0, 6).toString('hex'), opcode: 0, fin: true, masked: true,
      payloadLenByte: 126, bufferedBytes: chunk.length,
    });
  });

  // 1. local_ping_timeout via pingIntervalMs (also verify diagnostic timestamps & ages)
  {
    const connPromise = waitForEvent(wss, 'connection');
    const client = await connectRawWs({ port });
    const conn = await connPromise;
    assert.equal(typeof conn.connectedAtMs, 'number');
    client.sendText('hello');
    client.sendPong(Buffer.from('ok'));
    const closeEv = await waitForEvent(conn, 'close');
    client.socket.destroy();
    assert.equal(closeEv.code, 1001);
    assert.equal(closeEv.reason, 'Ping timeout');
    assert.equal(closeEv.initiator, 'local_ping_timeout');
    assert.equal(conn.closeInitiator, 'local_ping_timeout');
    assert.equal(typeof closeEv.durationMs, 'number');
    assert.ok(closeEv.durationMs >= 0);
    assert.equal(typeof closeEv.lastRxAgeMs, 'number');
    assert.equal(typeof closeEv.lastPongAgeMs, 'number');
    assert.equal(typeof conn.lastPingAtMs, 'number');
    assert.equal(typeof conn.lastPongAtMs, 'number');
    assert.equal(closeEv.errorCode, '');
  }

  // 2. remote_close_frame
  {
    const connPromise = waitForEvent(wss, 'connection');
    const client = await connectRawWs({ port });
    const conn = await connPromise;
    const closePromise = waitForEvent(conn, 'close');
    client.sendClose(1000, 'bye-device');
    const closeEv = await closePromise;
    client.socket.destroy();
    assert.equal(closeEv.code, 1000);
    assert.equal(closeEv.reason, 'bye-device');
    assert.equal(closeEv.initiator, 'remote_close_frame');
    assert.equal(conn.closeInitiator, 'remote_close_frame');
    assert.ok(!Object.hasOwn(closeEv, 'protocolDiag'));
  }

  // 3. remote_eof (TCP FIN without WS Close frame -> 1006)
  {
    const connPromise = waitForEvent(wss, 'connection');
    const client = await connectRawWs({ port });
    const conn = await connPromise;
    const closePromise = waitForEvent(conn, 'close');
    client.socket.end();
    const closeEv = await closePromise;
    assert.equal(closeEv.code, 1006);
    assert.equal(closeEv.initiator, 'remote_eof');
    assert.equal(conn.closeInitiator, 'remote_eof');
    assert.equal(closeEv.errorCode, '');
  }

  // 4. local_close
  {
    const connPromise = waitForEvent(wss, 'connection');
    const client = await connectRawWs({ port });
    const conn = await connPromise;
    const closePromise = waitForEvent(conn, 'close');
    conn.close(1000, 'sleep');
    const closeEv = await closePromise;
    client.socket.destroy();
    assert.equal(closeEv.code, 1000);
    assert.equal(closeEv.reason, 'sleep');
    assert.equal(closeEv.initiator, 'local_close');
  }

  // 5. tcp_error (socket emits error with code ECONNRESET)
  {
    const connPromise = waitForEvent(wss, 'connection');
    const client = await connectRawWs({ port });
    const conn = await connPromise;
    const errors = [];
    conn.on('error', (e) => errors.push(e.code));
    const closePromise = waitForEvent(conn, 'close');
    conn.req.socket.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    const closeEv = await closePromise;
    client.socket.destroy();
    assert.deepEqual(errors, ['ECONNRESET']);
    assert.equal(closeEv.code, 1006);
    assert.equal(closeEv.initiator, 'tcp_error');
    assert.equal(closeEv.errorCode, 'ECONNRESET');
    assert.equal(conn.socketErrorCode, 'ECONNRESET');
  }

  // 6. local_shutdown via wss.close()
  {
    const connPromise = waitForEvent(wss, 'connection');
    const client = await connectRawWs({ port });
    const conn = await connPromise;
    const closePromise = waitForEvent(conn, 'close');
    wss.close();
    const closeEv = await closePromise;
    client.socket.destroy();
    assert.equal(closeEv.code, 1001);
    assert.equal(closeEv.initiator, 'local_shutdown');
  }
});

test('logDeviceClose warns for bare 1002 and for an event carrying protocol diagnostics', () => {
  const device = { id: 'sc-test', conn: { id: 'conn-test' } };
  const warn = [], info = [];
  const logger = { warn: (line) => warn.push(line), info: (line) => info.push(line) };
  const protocolDiag = { frameHex: '8100', opcode: 1, fin: true, masked: false, payloadLenByte: 0, bufferedBytes: 2 };
  assert.ok(!Object.hasOwn(logDeviceClose(device, { code: 1002 }, logger), 'protocolDiag'));
  logDeviceClose(device, { code: 1000, protocolDiag }, logger);
  assert.equal(info.length, 0);
  assert.equal(warn.length, 2);
  assert.doesNotMatch(warn[0], /diag=/);
  assert.match(warn[1], /diag=hex=8100 op=1 fin=1 mask=0 len=0 buf=2$/);
});

test('exhausted WS probe has a separate reason and reports its retry budget', async (t) => {
  const httpServer = http.createServer();
  const wss = createWebSocketServer({ httpServer, pingIntervalMs: 0 });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const connection = waitForEvent(wss, 'connection');
  const client = await connectRawWs({ port: httpServer.address().port });
  t.after(() => { client.socket.destroy(); wss.close(); httpServer.close(); });
  const conn = await connection;
  const cancel = new AbortController();
  const cancelled = conn.probeAlive({ timeoutMs: 40, signal: cancel.signal });
  cancel.abort();
  assert.equal(await cancelled, false);
  assert.equal(await conn.probeAlive({ timeoutMs: 40, closeOnFail: false }), false);
  assert.equal(conn.readyState, 'open');

  const closed = waitForEvent(conn, 'close');
  assert.equal(await conn.probeAlive({ timeoutMs: 120 }), false);
  const ev = await closed;
  assert.equal(ev.code, 1001);
  assert.equal(ev.reason, 'Liveness probe timeout');
  assert.equal(ev.initiator, 'local_ping_timeout');
  assert.equal(ev.probeAttempts, 3);
  assert.equal(ev.probeTimeoutMs, 120);
});

test('gatewayDeviceSession logs redacted WS close/error attribution and persists initiator in deviceHealth', async () => {
  const logs = [];
  const capture = (level) => (...args) => logs.push({ level, text: args.map(String).join(' ') });
  const gw = createStackChanGateway({
    port: 0,
    deviceToken: 'DEV_SECRET_TOKEN_XYZ',
    lanPresenceProbe: false,
    downlinkPacing: false,
    logger: { info: capture('info'), warn: capture('warn'), error: capture('error'), log: capture('info'), debug() {} },
  });
  const addr = await gw.start();
  try {
    // 1. Abrupt remote EOF with secret in query string -> structured log + deviceHealth initiator + zero secret leak
    const c1 = await connectRawWs({
      port: addr.port,
      path: '/ws?deviceId=dc:b4:d9:77:28:7c&token=DEV_SECRET_TOKEN_XYZ',
    });
    c1.sendText(JSON.stringify({ type: 'hello', version: 1, audio_params: { format: 'opus', sample_rate: 16000, channels: 1 } }));
    await new Promise((r) => setTimeout(r, 30));
    c1.socket.end();
    await new Promise((r) => setTimeout(r, 50));

    const closeLog1 = logs.find((l) => l.text.includes('[stackchan-gateway] ws close') && l.text.includes('initiator=remote_eof'));
    assert.ok(closeLog1, `expected remote_eof ws close log, got: ${JSON.stringify(logs)}`);
    assert.equal(closeLog1.level, 'warn');
    assert.match(closeLog1.text, /connId=[0-9a-f]{16}/);
    assert.match(closeLog1.text, /deviceId=dc:b4:d9:77:28:7c/);
    assert.match(closeLog1.text, /code=1006/);
    assert.match(closeLog1.text, /durationMs=\d+/);
    assert.match(closeLog1.text, /lastRxAgeMs=\d+/);
    assert.match(closeLog1.text, /errorCode=-/);
    assert.equal(logs.some((l) => l.text.includes('DEV_SECRET_TOKEN_XYZ')), false, 'device token must never appear in logs');

    const health1 = gw.getDiagnostics().hardwareHealth;
    assert.equal(health1.lastDisconnect?.code, 1006);
    assert.equal(health1.lastDisconnect?.initiator, 'remote_eof');
    assert.equal(health1.recentEvents[0]?.initiator, 'remote_eof');

    // 2. Remote close frame whose reason includes a Bearer token -> redacted in logs
    const c2 = await connectRawWs({
      port: addr.port,
      path: '/ws?deviceId=dc:b4:d9:77:28:7c&token=DEV_SECRET_TOKEN_XYZ',
    });
    await new Promise((r) => setTimeout(r, 20));
    c2.sendClose(1000, 'Bearer SUPER_SECRET_BEARER_999');
    await new Promise((r) => setTimeout(r, 40));
    c2.socket.destroy();

    const closeLog2 = logs.find((l) => l.text.includes('[stackchan-gateway] ws close') && l.text.includes('initiator=remote_close_frame'));
    assert.ok(closeLog2, 'expected remote_close_frame log');
    assert.equal(closeLog2.level, 'info');
    assert.equal(closeLog2.text.includes('SUPER_SECRET_BEARER_999'), false, 'Bearer token in close reason must be redacted');
    assert.match(closeLog2.text, /\[REDACTED\]/);
  } finally {
    await gw.stop();
  }
});

test('supervisorProxy logs per-connection upgrade tunnel errors and closes without leaking query tokens', async () => {
  const logs = [];
  const capture = (level) => (...args) => logs.push({ level, text: args.map(String).join(' ') });
  const proxy = createSupervisorEdgeProxy({
    host: '127.0.0.1',
    port: 0,
    proxySecret: 'INTERNAL_PROXY_SECRET_ABC',
    logger: { info: capture('info'), warn: capture('warn'), log: capture('log') },
  });
  const proxyAddr = await proxy.start();

  // Reserve and immediately close a port so upstream connect deterministically fails with ECONNREFUSED
  const deadServer = net.createServer();
  await new Promise((resolve) => deadServer.listen(0, '127.0.0.1', resolve));
  const deadPort = deadServer.address().port;
  await new Promise((resolve) => deadServer.close(resolve));

  const gw = createStackChanGateway({
    port: 0,
    deviceToken: 'PROXY_QUERY_SECRET_777',
    lanPresenceProbe: false,
    downlinkPacing: false,
    logger: { info() {}, warn() {}, error() {}, log() {}, debug() {} },
  });
  const gwAddr = await gw.start();

  try {
    // 1. Upstream connect failure (handshake101=false, side=upstream, errorCode=ECONNREFUSED)
    proxy.setTarget({ host: '127.0.0.1', port: deadPort });
    await assert.rejects(
      () => connectRawWs({
        port: proxyAddr.port,
        path: '/ws?deviceId=sc-dead-upstream&token=PROXY_QUERY_SECRET_777',
      }),
      /502 Bad Gateway/,
    );
    await new Promise((r) => setTimeout(r, 40));

    const upstreamErrLog = logs.find(
      (l) => l.text.includes('[stackchan-supervisor] ws tunnel error')
        && l.text.includes('deviceId=sc-dead-upstream')
        && l.text.includes('side=upstream'),
    );
    assert.ok(upstreamErrLog, `expected upstream tunnel error log, got: ${JSON.stringify(logs)}`);
    assert.match(upstreamErrLog.text, new RegExp(`targetPort=${deadPort}`));
    assert.match(upstreamErrLog.text, /errorCode=ECONNREFUSED/);
    assert.match(upstreamErrLog.text, /handshake101=false/);

    // 2. Live 101 tunnel followed by client disconnect (handshake101=true, side=client)
    proxy.setTarget({ host: '127.0.0.1', port: gwAddr.port });
    const client = await connectRawWs({
      port: proxyAddr.port,
      path: '/ws?deviceId=sc-live-tunnel&token=PROXY_QUERY_SECRET_777',
    });
    await new Promise((r) => setTimeout(r, 30));
    client.socket.destroy();
    await new Promise((r) => setTimeout(r, 50));

    const closeLog = logs.find(
      (l) => l.text.includes('[stackchan-supervisor] ws tunnel close')
        && l.text.includes('deviceId=sc-live-tunnel'),
    );
    assert.ok(closeLog, `expected live tunnel close log, got: ${JSON.stringify(logs)}`);
    assert.match(closeLog.text, new RegExp(`targetPort=${gwAddr.port}`));
    assert.match(closeLog.text, /side=(?:client|upstream)/);
    assert.match(closeLog.text, /durationMs=\d+/);
    assert.match(closeLog.text, /handshake101=true/);

    // Zero secret/token leaks across all proxy logs
    assert.equal(logs.some((l) => l.text.includes('PROXY_QUERY_SECRET_777')), false);
    assert.equal(logs.some((l) => l.text.includes('INTERNAL_PROXY_SECRET_ABC')), false);
  } finally {
    await proxy.close();
    await gw.stop();
  }
});
