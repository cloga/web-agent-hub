import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

class Element {
  constructor(tagName) {
    Object.assign(this, { tagName, children: [], events: {}, attributes: {}, value: '', textContent: '', isConnected: true });
    this.classList = { add: (...names) => { this.className = `${this.className || ''} ${names.join(' ')}`; } };
  }
  append(...children) { this.children.push(...children); }
  appendChild(child) { this.children.push(child); return child; }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, callback) { this.events[name] = callback; }
  emit(name) { return this.events[name]?.({ preventDefault() {} }); }
}
const all = (root) => [root, ...root.children.flatMap(all)];
const label = (root, value) => all(root).find((el) => el.attributes['aria-label'] === value);
const button = (root, value) => all(root).find((el) => el.tagName === 'button' && el.textContent === value);
const text = (root) => all(root).map((el) => el.textContent || '').join(' ');
const plain = (value) => JSON.parse(JSON.stringify(value));
const read = (file) => fs.readFileSync(new URL(`../../web/${file}`, import.meta.url), 'utf8');

function fixture() {
  let now = 10000;
  const timers = new Map();
  let timer = 0;
  const sandbox = { window: {}, document: { createElement: (tag) => new Element(tag) },
    Date: { now: () => now, parse: Date.parse }, clearInterval: (id) => timers.delete(id),
    setInterval: (fn) => { timers.set(++timer, fn); return timer; } };
  for (const file of ['dom-helpers.js', 'game-audio-controls.js', 'werewolf-stage.js', 'sandbox-rpg.js']) {
    vm.runInNewContext(read(file), sandbox);
  }
  const calls = [];
  const gr = {
    active: true, view: 'match', autoPlay: false, experienceMode: 'text', speedMs: 1800, games: [],
    agents: [{ hostId: 'copilot', online: true, models: ['alpha', 'beta'] },
      { hostId: 'dsh', online: true, models: ['gamma'] }, { hostId: 'offline', online: false, models: ['hidden'] }],
    sandboxTemplates: ['space_cats', 'forest_academy', 'rainbow_detectives'].map((id) => ({
      id, title: id, worldSetting: `world-${id}`, toneRules: 'safe', sceneState: 'opening',
      customSeats: [{ name: 'Cat', roleTitle: 'Pilot', personality: 'brave', publicBio: 'flies',
        secretGoal: 'find cheese', voice: 'voice-a' }, { name: 'Fox', roleTitle: 'Medic', secretGoal: 'help' }],
    })),
  };
  const ctx = { gr, render() {}, models: (a) => a.models, adapterLabel: () => 'Agent',
    create: () => calls.push('create'), action: async (p) => { calls.push(plain(p)); return true; },
    step: () => calls.push('step'), pause: () => { gr.autoPlay = false; calls.push('pause'); },
    replay: (...args) => calls.push(args), setMode: (mode) => calls.push(mode),
    stopVoice: () => calls.push('stop'), unlockVoice() {}, schedule() {},
    refresh() {}, open() {}, remove() {}, lobby() {} };
  return { ui: sandbox.window.SandboxRpg, ctx, calls, timers, tick: (ms) => {
    now += ms; for (const fn of timers.values()) fn();
  } };
}
function game(overrides = {}) {
  return { gameType: 'sandbox_rpg', gameId: 'rpg-1', revision: 1, round: 1, phase: 'playing', paused: true,
    title: 'Space', worldSetting: 'station', toneRules: 'gentle', sceneState: 'bridge',
    seats: [{ seatId: 's1', seatNumber: 1, name: 'Cat', roleTitle: 'Pilot', secretGoal: 'cheese' },
      { seatId: 's2', seatNumber: 2, name: 'Fox', roleTitle: 'Medic', secretGoal: 'help' }],
    channels: { public: [{ id: 'e1', kind: 'moderator', text: 'Door opens' },
      { id: 'e2', kind: 'speech', seatId: 's1', text: 'Hello', action: 'waves' }] },
    speeches: [{ id: 'e2', kind: 'speech', seatId: 's1', text: 'Hello', action: 'waves' }],
    privateWhispers: { s1: [{ id: 'w1', kind: 'whisper', seatId: 's1', text: 'secret hint' }] },
    directorTimeline: [{ id: 'e1', kind: 'moderator', text: 'Door opens' },
      { id: 'w1', kind: 'whisper', seatId: 's1', text: 'secret hint' },
      { id: 'e2', kind: 'speech', seatId: 's1', text: 'Hello', action: 'waves' }],
    nextActionableSeatId: 's1', pendingTurn: null, ...overrides };
}
function render(f, g = game()) {
  f.ctx.gr.activeGame = g;
  const shell = new Element('main');
  f.ui.renderMatch(shell, g, f.ctx);
  return shell;
}
function fill(root, name, value) {
  const el = label(root, name);
  assert.ok(el, `missing ${name}`);
  el.value = value;
  el.emit('input');
  el.emit('change');
  return el;
}

