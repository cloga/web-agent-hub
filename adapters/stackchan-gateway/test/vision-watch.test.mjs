import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { createCameraStreamHub } from '../src/cameraStream.mjs';
import { createSilentCamera } from '../src/silentCamera.mjs';
import { createVisionRingBuffer } from '../src/visionBuffer.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createHttpControlClient, createStackChanMcpServer } from '../src/mcpServer.mjs';
import { parseLayer1VoiceCommand } from '../src/voiceCommands.mjs';
import { createVisionWatch } from '../src/visionWatch.mjs';

const log = { info() {}, log() {}, warn() {}, error() {} };
const frame = Buffer.alloc(512, 27);
const verdict = { ok: true, parsedJson: {
  activity: 'reading', summary: 'Screen text guessed incorrectly', subjectPresent: true,
  screenVisible: true, screenReadable: false, confidence: 'high',
} };
const readable = { ok: true, parsedJson: { ...verdict.parsedJson, screenReadable: true, summary: 'Screen is clear' } };

function fakeClock() {
  let time = Date.UTC(2026, 11, 30);
  const queue = new Map();
  return {
    now: () => time,
    schedule(fn, delay) { const key = {}; queue.set(key, { fn, at: time + delay }); return key; },
    cancel: (key) => queue.delete(key),
    pending: () => queue.size,
    async advance(amount) {
      const end = time + amount;
      while (true) {
        const next = [...queue].filter(([, { at }]) => at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        const [key, { at, fn }] = next;
        queue.delete(key);
        time = at;
        fn();
        await new Promise(setImmediate);
      }
      time = end;
      await new Promise(setImmediate);
    },
  };
}

function harness(overrides = {}) {
  const clock = fakeClock();
  const device = { id: 'camera' };
  const calls = [];
  const captures = [];
  const indicators = [];
  const phases = [];
  let leases = 0;
  const watch = createVisionWatch({
    ...clock,
    camera: { selectDevice: () => device, acquire: () => {
      leases += 1;
      let released = false;
      return {
        ok: true,
        release() { if (!released) leases -= 1; released = true; },
        async capture() {
          captures.push(clock.now());
          return { jpeg: captures.length >= 9 ? Buffer.alloc(512, 230) : frame };
        },
      };
    } },
    indicate: (_, on) => { indicators.push(on); return true; },
    onState: (state) => phases.push(state.phase),
    analyzeVision: async (req) => {
      calls.push({ ...req, imageBuffer: undefined, bytes: req.imageBuffer.length, firstByte: req.imageBuffer[0] });
      return verdict;
    },
    logger: log,
    ...overrides,
  });
  return { watch, device, calls, captures, indicators, phases, clock, leaseCount: () => leases };
}

test('default ten-second cadence with change and heartbeat gating never captures before start', async () => {
  const { watch, calls, captures, clock, indicators, leaseCount } = harness();
  await clock.advance(1800_000);
  assert.equal(watch.getState().phase, 'idle');
  assert.deepEqual(captures, []);
  const started = clock.now();
  assert.equal((await watch.start({ maxFrames: 10 })).phase, 'running');
  await clock.advance(90_000);
  assert.deepEqual(captures, Array.from({ length: 10 }, (_, i) => started + i * 10_000));
  assert.deepEqual(calls.map((x) => x.firstByte), [27, 27, 230]);
  assert.ok(calls.every(({ mimeType, featureTag, prompt, responseFormat, maxTokens, timeoutMs, signal, bytes }) =>
    mimeType === 'image/jpeg' && featureTag === 'vision_watch' && responseFormat === 'json'
    && maxTokens === 180 && timeoutMs === 12_000 && signal instanceof AbortSignal && bytes === 512
    && prompt.includes('unreadable') && prompt.includes('严禁编造')));
  const { report } = watch.getState({ report: true });
  assert.equal(report.reason, 'frame_limit');
  assert.equal(report.metrics.skippedUnchanged, 7);
  assert.equal(report.metrics.vlmSuccesses, 3);
  assert.deepEqual(report.timeline.map(({ frameCount, durationSec, source, screenReadable }) =>
    [frameCount, durationSec, source, screenReadable]), [[10, 90, 'vlm', false]]);
  assert.match(report.reportMarkdown, /看不清屏幕具体内容/);
  assert.match(report.spokenSummary, /摄像头分辨率受限/);
  assert.doesNotMatch(JSON.stringify(report), /Screen text guessed incorrectly|imageBuffer|base64/);
  assert.deepEqual(indicators, [true, false]);
  assert.equal(leaseCount(), 0);
  await clock.advance(15 * 60_000);
  assert.equal(watch.getState({ report: true }).report, null);
  watch.destroy();
  assert.equal(clock.pending(), 0);
});

test('unchanged frames extending a readable segment count as readable in live and final reports', async () => {
  const { watch, clock } = harness({ analyzeVision: async () => readable });
  await watch.start({ maxFrames: 10 });
  for (const [advance, frames, successes] of [[40_000, 5, 1], [50_000, 10, 3]]) {
    await clock.advance(advance);
    const { report } = watch.getState({ report: true });
    assert.equal(report.metrics.vlmSuccesses, successes);
    assert.equal(report.metrics.screenReadableFrames, frames);
    assert.equal(report.metrics.skippedUnchanged, frames - successes);
    assert.doesNotMatch(`${report.reportMarkdown}\n${report.spokenSummary}`, /摄像头分辨率受限/);
  }
  watch.destroy();
});

test('a failed or budget-skipped heartbeat records local evidence instead of extending a readable verdict', async () => {
  for (const maxVlmCalls of [1, 2]) {
    let attempts = 0;
    const { watch, clock } = harness({
      analyzeVision: async () => ++attempts === 1 ? readable : { ok: false, code: 'VISION_TIMEOUT' },
    });
    await watch.start({ maxFrames: 8, maxVlmCalls });
    await clock.advance(70_000);
    const { report } = watch.getState({ report: true });
    assert.equal(report.metrics.vlmErrors, maxVlmCalls - 1);
    assert.equal(report.metrics.screenReadableFrames, 5);
    assert.deepEqual(report.timeline.map(({ source, frameCount }) => [source, frameCount]), [['vlm', 5], ['local', 3]]);
    assert.doesNotMatch(report.reportMarkdown, /摄像头分辨率受限/);
    watch.destroy();
  }
});

test('an absent screen is not unreadable and exactly half unreadable does not imply a majority', async () => {
  let attempts = 0;
  const { watch, clock } = harness({
    analyzeVision: async () => ++attempts === 1
      ? { ok: true, parsedJson: { ...verdict.parsedJson, screenVisible: false, summary: '看不清屏幕具体内容' } }
      : verdict,
  });
  await watch.start({ maxFrames: 2, mode: 'vlm' });
  await clock.advance(10_000);
  const { report } = watch.getState({ report: true });
  assert.deepEqual(report.timeline.map(({ screenVisible, frameCount }) => [screenVisible, frameCount]), [[false, 1], [true, 1]]);
  assert.doesNotMatch(`${report.reportMarkdown}\n${report.spokenSummary}`, /摄像头分辨率受限/);
  watch.destroy();
});

test('capture exceptions break the segment and force a fresh observation after the gap', async () => {
  let captures = 0;
  const { watch, clock } = harness({
    camera: { selectDevice: () => ({}), acquire: () => ({ ok: true, release() {}, async capture() {
      if (++captures === 2) throw new Error('camera disconnected mid-capture');
      return { jpeg: frame };
    } }) },
    analyzeVision: async () => readable,
  });
  await watch.start({ maxFrames: 3 });
  await clock.advance(20_000);
  const { report } = watch.getState({ report: true });
  assert.equal(report.metrics.captureErrors, 1);
  assert.equal(report.metrics.vlmSuccesses, 2);
  assert.deepEqual(report.timeline.map(({ frameCount }) => frameCount), [1, 1]);
  watch.destroy();
});

test('clamps both hard budgets, validates malformed options, and enforces the duration deadline', async () => {
  const { watch, clock, captures, calls } = harness();
  for (const raw of [null, [], { intervalSec: '5' }, { quality: 30.1 }, { goal: '字'.repeat(201) }, { mode: 'other' },
    { speakSummary: 1 }, { mode: 'local_only', postTextSummary: true }]) assert.equal((await watch.start(raw)).ok, false);
  assert.equal((await watch.start({ mode: 'vlm', intervalSec: 1, durationSec: 9000, maxFrames: 1000, maxVlmCalls: 9000 })).remainingSec, 1800);
  await clock.advance(600_000);
  assert.equal(captures.length, 120);
  assert.equal(captures[1] - captures[0], 5000);
  assert.equal(calls.length, 60);
  assert.equal(watch.getState({ report: true }).report.metrics.vlmCalls, 60);
  assert.equal((await watch.start({ mode: 'local_only', durationSec: 2 })).remainingSec, 30);
  await clock.advance(30_000);
  assert.equal(watch.getState({ report: true }).report.reason, 'duration_limit');
  assert.doesNotMatch(watch.getState({ report: true }).report.reportMarkdown, /摄像头分辨率受限/);
  assert.equal(captures.length, 123);
  assert.equal(calls.length, 60);
  watch.destroy();
});

test('permanent Hub failures switch to local; temporary failures do not spend beyond budget', async () => {
  for (const code of ['VISION_NOT_CONFIGURED', 'CAPABILITY_BUDGET_EXCEEDED', 'CAPABILITY_RATE_LIMITED', 'VISION_TIMEOUT']) {
    let attempts = 0;
    const { watch, clock } = harness({
      analyzeVision: async () => { attempts += 1; return { ok: false, code }; },
      detectPosture: () => 'present',
    });
    await watch.start({ mode: 'vlm', maxFrames: 5, maxVlmCalls: 2 });
    await clock.advance(40_000);
    const { report } = watch.getState({ report: true });
    assert.equal(attempts, /NOT_CONFIGURED|BUDGET/.test(code) ? 1 : 2);
    assert.equal(report.metrics.vlmErrors, attempts);
    assert.equal(report.metrics.frames, 5);
    assert.deepEqual(report.timeline.map((s) => [s.activity, s.source, s.frameCount]), [['在座姿态', 'local', 5]]);
    watch.destroy();
  }
});

test('pause aborts in-flight inference and resume, stop, disconnect and destroy clear observations', async () => {
  const signals = [];
  const { watch, device, clock, indicators, leaseCount } = harness({
    analyzeVision({ signal }) {
      signals.push(signal);
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve(verdict), { once: true }));
    },
  });
  assert.equal((await watch.start()).phase, 'running');
  await clock.advance(0);
  assert.equal(leaseCount(), 0);
  assert.equal((await watch.control({ action: 'pause' })).phase, 'paused');
  assert.equal(signals[0].aborted, true);
  await clock.advance(10_000);
  assert.equal(signals.length, 1);
  assert.equal((await watch.control({ action: 'resume' })).phase, 'running');
  await clock.advance(0);
  const stopped = await watch.control({ action: 'stop' });
  assert.equal(stopped.report.metrics.vlmSuccesses, 0);
  assert.deepEqual(stopped.report.timeline, []);
  assert.equal(signals[1].aborted, true);
  assert.equal((await watch.start()).ok, true);
  await clock.advance(0);
  watch.disconnect(device);
  assert.equal(signals[2].aborted, true);
  assert.equal(watch.getState({ report: true }).report.reason, 'disconnect');
  assert.equal((await watch.start()).ok, true);
  await clock.advance(0);
  watch.destroy();
  assert.equal(signals[3].aborted, true);
  assert.deepEqual(indicators, [true, false, true, false, true, false, true, false]);
  assert.equal(clock.pending(), 0);
  assert.equal(watch.getState({ report: true }).report, null);
});

