'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  GAME_PHASES,
  createUndercoverGame,
  getCurrentSpeakerSeat,
  getRoundSpeakingOrder,
  getPkEligibleVoters,
  getValidVoteTargetsForSeat,
  detectDuplicateSpeech,
  containsSecretWordViolation,
  submitSpeech,
  submitVote,
  advanceFromReveal,
  submitSpectatorGuess,
  projectPlayerView,
  projectGameView,
  buildAgentTurnPrompt,
  parseAgentTurnOutput,
  generateRuleBotAction,
  formatSeatDisplayName,
  syncSeatEffectiveModel,
  MODERATOR_VOICE,
  AZURE_MODERATOR_VOICE,
  mapGameVoiceToProvider,
} = require('../src/lib/gameEngine');

test('gameEngine enforces hard secrecy boundaries for players and blind spectators', () => {
  const game = createUndercoverGame({
    memberId: 'owner-1',
    memberDisplayName: '爸爸',
    playMode: 'play',
    seatCount: 4,
    lineupMode: 'random',
    availableAgents: [
      { hostId: 'h1', displayName: 'Agent-A', adapterType: 'copilot-cli', online: true, availableModels: ['gpt-5'], defaultModel: 'gpt-5' },
      { hostId: 'h2', displayName: 'Agent-B', adapterType: 'dsh', online: true, availableModels: ['claude-4'], defaultModel: 'claude-4' },
    ],
    gameNumber: 1,
  });

  const civWord = game.wordPair.civilianWord;
  const spyWord = game.wordPair.undercoverWord;
  assert.notEqual(civWord, spyWord);

  const civilianSeat = game.seats.find((s) => s.role === 'civilian');
  const spySeat = game.seats.find((s) => s.role === 'undercover');
  assert.ok(civilianSeat && spySeat);

  // Record a spectator guess and ensure it never leaks into any player view or prompt
  const guessRes = submitSpectatorGuess(game, 'spec-1', spySeat.seatId);
  assert.equal(guessRes.ok, true);

  const civView = projectPlayerView(game, civilianSeat.seatId);
  assert.equal(civView.mySeat.word, civWord);
  assert.equal(civView.mySeat.role, undefined);
  const civJson = JSON.stringify(civView);
  assert.equal(civJson.includes(spyWord), false, 'civilian view must never include undercover word');
  assert.equal(civJson.includes('spectatorGuesses'), false, 'player view must never include spectator guesses');

  const civPromptObj = buildAgentTurnPrompt(game, civilianSeat.seatId);
  assert.ok(civPromptObj && civPromptObj.prompt.includes(civWord));
  assert.equal(civPromptObj.prompt.includes(spyWord), false, 'civilian prompt must never include undercover word');
  assert.equal(civPromptObj.prompt.includes('spec-1'), false);

  // Active human player cannot elevate to god view while game is running
  const humanElevated = projectGameView(game, { viewerMemberId: 'owner-1', viewMode: 'god' });
  assert.equal(humanElevated.viewMode, 'player');
  assert.equal(humanElevated.canToggleGodView, false);
  assert.equal(humanElevated.wordPair, undefined);
  assert.equal(humanElevated.seats.some((s) => s.role), false);
  assert.equal(humanElevated.seats.filter((s) => s.word).length, 1);

  // Blind spectator receives zero words, zero roles, zero thoughts
  const blindSpec = projectGameView(game, { viewerMemberId: 'spec-1', viewMode: 'blind' });
  assert.equal(blindSpec.viewMode, 'blind');
  assert.equal(blindSpec.canToggleGodView, true);
  assert.equal(blindSpec.wordPair, undefined);
  const blindJson = JSON.stringify(blindSpec);
  assert.equal(blindJson.includes(civWord), false, 'blind spectator must not receive civilian word');
  assert.equal(blindJson.includes(spyWord), false, 'blind spectator must not receive undercover word');

  // God spectator (non-player) receives wordPair and roles
  const godSpec = projectGameView(game, { viewerMemberId: 'spec-1', viewMode: 'god' });
  assert.equal(godSpec.viewMode, 'god');
  assert.equal(godSpec.wordPair.civilianWord, civWord);
  assert.equal(godSpec.wordPair.undercoverWord, spyWord);
  assert.equal(godSpec.seats.every((s) => Boolean(s.role && s.word)), true);
});

test('gameEngine validates illegal turns/votes and completes full game with side-by-side replay', () => {
  const game = createUndercoverGame({
    memberId: 'owner-1',
    memberDisplayName: '爸爸',
    playMode: 'spectate',
    seatCount: 4,
    lineupMode: 'random',
    availableAgents: [],
    gameNumber: 2,
  });

  // Out-of-turn speak rejected
  const speaker = getCurrentSpeakerSeat(game);
  const wrongSeat = game.seats.find((s) => s.seatId !== speaker.seatId);
  const badSpeak = submitSpeech(game, wrongSeat.seatId, { text: '抢话测试' });
  assert.equal(badSpeak.ok, false);
  assert.equal(badSpeak.code, 'NOT_YOUR_TURN');

  // Complete speaking phase via Rule-Bot
  while (game.phase === GAME_PHASES.SPEAKING) {
    const cur = getCurrentSpeakerSeat(game);
    const act = generateRuleBotAction(game, cur.seatId);
    const res = submitSpeech(game, cur.seatId, { text: act.speech, thought: act.thought, source: 'rule-bot' });
    assert.equal(res.ok, true);
  }
  assert.equal(game.phase, GAME_PHASES.VOTING);

  // Self-vote rejected
  const voter = game.seats[0];
  const badVote = submitVote(game, voter.seatId, { targetSeatId: voter.seatId });
  assert.equal(badVote.ok, false);
  assert.equal(badVote.code, 'SELF_VOTE_FORBIDDEN');

  // Spectator guess on the real undercover before finish
  const realSpy = game.seats.find((s) => s.role === 'undercover');
  submitSpectatorGuess(game, 'owner-1', realSpy.seatId);

  // Vote out the undercover to verify civilian win
  for (const s of game.seats) {
    if (!s.alive) continue;
    const target = s.seatId === realSpy.seatId
      ? game.seats.find((o) => o.seatId !== s.seatId).seatId
      : realSpy.seatId;
    const res = submitVote(game, s.seatId, { targetSeatId: target, source: 'rule-bot' });
    assert.equal(res.ok, true);
  }

  assert.equal(game.phase, GAME_PHASES.FINISHED);
  assert.equal(game.winner, 'civilian');

  const finalView = projectGameView(game, { viewerMemberId: 'owner-1', viewMode: 'blind' });
  assert.equal(finalView.viewMode, 'finished');
  assert.ok(Array.isArray(finalView.replayBySeat));
  assert.equal(finalView.replayBySeat.length, 4);
  assert.equal(finalView.guessResult.correct, true);
  assert.equal(finalView.guessResult.targetSeatId, realSpy.seatId);
});

test('parseAgentTurnOutput extracts structured JSON and rejects leaked secret word or duplicate speech', () => {
  const parsedLeak = parseAgentTurnOutput(
    '```json\n{"thought":"试探一下","speech":"我拿到的是苹果，甜甜的"}\n```',
    { phase: GAME_PHASES.SPEAKING, seatWord: '苹果' },
  );
  assert.equal(parsedLeak.ok, false);
  assert.equal(parsedLeak.code, 'SECRET_WORD_LEAKED');

  const parsedClean = parseAgentTurnOutput(
    '```json\n{"thought":"试探一下","speech":"咬起来脆甜多汁的常见水果"}\n```',
    { phase: GAME_PHASES.SPEAKING, seatWord: '苹果' },
  );
  assert.equal(parsedClean.ok, true);
  assert.equal(parsedClean.thought, '试探一下');
  assert.equal(parsedClean.speech, '咬起来脆甜多汁的常见水果');

  const parsedVote = parseAgentTurnOutput(
    '{"thought":"2号偏题了","targetSeatId":"seat_2"}',
    { phase: GAME_PHASES.VOTING, validTargetIds: ['seat_2', 'seat_3'] },
  );
  assert.equal(parsedVote.ok, true);
  assert.equal(parsedVote.targetSeatId, 'seat_2');

  const fallbackVote = parseAgentTurnOutput(
    '我投给 seat_3 吧',
    { phase: GAME_PHASES.VOTING, validTargetIds: ['seat_2', 'seat_3'] },
  );
  assert.equal(fallbackVote.ok, true);
  assert.equal(fallbackVote.targetSeatId, 'seat_3');
});

