import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import net from 'node:net';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createCameraStreamHub, MJPEG_BOUNDARY, MJPEG_PART_HEADER } from '../src/cameraStream.mjs';
import { createVisionRingBuffer } from '../src/visionBuffer.mjs';
import { parseStageVoiceControl } from '../src/stageHub.mjs';
import { GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';

const SAMPLE_JPEG_A = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x11, 0x22, 0xff, 0xd9]);
const SAMPLE_JPEG_B = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x33, 0x44, 0xff, 0xd9]);

function connectRawWs(port, wsPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    const textMessages = [];
    let buffer = Buffer.alloc(0);
    let upgraded = false;

    const sendFrame = (opcode, payloadBuf) => {
      const mask = crypto.randomBytes(4);
      const len = payloadBuf.length;
      const head = len < 126
        ? Buffer.from([0x80 | opcode, 0x80 | len])
        : Buffer.from([0x80 | opcode, 0x80 | 126, (len >> 8) & 0xff, len & 0xff]);
      const masked = Buffer.alloc(len);
      for (let i = 0; i < len; i += 1) masked[i] = payloadBuf[i] ^ mask[i % 4];
      socket.write(Buffer.concat([head, mask, masked]));
    };

    const parseFrames = () => {
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        let len = buffer[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buffer.length < 4) return;
          len = buffer.readUInt16BE(2);
          off = 4;
        }
        if (buffer.length < off + len) return;
        const payload = buffer.subarray(off, off + len);
        buffer = buffer.subarray(off + len);
        if (opcode === 0x01) {
          try { textMessages.push(JSON.parse(payload.toString('utf8'))); } catch { /* ignore */ }
        }
      }
    };

    socket.on('connect', () => {
      const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
      socket.write(
        `GET ${wsPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`,
      );
    });
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const idx = buffer.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const headText = buffer.subarray(0, idx).toString('utf8');
        if (!headText.includes('101')) return reject(new Error(`WS handshake failed: ${headText.split('\r\n')[0]}`));
        upgraded = true;
        buffer = buffer.subarray(idx + 4);
        parseFrames();
        resolve({
          textMessages,
          sendJson: (obj) => sendFrame(0x01, Buffer.from(JSON.stringify(obj), 'utf8')),
          waitForJson: (pred, timeoutMs = 3000) => new Promise((res, rej) => {
            const start = Date.now();
            const tick = () => {
              const hit = textMessages.find(pred);
              if (hit) return res(hit);
              if (Date.now() - start > timeoutMs) return rej(new Error('waitForJson timeout'));
              setTimeout(tick, 15);
            };
            tick();
          }),
          close: () => socket.destroy(),
        });
      } else {
        parseFrames();
      }
    });
    socket.on('error', reject);
  });
}