test('readability probe samples once, returns only metadata, and does not replace the last report', async () => {
  const jpeg = Buffer.from('ffd8ffc0000b0801e0028001011100ffd9', 'hex');
  const calls = [];
  const { watch, clock, indicators } = harness({
    camera: { selectDevice: () => ({}), acquire: () => ({ ok: true, release() {}, capture: async () => ({ jpeg }) }) },
    analyzeVision: async ({ imageBuffer }) => { calls.push(imageBuffer.length); return verdict; },
  });
  await watch.start({ mode: 'local_only', maxFrames: 1, speakSummary: false });
  await clock.advance(0);
  const before = watch.getState({ report: true }).report;
  const local = await watch.control({ action: 'probe', mode: 'local_only' });
  assert.deepEqual([local.width, local.height, local.bytes, local.vision], [640, 480, jpeg.length, null]);
  assert.ok(local.clarityScore === null || (local.clarityScore >= 0 && local.clarityScore <= 1));
  assert.equal(calls.length, 0);
  const remote = await watch.control({ action: 'probe' });
  assert.equal(remote.vision.screenReadable, false);
  assert.deepEqual(calls, [jpeg.length]);
  assert.deepEqual(watch.getState({ report: true }).report, before);
  assert.deepEqual(indicators, [true, false, true, false, true, false]);
  watch.destroy();
});

