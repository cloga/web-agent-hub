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
import { buildBackgroundAnnouncement } from '../src/backgroundTurnWatcher.mjs';
import { createHardwareController, speakToDevice } from '../src/deviceSpeaker.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createMusicPlayer } from '../src/musicPlayer.mjs';
import { cancelPhotoPose, consumePhotoPoseListenRearm, hasActivePhotoPose } from '../src/photoPose.mjs';
import { runStreamingTurnReply } from '../src/streamingSpeaker.mjs';
import { analyzeStumpedReply, clearRiddleMode, getRiddlePromptHint } from '../src/stumpedReaction.mjs';
import { executeLayer1VoiceCommand, getVoiceCommandCatalog, parseLayer1VoiceCommand } from '../src/voiceCommands.mjs';

test('only explicit markers and first-person concessions trigger; faults veto even marked answers', () => {
  assert.deepEqual(analyzeStumpedReply(' [STUMPED] 哎呀，[stumped]请揭晓！ [STUMPED] '), { text: '哎呀，请揭晓！', stumped: true });
  for (const phrase of ['难住我了', '考倒我了', '被你难住了', '这题我真答不上来', '实在猜不出来', '我投降啦', '呜哇，这题真的难住我了！']) {
    assert.ok(analyzeStumpedReply(phrase).stumped, phrase);
  }
  for (const reason of ['未配置', '请求超时', '无权限', '暂时无法', '获取失败', '需要审批', '网络错误', '工具调用失败', '连接异常']) {
    const text = `我投降啦！${reason}。`;
    assert.deepEqual(analyzeStumpedReply(`[STUMPED]${text}`), { text, stumped: false });
  }
  for (const other of ['这题难不倒我！', '没难住我了', '小明说“我投降啦”', '你被难住了吗？', '“难住我了”是什么意思', '我不知道。', '答案是影子。']) {
    assert.equal(analyzeStumpedReply(other).stumped, false, other);
  }
  assert.doesNotMatch(buildBackgroundAnnouncement('[STUMPED] 请揭晓！'), /STUMPED|\[|\]/);
});

test('short quiz and demo commands do not steal full questions', () => {
  for (const text of ['考你一个脑筋急转弯', '我考你个脑筋急转弯', '考你个脑筋急转弯', '出个脑筋急转弯', '玩脑筋急转弯', '小智，考考你！']) {
    assert.equal(parseLayer1VoiceCommand(text).action, 'start', text);
  }
  for (const text of ['退出脑筋急转弯', '不考了']) assert.equal(parseLayer1VoiceCommand(text).action, 'stop');
  for (const text of ['做个被难住的表情', '被难住了', '难住你了', '考倒你了']) assert.equal(parseLayer1VoiceCommand(text).action, 'demo');
  for (const text of ['考考你，什么东西越洗越脏？', '被难住了怎么办', '考倒你了吗', `考考你${'啊'.repeat(14)}`]) {
    assert.notEqual(parseLayer1VoiceCommand(text).command, 'stumped');
  }
  assert.ok(getVoiceCommandCatalog().layer1.some(({ id }) => id === 'stumped'));
});

function harness(t, id, supportedEmotions = new Set(['stumped_dizzy'])) {
  const frames = [], subtitles = [], speech = [], synth = [];
  const device = { id, mode: 'auto', supportedEmotions, conn: {
    readyState: 'open', sendJson(msg) { frames.push(msg); return true; },
  } };
  const hardwareCtrl = createHardwareController();
  const options = {
    device, hardwareCtrl, stage: { updateSubtitle: (msg) => subtitles.push(msg) },
    speechProvider: { configured: true, async synthesize(text) { synth.push(text); return { audio: null }; } },
    sessionRouter: { getActiveSession: () => 'test' }, downlinkPacing: false,
    speakToDevice(d, text, opts) {
      speech.push({ text, ...opts });
      return speakToDevice(d, text, { ...opts, hardwareCtrl, ttsStartSubtitleDelayMs: 0 });
    },
  };
  const command = (text, signal) => executeLayer1VoiceCommand(parseLayer1VoiceCommand(text), { ...options, signal });
  const reply = (content, deltas = [], signal) => runStreamingTurnReply({
    ...options, signal, hubClient: {
      subscribeTurnDeltas(_session, _turn, { onDelta }) {
        for (const delta of deltas) onDelta({ delta });
      },
      waitForTurnReply: async () => ({ status: 'completed', content }),
    },
  });
  t.after(() => { clearRiddleMode(device); cancelPhotoPose(device); });
  return { device, hardwareCtrl, frames, subtitles, speech, synth, command, reply };
}

