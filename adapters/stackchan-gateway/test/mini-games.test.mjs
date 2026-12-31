import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { buildGatewayBundle } from '../scripts/build-release.mjs';
import { buildEmotionMessage } from '../src/protocol.mjs';
import { parseLayer1VoiceCommand, executeLayer1VoiceCommand, getVoiceCommandCatalog } from '../src/voiceCommands.mjs';
import {
  FOOD_CHOICE_TTL_MS, MINI_GAME_CATALOG, getPendingFoodChoice, clearPendingFoodChoice,
  handleMiniGameNotification, executeMiniGameCommand,
} from '../src/miniGames.mjs';
import { cancelPhotoPose, consumePhotoPoseListenRearm, hasActivePhotoPose } from '../src/photoPose.mjs';
import { createHardwareController, speakToDevice } from '../src/deviceSpeaker.mjs';
import { createGatewayAudioRuntime } from '../src/gatewayAudioRuntime.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createMusicPlayer } from '../src/musicPlayer.mjs';
import { packOpusPacketsToOgg } from '../src/audioCodec.mjs';

function harness(t, id, { legacy = false, realSpeaker = false, mode = 'manual' } = {}) {
  const sent = [], spoken = [], subtitles = [], bubbles = [];
  const device = {
    id, mode, supportedEmotions: legacy ? new Set() : null,
    conn: { readyState: 'open', sendJson: (msg) => { sent.push(msg); return true; } },
  };
  const hardwareCtrl = createHardwareController();
  const options = {
    device, hardwareCtrl, buildEmotionMessage,
    stage: { updateSubtitle: (subtitle) => subtitles.push(subtitle) },
    speakToDevice: async (d, text, opts) => {
      spoken.push({ text, emotion: opts.emotion });
      if (realSpeaker) return speakToDevice(d, text, { ...opts, hardwareCtrl, ttsStartSubtitleDelayMs: 0 });
    },
  };
  hardwareCtrl.showScreenBubble = (d, text) => {
    bubbles.push(text);
    d.conn.sendJson({ type: 'tts', state: 'sentence_start', text });
    return true;
  };
  const run = (text, extra = {}) => executeLayer1VoiceCommand(parseLayer1VoiceCommand(text, {
    pendingFoodChoice: getPendingFoodChoice(device),
  }), { ...options, ...extra });
  t.after(() => { clearPendingFoodChoice(device); cancelPhotoPose(device); });
  return { device, options, run, sent, spoken, subtitles, bubbles };
}

test('short mini-game commands match exactly, while passive, power and ordinary questions retain priority', () => {
  for (const text of ['吃点东西', '吃点饭', '我饿了', '饿了', '吃饭', '吃饭啦', '喂你吃饭', '小智，吃点东西吧']) {
    assert.equal(parseLayer1VoiceCommand(text).action, 'menu', text);
  }
  for (const text of ['喝点水', '喝水', '喝口水', '我渴了', '渴了', '打个盹', '假装睡觉', '眯一会儿', '变个魔术', '变魔术', '变身', '变魔法']) {
    assert.equal(parseLayer1VoiceCommand(text).command, 'mini_game', text);
  }
  for (const food of MINI_GAME_CATALOG.filter(({ food }) => food)) {
    for (const prefix of ['吃', '喂你吃', '给你吃']) assert.equal(parseLayer1VoiceCommand(`${prefix}${food.label}`).game, food.id);
    assert.equal(parseLayer1VoiceCommand(food.label).matched, false, 'bare food must not intercept outside menu');
  }
  assert.equal(parseLayer1VoiceCommand('变小面包').game, 'bread');
  assert.equal(parseLayer1VoiceCommand('我们先吃饭').action, 'passive');
  for (const text of ['晚安', '去睡觉', '休眠', '退下', '息屏']) {
    assert.equal(parseLayer1VoiceCommand(text).command, 'power', text);
  }
  for (const text of ['今天晚饭吃什么', '你喜欢吃面包吗', '明天我饿了怎么办', '帮我买蛋糕', '假装睡觉会影响睡眠吗', '取消']) {
    assert.notEqual(parseLayer1VoiceCommand(text).command, 'mini_game', text);
  }
  const pending = { expiresAt: Date.now() + 1000 };
  assert.equal(parseLayer1VoiceCommand('取消', { pendingFoodChoice: pending, pendingPowerOffActive: true }).action, 'power_off_cancel');
  assert.equal(parseLayer1VoiceCommand('取消', { pendingFoodChoice: pending, pendingRebootActive: true }).action, 'reboot_cancel');
});

