import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const root = new URL('../../web/', import.meta.url);
const game = () => ({
  gameId: 'ww', gameType: 'werewolf', phase: 'day_speech', round: 1,
  channels: { public: [
    { id: 'we_1', kind: 'moderator', text: '天亮了' },
    { id: 'sp_1', seatId: 'seat_1', text: '我的发言' },
    { id: 'we_2', kind: 'moderator', text: '请投票' },
  ], wolf_private: [{ id: 'secret', text: '不能播报' }] },
  speeches: [{ id: 'sp_1', seatId: 'seat_1', voice: 'player-voice', text: '我的发言' }],
  roundResults: [{ round: 1, summary: '不得重复' }],
});

function fixture({ blocked = false, fetch: fetchOverride, server = true,
  mediaError = false, unsupported = false, synthesisError = '' } = {}) {
  const plays = [];
  const audio = {
    pause() {}, removeAttribute() {}, load() {},
    play() {
      plays.push({ src: this.src, rate: this.playbackRate });
      if (blocked) return Promise.reject(Object.assign(new Error('Blocked'), { name: 'NotAllowedError' }));
      if (mediaError) { queueMicrotask(() => this.onerror?.()); return Promise.resolve(); }
      queueMicrotask(() => this.onended?.());
      return Promise.resolve();
    },
  };
  const requests = [];
  const utterances = [];
  const warnings = [];
  const gr = {
    active: true, activeGame: game(), voiceEnabled: true, experienceMode: 'voice',
    speedMs: 1800, ttsQueue: [], ttsSpokenKeys: new Set(), ttsAudioCache: new Map(),
    ttsEnabledServer: server,
  };
  let renders = 0;
  const sandbox = {
    console: { warn: (...args) => warnings.push(args) },
    window: { speechSynthesis: {
      cancel() {}, getVoices: () => [{ lang: 'zh-CN', name: 'Xiaochen' }],
      speak(u) {
        utterances.push(u);
        queueMicrotask(() => synthesisError ? u.onerror?.({ error: synthesisError }) : u.onend?.());
      },
    } },
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    fetch: fetchOverride || (async (_, options) => {
      requests.push(JSON.parse(options.body));
      return { ok: true, blob: async () => ({}) };
    }),
    URL: { createObjectURL: () => `blob:${requests.length}`, revokeObjectURL() {} },
  };
  if (unsupported) delete sandbox.window.speechSynthesis;
  vm.runInNewContext(fs.readFileSync(new URL('werewolf-audio.js', root), 'utf8'), sandbox);
  const audioApi = sandbox.window.WerewolfAudio;
  const hooks = { audio: () => audio, render: () => renders++, schedule() {} };
  const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  return { gr, api: audioApi, hooks, plays, requests, utterances, audio, flush, warnings,
    unblock: () => { blocked = false; }, renders: () => renders };
}

test('new opening and public speeches play chronologically once, with independent moderator voice', async () => {
  const f = fixture();
  f.api.seed(f.gr, f.gr.activeGame, { fresh: true });
  f.api.enqueue(f.gr, f.gr.activeGame, f.hooks);
  await f.flush();
  assert.deepEqual(f.requests.map((r) => r.text), ['天亮了', '我的发言', '请投票']);
  const engine = fs.readFileSync(new URL('../../api/src/lib/gameEngine.js', import.meta.url), 'utf8');
  const voice = engine.match(/const MODERATOR_VOICE = '([^']+)'/)[1];
  assert.equal(f.requests[0].voice, voice);
  assert.equal(f.requests[1].voice, 'player-voice');
  assert.equal(f.requests[0].seatId, '');
  f.api.enqueue(f.gr, f.gr.activeGame, f.hooks);
  await f.flush();
  assert.equal(f.requests.length, 3);
});

test('reopening seeds history, only subsequent public entries play, and manual replay works in text mode', async () => {
  const f = fixture();
  f.api.seed(f.gr, f.gr.activeGame);
  f.api.enqueue(f.gr, f.gr.activeGame, f.hooks);
  assert.equal(f.requests.length, 0);
  f.gr.activeGame.channels.public.push({ id: 'we_3', kind: 'moderator', text: '新公告' });
  f.api.enqueue(f.gr, f.gr.activeGame, f.hooks);
  await f.flush();
  assert.deepEqual(f.requests.map((r) => r.text), ['新公告']);
  f.gr.voiceEnabled = false;
  f.api.replay(f.gr, 'ww', f.gr.activeGame.channels.public[0], f.hooks);
  await f.flush();
  assert.equal(f.requests.at(-1).text, '天亮了');
});

test('stop, text-mode stop and pause invalidate pending fetches and manual playback', async () => {
  for (const reason of ['stop', 'text', 'pause']) {
    let resolveFetch;
    const f = fixture({ fetch: () => new Promise((resolve) => { resolveFetch = resolve; }) });
    f.api.seed(f.gr, f.gr.activeGame, { fresh: true });
    f.api.replay(f.gr, 'ww', f.gr.activeGame.channels.public[0], f.hooks);
    if (reason === 'text') f.gr.voiceEnabled = false;
    f.api.stop(f.gr, { retain: reason === 'pause' });
    resolveFetch({ ok: true, blob: async () => ({}) });
    await f.flush();
    assert.equal(f.plays.length, 0, reason);
    assert.equal(f.utterances.length, 0, reason);
    assert.equal(f.gr.ttsPlaying, false);
  }
});