test('three-game switcher and editable template lobby use only online agents; seats stay between 2 and 6', () => {
  const f = fixture();
  let shell = new Element('main');
  f.ui.renderSwitcher(shell, f.ctx);
  for (const name of ['谁是卧底', '九人狼人杀', '角色扮演沙盒']) assert.ok(button(shell, name));
  f.ui.renderLobby(shell, f.ctx);
  button(shell, 'forest_academy').emit('click');
  shell = new Element('main');
  f.ui.renderLobby(shell, f.ctx);
  fill(shell, '世界设定', 'edited world');
  fill(shell, '角色 1 · 秘密目标', 'edited secret');
  fill(shell, '角色 1 · 在线节点', 'dsh');
  shell = new Element('main'); f.ui.renderLobby(shell, f.ctx);
  const body = plain(f.ui.creationBody(f.ctx.gr));
  assert.equal(body.templateId, 'forest_academy');
  assert.equal(body.worldSetting, 'edited world');
  assert.equal(body.customSeats[0].secretGoal, 'edited secret');
  assert.equal(body.customSeats[0].hostId, 'dsh');
  assert.equal(body.customSeats[0].model, 'gamma');
  assert.equal(all(shell).some((el) => el.tagName === 'option' && el.value === 'offline'), false);
  for (let i = 0; i < 8; i++) {
    button(shell, '添加角色').emit('click');
    shell = new Element('main'); f.ui.renderLobby(shell, f.ctx);
  }
  assert.equal(f.ui.creationBody(f.ctx.gr).customSeats.length, 6);
  for (let i = 0; i < 8; i++) {
    button(shell, '移除角色 1').emit('click');
    shell = new Element('main'); f.ui.renderLobby(shell, f.ctx);
  }
  assert.equal(f.ui.creationBody(f.ctx.gr).customSeats.length, 2);
});

test('director timeline preserves private chronology but never offers private replay; actor cards expose secrets', () => {
  const f = fixture();
  const shell = render(f);
  assert.match(text(shell), /cheese/);
  assert.match(text(shell), /secret hint/);
  assert.match(text(shell), /waves/);
  assert.ok(label(shell, '重播公开记录 e1'));
  assert.ok(label(shell, '重播公开记录 e2'));
  assert.equal(label(shell, '重播公开记录 w1'), undefined);
  assert.ok(text(shell).includes('私密'));
  const timeline = label(shell, '导演时间线');
  assert.ok(text(timeline).indexOf('Door opens') < text(timeline).indexOf('secret hint'));
  assert.ok(text(timeline).indexOf('secret hint') < text(timeline).indexOf('Hello'));
});