test('menu waits by device, speaks guidance, and consumes tasty or unpleasant voice selections once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const a = harness(t, 'choice-a'), b = harness(t, 'choice-b');
  await a.run('我饿了'); await b.run('吃点东西');
  assert.equal(a.sent.at(-1).emotion, 'game_eat_menu');
  assert.match(a.spoken[0].text, /说出来或者点屏幕/);
  assert.equal(getPendingFoodChoice(a.device).expiresAt, Date.now() + FOOD_CHOICE_TTL_MS);
  await a.run('辣条');
  assert.equal(a.spoken.at(-1).emotion, 'game_eat_latiao');
  assert.match(a.spoken.at(-1).text, /好吃/);
  assert.equal(getPendingFoodChoice(a.device), null);
  assert.ok(getPendingFoodChoice(b.device));
  await b.run('给你吃苦瓜');
  assert.equal(b.spoken.at(-1).emotion, 'game_eat_bittermelon');
  assert.match(b.spoken.at(-1).text, /好苦/);
  assert.equal(getPendingFoodChoice(b.device), null);
});

test('cancel, exact 20-second expiry and unrelated speech clear choice without stealing a newer display', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness(t, 'choice-clear');
  for (const text of ['取消', '不吃了', '算了']) {
    await h.run('吃饭'); await h.run(text);
    assert.equal(getPendingFoodChoice(h.device), null);
    assert.equal(h.sent.at(-1).emotion, 'neutral');
  }
  await h.run('吃饭');
  t.mock.timers.tick(19_999);
  assert.ok(getPendingFoodChoice(h.device));
  t.mock.timers.tick(1);
  assert.equal(getPendingFoodChoice(h.device), null);
  assert.equal(h.sent.at(-1).emotion, 'neutral');
  await h.run('吃饭');
  const pending = getPendingFoodChoice(h.device);
  assert.equal(parseLayer1VoiceCommand('今天晚饭吃什么', { pendingFoodChoice: pending }).matched, false);
  assert.equal(getPendingFoodChoice(h.device), null);
  await h.run('吃蛋糕');
  const snapshot = h.sent.length;
  t.mock.timers.tick(5600);
  assert.equal(h.sent.length, snapshot + 1);
  t.mock.timers.tick(20_000);
  assert.equal(h.sent.length, snapshot + 1, 'old menu cannot reset newer game');
});

test('legacy menu and every food/easter egg use native fallback, screen bubble and subtitle', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness(t, 'legacy-game', { legacy: true });
  await h.run('吃饭');
  assert.equal(h.spoken.at(-1).emotion, 'curious');
  for (const game of MINI_GAME_CATALOG) {
    await executeMiniGameCommand({ action: 'play', game: game.id }, h.options);
    assert.equal(h.spoken.at(-1).emotion, game.fallbackEmotion, game.id);
    assert.match(h.bubbles.at(-1), new RegExp(game.label));
    assert.equal(h.subtitles.at(-1).emotion, game.fallbackEmotion);
    assert.doesNotMatch(h.spoken.at(-1).emotion, /sleepy|game_/);
  }
});