test('tie vote triggers pk_speaking -> pk_voting and either eliminates unique top seat or advances cleanly on PK tie', () => {
  // Case A: 2-2 tie -> PK speaking -> PK voting -> unique top seat eliminated
  const gameA = createUndercoverGame({
    memberId: 'owner-1',
    memberDisplayName: '爸爸',
    playMode: 'spectate',
    seatCount: 4,
    undercoverIndices: [0],
    lineupMode: 'random',
    availableAgents: [],
    gameNumber: 3,
  });

  while (gameA.phase === GAME_PHASES.SPEAKING) {
    const cur = getCurrentSpeakerSeat(gameA);
    const act = generateRuleBotAction(gameA, cur.seatId);
    submitSpeech(gameA, cur.seatId, { text: act.speech, thought: act.thought, source: 'rule-bot' });
  }

  // Force a 2-2 tie between seat_1 and seat_2
  const [s1, s2, s3, s4] = gameA.seats;
  submitVote(gameA, s1.seatId, { targetSeatId: s2.seatId });
  submitVote(gameA, s2.seatId, { targetSeatId: s1.seatId });
  submitVote(gameA, s3.seatId, { targetSeatId: s2.seatId });
  submitVote(gameA, s4.seatId, { targetSeatId: s1.seatId });

  assert.equal(gameA.phase, GAME_PHASES.PK_SPEAKING);
  assert.deepEqual(gameA.pkState.candidates, [s1.seatId, s2.seatId]);
  assert.equal(getCurrentSpeakerSeat(gameA).seatId, s1.seatId);

  // Both PK candidates deliver 1 PK speech
  const pkSp1 = submitSpeech(gameA, s1.seatId, { text: '我补充一个全新外观细节，绝对不是卧底', source: 'agent' });
  assert.equal(pkSp1.ok, true);
  assert.equal(gameA.speeches[gameA.speeches.length - 1].isPk, true);
  assert.equal(getCurrentSpeakerSeat(gameA).seatId, s2.seatId);

  const pkSp2 = submitSpeech(gameA, s2.seatId, { text: '我从使用场景反驳一号，我的词更常见于早餐', source: 'agent' });
  assert.equal(pkSp2.ok, true);
  assert.equal(gameA.phase, GAME_PHASES.PK_VOTING);

  // Only non-candidates (s3, s4) vote in PK, and only PK candidates (s1, s2) are valid targets
  assert.deepEqual(getPkEligibleVoters(gameA).map((s) => s.seatId), [s3.seatId, s4.seatId]);
  assert.deepEqual(getValidVoteTargetsForSeat(gameA, s3.seatId).map((t) => t.seatId), [s1.seatId, s2.seatId]);
  const badPkTarget = submitVote(gameA, s3.seatId, { targetSeatId: s4.seatId });
  assert.equal(badPkTarget.ok, false);
  assert.equal(badPkTarget.code, 'INVALID_TARGET');

  // Both s3 and s4 vote for s1 (the undercover) -> s1 eliminated -> civilian wins
  assert.equal(submitVote(gameA, s3.seatId, { targetSeatId: s1.seatId }).ok, true);
  assert.equal(submitVote(gameA, s4.seatId, { targetSeatId: s1.seatId }).ok, true);
  assert.equal(gameA.phase, GAME_PHASES.FINISHED);
  assert.equal(gameA.winner, 'civilian');
  assert.equal(gameA.pkState, null);
  assert.equal(gameA.roundResults[0].eliminatedSeatId, s1.seatId);
  assert.ok(gameA.roundResults[0].pk);

  // Case B: PK voting still tied -> no elimination, enters reveal_vote -> advances cleanly to round 2
  const gameB = createUndercoverGame({
    memberId: 'owner-1',
    memberDisplayName: '爸爸',
    playMode: 'spectate',
    seatCount: 4,
    lineupMode: 'random',
    availableAgents: [],
    gameNumber: 4,
  });
  while (gameB.phase === GAME_PHASES.SPEAKING) {
    const cur = getCurrentSpeakerSeat(gameB);
    const act = generateRuleBotAction(gameB, cur.seatId);
    submitSpeech(gameB, cur.seatId, { text: act.speech, thought: act.thought, source: 'rule-bot' });
  }
  const [b1, b2, b3, b4] = gameB.seats;
  submitVote(gameB, b1.seatId, { targetSeatId: b2.seatId });
  submitVote(gameB, b2.seatId, { targetSeatId: b1.seatId });
  submitVote(gameB, b3.seatId, { targetSeatId: b2.seatId });
  submitVote(gameB, b4.seatId, { targetSeatId: b1.seatId });
  assert.equal(gameB.phase, GAME_PHASES.PK_SPEAKING);

  submitSpeech(gameB, b1.seatId, { text: '一号PK辩解：保存条件很讲究温度', source: 'agent' });
  submitSpeech(gameB, b2.seatId, { text: '二号PK辩解：平时聚会场合经常能见到它', source: 'agent' });
  assert.equal(gameB.phase, GAME_PHASES.PK_VOTING);

  // 1-1 PK tie
  submitVote(gameB, b3.seatId, { targetSeatId: b1.seatId });
  submitVote(gameB, b4.seatId, { targetSeatId: b2.seatId });
  assert.equal(gameB.phase, GAME_PHASES.REVEAL_VOTE);
  assert.equal(gameB.pkState, null);
  assert.equal(gameB.roundResults[0].eliminatedSeatId, null);
  assert.equal(gameB.roundResults[0].isTie, true);

  const adv = advanceFromReveal(gameB);
  assert.equal(adv.ok, true);
  assert.equal(gameB.phase, GAME_PHASES.SPEAKING);
  assert.equal(gameB.round, 2);
});

const {
  AzureStorageStore,
  MESSAGE_TABLE_CHUNK_CHARS,
  MESSAGE_TABLE_MAX_CHUNKS,
} = require('../src/lib/store');

test('AzureStorageStore saveGame/getGame/listGamesForMember writes flat table properties and supports blob overflow', async () => {
  const tableRows = new Map();
  const blobs = new Map();
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  store.sessionsTable = {
    async upsertEntity(entity) {
      for (const [k, v] of Object.entries(entity)) {
        assert.notEqual(typeof v, 'object', `Azure Table entity property "${k}" must be primitive, got object`);
      }
      tableRows.set(`${entity.partitionKey}:${entity.rowKey}`, { ...entity });
    },
    async getEntity(pk, rk) {
      const row = tableRows.get(`${pk}:${rk}`);
      if (!row) throw Object.assign(new Error('NotFound'), { statusCode: 404 });
      return row;
    },
    async *listEntities() {
      for (const row of tableRows.values()) {
        if (row.partitionKey === 'game') yield row;
      }
    },
  };
  store.blobContainer = {
    getBlockBlobClient(key) {
      return {
        async uploadData(buf) {
          blobs.set(key, Buffer.from(buf));
        },
        async downloadToBuffer() {
          const buf = blobs.get(key);
          if (!buf) throw new Error(`Missing blob ${key}`);
          return buf;
        },
      };
    },
  };

  const inlineGame = createUndercoverGame({
    memberId: 'owner-1',
    memberDisplayName: '爸爸',
    playMode: 'spectate',
    seatCount: 4,
    lineupMode: 'random',
    availableAgents: [],
    gameNumber: 1,
  });
  const savedInline = await store.saveGame(inlineGame);
  const loadedInline = await store.getGame(savedInline.gameId);
  assert.equal(loadedInline.gameId, savedInline.gameId);
  assert.equal(loadedInline.seats.length, 4);

  const largeGame = {
    ...createUndercoverGame({
      memberId: 'owner-1',
      memberDisplayName: '爸爸',
      playMode: 'spectate',
      seatCount: 4,
      lineupMode: 'random',
      availableAgents: [],
      gameNumber: 2,
    }),
    padding: 'x'.repeat(MESSAGE_TABLE_CHUNK_CHARS * MESSAGE_TABLE_MAX_CHUNKS + 1024),
  };
  const savedLarge = await store.saveGame(largeGame);
  assert.equal(blobs.size, 1);
  const loadedLarge = await store.getGame(savedLarge.gameId);
  assert.equal(loadedLarge.gameId, savedLarge.gameId);
  assert.equal(loadedLarge.padding.length, largeGame.padding.length);

  const listed = await store.listGamesForMember('owner-1', { gameType: 'undercover' });
  assert.equal(listed.length, 2);
  assert.ok(listed.some((g) => g.gameId === savedInline.gameId));
  assert.ok(listed.some((g) => g.gameId === savedLarge.gameId));
});

const {
  DEFAULT_AGENT_TURN_TIMEOUT_MS,
  MAX_AGENT_TURN_TIMEOUT_MS,
  MAX_RETAINED_FINISHED_GAMES,
  pruneFinishedGamesForMember,
  notifyGameTurnWaiter,
  buildAzureTtsSsml,
  handleListGames,
  handleCreateGame,
  handleGameAction,
  handleStepGame,
  handleGameTts,
  handleAgentReply,
  handleDeleteGamesBatch,
} = require('../src/functions/games');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { signSessionToken } = require('../src/lib/auth');

test('buildAzureTtsSsml escapes XML and allowlists neural voice names', () => {
  const ssml = buildAzureTtsSsml({
    text: '我觉得 <1号> & "2号" 有问题',
    voice: 'zh-CN-YunyangNeural',
    rate: '+5%',
  });
  assert.ok(ssml.includes('name="zh-CN-YunyangNeural"'));
  assert.ok(ssml.includes('&lt;1号&gt; &amp; &quot;2号&quot;'));

  const injected = buildAzureTtsSsml({
    text: 'hello',
    voice: 'evil"><break/>',
  });
  assert.equal(injected.includes('evil'), false);
  assert.ok(injected.includes('zh-CN-XiaochenNeural'));
});

