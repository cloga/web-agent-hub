import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';

import { createWebSocketServer, encodeWsFrame } from '../src/wsServer.mjs';
import {
  STACKCHAN_MSG,
  encodeStackChanFrame,
  decodeStackChanFrame,
  parseXiaozhiJson,
  buildHelloReply,
  buildTtsState,
  buildSttMessage,
  buildEmotionMessage,
  buildMcpRequest,
} from '../src/protocol.mjs';
import { createVisionRingBuffer } from '../src/visionBuffer.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function startHttpServer() {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port });
    });
  });
}

function closeHttpServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

function decodeSingleServerFrame(buf) {
  if (buf.length < 2) {
    return null;
  }
  const fin = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  const maskLen = masked ? 4 : 0;
  if (buf.length < offset + maskLen + len) {
    return null;
  }
  const payload = buf.subarray(offset + maskLen, offset + maskLen + len);
  return {
    fin,
    opcode,
    masked,
    payload,
    totalLength: offset + maskLen + len,
  };
}

function connectRawWs(port, path = '/ws', headers = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto
      .createHash('sha1')
      .update(`${key}${WS_GUID}`)
      .digest('base64');

    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      const extraHeaders = Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join('');
      socket.write(
        `GET ${path} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          'Sec-WebSocket-Version: 13\r\n' +
          extraHeaders +
          '\r\n'
      );
    });

    let raw = Buffer.alloc(0);
    const onData = (chunk) => {
      raw = Buffer.concat([raw, chunk]);
      const sep = raw.indexOf('\r\n\r\n');
      if (sep === -1) {
        return;
      }
      socket.off('data', onData);
      const headerText = raw.subarray(0, sep).toString('utf8');
      const remainder = raw.subarray(sep + 4);
      const statusLine = headerText.split('\r\n')[0];
      resolve({ socket, headerText, statusLine, expectedAccept, remainder });
    };

    socket.on('data', onData);
    socket.once('error', reject);
  });
}

function waitForServerFrame(socket, initialBuf = Buffer.alloc(0)) {
  return new Promise((resolve, reject) => {
    let buf = initialBuf;
    const tryDecode = () => {
      const frame = decodeSingleServerFrame(buf);
      if (frame) {
        socket.off('data', onData);
        resolve({ frame, remainder: buf.subarray(frame.totalLength) });
      }
    };
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      tryDecode();
    };
    socket.on('data', onData);
    socket.once('error', reject);
    tryDecode();
  });
}

test('wsServer: RFC 6455 handshake, auth/path guards, text/binary/fragmented frames, ping/pong, close, and maxPayloadBytes', async (t) => {
  const { server, port } = await startHttpServer();
  const wss = createWebSocketServer({
    httpServer: server,
    maxPayloadBytes: 128 * 1024,
    pingIntervalMs: 0,
    authenticate: async (req, url) => {
      const token = url.searchParams.get('token') || req.headers['x-auth-token'];
      return token === 'secret-token' ? { deviceId: 'stackchan-01' } : null;
    },
  });

  t.after(async () => {
    wss.close();
    await closeHttpServer(server);
  });

  // 1. Path rejection -> 404
  {
    const res = await connectRawWs(port, '/unknown?token=secret-token');
    assert.match(res.statusLine, /^HTTP\/1\.1 404 /);
    res.socket.destroy();
  }

  // 2. Auth rejection -> 401
  {
    const res = await connectRawWs(port, '/ws?token=wrong');
    assert.match(res.statusLine, /^HTTP\/1\.1 401 /);
    res.socket.destroy();
  }

  // 3. Handshake + text/binary/fragmented/ping/64-bit payload/close
  {
    const serverConnPromise = new Promise((resolve) => wss.once('connection', resolve));
    const res = await connectRawWs(port, '/stackChan/ws?token=secret-token');
    assert.match(res.statusLine, /^HTTP\/1\.1 101 /);
    assert.ok(res.headerText.includes(`Sec-WebSocket-Accept: ${res.expectedAccept}`));

    const conn = await serverConnPromise;
    assert.equal(conn.readyState, 'open');
    assert.deepEqual(conn.auth, { deviceId: 'stackchan-01' });
    assert.equal(wss.clients.size, 1);

    // Masked text frame (7-bit)
    const textPromise = new Promise((resolve) => conn.once('text', resolve));
    res.socket.write(encodeWsFrame(0x1, 'hello-stackchan', { masked: true }));
    assert.equal(await textPromise, 'hello-stackchan');

    // Server -> client JSON reply
    const jsonFramePromise = waitForServerFrame(res.socket, res.remainder);
    conn.sendJson({ type: 'hello', ok: true });
    const { frame: jsonFrame, remainder: rem1 } = await jsonFramePromise;
    assert.equal(jsonFrame.opcode, 0x1);
    assert.equal(jsonFrame.masked, false);
    assert.deepEqual(JSON.parse(jsonFrame.payload.toString('utf8')), { type: 'hello', ok: true });

    // Masked binary frame (16-bit length > 125)
    const binPayload = crypto.randomBytes(512);
    const binPromise = new Promise((resolve) => conn.once('binary', resolve));
    res.socket.write(encodeWsFrame(0x2, binPayload, { masked: true }));
    assert.deepEqual(await binPromise, binPayload);

    // Server -> client binary reply
    const binReplyPromise = waitForServerFrame(res.socket, rem1);
    conn.sendBinary(Buffer.from([0x01, 0x02, 0x03]));
    const { frame: binReply, remainder: rem2 } = await binReplyPromise;
    assert.equal(binReply.opcode, 0x2);
    assert.deepEqual(binReply.payload, Buffer.from([0x01, 0x02, 0x03]));

    // 64-bit length frame (> 65535 bytes)
    const largePayload = Buffer.alloc(70_000, 0x5a);
    const largePromise = new Promise((resolve) => conn.once('binary', resolve));
    res.socket.write(encodeWsFrame(0x2, largePayload, { masked: true }));
    const receivedLarge = await largePromise;
    assert.equal(receivedLarge.length, 70_000);
    assert.equal(receivedLarge[0], 0x5a);
    assert.equal(receivedLarge[69_999], 0x5a);

    // Fragmented text frame (fin=false + continuation fin=true)
    const fragPromise = new Promise((resolve) => conn.once('text', resolve));
    res.socket.write(encodeWsFrame(0x1, 'part-1-', { masked: true, fin: false }));
    res.socket.write(encodeWsFrame(0x0, 'part-2', { masked: true, fin: true }));
    assert.equal(await fragPromise, 'part-1-part-2');

    // Ping -> auto Pong
    const pongPromise = waitForServerFrame(res.socket, rem2);
    res.socket.write(encodeWsFrame(0x9, Buffer.from('hb-1'), { masked: true }));
    const { frame: pongFrame, remainder: rem3 } = await pongPromise;
    assert.equal(pongFrame.opcode, 0xa);
    assert.equal(pongFrame.payload.toString('utf8'), 'hb-1');

    // Close -> echoed Close & server close event
    const serverClosePromise = new Promise((resolve) => conn.once('close', resolve));
    const clientCloseEchoPromise = waitForServerFrame(res.socket, rem3);
    const closePayload = Buffer.alloc(6);
    closePayload.writeUInt16BE(1000, 0);
    closePayload.write('bye!', 2, 'utf8');
    res.socket.write(encodeWsFrame(0x8, closePayload, { masked: true }));

    const closeEvent = await serverClosePromise;
    assert.equal(closeEvent.code, 1000);
    assert.equal(closeEvent.reason, 'bye!');
    assert.equal(closeEvent.initiator, 'remote_close_frame');
    assert.equal(typeof closeEvent.durationMs, 'number');
    assert.equal(conn.readyState, 'closed');
    assert.equal(wss.clients.size, 0);

    const { frame: echoedClose } = await clientCloseEchoPromise;
    assert.equal(echoedClose.opcode, 0x8);
    assert.equal(echoedClose.payload.readUInt16BE(0), 1000);
    res.socket.destroy();
  }

  // 4. maxPayloadBytes enforcement -> close 1009
  {
    const serverConnPromise = new Promise((resolve) => wss.once('connection', resolve));
    const res = await connectRawWs(port, '/ws?token=secret-token');
    const conn = await serverConnPromise;

    const closePromise = new Promise((resolve) => conn.once('close', resolve));
    const serverCloseFramePromise = waitForServerFrame(res.socket, res.remainder);
    res.socket.write(encodeWsFrame(0x2, Buffer.alloc(130 * 1024, 0x11), { masked: true }));

    const closeEvent = await closePromise;
    assert.equal(closeEvent.code, 1009);
    const { frame: closeFrame } = await serverCloseFramePromise;
    assert.equal(closeFrame.opcode, 0x8);
    assert.equal(closeFrame.payload.readUInt16BE(0), 1009);
    res.socket.destroy();
  }

  // 5. conn.probeAlive(): resolves true on PONG / incoming frame, false without closing on abort, closes 1001 on timeout
  {
    // 5a: PONG reply resolves true and marks conn.isAlive = true
    const connPromiseA = new Promise((resolve) => wss.once('connection', resolve));
    const resA = await connectRawWs(port, '/ws?token=secret-token');
    const connA = await connPromiseA;
    connA.isAlive = false;

    const serverPingPromise = waitForServerFrame(resA.socket, resA.remainder);
    const probeA = connA.probeAlive({ timeoutMs: 300 });
    const { frame: pingFrame } = await serverPingPromise;
    assert.equal(pingFrame.opcode, 0x9);
    assert.match(pingFrame.payload.toString('utf8'), /^probe-/);
    resA.socket.write(encodeWsFrame(0xa, pingFrame.payload, { masked: true }));

    assert.equal(await probeA, true);
    assert.equal(connA.isAlive, true);
    assert.equal(connA.readyState, 'open');

    // 5b: AbortSignal resolves false WITHOUT closing open socket
    const ac = new AbortController();
    const probeAbort = connA.probeAlive({ timeoutMs: 500, signal: ac.signal });
    ac.abort(new Error('superseded'));
    assert.equal(await probeAbort, false);
    assert.equal(connA.readyState, 'open');

    // 5c: Incoming data frame also proves socket liveness
    const probeData = connA.probeAlive({ timeoutMs: 300 });
    resA.socket.write(encodeWsFrame(0x1, '{"type":"ping"}', { masked: true }));
    assert.equal(await probeData, true);
    assert.equal(connA.readyState, 'open');
    resA.socket.destroy();

    // 5d: Half-open silent socket exhausts the probe budget and closes with distinct attribution.
    const connPromiseD = new Promise((resolve) => wss.once('connection', resolve));
    const resD = await connectRawWs(port, '/ws?token=secret-token');
    const connD = await connPromiseD;
    const closePromiseD = new Promise((resolve) => connD.once('close', resolve));
    const probeDead = await connD.probeAlive({ timeoutMs: 300 });
    assert.equal(probeDead, false);
    assert.equal(connD.readyState, 'closed');
    const closeEvtD = await closePromiseD;
    assert.equal(closeEvtD.code, 1001);
    assert.equal(closeEvtD.reason, 'Liveness probe timeout');
    assert.equal(closeEvtD.initiator, 'local_ping_timeout');
    assert.equal(typeof closeEvtD.durationMs, 'number');
    resD.socket.destroy();
  }
});

test('protocol: StackChan binary frame encode/decode and malformed rejection', () => {
  assert.equal(STACKCHAN_MSG.OPUS, 0x01);
  assert.equal(STACKCHAN_MSG.JPEG, 0x02);
  assert.equal(STACKCHAN_MSG.CONTROL_AVATAR, 0x03);
  assert.equal(STACKCHAN_MSG.CONTROL_MOTION, 0x04);
  assert.equal(STACKCHAN_MSG.ON_CAMERA, 0x05);
  assert.equal(STACKCHAN_MSG.OFF_CAMERA, 0x06);
  assert.equal(STACKCHAN_MSG.TEXT_MESSAGE, 0x07);
  assert.equal(STACKCHAN_MSG.PING, 0x10);
  assert.equal(STACKCHAN_MSG.PONG, 0x11);
  assert.equal(STACKCHAN_MSG.ON_AUDIO, 0x18);
  assert.equal(STACKCHAN_MSG.OFF_AUDIO, 0x19);
  assert.equal(STACKCHAN_MSG.AIMED_TAKE_PHOTO, 0x1a);

  // Buffer round-trip
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
  const encodedBin = encodeStackChanFrame(STACKCHAN_MSG.JPEG, jpegBytes);
  assert.equal(encodedBin.length, 5 + jpegBytes.length);
  const decodedBin = decodeStackChanFrame(encodedBin);
  assert.equal(decodedBin.msgType, STACKCHAN_MSG.JPEG);
  assert.deepEqual(decodedBin.payload, jpegBytes);

  // String round-trip
  const encodedText = encodeStackChanFrame(STACKCHAN_MSG.TEXT_MESSAGE, 'hello world');
  const decodedText = decodeStackChanFrame(encodedText);
  assert.equal(decodedText.msgType, STACKCHAN_MSG.TEXT_MESSAGE);
  assert.equal(decodedText.payload.toString('utf8'), 'hello world');

  // Plain object round-trip
  const encodedObj = encodeStackChanFrame(STACKCHAN_MSG.CONTROL_MOTION, { yaw: 15, pitch: -5 });
  const decodedObj = decodeStackChanFrame(encodedObj);
  assert.equal(decodedObj.msgType, STACKCHAN_MSG.CONTROL_MOTION);
  assert.deepEqual(JSON.parse(decodedObj.payload.toString('utf8')), { yaw: 15, pitch: -5 });

  // Empty payload round-trip
  const encodedPing = encodeStackChanFrame(STACKCHAN_MSG.PING);
  assert.equal(encodedPing.length, 5);
  assert.deepEqual(decodeStackChanFrame(encodedPing), {
    msgType: STACKCHAN_MSG.PING,
    payload: Buffer.alloc(0),
  });

  // Malformed / truncated / trailing bytes -> null
  assert.equal(decodeStackChanFrame(null), null);
  assert.equal(decodeStackChanFrame(Buffer.from([0x01, 0x00, 0x00])), null);
  assert.equal(decodeStackChanFrame(encodedBin.subarray(0, encodedBin.length - 1)), null);
  assert.equal(decodeStackChanFrame(Buffer.concat([encodedBin, Buffer.from([0x00])])), null);
});

test('protocol: xiaozhi-esp32 v2 JSON parsers and outbound builders', () => {
  // Invalid inputs
  assert.equal(parseXiaozhiJson('{bad json'), null);
  assert.equal(parseXiaozhiJson('[]'), null);
  assert.equal(parseXiaozhiJson('"str"'), null);
  assert.equal(parseXiaozhiJson('{}'), null);
  assert.equal(parseXiaozhiJson(JSON.stringify({ type: 'listen', state: 'invalid' })), null);
  assert.equal(parseXiaozhiJson(JSON.stringify({ type: 'camera', action: 'zoom' })), null);

  // Valid inbound messages
  const hello = parseXiaozhiJson(
    JSON.stringify({ type: 'hello', version: 2, transport: 'websocket', audio_params: { format: 'opus' } })
  );
  assert.equal(hello.type, 'hello');
  assert.equal(hello.version, 2);
  assert.deepEqual(hello.audioParams, { format: 'opus' });

  const listen = parseXiaozhiJson(
    JSON.stringify({ type: 'listen', state: 'detect', mode: 'auto', text: 'hey stackchan' })
  );
  assert.equal(listen.type, 'listen');
  assert.equal(listen.state, 'detect');
  assert.equal(listen.mode, 'auto');
  assert.equal(listen.text, 'hey stackchan');

  const abort = parseXiaozhiJson(JSON.stringify({ type: 'abort', reason: 'wake_word_detected' }));
  assert.equal(abort.type, 'abort');
  assert.equal(abort.reason, 'wake_word_detected');

  const mcp = parseXiaozhiJson(
    JSON.stringify({ type: 'mcp', payload: { jsonrpc: '2.0', id: 1, result: { ok: true } } })
  );
  assert.equal(mcp.type, 'mcp');
  assert.deepEqual(mcp.payload, { jsonrpc: '2.0', id: 1, result: { ok: true } });

  const session = parseXiaozhiJson(
    JSON.stringify({ type: 'session', action: 'bind', sessionId: 's_123', alias: 'desk' })
  );
  assert.equal(session.type, 'session');
  assert.equal(session.action, 'bind');
  assert.equal(session.sessionId, 's_123');
  assert.equal(session.alias, 'desk');

  const camera = parseXiaozhiJson(JSON.stringify({ type: 'camera', action: 'photo' }));
  assert.equal(camera.type, 'camera');
  assert.equal(camera.action, 'photo');

  // Outbound builders
  assert.deepEqual(buildHelloReply({ sessionId: 's_abc' }), {
    type: 'hello',
    transport: 'websocket',
    version: 2,
    session_id: 's_abc',
    audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 },
  });
  assert.deepEqual(buildTtsState('start'), { type: 'tts', state: 'start' });
  assert.deepEqual(buildTtsState('sentence_start', 'Hi there'), {
    type: 'tts',
    state: 'sentence_start',
    text: 'Hi there',
  });
  assert.deepEqual(buildSttMessage('open the window'), {
    type: 'stt',
    text: 'open the window',
  });
  assert.deepEqual(buildEmotionMessage('happy'), { type: 'llm', emotion: 'happy' });
  assert.deepEqual(buildEmotionMessage('happy', '😊'), {
    type: 'llm',
    emotion: 'happy',
    text: '😊',
  });
  assert.deepEqual(buildMcpRequest(7, 'tools/call', { name: 'look' }), {
    type: 'mcp',
    payload: {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'look' },
    },
  });
});

test('visionBuffer: retention window, frame/byte caps, uniform sampling, and change detection', () => {
  let clock = 1_000_000;
  const changes = [];
  const ring = createVisionRingBuffer({
    maxAgeMs: 10_000,
    maxFrames: 5,
    maxTotalBytes: 2_000,
    changeThreshold: 0.18,
    now: () => clock,
    onChange: (evt) => changes.push(evt),
  });

  // Invalid / oversized frames rejected
  assert.equal(ring.push(Buffer.alloc(0)).stored, false);
  assert.equal(ring.push(Buffer.alloc(2_500, 0x20)).stored, false);
  assert.equal(ring.latest(), null);

  // Static scene -> no change triggers
  const staticA = Buffer.alloc(400, 0x30);
  const staticB = Buffer.alloc(400, 0x32);
  const r1 = ring.push(staticA, { seq: 1 });
  assert.equal(r1.stored, true);
  assert.equal(r1.changeScore, 0);

  clock += 1_000;
  const r2 = ring.push(staticB, { seq: 2 });
  assert.equal(r2.stored, true);
  assert.ok(r2.changeScore < 0.05);
  assert.equal(changes.length, 0);

  // Sharp scene change -> triggers onChange
  clock += 1_000;
  const brightFrame = Buffer.alloc(400, 0xd0);
  const r3 = ring.push(brightFrame, { seq: 3 });
  assert.equal(r3.stored, true);
  assert.ok(r3.changeScore >= 0.18);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].prevFrame.meta.seq, 2);
  assert.equal(changes[0].currentFrame.meta.seq, 3);

  // Byte & frame caps (maxTotalBytes = 2000 -> max 5 frames of 400B)
  clock += 1_000;
  ring.push(Buffer.alloc(400, 0xd1), { seq: 4 });
  clock += 1_000;
  ring.push(Buffer.alloc(400, 0xd2), { seq: 5 });
  clock += 1_000;
  ring.push(Buffer.alloc(400, 0xd3), { seq: 6 }); // evicts seq 1

  const st = ring.stats();
  assert.equal(st.count, 5);
  assert.equal(st.totalBytes, 2_000);
  assert.equal(ring.latest().meta.seq, 6);

  // Uniform keyframe sampling: limit=1 -> newest; limit=3 -> oldest, middle, newest
  const sample1 = ring.sampleFrames({ seconds: 10, maxFrames: 1 });
  assert.deepEqual(
    sample1.map((f) => f.meta.seq),
    [6]
  );

  const sample3 = ring.sampleFrames({ seconds: 10, maxFrames: 3 });
  assert.deepEqual(
    sample3.map((f) => f.meta.seq),
    [2, 4, 6]
  );

  // Window filtering
  const sampleRecent = ring.sampleFrames({ seconds: 2, maxFrames: 4 });
  assert.deepEqual(
    sampleRecent.map((f) => f.meta.seq),
    [4, 5, 6]
  );

  // Retention expiry (maxAgeMs = 10_000)
  clock += 11_000;
  assert.equal(ring.latest(), null);
  assert.deepEqual(ring.stats(), {
    count: 0,
    totalBytes: 0,
    oldestTs: null,
    newestTs: null,
  });

  // Throwing onChange must not break push
  const safeRing = createVisionRingBuffer({
    changeThreshold: 0.1,
    onChange: () => {
      throw new Error('observer boom');
    },
  });
  assert.equal(safeRing.push(Buffer.alloc(128, 0x10)).stored, true);
  assert.equal(safeRing.push(Buffer.alloc(128, 0xf0)).stored, true);
  safeRing.clear();
  assert.equal(safeRing.stats().count, 0);
});
