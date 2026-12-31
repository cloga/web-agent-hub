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
  const player = createMusicPlayer({ musicDir: await localTracks(t), getTargetDevice: () => device, pacing: false, spawnImpl });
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
  const connect = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?deviceId=player`);
    sockets.push(ws);
    await once(ws, 'open');
    const send = (msg) => ws.send(JSON.stringify(msg));
    const messages = [];
    ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') messages.push(JSON.parse(data)); });
    send({ type: 'hello', version: 1, features: { stackchan_barge_in: true }, audio_params: { format: 'pcm', frame_duration: 60 } });
    await until(() => messages.some((m) => m.type === 'hello'), 'hello');
    return { ws, send, messages, listen: (mode) => send({ type: 'listen', state: 'start', mode }) };
  };
  return { connect, gateway, children, status: () => gateway.getStatus().connectedDevices[0] };
}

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
  ws.send(Buffer.alloc(1920, 5));
  await until(() => gateway.getStatus().lastDiagnostics.lastPlaybackSuppressedReason === 'not_realtime', 'auto suppression');
  send({ type: 'abort', reason: 'wake_word_detected' });
  listen('manual');
  await until(() => status().listening, 'manual handoff');
  assert.equal(gateway.getMusicStatus().state, 'paused_by_focus');
  send({ type: 'listen', state: 'stop' });
  await until(() => status().downlinkPackets === 2, 'resume after empty manual turn');
  send({ type: 'abort' });
  await until(() => gateway.getMusicStatus().state === 'paused', 'explicit abort');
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

for (const outcome of ['unavailable', 'rejected', 'stop', 'pause', 'replacement', 'listen cancelled']) {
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
    if (outcome === 'replacement') {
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
  for (const [i, volume] of [50, 65, 50, 50, 50].entries()) {
    for (let j = 0; j < 4; j++) ws.send(Buffer.alloc(1920, 5));
    await until(() => gateway.getStatus().telemetry.bargeIns === i + 1, `barge-in ${i}`);
    listen('realtime');
    for (let j = 0; j < 6; j++) ws.send(Buffer.alloc(1920));
    await until(() => traces.length > i, `command ${i}`);
    assert.equal(traces[i].decision, 'layer1_cmd');
    assert.equal(traces[i].listenState, 'ambient');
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