test('capture requires confirmation of the visible indicator and a stopped start cannot race ahead', async () => {
  let confirm;
  const { watch, clock, captures } = harness({
    indicate: (_, enabled) => !enabled || new Promise((resolve) => { confirm = resolve; }),
  });
  const first = watch.start();
  await clock.advance(10_000);
  assert.deepEqual(captures, []);
  confirm(false);
  assert.deepEqual(await first, { ok: false, error: 'visible_indicator_unavailable' });
  const second = watch.start();
  assert.equal(watch.getState().phase, 'starting');
  await watch.control({ action: 'stop' });
  confirm(true);
  assert.equal((await second).ok, false);
  await clock.advance(10_000);
  assert.deepEqual(captures, []);
  assert.equal(clock.pending(), 0);
  watch.destroy();
});

test('private leases do not leak to Stage or interfere with either direction of Stage ownership', async () => {
  const camera = { id: 'one', conn: { readyState: 'open' }, mcpSupported: true, mcpTools: new Set(['self.camera.set_stream']) };
  const legacy = { ...camera, id: 'two', mcpTools: new Set() };
  const controls = [];
  const visionBuffer = createVisionRingBuffer();
  const shared = createSilentCamera({
    devices: new Map([[camera.id, camera], [legacy.id, legacy]]),
    visionBuffer,
    hardwareCtrl: { setCameraStream: (opts) => { controls.push(opts); return { deviceCount: 1 }; } },
    logger: log,
  });
  const stage = createCameraStreamHub({ onStreamControl: shared.setStageStream, logger: log });
  assert.equal(shared.acquire(legacy).reason, 'silent_capture_unsupported');
  assert.equal(controls.length, 0);
  const a = shared.acquire(camera, { quality: 60 });
  const b = shared.acquire(camera);
  const capture = a.capture();
  assert.equal(shared.routeUpload(frame, { deviceId: legacy.id, isStreamFrame: true }), false);
  assert.equal(shared.routeUpload(frame, { deviceId: camera.id, isStreamFrame: true }), false);
  assert.equal((await capture).jpeg, frame);
  assert.equal(controls[0].quality, 60);
  stage.setDesiredStreaming(true, { manual: true });
  assert.equal(shared.routeUpload(frame, { deviceId: camera.id, isStreamFrame: true }), true);
  a.release();
  assert.deepEqual(controls.map((c) => c.enabled), [true, true]);
  const pending = b.capture();
  stage.setDesiredStreaming(false);
  assert.deepEqual(controls.map((c) => c.enabled), [true, true]);
  assert.equal(shared.routeUpload(frame, { deviceId: camera.id, isStreamFrame: true }), false);
  assert.equal((await pending).jpeg, frame);
  const aborted = b.capture();
  b.release();
  assert.deepEqual(await aborted, { reason: 'capture_cancelled' });
  assert.deepEqual(controls.map((c) => c.enabled), [true, true, false]);
  assert.equal(shared.routeUpload(frame, { deviceId: camera.id, isStreamFrame: true }), false);
  stage.close();
  shared.close();
});

