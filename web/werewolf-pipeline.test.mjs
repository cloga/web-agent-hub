import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

function fixture({ ttsFetch, audioPlay } = {}) {
  const requests = [], revoked = [], audio = { pause() {}, load() {}, removeAttribute() {},
    play() { return audioPlay ? audioPlay() : Promise.resolve(); } };
  const window = {};
  let urls = 0;
  const sandbox = vm.createContext({
    window, AbortController, console,
    URL: { createObjectURL: () => `blob:${++urls}`, revokeObjectURL: (url) => revoked.push(url) },
    fetch: async (path, options) => {
      requests.push({ path, ...options });
      if (ttsFetch) return ttsFetch(path, options);
      return { ok: true, blob: async () => ({}) };
    },
  });
  vm.runInContext(fs.readFileSync(new URL('./game-audio-controls.js', import.meta.url), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(new URL('./werewolf-audio.js', import.meta.url), 'utf8'), sandbox);
  const game = { gameId: 'ww', gameType: 'werewolf', revision: 1, phase: 'day_speech',
    aliveCount: 9, seats: [{ seatId: 's1', alive: true }], channels: { public: [] }, speeches: [] };
  const gr = { active: true, view: 'match', activeGame: game, autoPlay: true,
    voiceEnabled: true, experienceMode: 'voice', ttsQueue: [], ttsSpokenKeys: new Set(),
    ttsAudioCache: new Map(), ttsAudioEl: audio };
  let steps = 0;
  const hooks = { audio: () => audio, render() {}, schedule() {}, step() { steps++; } };
  const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
  const entries = (count) => Array.from({ length: count }, (_, i) => ({
    id: `e${i}`, kind: 'moderator', text: `line ${i}`,
  }));
  return { api: window.WerewolfAudio, gr, game, hooks, audio, requests, revoked, flush,
    entries, steps: () => steps };
}

test('prewarms exactly the next two lines, reuses requests and releases played URLs', async () => {
  const f = fixture();
  f.api.enqueue(f.gr, { ...f.game, channels: { public: f.entries(5) } }, f.hooks);
  await f.flush();
  assert.equal(f.requests.length, 3);
  assert.equal(f.gr.ttsAudioCache.size, 3);
  f.audio.onended();
  await f.flush();
  assert.equal(f.requests.length, 4);
  assert.equal(f.revoked.length, 1);
  f.api.stop(f.gr);
  assert.equal(f.gr.ttsAudioCache.size, 0);
  assert.equal(f.revoked.length, 4);
});

test('future public lines reveal one by one, but death, results and phase stay buffered', async () => {
  const f = fixture();
  const future = { ...f.game, revision: 2, phase: 'finished', aliveCount: 8,
    seats: [{ seatId: 's1', alive: false }], winner: 'wolf',
    roundResults: [{ summary: 'future result' }], channels: { public: f.entries(2) } };
  f.api.accept(f.gr, future, f.hooks);
  await f.flush();
  assert.equal(f.gr.activeGame.phase, 'day_speech');
  assert.equal(f.gr.activeGame.aliveCount, 9);
  assert.equal(f.gr.activeGame.channels.public.length, 1);
  assert.equal(f.gr.activeGame.roundResults, undefined);
  f.audio.onended();
  await f.flush();
  assert.equal(f.gr.activeGame.channels.public.length, 2);
  assert.equal(f.gr.activeGame.seats[0].alive, true);
  f.audio.onended();
  await f.flush();
  assert.equal(f.gr.activeGame, future);
  assert.equal(f.gr.wwRevealGame, null);
});

test('unheard narration and speaking captions stay hidden during TTS loading and blocked playback', async () => {
  let resolveTts, rejectPlayback;
  const f = fixture({
    ttsFetch: () => new Promise((resolve) => { resolveTts = resolve; }),
    audioPlay: () => new Promise((_, reject) => { rejectPlayback = reject; }),
  });
  const future = { ...f.game, revision: 2,
    channels: { public: [{ id: 'death', kind: 'moderator', text: 'Seat 1 died overnight' }] } };
  f.api.accept(f.gr, future, f.hooks);
  await f.flush();
  assert.equal(f.gr.activeGame.channels.public.length, 0);
  assert.ok(!f.gr.ttsSpeakingText);
  assert.equal(f.steps(), 0);
  resolveTts({ ok: true, blob: async () => ({}) });
  await f.flush();
  assert.equal(f.gr.activeGame.channels.public.length, 0);
  assert.ok(!f.gr.ttsSpeakingText);
  rejectPlayback(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
  await f.flush();
  assert.equal(f.gr.ttsNeedsGesture, true);
  assert.equal(f.gr.activeGame.channels.public.length, 0);
  assert.ok(!f.gr.ttsSpeakingText);
  f.audio.play = () => Promise.resolve();
  f.api.unlock(f.gr, f.hooks);
  await f.flush();
  assert.equal(f.gr.activeGame.channels.public[0].text, 'Seat 1 died overnight');
  assert.equal(f.gr.ttsSpeakingText, 'Seat 1 died overnight');
  f.api.stop(f.gr);
});

test('lookahead is single flight and is forbidden for manual, human, paused and finished turns', async () => {
  const f = fixture();
  f.gr.ttsPlaying = true;
  f.gr.wwAudioStarted = true;
  for (const change of [
    { autoPlay: false }, { wwAudioPaused: true }, { ttsManualPlaying: true },
    { activeGame: { ...f.game, isHumanTurn: true } },
    { activeGame: { ...f.game, phase: 'finished' } },
    { wwRevealGame: f.game }, { wwStepFlight: {} },
  ]) {
    const gr = { ...f.gr, ...change };
    f.api.lookahead(gr, f.hooks);
  }
  assert.equal(f.steps(), 0);
  f.hooks.step = () => { f.gr.wwStepFlight = {}; };
  f.api.lookahead(f.gr, f.hooks);
  assert.ok(f.gr.wwStepFlight);
  f.api.lookahead(f.gr, { ...f.hooks, step: () => assert.fail('duplicate step') });
});

test('stop increments epoch, aborts prefetch and step, discards unrevealed state and prevents ghosts', async () => {
  const f = fixture();
  let aborted = false;
  f.gr.wwStepAbort = { abort() { aborted = true; } };
  f.api.accept(f.gr, { ...f.game, revision: 2, phase: 'finished',
    channels: { public: f.entries(3) } }, f.hooks);
  await f.flush();
  const oldEpoch = f.gr.wwAudioEpoch || 0;
  f.api.stop(f.gr, { retain: true });
  assert.equal(f.gr.wwAudioEpoch, oldEpoch + 1);
  assert.equal(aborted, true);
  assert.equal(f.gr.wwRevealGame, null);
  assert.equal(f.gr.activeGame.phase, 'day_speech');
  assert.equal(f.gr.ttsQueue.length, 1);
  assert.equal(f.gr.ttsPlaying, false);
  assert.equal(f.gr.ttsAudioCache.size, 0);
});

test('a current reveal batch permits only one future snapshot and commits each in audio order', async () => {
  const f = fixture();
  const current = { ...f.game, revision: 2, channels: { public: f.entries(2) } };
  const future = { ...current, revision: 3, phase: 'day_vote',
    channels: { public: f.entries(3) } };
  f.api.accept(f.gr, current, f.hooks);
  await f.flush();
  assert.equal(f.steps(), 1);
  f.api.accept(f.gr, future, f.hooks);
  f.api.lookahead(f.gr, f.hooks);
  assert.equal(f.steps(), 1);
  assert.equal(f.gr.activeGame.revision, 1);
  f.audio.onended();
  await f.flush();
  f.audio.onended();
  await f.flush();
  assert.equal(f.gr.activeGame.revision, 2);
  assert.equal(f.gr.activeGame.phase, 'day_speech');
  f.audio.onended();
  await f.flush();
  assert.equal(f.gr.activeGame, future);
});

test('an unbuffered current line cannot generate twice after its future response arrives', async () => {
  const f = fixture();
  const current = { ...f.game, channels: { public: f.entries(1) } };
  f.gr.activeGame = current;
  f.api.enqueue(f.gr, current, f.hooks);
  await f.flush();
  assert.equal(f.steps(), 1);
  f.api.accept(f.gr, { ...current, revision: 2, channels: { public: f.entries(2) } }, f.hooks);
  f.api.lookahead(f.gr, f.hooks);
  assert.equal(f.steps(), 1);
  assert.equal(f.gr.activeGame.channels.public.length, 1);
});

test('a late realtime projection cannot roll back a newer buffered step revision', async () => {
  const f = fixture();
  const newer = { ...f.game, revision: 3, phase: 'day_vote',
    channels: { public: f.entries(2) } };
  f.api.accept(f.gr, newer, f.hooks);
  await f.flush();
  f.api.accept(f.gr, { ...f.game, revision: 2, channels: { public: f.entries(1) } }, f.hooks);
  assert.equal(f.gr.wwRevealBatches.length, 1);
  f.audio.onended();
  await f.flush();
  f.audio.onended();
  await f.flush();
  assert.equal(f.gr.activeGame, newer);
  f.api.accept(f.gr, { ...f.game, revision: 2 }, f.hooks);
  assert.equal(f.gr.activeGame, newer);
});

test('aborted pending Blob cannot create an ObjectURL or revive a stopped generation', async () => {
  let resolveBlob;
  const window = {};
  let created = 0, played = 0, signal;
  const sandbox = vm.createContext({
    window, AbortController, console,
    URL: { createObjectURL() { created++; }, revokeObjectURL() {} },
    fetch: async (_, options) => {
      signal = options.signal;
      return { ok: true, blob: () => new Promise((resolve) => { resolveBlob = resolve; }) };
    },
  });
  vm.runInContext(fs.readFileSync(new URL('./game-audio-controls.js', import.meta.url), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(new URL('./werewolf-audio.js', import.meta.url), 'utf8'), sandbox);

  const f = fixture();
  window.WerewolfAudio.enqueue(f.gr, { ...f.game, channels: { public: f.entries(1) } },
    { ...f.hooks, audio: () => ({ play() { played++; } }) });
  await f.flush();
  window.WerewolfAudio.stop(f.gr);
  assert.equal(signal.aborted, true);
  resolveBlob({});
  await f.flush();
  assert.equal(created, 0);
  assert.equal(played, 0);
});

function controller(f, name, endName, api) {
  const source = fs.readFileSync(new URL('./game-room.js', import.meta.url), 'utf8');
  const start = source.indexOf(`    async function ${name}(`);
  const end = source.indexOf(`\n    ${endName}`, start);
  const sandbox = { state: { gameRoom: f.gr }, api, AbortController, console,
    window: { WerewolfAudio: f.api }, werewolfAudioHooks: () => f.hooks,
    clearGameAutoPlayTimer() {}, renderGameRoom() {}, renderSessions() {},
    scheduleGameAutoPlay() {}, pauseGameAutoPlay() { f.api.stop(f.gr); },
    enqueueGameTtsForDiff() {}, seedGameTtsHistory() {}, syncGameQuery() {},
    formatGameTopTitle() {}, els: {}, };
  vm.runInNewContext(`${source.slice(start, end)}; this.run = ${name};`, sandbox);
  return sandbox.run;
}

test('production step is single-flight and canceled generation synchronizes before another POST', async () => {
  const f = fixture();
  let resolveStep;
  const requests = [];
  const run = controller(f, 'triggerGameAiStep', 'function scheduleGameAutoPlay()', (path, options) => {
    requests.push({ path, options });
    if (requests.length === 1) return new Promise((resolve) => { resolveStep = resolve; });
    return Promise.resolve({ game: { ...f.game, revision: 3 } });
  });
  f.gr.ttsPlaying = true;
  f.gr.wwAudioStarted = true;
  const pending = run({ lookahead: true });
  await run({ lookahead: true });
  assert.equal(requests.length, 1);
  f.api.stop(f.gr);
  assert.equal(requests[0].options.signal.aborted, true);
  resolveStep({ game: { ...f.game, phase: 'finished' } });
  await pending;
  assert.equal(f.gr.activeGame.phase, 'day_speech');
  assert.equal(f.gr.wwStepFlight, null);
  f.gr.wwAudioPaused = false;
  await run();
  assert.equal(requests[1].options.method, undefined);
  assert.match(requests[1].path, /\?view=blind$/);
  assert.equal(f.gr.wwNeedsSync, false);
});

test('production view GET ignores a late response after stop or room change', async () => {
  const f = fixture();
  let resolveGet;
  const run = controller(f, 'fetchGameById', 'async function createAndOpenGame(', () =>
    new Promise((resolve) => { resolveGet = resolve; }));
  const pending = run('ww');
  f.api.stop(f.gr);
  const other = { ...f.game, gameId: 'other' };
  f.gr.activeGame = other;
  resolveGet({ game: { ...f.game, phase: 'finished' } });
  await pending;
  assert.equal(f.gr.activeGame, other);
  assert.equal(f.gr.wwAudioPaused, true);
});

test('production human action keeps a finished snapshot behind the voice reveal boundary', async () => {
  const f = fixture();
  f.gr.activeGame = { ...f.game, isHumanTurn: true };
  const future = { ...f.game, phase: 'finished', revision: 2,
    channels: { public: f.entries(2) } };
  const run = controller(f, 'submitWerewolfHumanAction', 'const GAME_CUSTOM_WORD_PRESETS', async () =>
    ({ game: future }));
  await run({ revision: 1, action: 'vote' });
  await f.flush();
  assert.equal(f.gr.activeGame.phase, 'day_speech');
  assert.equal(f.gr.wwRevealGame, future);
});

test('an aborted human-action recovery cannot overwrite another room error', async () => {
  const f = fixture();
  f.gr.activeGame = { ...f.game, isHumanTurn: true };
  let rejectRecovery;
  const run = controller(f, 'submitWerewolfHumanAction', 'const GAME_CUSTOM_WORD_PRESETS', async (path) => {
    if (path.endsWith('/human-action')) throw new Error('old room action failed');
    return new Promise((_, reject) => { rejectRecovery = reject; });
  });
  const pending = run({ revision: 1, action: 'vote' });
  await f.flush();
  f.api.stop(f.gr);
  f.gr.activeGame = { ...f.game, gameId: 'other' };
  f.gr.error = 'new room error';
  rejectRecovery(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  await pending;
  assert.equal(f.gr.error, 'new room error');
});

test('pause action synchronizes only control state, then resume reveals the future in audio order', async () => {
  const f = fixture();
  const future = { ...f.game, revision: 2, phase: 'finished', winner: 'wolf',
    aliveCount: 8, seats: [{ seatId: 's1', alive: false }],
    roundResults: [{ summary: 'unheard result' }], channels: { public: f.entries(3) } };
  f.api.accept(f.gr, future, f.hooks);
  await f.flush();
  f.api.stop(f.gr, { retain: true });
  const visible = f.gr.activeGame;
  const run = controller(f, 'submitGameAction', 'async function triggerGameAiStep(', async (_, options) =>
    ({ game: { ...future, revision: 3, paused: JSON.parse(options.body).paused } }));
  await run({ type: 'set_paused', paused: true });
  assert.equal(f.gr.activeGame.paused, true);
  assert.equal(f.gr.activeGame.phase, 'day_speech');
  assert.equal(f.gr.activeGame.aliveCount, 9);
  assert.equal(f.gr.activeGame.seats[0].alive, true);
  assert.equal(f.gr.activeGame.winner, undefined);
  assert.equal(f.gr.activeGame.roundResults, undefined);
  assert.equal(f.gr.activeGame.channels.public, visible.channels.public);
  assert.equal(f.gr.wwNeedsSync, true);
  assert.equal(f.gr.wwRevealGame, null);
  assert.equal(f.gr.wwAudioPaused, true);
  f.api.unlock(f.gr, f.hooks);
  await run({ type: 'set_paused', paused: false });
  await f.flush();
  assert.equal(f.gr.activeGame.paused, false);
  assert.equal(f.gr.activeGame.phase, 'day_speech');
  for (let count = 1; count <= 3; count++) {
    assert.equal(f.gr.activeGame.channels.public.length, count);
    assert.equal(f.gr.activeGame.seats[0].alive, true);
    f.audio.onended();
    await f.flush();
  }
  assert.equal(f.gr.activeGame.phase, 'finished');
  assert.equal(f.gr.activeGame.seats[0].alive, false);
  assert.equal(f.gr.activeGame.winner, 'wolf');
});

test('all paused voice snapshots stay private while text mode can apply immediately', () => {
  const f = fixture();
  const future = { ...f.game, revision: 2, phase: 'finished', paused: true, winner: 'wolf' };
  f.api.stop(f.gr);
  f.api.accept(f.gr, future, f.hooks);
  assert.equal(f.gr.activeGame.phase, 'day_speech');
  assert.equal(f.gr.activeGame.paused, true);
  assert.equal(f.gr.wwNeedsSync, true);
  f.gr.experienceMode = 'text';
  f.gr.voiceEnabled = false;
  f.api.accept(f.gr, future, f.hooks);
  assert.equal(f.gr.activeGame, future);
});

test('stop invalidates pending human and generic mutations and resume GETs before more steps', async () => {
  for (const human of [true, false]) {
    const f = fixture();
    f.gr.activeGame = { ...f.game, isHumanTurn: human };
    let resolveAction, signal;
    const run = controller(f, human ? 'submitWerewolfHumanAction' : 'submitGameAction',
      human ? 'const GAME_CUSTOM_WORD_PRESETS' : 'async function triggerGameAiStep(', (_, options) => {
        signal = options.signal;
        return new Promise((resolve) => { resolveAction = resolve; });
      });

    const pending = run(human ? { revision: 1, action: 'vote' } : { type: 'set_paused', paused: false });
    f.api.stop(f.gr);
    assert.equal(f.gr.wwNeedsSync, true);
    assert.equal(signal.aborted, true);
    const committed = { ...f.game, revision: 2, isHumanTurn: false };
    resolveAction({ game: committed });
    await pending;
    assert.equal(f.gr.activeGame.revision, 1);
    assert.equal(f.gr.stepping, false);
    assert.equal(f.gr.wwActionFlight, null);
    f.api.unlock(f.gr, f.hooks);
    const requests = [];
    const step = controller(f, 'triggerGameAiStep', 'function scheduleGameAutoPlay()', async (path, options) => {
      requests.push({ path, options });
      return { game: committed };
    });
    await step();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].options.method, undefined);
    assert.match(requests[0].path, /\?view=blind$/);
    assert.equal(f.gr.activeGame.revision, 2);
    assert.equal(f.gr.wwNeedsSync, false);
  }
});

test('text realtime updates ignore audio pause while voice still waits for explicit resume', async () => {
  for (const voice of [false, true]) {
    const f = fixture();
    f.api.stop(f.gr);
    f.gr.voiceEnabled = voice;
    f.gr.experienceMode = voice ? 'voice' : 'text';
    f.gr.autoPlay = false;
    f.gr.activeGame = { ...f.game, isHumanTurn: true };
    const projection = { ...f.game, revision: 2, isHumanTurn: false };
    const source = fs.readFileSync(new URL('./game-room.js', import.meta.url), 'utf8');
    const start = source.indexOf('    function queueGameViewRefresh(payload)');
    const end = source.indexOf('\n    function clearGameAutoPlayTimer()', start);
    const timers = [], requests = [];
    const sandbox = { state: { gameRoom: f.gr },
      window: { WerewolfAudio: f.api }, werewolfAudioHooks: () => f.hooks,
      setTimeout(callback) { timers.push(callback); return timers.length; },
      renderGameRoom() {}, scheduleGameAutoPlay() {}, enqueueGameTtsForDiff() {},
      api: async (path) => { requests.push(path); return { game: projection }; } };
    vm.runInNewContext(`${source.slice(start, end)}; this.queue = queueGameViewRefresh;`, sandbox);
    sandbox.queue({ gameId: 'ww', revision: 2 });
    await timers.shift()();
    assert.equal(requests.length, voice ? 0 : 1);
    assert.equal(f.gr.activeGame.revision, voice ? 1 : 2);
    if (!voice) {
      await timers.shift()();
      assert.equal(f.gr.pendingGameRefresh, null);
    }
  }
});

test('switching to text during a human action schedules required GET despite audio pause', async () => {
  const f = fixture();
  f.gr.activeGame = { ...f.game, isHumanTurn: true };
  let resolveAction;
  const action = controller(f, 'submitWerewolfHumanAction', 'const GAME_CUSTOM_WORD_PRESETS', () =>
    new Promise((resolve) => { resolveAction = resolve; }));
  const pending = action({ revision: 1, action: 'vote' });
  f.gr.voiceEnabled = false;
  f.gr.experienceMode = 'text';
  f.api.stop(f.gr);
  const committed = { ...f.game, revision: 2, isHumanTurn: false };
  resolveAction({ game: committed });
  await pending;
  assert.equal(f.gr.wwAudioPaused, true);
  assert.equal(f.gr.wwNeedsSync, true);
  const requests = [];
  const step = controller(f, 'triggerGameAiStep', 'function scheduleGameAutoPlay()', async (path, options) => {
    requests.push({ path, options });
    return { game: committed };
  });
  const source = fs.readFileSync(new URL('./game-room.js', import.meta.url), 'utf8');
  const start = source.indexOf('    function scheduleGameAutoPlay()');
  const end = source.indexOf('\n    function bindEvents()', start);
  const timers = [];
  const sandbox = { state: { gameRoom: f.gr }, document: { visibilityState: 'visible' },
    clearGameAutoPlayTimer() {}, triggerGameAiStep: step,
    setTimeout(callback) { timers.push(callback); return timers.length; } };
  vm.runInNewContext(`${source.slice(start, end)}; this.schedule = scheduleGameAutoPlay;`, sandbox);
  sandbox.schedule();
  assert.equal(timers.length, 1);
  timers.shift()();
  await f.flush();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.method, undefined);
  assert.equal(f.gr.activeGame, committed);
  assert.equal(f.gr.wwNeedsSync, false);
});
