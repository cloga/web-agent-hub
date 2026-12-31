import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { createSilentCamera } from '../src/silentCamera.mjs';
import { createVisionRingBuffer } from '../src/visionBuffer.mjs';
import { samplePhotoFrames } from '../src/photoSampling.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createHubDeviceSync } from '../src/hubDeviceSync.mjs';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);

function fixture(t) {
  const device = { id: 'robot', mcpSupported: true, mcpTools: new Set(['self.camera.set_stream']), conn: { readyState: 'open' } };
  const devices = new Map([[device.id, device]]);
  const visionBuffer = createVisionRingBuffer();
  const controls = [];
  const silentCamera = createSilentCamera({ devices, visionBuffer,
    hardwareCtrl: { setCameraStream(args) { controls.push(args); return { deviceCount: 1 }; } } });
  t.after(() => silentCamera.close());
  return { device, visionBuffer, silentCamera, controls,
    cameraStream: { getState: () => ({ active: false }) }, maxFrames: 3, sourceMode: 'stream_sample', timeoutMs: 500 };
}

test('on-demand sampling gathers three transient silent frames and always releases the stream', async (t) => {
  const h = fixture(t);
  const pending = samplePhotoFrames(h);
  for (let index = 0; index < 3; index += 1) {
    await sleep(10);
    assert.equal(h.silentCamera.routeUpload(JPEG, { deviceId: 'robot', isStreamFrame: true }), false);
  }
  const frames = await pending;
  assert.equal(frames.length, 3);
  assert.deepEqual(frames.map((f) => f.data), Array(3).fill(JPEG));
  assert.deepEqual(h.controls.map((args) => args.enabled), [true, false]);
  assert.equal(h.visionBuffer.stats().count, 0, 'silent frames never enter public buffer');
  assert.equal(h.silentCamera.routeUpload(JPEG, { deviceId: 'robot', isStreamFrame: true }), false, 'late frame stays private');
});

test('recent active stream frames are reused without camera commands; sampling is device-scoped', async (t) => {
  const h = fixture(t);
  for (let i = 0; i < 3; i += 1) h.visionBuffer.push(JPEG, { deviceId: 'robot', isStreamFrame: true });
  h.visionBuffer.push(Buffer.from('other robot'), { deviceId: 'other' });
  h.cameraStream.getState = () => ({ active: true, streaming: true, lastFrameAt: new Date().toISOString() });
  const frames = await samplePhotoFrames({ ...h, sourceMode: 'auto', maxFrames: 1 });
  assert.deepEqual(frames.map((f) => f.data), [JPEG]);
  assert.deepEqual(h.controls, []);
  const three = await samplePhotoFrames(h);
  assert.equal(three.length, 3);
  assert.deepEqual(h.controls, []);
});

test('explicit single mode never samples or starts a stream even when multiple frames are requested', async (t) => {
  const h = fixture(t);
  for (let i = 0; i < 3; i += 1) h.visionBuffer.push(JPEG, { deviceId: 'robot', isStreamFrame: true });
  h.cameraStream.getState = () => ({ active: true, streaming: true, lastFrameAt: new Date().toISOString() });
  for (const maxFrames of [1, 3]) {
    assert.deepEqual(await samplePhotoFrames({ ...h, sourceMode: 'single', maxFrames }), []);
  }
  assert.deepEqual(h.controls, []);
});

test('timeout/abort release a lease without stopping a stage-owned stream; single capture does not start streaming', async (t) => {
  const h = fixture(t);
  assert.deepEqual(await samplePhotoFrames({ ...h, sourceMode: 'single', maxFrames: 1 }), []);
  assert.deepEqual(h.controls, []);
  const abort = new AbortController();
  const cancelled = AbortSignal.abort();
  assert.deepEqual(await samplePhotoFrames({ ...h, signal: cancelled }), []);
  assert.deepEqual(h.controls, []);
  const pending = samplePhotoFrames({ ...h, signal: abort.signal });
  abort.abort();
  assert.deepEqual(await pending, []);
  assert.deepEqual(h.controls.map((args) => args.enabled), [true, false]);
  h.controls.length = 0;
  h.silentCamera.setStageStream({ enabled: true });
  assert.deepEqual(await samplePhotoFrames({ ...h, timeoutMs: 200 }), []);
  assert.deepEqual(h.controls.map((args) => args.enabled), [true]);
  h.silentCamera.setStageStream({ enabled: false });
  assert.deepEqual(h.controls.map((args) => args.enabled), [true, false]);
});

