import assert from 'node:assert/strict';
import test from 'node:test';
import { buildEmotionMessage } from '../src/protocol.mjs';
import { parseLayer1VoiceCommand, executeLayer1VoiceCommand } from '../src/voiceCommands.mjs';
import { createHardwareController, speakToDevice } from '../src/deviceSpeaker.mjs';
import {
  cancelPhotoPose, executePhotoPoseCommand, PHOTO_POSE_CATALOG, pickNextPhotoPose,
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
  const sent = [], spoken = [], subtitles = [], bubbles = [], idle = [];
  const device = { id, supportedEmotions, conn: { readyState: 'open', sendJson: (msg) => sent.push(msg) } };
  const opts = {
    device, rng: () => 0, buildEmotionMessage,
    speakToDevice: async (_device, text, { emotion }) => spoken.push({ text, emotion }),
    hardwareCtrl: { showScreenBubble: (_device, text) => bubbles.push(text) },
    stage: { updateSubtitle: (subtitle) => subtitles.push(subtitle) },
    setIdle: () => idle.push(device.id),
  };
  return { device, opts, sent, spoken, subtitles, bubbles, idle };
}

test('hold starts after the cue, restores on the 5000ms boundary, and only the newest pose owns it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { opts, sent, idle, subtitles } = harness('hold');
  let finishSpeech;
  const cue = executePhotoPoseCommand({ ...opts, speakToDevice: () => new Promise((resolve) => { finishSpeech = resolve; }) });
  t.mock.timers.tick(5000);
  assert.deepEqual(idle, []);
  finishSpeech();
  await cue;
  t.mock.timers.tick(4999);
  assert.deepEqual(idle, []);
  await executePhotoPoseCommand(opts);
  assert.notEqual(sent.at(-1).emotion, sent[0].emotion);
  assert.match(subtitles.at(-1).text, /📸/u);
  t.mock.timers.tick(4999);
  assert.deepEqual(idle, []);
  t.mock.timers.tick(1);
  assert.deepEqual(idle, ['hold']);
});

test('abort, disconnect, or another feedback emotion cancels the hold without a stale idle', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reasons = {
    abort: (_device, abort) => abort.abort(),
    disconnect: (device) => { device.conn.readyState = 'closed'; cancelPhotoPose(device); },
    feedback: (device) => createHardwareController().setFeedbackState(device, 'listening'),
  };
  for (const [reason, interrupt] of Object.entries(reasons)) {
    const { opts, device, idle } = harness(reason);
    const abort = new AbortController();
    await executePhotoPoseCommand({ ...opts, signal: abort.signal });
    interrupt(device, abort);
    t.mock.timers.tick(5000);
    assert.deepEqual(idle, [], reason);
  }
});

test('cancelled speech cannot reclaim the display after a new command', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { opts, idle, sent } = harness('in-flight');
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
  assert.deepEqual(idle, ['in-flight']);
});

test('known legacy firmware receives a supported smile and screen cue; unknown firmware tries the pose', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const legacy = harness('legacy', new Set());
  assert.equal(await executeLayer1VoiceCommand({ command: 'photo_pose' }, legacy.opts), true);
  assert.equal(legacy.spoken[0].emotion, 'happy');
  assert.match(legacy.bubbles[0], /茄子|准备|镜头|笑一笑/u);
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
