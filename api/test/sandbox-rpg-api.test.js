'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../src/lib/gameSandboxRpg');
const { MemoryStore, AzureStorageStore, resetStoreForTest, packMessagePayloadForTable } = require('../src/lib/store');
const { signSessionToken } = require('../src/lib/auth');
const api = require('../src/functions/games');

const request = (gameId = '', body = {}, memberId = 'owner') => ({
  params: { gameId }, url: `http://localhost/api/games/${gameId}`,
  headers: new Headers({ cookie: `hub_session=${signSessionToken(memberId)}` }),
  json: async () => body,
});
const hosts = [
  { hostId: 'assigned', online: true, adapterType: 'copilot-cli', models: ['alpha'] },
  { hostId: 'busy', online: true, adapterType: 'dsh', models: ['beta'], busy: true, activeTurnsCount: 2 },
  { hostId: 'idle', online: true, adapterType: 'dsh', models: ['gamma'], busy: false, activeTurnsCount: 0 },
];

async function fixture(fn) {
  const keys = ['HUB_SESSION_SECRET', 'HUB_OWNER_GITHUB_LOGIN', 'HUB_HOST_TOKENS_JSON'];
  const previous = keys.map((key) => process.env[key]);
  process.env.HUB_SESSION_SECRET = 'sandbox-api-test-secret-long-enough';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify(Object.fromEntries(hosts.map((h) => [h.hostId, `${h.hostId}-sandbox-token-long-enough`])));
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    for (const host of hosts) await store.upsertHost({ ...host, lastSeenAt: new Date().toISOString() });
    const game = engine.createSandboxGame({ memberId: 'owner', availableAgents: [hosts[0]] });
    await store.saveGame(game);
    await fn(store, game);
  } finally {
    resetStoreForTest(null);
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
  }
}

function reply(gameId, message, text = '{"text":"Hello","action":"waves"}', override = {}) {
  const hostId = override.hostId || message.hostId;
  return {
    params: { gameId },
    headers: new Headers({ authorization: `Bearer ${hostId}-sandbox-token-long-enough` }),
    json: async () => ({ turnId: message.turnId, seatId: message.payload.seatId, status: 'ok', text, ...override }),
  };
}

test('sandbox API catalog, templates, creation, director editing and ACL protect every entry point', () => fixture(async (store, game) => {
  const list = await api.handleListGames(request());
  assert.equal(list.jsonBody.catalog.some((g) => g.gameType === 'sandbox_rpg'), true);
  assert.equal(list.jsonBody.sandboxTemplates.length, 3);
  for (const templateId of engine.SANDBOX_TEMPLATES.map((t) => t.id)) {
    const created = await api.handleCreateGame(request('', { gameType: 'sandbox_rpg', templateId }));
    assert.equal(created.status, 201);
    assert.equal(created.jsonBody.game.viewMode, 'god');
    assert.ok(created.jsonBody.game.seats.every((s) => s.secretGoal));
  }
  assert.equal((await api.handleCreateGame(request('', { gameType: 'sandbox_rpg', customSeats: [] }))).status, 400);
  for (const action of [
    { type: 'whisper', seatId: 'seat_2', text: 'PRIVATE_API_MARKER', prioritize: true },
    { type: 'event', text: 'Rain', sceneState: 'Wet', seatId: 'seat_2' },
    { type: 'config', worldSetting: 'NEW_WORLD', seats: [{ seatId: 'seat_2', secretGoal: 'NEW_SECRET' }] },
    { type: 'nominate', seatId: 'seat_2' },
  ]) {
    const response = await api.handleGameAction(request(game.gameId, action));
    assert.equal(response.status, 200);
  }
  const view = (await api.handleGetGame(request(game.gameId))).jsonBody.game;
  assert.equal(view.sceneState, 'Wet');
  assert.equal(view.seats[1].secretGoal, 'NEW_SECRET');
  assert.equal(view.privateWhispers.seat_2[0].text, 'PRIVATE_API_MARKER');
  assert.doesNotMatch(JSON.stringify(view.channels.public), /PRIVATE_API_MARKER|NEW_SECRET/);
  for (const handler of [api.handleGetGame, api.handleStepGame, api.handleGameAction, api.handleDeleteGame, api.handleGameTts]) {
    const denied = await handler(request(game.gameId, { type: 'whisper', seatId: 'seat_1', text: 'bad' }, 'kid'),
      { env: { HUB_AZURE_SPEECH_KEY: 'test-key' } });
    assert.equal(denied.status, 403, handler.name);
    assert.doesNotMatch(JSON.stringify(denied), /PRIVATE_API_MARKER|NEW_SECRET/);
    const unauth = request(game.gameId);
    unauth.headers = new Headers();
    assert.equal((await handler(unauth)).status, 401, handler.name);
  }
  const stored = await store.getGame(game.gameId);
  stored.memberId = 'kid';
  await store.saveGame(stored);
  assert.equal((await api.handleGetGame(request(game.gameId))).jsonBody.game.seats[1].secretGoal, 'NEW_SECRET', 'authorized app owner is a director too');
}));

