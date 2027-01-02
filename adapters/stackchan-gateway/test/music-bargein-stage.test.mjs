import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createAudioFocusManager } from '../src/audioFocus.mjs';
import { createAudioFrontend } from '../src/audioFrontend.mjs';
import { speakToDevice } from '../src/deviceSpeaker.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createMusicPlayer } from '../src/musicPlayer.mjs';
import { createStageHub } from '../src/stageHub.mjs';
import { renderStageCss, renderStageJs } from '../src/stagePage.mjs';
import { formatMusicScreenBanner, resolveMusicSourceLabel } from '../src/stageMusicFragment.mjs';
import { createListenModeController } from '../src/turnTrace.mjs';
import { executeLayer1VoiceCommand, parseLayer1VoiceCommand } from '../src/voiceCommands.mjs';

function buildMinimalOggOpusPage(packetPayload = Buffer.from([0xf8, 0xff, 0xfe, 0x01])) {
  const segCount = 1;
  const header = Buffer.alloc(27 + segCount);
  header.write('OggS', 0, 'ascii');
  header[4] = 0; // version
  header[5] = 0x02; // BOS
  header[26] = segCount;
  header[27] = packetPayload.length;
  return Buffer.concat([header, packetPayload]);
}

function createFakeOggSpawn({ keepOpen = true } = {}) {
  const children = [];
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      if (child.killed) return;
      child.killed = true;
      child.stdout.end();
      child.emit('close', 0, 'SIGTERM');
    };
    children.push(child);
    setImmediate(() => {
      // Emit OpusHead, OpusTags, and one audio packet
      const head = buildMinimalOggOpusPage(Buffer.from('OpusHead01234567890', 'ascii'));
      const tags = buildMinimalOggOpusPage(Buffer.from('OpusTags01234567', 'ascii'));
      const pkt = buildMinimalOggOpusPage(Buffer.from([0xf8, 0x11, 0x22, 0x33, 0x44]));
      child.stdout.write(Buffer.concat([head, tags, pkt]));
      if (!keepOpen) child.stdout.end();
    });
    return child;
  };
  return { spawnImpl, children };
}

