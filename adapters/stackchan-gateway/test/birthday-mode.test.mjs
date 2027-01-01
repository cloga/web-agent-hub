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
import { packOpusPacketsToOgg } from '../src/audioCodec.mjs';
import { getPendingBirthdayBlow, executeBirthdayCommand, handleBirthdayNotification } from '../src/birthdayMode.mjs';
import { createUplinkListenController } from '../src/continuationWatch.mjs';
import { createHardwareController, speakToDevice } from '../src/deviceSpeaker.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createMusicPlayer } from '../src/musicPlayer.mjs';
import { cancelPhotoPose, consumePhotoPoseListenRearm, hasActivePhotoPose } from '../src/photoPose.mjs';
import { parseLayer1VoiceCommand, executeLayer1VoiceCommand, getVoiceCommandCatalog } from '../src/voiceCommands.mjs';

const lit = 'birthday_cake_lit', party = 'birthday_cake_confetti';

test('Layer 1 identifies the birthday guest without capturing other modes, music or unrelated speech', async () => {
  for (const [phrase, name] of [
    ['小智，今天是小满的生日！', '小满'], ['宝宝今天过生日', '宝宝'], ['姐姐过生日啦', '姐姐'],
    ['祝 May 生日快乐', 'May'], ['今天是我的生日', '你'], ['我过生日', '你'], ['祝你生日快乐', '你'],
  ]) {
    const command = parseLayer1VoiceCommand(phrase);
    assert.equal(command.command, 'birthday', phrase);
    assert.equal(command.name, name, phrase);
  }
  for (const phrase of ['生日快乐', '今天过生日', '过生日', '开启生日模式', '打开生日模式', '进入生日模式', '生日模式', '点生日蜡烛']) {
    assert.equal(parseLayer1VoiceCommand(phrase).action, 'start', phrase);
  }
  const waiting = { pendingBirthdayBlow: true };
  for (const phrase of ['吹', '呼', '吹一下', '吹蜡烛', '吹灭', '吹灭蜡烛', '呼呼']) {
    assert.notEqual(parseLayer1VoiceCommand(phrase).command, 'birthday', phrase);
    assert.equal(parseLayer1VoiceCommand(phrase, waiting).action, 'blow', phrase);
  }
  for (const phrase of ['开启快速模式', '开启聊天模式', '开启生日派对模式', '打开客厅灯', '播放祝你生日快乐',
    '怎么过生日', '我不想过生日', '吹风机', '给我讲一个小朋友和家人一起过生日的故事']) {
    assert.notEqual(parseLayer1VoiceCommand(phrase, waiting).command, 'birthday', phrase);
  }
  assert.equal(parseLayer1VoiceCommand('取消', { ...waiting, pendingPowerOffActive: true }).action, 'power_off_cancel');
  assert.ok(getVoiceCommandCatalog().layer1.some(({ id }) => id === 'birthday'));
  let help;
  await executeLayer1VoiceCommand(parseLayer1VoiceCommand('语音帮助'), { speakToDevice: (_, text) => { help = text; } });
  assert.match(help, /生日模式.*吹/);
});

function harness(t, id, { supportedEmotions = [lit, party], real = false } = {}) {
  const frames = [], lines = [], captions = [];
  const device = { id, supportedEmotions, mode: 'auto', conn: {
    readyState: 'open', sendJson(msg) { frames.push(msg); return true; },
  } };
  const hardwareCtrl = createHardwareController();
  const options = {
    device, hardwareCtrl, stage: { updateSubtitle: (msg) => captions.push(msg) },
    speakToDevice: async (d, text, opts) => {
      lines.push({ text, ...opts });
      if (real) return speakToDevice(d, text, { ...opts, hardwareCtrl, ttsStartSubtitleDelayMs: 0 });
    },
  };
  const pending = () => getPendingBirthdayBlow(device);
  const parse = (text) => parseLayer1VoiceCommand(text, { pendingBirthdayBlow: pending() });
  const run = (text, extra) => executeLayer1VoiceCommand(parse(text), { ...options, ...extra });
  const start = (extra) => executeBirthdayCommand(parse('小满过生日'), { ...options, ...extra });
  const emotions = () => frames.filter(({ type }) => type === 'llm').map(({ emotion }) => emotion);
  t.after(() => cancelPhotoPose(device));
  return { device, frames, lines, captions, pending, run, start, emotions, options };
}

test('voice blow consumes only its device generation; real TTS stop and late rearm preserve both scenes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const a = harness(t, 'a', { real: true }), b = harness(t, 'b');
  await a.run('今天是小满的生日');
  assert.equal(b.pending(), false);
  assert.ok(a.lines[0].preserveEmotion);
  assert.match(a.lines[0].text, /小满.*吹/);
  assert.equal(a.frames.at(-1).state, 'stop');
  t.mock.timers.tick(200);
  assert.equal(a.emotions().at(-1), lit);
  await b.run('生日模式');
  t.mock.timers.tick(8000);
  await a.run('呼');
  assert.equal(a.pending(), false);
  assert.equal(b.pending(), true);
  assert.match(a.lines[1].text, /小满.*生日快乐/);
  assert.equal(a.lines[1].preserveEmotion, true);
  t.mock.timers.tick(200);
  t.mock.timers.tick(1000);
  assert.equal(consumePhotoPoseListenRearm(a.device, 'auto'), true);
  t.mock.timers.tick(4999);
  assert.equal(a.emotions().at(-1), party);
  assert.ok(!a.emotions().includes('neutral'));
  t.mock.timers.tick(1);
  assert.equal(a.emotions().at(-1), 'neutral');
  assert.equal(a.lines.length, 2);
});