for (const legacy of [false, true]) {
  test(`deferred ${legacy ? 'legacy' : 'native'} tts stop and late listen rearm preserve the game, expiry touches only emotion`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const h = harness(t, `rearm-game-${legacy}`, { realSpeaker: true, legacy, mode: 'auto' });
    const display = { emotion: 'neutral', text: '' };
    h.device.conn.sendJson = (msg) => {
      h.sent.push(msg);
      if (msg.type === 'llm') display.emotion = msg.emotion;
      if (msg.type === 'tts' && msg.state === 'sentence_start') display.text = msg.text;
      if (msg.type === 'tts' && msg.state === 'stop') setTimeout(() => { display.emotion = 'neutral'; display.text = ''; }, 25);
      return true;
    };
    await h.run('吃辣椒');
    assert.equal(h.spoken.at(-1).emotion, legacy ? 'sad' : 'game_eat_chili');
    t.mock.timers.tick(25);
    assert.equal(display.emotion, 'neutral');
    t.mock.timers.tick(175);
    assert.equal(display.emotion, legacy ? 'sad' : 'game_eat_chili');
    t.mock.timers.tick(750);
    display.emotion = 'neutral';
    assert.equal(consumePhotoPoseListenRearm(h.device, 'auto'), true);
    assert.equal(display.emotion, legacy ? 'sad' : 'game_eat_chili');
    h.device.listening = true; h.device.mcpSupported = true;
    h.options.hardwareCtrl.setFeedbackState(h.device, 'listening', { emitEmotion: false });
    const led = h.device.requestedLed;
    const snapshot = h.sent.length;
    t.mock.timers.tick(4849);
    assert.equal(h.sent.length, snapshot);
    t.mock.timers.tick(1);
    assert.equal(display.emotion, 'curious');
    assert.equal(h.device.requestedLed, led);
    if (legacy) assert.equal(display.text.trim(), '');
    assert.equal(consumePhotoPoseListenRearm(h.device, 'auto'), false);
  });
}

test('queued prior speech finally does not cancel the next game; abort, new dialogue and disconnect cancel stale resets', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness(t, 'queued-game');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const runtime = createGatewayAudioRuntime({
    env: {}, sessionRouter: {}, devices: new Map([[h.device.id, h.device]]), downlinkPacing: false,
    options: { streamingAsr: false, onnxVoiceprint: false, asrTelemetryFile: 'off', asrDebugCapture: false },
    getHardwareCtrl: () => h.options.hardwareCtrl, getVolume: () => 50,
    speechProvider: { configured: true, async synthesize(text) {
      if (text === '上一段。') { entered.resolve(); await release.promise; }
      return { audio: null };
    } },
  });
  const prior = runtime.speakToDevice(h.device, '上一段。', { ttsStartSubtitleDelayMs: 0 });
  await entered.promise;
  const game = h.run('吃面包', { speakToDevice: (d, text, opts) => runtime.speakToDevice(d, text, { ...opts, ttsStartSubtitleDelayMs: 0 }) });
  assert.deepEqual(h.subtitles, []);
  release.resolve(); await prior; await game;
  t.mock.timers.tick(200);
  assert.equal(h.sent.at(-1).emotion, 'game_eat_bread');
  for (const reason of ['abort', 'dialogue', 'disconnect']) {
    const abort = new AbortController();
    await h.run('变魔术', { signal: abort.signal });
    if (reason === 'abort') abort.abort();
    if (reason === 'dialogue') h.options.hardwareCtrl.setFeedbackState(h.device, 'thinking');
    if (reason === 'disconnect') { h.device.conn.readyState = 'closed'; cancelPhotoPose(h.device); }
    const snapshot = h.sent.length;
    t.mock.timers.tick(20_000);
    assert.equal(h.sent.length, snapshot, reason);
    assert.equal(hasActivePhotoPose(h.device), false);
  }
});

test('touch notification consumes live choice and cancels menu generation; duplicate or stale events cannot hijack dialogue', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness(t, 'touch-game');
  await h.run('吃饭');
  const notify = (emotion) => handleMiniGameNotification(h.device, { method: 'notifications/stackchan/mini_game', params: { emotion } }, h.options);
  assert.equal(notify('game_magic_sparkle'), false);
  assert.equal(notify('game_eat_cake'), true);
  await Promise.resolve();
  assert.equal(getPendingFoodChoice(h.device), null);
  assert.equal(h.spoken.at(-1).emotion, 'game_eat_cake');
  assert.equal(notify('game_eat_chili'), false);
  await h.run('吃饭');
  assert.equal(notify('neutral'), true);
  assert.equal(h.sent.at(-1).emotion, 'neutral');
});

test('release bundle contains both mini-game commands and their shared photo lifecycle', () => {
  const payload = JSON.parse(zlib.gunzipSync(buildGatewayBundle().buffer));
  assert.ok(payload.files['src/miniGames.mjs']);
  assert.match(payload.files['src/voiceCommands.mjs'], /from '\.\/miniGames\.mjs'/);
  assert.match(payload.files['src/miniGames.mjs'], /executeEmotionPerformance/);
  assert.match(payload.files['src/photoPose.mjs'], /export async function executeEmotionPerformance/);
  assert.ok(getVoiceCommandCatalog().layer1.find(({ id }) => id === 'mini_game'));
});

