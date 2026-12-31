import assert from 'node:assert/strict';
import test from 'node:test';
import { buildEmotionMessage } from '../src/protocol.mjs';
import { parseLayer1VoiceCommand, executeLayer1VoiceCommand } from '../src/voiceCommands.mjs';
import { createHardwareController, speakToDevice } from '../src/deviceSpeaker.mjs';
import { createStreamingSpeaker } from '../src/streamingSpeaker.mjs';
import { createThinkingCueController } from '../src/thinkingCue.mjs';
import { createGatewayAudioRuntime } from '../src/gatewayAudioRuntime.mjs';
import {
  cancelPhotoPose, consumePhotoPoseListenRearm, executePhotoPoseCommand, PHOTO_POSE_CATALOG, pickNextPhotoPose,
} from '../src/photoPose.mjs';

const positives = [
  '拍照', '拍个照', '拍张照', '一起拍照', '来拍照', '来拍个照', '摆个姿势', '摆个pose', '摆姿势',
  '拍照表情', '摆个拍照表情', '换个拍照表情', '笑一个', '看镜头', '茄子', '我们一起拍照吧',
  '来拍个照呀', '小智拍照', '小智，来拍一张照！', '小智，摆个 Pose 吧',
];
const negatives = [
  '拍照看看', '拍照看看我手里是什么', '打开摄像头', '拍张照发给我', '检查作业', '帮我拍张照', '拍张照发给爸爸',
  '拍照识别', '拍照保存', '拍照打开相册', '拍照显示在副屏', '拍照观察一下', '你喜欢拍照吗', '这是什么',
  '我想吃茄子', '不要拍照', '拍照给我看', '我们一起拍照吧呀啊哦啦呢嘛。！？？！',
];

test('only exact short photo-pose commands intercept Layer 1', () => {
  for (const phrase of positives) assert.equal(parseLayer1VoiceCommand(phrase).command, 'photo_pose', phrase);
  for (const phrase of negatives) assert.notEqual(parseLayer1VoiceCommand(phrase).command, 'photo_pose', phrase);
});

test('every pose can be picked and no device repeats a pose immediately', () => {
  const rng = () => 0;
  const first = pickNextPhotoPose('other-picker', rng);
  const poses = Array.from({ length: 20 }, (_, i) => pickNextPhotoPose('picker', () => (i % 6) / 6));
  assert.equal(poses[0], first);
  assert.equal(pickNextPhotoPose('other-picker', rng), PHOTO_POSE_CATALOG[1]);
  assert.ok(poses.slice(1).every((pose, i) => pose.id !== poses[i].id));
  assert.deepEqual(new Set(poses), new Set(PHOTO_POSE_CATALOG));
});

function harness(id, supportedEmotions = null) {
  const sent = [], spoken = [], subtitles = [], bubbles = [];
  const device = { id, supportedEmotions, conn: { readyState: 'open', sendJson: (msg) => sent.push(msg) } };
  const opts = {
    device, rng: () => 0, buildEmotionMessage,
    speakToDevice: async (_device, text, { emotion }) => spoken.push({ text, emotion }),
    hardwareCtrl: { showScreenBubble: (_device, text) => bubbles.push(text) },
    stage: { updateSubtitle: (subtitle) => subtitles.push(subtitle) },
  };
  const neutralCount = () => sent.filter(({ type, emotion }) => type === 'llm' && emotion === 'neutral').length;
  return { device, opts, sent, spoken, subtitles, bubbles, neutralCount };
}

