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
  const css = [...html.matchAll(/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']\/(styles(?:-[a-z0-9-]+)?\.css)["'][^>]*>/gi)]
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
