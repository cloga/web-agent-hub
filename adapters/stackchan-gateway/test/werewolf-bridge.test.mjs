import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import { describe, it } from 'node:test';

import { isValidGameId, createWerewolfClient } from '../src/werewolfClient.mjs';
import { createSpeechProvider } from '../src/speech.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';
import {
  MODERATOR_VOICE,
  AZURE_MODERATOR_VOICE,
  mapWerewolfVoiceToProvider,
  resolveWerewolfTtsProvider,
  canUseDirectWerewolfSpeech,
  computeSeatPanAngle,
  formatWerewolfSubtitlePrefix,
  buildWerewolfHudPayload,
  extractPublicNarrationItems,
  coalesceConsecutiveModeratorItems,
  parseWerewolfVoiceAction,
  buildHumanTurnPrompt,
  createWerewolfController,
} from '../src/werewolfBridge.mjs';

function makeJsonResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    async text() {
      return text;
    },
    async json() {
      return JSON.parse(text);
    },
    async arrayBuffer() {
      const buf = Buffer.from(text, 'utf8');
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

function makeBinaryResponse(status, bytes, contentType = 'audio/mpeg') {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': contentType }),
    async text() {
      return buf.toString('utf8');
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

function makeSampleGame(overrides = {}) {
  return {
    gameId: 'ww_game_01',
    phase: 'day_discuss',
    round: 1,
    revision: 3,
    paused: false,
    isHumanTurn: false,
    mySeatId: 'seat_1',
    seatCount: 9,
    seats: [
      { seatId: 'seat_1', seatNumber: 1, name: '1号玩家', voice: 'zh-CN-YunxiNeural' },
      { seatId: 'seat_5', seatNumber: 5, name: '5号玩家', voice: 'zh-CN-XiaoxiaoNeural' },
      { seatId: 'seat_9', seatNumber: 9, name: '9号玩家', voice: 'zh-CN-YunjianNeural' },
    ],
    speeches: [
      { id: 'sp_1', seatId: 'seat_1', seatNumber: 1, voice: 'zh-CN-YunxiNeural' },
      { id: 'sp_9', seatId: 'seat_9', seatNumber: 9, voice: 'zh-CN-YunjianNeural' },
    ],
    channels: {
      public: [
        { id: 'mod_night', kind: 'moderator', text: '天黑请闭眼。' },
        { id: 'mod_dead', kind: 'moderator', text: '昨晚 2 号倒牌。' },
        { id: 'sp_1', kind: 'speech', seatId: 'seat_1', text: '我是好人，先过。' },
        { id: 'ignored_evt', kind: 'system', text: 'internal non-speech event' },
        { id: 'sp_9', kind: 'speech', seatId: 'seat_9', text: '我认为 3 号像狼。' },
        { id: 'mod_win', kind: 'moderator', text: '好人阵营获胜，游戏结束！' },
      ],
      wolf_private: [
        { id: 'wolf_1', kind: 'speech', seatId: 'seat_3', text: 'SECRET: 今晚刀 2 号。' },
      ],
      role_private: [
        { id: 'seer_1', kind: 'moderator', text: 'SECRET: 3 号是狼人。' },
      ],
      god_log: [
        { id: 'god_1', kind: 'moderator', text: 'SECRET: 全部身份列表。' },
      ],
    },
    ...overrides,
  };
}

describe('werewolfClient', () => {
  it('validates gameId strictly and rejects unsafe paths', () => {
    assert.equal(isValidGameId('ww_game-01:live.2'), true);
    assert.equal(isValidGameId(''), false);
    assert.equal(isValidGameId('.'), false);
    assert.equal(isValidGameId('..'), false);
    assert.equal(isValidGameId('../secret'), false);
    assert.equal(isValidGameId('a/b'), false);
    assert.equal(isValidGameId('game with space'), false);
    assert.equal(isValidGameId(null), false);
    assert.equal(isValidGameId('a'.repeat(129)), false);
  });

  it('calls Hub Werewolf APIs with auth headers and handles TTS 200 vs 503', async () => {
    const calls = [];
    const client = createWerewolfClient({
      hubUrl: 'https://hub.example.test/',
      authHeader: 'Bearer tok_1',
      cookie: 'sid=abc',
      hostToken: 'ht_9',
      fetchImpl: async (url, init) => {
        calls.push({ url, method: init.method, headers: init.headers, body: init.body });
        if (url.endsWith('/api/games/ww_1') && init.method === 'GET') {
          return makeJsonResponse(200, { game: { gameId: 'ww_1', revision: 2 } });
        }
        if (url.endsWith('/api/games/ww_1/step')) {
          return makeJsonResponse(200, {
            game: { gameId: 'ww_1', revision: 3 },
            stepped: true,
            waitingForHuman: false,
          });
        }
        if (url.endsWith('/api/games/ww_1/human-action')) {
          return makeJsonResponse(200, { game: { gameId: 'ww_1', revision: 4 } });
        }
        if (url.endsWith('/api/games/ww_1/tts')) {
          const parsed = JSON.parse(init.body);
          if (parsed.text === 'trigger-503') {
            return makeJsonResponse(503, { error: 'TTS disabled' });
          }
          return makeBinaryResponse(200, Buffer.from([1, 2, 3, 4]), 'audio/mpeg');
        }
        if (url.endsWith('/api/games/ww_1/review')) {
          return makeJsonResponse(200, {
            review: {
              headline: '好人阵营逆转获胜',
              spokenSummary: '复盘总结：预言家首夜查杀锁定胜局。',
            },
          });
        }
        return makeJsonResponse(404, { error: 'Not found' });
      },
    });

    const game = await client.getGame('ww_1');
    assert.equal(game.revision, 2);
    assert.equal(calls[0].headers.Authorization, 'Bearer tok_1');
    assert.equal(calls[0].headers.Cookie, 'sid=abc');
    assert.equal(calls[0].headers['X-Host-Token'], 'ht_9');

    const step = await client.stepGame('ww_1');
    assert.equal(step.stepped, true);
    assert.equal(step.waitingForHuman, false);
    assert.equal(step.game.revision, 3);

    const action = await client.submitHumanAction('ww_1', { action: 'vote', targetSeatId: 'seat_3' });
    assert.equal(action.ok, true);
    assert.equal(action.game.revision, 4);

    const ttsOk = await client.synthesizeGameTts('ww_1', {
      text: '天黑请闭眼',
      seatId: '',
      voice: MODERATOR_VOICE,
    });
    assert.equal(Buffer.isBuffer(ttsOk.audio), true);
    assert.equal(ttsOk.audio.length, 4);
    assert.equal(ttsOk.contentType, 'audio/mpeg');

    const ttsFallback = await client.synthesizeGameTts('ww_1', { text: 'trigger-503' });
    assert.equal(ttsFallback, null);

    const review = await client.requestGameReview('ww_1', { force: true });
    assert.equal(review.spokenSummary, '复盘总结：预言家首夜查杀锁定胜局。');
    const reviewCall = calls.find((c) => c.url.endsWith('/api/games/ww_1/review'));
    assert.equal(reviewCall.method, 'POST');
    assert.equal(reviewCall.headers.Authorization, 'Bearer tok_1');
    assert.deepEqual(JSON.parse(reviewCall.body), { force: true });

    await assert.rejects(() => client.getGame('../bad'), /Invalid gameId/);
  });
});

describe('extractPublicNarrationItems & computeSeatPanAngle', () => {
  it('enforces anti-spoiler invariant and assigns voice, emotion, and -60..+60 pan angles', () => {
    assert.equal(computeSeatPanAngle(0, 9), 0);
    assert.equal(computeSeatPanAngle(1, 9), -60);
    assert.equal(computeSeatPanAngle(5, 9), 0);
    assert.equal(computeSeatPanAngle(9, 9), 60);

    const items = extractPublicNarrationItems(makeSampleGame());
    assert.equal(items.length, 5);
    assert.equal(
      items.some((i) => i.text.includes('SECRET')),
      false,
      'private channels must never leak into narration items',
    );

    assert.equal(items[0].kind, 'moderator');
    assert.equal(items[0].voice, MODERATOR_VOICE);
    assert.equal(items[0].pan, 0);
    assert.equal(items[0].emotion, 'thinking');

    assert.equal(items[1].emotion, 'sad');

    assert.equal(items[2].kind, 'player');
    assert.equal(items[2].seatNumber, 1);
    assert.equal(items[2].voice, 'zh-CN-YunxiNeural');
    assert.equal(items[2].pan, -60);
    assert.equal(items[2].emotion, 'neutral');

    assert.equal(items[3].seatNumber, 9);
    assert.equal(items[3].voice, 'zh-CN-YunjianNeural');
    assert.equal(items[3].pan, 60);

    assert.equal(items[4].emotion, 'happy');
  });
});

describe('parseWerewolfVoiceAction & buildHumanTurnPrompt', () => {
  const validTargets = [
    { seatId: 'seat_2', seatNumber: 2, label: '2号' },
    { seatId: 'seat_3', seatNumber: 3, label: '3号' },
    { seatId: 'seat_7', seatNumber: 7, label: '7号' },
  ];

  it('rejects input when it is not the human turn', () => {
    const res = parseWerewolfVoiceAction('投3号', { isHumanTurn: false, allowedActions: { active: false } });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'NOT_HUMAN_TURN');
  });

  it('parses speak and last_words with skip support', () => {
    const speakGame = {
      isHumanTurn: true,
      allowedActions: { active: true, action: 'speak', canSkip: true },
    };
    assert.equal(buildHumanTurnPrompt(speakGame), '轮到你发言了，请说话。');
    assert.deepEqual(parseWerewolfVoiceAction('跳过', speakGame), {
      ok: true,
      payload: { action: 'speak', text: '' },
      summary: '已跳过。',
    });
    assert.deepEqual(parseWerewolfVoiceAction('我觉得3号发言很可疑', speakGame), {
      ok: true,
      payload: { action: 'speak', text: '我觉得3号发言很可疑' },
      summary: '已提交发言。',
    });

    const lastWordsGame = {
      isHumanTurn: true,
      allowedActions: { active: true, action: 'last_words', canSkip: true },
    };
    assert.equal(parseWerewolfVoiceAction('我是真预言家', lastWordsGame).payload.action, 'last_words');
  });

  it('parses vote with Chinese and Arabic numerals and hints on invalid targets (real Hub shape without active)', () => {
    const voteGame = {
      isHumanTurn: true,
      allowedActions: { action: 'vote', validTargets },
    };
    assert.match(buildHumanTurnPrompt(voteGame), /2号、3号、7号/);

    assert.deepEqual(parseWerewolfVoiceAction('投三号', voteGame), {
      ok: true,
      payload: { action: 'vote', targetSeatId: 'seat_3' },
      summary: '已选择 3 号。',
    });
    assert.deepEqual(parseWerewolfVoiceAction('7号', voteGame), {
      ok: true,
      payload: { action: 'vote', targetSeatId: 'seat_7' },
      summary: '已选择 7 号。',
    });

    const invalid = parseWerewolfVoiceAction('投5号', voteGame);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'INVALID_TARGET');
    assert.match(invalid.error, /2号、3号、7号/);
  });

  it('parses witch_action save, poison, negation, double-use rejection, and skip', () => {
    const witchGame = {
      isHumanTurn: true,
      allowedActions: {
        action: 'witch_action',
        canSave: true,
        canPoison: true,
        validTargets,
      },
    };
    assert.deepEqual(parseWerewolfVoiceAction('用解药救人', witchGame).payload, {
      action: 'witch_action',
      save: true,
    });
    assert.deepEqual(parseWerewolfVoiceAction('别毒3号，救人', witchGame).payload, {
      action: 'witch_action',
      save: true,
    });
    assert.deepEqual(parseWerewolfVoiceAction('毒2号', witchGame).payload, {
      action: 'witch_action',
      poisonTargetSeatId: 'seat_2',
    });
    assert.deepEqual(parseWerewolfVoiceAction('不用药水', witchGame).payload, {
      action: 'witch_action',
    });
    const doubleUse = parseWerewolfVoiceAction('救人并且毒3号', witchGame);
    assert.equal(doubleUse.ok, false);
    assert.equal(doubleUse.code, 'WITCH_DOUBLE_USE');

    const noSaveGame = {
      isHumanTurn: true,
      allowedActions: { action: 'witch_action', canSave: false, canPoison: false, validTargets },
    };
    assert.equal(parseWerewolfVoiceAction('救人', noSaveGame).ok, false);
  });

  it('parses hunter_shoot target and skip', () => {
    const hunterGame = {
      isHumanTurn: true,
      allowedActions: { active: true, action: 'hunter_shoot', validTargets },
    };
    assert.deepEqual(parseWerewolfVoiceAction('带走七号', hunterGame).payload, {
      action: 'hunter_shoot',
      targetSeatId: 'seat_7',
    });
    assert.deepEqual(parseWerewolfVoiceAction('不开枪', hunterGame).payload, {
      action: 'hunter_shoot',
      targetSeatId: null,
    });
  });
});

describe('createWerewolfController', () => {
  it('seeds existing history, narrates new items with Hub TTS -> local fallback, auto-steps, handles voice actions & exit', async () => {
    let currentGame = makeSampleGame({
      revision: 1,
      channels: {
        public: [{ id: 'old_1', kind: 'moderator', text: '旧的历史记录。' }],
      },
      speeches: [],
    });

    const spoken = [];
    const submitted = [];
    let ttsCalls = 0;
    let stepCalls = 0;

    const werewolfClient = {
      async getGame() {
        return currentGame;
      },
      async stepGame() {
        stepCalls += 1;
        currentGame = makeSampleGame({
          revision: 2,
          isHumanTurn: true,
          allowedActions: {
            active: true,
            action: 'vote',
            validTargets: [{ seatId: 'seat_3', seatNumber: 3, label: '3号' }],
          },
          speeches: [{ id: 'sp_1', seatId: 'seat_1', seatNumber: 1, voice: 'zh-CN-YunxiNeural' }],
          channels: {
            public: [
              { id: 'old_1', kind: 'moderator', text: '旧的历史记录。' },
              { id: 'new_mod', kind: 'moderator', text: '天黑请闭眼。' },
              { id: 'sp_1', kind: 'speech', seatId: 'seat_1', text: '我是好人。' },
            ],
          },
        });
        return { game: currentGame, stepped: true, waitingForHuman: true };
      },
      async submitHumanAction(_gameId, payload) {
        submitted.push(payload);
        currentGame = {
          ...currentGame,
          revision: 3,
          isHumanTurn: false,
          allowedActions: { active: false },
        };
        return { ok: true, game: currentGame };
      },
      async synthesizeGameTts() {
        ttsCalls += 1;
        if (ttsCalls === 1) {
          return { audio: Buffer.from([9, 8, 7]), contentType: 'audio/mpeg' };
        }
        return null; // Simulate 503 fallback on second item
      },
    };

    const controller = createWerewolfController({
      werewolfClient,
      speakItem: async (entry) => {
        spoken.push(entry);
      },
      pollIntervalMs: 60_000,
      interItemGapMs: 0,
    });

    const bound = await controller.bindGame('ww_game_01', { autoStep: true, seedExisting: true });
    assert.equal(bound.ok, true);
    assert.equal(controller.isActive(), true);
    assert.equal(bound.state.spokenCount, 1);
    assert.equal(spoken.length, 0, 'seedExisting=true should not replay old history');

    // First tick: auto-steps, plays new_mod via Hub TTS, plays sp_1 via local fallback, announces human turn once
    await controller.tick();
    assert.equal(stepCalls, 1);
    assert.equal(ttsCalls, 2);
    assert.equal(spoken.length, 3);
    assert.equal(spoken[0].text, '天黑请闭眼。');
    assert.equal(Buffer.isBuffer(spoken[0].audio), true);
    assert.equal(spoken[1].text, '我是好人。');
    assert.equal(spoken[1].audio, null);
    assert.match(spoken[2].text, /轮到你投票了/);

    // Second tick on same human turn should NOT re-prompt or auto-step
    await controller.tick();
    assert.equal(stepCalls, 1);
    assert.equal(spoken.length, 3);

    // Voice action submits vote with required integer revision
    const voiceRes = await controller.handleVoiceInput('投三号');
    assert.equal(voiceRes.ok, true);
    assert.equal(voiceRes.handled, true);
    assert.equal(voiceRes.action, 'vote');
    assert.deepEqual(submitted, [{ action: 'vote', targetSeatId: 'seat_3', revision: 2 }]);

    // Voice exit unbinds cleanly
    const exitRes = await controller.handleVoiceInput('退出狼人杀');
    assert.equal(exitRes.ok, true);
    assert.equal(exitRes.unbound, true);
    assert.equal(controller.isActive(), false);
    assert.equal(controller.getState().active, false);
  });

  it('aborts in-flight bindGame when unbindGame runs concurrently without leaking timers', async () => {
    const deferred = Promise.withResolvers();
    let aborted = false;
    const mockClient = {
      async getGame(_id, { signal } = {}) {
        signal?.addEventListener('abort', () => { aborted = true; });
        return deferred.promise;
      },
      async stepGame() { throw new Error('should not step'); },
      async submitHumanAction() { throw new Error('should not submit'); },
    };
    const controller = createWerewolfController({
      werewolfClient: mockClient,
      speakItem: async () => {},
      pollIntervalMs: 50,
    });
    const bindPromise = controller.bindGame('game_race_1');
    controller.unbindGame();
    assert.equal(aborted, true);
    deferred.resolve(makeSampleGame({ gameId: 'game_race_1' }));
    const res = await bindPromise;
    assert.equal(res.ok, false);
    assert.equal(controller.isActive(), false);
  });

  it('bindGame is idempotent for same gameId and drives thinking/listening/idle onStateChange without premature standby', async () => {
    const states = [];
    const spoken = [];
    let currentGame = makeSampleGame({
      gameId: 'game_idem_1',
      revision: 1,
      isHumanTurn: false,
      channels: { public: [{ id: 'm1', kind: 'moderator', text: '天黑请闭眼。' }] },
      speeches: [],
    });
    const controller = createWerewolfController({
      werewolfClient: {
        async getGame() { return currentGame; },
        async stepGame() {
          currentGame = makeSampleGame({
            gameId: 'game_idem_1',
            revision: 2,
            isHumanTurn: true,
            allowedActions: { active: true, action: 'speak', validTargets: [] },
            channels: { public: [{ id: 'm1', kind: 'moderator', text: '天黑请闭眼。' }, { id: 'm2', kind: 'moderator', text: '天亮了。' }] },
            speeches: [],
          });
          return { game: currentGame, stepped: true, waitingForHuman: true };
        },
        async submitHumanAction() { return { game: currentGame }; },
      },
      speakItem: async (item) => { spoken.push(item); },
      onStateChange: (s) => states.push(s),
      pollIntervalMs: 60_000,
      interItemGapMs: 0,
    });

    await controller.bindGame('game_idem_1', { seedExisting: false, autoStep: true });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(spoken.filter((s) => s.text === '天黑请闭眼。').length, 1);
    assert.equal(spoken[0].postState, 'thinking');
    assert.ok(states.includes('thinking'), 'enters thinking during AI stepGame');
    assert.equal(states[states.length - 1], 'listening', 'stays listening on human turn');

    // Re-binding same gameId must NOT wipe spokenKeys or replay opening narration
    const rebind = await controller.bindGame('game_idem_1', { seedExisting: false, autoStep: true });
    assert.equal(rebind.ok, true);
    assert.equal(rebind.alreadyBound, true);
    await controller.tick();
    assert.equal(spoken.filter((s) => s.text === '天黑请闭眼。').length, 1);

    controller.unbindGame();
    assert.equal(states[states.length - 1], 'idle');
  });

  it('narrates post-game review once when phase reaches finished and ignores review endpoint failures', async () => {
    const spoken = [];
    let reviewCalls = 0;
    const finishedGame = makeSampleGame({
      gameId: 'game_fin_1',
      phase: 'finished',
      revision: 10,
      channels: {
        public: [{ id: 'mod_end', kind: 'moderator', text: '好人阵营获胜，游戏结束！' }],
      },
      speeches: [],
    });

    const controller = createWerewolfController({
      werewolfClient: {
        async getGame() { return finishedGame; },
        async stepGame() { throw new Error('should not step finished game'); },
        async submitHumanAction() { return { game: finishedGame }; },
        async requestGameReview(gid) {
          reviewCalls += 1;
          assert.equal(gid, 'game_fin_1');
          return { headline: '精彩逆转', spokenSummary: '本局亮点是三号预言家精准查杀。' };
        },
      },
      speakItem: async (entry) => { spoken.push(entry); },
      pollIntervalMs: 60_000,
      interItemGapMs: 0,
    });

    await controller.bindGame('game_fin_1', { seedExisting: false, autoStep: true, preferHubTts: false });
    await new Promise((r) => setTimeout(r, 30));
    await controller.tick();

    assert.equal(reviewCalls, 1, 'review should only be fetched once per gameId');
    assert.equal(spoken.length, 2);
    assert.equal(spoken[0].text, '好人阵营获胜，游戏结束！');
    assert.equal(spoken[1].text, '本局亮点是三号预言家精准查杀。');
    assert.equal(spoken[1].voice, MODERATOR_VOICE);
    assert.equal(spoken[1].emotion, 'happy');
    assert.equal(spoken[1].postState, 'idle');
    assert.equal(spoken[1].subtitlePrefix, '[复盘] ');
    controller.unbindGame();

    // Graceful degradation when review endpoint fails
    const fallbackSpoken = [];
    const errController = createWerewolfController({
      werewolfClient: {
        async getGame() { return finishedGame; },
        async stepGame() { return { game: finishedGame }; },
        async submitHumanAction() { return { game: finishedGame }; },
        async requestGameReview() { throw new Error('503 unavailable'); },
      },
      speakItem: async (entry) => { fallbackSpoken.push(entry); },
      pollIntervalMs: 60_000,
      interItemGapMs: 0,
      logger: { warn() {} },
    });
    await errController.bindGame('game_fin_1', { seedExisting: false, autoStep: false, preferHubTts: false });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fallbackSpoken.length, 1);
    errController.unbindGame();
  });

  it('extractPublicNarrationItems and formatWerewolfSubtitlePrefix include seat number and model/human label', () => {
    const game = makeSampleGame({
      seats: [
        { seatId: 'seat_1', seatNumber: 1, kind: 'ai', model: 'gpt-5.4', name: '1号玩家' },
        { seatId: 'seat_5', seatNumber: 5, kind: 'human', model: '', name: '5号玩家' },
        { seatId: 'seat_9', seatNumber: 9, kind: 'ai', model: 'openai/very-long-experimental-model-name', name: '9号玩家' },
      ],
      speeches: [
        { id: 'sp_1', seatId: 'seat_1', seatNumber: 1 },
        { id: 'sp_5', seatId: 'seat_5', seatNumber: 5 },
        { id: 'sp_9', seatId: 'seat_9', seatNumber: 9 },
      ],
      channels: {
        public: [
          { id: 'mod_1', kind: 'moderator', text: '天亮了。' },
          { id: 'sp_1', kind: 'speech', seatId: 'seat_1', text: '我是预言家。' },
          { id: 'sp_5', kind: 'speech', seatId: 'seat_5', text: '我跟票。' },
          { id: 'sp_9', kind: 'speech', seatId: 'seat_9', text: '我认为1号有问题。' },
        ],
      },
    });
    const items = extractPublicNarrationItems(game);
    assert.equal(formatWerewolfSubtitlePrefix(items[0]), '[裁判] ');
    assert.equal(items[1].model, 'gpt-5.4');
    assert.equal(formatWerewolfSubtitlePrefix(items[1]), '[1号 · gpt-5.4] ');
    assert.equal(items[2].seatKind, 'human');
    assert.equal(formatWerewolfSubtitlePrefix(items[2]), '[5号 · 人类] ');
    assert.equal(items[3].model, 'openai/very-long-experimental-model-name');
    assert.equal(formatWerewolfSubtitlePrefix(items[3]), '[9号 · very-long-experimenta…] ');
  });

  it('buildWerewolfHudPayload projects themes, alive_mask, human_seat, human cues, clamping, and never leaks roles', () => {
    const off = buildWerewolfHudPayload(null, { active: false });
    assert.deepEqual(off, {
      active: false,
      theme: 'day',
      phase_title: '',
      speaker: '',
      alive_mask: 511,
      speaking_seat: 0,
      human_seat: 0,
      subtitle: '',
    });

    const nineSeats = Array.from({ length: 9 }, (_, idx) => ({
      seatId: `seat_${idx + 1}`,
      seatNumber: idx + 1,
      kind: idx + 1 === 4 ? 'human' : 'ai',
      alive: idx + 1 !== 2 && idx + 1 !== 6,
      role: idx < 3 ? 'secret_wolf_role' : (idx === 3 ? 'secret_seer_role' : 'secret_villager_role'),
    }));

    const nightHud = buildWerewolfHudPayload({
      gameId: 'ww_hud_1',
      phase: 'night_wolf_kill',
      round: 1,
      seatCount: 9,
      seats: nineSeats,
      isHumanTurn: false,
    });
    assert.equal(nightHud.active, true);
    assert.equal(nightHud.theme, 'night');
    assert.equal(nightHud.phase_title, '第1夜 · 狼人行动 · 存活7/9');
    assert.equal(nightHud.alive_mask, 511 & ~(1 << 1) & ~(1 << 5));
    assert.equal(nightHud.human_seat, 4);
    assert.equal(nightHud.speaking_seat, 0);

    const dayHud = buildWerewolfHudPayload(
      { gameId: 'ww_hud_1', phase: 'day_speech', round: 2, seatCount: 9, mySeatId: 'seat_4', seats: nineSeats },
      { speakingSeatNumber: 3, speaker: '3号 · gpt-5.4', subtitle: '我觉得2号昨晚倒牌很可疑。' },
    );
    assert.equal(dayHud.theme, 'day');
    assert.equal(dayHud.phase_title, '第2天 · 白天发言 · 存活7/9');
    assert.equal(dayHud.speaking_seat, 3);
    assert.equal(dayHud.speaker, '3号 · gpt-5.4');
    assert.equal(dayHud.subtitle, '我觉得2号昨晚倒牌很可疑。');

    const voteHud = buildWerewolfHudPayload({
      gameId: 'ww_hud_1',
      phase: 'day_vote',
      round: 2,
      seatCount: 9,
      seats: nineSeats,
      isHumanTurn: true,
      allowedActions: { active: true, action: 'vote' },
    });
    assert.equal(voteHud.theme, 'vote');
    assert.equal(voteHud.phase_title, '第2天 · 放逐投票 · 存活7/9');
    assert.equal(voteHud.speaker, '轮到你：投票');

    const reviewWolf = buildWerewolfHudPayload({
      gameId: 'ww_hud_1',
      phase: 'finished',
      round: 3,
      winner: 'wolf',
      seatCount: 9,
      seats: nineSeats,
    });
    assert.equal(reviewWolf.theme, 'review');
    assert.equal(reviewWolf.phase_title, '终局复盘 · 狼人胜');

    const reviewGood = buildWerewolfHudPayload({
      gameId: 'ww_hud_1',
      phase: 'finished',
      round: 3,
      winner: 'good',
      seatCount: 9,
      seats: nineSeats,
    });
    assert.equal(reviewGood.theme, 'review');
    assert.equal(reviewGood.phase_title, '终局复盘 · 好人胜');

    for (const hud of [nightHud, dayHud, voteHud, reviewWolf, reviewGood]) {
      const serialized = JSON.stringify(hud);
      assert.equal(serialized.includes('secret_wolf_role'), false);
      assert.equal(serialized.includes('secret_seer_role'), false);
      assert.equal(serialized.includes('secret_villager_role'), false);
    }

    const clamped = buildWerewolfHudPayload(
      { gameId: 'ww_hud_1', phase: 'day_speech', round: 1, seatCount: 9, seats: nineSeats },
      { speaker: 'S'.repeat(60), subtitle: '长'.repeat(220) },
    );
    assert.ok(clamped.phase_title.length <= 48);
    assert.equal(clamped.speaker.length, 28);
    assert.equal(clamped.subtitle.length, 160);
  });

  it('supports setFocusPaused(true/false), skipCurrent(), and forwards AbortSignal into speakItem', async () => {
    const game = makeSampleGame({
      gameId: 'ww_focus_1',
      revision: 1,
      isHumanTurn: false,
      speeches: [
        { id: 'sp_1', seatId: 'seat_1', seatNumber: 1, voice: 'zh-CN-YunxiNeural' },
        { id: 'sp_9', seatId: 'seat_9', seatNumber: 9, voice: 'zh-CN-YunjianNeural' },
      ],
      channels: {
        public: [
          { id: 'sp_1', kind: 'speech', seatId: 'seat_1', text: '第一段发言。' },
          { id: 'sp_9', kind: 'speech', seatId: 'seat_9', text: '第二段发言。' },
        ],
      },
    });

    const spoken = [];
    let firstSpeakStarted = Promise.withResolvers();
    let firstSpeakAborted = false;

    const controller = createWerewolfController({
      werewolfClient: {
        async getGame() { return game; },
        async stepGame() { return { game, stepped: false, waitingForHuman: false }; },
        async submitHumanAction() { return { game }; },
      },
      speakItem: async (entry) => {
        spoken.push({ text: entry.text, hasSignal: Boolean(entry.signal) });
        if (entry.text === '第一段发言。') {
          firstSpeakStarted.resolve();
          await new Promise((resolve) => {
            if (entry.signal?.aborted) { firstSpeakAborted = true; return resolve(); }
            entry.signal?.addEventListener('abort', () => { firstSpeakAborted = true; resolve(); }, { once: true });
          });
        }
      },
      pollIntervalMs: 60_000,
    });

    await controller.bindGame('ww_focus_1', { seedExisting: false, autoStep: false, preferHubTts: false });
    await firstSpeakStarted.promise;
    assert.equal(spoken.length, 1);
    assert.equal(spoken[0].hasSignal, true, 'speakItem must receive AbortSignal');

    // skipCurrent aborts first item immediately and advances to second item without repeating first
    assert.equal(controller.skipCurrent(), true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(firstSpeakAborted, true);
    assert.deepEqual(spoken.map((s) => s.text), ['第一段发言。', '第二段发言。']);

    // setFocusPaused(true) blocks tick(); setFocusPaused(false) resumes and narrates new items
    controller.setFocusPaused(true);
    assert.equal(controller.getState().focusPaused, true);
    game.channels.public.push({ id: 'mod_resume', kind: 'moderator', text: '恢复后播报。' });
    await controller.tick();
    assert.equal(spoken.length, 2, 'tick must be skipped while focusPaused is true');

    controller.setFocusPaused(false);
    assert.equal(controller.getState().focusPaused, false);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(spoken.map((s) => s.text), ['第一段发言。', '第二段发言。', '恢复后播报。']);

    controller.unbindGame();
    assert.equal(controller.getState().focusPaused, false);
  });

  it('coalesceConsecutiveModeratorItems merges consecutive moderator lines, preserves player speeches, and respects maxChars', async () => {
    const raw = [
      { key: 'k1', kind: 'moderator', emotion: 'thinking', text: '狼人请闭眼。' },
      { key: 'k2', kind: 'moderator', emotion: 'sad', text: '昨晚2号倒牌。' },
      { key: 'k3', kind: 'moderator', emotion: 'neutral', text: '天亮了。' },
      { key: 'p1', kind: 'player', seatNumber: 1, voice: 'v1', pan: -60, emotion: 'neutral', text: '我是好人。' },
      { key: 'p2', kind: 'player', seatNumber: 9, voice: 'v9', pan: 60, emotion: 'neutral', text: '我也好人。' },
      { key: 'k4', kind: 'moderator', emotion: 'neutral', text: '请投票。' },
      { key: 'k5', kind: 'moderator', emotion: 'happy', text: '好人获胜！' },
    ];

    const merged = coalesceConsecutiveModeratorItems(raw);
    assert.equal(merged.length, 4);
    assert.equal(merged[0].kind, 'moderator');
    assert.equal(merged[0].text, '狼人请闭眼。 昨晚2号倒牌。 天亮了。');
    assert.deepEqual(merged[0].keys, ['k1', 'k2', 'k3']);
    assert.equal(merged[0].emotion, 'thinking', 'last is neutral so falls back to first non-neutral');

    assert.equal(merged[1].kind, 'player');
    assert.equal(merged[1].seatNumber, 1);
    assert.deepEqual(merged[1].keys, ['p1']);

    assert.equal(merged[2].kind, 'player');
    assert.equal(merged[2].seatNumber, 9);
    assert.deepEqual(merged[2].keys, ['p2']);

    assert.equal(merged[3].kind, 'moderator');
    assert.equal(merged[3].text, '请投票。 好人获胜！');
    assert.deepEqual(merged[3].keys, ['k4', 'k5']);
    assert.equal(merged[3].emotion, 'happy', 'last non-neutral wins');

    // maxChars splits moderator run when joining would exceed limit
    const capped = coalesceConsecutiveModeratorItems(
      [
        { key: 'm1', kind: 'moderator', emotion: 'neutral', text: '1234567890' },
        { key: 'm2', kind: 'moderator', emotion: 'neutral', text: 'abcdefghij' },
        { key: 'm3', kind: 'moderator', emotion: 'neutral', text: 'klmnopqrst' },
      ],
      { maxChars: 21 },
    );
    assert.equal(capped.length, 2);
    assert.equal(capped[0].text, '1234567890 abcdefghij');
    assert.deepEqual(capped[0].keys, ['m1', 'm2']);
    assert.equal(capped[1].text, 'klmnopqrst');
    assert.deepEqual(capped[1].keys, ['m3']);

    // Controller marks all merged keys as spoken so subsequent ticks do not replay them
    const game = makeSampleGame({
      gameId: 'ww_coal_1',
      speeches: [{ id: 'sp_1', seatId: 'seat_1', seatNumber: 1, voice: 'zh-CN-YunxiNeural' }],
      channels: { public: [] },
    });
    const spoken = [];
    const controller = createWerewolfController({
      werewolfClient: {
        async getGame() { return game; },
        async stepGame() { return { game, stepped: false, waitingForHuman: false }; },
        async submitHumanAction() { return { game }; },
      },
      speakItem: async (entry) => { spoken.push(entry.text); },
      pollIntervalMs: 60_000,
      interItemGapMs: 0,
    });
    await controller.bindGame('ww_coal_1', { seedExisting: true, autoStep: false, preferHubTts: false });
    game.channels.public.push(
      { id: 'mod_a', kind: 'moderator', text: '狼人请闭眼。' },
      { id: 'mod_b', kind: 'moderator', text: '预言家请睁眼。' },
      { id: 'sp_1', kind: 'speech', seatId: 'seat_1', text: '我先过。' },
    );
    await controller.tick();
    await controller.tick();
    assert.deepEqual(spoken, ['狼人请闭眼。 预言家请睁眼。', '我先过。']);
    assert.equal(controller.getState().spokenCount, 3);
    controller.unbindGame();
  });

  it('enforces interItemGapMs between consecutive speakItem calls and cancels gap immediately on setFocusPaused(true)', async () => {
    const game2 = makeSampleGame({
      gameId: 'ww_gap_2',
      speeches: [
        { id: 'sp_1', seatId: 'seat_1', seatNumber: 1, voice: 'zh-CN-YunxiNeural' },
        { id: 'sp_9', seatId: 'seat_9', seatNumber: 9, voice: 'zh-CN-YunjianNeural' },
      ],
      channels: { public: [] },
    });
    const ts2 = [];
    const c2 = createWerewolfController({
      werewolfClient: {
        async getGame() { return game2; },
        async stepGame() { return { game: game2, stepped: false, waitingForHuman: false }; },
        async submitHumanAction() { return { game: game2 }; },
      },
      speakItem: async (entry) => { ts2.push({ text: entry.text, at: Date.now() }); },
      pollIntervalMs: 60_000,
      interItemGapMs: 60,
    });
    await c2.bindGame('ww_gap_2', { seedExisting: true, autoStep: false, preferHubTts: false });
    game2.channels.public.push(
      { id: 'sp_1', kind: 'speech', seatId: 'seat_1', text: '一号发言。' },
      { id: 'sp_9', kind: 'speech', seatId: 'seat_9', text: '九号发言。' },
    );
    await c2.tick();
    assert.equal(ts2.length, 2);
    assert.ok(ts2[1].at - ts2[0].at >= 45, `expected >=45ms gap, got ${ts2[1].at - ts2[0].at}ms`);
    c2.unbindGame();

    // Abort during long interItemGapMs resolves immediately on setFocusPaused(true)
    const game3 = makeSampleGame({
      gameId: 'ww_gap_3',
      speeches: [
        { id: 'sp_1', seatId: 'seat_1', seatNumber: 1, voice: 'zh-CN-YunxiNeural' },
        { id: 'sp_9', seatId: 'seat_9', seatNumber: 9, voice: 'zh-CN-YunjianNeural' },
      ],
      channels: { public: [] },
    });
    const spoken3 = [];
    const firstDone = Promise.withResolvers();
    const c3 = createWerewolfController({
      werewolfClient: {
        async getGame() { return game3; },
        async stepGame() { return { game: game3, stepped: false, waitingForHuman: false }; },
        async submitHumanAction() { return { game: game3 }; },
      },
      speakItem: async (entry) => {
        spoken3.push(entry.text);
        if (entry.text === '一号发言。') firstDone.resolve();
      },
      pollIntervalMs: 60_000,
      interItemGapMs: 5000,
    });
    await c3.bindGame('ww_gap_3', { seedExisting: true, autoStep: false, preferHubTts: false });
    game3.channels.public.push(
      { id: 'sp_1', kind: 'speech', seatId: 'seat_1', text: '一号发言。' },
      { id: 'sp_9', kind: 'speech', seatId: 'seat_9', text: '九号发言。' },
    );
    const startAt = Date.now();
    const tickPromise = c3.tick();
    await firstDone.promise;
    c3.setFocusPaused(true);
    await tickPromise;
    const elapsed = Date.now() - startAt;
    assert.ok(elapsed < 500, `expected immediate abort of 5000ms gap, took ${elapsed}ms`);
    assert.deepEqual(spoken3, ['一号发言。']);
    c3.unbindGame();
  });

  it('serializes concurrent tick() and stepNow() with zero overlapping speakItem calls while allowing immediate voice exit', async () => {
    const game = makeSampleGame({
      gameId: 'ww_serial_1',
      speeches: [
        { id: 'sp_1', seatId: 'seat_1', seatNumber: 1, voice: 'zh-CN-YunxiNeural' },
        { id: 'sp_9', seatId: 'seat_9', seatNumber: 9, voice: 'zh-CN-YunjianNeural' },
      ],
      channels: { public: [] },
    });

    let activeSpeaks = 0;
    let maxConcurrentSpeaks = 0;
    const spoken = [];
    const tickSpeakStarted = Promise.withResolvers();
    const releaseTickSpeak = Promise.withResolvers();

    const controller = createWerewolfController({
      werewolfClient: {
        async getGame() { return game; },
        async stepGame() {
          const next = makeSampleGame({
            gameId: 'ww_serial_1',
            revision: 4,
            speeches: game.speeches,
            channels: {
              public: [
                ...game.channels.public,
                { id: 'sp_9', kind: 'speech', seatId: 'seat_9', text: '来自stepNow的发言。' },
              ],
            },
          });
          return { game: next, stepped: true, waitingForHuman: false };
        },
        async submitHumanAction() { return { game }; },
      },
      speakItem: async (entry) => {
        activeSpeaks += 1;
        maxConcurrentSpeaks = Math.max(maxConcurrentSpeaks, activeSpeaks);
        spoken.push(entry.text);
        try {
          if (entry.text === '来自tick的发言。') {
            tickSpeakStarted.resolve();
            await releaseTickSpeak.promise;
          } else {
            await new Promise((r) => setTimeout(r, 10));
          }
        } finally {
          activeSpeaks -= 1;
        }
      },
      pollIntervalMs: 60_000,
      interItemGapMs: 0,
    });

    await controller.bindGame('ww_serial_1', { seedExisting: true, autoStep: false, preferHubTts: false });
    game.channels.public.push({ id: 'sp_1', kind: 'speech', seatId: 'seat_1', text: '来自tick的发言。' });

    const tickP = controller.tick();
    await tickSpeakStarted.promise;
    // Start stepNow() while tick()'s speakItem is still in-flight; also fire a redundant tick()
    const stepP = controller.stepNow();
    const droppedTickP = controller.tick();
    await droppedTickP;
    assert.deepEqual(spoken, ['来自tick的发言。'], 'stepNow must wait until active tick completes');

    releaseTickSpeak.resolve();
    const [ , stepRes ] = await Promise.all([tickP, stepP]);
    assert.equal(stepRes.ok, true);
    assert.equal(maxConcurrentSpeaks, 1, 'speakItem must never overlap across tick() and stepNow()');
    assert.deepEqual(spoken, ['来自tick的发言。', '来自stepNow的发言。']);

    // Voice exit ("退出狼人杀") must unbind immediately without waiting behind an in-flight speech
    const blockedSpeak = Promise.withResolvers();
    let blockedAborted = false;
    const exitController = createWerewolfController({
      werewolfClient: {
        async getGame() { return game; },
        async stepGame() { return { game, stepped: false, waitingForHuman: false }; },
        async submitHumanAction() { return { game }; },
      },
      speakItem: async (entry) => {
        if (entry.text === '来自tick的发言。') {
          blockedSpeak.resolve();
          await new Promise((resolve) => {
            entry.signal?.addEventListener('abort', () => { blockedAborted = true; resolve(); }, { once: true });
          });
        }
      },
      pollIntervalMs: 60_000,
      interItemGapMs: 0,
    });
    await exitController.bindGame('ww_serial_1', { seedExisting: false, autoStep: false, preferHubTts: false });
    await blockedSpeak.promise;
    const exitRes = await exitController.handleVoiceInput('退出狼人杀');
    assert.equal(exitRes.ok, true);
    assert.equal(exitRes.unbound, true);
    assert.equal(blockedAborted, true);
    assert.equal(exitController.isActive(), false);
    controller.unbindGame();
  });

  it('keeps AI stepGame() progressing during dialog focusPaused preemption, pauses only narration, and respects explicit userPaused', async () => {
    let revision = 1;
    let stepCalls = 0;
    let stepAborted = false;
    const stepStarted = Promise.withResolvers();
    const releaseStep = Promise.withResolvers();

    const makeGame = (rev, extraPublic = []) => makeSampleGame({
      gameId: 'ww_bg_step',
      phase: rev >= 2 ? 'day_discuss' : 'night_wolves',
      round: 1,
      revision: rev,
      isHumanTurn: rev >= 3,
      speeches: [
        { id: 'sp_2', seatId: 'seat_2', seatNumber: 2, voice: 'zh-CN-YunxiNeural' },
      ],
      channels: { public: extraPublic },
    });

    let currentGame = makeGame(1, []);
    const spoken = [];
    const states = [];
    let focusAbortCtrl = new AbortController();

    const controller = createWerewolfController({
      werewolfClient: {
        async getGame() { return currentGame; },
        async stepGame(_id, { signal } = {}) {
          stepCalls += 1;
          if (stepCalls === 1) {
            stepStarted.resolve();
            signal?.addEventListener('abort', () => { stepAborted = true; });
            await releaseStep.promise;
            revision = 2;
            currentGame = makeGame(2, [{ id: 'mod_dawn', kind: 'moderator', text: '天亮了，昨晚是平安夜。' }]);
            return { game: currentGame, stepped: true, waitingForHuman: false };
          }
          revision = 3;
          currentGame = makeGame(3, [
            { id: 'mod_dawn', kind: 'moderator', text: '天亮了，昨晚是平安夜。' },
            { id: 'sp_2', kind: 'speech', seatId: 'seat_2', text: '二号玩家发言。' },
          ]);
          return { game: currentGame, stepped: true, waitingForHuman: true };
        },
        async submitHumanAction() { return { game: currentGame }; },
      },
      speakItem: async (entry) => { spoken.push(entry.text); },
      onStateChange: (s) => states.push(s),
      getFocusSignal: () => focusAbortCtrl.signal,
      pollIntervalMs: 60_000,
      interItemGapMs: 0,
    });

    await controller.bindGame('ww_bg_step', { seedExisting: true, autoStep: true, preferHubTts: false });

    // 1. Start tick #1 -> enters in-flight stepGame #1 (night_wolves)
    const tick1Promise = controller.tick();
    await stepStarted.promise;

    // 2. Dialog preempts audio focus while stepGame #1 is in flight (aborting focusSignal & setting focusPaused=true)
    focusAbortCtrl.abort(new Error('Preempted by dialog'));
    focusAbortCtrl = new AbortController();
    controller.setFocusPaused(true);
    assert.equal(controller.getState().focusPaused, true);
    assert.equal(controller.getState().userPaused, false);

    // stepGame #1 MUST NOT be aborted by dialog audio focus preemption
    releaseStep.resolve();
    await tick1Promise;
    assert.equal(stepAborted, false, 'in-flight stepGame must not be aborted by dialog focus preemption');
    assert.equal(stepCalls, 1);
    assert.equal(controller.getState().revision, 2, 'game state must advance even while dialog owns audio focus');
    assert.deepEqual(spoken, [], 'narration must stay muted while dialog owns audio focus');

    // 3. Subsequent tick while focusPaused=true (userPaused=false) STILL advances AI stepGame #2 without speaking or touching LEDs
    const statesBeforeBgTick = states.length;
    await controller.tick();
    assert.equal(stepCalls, 2, 'subsequent AI stepGame must keep advancing while focusPaused=true and userPaused=false');
    assert.equal(controller.getState().revision, 3);
    assert.deepEqual(spoken, [], 'must not speak while focusPaused=true');
    assert.equal(states.length, statesBeforeBgTick, 'background tick during dialog must not clobber dialog LED state');

    // 4. Explicit user pause ({ userPaused: true }) MUST stop new stepGame() calls
    controller.setFocusPaused(true, { userPaused: true });
    assert.equal(controller.getState().userPaused, true);
    currentGame = makeGame(2, currentGame.channels.public); // non-human turn to verify stepGame would run if not userPaused
    await controller.tick();
    assert.equal(stepCalls, 2, 'explicit userPaused must pause new stepGame() calls');

    // 5. Resuming focus (setFocusPaused(false)) clears userPaused and narrates all queued unspoken items cleanly
    currentGame = makeGame(3, [
      { id: 'mod_dawn', kind: 'moderator', text: '天亮了，昨晚是平安夜。' },
      { id: 'sp_2', kind: 'speech', seatId: 'seat_2', text: '二号玩家发言。' },
    ]);
    controller.setFocusPaused(false);
    assert.equal(controller.getState().focusPaused, false);
    assert.equal(controller.getState().userPaused, false);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(spoken, ['天亮了，昨晚是平安夜。', '二号玩家发言。']);

    controller.unbindGame();
  });

  it('interruptNarration() aborts handleVoiceInput cue/gap immediately and clears pendingTick without speaking next item', async () => {
    // 1. handleVoiceInput emitCue & waitInterItemGap must abort immediately on interruptNarration()/setFocusPaused(true)
    const voteGame = makeSampleGame({
      gameId: 'ww_cue_abort',
      phase: 'day_vote',
      revision: 4,
      isHumanTurn: false,
      allowedActions: { action: 'vote', validTargets: [{ seatNumber: 2 }] },
      channels: { public: [{ id: 'mod_after', kind: 'moderator', text: '后续播报。' }] },
    });
    const cueStarted = Promise.withResolvers();
    let cueAborted = false;
    const spokenCue = [];
    const cCue = createWerewolfController({
      werewolfClient: {
        async getGame() { return voteGame; },
        async stepGame() { return { game: voteGame, stepped: false }; },
        async submitHumanAction() { return { game: { ...voteGame, isHumanTurn: false } }; },
      },
      speakItem: async (entry) => {
        spokenCue.push(entry.text);
        cueStarted.resolve();
        await new Promise((resolve) => {
          if (entry.signal?.aborted) { cueAborted = true; return resolve(); }
          entry.signal?.addEventListener('abort', () => { cueAborted = true; resolve(); }, { once: true });
        });
      },
      pollIntervalMs: 60_000,
      interItemGapMs: 5000,
    });
    await cCue.bindGame('ww_cue_abort', { seedExisting: true, autoStep: false, preferHubTts: false });
    voteGame.isHumanTurn = true;
    const startVoice = Date.now();
    const voicePromise = cCue.handleVoiceInput('投2号');
    await cueStarted.promise;
    cCue.interruptNarration();
    await voicePromise;
    assert.equal(cueAborted, true, 'interruptNarration must abort handleVoiceInput emitCue');
    assert.ok(Date.now() - startVoice < 500, 'handleVoiceInput must return immediately without sleeping 5000ms gap');
    cCue.unbindGame();

    // 2. interruptNarration() clears pendingTick so aborted item #1 does not immediately speak item #2
    const twoItemGame = makeSampleGame({
      gameId: 'ww_pending_clear',
      phase: 'day_discuss',
      revision: 5,
      isHumanTurn: false,
      speeches: [
        { id: 'sp_1', seatId: 'seat_1', seatNumber: 1, voice: 'zh-CN-YunxiNeural' },
        { id: 'sp_2', seatId: 'seat_2', seatNumber: 2, voice: 'zh-CN-YunjianNeural' },
      ],
      channels: {
        public: [
          { id: 'sp_1', kind: 'speech', seatId: 'seat_1', text: '第一句。' },
          { id: 'sp_2', kind: 'speech', seatId: 'seat_2', text: '第二句。' },
        ],
      },
    });
    const firstSpeak = Promise.withResolvers();
    const spokenTwo = [];
    const cTwo = createWerewolfController({
      werewolfClient: {
        async getGame() { return twoItemGame; },
        async stepGame() { return { game: twoItemGame, stepped: false }; },
        async submitHumanAction() { return { game: twoItemGame }; },
      },
      speakItem: async (entry) => {
        spokenTwo.push(entry.text);
        if (entry.text === '第一句。') {
          firstSpeak.resolve();
          await new Promise((resolve) => {
            if (entry.signal?.aborted) return resolve();
            entry.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        }
      },
      pollIntervalMs: 60_000,
      interItemGapMs: 0,
    });
    await cTwo.bindGame('ww_pending_clear', { seedExisting: false, autoStep: false, preferHubTts: false });
    await firstSpeak.promise;
    // Arm pendingTick while tick() is active (simulating dialog release during active tick)
    cTwo.setFocusPaused(false);
    // Hardware interruptNarration must abort item #1 AND clear pendingTick so item #2 does not start immediately
    cTwo.interruptNarration();
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(spokenTwo, ['第一句。']);
    cTwo.unbindGame();
  });

  it('defaults to direct Volcengine 3.0 streaming when available, maps legacy/Azure voices bidirectionally, and prefetches Hub TTS 1-ahead safely', async () => {
    // 1. Bidirectional voice mapping & direct speech provider resolution
    assert.equal(mapWerewolfVoiceToProvider('zh-CN-YunyangNeural', 'volcengine'), 'multi_male_taocheng_v3_uranus_bigtts');
    assert.equal(mapWerewolfVoiceToProvider('multi_male_taocheng_v3_uranus_bigtts', 'azure'), 'zh-CN-YunyangNeural');
    assert.equal(mapWerewolfVoiceToProvider(MODERATOR_VOICE, 'azure'), AZURE_MODERATOR_VOICE);
    assert.equal(mapWerewolfVoiceToProvider('invalid-voice', 'volcengine'), MODERATOR_VOICE);

    const makeProv = ({ explicit = 'auto', volcOk = false, azureOk = false, hasStream = true, bidiOk = true } = {}) => ({
      configured: true,
      getTtsProvider: () => explicit,
      ...(hasStream ? { synthesizeStream: async () => null } : {}),
      canOpenBidirectionalTtsStream: () => bidiOk && explicit !== 'azure',
      getCachedCapabilities: () => ({
        providers: {
          volcengine: { configured: volcOk, capabilities: { tts: volcOk } },
          azure: { configured: azureOk, capabilities: { tts: azureOk } },
        },
      }),
    });
    assert.equal(resolveWerewolfTtsProvider({ speechProvider: makeProv({ volcOk: true, azureOk: true }) }), 'volcengine');
    assert.equal(canUseDirectWerewolfSpeech({ speechProvider: makeProv({ volcOk: true, azureOk: true }) }), true);
    assert.equal(resolveWerewolfTtsProvider({ speechProvider: makeProv({ explicit: 'azure', volcOk: true, azureOk: true }) }), 'azure');
    assert.equal(canUseDirectWerewolfSpeech({ speechProvider: makeProv({ explicit: 'azure', volcOk: true, azureOk: true }) }), false);
    // Explicit azure must never be overridden to volcengine even when only volcengine is configured
    assert.equal(resolveWerewolfTtsProvider({ speechProvider: makeProv({ explicit: 'azure', volcOk: true, azureOk: false }) }), 'azure');
    assert.equal(canUseDirectWerewolfSpeech({ speechProvider: makeProv({ explicit: 'azure', volcOk: true, azureOk: false }) }), false);
    // Explicit volcengine with unconfigured volcengine must NOT claim direct streamability
    assert.equal(canUseDirectWerewolfSpeech({ speechProvider: makeProv({ explicit: 'volcengine', volcOk: false, azureOk: false }) }), false);
    // directSpeech=false on real createHubSpeechProvider must NOT claim direct streamability
    const noDirectHubSpeech = createSpeechProvider({
      provider: 'hub',
      hubUrl: 'https://hub.example.test',
      hostToken: 'tok-1',
      directSpeech: false,
      fetchImpl: async () => makeJsonResponse(200, {
        defaultProvider: 'volcengine',
        providers: {
          volcengine: { configured: true, capabilities: { tts: true, realtimeAsr: true } },
          azure: { configured: true, capabilities: { tts: true, stt: true } },
        },
      }),
    });
    await noDirectHubSpeech.getCapabilities();
    assert.ok(noDirectHubSpeech.getCachedCapabilities(), 'capabilities must be populated');
    assert.equal(resolveWerewolfTtsProvider({ speechProvider: noDirectHubSpeech }), 'volcengine');
    assert.equal(canUseDirectWerewolfSpeech({ speechProvider: noDirectHubSpeech }), false);
    assert.equal(resolveWerewolfTtsProvider({ speechProvider: makeProv({ volcOk: false, azureOk: true }) }), 'azure');
    assert.equal(canUseDirectWerewolfSpeech({ speechProvider: makeProv({ volcOk: false, azureOk: true }) }), false);
    assert.equal(canUseDirectWerewolfSpeech({ speechProvider: makeProv({ volcOk: true, hasStream: false }) }), false);

    // Cold-start gateway.bindWerewolf warms capabilities even when preferHubTts is passed explicitly (Azure-only setup)
    let capFetches = 0;
    const azureOnlySpeech = createSpeechProvider({
      provider: 'hub',
      hubUrl: 'https://hub.example.test',
      hostToken: 'tok-az',
      directSpeech: true,
      fetchImpl: async () => {
        capFetches += 1;
        return makeJsonResponse(200, {
          defaultProvider: 'azure',
          providers: {
            volcengine: { configured: false, capabilities: { tts: false, realtimeAsr: false } },
            azure: { configured: true, capabilities: { tts: true, stt: true } },
          },
        });
      },
    });
    const coldGw = createStackChanGateway({
      port: 0,
      speechProvider: azureOnlySpeech,
      werewolfClient: {
        async getGame() { return makeSampleGame({ gameId: 'ww_cold_az', isHumanTurn: false, channels: { public: [] }, speeches: [] }); },
        async stepGame() { return { game: makeSampleGame({ gameId: 'ww_cold_az' }), stepped: false }; },
        async submitHumanAction() { return { game: makeSampleGame({ gameId: 'ww_cold_az' }) }; },
      },
      logger: { log() {}, warn() {}, debug() {} },
    });
    const coldBound = await coldGw.bindWerewolf('ww_cold_az', { seedExisting: true, autoStep: false, preferHubTts: true });
    assert.equal(coldBound.ok, true);
    assert.equal(capFetches, 1, 'bindWerewolf must warm capabilities on cold start even with explicit preferHubTts');
    assert.equal(resolveWerewolfTtsProvider({ speechProvider: azureOnlySpeech }), 'azure');
    coldGw.unbindWerewolf();
    await coldGw.stop();

    // 2. Direct Volcengine 3.0 streaming skips Hub TTS proxy, maps legacy Azure seat voices, and passes rate='+5%'
    const directSpoken = [];
    let hubTtsCalled = 0;
    const directGame = makeSampleGame({
      gameId: 'ww_direct_volc',
      isHumanTurn: true,
      allowedActions: { active: true, action: 'vote', validTargets: [{ seatId: 'seat_2', seatNumber: 2 }] },
      speeches: [{ id: 'sp_1', seatId: 'seat_1', seatNumber: 1, voice: 'zh-CN-YunyangNeural' }],
      channels: {
        public: [
          { id: 'mod_1', kind: 'moderator', text: '天亮了。' },
          { id: 'sp_1', kind: 'speech', seatId: 'seat_1', text: '我是预言家。' },
        ],
      },
    });
    const directCtrl = createWerewolfController({
      werewolfClient: {
        async getGame() { return directGame; },
        async stepGame() { return { game: directGame, stepped: false }; },
        async submitHumanAction() { return { game: directGame }; },
        async synthesizeGameTts() { hubTtsCalled += 1; return { audio: Buffer.from([1, 2, 3]) }; },
      },
      speakItem: async (entry) => { directSpoken.push(entry); },
      getPreferredTtsProvider: () => 'volcengine',
      canUseDirectSpeech: () => true,
      pollIntervalMs: 60_000,
      interItemGapMs: 0,
    });
    const boundDirect = await directCtrl.bindGame('ww_direct_volc', { seedExisting: false, autoStep: false });
    assert.equal(boundDirect.ok, true);
    assert.equal(boundDirect.state.ttsMode, 'direct');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(hubTtsCalled, 0, 'direct Volcengine 3.0 streaming must bypass Hub /api/games/:id/tts');
    assert.equal(directSpoken.length, 3);
    assert.equal(directSpoken[0].voice, MODERATOR_VOICE);
    assert.equal(directSpoken[0].audio, null);
    assert.equal(directSpoken[0].rate, '+5%');
    assert.equal(directSpoken[1].voice, 'multi_male_taocheng_v3_uranus_bigtts');
    assert.equal(directSpoken[1].audio, null);
    assert.equal(directSpoken[2].voice, MODERATOR_VOICE);
    directCtrl.unbindGame();

    // 3. Azure-only provider maps Volcengine 3.0 voices (including emitCue) to Azure partners
    const azureSpoken = [];
    const azureGame = makeSampleGame({
      gameId: 'ww_azure_map',
      isHumanTurn: true,
      allowedActions: { active: true, action: 'speak', validTargets: [] },
      speeches: [{ id: 'sp_1', seatId: 'seat_1', seatNumber: 1, voice: 'multi_male_yangguangqingnian_v3_uranus_bigtts' }],
      channels: {
        public: [{ id: 'sp_1', kind: 'speech', seatId: 'seat_1', text: '我来表水。' }],
      },
    });
    const azureCtrl = createWerewolfController({
      werewolfClient: {
        async getGame() { return azureGame; },
        async stepGame() { return { game: azureGame, stepped: false }; },
        async submitHumanAction() { return { game: azureGame }; },
      },
      speakItem: async (entry) => { azureSpoken.push(entry); },
      getPreferredTtsProvider: () => 'azure',
      canUseDirectSpeech: () => false,
      pollIntervalMs: 60_000,
      interItemGapMs: 0,
    });
    await azureCtrl.bindGame('ww_azure_map', { seedExisting: false, autoStep: false });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(azureCtrl.getState().ttsMode, 'hub');
    assert.equal(azureSpoken.length, 2);
    assert.equal(azureSpoken[0].voice, 'zh-CN-YunxiNeural');
    assert.equal(azureSpoken[1].voice, AZURE_MODERATOR_VOICE);
    azureCtrl.unbindGame();

    // 4. Hub TTS path prefetches queue[i+1] while queue[i] is speaking and does not lose item 2 on barge-in
    const events = [];
    const firstSpeakStarted = Promise.withResolvers();
    const releaseFirstSpeak = Promise.withResolvers();
    const prefetchGame = makeSampleGame({
      gameId: 'ww_prefetch_1',
      isHumanTurn: false,
      speeches: [
        { id: 'sp_1', seatId: 'seat_1', seatNumber: 1, voice: 'multi_male_taocheng_v3_uranus_bigtts' },
        { id: 'sp_2', seatId: 'seat_2', seatNumber: 2, voice: 'multi_female_tuanzi_v3_uranus_bigtts' },
      ],
      channels: {
        public: [
          { id: 'sp_1', kind: 'speech', seatId: 'seat_1', text: '一号先说。' },
          { id: 'sp_2', kind: 'speech', seatId: 'seat_2', text: '二号接着说。' },
        ],
      },
    });
    const prefetchCtrl = createWerewolfController({
      werewolfClient: {
        async getGame() { return prefetchGame; },
        async stepGame() { return { game: prefetchGame, stepped: false }; },
        async submitHumanAction() { return { game: prefetchGame }; },
        async synthesizeGameTts(_gid, { text }) {
          events.push(`tts:${text}`);
          return { audio: Buffer.from([7, 8, 9]), contentType: 'audio/mpeg' };
        },
      },
      speakItem: async (entry) => {
        events.push(`speak_start:${entry.text}`);
        if (entry.text === '一号先说。') {
          firstSpeakStarted.resolve();
          await releaseFirstSpeak.promise;
        }
        events.push(`speak_end:${entry.text}`);
      },
      pollIntervalMs: 60_000,
      interItemGapMs: 0,
    });
    await prefetchCtrl.bindGame('ww_prefetch_1', { seedExisting: false, autoStep: false, preferHubTts: true });
    await firstSpeakStarted.promise;
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(events.includes('tts:二号接着说。'), 'item 2 Hub TTS must prefetch while item 1 is still speaking');
    assert.equal(events.includes('speak_end:一号先说。'), false);
    releaseFirstSpeak.resolve();
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(events, [
      'tts:一号先说。',
      'tts:二号接着说。',
      'speak_start:一号先说。',
      'speak_end:一号先说。',
      'speak_start:二号接着说。',
      'speak_end:二号接着说。',
    ]);
    prefetchCtrl.unbindGame();
  });

  it('auto-unbinds after repeated 401/403/404, tolerates transient 500/timeouts, and catches stepGame 403 (#1315)', async () => {
    const warnings = [];
    const autoUnbinds = [];
    const seq = [
      { ok: true, game: makeSampleGame({ gameId: 'game_401_test', isHumanTurn: false }) },
      { err: Object.assign(new Error('Werewolf API GET /api/games/game_401_test failed (401): Unauthorized'), { status: 401 }) },
      { err: Object.assign(new Error('Werewolf API GET /api/games/game_401_test failed (500): Internal error'), { status: 500 }) },
      { err: Object.assign(new Error('Werewolf API GET /api/games/game_401_test failed (401): Unauthorized'), { status: 401 }) },
      { err: Object.assign(new Error('Werewolf API GET /api/games/game_401_test failed (404): Not Found'), { status: 404 }) },
    ];
    let idx = 0;
    const ctrl = createWerewolfController({
      werewolfClient: {
        async getGame() {
          const item = seq[Math.min(idx, seq.length - 1)];
          idx += 1;
          if (item.err) throw item.err;
          return item.game;
        },
        async stepGame() { return { game: seq[0].game, stepped: false }; },
        async submitHumanAction() { return { game: seq[0].game }; },
      },
      speakItem: async () => {},
      fatalErrorThreshold: 2,
      onAutoUnbind: (reason) => autoUnbinds.push(reason),
      pollIntervalMs: 60_000,
      logger: { info() {}, warn: (...a) => warnings.push(a.join(' ')), error() {} },
    });

    await ctrl.bindGame('game_401_test', { autoStep: false, seedExisting: true });
    assert.equal(ctrl.isActive(), true);

    // 1st 401 -> stays active
    await ctrl.tick();
    assert.equal(ctrl.isActive(), true);

    // Interleaved 500 on gameId containing "401" -> must NOT auto-unbind and resets consecutive fatal count
    await ctrl.tick();
    assert.equal(ctrl.isActive(), true);

    // 1st 401 after 500 -> stays active (count = 1)
    await ctrl.tick();
    assert.equal(ctrl.isActive(), true);

    // 2nd consecutive fatal (404) -> trips threshold=2 and auto-unbinds
    await ctrl.tick();
    assert.equal(ctrl.isActive(), false);
    assert.deepEqual(autoUnbinds, ['fatal_api_error']);
    assert.ok(warnings.some((w) => w.includes('auto-unbound') && w.includes('401/403/404')));

    // Subsequent tick is a no-op (zero further polling)
    const callsAfterUnbind = idx;
    await ctrl.tick();
    assert.equal(idx, callsAfterUnbind);

    // Also verify getGame 200 + stepGame 403 twice in a row trips threshold=2
    let stepCalls = 0;
    const stepUnbinds = [];
    const stepCtrl = createWerewolfController({
      werewolfClient: {
        async getGame() { return makeSampleGame({ gameId: 'ww_step_403', isHumanTurn: false, phase: 'day_discuss' }); },
        async stepGame() {
          stepCalls += 1;
          throw Object.assign(new Error('Werewolf API POST /api/games/ww_step_403/step failed (403): Forbidden'), { status: 403 });
        },
        async submitHumanAction() { return { game: makeSampleGame() }; },
      },
      speakItem: async () => {},
      fatalErrorThreshold: 2,
      onAutoUnbind: (r) => stepUnbinds.push(r),
      pollIntervalMs: 60_000,
      logger: { info() {}, warn() {}, error() {} },
    });
    await stepCtrl.bindGame('ww_step_403', { autoStep: true, seedExisting: true });
    await stepCtrl.tick();
    assert.equal(stepCtrl.isActive(), true);
    await stepCtrl.tick();
    assert.equal(stepCtrl.isActive(), false);
    assert.equal(stepCalls, 2);
    assert.deepEqual(stepUnbinds, ['fatal_api_error']);
  });

  it('onDeviceReconnected speaks short recovery prompt during human turn with anti-spam cooldown (#1315)', async () => {
    let clock = 100_000;
    const spoken = [];
    const humanGame = makeSampleGame({
      gameId: 'ww_reconn_1',
      isHumanTurn: true,
      allowedActions: {
        action: 'vote',
        validTargets: [{ seatId: 'seat_5', seatNumber: 5 }, { seatId: 'seat_9', seatNumber: 9 }],
      },
    });
    const ctrl = createWerewolfController({
      werewolfClient: {
        async getGame() { return humanGame; },
        async stepGame() { return { game: humanGame, stepped: false }; },
        async submitHumanAction() { return { game: humanGame }; },
      },
      speakItem: async (entry) => { spoken.push(entry.text); },
      reconnectCueCooldownMs: 15_000,
      now: () => clock,
      pollIntervalMs: 60_000,
      interItemGapMs: 0,
      logger: { info() {}, warn() {}, error() {} },
    });
    await ctrl.bindGame('ww_reconn_1', { autoStep: false, seedExisting: true });
    await new Promise((r) => setTimeout(r, 20));
    const initialSpoken = spoken.length;

    const r1 = await ctrl.onDeviceReconnected();
    assert.equal(r1.spoken, true);
    assert.match(r1.text, /已重连.*投票/);
    assert.equal(spoken.length, initialSpoken + 1);

    // Within 15s cooldown -> suppressed
    clock += 5_000;
    const r2 = await ctrl.onDeviceReconnected();
    assert.equal(r2.spoken, false);
    assert.equal(r2.skipped, 'cooldown');
    assert.equal(spoken.length, initialSpoken + 1);

    // After cooldown expires -> speaks again
    clock += 15_000;
    const r3 = await ctrl.onDeviceReconnected();
    assert.equal(r3.spoken, true);
    assert.equal(spoken.length, initialSpoken + 2);
    ctrl.unbindGame();
  });

  it('gateway shows /stage offline notice on human-turn disconnect, re-syncs HUD + recovery cue on hello, and clears UI on 2x 401 (#1315)', async () => {
    let fail401 = false;
    const humanGame = makeSampleGame({
      gameId: 'ww_gw_reconn',
      isHumanTurn: true,
      allowedActions: {
        action: 'vote',
        validTargets: [{ seatId: 'seat_5', seatNumber: 5 }],
      },
    });
    const spokenTexts = [];
    const speechProvider = {
      configured: true,
      provider: 'volcengine',
      getTtsProvider: () => 'volcengine',
      getVoice: () => 'test-voice',
      getSpeed: () => 1,
      getPitch: () => 0,
      synthesize: async (text) => {
        spokenTexts.push(text);
        return { audio: Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\x3e\x00\x00\x00\x7d\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00', 'binary'), format: 'wav' };
      },
    };
    const audioCodec = {
      available: true,
      encodeAudioToOpus: async () => [Buffer.from([0x11, 0x22])],
    };
    const gw = createStackChanGateway({
      port: 0,
      lanPresenceProbe: false,
      downlinkPacing: false,
      speechProvider,
      audioCodec,
      werewolfPollIntervalMs: 60_000,
      werewolfFatalErrorThreshold: 2,
      werewolfReconnectCueCooldownMs: 30_000,
      werewolfClient: {
        async getGame() {
          if (fail401) {
            throw Object.assign(new Error('Werewolf API GET /api/games/ww_gw_reconn failed (401): Unauthorized'), { status: 401 });
          }
          return humanGame;
        },
        async stepGame() { return { game: humanGame, stepped: false }; },
        async submitHumanAction() { return { game: humanGame }; },
      },
      logger: { info() {}, warn() {}, error() {}, log() {}, debug() {} },
    });
    const addr = await gw.start();

    const openDevice = () => new Promise((resolve, reject) => {
      const wsKey = crypto.randomBytes(16).toString('base64');
      const socket = net.connect(addr.port, '127.0.0.1');
      let upgraded = false;
      let recvBuf = Buffer.alloc(0);
      const messages = [];
      const parse = () => {
        while (recvBuf.length >= 2) {
          const op = recvBuf[0] & 0x0f;
          let len = recvBuf[1] & 0x7f;
          let off = 2;
          if (len === 126) { if (recvBuf.length < 4) return; len = recvBuf.readUInt16BE(2); off = 4; }
          else if (len === 127) { if (recvBuf.length < 10) return; len = Number(recvBuf.readBigUInt64BE(2)); off = 10; }
          if (recvBuf.length < off + len) return;
          const payload = recvBuf.subarray(off, off + len);
          recvBuf = recvBuf.subarray(off + len);
          if (op === 0x1) { try { messages.push(JSON.parse(payload.toString('utf8'))); } catch {} }
        }
      };
      socket.on('connect', () => {
        socket.write([
          'GET /ws?deviceId=dc:b4:d9:77:28:7c HTTP/1.1',
          `Host: 127.0.0.1:${addr.port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${wsKey}`,
          'Sec-WebSocket-Version: 13',
        ].join('\r\n') + '\r\n\r\n');
      });
      socket.on('data', (chunk) => {
        recvBuf = Buffer.concat([recvBuf, chunk]);
        if (!upgraded) {
          const idx = recvBuf.indexOf('\r\n\r\n');
          if (idx === -1) return;
          upgraded = true;
          recvBuf = recvBuf.subarray(idx + 4);
          resolve({
            socket,
            messages,
            sendJson: (o) => socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(o), 'utf8'), { masked: true })),
          });
        }
        parse();
      });
      socket.on('error', reject);
    });

    try {
      // 1. Connect device, send hello, bind Werewolf in human turn
      const d1 = await openDevice();
      d1.sendJson({ type: 'hello', version: 1, features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000, channels: 1 } });
      await new Promise((r) => setTimeout(r, 30));
      const bindRes = await gw.bindWerewolf('ww_gw_reconn', { autoStep: false, seedExisting: true });
      assert.equal(bindRes.ok, true);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(gw.getStageState().werewolf?.offlineNotice, '');

      // 2. Abrupt disconnect during isHumanTurn -> /stage surfaces offline waiting banner
      d1.socket.destroy();
      await new Promise((r) => setTimeout(r, 50));
      assert.match(gw.getStageState().werewolf?.offlineNotice || '', /已离线.*等待重连/);

      // 3. Reconnect + hello -> /stage clears offlineNotice, HUD re-pushed, short recovery cue spoken once
      const beforeCueCount = spokenTexts.length;
      const d2 = await openDevice();
      d2.sendJson({ type: 'hello', version: 1, features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000, channels: 1 } });
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(gw.getStageState().werewolf?.offlineNotice, '');
      const hudCalls = d2.messages.filter((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.screen.set_werewolf_hud');
      assert.ok(hudCalls.length >= 1, 'reconnected device must receive self.screen.set_werewolf_hud');
      assert.ok(
        spokenTexts.slice(beforeCueCount).some((t) => t.includes('设备已重连')),
        `expected recovery voice cue on hello, got: ${JSON.stringify(spokenTexts)}`,
      );

      // 4. Rapid second reconnect within cooldown re-pushes HUD without repeating recovery voice cue
      const afterFirstReconnectSpoken = spokenTexts.length;
      d2.socket.destroy();
      await new Promise((r) => setTimeout(r, 30));
      const d3 = await openDevice();
      d3.sendJson({ type: 'hello', version: 1, features: { mcp: true }, audio_params: { format: 'opus', sample_rate: 16000, channels: 1 } });
      await new Promise((r) => setTimeout(r, 60));
      assert.ok(
        d3.messages.some((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.screen.set_werewolf_hud'),
        'second reconnect must still re-sync HUD',
      );
      assert.equal(spokenTexts.length, afterFirstReconnectSpoken, 'voice recovery cue must respect cooldown');
      d3.socket.destroy();

      // 5. Gateway-level 2x consecutive 401 auto-unbinds and clears /stage
      fail401 = true;
      const gwFast = createStackChanGateway({
        port: 0,
        lanPresenceProbe: false,
        downlinkPacing: false,
        werewolfPollIntervalMs: 60,
        werewolfFatalErrorThreshold: 2,
        werewolfClient: {
          calls: 0,
          async getGame() {
            this.calls += 1;
            if (this.calls === 1) return humanGame;
            throw Object.assign(new Error('Werewolf API GET /api/games/ww_gw_reconn failed (401): Unauthorized'), { status: 401 });
          },
          async stepGame() { return { game: humanGame, stepped: false }; },
          async submitHumanAction() { return { game: humanGame }; },
        },
        logger: { info() {}, warn() {}, error() {}, log() {}, debug() {} },
      });
      await gwFast.start();
      try {
        await gwFast.bindWerewolf('ww_gw_reconn', { autoStep: false, seedExisting: true });
        await new Promise((r) => setTimeout(r, 260));
        assert.equal(gwFast.getWerewolfState().active, false, 'gateway must auto-unbind after 2 consecutive 401s');
        assert.equal(gwFast.getStageState().werewolf, null, 'gateway must clear /stage on auto-unbind');
      } finally {
        await gwFast.stop();
      }
    } finally {
      await gw.stop();
    }
  });
});