test('hold starts after the cue, restores on the 5000ms boundary, and only the newest pose owns it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { opts, sent, neutralCount, subtitles } = harness('hold');
  let finishSpeech;
  const cue = executePhotoPoseCommand({ ...opts, speakToDevice: () => new Promise((resolve) => { finishSpeech = resolve; }) });
  t.mock.timers.tick(5000);
  assert.equal(neutralCount(), 0);
  finishSpeech();
  await cue;
  t.mock.timers.tick(4999);
  assert.equal(neutralCount(), 0);
  await executePhotoPoseCommand(opts);
  assert.notEqual(sent.at(-1).emotion, sent[0].emotion);
  assert.match(subtitles.at(-1).text, /📸/u);
  t.mock.timers.tick(4999);
  assert.equal(neutralCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(neutralCount(), 1);
});

test('abort, disconnect, or another feedback emotion cancels the hold without a stale reset', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reasons = {
    abort: (_device, abort) => abort.abort(),
    disconnect: (device) => { device.conn.readyState = 'closed'; cancelPhotoPose(device); },
    feedback: (device) => createHardwareController().setFeedbackState(device, 'listening'),
  };
  for (const [reason, interrupt] of Object.entries(reasons)) {
    const { opts, device, sent } = harness(reason);
    const abort = new AbortController();
    await executePhotoPoseCommand({ ...opts, signal: abort.signal });
    interrupt(device, abort);
    const snapshot = sent.length;
    t.mock.timers.tick(5000);
    assert.equal(sent.length, snapshot, reason);
  }
});

test('cancelled speech cannot reclaim the display after a new command', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { opts, neutralCount, sent } = harness('in-flight');
  let finishSpeech, signal;
  const old = executePhotoPoseCommand({
    ...opts, speakToDevice: (_device, _text, options) => {
      signal = options.signal;
      return new Promise((resolve) => { finishSpeech = resolve; });
    },
  });
  await executePhotoPoseCommand(opts);
  assert.ok(signal.aborted);
  finishSpeech();
  await old;
  assert.equal(sent.at(-1).emotion, 'photo_heart');
  t.mock.timers.tick(5000);
  assert.equal(neutralCount(), 1);
});

test('known legacy firmware receives a supported smile and screen cue; unknown firmware tries the pose', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const legacy = harness('legacy', new Set());
  assert.equal(await executeLayer1VoiceCommand({ command: 'photo_pose' }, legacy.opts), true);
  assert.equal(legacy.spoken[0].emotion, 'happy');
  const { text } = legacy.spoken[0];
  assert.ok(PHOTO_POSE_CATALOG.some(({ label, spokenLines }) => spokenLines.includes(text)
    && legacy.bubbles[0] === `${label} · ${text}`));
  const unknown = harness('unknown');
  await executePhotoPoseCommand(unknown.opts);
  assert.equal(unknown.spoken[0].emotion, 'photo_sunglasses');
  assert.deepEqual(unknown.bubbles, []);
  t.mock.timers.tick(5000);
});

test('real device speaker does not send its usual neutral/listening emotion after the pose cue', async () => {
  const { opts, device, sent } = harness('speaker');
  await executePhotoPoseCommand({
    ...opts, speakToDevice: (d, text, options) => speakToDevice(d, text, {
      ...options, ttsStartSubtitleDelayMs: 0, hardwareCtrl: createHardwareController(),
    }),
  });
  assert.ok(sent.find((msg) => msg.type === 'tts' && msg.state === 'stop'));
  assert.deepEqual(new Set(sent.filter((msg) => msg.type === 'llm').map((msg) => msg.emotion)), new Set(['photo_sunglasses']));
  cancelPhotoPose(device);
});