async function localTracks(t) {
  const dir = await mkdtemp(join(tmpdir(), 'music-barge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['a.mp3', 'b.mp3']) await writeFile(join(dir, name), 'ID3');
  return dir;
}

async function until(condition, label) {
  for (let i = 0; i < 300; i++) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail(`Timed out: ${label}`);
}

test('late speakToDevice completion and replaced music attempts cannot disarm the new track', async (t) => {
  const events = [], commands = [];
  const device = {
    id: 'speaker', audioFormat: 'opus', onReplyPlayback: (started) => events.push(started),
    conn: { readyState: 'open', sendJson: (msg) => commands.push(msg), sendBinary() {} },
  };
  const { spawnImpl } = createFakeOggSpawn();
  const player = createMusicPlayer({ prefsFile: null, musicDir: await localTracks(t), getTargetDevice: () => device, pacing: false, spawnImpl });
  t.after(() => player.stop());
  const encoding = Promise.withResolvers(), entered = Promise.withResolvers();
  const speech = speakToDevice(device, '正在播放', {
    downlinkPacing: false, ttsStartSubtitleDelayMs: 0, audio: Buffer.from('ID3\x03reply'),
    audioCodec: { encodeAudioToOpus() { entered.resolve(); return encoding.promise; } },
  });
  await entered.promise;
  await player.play({ index: 0 });
  await until(() => player.getStatus().packetsSent === 1, 'first track');
  encoding.resolve([Buffer.from([0xf8, 0x11])]);
  await speech;
  assert.deepEqual(events, [true, true]);
  assert.equal(commands.some((m) => m.type === 'tts' && m.state === 'stop'), false);
  await player.next();
  await player.prev();
  await until(() => player.getStatus().packetsSent >= 2, 'replacement');
  assert.equal(events.at(-1), true);
  assert.equal(player.getStatus().trackIndex, 0);
});

async function gatewayFixture(t, overrides = {}) {
  const { spawnImpl, children } = createFakeOggSpawn();
  const audioFrontend = createAudioFrontend({ denoiseEnabled: false, sileroVadEnabled: false, highpassHz: 0 });
  audioFrontend.createVadSession = () => ({ acceptPcm16: (pcm) => ({ isSpeech: pcm[0] !== 0 }) });
  const gateway = createStackChanGateway({
    musicPrefsFile: null,
    host: '127.0.0.1', port: 0, defaultSessionId: 'barge', musicDir: await localTracks(t), musicSpawnImpl: spawnImpl,
    downlinkPacing: false, lanPresenceProbe: false, captureCameraOnListen: false, streamingAsr: false,
    thinkingCue: false, toolCue: false, audioFrontend, logger: {},
    vad: { windowFrames: 2, minSpeechFrames: 2, silenceDurationMs: 180, inactivityTimeoutMs: 250 },
    ...overrides,
  });
  const { port } = await gateway.start();
  const sockets = [];
  t.after(async () => {
    for (const socket of sockets) socket.close();
    await gateway.stop();
  });
  const connect = async (aec = true) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?deviceId=player`);
    sockets.push(ws);
    await once(ws, 'open');
    const send = (msg) => ws.send(JSON.stringify(msg));
    const messages = [];
    ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') messages.push(JSON.parse(data)); });
    send({ type: 'hello', version: 1, features: { stackchan_barge_in: aec }, audio_params: { format: 'pcm', frame_duration: 60 } });
    await until(() => messages.some((m) => m.type === 'hello'), 'hello');
    return { ws, send, messages, listen: (mode) => send({ type: 'listen', state: 'start', mode }) };
  };
  return { connect, gateway, children, status: () => gateway.getStatus().connectedDevices[0] };
}

test('active expiry defers timer and lazy transitions while a dialog owns the device', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const expired = [];
  let busy = true;
  const mode = createListenModeController({ isBusy: (id) => busy && id === 'dialog', onActiveExpire: (id) => expired.push(id) });
  mode.enterActive('dialog');
  mode.enterActive('idle');
  t.mock.timers.tick(26_000);
  assert.deepEqual(expired, ['idle']);
  assert.equal(mode.getState('dialog').mode, 'active');
  busy = false;
  mode.enterActive('dialog');
  t.mock.timers.tick(25_000);
  assert.equal(mode.getState('dialog').mode, 'ambient');
  assert.deepEqual(expired, ['idle', 'dialog']);
});

test('a verified wake carries a single-character confirmation through late playback cleanup', async (t) => {
  const traces = [], stops = [], prompts = [];
  const confirmation = String.fromCodePoint(0x8981);
  const first = 'Synthetic response segment alpha。';
  const response = `${first}Synthetic response segment beta。`;
  const pending = Promise.withResolvers();
  const listenMode = createListenModeController();
  const { connect, status } = await gatewayFixture(t, {
    listenMode, voicePromptHint: false, turnTrace: { record: (entry) => traces.push(entry) },
    streamingAsrManager: {
      isAvailable: () => true,
      startSession: (_, { onPartial }) => ({
        pushChunk() { onPartial('StackChan'); }, abort() {},
        finish: async () => ({ ok: true, text: confirmation }),
      }),
    },
    hubClient: {
      sendTurn(_sid, { prompt }) { prompts.push(prompt); return { turnId: `turn-${prompts.length}` }; },
      waitForTurnReply: async (_sid, id) => ({ status: 'completed', content: id === 'turn-1' ? response : 'Result。', message: { toolCallCount: 2 } }),
      stopTurn: async (_sid, opts) => { stops.push(opts); },
    },
    speechProvider: {
      configured: true, transcribe: async () => ({ text: confirmation }),
      synthesize: async (text) => text.includes('beta') ? pending.promise : { audio: Buffer.from('ID3\x03test') },
    },
  });
  t.after(() => pending.resolve({}));
  const { ws, messages, send, listen } = await connect();
  listen('auto');
  send({ type: 'listen', state: 'stop', text: 'INITIAL_REQUEST' });
  await until(() => messages.some((m) => m.state === 'sentence_start'), 'initial playback');
  assert.equal(listenMode.getState('player').mode, 'ambient');
  for (let i = 0; i < 6; i++) ws.send(Buffer.alloc(1920, 5));
  await until(() => messages.some((m) => m.interrupt) && status().listening, 'capture handoff');
  assert.equal(listenMode.getState('player').mode, 'active');
  listen('auto');
  for (let i = 0; i < 6; i++) ws.send(Buffer.alloc(1920));
  await until(() => prompts.length === 2, 'fresh dispatch before old synthesis settles');
  pending.resolve({});
  await until(() => traces.length === 2, 'independent traces');
  assert.deepEqual(prompts, ['INITIAL_REQUEST', confirmation]);
  assert.deepEqual(stops, [{ turnId: 'turn-1', reason: 'voice_barge_in' }]);
  const prior = traces.find((entry) => entry.turnId === 'turn-1');
  assert.equal(prior.decisionReason, 'voice_barge_in');
  assert.deepEqual(prior.agent, { dispatched: true, reply: response, spoken: first, toolCalls: 2 });
  const next = traces.find((entry) => entry.turnId === 'turn-2');
  assert.equal(next.audio.bargeIn.kind, 'tts');
  assert.equal(next.decision, 'replied');
});

test('reconnect during external playback syncs mode without stealing focus; wake abort hands off to dialog', async (t) => {
  const { gateway, connect, status } = await gatewayFixture(t);
  const old = await connect();
  const { ws, listen, send } = await connect();
  await gateway.musicControl({ action: 'play' });
  await until(() => status().downlinkPackets === 1, 'music');
  old.ws.close();
  await until(() => gateway.getStatus().telemetry.disconnects === 1, 'superseded connection closed');
  assert.equal(gateway.getMusicStatus().state, 'playing');
  for (const mode of ['realtime', 'auto']) {
    listen(mode);
    await until(() => status().mode === mode, mode);
    assert.equal(status().listening, false);
  }
  ws.send(Buffer.alloc(1920, 5)); // A single auto-mode frame is not a confirmed interruption.
  send({ type: 'abort', reason: 'wake_word_detected' });
  listen('manual');
  await until(() => status().listening, 'manual handoff');
  assert.equal(gateway.getMusicStatus().state, 'paused_by_focus');
  send({ type: 'listen', state: 'stop' });
  await until(() => status().downlinkPackets === 2, 'resume after empty manual turn');
  send({ type: 'abort' });
  await until(() => gateway.getMusicStatus().state === 'paused', 'explicit abort');
});

test('Layer 1 accepts direct stops but restricts fragmentary ASR stops to active content', () => {
  for (const text of ['不要播了', '别播了', '不要再播了', '别再播了', '别放了', '不要放了', '别唱了', '不要唱了',
    '停掉音乐', '把音乐停了', '把歌停了', '把音乐关了', '关音乐', '停播', '停止唱歌', '不要播放了', '小智不要播了']) {
    assert.equal(parseLayer1VoiceCommand(text).action, 'stop', text);
  }
  for (const text of ['停下来不要播了', '以前下来不要播了。', '先停下', '停下吧', '别放歌了']) {
    assert.equal(parseLayer1VoiceCommand(text).matched, false, text);
    assert.equal(parseLayer1VoiceCommand(text, { musicActive: true }).action, 'stop', text);
  }
  for (const text of ['他说不要播了', '这首歌叫什么', '不要停下来', '先停下来想一想']) {
    assert.equal(parseLayer1VoiceCommand(text, { musicActive: true }).matched, false, text);
  }
});

test('stop speaking latches background CONTENT before a slow transport can yield to dialog release', async () => {
  const audioFocus = createAudioFocusManager();
  let resumed = 0;
  audioFocus.acquire('content', { owner: 'music', onResume: () => resumed++ });
  const dialog = audioFocus.acquire('dialog');
  const transport = Promise.withResolvers(), actions = [];
  const musicOutput = {
    getStatus: () => ({ state: 'paused_by_focus' }),
    control: ({ action }) => { actions.push(action); return transport.promise; },
  };
  const cmd = parseLayer1VoiceCommand('stop');
  const done = executeLayer1VoiceCommand(cmd, { audioFocus, musicOutput, setIdle() {} });
  dialog.release();
  assert.equal(audioFocus.getState().content.userPaused, true);
  assert.equal(resumed, 0);
  transport.resolve({ ok: true });
  assert.equal(await done, true);
  assert.deepEqual(actions, ['pause']);
});

test('spurious passive acknowledgement is spoken without the tag; only a request locks listening', async (t) => {
  const listenMode = createListenModeController(), traces = [], spoken = [];
  const answer = '音量已经调到 100，应该能听见了。';
  const replies = [`[PASSIVE] ${answer}`, '[PASSIVE]', '[PASSIVE] 好。', '能听到。'];
  const { connect } = await gatewayFixture(t, {
    listenMode, turnTrace: { record: (entry) => traces.push(entry) },
    hubClient: {
      sendTurn: async () => ({ turnId: `t-${traces.length}` }),
      waitForTurnReply: async () => ({ status: 'completed', content: replies.shift() }),
    },
    speechProvider: { configured: true, synthesize: async (text) => { spoken.push(text); return { audio: Buffer.from('ID3\x03ok') }; } },
  });
  const { send } = await connect();
  const ask = async (text, mode, reason) => {
    const n = traces.length;
    send({ type: 'listen', state: 'stop', text });
    await until(() => traces.length > n, text);
    assert.equal(traces[n].decisionReason, reason);
    assert.equal(listenMode.getState('player').mode, mode);
  };
  await ask('我这你学会了吗？', 'active', 'passive_directive_ignored');
  assert.equal(traces[0].agent.spoken, answer);
  assert.doesNotMatch(spoken.join(''), /PASSIVE/);
  assert.match(spoken.join(''), /音量已经调到/);
  await ask('有什么安静的歌推荐吗？', 'active', 'passive_directive_ignored');
  await ask('请你先别打扰我了。', 'passive', 'passive_ack');
  await ask('能听到我说话吗？', 'passive', 'passive_listen_mode');
  await ask('小智，你能听到我说话吗？', 'active', 'ok');
});

test('passive controls preempt auto-mode music through AEC and never rebound on dialog release', async (t) => {
  const listenMode = createListenModeController(), traces = [];
  let transcript, rollovers = 0;
  const { gateway, connect, status, children } = await gatewayFixture(t, {
    listenMode, turnTrace: { record: (entry) => traces.push(entry) },
    hubClient: { async rolloverSession() { rollovers++; return { sessionId: 'next' }; } },
    speechProvider: {
      configured: true, transcribe: async () => ({ text: transcript }),
      synthesize: async () => ({ audio: Buffer.from('ID3\x03ok') }),
    },
  });
  const { ws, listen, send } = await connect();
  listenMode.enterQuietLock('player');
  const command = async (text, kind, barge = false) => {
    const n = traces.length;
    if (barge) {
      transcript = text;
      await until(() => gateway.getMusicStatus().packetsSent === children.length && !status().listening, `music owns playback: ${text}`);
      listen('auto');
      for (let i = 0; i < 4; i++) ws.send(Buffer.alloc(1920, 5));
      await until(() => gateway.getMusicStatus().state === 'paused_by_focus', `barge: ${text}`);
      for (let i = 0; i < 6; i++) ws.send(Buffer.alloc(1920));
    } else send({ type: 'listen', state: 'stop', text });
    await until(() => traces.length > n, text);
    assert.equal(traces[n].decision, 'layer1_cmd');
    assert.equal(traces[n].decisionReason, kind);
  };
  for (const [text, kind] of [['以前下来不要播了。', 'music'], ['停下来', 'stop_speaking'], ['小智停一下', 'media'],
    ['闭嘴', 'quiet_lock'], ['小智不要播了', 'music'], ['停止播放', 'music']]) {
    listenMode.enterPassive('player');
    await gateway.musicControl({ action: 'play' });
    const count = children.length;
    await command(text, kind, true);
    await until(() => status().listening, 'next microphone');
    assert.equal(children.length, count);
    assert.ok(gateway.getMusicStatus().userPaused || gateway.getMusicStatus().state === 'idle');
    if (kind === 'media') {
      await command('继续', 'media');
      await until(() => children.length === count + 1, 'explicit resume');
      await command('暂停', 'media', true);
      assert.equal(gateway.getMusicStatus().userPaused, true);
    }
  }
  await command('音量调到50', 'set_volume');
  assert.equal(gateway.getStatus().volume, 50);
  await command('新开对话', 'new_phase');
  assert.equal(rollovers, 1);
  listenMode.enterPassive('player');
  await command('退出旁听', 'active');
  assert.equal(listenMode.getState('player').mode, 'active');
});

test('without AEC auto playback ignores raw audio but accepts wake and explicit abort even behind dialog', async (t) => {
  const { gateway, connect, status, children } = await gatewayFixture(t);
  const { ws, listen, send } = await connect(false);
  await gateway.musicControl({ action: 'play' });
  await until(() => status().downlinkPackets === 1, 'music');
  listen('auto');
  for (let i = 0; i < 10; i++) ws.send(Buffer.alloc(1920, 5));
  await until(() => gateway.getStatus().telemetry.playbackSuppressedFrames === 10, 'no AEC');
  assert.equal(gateway.getStatus().telemetry.bargeIns, 0);
  send({ type: 'listen', state: 'detect', text: '小智' });
  await until(() => gateway.getMusicStatus().state === 'paused_by_focus', 'wake');
  listen('auto');
  await until(() => status().listening, 'wake follow-up');
  send({ type: 'abort' });
  await until(() => gateway.getMusicStatus().userPaused, 'explicit abort sticks');
  assert.equal(children.length, 1);
});

test('an inline stop cancels the exact Hub dialog and pauses the music behind it', async (t) => {
  const traces = [], stops = [];
  let waiting = false;
  const { gateway, connect, status, children } = await gatewayFixture(t, {
    turnTrace: { record: (trace) => traces.push(trace) },
    hubClient: {
      sendTurn: async () => ({ turnId: 't-dialog' }),
      waitForTurnReply(_sid, _tid, { signal }) {
        waiting = true;
        return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ status: 'aborted' }), { once: true }));
      },
      async stopTurn(sid, options) { stops.push({ sid, ...options }); },
    },
  });
  const { send, listen } = await connect();
  await gateway.musicControl({ action: 'play' });
  await until(() => status().downlinkPackets === 1, 'music started');
  listen('realtime');
  send({ type: 'listen', state: 'stop', text: '小智，你能听到我说话吗？' });
  await until(() => waiting, 'dialog started');
  assert.equal(gateway.getMusicStatus().state, 'paused_by_focus');
  send({ type: 'listen', state: 'stop', text: '别说了。' });
  await until(() => traces.length === 2 && status().listening, 'both turns settled');
  assert.equal(traces.find((trace) => trace.turnId === 't-dialog').decisionReason, 'listen_text');
  assert.deepEqual(stops, [{ sid: 'barge', turnId: 't-dialog', reason: 'voice_barge_in' }]);
  assert.equal(gateway.getMusicStatus().userPaused, true);
  assert.equal(children.length, 1);
});

test('starting music cancels residual auto VAD and ASR before inactivity can steal the next track', async (t) => {
  const aborted = [];
  const { gateway, connect, status, children } = await gatewayFixture(t, {
    vad: { windowFrames: 5, minSpeechFrames: 2, inactivityTimeoutMs: 250 },
    streamingAsrManager: {
      isAvailable: () => true,
      startSession: () => ({ pushChunk() {}, abort() { aborted.push(true); } }),
    },
  });
  const { ws, listen, send, messages } = await connect();
  listen('realtime');
  send({ type: 'listen', state: 'stop', text: '暂停' });
  await until(() => messages.some((m) => m.type === 'tts' && m.state === 'stop') && status().listening, 'passive auto listen');
  const before = aborted.length;
  ws.send(Buffer.alloc(1920));
  ws.send(Buffer.alloc(1920));
  await until(() => status().uplinkFrames === 2, 'pending frames below the VAD window');
  await gateway.musicControl({ action: 'play' });
  await until(() => gateway.getMusicStatus().packetsSent === 1, 'music');
  assert.equal(status().listening, false);
  assert.equal(aborted.length, before + 1);
  children[0].stdout.end();
  children[0].emit('close', 0);
  await until(() => gateway.getMusicStatus().trackIndex === 1, 'natural transition');
  listen('realtime');
  await delay(350);
  assert.equal(gateway.getMusicStatus().state, 'playing');
  assert.equal(status().listening, false);
  assert.notEqual(status().lastVadReason, 'inactivity');
});

test('listen:start between truncated CDN attempts cannot kill the retry', async (t) => {
  t.mock.method(http, 'get', (_options, cb) => {
    const stream = Object.assign(new PassThrough(), { statusCode: 200, headers: { 'content-length': '8' } });
    queueMicrotask(() => { cb(stream); stream.end('abc'); });
    return new EventEmitter();
  });
  const { gateway, connect, status, children } = await gatewayFixture(t);
  const { listen, messages } = await connect();
  await gateway.musicControl({ action: 'play', url: 'http://93.184.216.34/music.mp3' });
  await until(() => status().downlinkPackets === 1, 'first attempt');
  children[0].stdout.end();
  children[0].emit('close', 9);
  await until(() => messages.some((m) => m.type === 'tts' && m.state === 'stop'), 'retry gap');
  listen('realtime');
  await until(() => status().mode === 'realtime', 'mode in gap');
  assert.equal(status().listening, false);
  await until(() => status().downlinkPackets === 2, 'retry');
  assert.equal(gateway.getMusicStatus().state, 'playing');
});

test('realtime listen deferred during a retry resumes when all retries fail before their first packet', async (t) => {
  let requests = 0;
  t.mock.method(http, 'get', (_options, cb) => {
    const stream = Object.assign(new PassThrough(), { statusCode: ++requests === 1 ? 200 : 503, headers: { 'content-length': '8' } });
    queueMicrotask(() => { cb(stream); stream.end('abc'); });
    return new EventEmitter();
  });
  const { gateway, connect, status, children } = await gatewayFixture(t);
  const { ws, listen, messages } = await connect();
  await gateway.musicControl({ action: 'play', url: 'http://93.184.216.34/music.mp3' });
  await until(() => status().downlinkPackets === 1, 'first attempt');
  children[0].stdout.end();
  children[0].emit('close', 9);
  await until(() => messages.some((m) => m.type === 'tts' && m.state === 'stop'), 'retry gap');
  listen('realtime');
  await until(() => status().mode === 'realtime', 'listen received during backoff');
  assert.equal(status().listening, false);
  await until(() => gateway.getMusicStatus().state === 'idle', 'retries exhausted');
  assert.equal(requests, 3);
  assert.equal(status().downlinkPackets, 1);
  assert.equal(status().listening, true);
  ws.send(Buffer.alloc(1920, 5));
  await until(() => status().uplinkFrames === 1, 'first post-failure frame reaches listening pipeline');
});

for (const outcome of ['unavailable', 'rejected', 'stop', 'pause', 'replacement', 'listen cancelled', 'voice stop']) {
  test(`deferred auto listen during async track advance: ${outcome}`, async (t) => {
    const next = Promise.withResolvers();
    t.after(() => next.resolve({ ok: false }));
    t.mock.method(http, 'get', (_options, cb) => {
      const stream = Object.assign(new PassThrough(), { statusCode: 200, headers: {} });
      queueMicrotask(() => { cb(stream); stream.end('abc'); });
      return new EventEmitter();
    });
    const { gateway, connect, status, children } = await gatewayFixture(t, {
      neteaseMusic: {
        isEnabled: () => true,
        searchAndResolve: async () => ({
          ok: true, candidates: [{ id: 1 }, { id: 2 }],
          track: { kind: 'url', source: 'netease', songId: 1, input: 'http://93.184.216.34/song.mp3', urlExpiresAtMs: Infinity },
        }),
        resolveSongUrl: () => next.promise,
      },
    });
    const { ws, listen, messages, send } = await connect();
    await gateway.musicControl({ action: 'play', query: 'playlist' });
    await until(() => status().downlinkPackets === 1, 'first song');
    children[0].stdout.end();
    children[0].emit('close', 0);
    await until(() => messages.some((m) => m.type === 'tts' && m.state === 'stop'), 'between songs');
    listen('auto');
    await until(() => status().mode === 'auto', 'listen received during lookup');
    assert.equal(status().listening, false);
    if (outcome === 'voice stop') {
      for (let i = 0; i < 4; i++) ws.send(Buffer.alloc(1920, 5));
      await until(() => gateway.getMusicStatus().state === 'paused_by_focus', 'barge in during lookup');
      send({ type: 'listen', state: 'stop', text: '停止' });
      await until(() => gateway.getMusicStatus().userPaused, 'voice stop');
      next.resolve({ ok: true, track: { kind: 'url', input: 'http://93.184.216.34/next.mp3' } });
      await until(() => status().listening, 'listen again');
      assert.equal(children.length, 1);
      assert.equal(gateway.getMusicStatus().state, 'paused');
      return;
    } else if (outcome === 'replacement') {
      await gateway.musicControl({ action: 'play', index: 1 });
      await until(() => status().downlinkPackets === 2, 'new owner');
      next.resolve({ ok: false });
      await delay(20);
      assert.equal(status().listening, false);
      assert.equal(gateway.getMusicStatus().state, 'playing');
      children[1].stdout.end();
      children[1].emit('close', 0);
    } else if (outcome === 'listen cancelled') {
      send({ type: 'listen', state: 'stop' });
      send({ type: 'hello', version: 1, features: { stackchan_barge_in: true } });
      await until(() => messages.filter((m) => m.type === 'hello').length === 2, 'listen stop processed');
      next.resolve({ ok: false });
      await until(() => gateway.getMusicStatus().state === 'idle', 'lookup finished');
      assert.equal(status().listening, false);
      return;
    } else if (outcome === 'rejected') next.reject(new Error('lookup rejected'));
    else if (outcome === 'unavailable') next.resolve({ ok: false });
    else await gateway.musicControl({ action: outcome });
    await until(() => gateway.getMusicStatus().state === (outcome === 'pause' ? 'paused' : 'idle'), 'terminal state');
    if (outcome === 'rejected') assert.equal(gateway.getMusicStatus().lastError, 'lookup rejected');
    assert.equal(status().listening, true);
    ws.send(Buffer.alloc(1920, 5));
    await until(() => status().uplinkFrames === 1, 'capture resumed without another listen:start');
  });
}

test('an ALERT plays to completion through empty, failed, noisy and self-echo probes without leaking transcripts', async (t) => {
  const synth = Promise.withResolvers(), traces = [];
  const results = ['', null, 'a.', 'NEW REQUEST'];
  const { gateway, connect } = await gatewayFixture(t, {
    initialVolume: 100,
    turnTrace: { record: (entry) => traces.push(entry) },
    speechProvider: {
      configured: true, synthesize: () => synth.promise,
      async transcribe() {
        const text = results.shift();
        if (text === null) throw new Error('ASR offline');
        return { text };
      },
    },
  });
  const { ws, listen, messages } = await connect();
  listen('auto');
  const reply = gateway.speak({ text: 'Your new, request is ready.' });
  try {
    await until(() => messages.some((m) => m.type === 'tts' && m.state === 'start'), 'tts started');
    const frame = Buffer.alloc(1920).fill(Buffer.from([0x8a, 0x01]));
    for (let i = 0; i < 8; i++) ws.send(frame);
    const stats = () => gateway.getStatus().telemetry;
    await until(() => stats().bargeIns || stats().playbackRejectedWindowsByKind?.tts?.below_rms === 4, 'echo classified');
    assert.equal(stats().bargeIns, 0);
    for (const [n, reason] of ['empty_asr', 'asr_error', 'noise', 'tts_echo'].entries()) {
      for (let i = 0; i < 6; i++) ws.send(Buffer.alloc(1920, 7));
      await until(() => stats().bargeIns || stats().bargeInRmsBucketsByKind?.tts?.['1200plus'] === n + 1, 'TTS onset');
      assert.equal(stats().bargeIns, 0, 'VAD alone must not stop an announcement');
      for (let i = 0; i < 6; i++) ws.send(Buffer.alloc(1920));
      await until(() => traces.length > n, 'ASR decision');
      assert.deepEqual(traces[n], { decision: 'barge_in_ignored', decisionReason: reason });
      assert.equal(messages.some((m) => m.state === 'stop'), false);
    }
    assert.equal(stats().playbackSuppressedFrames, 0);
    assert.equal(stats().bargeIns, 0);
    assert.deepEqual(results, []);
  } finally {
    synth.resolve({ audio: Buffer.from('ID3\x03ok') });
    await reply;
  }
  const result = await reply;
  assert.equal(result.spokenSentences, 1);
  assert.ok(result.sentPackets > 0);
  await until(() => messages.some((m) => m.state === 'stop'), 'natural stop');
  assert.equal(messages.some((m) => m.interrupt), false);
});

for (const source of ['alert', 'layer1']) {
  test(`${source} TTS stops only after a verified command and attributes the original audio once`, async (t) => {
    const synth = Promise.withResolvers(), final = Promise.withResolvers(), traces = [];
    let calls = 0;
    const { gateway, connect } = await gatewayFixture(t, {
      turnTrace: { record: (entry) => traces.push(entry) },
      speechProvider: { configured: true, synthesize: () => synth.promise, transcribe() { calls++; return final.promise; } },
    });
    const { ws, listen, send, messages } = await connect();
    listen('auto');
    const reply = source === 'alert' ? gateway.speak({ text: 'Say STOP to interrupt.' })
      : send({ type: 'listen', state: 'stop', text: '音量调到50' });
    try {
      await until(() => messages.some((m) => m.state === 'start' && m.type === 'tts'), 'non-dialog TTS');
      for (let i = 0; i < 6; i++) ws.send(Buffer.alloc(1920, 7));
      await until(() => gateway.getStatus().telemetry.bargeInRmsBucketsByKind?.tts, 'speech onset');
      send({ type: 'listen', state: 'stop' });
      await until(() => calls, 'ASR pending');
      assert.equal(messages.some((m) => m.interrupt), false);
      final.resolve({ text: 'STOP' });
      await until(() => messages.some((m) => m.interrupt) && traces.some((r) => r.audio?.bargeIn), 'verified stop');
      const accepted = traces.find((r) => r.audio?.bargeIn);
      assert.equal(accepted.decision, 'layer1_cmd');
      assert.equal(accepted.audio.bargeIn.kind, 'tts');
      assert.equal(accepted.audio.bargeIn.dialog, false);
      assert.equal(accepted.audio.bargeIn.windowCount, 3);
      assert.equal(accepted.audio.bargeIn.rms, 1799);
      assert.equal(gateway.getStatus().telemetry.bargeIns, 1);
      assert.equal(gateway.getStatus().telemetry.bargeInOutcomes.tts.layer1_cmd, 1);
      assert.equal(calls, 1);
    } finally {
      final.resolve({ text: '' });
      synth.resolve({ audio: Buffer.from('ID3\x03ok') });
      await reply;
    }
  });
}

test('ambient music interruptions carry short commands through ASR, confirmation, resume, skip and pause', async (t) => {
  let now = 1000;
  const listenMode = createListenModeController({ nowImpl: () => now });
  const commands = ['音量调到50', '大声点', '小声点', '换一首', '暂停'];
  const replies = [], traces = [];
  const { gateway, connect, status, children } = await gatewayFixture(t, {
    listenMode, turnTrace: { record: (entry) => traces.push(entry) },
    speechProvider: {
      configured: true,
      transcribe: async () => ({ text: commands.shift(), confidence: 1 }),
      synthesize: async (text) => { replies.push(text); return { audio: Buffer.from('ID3\x03ok') }; },
    },
  });
  const { ws, listen } = await connect();
  listenMode.markReplied('player');
  now += 70_000;
  await gateway.musicControl({ action: 'play' });
  await until(() => status().downlinkPackets === 1, 'play');
  listen('realtime');
  for (let i = 0; i < 6; i++) ws.send(Buffer.alloc(1920).fill(Buffer.from([0x76, 0x01])));
  await until(() => gateway.getStatus().telemetry.playbackRejectedWindowsByKind?.music?.below_rms === 3, 'music residual');
  for (const [i, volume] of [50, 65, 50, 50, 50].entries()) {
    for (let j = 0; j < 4; j++) ws.send(Buffer.alloc(1920, 5));
    await until(() => gateway.getStatus().telemetry.bargeIns === i + 1, `barge-in ${i}`);
    listen('realtime');
    for (let j = 0; j < 6; j++) ws.send(Buffer.alloc(1920));
    await until(() => traces.length > i, `command ${i}`);
    assert.equal(traces[i].decision, 'layer1_cmd');
    assert.equal(traces[i].listenState, 'ambient');
    assert.equal(traces[i].audio.bargeIn.kind, 'music');
    assert.equal(traces[i].audio.bargeIn.windowCount, 2);
    assert.equal(gateway.getStatus().telemetry.bargeInOutcomes.music.layer1_cmd, i + 1);
    assert.equal(gateway.getStatus().volume, volume);
    assert.equal(status().mode, 'realtime');
    if (i < 4) {
      await until(() => children.length === i + 2 && gateway.getMusicStatus().packetsSent === i + 2, 'music resumed');
      assert.equal(status().listening, false);
    }
  }
  assert.equal(replies.length, 5);
  assert.equal(gateway.getMusicStatus().trackIndex, 1);
  assert.equal(gateway.getMusicStatus().state, 'paused');
  assert.equal(status().listening, true);
});

test('formatMusicScreenBanner and resolveMusicSourceLabel format source, title, and artist', () => {
  assert.equal(resolveMusicSourceLabel({ source: 'netease' }), '网易云音乐');
  assert.equal(resolveMusicSourceLabel({ source: 'ytdlp', sourcePlatform: 'bilibili' }), '哔哩哔哩');
  assert.equal(resolveMusicSourceLabel({ source: 'ytdlp', sourcePlatform: 'youtube' }), 'YouTube');
  assert.equal(resolveMusicSourceLabel({ kind: 'local' }), '本地音乐');

  assert.equal(
    formatMusicScreenBanner({ title: '晴天', artists: '周杰伦', source: 'netease' }),
    '♪ 晴天 · 周杰伦 [网易云]',
  );
  assert.equal(
    formatMusicScreenBanner({ title: '稻香', artists: 'Jay', source: 'ytdlp', sourcePlatform: 'bilibili' }),
    '♪ 稻香 · Jay [B站]',
  );
});

test('musicPlayer arms device.onReplyPlayback for unified barge-in, sends music screen banner, and stops cleanly on pause', async () => {
  const playbackEvents = [];
  const sentJson = [];
  const stateUpdates = [];
  const device = {
    id: 'sc-music-1',
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 60,
    conn: {
      readyState: 'open',
      sendJson: (m) => sentJson.push(m),
      sendBinary: () => {},
    },
    onReplyPlayback: (started) => playbackEvents.push(started),
  };
  const devices = new Map([['sc-music-1', device]]);
  const audioFocus = createAudioFocusManager();
  const { spawnImpl } = createFakeOggSpawn({ keepOpen: true });

  const player = createMusicPlayer({
    prefsFile: null,
    devices,
    audioFocus,
    pacing: false,
    spawnImpl,
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    httpImpl: {
      get: (_opts, cb) => {
        const req = new EventEmitter();
        req.destroy = () => {};
        setImmediate(() => {
          const res = new PassThrough();
          res.statusCode = 200;
          res.headers = { 'content-type': 'audio/mpeg' };
          cb(res);
          res.end(Buffer.from([0, 1, 2, 3]));
        });
        return req;
      },
    },
    neteaseMusic: {
      isEnabled: () => true,
      getAuthStatus: () => ({ enabled: true, loggedIn: true }),
      searchAndResolve: async () => ({
        ok: true,
        track: {
          kind: 'url',
          source: 'netease',
          songId: 186016,
          title: '晴天',
          artists: '周杰伦',
          album: '叶惠美',
          durationMs: 269000,
          name: '晴天 - 周杰伦',
          input: 'http://music.example.com/song.mp3',
          urlExpiresAtMs: Date.now() + 600_000,
        },
        candidates: [],
        candidateIndex: 0,
      }),
    },
    onStateChange: (st) => stateUpdates.push(st),
  });

  const res = await player.play({ query: '晴天', deviceId: 'sc-music-1' });
  assert.equal(res.ok, true);
  assert.equal(res.track.title, '晴天');
  assert.equal(res.track.artists, '周杰伦');
  assert.equal(res.track.album, '叶惠美');
  assert.equal(res.track.durationMs, 269000);
  assert.equal(res.track.source, 'netease');

  // Wait briefly for first Opus packet to trigger tts:start + onReplyPlayback(true)
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(playbackEvents[0], true, 'music playback must arm device.onReplyPlayback(true) for barge-in');
  assert.ok(sentJson.some((m) => m.type === 'tts' && m.state === 'start'));
  assert.ok(sentJson.some((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text === '♪ 晴天 · 周杰伦 [网易云]'));

  // Pause must disarm onReplyPlayback(false) and emit tts:stop
  const paused = player.pause();
  assert.equal(paused.ok, true);
  assert.equal(paused.state, 'paused');
  assert.equal(playbackEvents.at(-1), false);
  assert.equal(sentJson.at(-1)?.state, 'stop');

  player.stop();
  assert.ok(stateUpdates.some((s) => s.state === 'playing' && s.track?.artists === '周杰伦'));
  assert.equal(stateUpdates.at(-1)?.state, 'idle');
});

test('stageHub.updateMusic projects music player state and stagePage includes music player UI', () => {
  const stage = createStageHub();
  const res = stage.updateMusic({
    state: 'playing',
    positionMs: 42000,
    track: {
      kind: 'url',
      source: 'netease',
      title: '晴天',
      artists: '周杰伦',
      album: '叶惠美',
      durationMs: 269000,
      name: '晴天 - 周杰伦',
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.state.kind, 'music');
  assert.equal(res.state.music.track.title, '晴天');
  assert.equal(res.state.music.track.artists, '周杰伦');
  assert.equal(res.state.music.track.album, '叶惠美');
  assert.equal(res.state.music.track.sourcePlatform, 'netease');

  // Stopping music returns Stage to idle
  const cleared = stage.updateMusic({ state: 'idle', track: null });
  assert.equal(cleared.state.kind, 'idle');
  assert.equal(cleared.state.music, null);

  const css = renderStageCss();
  const js = renderStageJs();
  assert.ok(css.includes('.music-disc'));
  assert.ok(css.includes('.music-source-pill'));
  assert.ok(js.includes('renderMusic'));
  assert.ok(js.includes('stage.music_control'));
  assert.ok(js.includes('网易云音乐'));
  assert.ok(js.includes('哔哩哔哩'));
});