test('handleGameTts reads strictly from Capability Vault, rejects env-only with 503, and streams audio/mpeg when Vault has azure_speech', async () => {
  const { encryptFields } = require('../src/lib/capabilityVault');
  const { resetTtsCircuitForTest } = require('../src/lib/speechBroker');
  resetTtsCircuitForTest();
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevOwner = process.env.HUB_OWNER_GITHUB_LOGIN;
  const secret = 'test-game-tts-session-secret-123456';
  process.env.HUB_SESSION_SECRET = secret;
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  const mem = new MemoryStore();
  resetStoreForTest(mem);
  try {
    const game = createUndercoverGame({
      memberId: 'owner',
      memberDisplayName: '爸爸',
      playMode: 'spectate',
      seatCount: 4,
      lineupMode: 'random',
      availableAgents: [],
      gameNumber: 1,
    });
    await mem.saveGame(game);

    const cookie = signSessionToken('owner');
    const makeReq = (body) => ({
      params: { gameId: game.gameId },
      headers: new Headers({ cookie: `hub_session=${cookie}` }),
      async json() { return body; },
    });

    // Vault empty EVEN WITH HUB_AZURE_SPEECH_KEY env var -> 503 TTS_NOT_CONFIGURED + Vault hint
    const envOnly = {
      HUB_SESSION_SECRET: secret,
      HUB_AZURE_SPEECH_KEY: 'ignored-process-env-key',
      HUB_AZURE_SPEECH_REGION: 'eastus',
    };
    const unconfigured = await handleGameTts(makeReq({ text: '你好' }), { env: envOnly });
    assert.equal(unconfigured.status, 503);
    assert.equal(unconfigured.jsonBody.code, 'TTS_NOT_CONFIGURED');
    assert.match(unconfigured.jsonBody.hint, /云能力密钥/);

    // GET /api/games reports ttsEnabled: false when Vault is empty
    const listBefore = await handleListGames({
      url: 'http://localhost/api/games',
      headers: new Headers({ cookie: `hub_session=${cookie}` }),
    });
    assert.equal(listBefore.status, 200);
    assert.equal(listBefore.jsonBody.ttsEnabled, false);

    // Seed azure_speech into Capability Vault
    await mem.saveCapabilityVault(undefined, {
      keys: {
        azure_speech: {
          keyId: 'azure_speech',
          encrypted: encryptFields({ key: 'vault-game-speech-key', region: 'eastus' }, secret),
          updatedAt: '2026-12-28T10:00:00.000Z',
          updatedBy: 'owner',
        },
      },
    });

    const listAfter = await handleListGames({
      url: 'http://localhost/api/games',
      headers: new Headers({ cookie: `hub_session=${cookie}` }),
    });
    assert.equal(listAfter.status, 200);
    assert.equal(listAfter.jsonBody.ttsEnabled, true);

    let capturedUrl = '';
    let capturedKey = '';
    let capturedBody = '';
    const okRes = await handleGameTts(
      makeReq({ text: '夏天吃很甜', seatId: game.seats[0].seatId }),
      {
        env: { HUB_SESSION_SECRET: secret },
        fetchImpl: async (url, init) => {
          capturedUrl = url;
          capturedKey = init.headers['Ocp-Apim-Subscription-Key'];
          capturedBody = init.body;
          return {
            ok: true,
            status: 200,
            async arrayBuffer() { return Uint8Array.from([0x49, 0x44, 0x33]).buffer; },
          };
        },
      },
    );
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers['Content-Type'], 'audio/mpeg');
    assert.equal(okRes.headers['X-Speech-Provider'], 'azure');
    assert.equal(capturedUrl, 'https://eastus.tts.speech.microsoft.com/cognitiveservices/v1');
    assert.equal(capturedKey, 'vault-game-speech-key');
    assert.ok(capturedBody.includes(mapGameVoiceToProvider(game.seats[0].voice, 'azure')));
    assert.equal(Buffer.isBuffer(okRes.body), true);

    // Upstream 401 returns rich Chinese error with upstreamStatus & Vault hint
    const errRes = await handleGameTts(
      makeReq({ text: '错误测试' }),
      {
        env: { HUB_SESSION_SECRET: secret },
        fetchImpl: async () => ({ ok: false, status: 401, async text() { return 'Invalid key'; } }),
      },
    );
    assert.equal(errRes.status, 502);
    assert.equal(errRes.jsonBody.upstreamStatus, 401);
    assert.match(errRes.jsonBody.error, /HTTP 401/);
    assert.match(errRes.jsonBody.hint, /云能力密钥/);

    // Volcengine 3.0 only Vault -> ttsEnabled: true, calls Volcengine 3.0 HTTP streaming & maps legacy Azure voice
    await mem.saveCapabilityVault((await mem.getCapabilityVault()).etag, {
      keys: {
        volcengine_speech: {
          keyId: 'volcengine_speech',
          encrypted: encryptFields({ apiKey: 'vault-volc-game-key' }, secret),
          updatedAt: '2026-12-29T04:00:00.000Z',
          updatedBy: 'owner',
        },
      },
    });
    const listVolc = await handleListGames({
      url: 'http://localhost/api/games',
      headers: new Headers({ cookie: `hub_session=${cookie}` }),
    });
    assert.equal(listVolc.status, 200);
    assert.equal(listVolc.jsonBody.ttsEnabled, true);

    let volcUrl = '';
    let volcPayload = null;
    const mp3B64 = Buffer.from([0x49, 0x44, 0x33, 0x03]).toString('base64');
    const volcRes = await handleGameTts(
      makeReq({ text: '我是好人，听我发言', voice: 'zh-CN-YunyangNeural' }),
      {
        env: { HUB_SESSION_SECRET: secret },
        fetchImpl: async (url, init) => {
          volcUrl = String(url);
          volcPayload = JSON.parse(init.body);
          return {
            ok: true,
            status: 200,
            async text() { return `${JSON.stringify({ audio: mp3B64 })}\n`; },
          };
        },
      },
    );
    assert.equal(volcRes.status, 200);
    assert.equal(volcRes.headers['Content-Type'], 'audio/mpeg');
    assert.equal(volcRes.headers['X-Speech-Provider'], 'volcengine');
    assert.match(volcUrl, /\/api\/v3\/text-to-speech\/multi_male_taocheng_v3_uranus_bigtts\/streaming$/);
    assert.equal(volcPayload.model_id, 'doubao-seed-tts-3.0');
    assert.equal(volcPayload.output_format.format, 'mp3');
    assert.equal(volcPayload.voice_settings.speed, 1.05);

    // Dual-configured Vault: prefers Volcengine 3.0 first, falls back to Azure if Volcengine errors transiently
    await mem.saveCapabilityVault((await mem.getCapabilityVault()).etag, {
      keys: {
        volcengine_speech: {
          keyId: 'volcengine_speech',
          encrypted: encryptFields({ apiKey: 'vault-volc-game-key' }, secret),
          updatedAt: '2026-12-29T04:00:00.000Z',
          updatedBy: 'owner',
        },
        azure_speech: {
          keyId: 'azure_speech',
          encrypted: encryptFields({ key: 'vault-azure-fallback-key', region: 'eastus' }, secret),
          updatedAt: '2026-12-29T04:00:00.000Z',
          updatedBy: 'owner',
        },
      },
    });
    const triedUrls = [];
    const fallbackRes = await handleGameTts(
      makeReq({ text: '降级测试', voice: MODERATOR_VOICE }),
      {
        env: { HUB_SESSION_SECRET: secret },
        fetchImpl: async (url, init) => {
          triedUrls.push(String(url));
          if (String(url).includes('volces.com')) {
            return { ok: false, status: 503, async text() { return 'Volcengine overloaded'; } };
          }
          assert.ok(String(init.body).includes(AZURE_MODERATOR_VOICE));
          return {
            ok: true,
            status: 200,
            async arrayBuffer() { return Uint8Array.from([0x49, 0x44, 0x33]).buffer; },
          };
        },
      },
    );
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.headers['X-Speech-Provider'], 'azure');
    assert.equal(fallbackRes.headers['X-Speech-Fallback'], '1');
    assert.equal(triedUrls.length, 2);
    assert.match(triedUrls[0], /volces\.com/);
    assert.match(triedUrls[1], /tts\.speech\.microsoft\.com/);
  } finally {
    resetTtsCircuitForTest();
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevOwner === undefined) delete process.env.HUB_OWNER_GITHUB_LOGIN;
    else process.env.HUB_OWNER_GITHUB_LOGIN = prevOwner;
  }
});