for (const legacy of [false, true]) {
  test(`raw music tts:start cancels ${legacy ? 'legacy' : 'native'} mini-game before its first audio packet`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const h = harness(t, `music-game-${legacy}`, { legacy });
    const musicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-game-music-'));
    fs.writeFileSync(path.join(musicDir, 'test.mp3'), 'test');
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { child.stdin.destroy(); child.stdout.destroy(); child.emit('close', 0); };
    const binary = [];
    h.device.audioFormat = 'opus';
    h.device.conn.sendBinary = (packet) => binary.push(packet);
    const player = createMusicPlayer({ musicDir, getTargetDevice: () => h.device, pacing: false, spawnImpl: () => child });
    t.after(() => { player.stop(); fs.rmSync(musicDir, { recursive: true, force: true }); });
    await h.run('吃辣椒');
    const snapshot = h.sent.length;
    assert.equal((await player.play({ track: 'test.mp3' })).ok, true);
    assert.equal(hasActivePhotoPose(h.device), true);
    child.stdout.write(packOpusPacketsToOgg([Buffer.from([0x78, 0xaa])], { frameDurationMs: 60 }));
    await setImmediate();
    assert.equal(hasActivePhotoPose(h.device), false);
    assert.equal(binary.length, 1);
    const frames = h.sent.slice(snapshot);
    const start = frames.findIndex(({ type, state }) => type === 'tts' && state === 'start');
    assert.ok(start > 0);
    assert.ok(frames.slice(0, start).some(({ emotion }) => emotion === 'neutral'));
    const count = h.sent.length;
    t.mock.timers.tick(20_000);
    assert.equal(h.sent.length, count);
    assert.equal(player.getStatus().state, 'playing');
  });
}

test('real gateway routes menu, bare food and screen notification without dispatching to the agent', async (t) => {
  const utterances = [], agentCalls = [];
  const gateway = createStackChanGateway({
    env: {}, host: '127.0.0.1', port: 0, defaultSessionId: 'mini-game',
    streamingAsr: false, lanPresenceProbe: false, onnxVoiceprint: false, downlinkPacing: false,
    captureCameraOnListen: false, thinkingCue: false, asrTelemetryFile: 'off', asrDebugCapture: false,
    sessionStateFile: '', speechProvider: {
      configured: true, getProvider: () => 'azure', getTtsProvider: () => 'azure',
      async synthesize(text) { utterances.push(text); return { audio: null }; },
    },
    hubClient: { configured: true, async sendTurn(...args) { agentCalls.push(args); return {}; } },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  const address = await gateway.start();
  t.after(() => gateway.stop());
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws?deviceId=mini-ws`);
  await once(ws, 'open');
  t.after(() => ws.close());
  const received = [];
  ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') received.push(JSON.parse(data)); });
  const waitFor = async (predicate) => {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`gateway did not reach expected state: ${JSON.stringify(received.slice(-5))}`);
  };
  ws.send(JSON.stringify({ type: 'hello', version: 2, features: { mcp: false } }));
  await waitFor(() => received.some(({ type }) => type === 'hello'));
  const turn = (text) => ws.send(JSON.stringify({ type: 'listen', state: 'stop', text }));
  turn('吃点东西');
  await waitFor(() => utterances.some((text) => text.includes('想喂我')));
  await waitFor(() => received.some(({ type, state }) => type === 'tts' && state === 'stop'));
  turn('辣条');
  await waitFor(() => utterances.some((text) => text.includes('香香的辣条')));
  turn('吃点东西');
  await waitFor(() => utterances.filter((text) => text.includes('想喂我')).length === 2);
  ws.send(JSON.stringify({ type: 'mcp', payload: { method: 'notifications/stackchan/mini_game', params: { emotion: 'game_eat_bittermelon' } } }));
  await waitFor(() => utterances.some((text) => text.includes('好苦')));
  assert.deepEqual(agentCalls, []);
});
