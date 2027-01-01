import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { buildGatewayBundle } from '../scripts/build-release.mjs';
import { PLACE_EMOTIONS } from '../scripts/firmware-place-scenery.mjs';
import { packOpusPacketsToOgg } from '../src/audioCodec.mjs';
import { createHardwareController, speakToDevice } from '../src/deviceSpeaker.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createMusicPlayer } from '../src/musicPlayer.mjs';
import { cancelPhotoPose, consumePhotoPoseListenRearm, hasActivePhotoPose } from '../src/photoPose.mjs';
import {
  clearPendingPlaceChoice, executePlaceSceneryCommand, getPendingPlaceChoice,
  parsePlaceSceneryVoiceCommand, resolvePlaceScenery,
} from '../src/placeScenery.mjs';
import { buildEmotionMessage } from '../src/protocol.mjs';
import { parseLayer1VoiceCommand, executeLayer1VoiceCommand, getVoiceCommandCatalog } from '../src/voiceCommands.mjs';

test('Layer-1 extracts destinations, prefers landmarks over cities and keeps the original town name', () => {
  const destinations = [
    ['小智，我现在来到了北京天安门啦！', '北京天安门', 'place_beijing'],
    ['现在我来到了上海外滩', '上海外滩', 'place_shanghai'],
    ['我来到了三亚', '三亚', 'place_beach'],
    ['我来到黄山了', '黄山', 'place_mountain'],
    ['我到了哈尔滨', '哈尔滨', 'place_snow'],
    ['我在巴黎埃菲尔铁塔', '巴黎埃菲尔铁塔', 'place_paris'],
    ['带我去上海迪士尼看风景吧', '上海迪士尼', 'place_amusement'],
    ['看看撒哈拉沙漠的风景', '撒哈拉沙漠', 'place_desert'],
    ['带我去月球', '月球', 'place_space'],
    ['我在杭州', '杭州', 'place_town'],
    ['我来到了棉花糖王国', '棉花糖王国', 'place_town'],
    ['我在客厅看风景', '客厅', 'place_town'],
  ];
  for (const [text, placeName, emotion] of destinations) {
    const cmd = parseLayer1VoiceCommand(text);
    assert.equal(cmd.command, 'place_scenery', text);
    assert.equal(cmd.placeName, placeName, text);
    assert.equal(resolvePlaceScenery(placeName), emotion);
    assert.equal(cmd.emotion, emotion);
  }
  assert.deepEqual(new Set(destinations.map(([, , id]) => id)), new Set(PLACE_EMOTIONS));
  const limit = `我现在来到了${'彩'.repeat(10)}小镇`;
  assert.equal(limit.length, 18);
  assert.equal(parseLayer1VoiceCommand(limit).action, 'show');
  assert.equal(parseLayer1VoiceCommand(`${limit}呀`).matched, false);
  assert.ok(getVoiceCommandCatalog().layer1.some(({ id }) => id === 'place_scenery'));
});

test('weather, time, home control, status, knowledge and other commands never become postcards, even while waiting', () => {
  const waiting = { pendingPlaceChoice: true };
  for (const text of [
    '北京天气怎么样', '我在北京天气怎么样', '上海明天会下雨吗', '我在北京时间几点', '我在巴黎现在几点',
    '打开客厅灯', '我在客厅', '我在家', '在家', '我在卧室', '我在家里', '我在书房看书', '我在吃饭',
    '我在北京工作', '我在看星空', '我在想北京的风景', '我在听上海的故事', '我在这里', '我在哪里可以看星星',
    '我在北京怎么去故宫', '我在北京想知道长城是哪个朝代建造的', '我来到了巴黎请介绍一下历史',
    '你好', '我到了', '我来到了', '带我去看风景', '播放音乐', '晚安', '茄子', '看我', '新开对话',
  ]) {
    assert.equal(parsePlaceSceneryVoiceCommand(text, waiting).matched, false, text);
    assert.notEqual(parseLayer1VoiceCommand(text, waiting).command, 'place_scenery', text);
  }
  assert.equal(parseLayer1VoiceCommand('打开客厅灯', waiting).command, 'smart_home');
  assert.equal(parseLayer1VoiceCommand('取消', { ...waiting, pendingPowerOffActive: true }).action, 'power_off_cancel');
  assert.equal(parseLayer1VoiceCommand('北京').matched, false);
});