test('gameEngine supports 3~8 seats, single-host multi-model mix, and Agent+Model seat labels', () => {
  const singleCopilotHost = {
    hostId: 'mom-pc-copilot',
    displayName: '妈妈电脑-copilot',
    adapterType: 'copilot-cli',
    online: true,
    defaultModel: 'gemini-4-neon',
    availableModels: ['gemini-4-neon', 'gpt-6.2-sol', 'grok-4.7'],
  };
  const dshHost = {
    hostId: 'office-dsh',
    displayName: '公司台式机',
    adapterType: 'dsh',
    online: true,
    defaultModel: 'deepseek-v4-pro',
    availableModels: ['deepseek-v4-pro'],
  };

  // 3-seat game (minimum) -> 1 undercover
  const g3 = createUndercoverGame({
    memberId: 'owner',
    playMode: 'spectate',
    seatCount: 3,
    lineupMode: 'random',
    availableAgents: [singleCopilotHost],
    gameNumber: 1,
  });
  assert.equal(g3.seats.length, 3);
  assert.equal(g3.undercoverCount, 1);
  assert.equal(g3.seats.filter((s) => s.role === 'undercover').length, 1);
  // All 3 seats on the same host should pick 3 distinct models from availableModels
  const g3Models = new Set(g3.seats.map((s) => s.model));
  assert.equal(g3Models.size, 3);
  // Labels highlight Agent Type + Model, never machine name
  for (const s of g3.seats) {
    assert.ok(s.label.includes(`Copilot · ${s.model}`), `expected Agent+Model label, got ${s.label}`);
    assert.equal(s.label.includes('妈妈电脑'), false, 'label must not include machine name');
  }

  // 8-seat game (maximum) -> defaults to 2 undercovers; clamps >8 to 8 and <3 to 3
  const g8 = createUndercoverGame({
    memberId: 'owner',
    playMode: 'spectate',
    seatCount: 12,
    lineupMode: 'custom',
    customSeats: [
      { hostId: 'mom-pc-copilot', model: '', persona: '逻辑派' },
      { hostId: 'office-dsh', model: '', persona: '直球派' },
    ],
    availableAgents: [singleCopilotHost, dshHost],
    gameNumber: 2,
  });
  assert.equal(g8.seats.length, 8);
  assert.equal(g8.undercoverCount, 2);
  assert.equal(g8.seats.filter((s) => s.role === 'undercover').length, 2);
  assert.equal(formatSeatDisplayName(g8.seats[1]), 'DSH · deepseek-v4-pro');

  // 6-seat game allows explicit 1 undercover override
  const g6OneSpy = createUndercoverGame({
    memberId: 'owner',
    playMode: 'spectate',
    seatCount: 6,
    undercoverCount: 1,
    availableAgents: [],
    gameNumber: 3,
  });
  assert.equal(g6OneSpy.seats.length, 6);
  assert.equal(g6OneSpy.undercoverCount, 1);
  assert.equal(g6OneSpy.seats.filter((s) => s.role === 'undercover').length, 1);

  const gMin = createUndercoverGame({ seatCount: 1, playMode: 'spectate', availableAgents: [] });
  assert.equal(gMin.seats.length, 3);
});

test('gameEngine 6-player 2-undercover win conditions for both civilian and undercover victories', () => {
  // Scenario A: Civilian wins only after BOTH undercovers are eliminated
  const gCiv = createUndercoverGame({
    memberId: 'owner',
    playMode: 'spectate',
    seatCount: 6,
    undercoverCount: 2,
    undercoverIndices: [0, 1],
    availableAgents: [],
    gameNumber: 10,
  });
  assert.equal(gCiv.undercoverCount, 2);
  const promptBundle = buildAgentTurnPrompt(gCiv, gCiv.seats[0].seatId);
  assert.ok(promptBundle.systemPrompt.includes('6 人'));
  assert.ok(promptBundle.systemPrompt.includes('2 人'));

  // Round 1: eliminate 1st undercover (seat_1) -> game should NOT finish yet
  while (gCiv.phase === GAME_PHASES.SPEAKING) {
    const cur = getCurrentSpeakerSeat(gCiv);
    submitSpeech(gCiv, cur.seatId, { text: `R1 ${cur.seatId}`, source: 'rule-bot' });
  }
  for (const s of gCiv.seats.filter((x) => x.alive)) {
    const target = s.seatId === 'seat_1' ? 'seat_3' : 'seat_1';
    submitVote(gCiv, s.seatId, { targetSeatId: target, source: 'rule-bot' });
  }
  assert.equal(gCiv.phase, GAME_PHASES.REVEAL_VOTE);
  assert.equal(gCiv.winner, null);

  // Round 2: eliminate 2nd undercover (seat_2) -> civilians win
  advanceFromReveal(gCiv);
  while (gCiv.phase === GAME_PHASES.SPEAKING) {
    const cur = getCurrentSpeakerSeat(gCiv);
    submitSpeech(gCiv, cur.seatId, { text: `R2 ${cur.seatId}`, source: 'rule-bot' });
  }
  submitSpectatorGuess(gCiv, 'owner', 'seat_2');
  for (const s of gCiv.seats.filter((x) => x.alive)) {
    const target = s.seatId === 'seat_2' ? 'seat_3' : 'seat_2';
    submitVote(gCiv, s.seatId, { targetSeatId: target, source: 'rule-bot' });
  }
  assert.equal(gCiv.phase, GAME_PHASES.FINISHED);
  assert.equal(gCiv.winner, 'civilian');
  const finalView = projectGameView(gCiv, { viewerMemberId: 'owner', viewMode: 'blind' });
  assert.equal(finalView.guessResult.correct, true);
  assert.deepEqual(finalView.guessResult.actualUndercoverSeatIds, ['seat_1', 'seat_2']);

  // Scenario B: Undercovers win when alive undercovers >= alive civilians (4 alive: 2 vs 2)
  const gSpy = createUndercoverGame({
    memberId: 'owner',
    playMode: 'spectate',
    seatCount: 6,
    undercoverCount: 2,
    undercoverIndices: [0, 1],
    availableAgents: [],
    gameNumber: 11,
  });
  // Round 1: eliminate civilian seat_3 -> 5 alive (2 spy vs 3 civ) -> continues
  while (gSpy.phase === GAME_PHASES.SPEAKING) {
    const cur = getCurrentSpeakerSeat(gSpy);
    submitSpeech(gSpy, cur.seatId, { text: `R1 ${cur.seatId}`, source: 'rule-bot' });
  }
  for (const s of gSpy.seats.filter((x) => x.alive)) {
    const target = s.seatId === 'seat_3' ? 'seat_4' : 'seat_3';
    submitVote(gSpy, s.seatId, { targetSeatId: target, source: 'rule-bot' });
  }
  assert.equal(gSpy.phase, GAME_PHASES.REVEAL_VOTE);

  // Round 2: eliminate civilian seat_4 -> 4 alive (2 spy vs 2 civ) -> undercovers win!
  advanceFromReveal(gSpy);
  while (gSpy.phase === GAME_PHASES.SPEAKING) {
    const cur = getCurrentSpeakerSeat(gSpy);
    submitSpeech(gSpy, cur.seatId, { text: `R2 ${cur.seatId}`, source: 'rule-bot' });
  }
  for (const s of gSpy.seats.filter((x) => x.alive)) {
    const target = s.seatId === 'seat_4' ? 'seat_5' : 'seat_4';
    submitVote(gSpy, s.seatId, { targetSeatId: target, source: 'rule-bot' });
  }
  assert.equal(gSpy.phase, GAME_PHASES.FINISHED);
  assert.equal(gSpy.winner, 'undercover');
});

test('effectiveModel writeback syncs seat.model and seat.label via syncSeatEffectiveModel and handleAgentReply', async () => {
  const prevTokens = process.env.HUB_HOST_TOKENS_JSON;
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'copilot-node-1': 'test-game-host-token-123456' });
  const mem = new MemoryStore();
  resetStoreForTest(mem);
  try {
    const game = createUndercoverGame({
      memberId: 'owner',
      playMode: 'spectate',
      seatCount: 3,
      lineupMode: 'custom',
      customSeats: [
        { hostId: 'copilot-node-1', model: '', persona: '逻辑派' },
        { hostId: 'copilot-node-1', model: 'gpt-6.2-sol', persona: '直球派' },
        { hostId: 'rule-bot', model: 'rule-bot', persona: '谨慎派' },
      ],
      availableAgents: [
        { hostId: 'copilot-node-1', displayName: '主机A', adapterType: 'copilot-cli', online: true, defaultModel: '', availableModels: [] },
      ],
      gameNumber: 20,
    });
    assert.equal(game.seats[0].model, '');
    await mem.saveGame(game);

    // 1. Direct sync helper updates empty or mismatched model + label
    assert.equal(syncSeatEffectiveModel(game, 'seat_2', 'claude-4.5-sonnet'), true);
    assert.equal(game.seats[1].model, 'claude-4.5-sonnet');
    assert.equal(game.seats[1].label, '2号 · Copilot · claude-4.5-sonnet');
    assert.equal(syncSeatEffectiveModel(game, 'seat_3', 'ignored-model'), false);
    await mem.saveGame(game);

    // 2. handleAgentReply writes back effectiveModel into persisted game seat
    const req = {
      params: { gameId: game.gameId },
      headers: new Headers({
        'x-hub-host-id': 'copilot-node-1',
        authorization: 'Bearer test-game-host-token-123456',
      }),
      async json() {
        return {
          turnId: 'gt_test_1',
          seatId: 'seat_1',
          status: 'ok',
          text: '{"thought":"测试","speech":"这是一个常见物品"}',
          effectiveModel: 'gemini-4-neon',
        };
      },
    };
    const res = await handleAgentReply(req);
    assert.equal(res.status, 200);

    const persisted = await mem.getGame(game.gameId);
    assert.equal(persisted.seats[0].model, 'gemini-4-neon');
    assert.equal(persisted.seats[0].label, '1号 · Copilot · gemini-4-neon');
  } finally {
    resetStoreForTest(null);
    if (prevTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON;
    else process.env.HUB_HOST_TOKENS_JSON = prevTokens;
  }
});