async function connect(base, pathname) {
  const ws = new WebSocket(base.replace('http:', 'ws:') + pathname);
  const messages = [];
  ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') messages.push(JSON.parse(data)); });
  await once(ws, 'open');
  return { ws, messages, send: (msg) => ws.send(JSON.stringify(msg)), wait: (predicate) => until(() => messages.find(predicate)) };
}

async function until(get) {
  for (let i = 0; i < 250; i += 1) {
    const result = await get();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 12));
  }
  assert.fail('Timed out waiting for Vision Watch test event');
}

test('Layer-1 accepts exact scheduling and privacy controls, not conversational mentions', () => {
  for (const [spoken, action, duration, interval] of [
    ['开始定时观察', 'start'], ['观察10分钟', 'start', 600], ['每十秒观察五分钟', 'start', 300, 10],
    ['暂停观察', 'pause'], ['继续观察', 'resume'], ['停止观察', 'stop'], ['汇报观察结果', 'report'],
  ]) {
    const cmd = parseLayer1VoiceCommand(spoken);
    assert.deepEqual([cmd.command, cmd.action, cmd.durationSec, cmd.intervalSec], ['vision_watch', action, duration, interval]);
  }
  for (const spoken of ['我想知道你能不能观察10分钟', '观察小朋友', '观察10分钟再写总结']) {
    assert.equal(parseLayer1VoiceCommand(spoken).matched, false);
  }
});