test('event, whisper and world drafts survive status rerenders and game changes without leaking between games', async () => {
  const f = fixture();
  let shell = render(f);
  fill(shell, '公开事件', 'A comet');
  fill(shell, '悄悄话内容', 'Look left');
  fill(shell, '世界设定', 'new world');
  shell = render(f, game({ revision: 2 }));
  assert.equal(label(shell, '公开事件').value, 'A comet');
  assert.equal(label(shell, '悄悄话内容').value, 'Look left');
  assert.equal(label(shell, '世界设定').value, 'new world');
  await label(shell, '公开事件表单').emit('submit');
  assert.deepEqual(f.calls.at(-1), { type: 'event', text: 'A comet' });
  shell = render(f);
  await label(shell, '悄悄话表单').emit('submit');
  assert.deepEqual(f.calls.at(-1), { type: 'whisper', seatId: 's1', text: 'Look left', prioritize: true });
  shell = render(f, game({ gameId: 'other' }));
  assert.equal(label(shell, '公开事件').value, '');
  assert.equal(label(shell, '世界设定').value, 'station');
  shell = render(f);
  assert.equal(label(shell, '世界设定').value, 'new world');
});

test('in-flight controls can interrupt; paused manual step does not unpause the game; stop remains shared', async () => {
  const f = fixture();
  Object.assign(f.ctx.gr, { stepping: true, autoPlay: true, ttsPlaying: true });
  let shell = render(f, game({ paused: false }));
  assert.equal(button(shell, '暂停推进').disabled, false);
  await button(shell, '暂停推进').emit('click');
  assert.ok(f.calls.some((c) => c?.type === 'set_paused' && c.paused));
  assert.equal(button(shell, '提名 Cat').disabled, false);
  await button(shell, '提名 Cat').emit('click');
  assert.deepEqual(f.calls.at(-1), { type: 'nominate', seatId: 's1' });
  button(shell, '⏹ 停止播报').emit('click');
  assert.ok(f.calls.includes('stop'));
  f.ctx.gr.stepping = false;
  f.calls.length = 0;
  shell = render(f);
  await button(shell, '单步推进').emit('click');
  assert.ok(f.calls.includes('step'));
  assert.equal(f.calls.some((c) => c?.type === 'set_paused' && !c.paused), false);
});

test('single-step explicitly clears continuous mode before dispatch; only automatic mode enables it', async () => {
  const f = fixture();
  f.ctx.gr.autoPlay = true;
  f.ctx.pause = () => f.calls.push('pause');
  f.ctx.step = () => { assert.equal(f.ctx.gr.autoPlay, false); };
  let shell = render(f, game({ paused: false }));
  await button(shell, '单步推进').emit('click');
  f.ctx.gr.autoPlay = false;
  let scheduled = 0;
  f.ctx.schedule = () => { assert.equal(f.ctx.gr.autoPlay, true); scheduled++; };
  shell = render(f);
  await button(shell, '自动推进').emit('click');
  assert.equal(scheduled, 1);
  assert.ok(f.calls.some((call) => call?.type === 'set_paused' && call.paused === false));
});

test('world and actor editors send only dirty fields; failed submissions retain their drafts', async () => {
  const f = fixture();
  let shell = render(f);
  fill(shell, '世界设定', 'edited world');
  fill(shell, 'Cat · 秘密目标', 'new secret');
  shell = render(f, game({ title: 'Remote title', revision: 3 }));
  await label(shell, '世界配置表单').emit('submit');
  assert.deepEqual(f.calls.at(-1), { type: 'config', worldSetting: 'edited world' });
  await label(shell, '编辑角色 s1').emit('submit');
  assert.deepEqual(f.calls.at(-1), { type: 'config', seats: [{ seatId: 's1', secretGoal: 'new secret' }] });
  f.ctx.action = async () => false;
  fill(shell, '公开事件', 'keep on failure');
  await label(shell, '公开事件表单').emit('submit');
  shell = render(f);
  assert.equal(label(shell, '公开事件').value, 'keep on failure');
  fill(shell, '公开事件', '   ');
  let sent = false;
  f.ctx.action = async () => { sent = true; };
  await label(shell, '公开事件表单').emit('submit');
  assert.equal(sent, false);
});