test('autoplay rejection retains head and queue; gesture retries cached audio synchronously', async () => {
  const f = fixture({ blocked: true });
  f.api.seed(f.gr, f.gr.activeGame, { fresh: true });
  f.api.enqueue(f.gr, f.gr.activeGame, f.hooks);
  await f.flush();
  assert.equal(f.gr.ttsNeedsGesture, true);
  assert.equal(f.gr.ttsQueue.length, 3);
  assert.equal(f.gr.ttsQueue[0].text, '天亮了');
  f.unblock();
  const before = f.plays.length;
  f.api.unlock(f.gr, f.hooks);
  assert.equal(f.plays.length, before + 1);
  await f.flush();
  assert.equal(f.gr.ttsQueue.length, 0);
  assert.deepEqual(f.requests.map((r) => r.text), ['天亮了', '我的发言', '请投票']);
});

test('speed affects server audio and browser fallback', async () => {
  for (const server of [true, false]) {
    const rates = [];
    for (const speedMs of [2800, 1800, 900]) {
      const f = fixture({ server });
      f.gr.speedMs = speedMs;
      f.api.replay(f.gr, 'ww', f.gr.activeGame.channels.public[0], f.hooks);
      await f.flush();
      rates.push(server ? f.plays[0].rate : f.utterances[0].rate);
    }
    assert.ok(rates[0] < rates[1] && rates[1] < rates[2]);
  }
});

test('browser not-allowed error retains the line and gesture retries synthesis within click', async () => {
  const f = fixture({ server: false });
  f.api.seed(f.gr, f.gr.activeGame, { fresh: true });
  f.api.enqueue(f.gr, f.gr.activeGame, f.hooks);
  f.utterances[0].onerror({ error: 'not-allowed' });
  await f.flush();
  assert.equal(f.gr.ttsNeedsGesture, true);
  assert.equal(f.gr.ttsQueue.length, 3);
  const before = f.utterances.length;
  f.api.unlock(f.gr, f.hooks);
  assert.equal(f.utterances.length, before + 1);
  await f.flush();
  assert.equal(f.gr.ttsQueue.length, 0);
});

test('late response while paused stays queued until resume, without replaying a stopped generation', async () => {
  let resolveFetch;
  const f = fixture({ fetch: () => new Promise((resolve) => { resolveFetch = resolve; }) });
  f.api.seed(f.gr, f.gr.activeGame, { fresh: true });
  f.api.enqueue(f.gr, f.gr.activeGame, f.hooks);
  f.api.stop(f.gr, { retain: true });
  f.gr.activeGame.channels.public.push({ id: 'we_4', kind: 'moderator', text: '延迟的新公告' });
  f.api.enqueue(f.gr, f.gr.activeGame, f.hooks);
  resolveFetch({ ok: true, blob: async () => ({}) });
  await f.flush();
  assert.equal(f.plays.length, 0);
  assert.equal(f.gr.ttsQueue.length, 4);
  f.gr.ttsEnabledServer = false;
  f.api.unlock(f.gr, f.hooks);
  await f.flush();
  assert.deepEqual(f.utterances.map((u) => u.text), ['天亮了', '我的发言', '请投票', '延迟的新公告']);
  assert.equal(f.gr.ttsQueue.length, 0);
});

test('network and non-503 HTTP failures diagnose fallback without exposing speech text', async () => {
  for (const fetch of [
    async () => { throw new TypeError('Network failure'); },
    async () => ({ status: 500, ok: false }),
  ]) {
    const f = fixture({ fetch });
    f.api.replay(f.gr, 'ww', f.gr.activeGame.channels.public[0], f.hooks);
    await f.flush();
    assert.equal(f.utterances[0].text, '天亮了');
    assert.ok(f.warnings.length > 0);
    assert.equal(JSON.stringify(f.warnings).includes('天亮了'), false);
    assert.equal(f.gr.ttsNeedsGesture, false);
  }
});

test('decode failure evicts broken audio and falls back once instead of requesting unlock', async () => {
  const f = fixture({ mediaError: true });
  f.api.replay(f.gr, 'ww', f.gr.activeGame.channels.public[0], f.hooks);
  await f.flush();
  assert.equal(f.plays.length, 1);
  assert.equal(f.utterances.length, 1);
  assert.equal(f.gr.ttsAudioCache.size, 0);
  assert.equal(f.gr.ttsQueue.length, 0);
  assert.equal(f.gr.ttsNeedsGesture, false);
  assert.ok(f.warnings.length > 0);
});

test('unsupported and non-policy synthesis failures retain the queue with actionable error, not gesture loop', async () => {
  for (const options of [{ unsupported: true }, { synthesisError: 'synthesis-failed' }]) {
    const f = fixture({ server: false, ...options });
    f.api.seed(f.gr, f.gr.activeGame, { fresh: true });
    f.api.enqueue(f.gr, f.gr.activeGame, f.hooks);
    await f.flush();
    assert.equal(f.gr.ttsNeedsGesture, false);
    assert.equal(f.gr.wwAudioPaused, true);
    assert.match(f.gr.wwAudioError, /重试.*文字/);
    assert.equal(f.gr.ttsQueue.length, 3);
    const renders = f.renders();
    f.api.enqueue(f.gr, f.gr.activeGame, f.hooks);
    await f.flush();
    assert.equal(f.renders(), renders);
    assert.ok(f.warnings.length > 0);
  }
});