test('a preceding queued reply can finish without cancelling the next photo cue', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { device, opts, sent, subtitles, neutralCount } = harness('queued-cue');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const hardwareCtrl = createHardwareController();
  const runtime = createGatewayAudioRuntime({
    env: {}, sessionRouter: {}, devices: new Map([[device.id, device]]), downlinkPacing: false,
    options: { streamingAsr: false, onnxVoiceprint: false, asrTelemetryFile: 'off', asrDebugCapture: false },
    getHardwareCtrl: () => hardwareCtrl, getVolume: () => 50,
    speechProvider: { configured: true, async synthesize(text) {
      if (text === '上一段。') { entered.resolve(); await release.promise; }
      return { audio: null };
    } },
  });
  const prior = runtime.speakToDevice(device, '上一段。', { ttsStartSubtitleDelayMs: 0 });
  await entered.promise;
  const pose = executePhotoPoseCommand({
    ...opts, hardwareCtrl,
    speakToDevice: (d, text, options) => runtime.speakToDevice(d, text, { ...options, ttsStartSubtitleDelayMs: 0 }),
  });
  assert.deepEqual(subtitles, [], 'queued cues must not claim the display before starting');
  release.resolve();
  await prior;
  await pose;
  assert.deepEqual(sent.filter((msg) => msg.type === 'llm').map(({ emotion }) => emotion), [
    'happy', 'neutral', 'photo_sunglasses',
  ]);
  t.mock.timers.tick(200);
  assert.equal(sent.at(-1).emotion, 'photo_sunglasses');
  t.mock.timers.tick(5000);
  assert.equal(neutralCount(), 2);
});

test('pose expiry restores only the listening face, leaving LED and gaze unchanged', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { device, opts, sent } = harness('listening-expiry');
  device.mcpSupported = true;
  const gazeStates = [];
  const hardwareCtrl = createHardwareController({ gazeCtrl: { applyStatePosture: (_, state) => gazeStates.push(state) } });
  await executeLayer1VoiceCommand({ command: 'photo_pose' }, {
    ...opts, hardwareCtrl, setIdle: () => hardwareCtrl.setFeedbackState(device, 'idle'),
  });
  device.listening = true;
  hardwareCtrl.setFeedbackState(device, 'listening', { emitEmotion: false });
  const snapshot = sent.length;
  t.mock.timers.tick(5000);
  assert.deepEqual(sent.slice(snapshot), [buildEmotionMessage('curious')]);
  assert.deepEqual(device.requestedLed, { red: 0, green: 110, blue: 168 });
  assert.deepEqual(gazeStates, ['listening']);
});

function deferredFirmware(id, { mode = 'manual', legacy = false } = {}) {
  const { device, opts, sent, neutralCount } = harness(id, legacy ? new Set() : null);
  const hardwareCtrl = createHardwareController();
  const display = { emotion: 'neutral', text: '' };
  device.mode = mode;
  const reset = () => { display.emotion = 'neutral'; display.text = ''; };
  device.conn.sendJson = (msg) => {
    sent.push(msg);
    if (msg.type === 'llm') display.emotion = msg.emotion;
    if (msg.type === 'tts' && msg.state === 'sentence_start') display.text = msg.text;
    // XiaoZhi processes STATE_CHANGED after the scheduled tts:stop task.
    if (msg.type === 'tts' && msg.state === 'stop') setTimeout(reset, 25);
  };
  const run = (signal) => executePhotoPoseCommand({
    ...opts, signal, hardwareCtrl,
    speakToDevice: (d, text, options) => speakToDevice(d, text, {
      ...options, ttsStartSubtitleDelayMs: 0, hardwareCtrl,
    }),
  });
  return { device, sent, neutralCount, display, reset, run };
}

for (const legacy of [false, true]) {
  test(`manual ${legacy ? 'legacy' : 'native'} firmware keeps the face after deferred standby`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { display, sent, neutralCount, run } = deferredFirmware(`manual-${legacy}`, { legacy });
    await run();
    const stopIndex = sent.findIndex((msg) => msg.type === 'tts' && msg.state === 'stop');
    assert.ok(stopIndex >= 0);
    t.mock.timers.tick(25);
    assert.deepEqual(display, { emotion: 'neutral', text: '' });
    t.mock.timers.tick(175);
    assert.equal(display.emotion, legacy ? 'happy' : 'photo_sunglasses');
    if (legacy) assert.match(display.text, /酷酷墨镜 · 茄子/u);
    assert.ok(sent.slice(stopIndex + 1).some((msg) => msg.type === 'llm'));
    t.mock.timers.tick(4999);
    assert.equal(neutralCount(), 0);
    t.mock.timers.tick(1);
    assert.equal(display.emotion, 'neutral');
    if (legacy) assert.equal(display.text.trim(), '');
    assert.equal(neutralCount(), 1);
  });
}

