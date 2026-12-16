import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const source = fs.readFileSync(new URL('../../web/game-room.js', import.meta.url), 'utf8');
function declaration(name) {
  const start = source.search(new RegExp(`    (?:async )?function ${name}\\(`));
  assert.notEqual(start, -1, `${name} exists`);
  const end = source.indexOf('\n    }', start) + 6;
  return source.slice(start, end);
}
function fixture() {
  const game = { gameId: 'rpg', gameType: 'sandbox_rpg', revision: 1, phase: 'playing', paused: true };
  const gr = { active: true, view: 'match', activeGame: game, stepping: false, autoPlay: false };
  const requests = [];
  let schedules = 0;
  const sandbox = { state: { gameRoom: gr }, AbortController, renderGameRoom() {}, enqueueGameTtsForDiff() {},
    clearGameAutoPlayTimer() {}, pauseGameAutoPlay() { gr.autoPlay = false; },
    scheduleGameAutoPlay() { schedules++; },
    api: (url, options) => new Promise((resolve, reject) => requests.push({ url, options, resolve, reject })),
  };
  vm.createContext(sandbox);
  vm.runInContext(['acceptSandboxGame', 'submitSandboxAction', 'triggerGameAiStep'].map(declaration).join('\n'), sandbox);
  return { gr, requests, sandbox, scheduled: () => schedules };
}
const clone = (value) => JSON.parse(JSON.stringify(value));

for (const continuous of [false, true]) {
  test(`sandbox ${continuous ? 'continuous' : 'manual'} step sends its mode and preserves it when leaving/reopening`, async () => {
    const f = fixture();
    Object.assign(f.sandbox, {
      els: {}, stopGameTts() {}, seedGameTtsHistory() {}, syncGameQuery() {},
      enterGameRoomChrome() {}, renderSessions() {}, formatGameTopTitle: () => '角色扮演沙盒',
    });
    vm.runInContext(['openGameMatch', 'fetchGameById'].map(declaration).join('\n'), f.sandbox);
    f.gr.autoPlay = continuous;
    const step = f.sandbox.triggerGameAiStep();
    const request = f.requests.at(-1);
    const payload = JSON.parse(request.options.body);
    assert.equal(payload.continuous, continuous);
    const persisted = { ...f.gr.activeGame, revision: 2, paused: !payload.continuous };
    request.resolve({ game: persisted });
    await step;
    assert.equal(f.gr.autoPlay, continuous);
    Object.assign(f.gr, { active: false, view: 'lobby', autoPlay: false, activeGame: null });
    const reopen = f.sandbox.openGameMatch('rpg');
    assert.match(f.requests.at(-1).url, /^\/api\/games\/rpg\?view=/);
    f.requests.at(-1).resolve({ game: persisted });
    await reopen;
    assert.equal(f.gr.autoPlay, continuous);
    assert.equal(f.gr.activeGame.paused, !continuous);
  });
}

test('non-sandbox step payload retains its existing view-only contract', async () => {
  const f = fixture();
  f.gr.activeGame = { ...f.gr.activeGame, gameType: 'undercover', paused: false, phase: 'speaking' };
  const step = f.sandbox.triggerGameAiStep();
  const request = f.requests[0];
  assert.deepEqual(JSON.parse(request.options.body), { viewMode: 'blind' });
  request.resolve({ game: { ...f.gr.activeGame, revision: 2 } });
  await step;
});

test('director actions interrupt an in-flight step and a late stale response cannot roll the projection back', async () => {
  const f = fixture();
  const step = f.sandbox.triggerGameAiStep();
  assert.equal(f.gr.stepping, true);
  const action = f.sandbox.submitSandboxAction({ type: 'event', text: 'Interrupt' });
  assert.equal(f.requests.length, 2);
  assert.equal(JSON.parse(f.requests[1].options.body).text, 'Interrupt');
  f.requests[1].resolve({ game: { ...f.gr.activeGame, revision: 5, sceneState: 'new scene' } });
  assert.equal(await action, true);
  assert.equal(f.gr.stepping, true);
  f.requests[0].resolve({ game: { ...f.gr.activeGame, revision: 2, sceneState: 'stale scene' } });
  await step;
  assert.equal(f.gr.activeGame.revision, 5);
  assert.equal(f.gr.activeGame.sceneState, 'new scene');
  assert.equal(f.gr.stepping, false);
});

test('late action after leaving never replaces another game; errors are visible and pause local autoplay', async () => {
  const f = fixture();
  const action = f.sandbox.submitSandboxAction({ type: 'nominate', seatId: 'a' });
  f.gr.activeGame = { gameId: 'other', gameType: 'undercover', revision: 1 };
  f.requests[0].resolve({ game: { gameId: 'rpg', gameType: 'sandbox_rpg', revision: 9 } });
  assert.equal(await action, false);
  assert.equal(f.gr.activeGame.gameId, 'other');
  f.gr.activeGame = { gameId: 'rpg', gameType: 'sandbox_rpg', revision: 10 };
  f.gr.autoPlay = true;
  const failing = f.sandbox.submitSandboxAction({ type: 'event', text: 'try' });
  f.requests[1].reject(new Error('offline'));
  assert.equal(await failing, false);
  assert.equal(f.gr.autoPlay, false);
  assert.match(f.gr.error, /offline/);
});