test('GET /api/games reports heartbeat models and active counts without legacy limits', async () => {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevOwner = process.env.HUB_OWNER_GITHUB_LOGIN;
  process.env.HUB_SESSION_SECRET = 'test-game-models-session-secret-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  const mem = new MemoryStore();
  resetStoreForTest(mem);
  try {
    const nowIso = new Date().toISOString();
    await mem.upsertHost({
      hostId: 'copilot-home-1',
      displayName: '家里电脑-Copilot',
      adapterType: 'copilot-cli',
      lastSeenAt: nowIso,
      activeTurnsCount: 8,
      maxRecommendedConcurrency: 4,
      models: [
        'gpt-6.2-sol',
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { name: 'grok-4.7' },
        'gpt-6.2-sol',
        '   ',
        null,
      ],
    });
    await mem.upsertHost({
      hostId: 'dsh-office-1',
      displayName: '办公电脑-DSH',
      adapterType: 'dsh',
      lastSeenAt: nowIso,
      activeTurnsCount: 16,
      maxRecommendedConcurrency: 4,
      models: ['deepseek-v4-pro', 'claude-4.5-sonnet'],
    });

    const cookie = signSessionToken('owner');
    const listRes = await handleListGames({
      url: 'http://localhost/api/games',
      headers: new Headers({ cookie: `hub_session=${cookie}` }),
    });
    assert.equal(listRes.status, 200);

    const agents = listRes.jsonBody.agents;
    assert.equal(Array.isArray(agents), true);

    const copilotAgent = agents.find((a) => a.hostId === 'copilot-home-1');
    assert.ok(copilotAgent, 'copilot-home-1 should be returned');
    assert.equal(copilotAgent.online, true);
    assert.deepEqual(copilotAgent.availableModels, ['gpt-6.2-sol', 'gemini-4-neon', 'grok-4.7']);
    assert.deepEqual(copilotAgent.models, ['gpt-6.2-sol', 'gemini-4-neon', 'grok-4.7']);
    assert.equal(copilotAgent.defaultModel, 'gpt-6.2-sol');

    const dshAgent = agents.find((a) => a.hostId === 'dsh-office-1');
    assert.ok(dshAgent, 'dsh-office-1 should be returned');
    assert.equal(dshAgent.online, true);
    assert.deepEqual(dshAgent.availableModels, ['deepseek-v4-pro', 'claude-4.5-sonnet']);
    assert.deepEqual(dshAgent.models, ['deepseek-v4-pro', 'claude-4.5-sonnet']);
    assert.equal(dshAgent.defaultModel, 'deepseek-v4-pro');
    for (const [agent, count] of [[copilotAgent, 8], [dshAgent, 16]]) {
      assert.equal(agent.activeTurnsCount, count);
      for (const field of ['maxRecommendedConcurrency', 'maxConcurrency', 'loadState']) {
        assert.equal(Object.hasOwn(agent, field), false, field);
      }
    }

    // Verify POST /api/games in random mode also picks concrete models from heartbeat models
    const createRes = await handleCreateGame({
      url: 'http://localhost/api/games',
      headers: new Headers({ cookie: `hub_session=${cookie}` }),
      async json() {
        return {
          gameType: 'undercover',
          playMode: 'spectate',
          seatCount: 4,
          lineupMode: 'random',
        };
      },
    });
    assert.equal(createRes.status, 201);
    const createdSeats = createRes.jsonBody.game.seats;
    assert.equal(createdSeats.length, 4);
    for (const seat of createdSeats) {
      assert.ok(seat.model && seat.model !== 'rule-bot', `expected real model for seat ${seat.seatId}, got ${seat.model}`);
    }
  } finally {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevOwner === undefined) delete process.env.HUB_OWNER_GITHUB_LOGIN;
    else process.env.HUB_OWNER_GITHUB_LOGIN = prevOwner;
  }
});

test('spectate match supports mid-game take_over_seat as human and switch_to_spectate back to real online Agent', async () => {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevOwner = process.env.HUB_OWNER_GITHUB_LOGIN;
  process.env.HUB_SESSION_SECRET = 'test-game-takeover-session-secret-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  const mem = new MemoryStore();
  resetStoreForTest(mem);
  try {
    const nowIso = new Date().toISOString();
    await mem.upsertHost({
      hostId: 'copilot-home-1',
      displayName: '家里电脑-Copilot',
      adapterType: 'copilot-cli',
      lastSeenAt: nowIso,
      models: ['gpt-6.2-sol', 'gemini-4-neon', 'grok-4.7', 'claude-4.5-sonnet'],
    });

    const cookie = signSessionToken('owner');
    const createRes = await handleCreateGame({
      url: 'http://localhost/api/games',
      headers: new Headers({ cookie: `hub_session=${cookie}` }),
      async json() {
        return {
          gameType: 'undercover',
          playMode: 'spectate',
          seatCount: 4,
          lineupMode: 'random',
        };
      },
    });
    assert.equal(createRes.status, 201);
    const gameId = createRes.jsonBody.game.gameId;

    // Seed a historical speech on seat_2 so we verify speeches and secret word are preserved on takeover
    const storedBefore = await mem.getGame(gameId);
    const originalSeat2Word = storedBefore.seats[1].word;
    const originalSeat2Role = storedBefore.seats[1].role;
    submitSpeech(storedBefore, 'seat_1', { text: '1号先发言', source: 'agent' });
    submitSpeech(storedBefore, 'seat_2', { text: '2号历史发言', source: 'agent' });
    await mem.saveGame(storedBefore);

    // 1. Mid-game takeover of seat_2 as human
    const takeOverRes = await handleGameAction({
      params: { gameId },
      headers: new Headers({ cookie: `hub_session=${cookie}` }),
      async json() {
        return { type: 'take_over_seat', seatId: 'seat_2', viewMode: 'god' };
      },
    });
    assert.equal(takeOverRes.status, 200);
    const takeOverView = takeOverRes.jsonBody.game;
    assert.equal(takeOverView.playMode, 'play');
    assert.equal(takeOverView.viewMode, 'player', 'active human player must be forced into player view');
    assert.equal(takeOverView.canToggleGodView, false);
    assert.equal(takeOverView.mySeatId, 'seat_2');
    assert.equal(takeOverView.myWord, originalSeat2Word);
    assert.equal(takeOverView.speeches.some((sp) => sp.seatId === 'seat_2' && sp.text === '2号历史发言'), true);

    const storedAfterTakeOver = await mem.getGame(gameId);
    assert.equal(storedAfterTakeOver.seats[1].kind, 'human');
    assert.equal(storedAfterTakeOver.seats[1].word, originalSeat2Word);
    assert.equal(storedAfterTakeOver.seats[1].role, originalSeat2Role);
    assert.equal(storedAfterTakeOver.seats[1].label, '2号 · 人类玩家');

    // 2. Switch back to spectate -> hands seat_2 to real online Agent with real model (NOT rule-bot)
    const spectateRes = await handleGameAction({
      params: { gameId },
      headers: new Headers({ cookie: `hub_session=${cookie}` }),
      async json() {
        return { type: 'switch_to_spectate', viewMode: 'blind' };
      },
    });
    assert.equal(spectateRes.status, 200);
    const spectateView = spectateRes.jsonBody.game;
    assert.equal(spectateView.playMode, 'spectate');
    assert.equal(spectateView.viewMode, 'blind');
    assert.equal(spectateView.canToggleGodView, true);

    const storedAfterSpectate = await mem.getGame(gameId);
    const handedOffSeat = storedAfterSpectate.seats[1];
    assert.equal(handedOffSeat.kind, 'ai');
    assert.equal(handedOffSeat.hostId, 'copilot-home-1');
    assert.notEqual(handedOffSeat.hostId, 'rule-bot');
    assert.notEqual(handedOffSeat.adapterType, 'rule-bot');
    assert.ok(
      ['gpt-6.2-sol', 'gemini-4-neon', 'grok-4.7', 'claude-4.5-sonnet'].includes(handedOffSeat.model),
      `expected real heartbeat model on handoff, got ${handedOffSeat.model}`,
    );
    assert.equal(handedOffSeat.word, originalSeat2Word);
    assert.equal(handedOffSeat.role, originalSeat2Role);
    assert.equal(handedOffSeat.label.includes(`Copilot · ${handedOffSeat.model}`), true);
  } finally {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevOwner === undefined) delete process.env.HUB_OWNER_GITHUB_LOGIN;
    else process.env.HUB_OWNER_GITHUB_LOGIN = prevOwner;
  }
});