test('cameraStream hub enforces subscriber cap, drops backpressured frames, and auto-stops after grace period', async () => {
  const visionBuffer = createVisionRingBuffer();
  const controls = [];
  const hub = createCameraStreamHub({
    visionBuffer,
    maxSubscribers: 1,
    stopGraceMs: 40,
    onStreamControl: (arg) => { controls.push(arg); return 1; },
  });

  const makeMockRes = ({ backpressure = false } = {}) => {
    const writes = [];
    const listeners = new Map();
    return {
      statusCode: 0,
      headers: null,
      destroyed: false,
      writableEnded: false,
      writableNeedDrain: backpressure,
      writableLength: 0,
      writes,
      writeHead(code, headers) { this.statusCode = code; this.headers = headers; },
      write(chunk) { writes.push(Buffer.from(chunk)); return !backpressure; },
      end(body) { this.writableEnded = true; if (body) writes.push(Buffer.from(body)); },
      on(ev, fn) { listeners.set(ev, fn); },
      emitClose() { listeners.get('close')?.(); },
    };
  };

  const res1 = makeMockRes({ backpressure: true });
  hub.attachMjpegResponse({ on() {} }, res1);
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.headers['Content-Type'], `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`);
  assert.equal(controls.length, 1);
  assert.equal(controls[0].enabled, true);

  // Second viewer exceeds maxSubscribers -> 503
  const res2 = makeMockRes();
  hub.attachMjpegResponse({ on() {} }, res2);
  assert.equal(res2.statusCode, 503);

  // Backpressured viewer drops frame instead of buffering unbounded RAM
  const pushed = hub.pushFrame(SAMPLE_JPEG_A, { isStreamFrame: true });
  assert.equal(pushed.ok, true);
  assert.equal(pushed.delivered, 0);

  // Unblock viewer -> next frame is delivered with BOTH opening and trailing boundary headers so Frame 1 renders immediately
  res1.writableNeedDrain = false;
  const pushed2 = hub.pushFrame(SAMPLE_JPEG_B, { isStreamFrame: true });
  assert.equal(pushed2.delivered, 1);
  const wire = Buffer.concat(res1.writes);
  const boundaryToken = Buffer.from(`--${MJPEG_BOUNDARY}\r\n`);
  const firstBoundary = wire.indexOf(boundaryToken);
  const secondBoundary = wire.indexOf(boundaryToken, firstBoundary + boundaryToken.length);
  assert.ok(firstBoundary === 0, 'opening MJPEG part header must start the stream');
  assert.ok(wire.includes(SAMPLE_JPEG_B));
  assert.ok(secondBoundary > wire.indexOf(SAMPLE_JPEG_B), 'trailing boundary header must immediately follow Frame 1');
  assert.ok(MJPEG_PART_HEADER.includes(boundaryToken));

  // Disconnecting viewer stops firmware camera stream after stopGraceMs
  res1.emitClose();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(controls.length, 2);
  assert.equal(controls[1].enabled, false);
  assert.equal(controls[1].reason, 'no_viewers');
  hub.close();
});

test('cameraStream hub auto-stops orphan streams with 0 viewers and does not restart on device reconnect without viewers', async () => {
  const visionBuffer = createVisionRingBuffer();
  const controls = [];
  const hub = createCameraStreamHub({
    visionBuffer,
    stopGraceMs: 30,
    attachGraceMs: 50,
    onStreamControl: (arg) => { controls.push(arg); return 1; },
  });

  // Trigger streaming without any MJPEG viewer (e.g. voice command or tab closed before <img> connects)
  hub.setDesiredStreaming(true, { reason: 'stage_control' });
  assert.equal(controls.length, 1);
  assert.equal(controls[0].enabled, true);

  // Device reconnecting while 0 viewers are attached must NOT re-enable the camera
  assert.equal(hub.syncConnectedDevice({ mcpSupported: true }), false);
  assert.equal(controls.length, 1);

  // After attachGraceMs expires with 0 viewers, stream automatically shuts off
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(controls.length, 2);
  assert.equal(controls[1].enabled, false);
  assert.equal(controls[1].reason, 'no_viewers');
  assert.equal(hub.getState().streaming, false);
  hub.close();
});