test('concurrent director responses are revision-monotonic and do not clear in-flight status', async () => {
  const f = fixture();
  f.gr.stepping = true;
  const first = f.sandbox.submitSandboxAction({ type: 'whisper', seatId: 'a', text: 'secret' });
  const second = f.sandbox.submitSandboxAction({ type: 'config', sceneState: 'later' });
  f.requests[1].resolve({ game: { ...f.gr.activeGame, revision: 4, sceneState: 'later' } });
  await second;
  f.requests[0].resolve({ game: { ...f.gr.activeGame, revision: 3, sceneState: 'earlier' } });
  await first;
  assert.equal(f.gr.activeGame.revision, 4);
  assert.equal(f.gr.activeGame.sceneState, 'later');
  assert.equal(f.gr.stepping, true);
  assert.equal(f.gr.sandboxActions, 0);
});

test('late failed step after a director revision cannot apply an obsolete error projection', async () => {
  const f = fixture();
  const step = f.sandbox.triggerGameAiStep();
  f.gr.activeGame = { ...f.gr.activeGame, revision: 6, sceneState: 'director' };
  const err = Object.assign(new Error('old claim failed'), {
    code: 'AGENT_TURN_FAILED', data: { game: { ...clone(f.gr.activeGame), revision: 2, sceneState: 'old' } },
  });
  f.requests[0].reject(err);
  await step;
  assert.equal(f.gr.activeGame.revision, 6);
  assert.equal(f.gr.error, '');
});

test('creation routes sandbox template data without touching Undercover configuration and honors initial pause', async () => {
  const body = { gameType: 'sandbox_rpg', templateId: 'space_cats', customSeats: [{ hostId: 'dsh' }, { hostId: 'copilot' }] };
  const game = { ...body, gameId: 'created', revision: 1, phase: 'playing', paused: true };
  const gr = { activeGameType: 'sandbox_rpg', agents: [{ online: true, hostId: 'dsh' }], setupCustomSeats: ['unchanged'] };
  const requests = [];
  const sandbox = { state: { gameRoom: gr }, clearGameAutoPlayTimer() {}, renderGameRoom() {}, renderSessions() {},
    syncGameCustomSeats() { assert.fail('must not mutate Undercover seats'); },
    window: { SandboxRpg: { creationBody: () => body } }, stopGameTts() {}, seedGameTtsHistory() {},
    enqueueGameTtsForDiff() {}, syncGameQuery() {}, enterGameRoomChrome() {}, formatGameTopTitle: () => 'RPG',
    loadGameRoomList: async () => {}, scheduleGameAutoPlay() {},
    api: async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); return { game }; },
  };
  vm.createContext(sandbox);
  vm.runInContext(declaration('createAndOpenGame'), sandbox);
  await sandbox.createAndOpenGame();
  assert.equal(requests[0].url, '/api/games');
  assert.deepEqual(requests[0].body, body);
  assert.equal(gr.autoPlay, false);
  assert.equal(gr.activeGame, game);
  assert.deepEqual(gr.setupCustomSeats, ['unchanged']);
});

test('GameRoomController instantiates cleanly as a standalone global controller and handles sandbox actions', async () => {
  const requests = [];
  const gr = {
    active: true, view: 'match', activeGameType: 'sandbox_rpg',
    activeGame: { gameId: 'rpg-ctl', gameType: 'sandbox_rpg', revision: 1, phase: 'playing', paused: true },
    stepping: false, autoPlay: false, ttsQueue: [], ttsSpokenKeys: new Set(), ttsAudioCache: new Map(),
  };
  const sandbox = {
    window: {
      SandboxRpg: { captureFocus: () => null, restoreFocus() {}, renderMatch() {} },
      WerewolfStage: { cleanup() {} },
      WerewolfAudio: { stop() {}, enqueue() {}, accept() {} },
    },
    document: { visibilityState: 'visible', addEventListener() {}, createElement: () => ({ className: '', appendChild() {}, replaceChildren() {} }) },
    AbortController, setTimeout, clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  assert.equal(typeof sandbox.GameRoomController, 'function');
  const initialState = sandbox.GameRoomController.createInitialState();
  assert.equal(initialState.active, false);
  assert.equal(initialState.activeGameType, 'undercover');
  assert.equal(initialState.catalog.length, 3);
  const ctl = new sandbox.GameRoomController({
    state: { gameRoom: gr },
    els: { gameRoomView: { textContent: '', appendChild() {} } },
    api: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return { game: { ...gr.activeGame, revision: 2, sceneState: 'updated' } };
    },
    clearPendingReplyTo() {}, currentFavorites: () => ({}),
    embedMode: false, renderSessions() {}, syncGameQuery() {},
  });
  const ok = await ctl.submitSandboxAction({ type: 'event', text: 'Direct controller test' });
  assert.equal(ok, true, gr.error || 'submitSandboxAction returned false');
  assert.equal(requests.length, 1);
  assert.equal(gr.activeGame.revision, 2);
  assert.equal(gr.activeGame.sceneState, 'updated');
});