function harness(t, id, { supportedEmotions = new Set(PLACE_EMOTIONS), realSpeaker = false } = {}) {
  const sent = [], spoken = [], subtitles = [];
  const device = { id, mode: 'auto', supportedEmotions, conn: {
    readyState: 'open', sendJson(msg) { sent.push(msg); return true; },
  } };
  const hardwareCtrl = createHardwareController();
  const options = {
    device, hardwareCtrl, buildEmotionMessage,
    stage: { updateSubtitle: (msg) => subtitles.push(msg) },
    speakToDevice: async (d, text, opts) => {
      spoken.push({ text, ...opts });
      if (realSpeaker) return speakToDevice(d, text, { ...opts, hardwareCtrl, ttsStartSubtitleDelayMs: 0 });
    },
  };
  const parse = (text) => parseLayer1VoiceCommand(text, { pendingPlaceChoice: getPendingPlaceChoice(device) });
  const run = (text, extra) => executeLayer1VoiceCommand(parse(text), { ...options, ...extra });
  t.after(() => { clearPendingPlaceChoice(device); cancelPhotoPose(device); });
  return { device, sent, spoken, subtitles, options, parse, run };
}

test('device-local follow-up is single-use and expires at 20s without a stale timer clearing a new prompt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const a = harness(t, 'a'), b = harness(t, 'b');
  for (const text of ['我现在来到了哪里', '我来到了哪儿', '我现在在哪', '我现在在哪里', '我在哪', '我在哪儿呀？', '我在哪里']) {
    assert.equal(a.parse(text).action, 'ask', text);
  }
  await a.run('我现在来到了哪里');
  assert.match(a.spoken.at(-1).text, /地名/);
  assert.equal(b.parse('海边').matched, false);
  assert.equal(getPendingPlaceChoice({ ...a.device }), false, 'a reconnect must not inherit a prompt');
  await b.run('我在哪儿');
  await a.run('海边');
  assert.equal(a.sent.at(-1).emotion, 'place_beach');
  assert.equal(a.parse('上海').matched, false);
  t.mock.timers.tick(10_000);
  await b.run('我在哪里');
  t.mock.timers.tick(19_999);
  assert.equal(b.parse('西安').emotion, 'place_town');
  t.mock.timers.tick(1);
  assert.equal(b.parse('西安').matched, false);
  for (const cancel of ['取消', '不看了', '算了']) {
    await b.run('我在哪里');
    await b.run(cancel);
    assert.equal(getPendingPlaceChoice(b.device), false);
    assert.equal(b.sent.at(-1).emotion, 'neutral');
  }
  const turn = new AbortController();
  await b.run('我在哪', { signal: turn.signal });
  turn.abort();
  assert.equal(getPendingPlaceChoice(b.device), false);
});

test('a deferred firmware reset and a late listen rearm repaint but do not extend the seven second display', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t, 'rearm', { realSpeaker: true });
  await h.run('我到了北京');
  assert.equal(h.spoken[0].preserveEmotion, true);
  assert.equal(h.sent.at(-1).state, 'stop');
  t.mock.timers.tick(200);
  assert.equal(h.sent.at(-1).emotion, 'place_beijing');
  t.mock.timers.tick(1000);
  h.device.listening = true;
  assert.equal(consumePhotoPoseListenRearm(h.device, 'auto'), true);
  assert.equal(h.sent.at(-1).emotion, 'place_beijing');
  t.mock.timers.tick(5999);
  assert.equal(hasActivePhotoPose(h.device), true);
  t.mock.timers.tick(1);
  assert.equal(h.sent.at(-1).emotion, 'curious');
  assert.equal(hasActivePhotoPose(h.device), false);
});

test('legacy and unnegotiated firmware use happy plus a bubble and stage caption, then clear both face and bubble', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const supportedEmotions of [null, new Set(['thinking', 'curious']), []]) {
    const h = harness(t, 'legacy', { supportedEmotions });
    await executePlaceSceneryCommand(h.parse('我来到了彩虹镇'), { ...h.options, holdMs: 250 });
    assert.equal(h.spoken[0].emotion, 'happy');
    assert.match(h.spoken[0].text, /彩虹镇/);
    assert.equal(h.sent[0].emotion, 'happy');
    assert.match(h.sent.at(-1).text, /彩虹镇/);
    assert.match(h.subtitles[0].text, /彩虹镇/);
    assert.equal(h.subtitles[0].emotion, 'happy');
    t.mock.timers.tick(250);
    assert.equal(h.sent.at(-2).text.trim(), '');
    assert.equal(h.sent.at(-1).emotion, 'neutral');
  }
});