test('detectDuplicateSpeech and containsSecretWordViolation block verbatim/prefixed repeats and secret leaks', () => {
  const game = createUndercoverGame({
    memberId: 'owner-1',
    playMode: 'play',
    seatCount: 4,
    wordPair: {
      category: '冷饮',
      civilianWord: '冰淇淋',
      undercoverWord: '酸奶',
      clues: { civilian: ['放久了很快就会化掉'], undercover: ['酸酸甜甜很浓稠'] },
    },
    undercoverIndices: [3],
    availableAgents: [],
    gameNumber: 30,
  });

  // Human player (seat_1) cannot leak secret word
  const leakRes = submitSpeech(game, 'seat_1', { text: '我拿到的是冰淇淋，冰冰凉凉的', source: 'human' });
  assert.equal(leakRes.ok, false);
  assert.equal(leakRes.code, 'SECRET_WORD_LEAKED');
  assert.equal(containsSecretWordViolation('冰 淇 淋 真好吃', '冰淇淋'), true);

  // Valid first speech
  const ok1 = submitSpeech(game, 'seat_1', { text: '说白了就是，放久了很快就会化掉。', source: 'human' });
  assert.equal(ok1.ok, true);

  // Prefix-swapped repeat is caught by detectDuplicateSpeech
  assert.equal(detectDuplicateSpeech(game, '从特征来看，放久了很快就会化掉。').isDuplicate, true);
  assert.equal(detectDuplicateSpeech(game, '听好了啊，我这个东西放久了很快就会化掉').isDuplicate, true);
  assert.equal(detectDuplicateSpeech(game, '先声明我可不是卧底，放久了很快就会化掉。').isDuplicate, true);
  // Distinct angle is allowed
  assert.equal(detectDuplicateSpeech(game, '通常放在超市冰柜里按支或按桶售卖').isDuplicate, false);

  // parseAgentTurnOutput rejects duplicate speech against game history
  const dupParsed = parseAgentTurnOutput(
    '{"thought":"附和一下","speech":"我觉得大概是，放久了很快就会化掉。"}',
    { phase: GAME_PHASES.SPEAKING, seatWord: '冰淇淋', game },
  );
  assert.equal(dupParsed.ok, false);
  assert.equal(dupParsed.code, 'DUPLICATE_SPEECH');

  // generateRuleBotAction also avoids repeating already-spoken clues across seats
  const botAct = generateRuleBotAction(game, 'seat_2');
  assert.equal(detectDuplicateSpeech(game, botAct.speech).isDuplicate, false);
});

test('getRoundSpeakingOrder rotates first speaker clockwise each round', () => {
  const game = createUndercoverGame({
    memberId: 'owner-1',
    playMode: 'spectate',
    seatCount: 4,
    availableAgents: [],
    gameNumber: 31,
  });

  assert.deepEqual(getRoundSpeakingOrder(game).map((s) => s.seatId), ['seat_1', 'seat_2', 'seat_3', 'seat_4']);
  assert.equal(getCurrentSpeakerSeat(game).seatId, 'seat_1');

  game.round = 2;
  game.turnIndex = 0;
  assert.deepEqual(getRoundSpeakingOrder(game).map((s) => s.seatId), ['seat_2', 'seat_3', 'seat_4', 'seat_1']);
  assert.equal(getCurrentSpeakerSeat(game).seatId, 'seat_2');

  game.round = 3;
  game.turnIndex = 0;
  assert.deepEqual(getRoundSpeakingOrder(game).map((s) => s.seatId), ['seat_3', 'seat_4', 'seat_1', 'seat_2']);
  assert.equal(getCurrentSpeakerSeat(game).seatId, 'seat_3');
});

test('handleStepGame never silently falls back to rule_bot: retries with hint, fails over to healthy node, or returns 503 AGENT_TURN_FAILED', async () => {
  assert.equal(DEFAULT_AGENT_TURN_TIMEOUT_MS, 40000);
  assert.equal(MAX_AGENT_TURN_TIMEOUT_MS, 60000);

  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevOwner = process.env.HUB_OWNER_GITHUB_LOGIN;
  process.env.HUB_SESSION_SECRET = 'test-game-nofallback-session-secret-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  const mem = new MemoryStore();
  resetStoreForTest(mem);
  try {
    const nowIso = new Date().toISOString();
    await mem.upsertHost({
      hostId: 'node-a',
      displayName: '节点A',
      adapterType: 'copilot-cli',
      lastSeenAt: nowIso,
      models: ['gpt-6.2-sol'],
    });

    const cookie = signSessionToken('owner');
    const createRes = await handleCreateGame({
      url: 'http://localhost/api/games',
      headers: new Headers({ cookie: `hub_session=${cookie}` }),
      async json() {
        return { gameType: 'undercover', playMode: 'spectate', seatCount: 3, lineupMode: 'random' };
      },
    });
    assert.equal(createRes.status, 201);
    const gameId = createRes.jsonBody.game.gameId;

    // 1. Single online node fails twice -> returns 503 AGENT_TURN_FAILED, pauses game, zero rule_bot speech added
    let sendCount = 0;
    const failRes = await handleStepGame(
      {
        params: { gameId },
        headers: new Headers({ cookie: `hub_session=${cookie}` }),
        async json() { return { viewMode: 'blind', timeoutMs: 3000 }; },
      },
      {
        sendToGroupImpl: async ({ message }) => {
          sendCount += 1;
          notifyGameTurnWaiter(message.payload.turnId, {
            turnId: message.payload.turnId,
            seatId: message.payload.seatId,
            status: 'error',
            error: 'upstream timeout',
          });
          return { sent: true };
        },
      },
    );
    assert.equal(sendCount, 2, 'should attempt initial call + 1 retry');
    assert.equal(failRes.status, 503);
    assert.equal(failRes.jsonBody.code, 'AGENT_TURN_FAILED');
    assert.equal(failRes.jsonBody.seatId, 'seat_1');
    assert.equal(failRes.jsonBody.game.paused, true);
    assert.equal(failRes.jsonBody.game.speeches.length, 0, 'must not insert silent rule_bot speech');

    // 2. Add a second healthy node-b: node-a errors on attempt 1 -> fails over to node-b and updates seat
    await mem.upsertHost({
      hostId: 'node-b',
      displayName: '节点B',
      adapterType: 'dsh',
      lastSeenAt: new Date().toISOString(),
      models: ['deepseek-v4-pro'],
    });
    const dispatchedHosts = [];
    const failoverRes = await handleStepGame(
      {
        params: { gameId },
        headers: new Headers({ cookie: `hub_session=${cookie}` }),
        async json() { return { viewMode: 'blind', timeoutMs: 3000 }; },
      },
      {
        sendToGroupImpl: async ({ message }) => {
          dispatchedHosts.push(message.hostId);
          if (message.hostId === 'node-a') {
            notifyGameTurnWaiter(message.payload.turnId, {
              turnId: message.payload.turnId,
              seatId: message.payload.seatId,
              status: 'error',
              error: 'node-a execution failed',
            });
          } else {
            notifyGameTurnWaiter(message.payload.turnId, {
              turnId: message.payload.turnId,
              seatId: message.payload.seatId,
              status: 'ok',
              text: '{"thought":"节点B接管","speech":"它平时在日常场景里辨识度非常高"}',
              effectiveModel: 'deepseek-v4-pro',
            });
          }
          return { sent: true };
        },
      },
    );
    assert.equal(failoverRes.status, 200);
    assert.deepEqual(dispatchedHosts, ['node-a', 'node-b']);
    assert.equal(failoverRes.jsonBody.source, 'agent');
    assert.equal(failoverRes.jsonBody.game.paused, false);
    const updatedSeat1 = failoverRes.jsonBody.game.seats[0];
    assert.equal(updatedSeat1.hostId, 'node-b');
    assert.equal(updatedSeat1.model, 'deepseek-v4-pro');
    assert.ok(updatedSeat1.label.includes('DSH · deepseek-v4-pro'));

    // 3. Validation retry: attempt 1 repeats seat_1 speech -> attempt 2 receives retryHint and succeeds
    const promptsReceived = [];
    const retryRes = await handleStepGame(
      {
        params: { gameId },
        headers: new Headers({ cookie: `hub_session=${cookie}` }),
        async json() { return { viewMode: 'blind', timeoutMs: 3000 }; },
      },
      {
        sendToGroupImpl: async ({ message }) => {
          promptsReceived.push(message.payload.prompt);
          const text = promptsReceived.length === 1
            ? '{"thought":"偷懒复读","speech":"说白了就是，它平时在日常场景里辨识度非常高"}'
            : '{"thought":"换个角度","speech":"从手感与外观尺寸来说，单手就能轻松拿起来"}';
          notifyGameTurnWaiter(message.payload.turnId, {
            turnId: message.payload.turnId,
            seatId: message.payload.seatId,
            status: 'ok',
            text,
          });
          return { sent: true };
        },
      },
    );
    assert.equal(retryRes.status, 200);
    assert.equal(promptsReceived.length, 2);
    assert.ok(promptsReceived[1].includes('纠错重试提示'));
    assert.equal(retryRes.jsonBody.game.speeches.length, 2);
  } finally {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevOwner === undefined) delete process.env.HUB_OWNER_GITHUB_LOGIN;
    else process.env.HUB_OWNER_GITHUB_LOGIN = prevOwner;
  }
});