test('gateway integrates authenticated HTTP, MCP, Stage emergency stop, and real Layer-1 dispatch', async (t) => {
  const control = randomUUID();
  const deviceAuth = randomUUID();
  const calls = [];
  const posts = [];
  const gateway = createStackChanGateway({
    port: 0, controlToken: control, deviceToken: deviceAuth, logger: log, captureCameraOnListen: false,
    lanPresenceProbe: false, onnxPosture: false, streamingAsr: false, defaultSessionId: 's_observation',
    hubClient: {
      analyzeVision: async (req) => { calls.push(req.featureTag); return verdict; },
      uploadAttachment: () => assert.fail('Vision Watch must not upload images as attachments'),
      sendTurn: async (session, args) => { posts.push({ session, ...args }); return { turnId: 'test-turn' }; },
    },
    speechProvider: { configured: false },
  });
  const { port } = await gateway.start();
  const base = `http://127.0.0.1:${port}`;
  const auth = { Authorization: `Bearer ${control}` };
  const request = (pathname = '', body) => fetch(`${base}/control/vision-watch${pathname}`, body === undefined
    ? { headers: auth }
    : { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const tool = (name, enabled) => (msg) => msg.payload?.params?.name === name
    && (enabled === undefined || msg.payload.params.arguments?.enabled === enabled);
  let dev;
  let stage;
  t.after(async () => { dev?.ws.close(); stage?.ws.close(); await gateway.stop(); });

  assert.equal((await fetch(`${base}/control/vision-watch`)).status, 401);
  assert.equal((await fetch(`${base}/control/vision-watch/start`, { method: 'POST' })).status, 401);
  assert.equal((await fetch(`${base}/control/vision-watch/control`, { method: 'POST' })).status, 401);
  assert.equal((await (await request()).json()).phase, 'idle');
  const boot = async (id, names) => {
    const robot = await connect(base, `/ws?deviceId=${id}&token=${deviceAuth}`);
    robot.ws.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string') return;
      const msg = JSON.parse(data);
      if (tool('self.robot.set_led_color')(msg)) {
        robot.send({ type: 'mcp', payload: { jsonrpc: '2.0', id: msg.payload.id, result: { content: [{ type: 'text', text: 'true' }] } } });
      }
    });
    robot.send({ type: 'hello', version: 1, features: { mcp: true } });
    const tools = await robot.wait((msg) => msg.payload?.method === 'tools/list');
    robot.send({ type: 'mcp', payload: { jsonrpc: '2.0', id: tools.payload.id, result: { tools: names.map((name) => ({ name })) } } });
    return robot;
  };
  dev = await boot('legacy', []);
  const unsupported = await request('/start', { speakSummary: false });
  assert.equal(unsupported.status, 400);
  assert.equal((await unsupported.json()).error, 'silent_capture_unsupported');
  assert.equal(dev.messages.some(tool('self.camera.take_photo')), false);
  dev.ws.close();
  await until(() => gateway.getStatus().connectedDevices.length === 0);

  dev = await boot('watch-camera', ['self.camera.set_stream', 'self.robot.set_led_color']);
  const upload = () => fetch(`${base}/vision/explain`, { method: 'POST', headers: {
    Authorization: `Bearer ${deviceAuth}`, 'Content-Type': 'image/jpeg', 'X-Stream-Frame': '1', 'Device-Id': 'watch-camera',
  }, body: Buffer.from('ffd8ffc0000b0801e0028001011100ffd9', 'hex') });
  stage = await connect(base, `/stage/ws?token=${control}`);
  assert.equal((await stage.wait((m) => m.type === 'stage.state')).state.visionWatch, null);
  const stageHtml = await (await fetch(`${base}/stage?token=${control}`)).text();
  assert.match(stageHtml, /id="vision-watch-stop"/);

  const input = new PassThrough();
  const output = new PassThrough();
  const mcp = createStackChanMcpServer({ client: createHttpControlClient({ baseUrl: base, controlToken: control }), input, output, logger: log });
  mcp.start();
  t.after(() => mcp.stop());
  const responses = [];
  output.on('data', (data) => responses.push(...String(data).trim().split('\n').map((line) => JSON.parse(line))));
  let rpcId = 0;
  async function rpc(method, params) {
    const id = ++rpcId;
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const { result } = await until(() => responses.find((r) => r.id === id));
    return result?.content ? JSON.parse(result.content[0].text) : result;
  }
  const call = (name, args) => rpc('tools/call', { name: `robot.vision_watch_${name}`, arguments: args });
  assert.deepEqual((await rpc('tools/list')).tools.filter(({ name }) => name.startsWith('robot.vision_watch_')).map(({ name }) => name),
    ['robot.vision_watch_start', 'robot.vision_watch_status', 'robot.vision_watch_control']);

  const start = await until(async () => {
    const res = await call('start', { speakSummary: false, postTextSummary: true });
    return res.ok && res;
  });
  assert.equal(start.phase, 'running');
  assert.ok(gateway.getActivityState().reasons.includes('vision_watch'));
  assert.equal((await call('status')).phase, 'running');
  assert.equal((await (await fetch(`${base}/health`)).json()).visionWatch.phase, 'running');
  assert.equal(gateway.getDiagnostics().visionWatch.phase, 'running');
  await stage.wait((m) => m.type === 'stage.vision_watch' && m.visionWatch?.phase === 'running');
  assert.deepEqual(Object.keys(gateway.getStageState().visionWatch).sort(), ['endAt', 'phase']);
  await dev.wait((m) => m.type === 'tts' && m.text?.startsWith('视觉观察中'));
  await dev.wait((m) => tool('self.robot.set_led_color')(m) && m.payload.params.arguments.blue === 96);
  await dev.wait(tool('self.camera.set_stream', true));
  assert.equal((await upload()).status, 200);
  await until(async () => (await (await request()).json()).metrics?.frames === 1);
  assert.deepEqual(calls, ['vision_watch']);
  assert.equal((await fetch(`${base}/stage/camera/latest.jpg?token=${control}`)).status, 404);
  assert.equal((await (await request('/control', { action: 'pause' })).json()).phase, 'paused');
  assert.equal((await call('control', { action: 'resume' })).phase, 'running');
  gateway.bindSession('s_different');
  stage.send({ type: 'stage.vision_watch_stop' });
  await stage.wait((m) => m.type === 'stage.vision_watch' && m.visionWatch === null);
  await dev.wait((m) => m.type === 'tts' && m.text === ' ');
  assert.equal((await (await request()).json()).phase, 'idle');
  assert.equal(gateway.getActivityState().reasons.includes('vision_watch'), false);
  await until(() => posts.length === 1);
  assert.equal(posts[0].session, 's_observation');
  assert.equal(posts[0].attachments, undefined);
  assert.match(posts[0].prompt, /视觉观察报告/);
  assert.equal(await (await fetch(`${base}/stage/camera/latest.jpg?token=${control}`)).status, 404);

  dev.send({ type: 'listen', state: 'stop', text: '观察10分钟' });
  await until(() => gateway.getStageState().visionWatch?.phase === 'running');
  assert.equal((await (await request()).json()).remainingSec, 600);
  dev.send({ type: 'listen', state: 'stop', text: '停止观察' });
  await until(() => gateway.getStageState().visionWatch === null);
  assert.equal(posts.length, 1, 'Layer-1 must not dispatch the transcript to the Hub');
  assert.equal(dev.messages.some(tool('self.camera.take_photo')), false);
  assert.equal((await (await request('/start', { mode: 'local_only', speakSummary: false })).json()).phase, 'running');
  dev.ws.close();
  await until(() => gateway.getStageState().visionWatch === null);
  assert.equal((await (await request()).json()).report.reason, 'disconnect');
});