test('automatic blow at 12s holds 6s; replacement and injected timing cannot revive old wishes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t, 'timer');
  await h.run('妹妹今天过生日');
  t.mock.timers.tick(11999);
  assert.deepEqual(h.emotions(), [lit]);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(h.emotions(), [lit, party]);
  assert.match(h.lines[1].text, /妹妹.*生日快乐/);
  t.mock.timers.tick(5999);
  assert.equal(h.emotions().at(-1), party);
  t.mock.timers.tick(1);
  assert.equal(h.emotions().at(-1), 'neutral');
  await h.start({ autoBlowMs: 50 });
  t.mock.timers.tick(40);
  await h.start({ autoBlowMs: 100, celebrateHoldMs: 25 });
  t.mock.timers.tick(99);
  assert.ok(h.pending());
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(h.emotions().at(-1), party);
  t.mock.timers.tick(25);
  assert.equal(h.emotions().at(-1), 'neutral');
  assert.equal(h.lines.length, 5);
});

test('legacy and unnegotiated devices get happy, screen bubbles and stage captions in both phases', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const supportedEmotions of [null, [], new Set(['curious'])]) {
    const h = harness(t, 'legacy', { supportedEmotions });
    for (const [phrase, expected] of [['祝小满生日快乐', /吹/], ['吹', /生日快乐/]]) {
      await h.run(phrase);
      assert.equal(h.emotions().at(-1), 'happy');
      assert.match(h.frames.at(-1).text, expected);
      assert.equal(h.captions.at(-1).emotion, 'happy');
      assert.match(h.captions.at(-1).text, expected);
    }
    t.mock.timers.tick(6000);
    assert.equal(h.frames.at(-2).text.trim(), '');
    assert.equal(h.emotions().at(-1), 'neutral');
  }
});

test('cancel, abort and disconnect remove the current generation, even during the celebration', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const reason of ['取消', '退出生日模式', '不玩了', 'abort', 'disconnect']) {
    for (const blowing of [false, true]) {
      if (blowing && !['abort', 'disconnect'].includes(reason)) continue;
      const h = harness(t, 'cancel');
      const turn = new AbortController();
      await h.start({ signal: turn.signal });
      if (blowing) await h.run('吹', { signal: turn.signal });
      if (reason === 'abort') turn.abort();
      else if (reason === 'disconnect') { h.device.conn.readyState = 'closed'; cancelPhotoPose(h.device); }
      else await h.run(reason);
      assert.equal(h.pending(), false);
      assert.equal(hasActivePhotoPose(h.device), false);
      if (reason !== 'disconnect') assert.equal(h.emotions().at(-1), 'neutral');
      const count = h.frames.length;
      t.mock.timers.tick(20000);
      assert.equal(h.frames.length, count);
    }
  }
});

test('a touch during guide playback takes ownership once and cannot be undone by the old guide', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t, 'touch');
  const turn = h.device.activeTurnAbort = new AbortController();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const guide = h.start({
    signal: turn.signal,
    speakToDevice: (d, text, opts) => speakToDevice(d, text, {
      ...opts, ttsStartSubtitleDelayMs: 0,
      speechProvider: { configured: true, synthesize: async () => { entered.resolve(); await release.promise; return { audio: null }; } },
    }),
  });
  await entered.promise;
  const tap = () => handleBirthdayNotification(h.device, { method: 'notifications/stackchan/birthday_blow' }, h.options);
  assert.equal(tap(), true);
  assert.equal(tap(), false);
  assert.equal(turn.signal.aborted, true);
  release.resolve();
  await guide;
  await setImmediate();
  assert.deepEqual(h.emotions(), [lit, party]);
  assert.equal(h.lines.length, 1);
  t.mock.timers.tick(20000);
  assert.deepEqual(h.emotions(), [lit, party, 'neutral']);
});

test('abort also revokes the automatic celebration and its delayed restore', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t, 'auto-abort');
  const turn = new AbortController();
  await h.start({ signal: turn.signal, autoBlowMs: 10 });
  t.mock.timers.tick(10);
  await setImmediate();
  assert.equal(h.emotions().at(-1), party);
  turn.abort();
  assert.equal(h.emotions().at(-1), 'neutral');
  assert.equal(hasActivePhotoPose(h.device), false);
  t.mock.timers.tick(6000);
  assert.deepEqual(h.emotions(), [lit, party, 'neutral']);
});