test('rematchFromGameId upgrades legacy rule-bot seats to online real Agents and concurrent handleAgentReply preserves all turnIds', async () => {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevOwner = process.env.HUB_OWNER_GITHUB_LOGIN;
  const prevTokens = process.env.HUB_HOST_TOKENS_JSON;
  process.env.HUB_SESSION_SECRET = 'test-game-rematch-session-secret-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'real-node-1': 'real-node-token-123456' });
  const mem = new MemoryStore();
  resetStoreForTest(mem);
  try {
    // Seed a legacy game whose seats were all rule-bot
    const legacyGame = createUndercoverGame({
      memberId: 'owner',
      playMode: 'spectate',
      seatCount: 3,
      availableAgents: [],
      gameNumber: 1,
    });
    assert.equal(legacyGame.seats.every((s) => s.hostId === 'rule-bot'), true);
    await mem.saveGame(legacyGame);

    // Bring a real Agent online
    await mem.upsertHost({
      hostId: 'real-node-1',
      displayName: '主力机',
      adapterType: 'copilot-cli',
      lastSeenAt: new Date().toISOString(),
      models: ['gpt-6.2-sol', 'gemini-4-neon', 'grok-4.7'],
    });

    const cookie = signSessionToken('owner');
    const rematchRes = await handleCreateGame({
      url: 'http://localhost/api/games',
      headers: new Headers({ cookie: `hub_session=${cookie}` }),
      async json() {
        return { gameType: 'undercover', rematchFromGameId: legacyGame.gameId };
      },
    });
    assert.equal(rematchRes.status, 201);
    const rematchGame = rematchRes.jsonBody.game;
    assert.equal(rematchGame.seats.length, 3);
    for (const seat of rematchGame.seats) {
      assert.equal(seat.hostId, 'real-node-1', `expected rule-bot seat ${seat.seatId} upgraded to real-node-1`);
      assert.notEqual(seat.model, 'rule-bot');
      assert.ok(seat.model, 'expected concrete model on upgraded seat');
    }

    // Concurrent handleAgentReply calls must preserve all turnIds without overwriting each other
    const makeReplyReq = (turnId, seatId) => ({
      params: { gameId: rematchGame.gameId },
      headers: new Headers({
        'x-hub-host-id': 'real-node-1',
        authorization: 'Bearer real-node-token-123456',
      }),
      async json() {
        return { turnId, seatId, status: 'ok', text: `{"thought":"ok","speech":"reply ${turnId}"}` };
      },
    });
    const [r1, r2, r3] = await Promise.all([
      handleAgentReply(makeReplyReq('gt_conc_1', 'seat_1')),
      handleAgentReply(makeReplyReq('gt_conc_2', 'seat_2')),
      handleAgentReply(makeReplyReq('gt_conc_3', 'seat_3')),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);

    const stored = await mem.getGame(rematchGame.gameId);
    assert.ok(stored.agentReplies.gt_conc_1);
    assert.ok(stored.agentReplies.gt_conc_2);
    assert.ok(stored.agentReplies.gt_conc_3);
  } finally {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevOwner === undefined) delete process.env.HUB_OWNER_GITHUB_LOGIN;
    else process.env.HUB_OWNER_GITHUB_LOGIN = prevOwner;
    if (prevTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON;
    else process.env.HUB_HOST_TOKENS_JSON = prevTokens;
  }
});

test('POST /api/games supports custom word pairs in all-Agent spectate mode and rejects play mode or invalid words', async () => {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevOwner = process.env.HUB_OWNER_GITHUB_LOGIN;
  process.env.HUB_SESSION_SECRET = 'test-game-custom-words-secret-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  const mem = new MemoryStore();
  resetStoreForTest(mem);
  try {
    await mem.upsertHost({
      hostId: 'copilot-custom-1',
      displayName: '测试机-Copilot',
      adapterType: 'copilot-cli',
      lastSeenAt: new Date().toISOString(),
      models: ['gpt-6.2-sol', 'gemini-4-neon', 'grok-4.7', 'claude-4.5-sonnet'],
    });

    const cookie = signSessionToken('owner');
    const makeCreateReq = (body) => ({
      url: 'http://localhost/api/games',
      headers: new Headers({ cookie: `hub_session=${cookie}` }),
      async json() { return body; },
    });

    // 1. Valid custom word pair in spectate mode
    const okRes = await handleCreateGame(makeCreateReq({
      gameType: 'undercover',
      playMode: 'spectate',
      seatCount: 4,
      lineupMode: 'random',
      wordMode: 'custom',
      customWordPair: { civilianWord: ' 奶茶 ', undercoverWord: ' 果茶 ' },
    }));
    assert.equal(okRes.status, 201);
    const createdView = okRes.jsonBody.game;
    assert.equal(createdView.isCustomWord, true);
    assert.equal(createdView.viewMode, 'blind');
    assert.equal(createdView.wordPair, undefined, 'blind view must not leak custom words');
    assert.equal(createdView.seats.some((s) => s.role || s.word), false);

    const stored = await mem.getGame(createdView.gameId);
    assert.equal(stored.wordPair.isCustom, true);
    assert.equal(stored.wordPair.category, '自定义');
    assert.equal(stored.wordPair.civilianWord, '奶茶');
    assert.equal(stored.wordPair.undercoverWord, '果茶');

    const civSeats = stored.seats.filter((s) => s.role === 'civilian');
    const spySeats = stored.seats.filter((s) => s.role === 'undercover');
    assert.equal(civSeats.length, 3);
    assert.equal(spySeats.length, 1);
    assert.equal(civSeats.every((s) => s.word === '奶茶'), true);
    assert.equal(spySeats.every((s) => s.word === '果茶'), true);

    // Prompts accurately inject custom words without cross-leaking
    const civPrompt = buildAgentTurnPrompt(stored, civSeats[0].seatId);
    assert.ok(civPrompt && civPrompt.prompt.includes('「奶茶」'));
    assert.equal(civPrompt.prompt.includes('果茶'), false);
    const spyPrompt = buildAgentTurnPrompt(stored, spySeats[0].seatId);
    assert.ok(spyPrompt && spyPrompt.prompt.includes('「果茶」'));
    assert.equal(spyPrompt.prompt.includes('奶茶'), false);

    // generateRuleBotAction also works safely with empty custom clues
    const botAct = generateRuleBotAction(stored, civSeats[0].seatId);
    assert.ok(botAct && botAct.speech && !botAct.speech.includes('奶茶'));

    // Rematch without explicit custom words reverts to random word pair excluding previous words
    const rematchRes = await handleCreateGame(makeCreateReq({
      gameType: 'undercover',
      rematchFromGameId: createdView.gameId,
    }));
    assert.equal(rematchRes.status, 201);
    assert.equal(rematchRes.jsonBody.game.isCustomWord, false);
    const rematchStored = await mem.getGame(rematchRes.jsonBody.game.gameId);
    assert.notEqual(rematchStored.wordPair.civilianWord, '奶茶');
    assert.notEqual(rematchStored.wordPair.undercoverWord, '果茶');

    // 2. Rejected in human play mode (400 CUSTOM_WORD_SPECTATE_ONLY)
    const playModeRes = await handleCreateGame(makeCreateReq({
      gameType: 'undercover',
      playMode: 'play',
      seatCount: 4,
      wordMode: 'custom',
      customWordPair: { civilianWord: '奶茶', undercoverWord: '果茶' },
    }));
    assert.equal(playModeRes.status, 400);
    assert.equal(playModeRes.jsonBody.code, 'CUSTOM_WORD_SPECTATE_ONLY');

    // 3. Invalid custom words rejected with 400 INVALID_CUSTOM_WORDS
    const invalidCases = [
      { wordMode: 'custom', customWordPair: { civilianWord: '', undercoverWord: '果茶' } },
      { wordMode: 'custom', customWordPair: { civilianWord: '奶茶', undercoverWord: '   ' } },
      { wordMode: 'custom', customWordPair: { civilianWord: '奶茶', undercoverWord: '奶茶' } },
      { wordMode: 'custom', customWordPair: { civilianWord: 'Coffee ', undercoverWord: ' coffee' } },
      { wordMode: 'custom', customWordPair: { civilianWord: 'A B', undercoverWord: 'a b' } },
      { wordMode: 'custom', customWordPair: { civilianWord: '一'.repeat(25), undercoverWord: '果茶' } },
      { wordMode: 'custom', customWordPair: { civilianWord: '奶茶', undercoverWord: '二'.repeat(25) } },
    ];
    for (const bad of invalidCases) {
      const badRes = await handleCreateGame(makeCreateReq({
        gameType: 'undercover',
        playMode: 'spectate',
        seatCount: 4,
        ...bad,
      }));
      assert.equal(badRes.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
      assert.equal(badRes.jsonBody.code, 'INVALID_CUSTOM_WORDS');
    }
  } finally {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevOwner === undefined) delete process.env.HUB_OWNER_GITHUB_LOGIN;
    else process.env.HUB_OWNER_GITHUB_LOGIN = prevOwner;
  }
});

test('auto-prunes oldest finished games to MAX_RETAINED_FINISHED_GAMES (10) on create and finish without deleting live games', async () => {
  assert.equal(MAX_RETAINED_FINISHED_GAMES, 10);
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevOwner = process.env.HUB_OWNER_GITHUB_LOGIN;
  process.env.HUB_SESSION_SECRET = 'test-game-prune-secret-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  const mem = new MemoryStore();
  resetStoreForTest(mem);
  try {
    const cookie = signSessionToken('owner');
    const baseMs = Date.parse('2026-12-01T00:00:00.000Z');

    // Seed 12 finished games with deterministic ascending updatedAt
    const seededFinishedIds = [];
    for (let i = 1; i <= 12; i += 1) {
      const g = createUndercoverGame({
        gameNumber: i,
        memberId: 'owner',
        memberDisplayName: 'Owner',
        playMode: 'spectate',
        seatCount: 4,
        availableAgents: [],
      });
      g.phase = GAME_PHASES.FINISHED;
      g.winner = 'civilian';
      const ts = new Date(baseMs + i * 60_000).toISOString();
      g.createdAt = ts;
      g.updatedAt = ts;
      await mem.saveGame(g);
      seededFinishedIds.push(g.gameId);
    }

    // Seed 1 in-progress game (play mode) that is 1 human vote away from finishing
    const finishingGame = createUndercoverGame({
      gameNumber: 13,
      memberId: 'owner',
      memberDisplayName: 'Owner',
      playMode: 'play',
      seatCount: 3,
      availableAgents: [],
    });
    const spySeat = finishingGame.seats.find((s) => s.role === 'undercover');
    const humanSeat = finishingGame.seats.find((s) => s.kind === 'human');
    // Ensure human is civilian so voting out spy finishes the game
    if (humanSeat.role === 'undercover') {
      const civSeat = finishingGame.seats.find((s) => s.role === 'civilian');
      humanSeat.role = 'civilian';
      humanSeat.word = finishingGame.wordPair.civilianWord;
      civSeat.role = 'undercover';
      civSeat.word = finishingGame.wordPair.undercoverWord;
    }
    const realSpy = finishingGame.seats.find((s) => s.role === 'undercover');
    finishingGame.phase = GAME_PHASES.VOTING;
    finishingGame.votes = { '1': {} };
    for (const s of finishingGame.seats) {
      if (s.kind === 'human') continue;
      const target = s.seatId === realSpy.seatId ? humanSeat.seatId : realSpy.seatId;
      finishingGame.votes['1'][s.seatId] = {
        seatId: s.seatId,
        targetSeatId: target,
        source: 'rule-bot',
      };
    }
    finishingGame.updatedAt = new Date(baseMs + 13 * 60_000).toISOString();
    await mem.saveGame(finishingGame);

    // 1. Creating a new game prunes oldest 2 finished games (keeping 10) while keeping live games intact
    const createRes = await handleCreateGame({
      url: 'http://localhost/api/games',
      headers: new Headers({ cookie: `hub_session=${cookie}` }),
      async json() {
        return { gameType: 'undercover', playMode: 'spectate', seatCount: 4 };
      },
    });
    assert.equal(createRes.status, 201);
    const newlyCreatedId = createRes.jsonBody.game.gameId;

    const afterCreate = await mem.listGamesForMember('owner', { includeAll: true, limit: 100 });
    const finishedAfterCreate = afterCreate.filter((g) => g.phase === GAME_PHASES.FINISHED);
    const liveAfterCreate = afterCreate.filter((g) => g.phase !== GAME_PHASES.FINISHED);
    assert.equal(finishedAfterCreate.length, 10);
    assert.equal(liveAfterCreate.length, 2);
    assert.ok(liveAfterCreate.some((g) => g.gameId === finishingGame.gameId));
    assert.ok(liveAfterCreate.some((g) => g.gameId === newlyCreatedId));
    // Oldest 2 (#1 and #2) were evicted
    assert.equal(await mem.getGame(seededFinishedIds[0]), null);
    assert.equal(await mem.getGame(seededFinishedIds[1]), null);
    assert.ok(await mem.getGame(seededFinishedIds[2]));

    // 2. Finishing an active game via handleGameAction triggers prune and keeps total finished at 10
    const voteRes = await handleGameAction({
      url: `http://localhost/api/games/${finishingGame.gameId}/action`,
      params: { gameId: finishingGame.gameId },
      headers: new Headers({ cookie: `hub_session=${cookie}` }),
      async json() {
        return { type: 'vote', targetSeatId: realSpy.seatId };
      },
    });
    assert.equal(voteRes.status, 200);
    assert.equal(voteRes.jsonBody.game.phase, GAME_PHASES.FINISHED);

    const afterFinish = await mem.listGamesForMember('owner', { includeAll: true, limit: 100 });
    const finishedAfterFinish = afterFinish.filter((g) => g.phase === GAME_PHASES.FINISHED);
    const liveAfterFinish = afterFinish.filter((g) => g.phase !== GAME_PHASES.FINISHED);
    assert.equal(finishedAfterFinish.length, 10);
    assert.equal(liveAfterFinish.length, 1);
    assert.equal(liveAfterFinish[0].gameId, newlyCreatedId);
    assert.ok(finishedAfterFinish.some((g) => g.gameId === finishingGame.gameId));
    // #3 was evicted as the 11th oldest finished game
    assert.equal(await mem.getGame(seededFinishedIds[2]), null);
  } finally {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevOwner === undefined) delete process.env.HUB_OWNER_GITHUB_LOGIN;
    else process.env.HUB_OWNER_GITHUB_LOGIN = prevOwner;
  }
});

