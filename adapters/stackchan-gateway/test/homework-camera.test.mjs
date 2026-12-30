import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createGatewayHomeworkIntegration } from '../src/homeworkWiring.mjs';
import { createSilentCamera } from '../src/silentCamera.mjs';
import { createVisionRingBuffer } from '../src/visionBuffer.mjs';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0x10, 0xff, 0xd9]);
const DEVICE_ID = 'fixture-robot';
const TAKE_PHOTO = 'self.camera.take_photo';
const STREAM = 'self.camera.set_stream';
const detector = {
  available: true,
  async analyzeFrame() { return { status: 'focused', metrics: { present: true, headY: 0.3 } }; },
};

async function startGateway(t, { tools, ...options } = {}) {
  const warnings = [];
  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    lanPresenceProbe: false,
    postureDetector: detector,
    homework: { calibrationDelayMs: 0, calibrationFrames: 1, localCheckIntervalMs: 60_000 },
    logger: { log() {}, info() {}, warn(message) { warnings.push(message); }, error() {} },
    ...options,
  });
  const { port } = await gateway.start();
  t.after(() => gateway.stop());
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?deviceId=${DEVICE_ID}`);
  t.after(() => ws.close());
  const messages = [];
  ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') messages.push(JSON.parse(data)); });
  await once(ws, 'open', { signal: AbortSignal.timeout(3000) });
  const send = (message) => ws.send(JSON.stringify(message));
  const untilMessage = async (predicate) => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const match = messages.find(predicate);
      if (match) return match;
      await sleep(5);
    }
    assert.fail('Timed out waiting for device message');
  };
  const calls = (name) => messages.filter((m) => m.payload?.params?.name === name).map((m) => m.payload.params.arguments);
  const waitCall = async (name, predicate = () => true) => (
    (await untilMessage((m) => m.payload?.params?.name === name && predicate(m.payload.params.arguments))).payload.params.arguments
  );
  const request = (pathname, opts) => fetch(`http://127.0.0.1:${port}${pathname}`, opts);
  const upload = ({ stream = false, question } = {}) => {
    const headers = { 'Device-Id': DEVICE_ID, 'Content-Type': 'image/jpeg', ...(stream ? { 'X-Stream-Frame': '1' } : {}) };
    let body = JPEG;
    if (question) {
      headers['Content-Type'] = 'multipart/form-data; boundary=----ESP32_CAMERA_BOUNDARY';
      body = Buffer.concat([
        Buffer.from('------ESP32_CAMERA_BOUNDARY\r\nContent-Disposition: form-data; name="question"\r\n\r\n'
          + `${question}\r\n------ESP32_CAMERA_BOUNDARY\r\nContent-Disposition: form-data; name="file"; filename="camera.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
        JPEG,
        Buffer.from('\r\n------ESP32_CAMERA_BOUNDARY--\r\n'),
      ]);
    }
    return request('/vision/explain', { method: 'POST', headers, body });
  };
  send({ type: 'hello', version: 1, features: { mcp: true } });
  await untilMessage((m) => m.type === 'hello');
  if (tools) {
    const { payload } = await untilMessage((m) => m.payload?.method === 'tools/list');
    send({ type: 'mcp', payload: { jsonrpc: '2.0', id: payload.id, result: { tools: tools.map((name) => ({ name })) } } });
    send({ type: 'session', action: 'bind', sessionId: 'fixture-session' });
    await untilMessage((m) => m.type === 'session');
  }
  return { gateway, warnings, calls, waitCall, request, upload };
}

test('known legacy firmware stays silent by default and diagnoses the missing tool only once', async (t) => {
  const { gateway, warnings, calls, request } = await startGateway(t, { tools: [TAKE_PHOTO] });

  assert.equal((await gateway.startHomework({ speakPrompt: false })).state.calibrated, false);
  assert.equal((await gateway.controlHomework({ action: 'calibrate' })).calibrated, false);
  assert.equal((await (await request('/control/homework')).json()).captureDiagnostic, 'silent_capture_unsupported');
  assert.equal(warnings.filter((m) => m.includes('silent_capture_unsupported')).length, 1);
  assert.deepEqual(calls(STREAM), []);
  assert.deepEqual(calls(TAKE_PHOTO), []);
});

test('legacy audible capture requires opt-in and its tagged JPEG never becomes a public snapshot', async (t) => {
  const { gateway, waitCall, request, upload, calls } = await startGateway(t, {
    tools: [TAKE_PHOTO],
    allowAudibleHomeworkFallback: true,
  });
  const start = gateway.startHomework({ speakPrompt: false });
  const { question } = await waitCall(TAKE_PHOTO);
  assert.equal((await upload({ question })).status, 200);
  assert.equal((await start).state.calibrated, true);
  assert.deepEqual(calls(STREAM), []);
  assert.equal((await request('/stage/camera/latest.jpg')).status, 404);
  assert.equal(gateway.getStatus().visionStats.count, 0);
});

test('stopping calibration releases its stream, drops late uploads, and leaves explicit /control/photo unchanged', async (t) => {
  const { gateway, waitCall, request, upload, calls } = await startGateway(t);
  const start = gateway.startHomework({ speakPrompt: false });
  await waitCall(STREAM, ({ enabled }) => enabled);
  await gateway.stopHomework({ postSummary: false, speakGoodbye: false });
  await waitCall(STREAM, ({ enabled }) => !enabled);
  assert.equal((await start).aborted, true);
  assert.equal((await upload({ stream: true })).status, 200);
  assert.equal((await request('/stage/camera/latest.jpg')).status, 404);
  assert.equal(gateway.getStageState().kind, 'idle');

  const photo = request('/control/photo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: 'Show me the desk' }),
  });
  const { question } = await waitCall(TAKE_PHOTO);
  assert.equal(question, 'Show me the desk');
  assert.equal((await upload({ question })).status, 200);
  const result = await (await photo).json();
  assert.equal(result.triggeredDeviceCapture, true);
  assert.equal(result.frameCount, 1);
  assert.deepEqual(Buffer.from(await (await request('/stage/camera/latest.jpg')).arrayBuffer()), JPEG);
  assert.deepEqual(calls(STREAM).map(({ enabled }) => enabled), [true, false]);
});

test('pausing or destroying homework cancels a periodic sample and releases its stream', async (t) => {
  const dev = { id: DEVICE_ID, mcpSupported: true, conn: { readyState: 'open' } };
  const devices = new Map([[dev.id, dev]]);
  const visionBuffer = createVisionRingBuffer();
  const commands = [];
  const hardwareCtrl = { setCameraStream({ enabled }) { commands.push(enabled); return { deviceCount: 1 }; } };
  const silentCamera = createSilentCamera({ devices, visionBuffer, hardwareCtrl });
  const homework = createGatewayHomeworkIntegration({
    options: { postureDetector: detector, homework: { calibrationDelayMs: 0, calibrationFrames: 0, localCheckIntervalMs: 60_000 } },
    devices, visionBuffer, silentCamera,
  });
  t.after(() => homework.destroy());
  await homework.startHomework({ speakPrompt: false });

  const sample = homework.controller.runMonitorSample();
  await homework.controlHomework({ action: 'pause' });
  assert.equal((await sample).reason, 'stale');
  assert.deepEqual(commands, [true, false]);

  await homework.controlHomework({ action: 'resume' });
  const pending = homework.controller.runMonitorSample();
  homework.destroy();
  assert.equal((await pending).reason, 'stale');
  assert.deepEqual(commands, [true, false, true, false]);
});