test('authenticated Stage MJPEG and snapshots stay active while homework borrows the camera stream', async () => {
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/cameraStream.mjs'));
  assert.deepEqual(parseStageVoiceControl('打开摄像头'), { matched: true, action: 'camera_on' });
  assert.deepEqual(parseStageVoiceControl('关闭摄像头'), { matched: true, action: 'camera_off' });

  const gw = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-cam-tok',
    controlToken: 'ctrl-cam-tok',
    lanPresenceProbe: false,
    cameraStreamStopGraceMs: 60,
    postureDetector: { available: true, async analyzeFrame() { return { status: 'focused', metrics: { present: true, headY: 0.3 } }; } },
    homework: { calibrationDelayMs: 0, calibrationFrames: 1, localCheckIntervalMs: 60_000 },
  });
  const addr = await gw.start();
  const base = `http://127.0.0.1:${addr.port}`;

  let devWs = null;
  let stageWs = null;
  try {
    // 1. Unauthenticated camera endpoints must return 401
    const unauthMjpeg = await fetch(`${base}/stage/camera.mjpeg`);
    assert.equal(unauthMjpeg.status, 401);
    const unauthSnap = await fetch(`${base}/stage/camera/latest.jpg`);
    assert.equal(unauthSnap.status, 401);

    // 2. Obtain private-LAN SameSite=Strict stage cookie from GET /stage
    const stagePageRes = await fetch(`${base}/stage`);
    assert.equal(stagePageRes.status, 200);
    const setCookie = stagePageRes.headers.get('set-cookie') || '';
    const cookiePair = setCookie.split(';')[0];
    assert.match(cookiePair, /^wah_stage=/);

    // Snapshot before any frame returns 404 (not 401) with valid cookie
    const emptySnap = await fetch(`${base}/stage/camera/latest.jpg`, { headers: { Cookie: cookiePair } });
    assert.equal(emptySnap.status, 404);

    // 3. Connect MCP-capable StackChan device + /stage/ws client
    devWs = await connectRawWs(addr.port, '/ws?token=dev-cam-tok&deviceId=stage-camera');
    devWs.sendJson({ type: 'hello', version: 1, features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000, frame_duration: 60 } });
    await devWs.waitForJson((m) => m.type === 'mcp' && m.payload?.method === 'initialize');

    stageWs = await connectRawWs(addr.port, '/stage/ws', { Cookie: cookiePair });
    await stageWs.waitForJson((m) => m.type === 'stage.state');

    // 4. Stage WS requests camera enable -> switches stage to kind='camera' and sends MCP self.camera.set_stream(true)
    stageWs.sendJson({ type: 'stage.camera_control', enabled: true });
    const startMcp = await devWs.waitForJson((m) => m.type === 'mcp' && m.payload?.method === 'tools/call' && m.payload?.params?.name === 'self.camera.set_stream' && m.payload?.params?.arguments?.enabled === true);
    assert.equal(startMcp.payload.params.arguments.interval_ms, 400);
    assert.equal(gw.getStageState().kind, 'camera');

    // 5. Open /stage/camera.mjpeg with LAN cookie and upload raw JPEG via POST /vision/explain (X-Stream-Frame: 1)
    let homeworkStart;
    const mjpegReceived = await new Promise((resolve, reject) => {
      const req = http.get(`${base}/stage/camera.mjpeg`, { headers: { Cookie: cookiePair } }, (res) => {
        assert.equal(res.statusCode, 200);
        assert.match(String(res.headers['content-type']), /multipart\/x-mixed-replace/);
        const chunks = [];
        res.on('data', (chunk) => {
          chunks.push(chunk);
          const merged = Buffer.concat(chunks);
          if (merged.includes(SAMPLE_JPEG_A)) {
            req.destroy();
            resolve(merged);
          }
        });
        homeworkStart = gw.startHomework({ speakPrompt: false });
        void fetch(`${base}/vision/explain`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer dev-cam-tok',
            'Content-Type': 'image/jpeg',
            'X-Stream-Frame': '1',
            'Device-Id': 'stage-camera',
          },
          body: SAMPLE_JPEG_A,
        }).catch(reject);
      });
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
      setTimeout(() => reject(new Error('MJPEG frame timeout')), 3000);
    });
    assert.ok(mjpegReceived.includes(Buffer.from(`--${MJPEG_BOUNDARY}`)));
    assert.ok(mjpegReceived.includes(SAMPLE_JPEG_A));
    assert.equal((await homeworkStart).state.calibrated, true);
    assert.deepEqual(devWs.textMessages.filter((m) => m.payload?.params?.name === 'self.camera.set_stream')
      .map((m) => m.payload.params.arguments.enabled), [true], 'homework must not restart or stop an active Stage stream');
    await gw.stopHomework({ postSummary: false, speakGoodbye: false });

    // Latest snapshot now returns 200 image/jpeg with exact frame bytes
    const snapRes = await fetch(`${base}/stage/camera/latest.jpg`, { headers: { Cookie: cookiePair } });
    assert.equal(snapRes.status, 200);
    assert.equal(snapRes.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await snapRes.arrayBuffer()), SAMPLE_JPEG_A);

    // 6. Stage WS stops camera -> returns to idle and sends MCP self.camera.set_stream(false)
    stageWs.sendJson({ type: 'stage.camera_control', enabled: false });
    const stopMcp = await devWs.waitForJson((m) => m.type === 'mcp' && m.payload?.method === 'tools/call' && m.payload?.params?.name === 'self.camera.set_stream' && m.payload?.params?.arguments?.enabled === false);
    assert.equal(stopMcp.payload.params.arguments.enabled, false);
    assert.equal(gw.getStageState().kind, 'idle');
  } finally {
    devWs?.close();
    stageWs?.close();
    await gw.stop();
  }
});