test('DELETE /api/games?scope=finished deletes only finished games and rejects missing/invalid scope with 400', async () => {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevOwner = process.env.HUB_OWNER_GITHUB_LOGIN;
  process.env.HUB_SESSION_SECRET = 'test-game-batch-delete-secret-123456';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  const mem = new MemoryStore();
  resetStoreForTest(mem);
  try {
    const cookie = signSessionToken('owner');
    const authHeaders = new Headers({ cookie: `hub_session=${cookie}` });

    // Missing scope -> 400
    const noScopeRes = await handleDeleteGamesBatch({
      url: 'http://localhost/api/games',
      headers: authHeaders,
    });
    assert.equal(noScopeRes.status, 400);

    // Invalid scope -> 400
    const badScopeRes = await handleDeleteGamesBatch({
      url: 'http://localhost/api/games?scope=all',
      headers: authHeaders,
    });
    assert.equal(badScopeRes.status, 400);

    // Seed 3 finished + 2 live games
    const finishedIds = [];
    for (let i = 1; i <= 3; i += 1) {
      const g = createUndercoverGame({
        gameNumber: i,
        memberId: 'owner',
        memberDisplayName: 'Owner',
        playMode: 'spectate',
        seatCount: 4,
        availableAgents: [],
      });
      g.phase = GAME_PHASES.FINISHED;
      g.winner = 'undercover';
      await mem.saveGame(g);
      finishedIds.push(g.gameId);
    }
    const liveIds = [];
    for (let i = 4; i <= 5; i += 1) {
      const g = createUndercoverGame({
        gameNumber: i,
        memberId: 'owner',
        memberDisplayName: 'Owner',
        playMode: 'spectate',
        seatCount: 4,
        availableAgents: [],
      });
      await mem.saveGame(g);
      liveIds.push(g.gameId);
    }

    const delRes = await handleDeleteGamesBatch({
      url: 'http://localhost/api/games?scope=finished&gameType=undercover',
      headers: authHeaders,
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.jsonBody.ok, true);
    assert.equal(delRes.jsonBody.deletedCount, 3);
    assert.deepEqual(new Set(delRes.jsonBody.deletedIds), new Set(finishedIds));

    const remaining = await mem.listGamesForMember('owner', { includeAll: true, limit: 100 });
    assert.equal(remaining.length, 2);
    assert.deepEqual(new Set(remaining.map((g) => g.gameId)), new Set(liveIds));
  } finally {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevOwner === undefined) delete process.env.HUB_OWNER_GITHUB_LOGIN;
    else process.env.HUB_OWNER_GITHUB_LOGIN = prevOwner;
  }
});