test('Copilot and DSH real dispatch isolate perspective and reject forged, duplicate and late replies', () => fixture(async (store, original) => {
  for (const host of [hosts[0], hosts[2]]) {
    const game = engine.createSandboxGame({ memberId: 'owner', availableAgents: [host] });
    game.seats[0].secretGoal = 'ACTOR_SECRET';
    game.seats[1].secretGoal = 'OTHER_SECRET';
    engine.applyDirectorAction(game, { type: 'whisper', seatId: 'seat_2', text: 'OTHER_WHISPER', prioritize: false });
    await store.saveGame(game);
    let lastReply;
    const response = await api.handleStepGame(request(game.gameId), {
      sendToGroupImpl: async ({ message }) => {
        assert.equal(message.type, 'game.turn');
        assert.equal(message.sessionId, `game_${game.gameId}_seat_1`);
        assert.equal(message.payload.executionMode, 'no_tools');
        assert.equal(message.payload.disableMcp, true);
        assert.equal(message.payload.disableSkills, true);
        assert.match(message.payload.prompt, /ACTOR_SECRET/);
        assert.doesNotMatch(message.payload.prompt, /OTHER_SECRET|OTHER_WHISPER/);
        assert.equal((await api.handleAgentReply(reply(game.gameId, message, 'Hello', { turnId: 'forged' }))).status, 409);
        const other = host.hostId === 'assigned' ? 'idle' : 'assigned';
        assert.equal((await api.handleAgentReply(reply(game.gameId, message, 'Hello', { hostId: other }))).status, 403);
        lastReply = reply(game.gameId, message);
        assert.equal((await api.handleAgentReply(lastReply)).status, 200);
        assert.equal((await api.handleAgentReply(lastReply)).status, 409);
        return { sent: true };
      },
    });
    assert.equal(response.status, 200);
    assert.equal(response.jsonBody.stepped, true);
    assert.equal(response.jsonBody.source, 'agent');
    assert.equal(response.jsonBody.game.speeches.length, 1);
    assert.equal(response.jsonBody.game.speeches[0].text, 'Hello');
    assert.equal((await api.handleAgentReply(lastReply)).status, 409);
  }
  assert.equal((await store.getGame(original.gameId)).round, 1);
}));