test('a late firmware listen rearm reasserts the pose once without restarting its hold', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { device, sent, display, reset, neutralCount, run } = deferredFirmware('late-ack', { mode: 'auto', legacy: true });
  await run();
  t.mock.timers.tick(25);
  t.mock.timers.tick(175);
  t.mock.timers.tick(750);
  reset();
  assert.equal(consumePhotoPoseListenRearm(device, 'realtime'), false);
  assert.equal(consumePhotoPoseListenRearm(device, 'auto'), true);
  assert.equal(display.emotion, 'happy');
  assert.match(display.text, /酷酷墨镜 · 茄子/u);
  const snapshot = sent.length;
  assert.equal(consumePhotoPoseListenRearm(device, 'auto'), false);
  assert.equal(sent.length, snapshot);
  t.mock.timers.tick(4249);
  assert.equal(neutralCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(neutralCount(), 1);
});

test('an early firmware listen rearm owns the hold and skips the fallback repaint', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { device, display, sent, neutralCount, run } = deferredFirmware('early-ack', { mode: 'auto' });
  await run();
  t.mock.timers.tick(25);
  assert.equal(consumePhotoPoseListenRearm(device, 'auto'), true);
  assert.equal(display.emotion, 'photo_sunglasses');
  const snapshot = sent.length;
  t.mock.timers.tick(4999);
  assert.equal(sent.length, snapshot);
  assert.equal(neutralCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(display.emotion, 'neutral');
  assert.equal(neutralCount(), 1);
});

for (const replacement of ['streamed reply', 'thinking cue']) {
  test(`a ${replacement} supersedes a pending pose even without shared feedback`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { device, sent, run } = deferredFirmware(replacement, { mode: 'auto' });
    await run();
    t.mock.timers.tick(25);
    if (replacement === 'streamed reply') {
      const speaker = createStreamingSpeaker({ device, ttsStartAudioDelayMs: 0 });
      speaker.pushDelta({ delta: '这是下一轮回复。' });
      assert.equal((await speaker.finish('这是下一轮回复。')).streamed, true);
    } else {
      const cue = createThinkingCueController({ toolCueEnabled: true }).startTurnCue({ device });
      assert.equal(cue.triggerToolCue({ tool: 'web_search', phase: 'start' }), true);
      await cue.waitForIdle();
    }
    assert.ok(sent.filter(({ type }) => type === 'llm').length >= 2);
    const snapshot = sent.length;
    assert.equal(consumePhotoPoseListenRearm(device, 'auto'), false);
    t.mock.timers.tick(5000);
    assert.equal(sent.length, snapshot);
  });
}

test('the deferred visual and its rearm cannot outlive an interruption, replacement or disconnect', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const reason of ['abort', 'replace', 'disconnect']) {
    const { device, sent, display, run } = deferredFirmware(`settling-${reason}`, { mode: 'auto' });
    const abort = new AbortController();
    await run(abort.signal);
    t.mock.timers.tick(25);
    if (reason === 'abort') abort.abort();
    if (reason === 'disconnect') { device.conn.readyState = 'closed'; cancelPhotoPose(device); }
    if (reason === 'replace') createHardwareController().setFeedbackState(device, 'listening');
    const count = sent.length;
    assert.equal(consumePhotoPoseListenRearm(device, 'auto'), false, reason);
    t.mock.timers.tick(5000);
    assert.equal(sent.length, count, reason);
    assert.equal(display.emotion, reason === 'replace' ? 'curious' : 'neutral');
  }
});