test('mode is local, times out three minutes from the latest start, and an old disconnect cannot clear a reconnect', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const a = harness(t, 'a'), b = harness(t, 'b');
  await a.command('考考你');
  assert.match(getRiddlePromptHint('a'), /脑筋急转弯.*\[STUMPED\].*难住我了/);
  assert.equal(getRiddlePromptHint('b'), '');
  t.mock.timers.tick(30_000);
  await a.command('玩脑筋急转弯');
  t.mock.timers.tick(179_999);
  assert.ok(getRiddlePromptHint('a'));
  t.mock.timers.tick(1);
  assert.equal(getRiddlePromptHint('a'), '');
  await b.command('考考你');
  const newer = harness(t, 'b');
  await newer.command('考考你');
  clearRiddleMode(b.device);
  assert.ok(getRiddlePromptHint('b'));
  await newer.command('不考了');
  assert.equal(getRiddlePromptHint('b'), '');
});

test('demo repaints after TTS and on late auto-listen, without extending five seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t, 'demo');
  await h.command('做个被难住的表情');
  assert.deepEqual(h.speech.map(({ text }) => text), ['呜哇，这题真的难住我了！']);
  assert.equal(h.speech[0].preserveEmotion, true);
  assert.equal(h.frames.find((m) => m.emotion)?.emotion, 'stumped_dizzy');
  assert.equal(h.frames.at(-1).state, 'stop');
  t.mock.timers.tick(200);
  assert.equal(h.frames.at(-1).emotion, 'stumped_dizzy');
  t.mock.timers.tick(1000);
  h.device.listening = true;
  assert.ok(consumePhotoPoseListenRearm(h.device, 'auto'));
  t.mock.timers.tick(3999);
  assert.ok(hasActivePhotoPose(h.device));
  t.mock.timers.tick(1);
  assert.equal(h.frames.at(-1).emotion, 'curious');
  assert.equal(hasActivePhotoPose(h.device), false);
});

test('streaming removes split markers before synthesis, captions and replay, even when the last delta ends mid-marker', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t, 'stream');
  const result = await h.reply('[STUMPED]这题好难！[STUMPED]请揭晓。', ['[STU', 'MPED]这题好难！[ST']);
  assert.equal(result.metrics.streamed, true);
  assert.equal(result.reply.content, '这题好难！请揭晓。');
  assert.equal(result.spokenText, result.reply.content);
  assert.equal(h.subtitles[0].emotion, 'stumped_dizzy');
  assert.equal(h.synth.join(''), '这题好难！请揭晓。');
  assert.equal(h.speech.length, 0, 'no replay of a streamed answer');
  for (const { text } of [...h.frames, ...h.subtitles]) assert.doesNotMatch(text ?? '', /\[|\]|STUMPED/);
  assert.equal(h.frames.at(-1).state, 'stop');
  assert.ok(consumePhotoPoseListenRearm(h.device, 'auto'));
  assert.equal(h.frames.at(-1).emotion, 'stumped_dizzy');
  t.mock.timers.tick(5000);
  assert.equal(h.frames.at(-1).emotion, 'neutral');
});

test('a late fault, silent directive and a normal answer never trigger the reaction', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t, 'errors');
  await h.reply('[STUMPED]难住我了！工具获取失败。', ['[STUMPED]难住我了！', '工具获取失败。']);
  assert.equal((await h.reply('[STUMPED][SILENT]')).silent, true);
  await h.reply('答案是水。');
  t.mock.timers.tick(5500);
  assert.deepEqual(h.speech.map(({ text }) => text), ['答案是水。']);
  assert.equal(h.subtitles.length, 2);
  assert.doesNotMatch(JSON.stringify([h.frames, h.synth, h.subtitles]), /STUMPED|stumped_dizzy/);
});

test('non-streamed concessions and marker-only answers use the legacy bubble and restore without residue', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const capabilities of [null, [], new Set(['thinking'])]) {
    const h = harness(t, 'legacy', capabilities);
    for (const text of ['这题我真答不上来。', '[STUMPED]', '[STUMPED] 请给我提示！']) {
      await h.reply(text);
      assert.equal(h.speech.at(-1).emotion, 'doubtful');
      assert.ok(h.speech.at(-1).text);
      assert.doesNotMatch(h.speech.at(-1).text, /STUMPED|\[|\]/);
      assert.equal(h.subtitles.at(-1).text, h.speech.at(-1).text);
      t.mock.timers.tick(200);
      assert.equal(h.frames.at(-1).text, '😵‍💫👓 难住我了…');
      t.mock.timers.tick(5000);
      assert.equal(h.frames.at(-2).text.trim(), '');
      assert.equal(h.frames.at(-1).emotion, 'neutral');
    }
  }
});

test('new turn, abort and superseding generations revoke only their own display', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const a = harness(t, 'one'), b = harness(t, 'two');
  await a.command('被难住了');
  await b.command('难住你了');
  t.mock.timers.tick(200);
  t.mock.timers.tick(2800);
  const controller = new AbortController();
  await a.reply('我投降啦！', ['我投降啦！'], controller.signal);
  t.mock.timers.tick(2200);
  assert.ok(hasActivePhotoPose(a.device));
  assert.equal(b.frames.at(-1).emotion, 'neutral');
  controller.abort();
  assert.equal(a.frames.at(-1).emotion, 'neutral');
  await a.reply('考倒我了！');
  a.hardwareCtrl.setFeedbackState(a.device, 'thinking');
  assert.equal(hasActivePhotoPose(a.device), false);
  const count = a.frames.length;
  t.mock.timers.tick(6000);
  assert.equal(a.frames.length, count);
});