test('replacement, new dialogue, abort and disconnect revoke only the owning display generation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const a = harness(t, 'a'), b = harness(t, 'b');
  await a.run('我到了北京'); await b.run('我到了上海');
  t.mock.timers.tick(5000);
  await a.run('带我去火星');
  t.mock.timers.tick(2000);
  assert.equal(a.sent.at(-1).emotion, 'place_space');
  assert.equal(b.sent.at(-1).emotion, 'neutral');
  a.options.hardwareCtrl.setFeedbackState(a.device, 'thinking');
  const snapshot = a.sent.length;
  t.mock.timers.tick(7000);
  assert.equal(a.sent.length, snapshot);
  const turn = new AbortController();
  await a.run('我到了北京', { signal: turn.signal });
  turn.abort();
  assert.equal(a.sent.at(-1).emotion, 'neutral');
  await a.run('我到了上海');
  a.device.conn.readyState = 'closed';
  cancelPhotoPose(a.device);
  const next = harness(t, 'a');
  t.mock.timers.tick(20_000);
  assert.equal(a.sent.at(-1).emotion, 'place_shanghai');
  assert.deepEqual(next.sent, []);
  assert.equal(hasActivePhotoPose(a.device), false);
});

test('music clears the card before the first packet and no old timer resets playback', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t, 'music');
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough();
  child.kill = () => { child.stdin.destroy(); child.stdout.destroy(); child.emit('close', 0); };
  h.device.audioFormat = 'opus';
  h.device.conn.sendBinary = () => h.sent.push({ type: 'audio' });
  const musicDir = mkdtempSync(join(tmpdir(), 'scenery-track-'));
  t.after(() => rmSync(musicDir, { recursive: true, force: true }));
  writeFileSync(join(musicDir, 'test.mp3'), 'test');
  const player = createMusicPlayer({ musicDir, prefsFile: null, getTargetDevice: () => h.device, pacing: false, spawnImpl: () => child });
  t.after(() => player.stop());
  await h.run('带我去海边');
  assert.equal((await player.play({ track: 'test.mp3' })).ok, true);
  child.stdout.write(packOpusPacketsToOgg([Buffer.from([0x78, 0xaa])], { frameDurationMs: 60 }));
  await setImmediate();
  const neutral = h.sent.findIndex((msg) => msg.emotion === 'neutral');
  assert.ok(neutral > 0 && neutral < h.sent.findIndex((msg) => msg.type === 'audio'));
  assert.equal(hasActivePhotoPose(h.device), false);
  const snapshot = h.sent.length;
  t.mock.timers.tick(7000);
  assert.equal(h.sent.length, snapshot);
});

test('WebSocket gateway routes a two-turn trip locally, then releases unrelated speech and subsequent bare names', async (t) => {
  const frames = [], prompts = [];
  const gateway = createStackChanGateway({
    env: {}, host: '127.0.0.1', port: 0, defaultSessionId: 'scenery', sessionStateFile: '',
    streamingAsr: false, lanPresenceProbe: false, onnxVoiceprint: false, downlinkPacing: false,
    captureCameraOnListen: false, thinkingCue: false, asrTelemetryFile: 'off', asrDebugCapture: false,
    speechProvider: {
      configured: true, getProvider: () => 'azure', getTtsProvider: () => 'azure',
      synthesize: async () => ({ audio: null }),
    },
    hubClient: {
      configured: true,
      async sendTurn(_id, { prompt }) { prompts.push(prompt); return { turnId: 'test' }; },
      waitForTurnReply: async () => ({ status: 'completed', content: '' }),
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  const address = await gateway.start();
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws?deviceId=place-ws`);
  t.after(async () => { ws.close(); await gateway.stop(); });
  await once(ws, 'open');
  ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') frames.push(JSON.parse(data)); });
  const send = (msg) => ws.send(JSON.stringify(msg));
  const waitFor = async (predicate) => {
    for (let i = 0; i < 300; i++) {
      if (predicate()) return;
      await delay(10);
    }
    assert.fail(JSON.stringify({ frames: frames.slice(-5), prompts }));
  };
  send({ type: 'hello', version: 2, features: { mcp: true } });
  await waitFor(() => frames.some(({ type }) => type === 'hello'));
  send({ type: 'mcp', payload: { result: { capabilities: { emotions: PLACE_EMOTIONS } } } });
  const turn = (text) => send({ type: 'listen', state: 'stop', text });
  const stops = () => frames.filter(({ state }) => state === 'stop').length;
  turn('我在哪里');
  await waitFor(() => stops() === 1);
  turn('北京');
  await waitFor(() => stops() === 2 && frames.at(-1)?.emotion === 'place_beijing');
  assert.deepEqual(prompts, []);
  turn('我在哪儿');
  await waitFor(() => stops() === 3);
  turn('请解释一下为什么我们在地球上可以看到月亮');
  await waitFor(() => prompts.length === 1);
  turn('上海');
  await waitFor(() => prompts.length === 2);
  assert.match(prompts[1], /上海/);
});

test('release bundle contains the imported local scenery module', () => {
  const { files } = JSON.parse(gunzipSync(buildGatewayBundle().buffer));
  assert.match(files['src/voiceCommands.mjs'], /from '\.\/placeScenery\.mjs'/);
  assert.match(files['src/placeScenery.mjs'], /executeEmotionPerformance/);
});