test('failover selects idle online nodes and explicit failures pause without fabricated dialogue', () => fixture(async (store, game) => {
  const dispatched = [];
  const response = await api.handleStepGame(request(game.gameId), {
    sendToGroupImpl: async ({ message }) => {
      dispatched.push(message.hostId);
      if (message.hostId === 'assigned') return { sent: false };
      assert.equal(message.payload.model, 'gamma');
      assert.equal((await api.handleAgentReply(reply(game.gameId, message, '纯文本对白'))).status, 200);
      return { sent: true };
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(dispatched, ['assigned', 'idle']);
  const before = (await store.getGame(game.gameId)).channels.public;
  const failed = await api.handleStepGame(request(game.gameId), { sendToGroupImpl: async () => ({ sent: false }) });
  assert.equal(failed.status, 502);
  assert.equal(failed.jsonBody.game.paused, true);
  assert.equal(failed.jsonBody.game.pendingTurn, null);
  assert.deepEqual((await store.getGame(game.gameId)).channels.public, before);
  for (const host of hosts) await store.deleteHost(host.hostId);
  const offline = await api.handleStepGame(request(game.gameId));
  assert.equal(offline.status, 502);
  assert.equal(offline.jsonBody.code, 'AGENT_TURN_FAILED');
}));

test('format correction retries safely without publishing malformed JSON', () => fixture(async (_store, game) => {
  let attempts = 0;
  const response = await api.handleStepGame(request(game.gameId), {
    sendToGroupImpl: async ({ message }) => {
      attempts++;
      const text = attempts === 1 ? '{"thought":"not dialogue"}' : '```json\n{"text":"Repaired","action":"smiles"}\n```';
      assert.equal((await api.handleAgentReply(reply(game.gameId, message, text))).status, 200);
      return { sent: true };
    },
  });
  assert.equal(attempts, 2);
  assert.equal(response.status, 200);
  assert.equal(response.jsonBody.game.speeches[0].text, 'Repaired');
}));

test('single-step stays paused during and after a turn/reopen; only explicit continuous steps persist playback', () => fixture(async (store) => {
  for (const continuous of [undefined, false, true]) {
    const game = engine.createSandboxGame({ memberId: 'owner', availableAgents: [hosts[0]] });
    await store.saveGame(game);
    const expectedPaused = continuous !== true;
    const thinkingStates = [];
    const result = await api.handleStepGame(request(game.gameId, { continuous }), {
      sendToGroupImpl: async ({ message }) => {
        const thinkingView = await api.handleGetGame(request(game.gameId));
        thinkingStates.push(thinkingView.jsonBody.game.paused);
        assert.equal((await api.handleAgentReply(reply(game.gameId, message))).status, 200);
        return { sent: true };
      },
    });
    assert.deepEqual(thinkingStates, [expectedPaused], 'opening during a manual turn must not enable autoplay');
    assert.equal(result.status, 200);
    assert.equal(result.jsonBody.game.speeches.length, 1);
    assert.equal(result.jsonBody.game.paused, expectedPaused);
    const reopened = await api.handleGetGame(request(game.gameId));
    assert.equal(reopened.jsonBody.game.paused, expectedPaused);
  }
}));

test('pending claims reject concurrent steps; every director intervention invalidates late application', () => fixture(async (store) => {
  for (const action of [
    { type: 'set_paused', paused: true },
    { type: 'event', text: 'New event', sceneState: 'New scene' },
    { type: 'whisper', seatId: 'seat_2', text: 'Private intervention' },
    { type: 'config', worldSetting: 'New world' },
  ]) {
    const game = engine.createSandboxGame({ memberId: 'owner', availableAgents: [hosts[0]] });
    await store.saveGame(game);
    let attempted = false;
    const response = await api.handleStepGame(request(game.gameId), {
      sendToGroupImpl: async ({ message }) => {
        assert.equal(attempted, false, 'no dispatch after cancellation');
        attempted = true;
        assert.equal((await api.handleStepGame(request(game.gameId))).status, 409);
        assert.equal((await api.handleGameAction(request(game.gameId, action))).status, 200);
        assert.equal((await api.handleAgentReply(reply(game.gameId, message))).status, 409);
        return { sent: false };
      },
    });
    assert.equal(response.status, 200);
    assert.equal(response.jsonBody.stepped, false);
    assert.equal(response.jsonBody.game.speeches.length, 0);
    assert.equal(response.jsonBody.game.pendingTurn, null);
  }
}));

test('sandbox store CAS rejects stale snapshots, including delete/recreate and Azure ETags', () => fixture(async (store, game) => {
  const a = await store.getGame(game.gameId);
  const b = await store.getGame(game.gameId);
  engine.applyDirectorAction(a, { type: 'whisper', seatId: 'seat_1', text: 'Retain me' });
  await store.saveGame(a);
  await assert.rejects(() => store.saveGame(b), { code: 'GAME_CONFLICT' });
  await store.deleteGame(game.gameId);
  await assert.rejects(() => store.saveGame(b), { code: 'GAME_CONFLICT' });

  const azure = Object.create(AzureStorageStore.prototype);
  azure._ensureInit = async () => {};
  const entities = new Map();
  let version = 0;
  azure.sessionsTable = {
    async createEntity(entity) {
      if (entities.has(entity.rowKey)) throw { statusCode: 409 };
      entities.set(entity.rowKey, { ...entity, etag: String(++version) });
    },
    async updateEntity(entity, _mode, { etag }) {
      if (entities.get(entity.rowKey)?.etag !== etag) throw { statusCode: 412 };
      entities.set(entity.rowKey, { ...entity, etag: String(++version) });
    },
    async getEntity(_partition, id) { return entities.get(id); },
  };
  await azure.saveGame(game);
  const first = await azure.getGame(game.gameId);
  const stale = await azure.getGame(game.gameId);
  engine.applyDirectorAction(first, { type: 'event', text: 'Retained event' });
  await azure.saveGame(first);
  await assert.rejects(() => azure.saveGame(stale), { code: 'GAME_CONFLICT' });
  assert.equal((await azure.getGame(game.gameId)).channels.public.at(-1).text, 'Retained event');
}));

test('maximum six-character history fits Table chunks without accumulating immutable snapshot blobs', () => {
  const game = engine.createSandboxGame({
    availableAgents: [hosts[0]], title: '题'.repeat(80),
    worldSetting: '世'.repeat(1800), toneRules: '调'.repeat(800), sceneState: '景'.repeat(1200),
    customSeats: Array.from({ length: 6 }, (_, index) => ({
      name: `${index}${'名'.repeat(39)}`, roleTitle: '角'.repeat(80),
      personality: '性'.repeat(500), publicBio: '传'.repeat(500), secretGoal: '秘'.repeat(600),
    })),
  });
  for (let turn = 0; turn < 60; turn++) {
    for (const seat of game.seats) {
      engine.applyDirectorAction(game, { type: 'whisper', seatId: seat.seatId, text: '私'.repeat(240), prioritize: false });
    }
    engine.submitAction(game, engine.getNextActionableSeat(game).seatId, { text: '话'.repeat(300), action: '动'.repeat(180) });
  }
  game.agentReplies = { test: { text: '回'.repeat(4000) } };
  const payload = JSON.stringify(game);
  assert.equal(game.channels.public.length, 48);
  assert.equal(Object.values(game.privateWhispers).flat().length, 48);
  assert.ok(Buffer.byteLength(payload) < 200000);
  const packed = packMessagePayloadForTable(payload);
  assert.equal(packed.mode, 'chunked');
  assert.ok(Object.values(packed.fields).filter((value) => typeof value === 'string').every((value) => value.length <= 28000));
});
