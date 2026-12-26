import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

class Element {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.events = {};
    this.attributes = {};
    this.value = '';
    this.textContent = '';
    this.className = '';
    this.classList = { add: (...names) => { this.className += ` ${names.join(' ')}`; } };
  }
  appendChild(child) { this.children.push(child); return child; }
  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, callback) { this.events[name] = callback; }
  emit(name) { return this.events[name]?.({ preventDefault() {} }); }
}

function fixture() {
  const sandbox = { window: {}, document: {
    createElement: (tag) => new Element(tag),
    createElementNS: (_, tag) => new Element(tag),
  } };
  vm.runInNewContext(fs.readFileSync(new URL('../../web/dom-helpers.js', import.meta.url), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(new URL('../../web/game-audio-controls.js', import.meta.url), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(new URL('../../web/werewolf.js', import.meta.url), 'utf8'), sandbox);
  const calls = [];
  const gr = {
    agents: [
      { hostId: 'copilot', online: true, adapterType: 'copilot-cli', models: ['alpha', 'beta'] },
      { hostId: 'dsh', online: true, adapterType: 'dsh', models: ['gamma'] },
      { hostId: 'offline', online: false, models: ['hidden'] },
    ],
    personas: [{ name: 'Logic' }], games: [], experienceMode: 'text', speedMs: 1800,
    setupSeatCount: 4, setupCustomSeats: [{ hostId: 'undercover-host' }],
  };
  const ctx = {
    gr, render() {}, models: (a) => a.models, adapterLabel: (a) => a.adapterType,
    title: () => 'Werewolf', seatName: (s) => s.model || s.label,
    humanAction: (payload) => { calls.push(payload); gr.stepping = true; },
    setView: (mode) => calls.push(mode),
    pause() {}, stopVoice() {}, unlockVoice() {}, schedule() {}, replay() {},
    setMode() {}, create() {}, open() {}, remove() {}, refresh() {}, clearFinished() {}, lobby() {},
  };
  return { ui: sandbox.window.WerewolfGame, ctx, calls, shell: new Element('main') };
}

function all(root, predicate) {
  return [root, ...root.children.flatMap((child) => all(child, () => true))].filter(predicate);
}
const text = (root) => [root.textContent, ...root.children.map(text)].join(' ');
const byTag = (root, tag) => all(root, (el) => el.tagName === tag);
const byText = (root, value) => all(root, (el) => el.textContent === value)[0];
const byLabel = (root, value) => all(root, (el) => el.attributes['aria-label'] === value)[0];
const plain = (value) => JSON.parse(JSON.stringify(value));

function game(overrides = {}) {
  return {
    gameType: 'werewolf', gameId: 'ww-1', revision: 12, phase: 'night_wolf_kill',
    round: 1, playMode: 'play', viewMode: 'player', mySeatId: 'seat_1', aliveCount: 9,
    seats: Array.from({ length: 9 }, (_, i) => ({
      seatId: `seat_${i + 1}`, seatNumber: i + 1, label: `Player ${i + 1}`, alive: true,
    })),
    channels: { public: [{ id: 'public-1', round: 1, phase: 'night_wolf_kill', text: 'Public notice' }] },
    isHumanTurn: true, allowedActions: {
      action: 'wolf_kill', validTargets: [{ seatId: 'seat_2', seatNumber: 2, label: 'Player 2' }],
      canSpeak: false, canVote: false, canSkip: false,
    },
    ...overrides,
  };
}

function render(f, g) {
  f.ctx.gr.activeGame = g;
  f.shell = new Element('main');
  f.ui.renderMatch(f.shell, g, f.ctx);
  return f.shell;
}

test('Werewolf stop button highlights active/queued audio and remains a usable idle control', () => {
  const f = fixture();
  let paused = 0;
  let stopped = 0;
  f.ctx.pause = () => paused++;
  f.ctx.stopVoice = () => stopped++;
  for (const phase of ['night_wolf_kill', 'finished']) {
    for (const [ttsPlaying, ttsQueue, active] of [[false, [], false], [true, [], true], [false, [{}], true]]) {
      Object.assign(f.ctx.gr, { ttsPlaying, ttsQueue, stepping: true });
      render(f, game({ phase }));
      const button = byText(f.shell, '⏹ 停止播报');
      assert.ok(button);
      assert.equal(button.className.includes('is-active'), active);
      assert.equal(Boolean(button.disabled), false);
      button.emit('click');
    }
  }
  assert.equal(paused, 6);
  assert.equal(stopped, 6);
});

test('nine-seat lobby mixes online adapter/model choices and preserves Undercover setup', () => {
  const f = fixture();
  f.ui.renderLobby(f.shell, f.ctx);
  assert.equal(f.ui.creationBody(f.ctx.gr).customSeats.length, 9);
  assert.deepEqual(new Set(f.ui.creationBody(f.ctx.gr).customSeats.map((s) => s.hostId)),
    new Set(['copilot', 'dsh']));
  assert.equal(byTag(f.shell, 'select').some((s) => s.children.some((o) => o.value === 'offline')), false);
  byText(f.shell, '我来玩 · 1 人 + 8 AI').emit('click');
  const body = plain(f.ui.creationBody(f.ctx.gr));
  assert.equal(body.seatCount, 9);
  assert.equal(body.humanSeatId, 'seat_1');
  assert.equal(body.customSeats.length, 8);
  assert.equal(f.ctx.gr.setupSeatCount, 4);
  assert.equal(f.ctx.gr.setupCustomSeats[0].hostId, 'undercover-host');
});

test('blind UI renders only projected public data without role inference or takeover', () => {
  const f = fixture();
  const g = game({ playMode: 'spectate', viewMode: 'blind', isHumanTurn: false, allowedActions: {} });
  render(f, g);
  assert.ok(text(f.shell).includes('Public notice'));
  assert.equal(text(f.shell).includes('狼人私聊'), false);
  assert.equal(byText(f.shell, '上帝视角'), undefined);
  assert.equal(all(f.shell, (e) => e.className.includes('ww-role')).length, 0);
  assert.equal(byTag(f.shell, 'button').some((b) => /接管|切为观战/.test(b.textContent)), false);
  g.canToggleGodView = true;
  render(f, g);
  assert.ok(byText(f.shell, '上帝视角'));
});

test('moderator timeline has labelled speaker replay and pause remains available during AI work', async () => {
  const f = fixture();
  f.ctx.gr.stepping = true;
  f.ctx.gr.autoPlay = true;
  let paused = false;
  f.ctx.pause = () => { paused = true; };
  f.ctx.action = () => { throw new Error('must not race in-flight AI step'); };
  render(f, game({ isHumanTurn: false, channels: { public: [
    { id: 'we_1', kind: 'moderator', text: '天黑请闭眼', phase: 'night_wolf_kill' },
  ] } }));
  const pause = byText(f.shell, '暂停推进');
  assert.equal(pause.disabled, false);
  await pause.emit('click');
  assert.equal(paused, true);
  const replay = byLabel(f.shell, '重播裁判公告');
  assert.ok(replay);
  replay.emit('click');
});

test('non-policy audio failure offers explicit retry instead of a misleading gesture unlock', () => {
  const f = fixture();
  f.ctx.gr.experienceMode = 'voice';
  f.ctx.gr.wwAudioError = '语音播放失败。请重试或切换文字。';
  let retries = 0;
  f.ctx.unlockVoice = () => { retries++; };
  render(f, game());
  assert.equal(byText(f.shell, '点击开启声音'), undefined);
  const retry = byText(f.shell, '重试播报');
  assert.equal(retry.disabled, false);
  retry.emit('click');
  assert.equal(retries, 1);
});

test('participant and finished views display supplied roles and every supplied channel only', () => {
  const f = fixture();
  const g = game({
    myRole: 'seer',
    channels: { public: [], role_private: { seat_1: [{ text: 'Your check result' }] } },
  });
  render(f, g);
  assert.ok(text(f.shell).includes('你的身份：预言家'));
  assert.ok(text(f.shell).includes('Your check result'));
  assert.equal(text(f.shell).includes('狼人私聊'), false);
  g.phase = 'finished';
  g.winner = 'wolf';
  g.channels.wolf_private = [{ text: 'Wolf team discussion' }];
  g.channels.god_log = [{ text: 'Complete resolution' }];
  g.channels.role_private.seat_2 = [{ text: 'Another role result' }];
  g.seats[0].role = 'seer';
  render(f, g);
  for (const value of ['Wolf team discussion', 'Complete resolution', 'Another role result']) {
    assert.ok(text(f.shell).includes(value));
  }
  assert.equal(byTag(f.shell, 'details').every((el) => el.open), true);
  assert.equal(byTag(f.shell, 'form').length, 0);
  assert.equal(all(f.shell, (e) => e.className.includes('ww-role')).length, 1);
});

test('target actions submit only allowed targets with revision and block duplicate/stale submissions', () => {
  for (const action of ['wolf_kill', 'seer_check', 'hunter_shoot', 'vote']) {
    const f = fixture();
    const g = game();
    g.allowedActions.action = action;
    render(f, g);
    const target = byLabel(f.shell, '行动目标');
    assert.deepEqual(target.children.map((o) => o.value), ['', 'seat_2']);
    target.value = 'seat_2';
    target.emit('change');
    byTag(f.shell, 'form')[0].emit('submit');
    assert.deepEqual(plain(f.calls[0]), { action, revision: 12, targetSeatId: 'seat_2' });
    byTag(f.shell, 'form')[0].emit('submit');
    assert.equal(f.calls.length, 1);
    f.ctx.gr.stepping = false;
    f.ctx.gr.activeGame = { ...g, revision: 13 };
    byTag(f.shell, 'form')[0].emit('submit');
    assert.equal(f.calls.length, 1);
  }
});

test('public speech, last words, and wolf chat use distinct server-approved actions', () => {
  for (const action of ['speak', 'last_words', 'wolf_chat']) {
    const f = fixture();
    const g = game({ allowedActions: { action, canSkip: true } });
    render(f, g);
    const input = byTag(f.shell, 'textarea')[0];
    input.value = '  Test message  ';
    input.emit('input');
    byTag(f.shell, 'form')[0].emit('submit');
    assert.deepEqual(plain(f.calls[0]), { action, revision: 12, text: 'Test message' });
  }
  const f = fixture();
  render(f, game({ allowedActions: { action: 'hunter_shoot', canSkip: true, validTargets: [] } }));
  byText(f.shell, '不开枪').emit('click');
  assert.deepEqual(plain(f.calls[0]), { action: 'hunter_shoot', revision: 12 });
});

test('witch controls hide exhausted antidote victim, prevent self-save, and submit one potion', () => {
  const f = fixture();
  const g = game({
    phase: 'night_witch', myRole: 'witch',
    allowedActions: {
      action: 'witch_action', canSave: true, canPoison: true, canSkip: true,
      witchVictimSeatId: 'seat_1',
      validTargets: [{ seatId: 'seat_2', seatNumber: 2, label: 'Player 2' }],
    },
  });
  render(f, g);
  let potion = byLabel(f.shell, '女巫用药方式');
  assert.equal(potion.children.some((o) => o.value === 'save'), false);
  g.allowedActions.witchVictimSeatId = 'seat_3';
  render(f, g);
  potion = byLabel(f.shell, '女巫用药方式');
  assert.ok(potion.children.some((o) => o.value === 'save'));
  potion.value = 'poison';
  potion.emit('change');
  const target = byLabel(f.shell, '毒药目标');
  target.value = 'seat_2';
  target.emit('change');
  byTag(f.shell, 'form')[0].emit('submit');
  assert.deepEqual(plain(f.calls[0]), {
    action: 'witch_action', revision: 12, save: false, poisonTargetSeatId: 'seat_2',
  });
  f.ctx.gr.stepping = false;
  potion.value = 'save';
  potion.emit('change');
  byTag(f.shell, 'form')[0].emit('submit');
  assert.deepEqual(plain(f.calls[1]), { action: 'witch_action', revision: 12, save: true });
  f.ctx.gr.stepping = false;
  g.allowedActions.canSave = false;
  render(f, g);
  assert.equal(byLabel(f.shell, '女巫用药方式').children.some((o) => o.value === 'save'), false);
  assert.equal(text(f.shell).includes('救 #3'), false);
});

test('Werewolf pacing honors pause and human turns without changing Undercover auto-advance', () => {
  const app = fs.readFileSync(new URL('../../web/game-room.js', import.meta.url), 'utf8');
  const start = app.indexOf('    function scheduleGameAutoPlay()');
  const end = app.indexOf('\n    function bindEvents()', start);
  assert.ok(start > 0 && end > start);
  const scheduled = [];
  const gr = {
    active: true, view: 'match', activeGame: game({ isHumanTurn: false }),
    autoPlay: false, voiceEnabled: false, speedMs: 1800,
  };
  const sandbox = {
    state: { gameRoom: gr }, document: { visibilityState: 'visible' },
    clearGameAutoPlayTimer() {}, pauseGameAutoPlay() {}, triggerGameAiStep() {},
    setTimeout: (_, delay) => scheduled.push(delay),
  };
  vm.createContext(sandbox);
  vm.runInContext(`${app.slice(start, end)}; this.schedule = scheduleGameAutoPlay;`, sandbox);
  sandbox.schedule();
  assert.equal(scheduled.length, 0);
  gr.autoPlay = true;
  sandbox.schedule();
  assert.equal(scheduled.length, 1);
  gr.activeGame.isHumanTurn = true;
  sandbox.schedule();
  assert.equal(scheduled.length, 1);
  gr.activeGame.isHumanTurn = false;
  gr.activeGame.paused = true;
  sandbox.schedule();
  assert.equal(scheduled.length, 1);
  gr.activeGame = game({ gameType: 'undercover', phase: 'speaking', isHumanTurn: false });
  gr.autoPlay = false;
  sandbox.schedule();
  assert.equal(scheduled.length, 2);
});

test('human controller posts the exact revisioned contract and applies only projected responses', async () => {
  const app = fs.readFileSync(new URL('../../web/game-room.js', import.meta.url), 'utf8');
  const start = app.indexOf('    async function submitWerewolfHumanAction(payload)');
  const end = app.indexOf('\n    const GAME_CUSTOM_WORD_PRESETS', start);
  assert.ok(start > 0 && end > start);
  const requests = [];
  const projected = game({ revision: 13, isHumanTurn: false });
  const gr = { activeGame: game(), spectatorViewMode: 'god' };
  const sandbox = {
    state: { gameRoom: gr },
    clearGameAutoPlayTimer() {}, renderGameRoom() {}, enqueueGameTtsForDiff() {},
    scheduleGameAutoPlay() {},
    api: async (url, options) => {
      requests.push({ url, ...options });
      return { game: projected };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${app.slice(start, end)}; this.submit = submitWerewolfHumanAction;`, sandbox);
  const payload = { action: 'wolf_kill', targetSeatId: 'seat_2', revision: 12 };
  await sandbox.submit(payload);
  assert.deepEqual(JSON.parse(requests[0].body), payload);
  assert.equal(requests[0].url, '/api/games/ww-1/human-action');
  assert.equal(gr.activeGame, projected);
  assert.equal(gr.stepping, false);
  await sandbox.submit(payload);
  assert.equal(requests.length, 1);
});

test('game.changed refreshes the active projection, coalesces revisions, and waits for pending actions', async () => {
  const app = fs.readFileSync(new URL('../../web/game-room.js', import.meta.url), 'utf8');
  const start = app.indexOf('    function queueGameViewRefresh(payload)');
  const end = app.indexOf('\n    function clearGameAutoPlayTimer()', start);
  assert.ok(start > 0 && end > start);
  const timers = [];
  const requests = [];
  const gr = {
    active: true, view: 'match', activeGame: game(), stepping: true, spectatorViewMode: 'god',
  };
  const projection = game({ revision: 15, channels: { public: [{ text: 'Fresh projected notice' }] } });
  const sandbox = {
    state: { gameRoom: gr }, setTimeout: (callback) => { timers.push(callback); return timers.length; },
    enqueueGameTtsForDiff() {}, renderGameRoom() {}, scheduleGameAutoPlay() {},
    api: async (url) => { requests.push(url); return { game: projection }; },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${app.slice(start, end)}; this.queue = queueGameViewRefresh;`, sandbox);
  sandbox.queue({ gameId: 'other-game', revision: 20 });
  sandbox.queue({ gameId: 'ww-1', revision: 11 });
  assert.equal(timers.length, 0);
  sandbox.queue({ gameId: 'ww-1', revision: 13 });
  sandbox.queue({ gameId: 'ww-1', revision: 15 });
  assert.equal(timers.length, 1);
  await timers.shift()();
  assert.equal(requests.length, 0);
  gr.stepping = false;
  await timers.shift()();
  assert.equal(requests[0], '/api/games/ww-1?view=auto');
  assert.equal(gr.activeGame, projection);
  await timers.shift()();
  assert.equal(gr.pendingGameRefresh, null);
});