test('thinking/speaking elapsed clock updates in place and the shared stage cleanup clears its interval', () => {
  const f = fixture();
  f.ctx.gr.stepping = true;
  let shell = render(f);
  f.tick(4000);
  assert.match(label(shell, '当前演员状态').textContent, /Cat.*思考.*4 秒/);
  shell = render(f, game({ revision: 2 }));
  assert.match(label(shell, '当前演员状态').textContent, /4 秒/);
  Object.assign(f.ctx.gr, { stepping: false, ttsPlaying: true, ttsSpeakingSeatId: 's2',
    ttsSpeakingKey: 'sandbox:rpg-1:e2', ttsSpeakingText: 'Hello' });
  shell = render(f);
  f.tick(2000);
  assert.match(label(shell, '当前演员状态').textContent, /Fox.*播报.*2 秒/);
  assert.equal(f.timers.size, 1);
  f.ctx.gr.active = false;
  f.tick(1000);
  assert.equal(f.timers.size, 0);
});

test('sandbox public audio IDs are namespaced and private replay is rejected at the shared boundary', () => {
  const window = {};
  vm.runInNewContext(read('werewolf-audio.js'), { window });
  const gr = { active: false, ttsQueue: [], ttsAudioCache: new Map(), voiceEnabled: true, experienceMode: 'voice' };
  const g = game(); gr.activeGame = g;
  window.WerewolfAudio.seed(gr, g, { fresh: true });
  window.WerewolfAudio.enqueue(gr, g, {});
  assert.deepEqual(plain(gr.ttsQueue.map((e) => e.key)), ['sandbox:rpg-1:e1', 'sandbox:rpg-1:e2']);
  assert.equal(gr.ttsQueue.some((e) => e.text.includes('secret')), false);
  const before = gr.ttsQueue.length;
  window.WerewolfAudio.replay(gr, g.gameId, g.privateWhispers.s1[0], {});
  assert.equal(gr.ttsQueue.length, before);
  window.WerewolfAudio.replay(gr, 'other', { id: 'e1', kind: 'moderator', text: 'spoof' }, {});
  assert.equal(gr.ttsQueue.length, before);
  window.WerewolfAudio.seed(gr, g);
  gr.ttsQueue = [];
  window.WerewolfAudio.enqueue(gr, g, {});
  assert.equal(gr.ttsQueue.length, 0);
});

test('open-ended sandbox audio prunes old event windows, queues and blob URLs but retains the current line', () => {
  const revoked = [];
  const window = {};
  vm.runInNewContext(read('werewolf-audio.js'), { window, URL: { revokeObjectURL: (url) => revoked.push(url) } });
  const gr = { active: false, ttsQueue: [], ttsAudioCache: new Map(), voiceEnabled: true, experienceMode: 'voice' };
  let g = game({ channels: { public: [] }, speeches: [] });
  window.WerewolfAudio.seed(gr, g, { fresh: true });
  const history = [];
  for (let i = 0; i < 300; i++) {
    history.push({ id: `e${i}`, kind: 'moderator', text: `Public event ${i}` });
    g = { ...g, channels: { public: history.slice(-48) } };
    gr.activeGame = g;
    gr.ttsAudioCache.set(`sandbox:rpg-1:e${i}`, `blob:${i}`);
    window.WerewolfAudio.enqueue(gr, g, {});
    if (i === 0) Object.assign(gr, { ttsPlaying: true, ttsSpeakingKey: 'sandbox:rpg-1:e0' });
    assert.ok(gr.ttsAudioCache.size <= 49);
    assert.ok(gr.ttsSpokenKeys.size <= 49);
    assert.ok(gr.ttsQueue.length <= 49);
  }
  assert.ok(gr.ttsAudioCache.has('sandbox:rpg-1:e0'));
  assert.equal(gr.ttsQueue[0].key, 'sandbox:rpg-1:e0');
  assert.equal(revoked.includes('blob:0'), false);
  assert.ok(revoked.includes('blob:1'));
  window.WerewolfAudio.stop(gr);
  assert.equal(gr.ttsAudioCache.size, 48);
  assert.equal(gr.ttsSpokenKeys.size, 48);
  assert.equal(gr.ttsQueue.length, 0);
  assert.equal(revoked.filter((url) => url === 'blob:0').length, 1);
});