test('vision waits cannot be satisfied by another device before or after registration', async () => {
  const visionBuffer = createVisionRingBuffer();
  visionBuffer.push(JPEG, { deviceId: 'other' });
  let settled = false;
  const pending = visionBuffer.waitForFrame(Date.now() - 100, { deviceId: 'robot', maxFrames: 1, timeoutMs: 500 })
    .then((frames) => { settled = true; return frames; });
  await sleep(5);
  visionBuffer.push(JPEG, { deviceId: 'other' });
  await sleep(5);
  assert.equal(settled, false);
  visionBuffer.push(JPEG, { deviceId: 'robot' });
  assert.equal((await pending)[0].meta.deviceId, 'robot');
});

test('capturePhoto clamps frame count to three and uploads all requested samples', async (t) => {
  const visionBuffer = createVisionRingBuffer();
  const uploads = [];
  const gateway = createStackChanGateway({
    visionBuffer, defaultSessionId: 'session', lanPresenceProbe: false,
    logger: { info() {}, warn() {}, error() {} },
    hubClient: { async uploadAttachment(sessionId, image) {
      uploads.push({ sessionId, ...image });
      return { attachmentId: `frame-${uploads.length}` };
    } },
  });
  t.after(() => gateway.stop());
  for (let index = 0; index < 5; index += 1) visionBuffer.push(JPEG, { deviceId: 'camera' });
  const result = await gateway.capturePhoto({ deviceId: 'camera', maxFrames: 99, sourceMode: 'stream_sample', uploadToHub: true });
  assert.equal(result.frameCount, 3);
  assert.equal(result.attachments.length, 3);
  assert.equal(result.sourceMode, 'stream_sample');
  assert.equal(uploads.length, 3);
  assert.ok(uploads.every((image) => image.sessionId === 'session' && image.buffer.equals(JPEG)));
  const single = await gateway.capturePhoto({ deviceId: 'camera', maxFrames: 3, sourceMode: 'single' });
  assert.equal(single.frameCount, 3, 'single mode retains the bounded legacy multi-frame fallback');
  assert.equal(single.sourceMode, 'single', 'buffer fallback is not reported as stream sampling');
  assert.equal((await gateway.capturePhoto({ deviceId: 'other', maxFrames: 3 })).frameCount, 0);
});

test('concurrent photo commands separate effective sampling parameters and merge equivalent requests', async (t) => {
  const variants = [{}, { maxFrames: 1, sourceMode: 'auto' }, { maxFrames: 2 },
    { maxFrames: '2.9', sourceMode: 'auto' }, { maxFrames: 2, sourceMode: 'single' },
    { maxFrames: 3, sourceMode: 'stream_sample' }, { maxFrames: 99, sourceMode: 'stream_sample' },
    { maxFrames: 2, sourceMode: 'invalid' }];
  const commands = variants.map((variant, index) => ({ commandId: `photo-${index}`, action: 'capture_photo',
    payload: { deviceId: 'robot', sessionId: 'session', uploadToHub: true, ...variant } }));
  const captures = [], bodies = [];
  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test', hostToken: 'fixture', deviceId: 'relay',
    gateway: {
      getStatus: () => ({ connectedDevices: [] }),
      capturePhoto(payload) {
        return new Promise((resolve) => captures.push({ payload, resolve }));
      },
    },
    async fetchImpl(_url, init) {
      bodies.push(JSON.parse(init.body));
      return Response.json({ ok: true, commands: bodies.length === 1 ? commands : [] });
    },
  });
  t.after(() => sync.stop());
  await sync.beat();
  assert.equal(captures.length, 4, 'auto counts 1/2, single count 2 and stream count 3 are independent');
  assert.deepEqual(captures.map((c) => [c.payload.maxFrames ?? 1, c.payload.sourceMode ?? 'auto']),
    [[1, 'auto'], [2, 'auto'], [2, 'single'], [3, 'stream_sample']]);
  for (let index = captures.length - 1; index >= 0; index -= 1) {
    captures[index].resolve({ ok: true, frameCount: [1, 2, 2, 3][index],
      attachments: [{ attachmentId: `capture-${index}` }] });
  }
  await new Promise((resolve) => setImmediate(resolve));
  await sync.beat();
  const results = bodies.flatMap((body) => body.commandResults || []);
  assert.equal(results.length, variants.length);
  const expectedCapture = [0, 0, 1, 1, 2, 3, 3, 1];
  for (let index = 0; index < variants.length; index += 1) {
    const result = results.find((r) => r.commandId === `photo-${index}`);
    assert.equal(result.attachments[0].attachmentId, `capture-${expectedCapture[index]}`);
    assert.equal(result.frameCount, [1, 2, 2, 3][expectedCapture[index]]);
  }
});
