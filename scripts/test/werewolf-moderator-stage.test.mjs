import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const web = new URL('../../web/', import.meta.url);
class Element {
  constructor() { this.children = []; this.attributes = {}; this.events = {}; this.isConnected = true; }
  append(...children) { this.children.push(...children); }
  appendChild(child) { this.children.push(child); return child; }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener(key, callback) { this.events[key] = callback; }
}
const all = (root) => [root, ...root.children.flatMap(all)];
const find = (root, name) => all(root).find((el) => el.className === name);

test('stage offers the shared compact emergency stop only during audio playback', () => {
  const window = {};
  const sandbox = { window, document: { createElement: () => new Element() }, clearInterval() {} };
  for (const file of ['dom-helpers.js', 'game-audio-controls.js', 'werewolf-stage.js']) {
    vm.runInNewContext(fs.readFileSync(new URL(file, web), 'utf8'), sandbox);
  }
  let stopped = 0;
  for (const ttsPlaying of [false, true]) {
    const shell = new Element();
    window.WerewolfStage.render(shell, { gameId: 'ww', phase: 'day_vote' },
      { ttsPlaying }, () => stopped++);
    const button = all(shell).find((el) => el.textContent === '⏹ 停止');
    assert.equal(Boolean(button), ttsPlaying);
    if (button) {
      assert.match(button.className, /game-audio-stop.*is-active/);
      button.events.click();
    }
  }
  assert.equal(stopped, 1);
});

test('stage clock updates in place, survives rerenders, reports paused in-flight work honestly, and cleans up', () => {
  let now = 10000;
  const timers = new Map();
  let sequence = 0;
  const window = {};
  const sandbox = {
    window, document: { createElement: () => new Element() },
    Date: { now: () => now },
    setInterval(callback, milliseconds) {
      assert.equal(milliseconds, 1000);
      timers.set(++sequence, callback);
      return sequence;
    },
    clearInterval(id) { timers.delete(id); },
  };
  vm.runInNewContext(fs.readFileSync(new URL('dom-helpers.js', web), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(new URL('werewolf-stage.js', web), 'utf8'), sandbox);
  const gr = { active: true, view: 'match', stepping: true, autoPlay: true };
  const game = {
    gameId: 'ww', revision: 3, phase: 'night_wolf_chat',
    channels: { public: [{ kind: 'moderator', text: '公开公告' }],
      wolf_private: [{ text: '不可泄漏' }] },
  };
  let shell = new Element();
  window.WerewolfStage.render(shell, game, gr);
  assert.equal(timers.size, 1);
  assert.match(shell.children[0].className, /is-thinking/);
  const initialStage = shell.children[0];
  now += 4000;
  [...timers.values()][0]();
  assert.equal(shell.children[0], initialStage);
  assert.match(find(shell, 'ww-stage-status').textContent, /已用 4 秒/);
  shell = new Element();
  gr.autoPlay = false;
  window.WerewolfStage.render(shell, game, gr);
  assert.equal(timers.size, 1);
  assert.match(find(shell, 'ww-stage-status').textContent, /已用 4 秒 · 返回后暂停推进/);
  assert.equal(find(shell, 'ww-stage-text').textContent, '公开公告');
  now += 3000;
  [...timers.values()][0]();
  assert.match(find(shell, 'ww-stage-status').textContent, /已用 7 秒/);
  gr.active = false;
  [...timers.values()][0]();
  assert.equal(timers.size, 0);
  assert.equal(gr.wwStageWork, null);
});

test('stage uses actual phase labels, highlights only moderator audio, and idle/human/finished work needs no interval', () => {
  let intervals = 0;
  const window = {};
  const sandbox = {
    window, document: { createElement: () => new Element() },
    clearInterval() {}, setInterval() { intervals++; },
  };
  vm.runInNewContext(fs.readFileSync(new URL('dom-helpers.js', web), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(new URL('werewolf-stage.js', web), 'utf8'), sandbox);
  for (const [phase, icon] of Object.entries({
    night_wolf_chat: '🌙', night_wolf_kill: '🌙', night_seer: '🌙', night_witch: '🌙',
    day_announce: '☀️', last_words: '☀️', hunter_shoot: '🔫', day_speech: '☀️',
    day_vote: '🗳️', pk_speech: '☀️', pk_vote: '🗳️', finished: '🏆',
  })) {
    const shell = new Element();
    window.WerewolfStage.render(shell, { gameId: 'ww', phase, round: 2 }, {
      ttsPlaying: true, ttsSpeakingKind: 'moderator', ttsSpeakingText: '正在主持',
    });
    assert.match(shell.children[0].className, /is-speaking/);
    assert.equal(find(shell, 'ww-stage-icon').textContent, icon);
    if (phase !== 'finished') {
      assert.equal(all(shell).some((el) => el.textContent?.includes(
        phase.startsWith('night_') ? '第 2 夜' : '第 2 天')), true);
    }
    assert.equal(find(shell, 'ww-stage-text').textContent, '正在主持');
    assert.equal(all(shell).some((el) => el.textContent?.includes('阶段进行中')), false);
  }
  const shell = new Element();
  window.WerewolfStage.render(shell, { gameId: 'ww', phase: 'day_vote', isHumanTurn: true },
    { stepping: true, ttsPlaying: true, ttsSpeakingKind: 'ai', wwAudioError: '请重试或切换文字' });
  assert.equal(shell.children[0].className.includes('is-speaking'), false);
  assert.equal(shell.children[0].className.includes('is-thinking'), false);
  assert.equal(find(shell, 'ww-stage-status').textContent, '等待你的行动');
  assert.equal(all(shell).find((el) => el.attributes.role === 'alert')?.textContent, '请重试或切换文字');
  assert.equal(intervals, 0);
});

test('moderator assets enforce CSP, bounded layout, reduced motion and clean URLs', () => {
  const html = fs.readFileSync(new URL('index.html', web), 'utf8');
  const css = [...html.matchAll(/<link\b[^>]*rel=["'](?:stylesheet|x-lazy-stylesheet)["'][^>]*href=["']\/(styles(?:-[a-z0-9-]+)?\.css)["'][^>]*>/gi)]
    .map((m) => fs.readFileSync(new URL(m[1], web), 'utf8'))
    .join('\n');
  for (const file of ['werewolf-stage.js', 'werewolf-audio.js']) {
    const source = fs.readFileSync(new URL(file, web), 'utf8');
    assert.doesNotMatch(source, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b|setAttribute\(['"](?:style|on\w+)['"]/);
    assert.match(html, new RegExp(`<script(?: type="text/x-lazy-script" data-lazy-group="game-room")? src="/${file.replace('.', '\\.')}"(?: defer)?>`));
    assert.ok(source.split('\n').length < 600);
  }
  assert.match(css, /\.ww-stage\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.ww-stage\.is-speaking \.ww-stage-icon\s*\{\s*animation:\s*none;/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]{0,160}\.ww-stage\.is-thinking \.ww-stage-icon\s*\{\s*animation:\s*none;/);
  assert.match(css, /\.ww-moderator-replay\s*\{[^}]*min-height:\s*36px;/);
});
