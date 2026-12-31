import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

class Element {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.events = {};
    this.attributes = {};
    this.className = '';
    this.textContent = '';
  }
  appendChild(child) { this.children.push(child); return child; }
  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, callback) { this.events[name] = callback; }
}
const all = (root) => [root, ...root.children.flatMap(all)];
const app = fs.readFileSync(new URL('../../web/game-room.js', import.meta.url), 'utf8');
const controls = () => fs.readFileSync(new URL('../../web/game-audio-controls.js', import.meta.url), 'utf8');

test('shared stop assets retain CSP-safe loading and idle, hover and keyboard-focus affordances', () => {
  const html = fs.readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');
  const css = [...html.matchAll(/<link\b[^>]*rel=["'](?:stylesheet|x-lazy-stylesheet)["'][^>]*href=["']\/(styles(?:-[a-z0-9-]+)?\.css)["'][^>]*>/gi)]
    .map((m) => fs.readFileSync(new URL(`../../web/${m[1]}`, import.meta.url), 'utf8'))
    .join('\n');
  assert.doesNotMatch(controls(), /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b|setAttribute\(['"](?:style|on\w+)['"]/);
  assert.match(html, /<script(?: type="text\/x-lazy-script" data-lazy-group="game-room")? src="\/game-audio-controls\.js"(?: defer)?>/);
  assert.ok(html.indexOf('src="/game-audio-controls.js"') < html.indexOf('src="/werewolf-stage.js"'));
  assert.match(css, /\.game-audio-stop\s*\{[^}]*min-height:\s*36px;[^}]*border:\s*1px solid var\(--text-muted\);[^}]*background:\s*var\(--surface-muted\);/);
  assert.match(css, /\.game-audio-stop\.is-active\s*\{[^}]*border-color:\s*var\(--danger\);/);
  assert.match(css, /\.game-audio-stop:hover\s*\{[^}]*background:/);
  assert.match(css, /\.game-audio-stop:focus-visible\s*\{[^}]*outline:\s*2px solid/);
});

test('shared stop button stays visible idle and highlights playing or queued audio in both modes', () => {
  const window = {};
  vm.runInNewContext(controls(), { window, document: { createElement: (tag) => new Element(tag) } });
  let stopped = 0;
  for (const experienceMode of ['voice', 'text']) {
    for (const [ttsPlaying, ttsQueue, active] of [[false, [], false], [true, [], true], [false, [{}], true]]) {
      const button = window.GameAudioControls.stopButton({ experienceMode, ttsPlaying, ttsQueue }, () => stopped++);
      assert.equal(button.tagName, 'button');
      assert.equal(button.type, 'button');
      assert.equal(button.textContent, '⏹ 停止播报');
      assert.match(button.className, /\bgame-audio-stop\b/);
      assert.equal(button.className.includes('is-active'), active);
      assert.equal(Boolean(button.disabled), false);
      button.events.click();
    }
  }
  assert.equal(stopped, 6);
});

test('Undercover header keeps the shared emergency stop in play, spectate and finished views', () => {
  const start = app.indexOf('    function renderGameMatchInto(shell, g)');
  const end = app.indexOf('\n      // Prominent audio unlock banner', start);
  assert.ok(start > 0 && end > start);
  let paused = 0;
  let stopped = 0;
  let renders = 0;
  const gr = { experienceMode: 'voice', ttsPlaying: true, ttsQueue: [], autoPlay: true };
  const window = {};
  const context = vm.createContext({
    window, state: { gameRoom: gr }, document: { createElement: (tag) => new Element(tag) },
    formatGameTopTitle: () => 'Undercover', openGameRoomLobby() {}, setGameExperienceMode() {},
    fetchGameById() {}, submitGameAction() {},
    pauseGameAutoPlay() { paused++; gr.autoPlay = false; },
    stopGameTts() { stopped++; gr.ttsPlaying = false; },
    renderGameRoom() { renders++; },
  });
  vm.runInContext(controls(), context);
  vm.runInContext(`${app.slice(start, end)}\n}; this.render = renderGameMatchInto;`, context);
  for (const [playMode, phase] of [['play', 'speaking'], ['spectate', 'speaking'], ['spectate', 'finished']]) {
    const shell = new Element('main');
    context.render(shell, { gameId: 'uc', playMode, phase, seats: [] });
    const button = all(shell).find((el) => el.className.includes('game-audio-stop'));
    assert.ok(button, `${playMode}/${phase}`);
    button.events.click();
  }
  assert.equal(paused, 3);
  assert.equal(stopped, 3);
  assert.equal(renders, 3);
});

test('Undercover emergency stop invalidates synthesis in flight and settles active audio immediately', async () => {
  const stopStart = app.indexOf('    function stopGameTts(');
  const stopEnd = app.indexOf('\n    function ensureGameAudioEl()', stopStart);
  const playStart = app.indexOf('    async function playSingleGameTtsItem(item)');
  const playEnd = app.indexOf('\n    async function drainGameTtsQueue()', playStart);
  for (const pendingFetch of [true, false]) {
    let respond;
    let plays = 0;
    let settled = false;
    const gr = {
      active: true, voiceEnabled: true, ttsPlaying: true, ttsQueue: [{}],
      activeGame: { gameType: 'undercover' },
      ttsAudioCache: new Map(pendingFetch ? [] : [['line', 'blob:cached']]),
    };
    const audio = { pause() {}, removeAttribute() {}, load() {}, play() { plays++; return Promise.resolve(); } };
    gr.ttsAudioEl = audio;
    const context = vm.createContext({
      state: { gameRoom: gr }, window: { speechSynthesis: { cancel() {} } },
      fetch: () => new Promise((resolve) => { respond = resolve; }),
      URL: { createObjectURL: () => 'blob:new' },
      ensureGameAudioEl: () => audio,
      speakFallbackBrowserTts: () => assert.fail('stopped speech must not fall back'),
    });
    vm.runInContext(`${app.slice(stopStart, stopEnd)}\n${app.slice(playStart, playEnd)}
      this.stop = stopGameTts; this.play = playSingleGameTtsItem;`, context);
    const playing = context.play({ key: 'line', gameId: 'uc', text: 'Stop me' }).then(() => { settled = true; });
    await Promise.resolve();
    context.stop();
    if (pendingFetch) respond({ ok: true, blob: async () => ({}) });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.equal(settled, true, pendingFetch ? 'pending synthesis' : 'active audio');
    assert.equal(plays, pendingFetch ? 0 : 1);
    assert.equal(gr.ttsPlaying, false);
    assert.equal(gr.ttsQueue.length, 0);
    await playing;
  }
});

function loadControls(sandbox = {}) {
  const window = sandbox.window || {};
  const ctx = vm.createContext({ ...sandbox, window });
  vm.runInContext(controls(), ctx);
  return { api: window.GameAudioControls, window, ctx };
}

test('speakBrowserTts happy path queues utterance with defaults and fires onStart and onEnd', () => {
  const spoken = [];
  class MockUtterance { constructor(text) { this.text = text; } }
  const { api } = loadControls({
    SpeechSynthesisUtterance: MockUtterance,
    window: {
      speechSynthesis: {
        speak(u) { spoken.push(u); },
        getVoices: () => [],
      },
    },
  });
  const events = [];
  const queued = api.speakBrowserTts({
    text: '天黑请闭眼',
    onStart: () => events.push('start'),
    onEnd: () => events.push('end'),
    onBlocked: () => events.push('blocked'),
    onError: (code) => events.push(`error:${code}`),
  });
  assert.equal(queued, true);
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, '天黑请闭眼');
  assert.equal(spoken[0].lang, 'zh-CN');
  assert.equal(spoken[0].rate, 1.08);
  assert.equal(spoken[0].voice, undefined);
  spoken[0].onstart();
  spoken[0].onend();
  assert.deepEqual(events, ['start', 'end']);
});

test('speakBrowserTts selects preferred voice pattern and falls back to zh-CN only for zh languages', () => {
  const spoken = [];
  let voices = [
    { name: 'Samantha', lang: 'en-US' },
    { name: 'Tingting', lang: 'zh-CN' },
    { name: 'Microsoft Xiaochen Online', lang: 'zh-CN' },
  ];
  class MockUtterance { constructor(text) { this.text = text; } }
  const { api } = loadControls({
    SpeechSynthesisUtterance: MockUtterance,
    window: {
      speechSynthesis: {
        speak(u) { spoken.push(u); },
        getVoices: () => voices,
      },
    },
  });

  api.speakBrowserTts({ text: 'match', rate: 1.18, preferVoicePattern: /Xiaochen/i });
  assert.equal(spoken[0].voice?.name, 'Microsoft Xiaochen Online');
  assert.equal(spoken[0].rate, 1.18);

  voices = [
    { name: 'Samantha', lang: 'en-US' },
    { name: 'Tingting', lang: 'zh_CN' },
  ];
  api.speakBrowserTts({ text: 'fallback zh', lang: 'zh-CN', preferVoicePattern: /Xiaochen/i });
  assert.equal(spoken[1].voice?.name, 'Tingting');

  api.speakBrowserTts({ text: 'no zh fallback for en', lang: 'en-US', preferVoicePattern: /Xiaochen/i });
  assert.equal(spoken[2].voice, undefined);
});

test('speakBrowserTts routes NotAllowedError and not-allowed errors to onBlocked', () => {
  const spoken = [];
  class MockUtterance { constructor(text) { this.text = text; } }
  const { api } = loadControls({
    SpeechSynthesisUtterance: MockUtterance,
    window: {
      speechSynthesis: {
        speak(u) { spoken.push(u); },
      },
    },
  });
  let blocked = 0;
  let errors = 0;
  api.speakBrowserTts({
    text: 'policy event',
    onBlocked: () => blocked++,
    onError: () => errors++,
  });
  spoken[0].onerror({ error: 'not-allowed' });
  spoken[0].onerror(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
  assert.equal(blocked, 2);
  assert.equal(errors, 0);

  const throwing = loadControls({
    SpeechSynthesisUtterance: MockUtterance,
    window: {
      speechSynthesis: {
        speak() { throw Object.assign(new Error('autoplay blocked'), { name: 'NotAllowedError' }); },
      },
    },
  });
  let syncBlocked = 0;
  let syncErrors = 0;
  const queued = throwing.api.speakBrowserTts({
    text: 'sync throw',
    onBlocked: () => syncBlocked++,
    onError: () => syncErrors++,
  });
  assert.equal(queued, false);
  assert.equal(syncBlocked, 1);
  assert.equal(syncErrors, 0);
});

test('speakBrowserTts routes non-policy synthesis failures and missing speechSynthesis to onError', () => {
  const spoken = [];
  class MockUtterance { constructor(text) { this.text = text; } }
  const { api } = loadControls({
    SpeechSynthesisUtterance: MockUtterance,
    window: {
      speechSynthesis: {
        speak(u) { spoken.push(u); },
      },
    },
  });
  const codes = [];
  api.speakBrowserTts({
    text: 'fail',
    onError: (code) => codes.push(code),
  });
  spoken[0].onerror({ error: 'audio-busy' });
  spoken[0].onerror({});
  assert.deepEqual(codes, ['audio-busy', 'synthesis-failed']);

  const unsupported = loadControls({ window: {} });
  const unsupportedCodes = [];
  const queued = unsupported.api.speakBrowserTts({
    text: 'no synth',
    onError: (code) => unsupportedCodes.push(code),
  });
  assert.equal(queued, false);
  assert.deepEqual(unsupportedCodes, ['unsupported']);

  const throwing = loadControls({
    SpeechSynthesisUtterance: MockUtterance,
    window: {
      speechSynthesis: {
        speak() { throw new TypeError('broken synth'); },
      },
    },
  });
  const throwCodes = [];
  assert.equal(throwing.api.speakBrowserTts({
    text: 'throw',
    onError: (code) => throwCodes.push(code),
  }), false);
  assert.deepEqual(throwCodes, ['TypeError']);
});

test('cancelBrowserTts cancels safely when available and ignores missing or throwing synthesis', () => {
  let canceled = 0;
  const ok = loadControls({
    window: { speechSynthesis: { cancel() { canceled++; } } },
  });
  ok.api.cancelBrowserTts();
  assert.equal(canceled, 1);

  const missing = loadControls({ window: {} });
  assert.doesNotThrow(() => missing.api.cancelBrowserTts());

  const throwing = loadControls({
    window: { speechSynthesis: { cancel() { throw new Error('cancel failed'); } } },
  });
  assert.doesNotThrow(() => throwing.api.cancelBrowserTts());
});

test('game-room and werewolf-audio delegate browser TTS and cancel through GameAudioControls', async () => {
  const stopStart = app.indexOf('    function stopGameTts(');
  const stopEnd = app.indexOf('\n    function ensureGameAudioEl()', stopStart);
  const speakStart = app.indexOf('    function speakFallbackBrowserTts(text)');
  const speakEnd = app.indexOf('\n    async function playSingleGameTtsItem(item)', speakStart);
  const calls = [];
  let cancels = 0;
  const gr = { activeGame: { gameType: 'undercover' }, ttsAudioCache: new Map() };
  const roomCtx = vm.createContext({
    state: { gameRoom: gr },
    window: {
      GameAudioControls: {
        speakBrowserTts(opts) { calls.push(opts); opts.onEnd?.(); return true; },
        cancelBrowserTts() { cancels++; },
      },
    },
  });
  vm.runInContext(`${app.slice(stopStart, stopEnd)}\n${app.slice(speakStart, speakEnd)}
    this.stop = stopGameTts; this.speak = speakFallbackBrowserTts;`, roomCtx);
  await roomCtx.speak('卧底发言');
  roomCtx.stop();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, '卧底发言');
  assert.equal(calls[0].lang, 'zh-CN');
  assert.equal(calls[0].rate, 1.08);
  assert.equal(cancels, 1);

  const wwCalls = [];
  let wwCancels = 0;
  const wwWindow = {
    GameAudioControls: {
      speakBrowserTts(opts) { wwCalls.push(opts); queueMicrotask(() => { opts.onStart?.(); opts.onEnd?.(); }); return true; },
      cancelBrowserTts() { wwCancels++; },
      isPolicyError: (e) => e?.name === 'NotAllowedError' || e?.error === 'not-allowed',
    },
  };
  const wwCtx = vm.createContext({
    window: wwWindow,
    console,
    URL: { createObjectURL: () => 'blob:1', revokeObjectURL() {} },
  });
  vm.runInContext(fs.readFileSync(new URL('../../web/werewolf-audio.js', import.meta.url), 'utf8'), wwCtx);
  const wwGr = {
    active: true, voiceEnabled: true, experienceMode: 'voice', speedMs: 1800,
    ttsEnabledServer: false, ttsQueue: [], ttsSpokenKeys: new Set(), ttsAudioCache: new Map(),
    activeGame: {
      gameId: 'ww-1', gameType: 'werewolf',
      channels: { public: [{ id: 'e1', kind: 'moderator', text: '天亮请睁眼' }] },
      speeches: [],
    },
  };
  wwWindow.WerewolfAudio.replay(wwGr, 'ww-1', wwGr.activeGame.channels.public[0], {
    audio: () => ({}), render() {}, schedule() {},
  });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(wwCancels, 1);
  assert.equal(wwCalls.length, 1);
  assert.equal(wwCalls[0].text, '天亮请睁眼');
  assert.equal(wwCalls[0].preferVoicePattern?.test('Microsoft Xiaochen'), true);
});