test('music revokes the pending post-stream redraw before its first audio packet', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t, 'music');
  const musicDir = mkdtempSync(join(tmpdir(), 'stumped-track-'));
  t.after(() => rmSync(musicDir, { recursive: true, force: true }));
  writeFileSync(join(musicDir, 'test.mp3'), 'test');
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough();
  child.kill = () => { child.stdin.destroy(); child.stdout.destroy(); child.emit('close', 0); };
  h.device.audioFormat = 'opus';
  h.device.conn.sendBinary = () => h.frames.push({ type: 'audio' });
  const player = createMusicPlayer({ musicDir, prefsFile: null, getTargetDevice: () => h.device, pacing: false, spawnImpl: () => child });
  t.after(() => player.stop());
  await h.reply('难住我了！', ['难住我了！']);
  assert.ok(hasActivePhotoPose(h.device));
  assert.ok((await player.play({ track: 'test.mp3' })).ok);
  child.stdout.write(packOpusPacketsToOgg([Buffer.from([0x78, 0xaa])], { frameDurationMs: 60 }));
  await setImmediate();
  const cleared = h.frames.findIndex((m) => m.emotion === 'neutral');
  assert.ok(cleared >= 0 && cleared < h.frames.findIndex((m) => m.type === 'audio'));
  const count = h.frames.length;
  t.mock.timers.tick(6000);
  assert.equal(h.frames.length, count);
});

test('WebSocket quiz prompts the existing turn once, exits locally, and clears state on disconnect', async (t) => {
  const frames = [], prompts = [], spoken = [];
  const gateway = createStackChanGateway({
    env: {}, host: '127.0.0.1', port: 0, defaultSessionId: 'riddles', sessionStateFile: '',
    streamingAsr: false, lanPresenceProbe: false, onnxVoiceprint: false, downlinkPacing: false,
    captureCameraOnListen: false, thinkingCue: false, asrTelemetryFile: 'off', asrDebugCapture: false,
    speechProvider: {
      configured: true, getProvider: () => 'azure', getTtsProvider: () => 'azure',
      synthesize: async (text) => { spoken.push(text); return { audio: null }; },
    },
    hubClient: {
      configured: true,
      async sendTurn(_id, { prompt }) { prompts.push(prompt); return { turnId: 'quiz' }; },
      waitForTurnReply: async () => ({ status: 'completed', content: prompts.length === 1 ? '[STUMPED] 请揭晓！' : '四。' }),
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  const address = await gateway.start();
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws?deviceId=quiz-ws`);
  t.after(async () => { ws.close(); await gateway.stop(); });
  await once(ws, 'open');
  ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') frames.push(JSON.parse(data)); });
  const send = (msg) => ws.send(JSON.stringify(msg));
  const waitFor = async (predicate) => {
    for (let i = 0; i < 400; i++) {
      if (predicate()) return;
      await delay(10);
    }
    assert.fail(JSON.stringify({ frames: frames.slice(-5), prompts }));
  };
  send({ type: 'hello', version: 2, features: { mcp: true } });
  await waitFor(() => frames.some(({ type }) => type === 'hello'));
  const emotions = [...Array.from({ length: 32 }, (_, i) => `pose_${i}`), 'stumped_dizzy'];
  send({ type: 'mcp', payload: { result: { capabilities: { emotions } } } });
  const turn = async (text) => {
    const stops = () => frames.filter((m) => m.state === 'stop').length;
    const before = stops();
    send({ type: 'listen', state: 'stop', text });
    await waitFor(() => stops() > before);
  };
  await turn('考你一个脑筋急转弯');
  await turn('我自己编的谜语，什么东西能把大海装进口袋里？');
  await waitFor(() => frames.at(-1)?.emotion === 'stumped_dizzy');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /脑筋急转弯.*\[STUMPED\].*难住我了/);
  assert.doesNotMatch(JSON.stringify([frames, spoken]), /STUMPED/);
  await turn('退出脑筋急转弯');
  await turn('请告诉我二加二等于多少');
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[1], /STUMPED/);
  await turn('考考你');
  await turn('考倒你了');
  assert.ok(getRiddlePromptHint('quiz-ws'));
  ws.close();
  await waitFor(() => !getRiddlePromptHint('quiz-ws'));
  assert.equal(prompts.length, 2);
});

test('the release contains the reaction and all three gateway imports', () => {
  const { files } = JSON.parse(gunzipSync(buildGatewayBundle().buffer));
  assert.match(files['src/stumpedReaction.mjs'], /export function analyzeStumpedReply/);
  for (const module of ['gatewayAsrTurn', 'voiceCommands', 'streamingSpeaker']) {
    assert.match(files[`src/${module}.mjs`], /from '\.\/stumpedReaction\.mjs'/);
  }
});