test('music preempts the birthday before its first packet and suppresses the timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t, 'music');
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough();
  child.kill = () => { child.stdin.destroy(); child.stdout.destroy(); child.emit('close', 0); };
  h.device.audioFormat = 'opus';
  h.device.conn.sendBinary = () => h.frames.push({ type: 'audio' });
  const musicDir = mkdtempSync(join(tmpdir(), 'birthday-track-'));
  t.after(() => rmSync(musicDir, { recursive: true, force: true }));
  writeFileSync(join(musicDir, 'test.mp3'), 'test');
  const player = createMusicPlayer({ musicDir, prefsFile: null, getTargetDevice: () => h.device, pacing: false, spawnImpl: () => child });
  t.after(() => player.stop());
  await h.start();
  assert.equal((await player.play({ track: 'test.mp3' })).ok, true);
  child.stdout.write(packOpusPacketsToOgg([Buffer.from([0x78, 0xaa])], { frameDurationMs: 60 }));
  await setImmediate();
  const neutral = h.frames.findIndex(({ emotion }) => emotion === 'neutral');
  assert.ok(neutral > 0 && neutral < h.frames.findIndex(({ type }) => type === 'audio'));
  assert.equal(h.pending(), false);
  t.mock.timers.tick(20000);
  assert.equal(h.lines.length, 1);
});

test('gateway routes voice and MCP blows once, and releases unrelated turns to the agent', async (t) => {
  const frames = [], prompts = [];
  const gateway = createStackChanGateway({
    env: {}, host: '127.0.0.1', port: 0, defaultSessionId: 'birthday', sessionStateFile: '',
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
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws?deviceId=cake-ws`);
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
  const emotions = [...Array.from({ length: 32 }, (_, i) => `other_${i}`), lit, party];
  send({ type: 'mcp', payload: { result: { capabilities: { emotions } } } });
  const turn = (text) => send({ type: 'listen', state: 'stop', text });
  const touch = () => send({ type: 'mcp', payload: { jsonrpc: '2.0', method: 'notifications/stackchan/birthday_blow' } });
  const starts = () => frames.filter(({ state }) => state === 'start').length;
  const show = async (emotion) => {
    const index = frames.length;
    await waitFor(() => frames.slice(index).some(({ state }) => state === 'stop') && frames.at(-1)?.emotion === emotion);
  };
  for (const input of ['voice', 'touch', 'chat']) {
    turn('今天是小满的生日');
    await show(lit);
    const before = starts();
    if (input === 'chat') {
      turn('给我讲一讲夜里天上的星星为什么会眨眼睛');
      await waitFor(() => prompts.length === 1);
      touch();
      turn('吹');
      await waitFor(() => prompts.length === 2);
      assert.match(prompts[1], /吹/);
      break;
    }
    if (input === 'voice') { send({ type: 'listen', state: 'start', mode: 'manual' }); turn('吹'); }
    else { touch(); touch(); }
    await show(party);
    assert.equal(starts(), before + 1);
    assert.deepEqual(prompts, []);
  }
});

test('continuation merge and carried-chunk auto-listen preserve birthday_cake_lit and pendingBirthdayBlow', async (t) => {
  const h = harness(t, 'cont-cake');
  h.device.audioFrameDurationMs = 60;
  h.device.audioSampleRate = 16000;
  h.device.audioChannels = 1;
  h.device.audioFormat = 'pcm';
  const uplink = createUplinkListenController({
    audioFrontend: { createHighpassState: () => ({}), createVadSession: () => null },
    streamingAsr: { enabled: false, isAvailable: () => false },
    captureCameraOnListen: false,
    supportsStackChanFrames: () => false,
    getHardwareCtrl: () => h.options.hardwareCtrl,
    stage: h.options.stage,
    sessionRouter: { getActiveSession: () => 'birthday' },
    lastDiagnostics: {},
    onVadSpeechEnd: () => {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  t.after(() => uplink.stopDeviceVad(h.device));

  await h.start({ autoBlowMs: 12000 });
  assert.equal(h.pending(), true);
  const beforeCount = h.emotions().length;

  const chunk = Buffer.alloc(1920);
  const resumed = uplink.resumeContinuationListening(h.device, {
    prefixText: '吹',
    priorRawChunks: [chunk],
    priorAudioMs: 60,
    carriedChunks: [chunk],
  });
  assert.equal(resumed, true);
  assert.equal(h.pending(), true);
  assert.deepEqual(h.emotions().slice(beforeCount), []);

  uplink.stopDeviceVad(h.device);
  h.device.listening = false;
  uplink.resumeAutoListening(h.device, { carriedChunks: [chunk] });
  assert.equal(h.pending(), true);
  assert.deepEqual(h.emotions().slice(beforeCount), []);

  uplink.stopDeviceVad(h.device);
  h.device.listening = false;
  cancelPhotoPose(h.device);
  uplink.resumeAutoListening(h.device, { carriedChunks: [chunk] });
  assert.equal(h.emotions().at(-1), 'curious');
});

test('release bundle contains birthday command implementation', () => {
  const { files } = JSON.parse(gunzipSync(buildGatewayBundle().buffer));
  assert.match(files['src/voiceCommands.mjs'], /from '\.\/birthdayMode\.mjs'/);
  assert.match(files['src/birthdayMode.mjs'], /executeBirthdayCommand/);
});
