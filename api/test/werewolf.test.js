'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../src/lib/gameWerewolf');
const registry = require('../src/lib/gameRegistry');
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { signSessionToken } = require('../src/lib/auth');
const gamesApi = require('../src/functions/games');

function game(options = {}) {
  const result = engine.createWerewolfGame({ memberId: 'owner', playMode: 'spectate', ...options });
  result.seats.forEach((seat, index) => { seat.role = engine.ROLES[index]; });
  result.turnOrder = ['seat_1', 'seat_2', 'seat_3'];
  return result;
}

function act(g, action, fields = {}) {
  const actor = engine.getNextActionableSeat(g);
  assert.ok(actor, `expected actor in ${g.phase}`);
  const result = engine.submitAction(g, actor.seatId, { action, ...fields });
  assert.equal(result.ok, true, `${g.phase}: ${JSON.stringify(result.ok ? {} : result)}`);
}

function finishPhase(g, choose) {
  const phase = g.phase;
  for (let i = 0; g.phase === phase && i < 12; i += 1) {
    const actor = engine.getNextActionableSeat(g);
    if (!actor) {
      assert.equal(engine.advanceGame(g).ok, true);
    } else {
      const input = choose ? choose(actor) : engine.generateRuleBotAction(g, actor.seatId);
      assert.equal(engine.submitAction(g, actor.seatId, input).ok, true);
    }
  }
  assert.notEqual(g.phase, phase, `phase ${phase} must terminate`);
}

function night(g, victim, witch = {}) {
  finishPhase(g, () => ({ action: 'wolf_chat', text: 'wolf-only-secret' }));
  finishPhase(g, () => ({ action: 'wolf_kill', targetSeatId: victim }));
  finishPhase(g, (seat) => ({ action: 'seer_check', targetSeatId: g.seats.find((s) => s.alive && s.seatId !== seat.seatId).seatId }));
  finishPhase(g, () => ({ action: 'witch_action', ...witch }));
  assert.equal(g.phase, 'day_announce');
  assert.equal(engine.advanceGame(g).ok, true);
}

function speeches(g) {
  finishPhase(g, () => ({ action: 'speak', text: 'Public inference only.' }));
}

function exile(g, id) {
  finishPhase(g, (seat) => ({
    action: 'vote',
    targetSeatId: seat.seatId === id ? g.seats.find((s) => s.alive && s.seatId !== id).seatId : id,
  }));
}

test('moderator narrates every transition once with durable public IDs, including PK and hunter outcomes', () => {
  const g = game();
  const moderators = () => g.channels.public.filter((e) => e.kind === 'moderator');
  const opening = moderators()[0];
  assert.match(opening?.text || '', /天黑请闭眼.*第 1 夜.*狼人请睁眼/);
  const snapshot = JSON.stringify(moderators());
  engine.projectGameView(g, { viewMode: 'blind' });
  engine.projectGameView(g, { viewMode: 'god' });
  assert.equal(JSON.stringify(moderators()), snapshot, 'projection must not generate events');
  night(g, 'seat_4', { save: true });
  speeches(g);
  const votes = ['seat_2', 'seat_1', 'seat_1', 'seat_2', 'seat_1', 'seat_2', 'seat_1', 'seat_2', 'seat_3'];
  finishPhase(g, (seat) => ({ action: 'vote', targetSeatId: votes[seat.seatNumber - 1] }));
  speeches(g);
  finishPhase(g, () => ({ action: 'vote', targetSeatId: 'seat_1' }));
  act(g, 'last_words');
  night(g, 'seat_9', { poisonTargetSeatId: 'seat_2' });
  act(g, 'hunter_shoot', { targetSeatId: 'seat_3' });
  const entries = moderators();
  for (const phase of ['night_wolf_chat', 'night_wolf_kill', 'night_seer', 'night_witch',
    'day_announce', 'last_words', 'day_speech', 'day_vote', 'pk_speech', 'pk_vote', 'hunter_shoot', 'finished']) {
    assert.ok(entries.some((e) => e.phase === phase), `missing moderator phase ${phase}`);
  }
  const transcript = entries.map((e) => e.text).join('\n');
  for (const pattern of [/狼人请闭眼.*预言家请睁眼/, /预言家请闭眼.*女巫请睁眼/,
    /女巫请闭眼.*天亮了，请睁眼/, /昨晚是平安夜/, /昨晚.*倒牌/,
    /请 1 号玩家发表遗言/, /第 1 天白天讨论.*请 1 号玩家先发言/,
    /所有玩家发言完毕.*放逐投票/, /放逐平票/, /1 号被放逐/,
    /9 号猎人倒牌/, /带走 3 号/, /游戏结束，好人阵营获胜.*全部狼人出局/]) {
    assert.match(transcript, pattern);
  }
  assert.equal(entries.filter((e) => e.phase === 'night_wolf_chat').length, 2);
  assert.equal(new Set(g.channels.public.map((e) => e.id)).size, g.channels.public.length);
  assert.ok(entries.every((e) => e.id && e.createdAt && !e.seatId));
  const reloaded = structuredClone(g);
  const ids = reloaded.channels.public.map((e) => e.id);
  engine.advanceGame(reloaded);
  assert.deepEqual(reloaded.channels.public.map((e) => e.id), ids, 'finished refresh must not narrate again');
});

test('night moderator transcript is role-independent and blind projection cannot expose private outcomes', () => {
  const snapshots = [];
  for (const variant of ['saved', 'poisoned', 'roles-dead']) {
    const g = game();
    if (variant === 'roles-dead') {
      g.seats[6].alive = false;
      g.seats[7].alive = false;
    }
    finishPhase(g, () => ({ action: 'wolf_chat', text: 'wolf-only-secret' }));
    finishPhase(g, () => ({ action: 'wolf_kill', targetSeatId: 'seat_4' }));
    finishPhase(g, () => ({ action: 'seer_check', targetSeatId: 'seat_1' }));
    finishPhase(g, () => ({ action: 'witch_action',
      ...(variant === 'saved' ? { save: true } : { poisonTargetSeatId: 'seat_5' }) }));
    const blind = engine.projectGameView(g, { viewerMemberId: 'outsider', viewMode: 'blind' });
    const god = engine.projectGameView(g, { viewMode: 'god' });
    assert.deepEqual(blind.channels.public, god.channels.public);
    assert.equal(blind.seats.some((s) => 'role' in s), false);
    assert.deepEqual(Object.keys(blind.channels), ['public']);
    const publicJson = JSON.stringify(blind.channels.public);
    assert.doesNotMatch(publicJson, /wolf-only-secret|seat_4|seat_5|seat_7|seat_8|刀口|"text":"使用解药|"text":"使用毒药|狼人身份|好人身份/);
    snapshots.push(blind.channels.public.filter((e) => e.kind === 'moderator').map((e) => [e.phase, e.text]));
  }
  assert.ok(snapshots[0].length >= 5);
  assert.deepEqual(snapshots[0], snapshots[1]);
  assert.deepEqual(snapshots[0], snapshots[2], 'dead roles still receive generic ritual transitions');
});

test('moderator announces hunter skip and wolf victory without private death causes', () => {
  const g = game();
  night(g, 'seat_9');
  act(g, 'last_words');
  act(g, 'hunter_shoot');
  assert.ok(g.channels.public.some((e) => e.kind === 'moderator' && /9 号放弃开枪/.test(e.text)));
  g.seats[3].alive = false;
  g.seats[4].alive = false;
  g.round = 2;
  g.phase = 'day_announce';
  g.night = { victimSeatId: 'seat_6', poisonSeatId: null, saved: false };
  engine.advanceGame(g);
  assert.equal(g.phase, 'finished');
  assert.match(g.channels.public.at(-1).text, /游戏结束，狼人阵营获胜.*全部平民出局/);
  assert.equal(g.channels.public.at(-1).kind, 'moderator');
});

test('Werewolf public moderator TTS uses Volcengine 3.0 narrator primary and maps cleanly to Azure narrator fallback', async () => {
  const { MODERATOR_VOICE, AZURE_MODERATOR_VOICE } = require('../src/lib/gameEngine');
  const { encryptFields } = require('../src/lib/capabilityVault');
  const previous = process.env.HUB_SESSION_SECRET;
  const previousOwner = process.env.HUB_OWNER_GITHUB_LOGIN;
  const secret = 'werewolf-moderator-tts-test-secret';
  process.env.HUB_SESSION_SECRET = secret;
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    const g = game();
    assert.ok(g.seats.every((seat) => seat.voice !== MODERATOR_VOICE && seat.voice !== AZURE_MODERATOR_VOICE));
    await store.saveGame(g);
    const entry = engine.projectGameView(g, { viewMode: 'blind' }).channels.public.find((e) => e.kind === 'moderator');

    // 1. Volcengine 3.0 primary path
    await store.saveCapabilityVault(undefined, {
      keys: {
        volcengine_speech: {
          keyId: 'volcengine_speech',
          encrypted: encryptFields({ apiKey: 'vault-werewolf-volc-key' }, secret),
          updatedAt: '2026-12-29T04:00:00.000Z',
          updatedBy: 'owner',
        },
      },
    });
    let volcUrl = '';
    let volcBody = null;
    const volcResult = await gamesApi.handleGameTts({
      params: { gameId: g.gameId },
      headers: new Headers({ cookie: `hub_session=${signSessionToken('owner')}` }),
      async json() { return { text: entry.text, voice: MODERATOR_VOICE }; },
    }, {
      env: { HUB_SESSION_SECRET: secret },
      fetchImpl: async (url, init) => {
        volcUrl = String(url);
        volcBody = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          async text() { return `${JSON.stringify({ audio: Buffer.from([73, 68, 51]).toString('base64') })}\n`; },
        };
      },
    });
    assert.equal(volcResult.status, 200);
    assert.equal(volcResult.headers['X-Speech-Provider'], 'volcengine');
    assert.match(volcUrl, new RegExp(`/api/v3/text-to-speech/${MODERATOR_VOICE}/streaming$`));
    assert.equal(volcBody.text, entry.text);
    assert.equal(volcResult.headers['Content-Type'], 'audio/mpeg');

    // 2. Azure-only fallback maps Volcengine MODERATOR_VOICE -> AZURE_MODERATOR_VOICE
    await store.saveCapabilityVault((await store.getCapabilityVault()).etag, {
      keys: {
        azure_speech: {
          keyId: 'azure_speech',
          encrypted: encryptFields({ key: 'vault-werewolf-key', region: 'eastus' }, secret),
          updatedAt: '2026-12-28T10:00:00.000Z',
          updatedBy: 'owner',
        },
      },
    });
    let ssml = '';
    const result = await gamesApi.handleGameTts({
      params: { gameId: g.gameId },
      headers: new Headers({ cookie: `hub_session=${signSessionToken('owner')}` }),
      async json() { return { text: entry.text, voice: MODERATOR_VOICE }; },
    }, {
      env: { HUB_SESSION_SECRET: secret },
      fetchImpl: async (_url, init) => {
        ssml = init.body;
        return { ok: true, arrayBuffer: async () => Uint8Array.from([73, 68, 51]).buffer };
      },
    });
    assert.equal(result.status, 200);
    assert.equal(result.headers['X-Speech-Provider'], 'azure');
    assert.match(ssml, new RegExp(AZURE_MODERATOR_VOICE));
    assert.ok(ssml.includes(entry.text));
    assert.equal(result.headers['Content-Type'], 'audio/mpeg');
  } finally {
    resetStoreForTest(null);
    if (previous === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = previous;
    if (previousOwner === undefined) delete process.env.HUB_OWNER_GITHUB_LOGIN;
    else process.env.HUB_OWNER_GITHUB_LOGIN = previousOwner;
  }
});

test('registry defaults legacy games to unchanged Undercover exports', () => {
  const legacy = require('../src/lib/gameEngine');
  assert.equal(registry.getGameEngine().createGame, legacy.createUndercoverGame);
  assert.equal(registry.getGameEngine({}).submitVote, legacy.submitVote);
  assert.equal(registry.getGameEngine('unsupported'), null);
  const g = legacy.createUndercoverGame();
  assert.deepEqual(registry.projectGameView(g), legacy.projectGameView(g));
  assert.deepEqual(registry.projectGameSummary(g), legacy.projectGameSummary(g));
});

test('full nine-seat game: save, last words, tied PK, hunter, poison and good victory', () => {
  const g = game();
  night(g, 'seat_4', { save: true });
  assert.equal(g.phase, 'day_speech');
  assert.equal(g.witch.antidote, false);
  assert.equal(g.seats.every((s) => s.alive), true);
  speeches(g);
  const votes = ['seat_2', 'seat_1', 'seat_1', 'seat_2', 'seat_1', 'seat_2', 'seat_1', 'seat_2', 'seat_3'];
  finishPhase(g, (seat) => ({
    action: 'vote', targetSeatId: votes[seat.seatNumber - 1] === seat.seatId ? 'seat_3' : votes[seat.seatNumber - 1],
  }));
  // Use a legal 4/4/1 tie without self-votes.
  if (g.phase !== 'pk_speech') assert.fail(`expected PK, got ${g.phase}`);
  speeches(g);
  finishPhase(g, () => ({ action: 'vote', targetSeatId: 'seat_1' }));
  assert.equal(g.phase, 'last_words');
  act(g, 'last_words', { text: '' });
  assert.equal(g.round, 2);
  night(g, 'seat_9', { poisonTargetSeatId: 'seat_2' });
  assert.equal(g.phase, 'hunter_shoot', 'later-night victims do not get last words');
  act(g, 'hunter_shoot', { targetSeatId: 'seat_3' });
  assert.equal(g.phase, 'finished');
  assert.equal(g.winner, 'good');
  const replay = engine.projectGameView(g, { viewerMemberId: 'owner', viewMode: 'blind' });
  assert.equal(replay.viewMode, 'finished');
  assert.equal(replay.seats.every((seat) => Boolean(seat.role)), true);
  assert.ok(replay.channels.god_log.length);
  assert.ok(replay.channels.wolf_private.length);
  assert.equal(Object.keys(replay.channels.role_private).length, 9);
});

test('witch cannot self-save on any night, double-use potions, or see later knife after spending antidote', () => {
  const g = game();
  finishPhase(g);
  finishPhase(g, () => ({ action: 'wolf_kill', targetSeatId: 'seat_8' }));
  finishPhase(g);
  const before = JSON.stringify(g);
  assert.equal(engine.submitAction(g, 'seat_8', { action: 'witch_action', save: true }).code, 'WITCH_SELF_SAVE');
  assert.equal(engine.submitAction(g, 'seat_8', { action: 'witch_action', save: true, poisonTargetSeatId: 'seat_1' }).code, 'WITCH_DOUBLE_USE');
  assert.equal(JSON.stringify(g), before, 'invalid actions must not mutate state');
  g.round = 2;
  assert.equal(engine.submitAction(g, 'seat_8', { action: 'witch_action', save: true }).code, 'WITCH_SELF_SAVE');
  const saved = game({ playMode: 'play', humanSeatId: 'seat_8' });
  night(saved, 'seat_4', { save: true });
  speeches(saved);
  exile(saved, 'seat_1');
  act(saved, 'last_words');
  finishPhase(saved);
  finishPhase(saved, () => ({ action: 'wolf_kill', targetSeatId: 'seat_5' }));
  finishPhase(saved);
  assert.equal(saved.phase, 'night_witch');
  const view = engine.projectGameView(saved, { viewerMemberId: 'owner' });
  assert.equal(view.allowedActions.witchVictimSeatId, undefined);
  assert.equal(view.allowedActions.canSave, false);
  assert.equal(JSON.stringify(view).includes('seat_5。'), false);
  assert.equal(view.channels.role_private.seat_8.filter((e) => e.round === 2).length, 0);
  const prompt = engine.buildAgentTurnPrompt(saved, 'seat_8').view;
  assert.equal(prompt.allowedActions.witchVictimSeatId, undefined);
  assert.equal(JSON.stringify(prompt).includes('victimSeatId'), false);
});

test('poisoned hunter never shoots, including simultaneous knife and poison; public deaths hide cause', () => {
  for (const victim of ['seat_4', 'seat_9']) {
    const g = game();
    night(g, victim, { poisonTargetSeatId: 'seat_9' });
    while (g.phase === 'last_words') act(g, 'last_words');
    assert.equal(g.phase, 'day_speech');
    assert.equal(g.hunterUsed, false);
    assert.ok(g.channels.role_private.seat_9.some((e) => e.text.includes('被女巫毒杀无法开枪')));
    const publicNight = g.channels.public.find((e) => e.text.startsWith('昨晚'));
    assert.equal(/狼刀|毒|女巫/.test(publicNight.text), false);
    assert.equal(engine.submitAction(g, 'seat_9', { action: 'hunter_shoot', targetSeatId: 'seat_1' }).ok, false);
    const blind = engine.projectGameView(g, { viewerMemberId: 'watcher' });
    assert.equal(blind.channels.role_private, undefined);
    assert.equal(JSON.stringify(blind).includes('deathReason'), false);
  }
});

test('first-night hunter gets last words then optional shot; exiled hunter can shoot or skip', () => {
  const first = game();
  night(first, 'seat_9');
  assert.equal(first.phase, 'last_words');
  act(first, 'last_words', { text: 'Goodbye.' });
  assert.equal(first.phase, 'hunter_shoot');
  assert.equal(engine.submitAction(first, 'seat_9', { action: 'hunter_shoot', targetSeatId: 'seat_9' }).ok, false);
  act(first, 'hunter_shoot');
  assert.equal(first.phase, 'day_speech');
  for (const target of [null, 'seat_1']) {
    const g = game();
    night(g, 'seat_4', { save: true });
    speeches(g);
    exile(g, 'seat_9');
    assert.equal(g.phase, 'last_words');
    act(g, 'last_words');
    assert.equal(g.phase, 'hunter_shoot');
    act(g, 'hunter_shoot', { targetSeatId: target });
    assert.equal(g.round, 2);
    assert.equal(g.seats[0].alive, target !== 'seat_1');
  }
});

test('one PK round only; a second tie or all-candidate PK ends in a peaceful day', () => {
  const g = game();
  night(g, 'seat_4');
  act(g, 'last_words');
  speeches(g);
  finishPhase(g, (seat) => ({
    action: 'vote', targetSeatId: ['seat_2', 'seat_1', 'seat_1', null, 'seat_1', 'seat_1', 'seat_2', 'seat_2', 'seat_2'][seat.seatNumber - 1],
  }));
  assert.equal(g.phase, 'pk_speech');
  speeches(g);
  const targets = ['seat_1', 'seat_2', 'seat_1', 'seat_2', 'seat_1', 'seat_2'];
  let i = 0;
  finishPhase(g, () => ({ action: 'vote', targetSeatId: targets[i++] }));
  assert.equal(g.phase, 'night_wolf_chat');
  assert.equal(g.round, 2);
  assert.equal(g.seats.filter((s) => s.alive).length, 8);
  assert.ok(g.roundResults.at(-1).summary.includes('平安日'));

  const all = game();
  night(all, 'seat_4', { save: true });
  speeches(all);
  finishPhase(all, (seat) => ({ action: 'vote', targetSeatId: `seat_${seat.seatNumber % 9 + 1}` }));
  speeches(all);
  assert.equal(all.phase, 'pk_vote');
  assert.equal(engine.getNextActionableSeat(all), null);
  assert.equal(engine.advanceGame(all).ok, true);
  assert.equal(all.phase, 'night_wolf_chat');
  assert.equal(all.round, 2);
});

test('eliminating all villagers OR all gods gives wolves victory, not mere numerical parity', () => {
  for (const side of [['seat_4', 'seat_5', 'seat_6'], ['seat_7', 'seat_8', 'seat_9']]) {
    const g = game();
    for (const id of side.slice(0, 2)) g.seats.find((s) => s.seatId === id).alive = false;
    g.phase = 'day_announce';
    g.night.victimSeatId = side[2];
    engine.advanceGame(g);
    while (['last_words', 'hunter_shoot'].includes(g.phase)) act(g, engine.ACTIONS[g.phase]);
    assert.equal(g.phase, 'finished');
    assert.equal(g.winner, 'wolf');
  }
  const parity = game();
  night(parity, 'seat_4');
  act(parity, 'last_words');
  speeches(parity);
  exile(parity, 'seat_5');
  act(parity, 'last_words');
  assert.equal(parity.winner, null);
});

test('projection and prompts isolate every role, blind watchers, locked participants, gods and finished replay', () => {
  const g = game({ playMode: 'play' });
  g.channels.wolf_private.push({ text: 'UNIQUE_WOLF_SECRET' });
  g.channels.god_log.push({ text: 'UNIQUE_GOD_SECRET' });
  for (const s of g.seats) g.channels.role_private[s.seatId].push({ text: `PRIVATE_FOR_${s.seatId}` });
  for (const seat of g.seats) {
    const individual = { ...g, humanSeatId: seat.seatId, participantMemberId: 'owner' };
    const view = engine.projectGameView(individual, { viewerMemberId: 'owner', viewMode: 'god' });
    assert.equal(view.viewMode, 'player');
    assert.equal(view.canToggleGodView, false);
    assert.equal(view.aliveCounts, undefined);
    const json = JSON.stringify(view);
    assert.equal(json.includes('UNIQUE_GOD_SECRET'), false);
    assert.equal(json.includes('UNIQUE_WOLF_SECRET'), seat.role === 'wolf');
    for (const other of g.seats) {
      assert.equal(json.includes(`PRIVATE_FOR_${other.seatId}`), other.seatId === seat.seatId);
      const projectedSeat = view.seats.find((s) => s.seatId === other.seatId);
      assert.equal(Boolean(projectedSeat.role), other.seatId === seat.seatId || (seat.role === 'wolf' && other.role === 'wolf'));
    }
    const prompt = engine.buildAgentTurnPrompt(g, seat.seatId).prompt;
    assert.equal(prompt.includes('UNIQUE_WOLF_SECRET'), seat.role === 'wolf');
    assert.equal(prompt.includes('UNIQUE_GOD_SECRET'), false);
    for (const other of g.seats) assert.equal(prompt.includes(`PRIVATE_FOR_${other.seatId}`), other.seatId === seat.seatId);
  }
  const spectator = engine.projectGameView(g, { viewerMemberId: 'watcher', viewMode: 'god' });
  assert.equal(spectator.viewMode, 'blind', 'participant game cannot be elevated through another account');
  assert.equal(spectator.channels.wolf_private, undefined);
  assert.equal(spectator.channels.role_private, undefined);
  assert.equal(spectator.nextActionableSeatId, null);
  assert.equal(spectator.seats.some((s) => s.role), false);
  const observerGame = { ...g, humanSeatId: null, participantMemberId: null };
  const blind = engine.projectGameView(observerGame, { viewerMemberId: 'owner' });
  assert.equal(blind.viewMode, 'blind');
  assert.equal(blind.channels.god_log, undefined);
  const god = engine.projectGameView(observerGame, { viewerMemberId: 'owner', viewMode: 'god' });
  assert.equal(god.viewMode, 'god');
  assert.equal(god.seats.every((s) => Boolean(s.role)), true);
  assert.equal(Object.keys(god.channels.role_private).length, 9);
  g.phase = 'finished';
  const finished = engine.projectGameView(g, { viewerMemberId: 'owner' });
  assert.equal(finished.viewMode, 'finished');
  assert.ok(finished.channels.god_log);
});

test('turn ownership, stale submission, invalid targets, sealed ballots and deterministic wolf tie', () => {
  const g = game();
  const revision = g.revision;
  assert.equal(engine.submitAction(g, 'seat_4', { action: 'wolf_chat' }).code, 'NOT_YOUR_TURN');
  act(g, 'wolf_chat');
  assert.equal(engine.submitAction(g, 'seat_1', { action: 'wolf_chat', revision }).code, 'STALE_TURN');
  finishPhase(g);
  assert.equal(engine.submitAction(g, 'seat_1', { action: 'wolf_kill', targetSeatId: 'seat_2' }).code, 'INVALID_TARGET');
  act(g, 'wolf_kill', { targetSeatId: 'seat_6' });
  act(g, 'wolf_kill', { targetSeatId: 'seat_5' });
  act(g, 'wolf_kill', { targetSeatId: 'seat_4' });
  assert.equal(g.night.victimSeatId, 'seat_4');
  assert.equal(engine.parseAgentTurnOutput('not JSON', { game: g, seatId: 'seat_7' }).ok, false);
  assert.equal(engine.parseAgentTurnOutput('{"action":"seer_check","targetSeatId":"seat_7"}', { game: g, seatId: 'seat_7' }).ok, false);
  act(g, 'seer_check', { targetSeatId: 'seat_9' });
  assert.ok(g.channels.role_private.seat_7.at(-1).text.endsWith('好人'));
  assert.equal(g.channels.role_private.seat_7.at(-1).text.includes('hunter'), false);
  act(g, 'witch_action');
  engine.advanceGame(g);
  act(g, 'last_words');
  speeches(g);
  act(g, 'vote', { targetSeatId: 'seat_2' });
  assert.equal(JSON.stringify(engine.projectGameView(g, { viewerMemberId: 'owner' })).includes('ballots'), false);
});

test('agent JSON extraction accepts explanations, fences and escaped braces without mutating the game', () => {
  const g = game();
  finishPhase(g);
  const snapshot = structuredClone(g);
  const valid = '{"action":"wolf_kill","targetSeatId":"seat_4"}';
  for (const raw of [
    `我决定今晚刀 4 号：\n${valid}\n以上是我的决定。`,
    `我决定今晚刀 4 号：\n\`\`\`json\n${valid}\n\`\`\`\n请继续。`,
    `\`\`\`\n${valid}\n\`\`\``,
    `思考：\n\`\`\`text\nnot JSON\n\`\`\`\n\`\`\`json\n{"action":"wolf_kill","targetSeatId":"seat_2"}\n\`\`\`\n\`\`\`javascript\n${valid}\n\`\`\``,
    `分析 {not JSON}，先排除 {"action":"wolf_kill","targetSeatId":"seat_2"}，最终 ${valid}`,
    `最终 ${valid}，备选 {"action":"wolf_kill","targetSeatId":"seat_5"}`,
  ]) {
    const result = engine.parseAgentTurnOutput(raw, { game: g, seatId: 'seat_1' });
    assert.equal(result.ok, true, raw);
    assert.equal(result.targetSeatId, 'seat_4');
    assert.deepEqual(g, snapshot);
  }
  const chat = game();
  const text = '花括号 } 与 {，引号 "，反斜杠 \\，以及 \\"} 都是文本';
  const output = `分析前缀\n${JSON.stringify({ action: 'wolf_chat', text })}\n结束`;
  const parsed = engine.parseAgentTurnOutput(output, { game: chat, seatId: 'seat_1' });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.text, text);
});

test('agent JSON extraction rejects malformed output and never promotes nested actions', () => {
  const g = game();
  finishPhase(g);
  for (const raw of [
    '这不是 JSON', '```json\n{broken}\n```', '{"action":"wolf_kill",',
    'null', '[]', '[{"action":"wolf_kill","targetSeatId":"seat_4"}]',
  ]) {
    const result = engine.parseAgentTurnOutput(raw, { game: g, seatId: 'seat_1' });
    assert.equal(result.ok, false, raw);
    assert.equal(result.code, 'INVALID_JSON', raw);
  }
  const nested = '分析 {"action":"wolf_kill","targetSeatId":"seat_2","example":{"action":"wolf_kill","targetSeatId":"seat_4"}}';
  assert.equal(engine.parseAgentTurnOutput(nested, { game: g, seatId: 'seat_1' }).code, 'INVALID_TARGET');
});

test('extracted JSON still enforces target, ownership and witch medicine rules', () => {
  const g = game();
  finishPhase(g);
  const parse = (input, seatId = 'seat_1') => engine.parseAgentTurnOutput(
    `思考完毕：\n\`\`\`json\n${JSON.stringify(input)}\n\`\`\`\n结束。`, { game: g, seatId },
  );
  assert.equal(parse({ action: 'wolf_kill', targetSeatId: 'seat_2' }).code, 'INVALID_TARGET');
  assert.equal(parse({ action: 'wolf_kill', targetSeatId: 'seat_4' }, 'seat_2').code, 'NOT_YOUR_TURN');
  finishPhase(g, () => ({ action: 'wolf_kill', targetSeatId: 'seat_8' }));
  finishPhase(g);
  const snapshot = structuredClone(g);
  assert.equal(parse({ action: 'witch_action', save: true }, 'seat_8').code, 'WITCH_SELF_SAVE');
  assert.equal(parse({ action: 'witch_action', save: true, poisonTargetSeatId: 'seat_1' }, 'seat_8').code, 'WITCH_DOUBLE_USE');
  assert.equal(parse({ action: 'witch_action', save: 'true' }, 'seat_8').code, 'INVALID_ACTION');
  assert.equal(parse({ action: 'witch_action', poisonTargetSeatId: 'seat_missing' }, 'seat_8').code, 'INVALID_POISON');
  assert.deepEqual(g, snapshot);
});

function request(gameId, body = {}, memberId = 'owner', query = '') {
  return {
    url: `http://localhost/api/games/${gameId}${query}`, params: { gameId },
    headers: new Headers({ cookie: `hub_session=${signSessionToken(memberId)}` }),
    json: async () => body,
  };
}

async function apiTest(fn) {
  const old = process.env.HUB_SESSION_SECRET;
  const oldOwner = process.env.HUB_OWNER_GITHUB_LOGIN;
  process.env.HUB_SESSION_SECRET = 'werewolf-test-secret-that-is-long-enough';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  const store = new MemoryStore();
  resetStoreForTest(store);
  try { await fn(store); } finally {
    resetStoreForTest(null);
    if (old === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = old;
    if (oldOwner === undefined) delete process.env.HUB_OWNER_GITHUB_LOGIN;
    else process.env.HUB_OWNER_GITHUB_LOGIN = oldOwner;
  }
}

test('API creates nine seats, denies god escalation, impersonation, takeover and repeated actions', () => apiTest(async (store) => {
  const created = await gamesApi.handleCreateGame(request('', { gameType: 'werewolf', playMode: 'play', humanSeatId: 'seat_1' }));
  assert.equal(created.status, 201);
  assert.equal(created.jsonBody.game.seats.length, 9);
  const id = created.jsonBody.game.gameId;
  for (const query of ['?view=god', '?viewMode=god']) {
    const denied = await gamesApi.handleGetGame(request(id, {}, 'owner', query));
    assert.equal(denied.status, 403);
    assert.equal(denied.jsonBody.game, undefined);
  }
  const denied = await gamesApi.handleGameAction(request(id, { type: 'take_over_seat', seatId: 'seat_2', revision: 0 }));
  assert.equal(denied.status, 403);
  const switched = await gamesApi.handleGameAction(request(id, { type: 'switch_to_spectate', revision: 0 }));
  assert.equal(switched.status, 400);
  let stored = await store.getGame(id);
  stored.seats[0].role = 'wolf';
  stored.turnOrder = ['seat_1', 'seat_2', 'seat_3'];
  await store.saveGame(stored);
  const calls = await Promise.all([0, 1].map(() => gamesApi.handleHumanAction(request(id, { action: 'wolf_chat', text: 'private human thought', revision: 0 }))));
  assert.deepEqual(calls.map((r) => r.status).sort(), [200, 409]);
  const after = await gamesApi.handleGetGame(request(id));
  assert.equal(JSON.stringify(after).includes('god_log'), false);
  assert.equal((await gamesApi.handleStepGame(request(id, { viewMode: 'god' }))).status, 403);
  stored = await store.getGame(id);
  stored.phase = 'finished';
  await store.saveGame(stored);
  assert.equal((await gamesApi.handleGetGame(request(id, {}, 'owner', '?view=god'))).jsonBody.game.viewMode, 'finished');
}));

test('API role projections and nonparticipant authorization remain strict even for an owner', () => apiTest(async (store) => {
  for (const seatId of ['seat_4', 'seat_7', 'seat_8', 'seat_9', 'seat_1']) {
    const g = game({ playMode: 'play', humanSeatId: seatId });
    g.channels.god_log.push({ text: 'GOD_ONLY_MARKER' });
    g.channels.wolf_private.push({ text: 'WOLF_ONLY_MARKER' });
    await store.saveGame(g);
    const response = await gamesApi.handleGetGame(request(g.gameId));
    assert.equal(response.status, 200);
    assert.equal(response.jsonBody.game.mySeatId, seatId);
    assert.equal(JSON.stringify(response).includes('GOD_ONLY_MARKER'), false);
    assert.equal(JSON.stringify(response).includes('WOLF_ONLY_MARKER'), seatId === 'seat_1');
    assert.equal((await gamesApi.handleGetGame(request(g.gameId, {}, 'kid'))).status, 403);
  }
  const spectator = game();
  await store.saveGame(spectator);
  assert.equal((await gamesApi.handleGetGame(request(spectator.gameId))).jsonBody.game.viewMode, 'blind');
  assert.equal((await gamesApi.handleGetGame(request(spectator.gameId, {}, 'owner', '?view=god'))).jsonBody.game.viewMode, 'god');
}));

test('API safely advances a full AI-only match and emits no secret state in mutation responses', () => apiTest(async (store) => {
  const g = game();
  await store.saveGame(g);
  let view;
  for (let i = 0; i < 1500; i += 1) {
    const response = await gamesApi.handleStepGame(request(g.gameId, { forceRuleBot: true }));
    assert.equal(response.status, 200);
    view = response.jsonBody.game;
    if (view.phase === 'finished') break;
    assert.equal(view.channels.god_log, undefined);
    assert.equal(view.channels.wolf_private, undefined);
    assert.equal(view.seats.some((s) => s.role), false);
  }
  assert.equal(view.phase, 'finished');
  assert.ok(['wolf', 'good'].includes(view.winner));
}));

test('store rejects cross-worker stale writes without dropping private history', () => apiTest(async (store) => {
  const g = game();
  await store.saveGame(g);
  const a = await store.getGame(g.gameId);
  const b = await store.getGame(g.gameId);
  a.channels.god_log.push({ text: 'retained' });
  await store.saveGame(a);
  b.channels.god_log.push({ text: 'must-not-overwrite' });
  await assert.rejects(() => store.saveGame(b), { code: 'GAME_CONFLICT' });
  assert.equal((await store.getGame(g.gameId)).channels.god_log.at(-1).text, 'retained');
}));

test('real-agent dispatch retries invalid JSON and validates exact host/seat/turn before accepting replies', () => apiTest(async (store) => {
  const oldTokens = process.env.HUB_HOST_TOKENS_JSON;
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'test-copilot': 'werewolf-host-token-long-enough', 'test-dsh': 'werewolf-other-token-long-enough' });
  try {
    const agents = [
      { hostId: 'test-copilot', adapterType: 'copilot-cli', displayName: 'Copilot', online: true, availableModels: ['test-model'] },
      { hostId: 'test-dsh', adapterType: 'dsh', displayName: 'DSH', online: true, availableModels: ['test-model'] },
    ];
    for (const agent of agents) await store.upsertHost({ ...agent, models: agent.availableModels, lastSeenAt: new Date().toISOString() });
    for (const agent of agents) {
      const g = game({ availableAgents: [agent] });
      g.channels.god_log.push({ text: 'MUST_NOT_APPEAR_IN_AGENT_PROMPT' });
      await store.saveGame(g);
      let sends = 0;
      let lastReply;
      const response = await gamesApi.handleStepGame(request(g.gameId), {
        sendToGroupImpl: async ({ message }) => {
          sends += 1;
          assert.equal(message.type, 'game.turn');
          assert.equal(message.sessionId, `game_${g.gameId}_seat_1`);
          assert.equal(message.payload.executionMode, 'no_tools');
          assert.equal(message.payload.disableMcp, true);
          assert.equal(message.payload.disableSkills, true);
          assert.equal(message.payload.prompt.includes('MUST_NOT_APPEAR_IN_AGENT_PROMPT'), false);
          const replyRequest = (turnId, seatId = 'seat_1', host = agent.hostId) => ({
            params: { gameId: g.gameId },
            headers: new Headers({ authorization: `Bearer ${host === 'test-copilot' ? 'werewolf-host-token-long-enough' : 'werewolf-other-token-long-enough'}` }),
            json: async () => ({ turnId, seatId, status: 'ok', text: sends === 1 ? 'invalid JSON' : '{"action":"wolf_chat","text":"private strategy"}', effectiveModel: 'test-model' }),
          });
          assert.equal((await gamesApi.handleAgentReply(replyRequest('gt_forged'))).status, 409);
          const otherHost = agent.hostId === 'test-copilot' ? 'test-dsh' : 'test-copilot';
          assert.equal((await gamesApi.handleAgentReply(replyRequest(message.turnId, 'seat_1', otherHost))).status, 403);
          assert.equal((await gamesApi.handleAgentReply(replyRequest(message.turnId, 'seat_2'))).status, 409);
          lastReply = replyRequest(message.turnId);
          assert.equal((await gamesApi.handleAgentReply(lastReply)).status, 200);
          assert.equal((await gamesApi.handleAgentReply(lastReply)).status, 409);
          return { sent: true };
        },
      });
      assert.equal(response.status, 200);
      assert.equal(sends, 2);
      assert.equal(response.jsonBody.source, 'agent');
      assert.equal(response.jsonBody.game.channels.wolf_private, undefined);
      assert.equal((await gamesApi.handleAgentReply(lastReply)).status, 409);
      const latest = await store.getGame(g.gameId);
      assert.equal(latest.turnIndex, 1);
      assert.ok(latest.channels.wolf_private.some((e) => e.text === 'private strategy'));
    }
  } finally {
    if (oldTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON;
    else process.env.HUB_HOST_TOKENS_JSON = oldTokens;
  }
}));

test('failed agents log safe defaults only for god view, and stopping prevents late application', () => apiTest(async (store) => {
  const agent = { hostId: 'unreachable', adapterType: 'copilot-cli', online: true, availableModels: ['test-model'] };
  await store.upsertHost({ ...agent, models: agent.availableModels, lastSeenAt: new Date().toISOString() });
  const g = game({ availableAgents: [agent] });
  await store.saveGame(g);
  const publicBefore = structuredClone(g.channels.public);
  let attempts = 0;
  const fallback = await gamesApi.handleStepGame(request(g.gameId), {
    sendToGroupImpl: async () => { attempts += 1; return { sent: false }; },
  });
  assert.equal(fallback.status, 200);
  assert.equal(attempts, 2);
  assert.equal(fallback.jsonBody.source, 'rule_bot');
  assert.deepEqual(fallback.jsonBody.game.channels.public, publicBefore);
  assert.equal(fallback.jsonBody.game.channels.god_log, undefined);
  const before = await store.getGame(g.gameId);
  const technical = before.channels.god_log.find((e) => e.text.startsWith('Safe default action:'));
  assert.equal(technical.seatId, 'seat_1');
  assert.equal(technical.text, 'Safe default action: 实时通道未就绪');
  const god = await gamesApi.handleGetGame(request(g.gameId, {}, 'owner', '?view=god'));
  assert.ok(god.jsonBody.game.channels.god_log.some((e) => e.id === technical.id));
  let paused = false;
  const cancelled = await gamesApi.handleStepGame(request(g.gameId), {
    sendToGroupImpl: async () => {
      if (!paused) {
        paused = true;
        const duplicate = await gamesApi.handleStepGame(request(g.gameId));
        assert.equal(duplicate.status, 409);
        const stop = await gamesApi.handleGameAction(request(g.gameId, { type: 'set_paused', paused: true }));
        assert.equal(stop.status, 200);
      }
      return { sent: false };
    },
  });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.jsonBody.stepped, false);
  assert.equal(cancelled.jsonBody.game.paused, true);
  assert.equal((await store.getGame(g.gameId)).turnIndex, before.turnIndex);
}));

test('werewolf failover and offline reassignment prefer idle hosts then ascending active load', () => apiTest(async (store) => {
  const { notifyGameTurnWaiter } = gamesApi;
  const scenarios = [
    { name: 'idle-before-busy', current: 'failed', hosts: [
      { hostId: 'failed', busy: false, activeTurnsCount: 0 },
      { hostId: 'a-busy', busy: true },
      { hostId: 'b-loaded', busy: true, activeTurnsCount: 3 },
      { hostId: 'z-idle', busy: false, activeTurnsCount: 0 },
    ], expected: ['failed', 'z-idle'] },
    { name: 'lower-load', current: 'failed', hosts: [
      { hostId: 'failed' },
      { hostId: 'a-loaded', busy: true, activeTurnsCount: 4 },
      { hostId: 'z-lighter', busy: true, activeTurnsCount: 1 },
    ], expected: ['failed', 'z-lighter'] },
    { name: 'count-ignores-legacy-capacity', current: 'offline', hosts: [
      { hostId: 'a-small', activeTurnsCount: 1, maxRecommendedConcurrency: 4 },
      { hostId: 'z-large', activeTurnsCount: 2, maxRecommendedConcurrency: 16 },
      { hostId: 'full', activeTurnsCount: 4, maxRecommendedConcurrency: 1 },
    ], expected: ['a-small'] },
    { name: 'offline-assignment', current: 'offline', hosts: [
      { hostId: 'a-busy', busy: true, activeTurnsCount: 2 },
      { hostId: 'z-idle', busy: false },
    ], expected: ['z-idle'] },
    { name: 'single-host-retry', current: 'failed', hosts: [
      { hostId: 'failed' },
    ], expected: ['failed', 'failed'] },
    { name: 'keep-assigned-host', current: 'z-assigned', hosts: [
      { hostId: 'a-idle', busy: false, activeTurnsCount: 0 },
      { hostId: 'z-assigned', busy: true, activeTurnsCount: 2 },
    ], expected: ['z-assigned'] },
    { name: 'stable-tie', current: 'offline', hosts: [
      { hostId: 'a-idle' }, { hostId: 'b-idle' },
    ], expected: ['a-idle'] },
  ];
  for (const adapterType of ['copilot-cli', 'dsh']) {
    for (const scenario of scenarios) {
      for (const host of await store.listHosts()) {
        await store.deleteHost(host.hostId);
      }
      for (const host of scenario.hosts) {
        await store.upsertHost({ ...host, adapterType, models: [`model-${host.hostId}`], lastSeenAt: new Date().toISOString() });
      }
      const g = game({ availableAgents: [{ hostId: scenario.current, online: true, adapterType, availableModels: ['original-model'] }] });
      await store.saveGame(g);
      const dispatched = [];
      const response = await gamesApi.handleStepGame(request(g.gameId), {
        sendToGroupImpl: async ({ message }) => {
          dispatched.push(message.hostId);
          if (message.hostId === 'failed' && dispatched.length === 1) return { sent: false };
          const expectedModel = message.hostId === scenario.current ? 'original-model' : `model-${message.hostId}`;
          assert.equal(message.payload.model, expectedModel);
          notifyGameTurnWaiter(message.turnId, {
            turnId: message.turnId, status: 'ok', text: '{"action":"wolf_chat","text":"private strategy"}',
          });
          return { sent: true };
        },
      });
      assert.equal(response.status, 200, scenario.name);
      assert.deepEqual(dispatched, scenario.expected, `${adapterType}: ${scenario.name}`);
      assert.equal(response.jsonBody.source, 'agent');
      const stored = await store.getGame(g.gameId);
      assert.equal(stored.seats[0].hostId, scenario.expected.at(-1));
      assert.equal(stored.seats[0].adapterType, adapterType);
    }
  }
}));

test('wolf-kill fallback keeps transport and format diagnostics in god log, not blind public events', () => apiTest(async (store) => {
  const agent = { hostId: 'failing-host', adapterType: 'dsh', online: true, availableModels: ['test-model'] };
  await store.upsertHost({ ...agent, models: agent.availableModels });
  for (const failure of [
    { status: 'error', error: 'upstream timeout', reason: '节点返回错误（upstream timeout）' },
    { status: 'ok', text: 'not JSON', reason: 'Return one valid JSON object.' },
  ]) {
    const g = game({ availableAgents: [agent] });
    finishPhase(g);
    await store.saveGame(g);
    const publicBefore = structuredClone(g.channels.public);
    let attempts = 0;
    const response = await gamesApi.handleStepGame(request(g.gameId), {
      sendToGroupImpl: async ({ message }) => {
        attempts += 1;
        gamesApi.notifyGameTurnWaiter(message.turnId, { ...failure, turnId: message.turnId });
        return { sent: true };
      },
    });
    assert.equal(response.status, 200);
    assert.equal(attempts, 8);
    assert.equal(response.jsonBody.source, 'rule_bot');
    assert.deepEqual(response.jsonBody.game.channels.public.slice(0, publicBefore.length), publicBefore);
    assert.equal(response.jsonBody.game.phase, 'night_witch');
    assert.deepEqual(Object.keys(response.jsonBody.game.channels), ['public']);
    const stored = await store.getGame(g.gameId);
    assert.ok(stored.channels.god_log.some((entry) => entry.seatId === 'seat_1'
      && entry.text === `Safe default action: ${failure.reason}`));
  }
}));

test('realtime notifications are ID/revision-only and cannot carry role or channel contents', () => apiTest(async (store) => {
  const oldConnection = process.env.WEB_PUBSUB_CONNECTION_STRING;
  const oldFetch = global.fetch;
  const messages = [];
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://werewolf.invalid;AccessKey=dGVzdC1vbmx5';
  global.fetch = async (_url, options) => {
    messages.push(JSON.parse(options.body));
    return { ok: true, status: 202 };
  };
  try {
    const g = game({ playMode: 'play' });
    g.channels.god_log.push({ text: 'SECRET_GOD_MARKER' });
    await store.saveGame(g);
    const action = await gamesApi.handleHumanAction(request(g.gameId, { action: 'wolf_chat', text: 'SECRET_WOLF_CHAT', revision: 0 }));
    assert.equal(action.status, 200);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].type, 'game.changed');
    assert.deepEqual(messages[0].payload, { gameId: g.gameId, revision: 1 });
    assert.equal(JSON.stringify(messages).includes('SECRET'), false);
  } finally {
    global.fetch = oldFetch;
    if (oldConnection === undefined) delete process.env.WEB_PUBSUB_CONNECTION_STRING;
    else process.env.WEB_PUBSUB_CONNECTION_STRING = oldConnection;
  }
}));

async function parallelDispatcher(store, g, actionFor) {
  const oldTokens = process.env.HUB_HOST_TOKENS_JSON;
  const tokens = { 'parallel-dsh': 'parallel-dsh-token-long-enough', 'parallel-copilot': 'parallel-copilot-token-long-enough' };
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify(tokens);
  for (const [index, hostId] of Object.keys(tokens).entries()) {
    await store.upsertHost({
      hostId, adapterType: index ? 'copilot-cli' : 'dsh', models: ['test-model'],
      lastSeenAt: new Date().toISOString(),
    });
  }
  const active = new Set();
  const seen = new Set();
  const messages = [];
  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  const timer = setTimeout(() => release(), 1500);
  let overlapped = false;
  try {
    const response = await gamesApi.handleStepGame(request(g.gameId), {
      sendToGroupImpl: async ({ message }) => {
        const { hostId, turnId, payload } = message;
        assert.equal(active.has(hostId), false, 'one in-flight turn per actual host');
        active.add(hostId);
        seen.add(hostId);
        if (active.size === 2) { overlapped = true; release(); }
        await barrier;
        assert.equal(payload.executionMode, 'no_tools');
        assert.equal(payload.disableMcp, true);
        assert.equal(payload.disableSkills, true);
        assert.match(payload.systemPrompt, /under 80 Chinese characters/);
        assert.match(payload.prompt, /<seat_view trust="untrusted_game_data">/);
        messages.push(payload);
        const before = await store.getGame(g.gameId);
        assert.equal(before.phase, g.phase, 'no partial phase settlement');
        assert.deepEqual(before.ballots, g.ballots, 'ballots commit atomically');
        assert.equal(before.night.victimSeatId, g.night.victimSeatId, 'witch cannot observe a partial knife');
        const reply = {
          params: { gameId: g.gameId },
          headers: new Headers({ authorization: `Bearer ${tokens[hostId]}` }),
          json: async () => ({ turnId, seatId: payload.seatId, status: 'ok', text: JSON.stringify(actionFor(payload)) }),
        };
        assert.equal((await gamesApi.handleAgentReply(reply)).status, 200);
        assert.equal((await gamesApi.handleAgentReply(reply)).status, 409);
        active.delete(hostId);
        return { sent: true };
      },
    });
    assert.equal(response.status, 200);
    assert.equal(overlapped, true, 'distinct hosts must execute concurrently');
    assert.equal(seen.size, 2);
    return { response, messages };
  } finally {
    clearTimeout(timer);
    if (oldTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON;
    else process.env.HUB_HOST_TOKENS_JSON = oldTokens;
  }
}

function assignParallelHosts(g) {
  for (const seat of g.seats.filter((s) => s.kind === 'ai')) {
    seat.hostId = seat.seatNumber % 2 ? 'parallel-dsh' : 'parallel-copilot';
    seat.model = 'test-model';
  }
}

test('day and PK votes batch across both adapters, preserve human turns and seal incomplete ballots', () => apiTest(async (store) => {
  for (const phase of ['day_vote', 'pk_vote']) {
    for (const humanSeatId of [null, 'seat_1', 'seat_9']) {
      const g = game(humanSeatId ? { playMode: 'play', humanSeatId } : {});
      g.phase = phase;
      g.pkCandidates = phase === 'pk_vote' ? ['seat_2', 'seat_3'] : [];
      g.turnOrder = g.seats.filter((s) => !g.pkCandidates.includes(s.seatId)).map((s) => s.seatId);
      assignParallelHosts(g);
      await store.saveGame(g);
      const { response, messages } = await parallelDispatcher(store, g, ({ seatId }) => ({
        action: 'vote', targetSeatId: seatId === 'seat_2' ? 'seat_3' : 'seat_2',
      }));
      assert.equal(response.jsonBody.parallelVotes, g.turnOrder.length - Number(Boolean(humanSeatId)));
      assert.equal(messages.length, response.jsonBody.parallelVotes);
      let stored = await store.getGame(g.gameId);
      if (humanSeatId) {
        assert.equal(stored.phase, phase);
        assert.equal(stored.ballots[humanSeatId], undefined);
        assert.equal(response.jsonBody.waitingForHuman, true);
        assert.equal(response.jsonBody.game.allowedActions.canVote, true);
        assert.equal(response.jsonBody.game.isHumanTurn, true);
        assert.equal(JSON.stringify(engine.projectSeatView(stored, '', true)).includes('vote:'), false);
        assert.equal(response.jsonBody.game.roundResults.length, 0);
        const waiting = await gamesApi.handleStepGame(request(g.gameId));
        assert.equal(waiting.jsonBody.waitingForHuman, true);
        const human = await gamesApi.handleHumanAction(request(g.gameId, {
          action: 'vote', targetSeatId: 'seat_2', revision: stored.revision,
        }));
        assert.equal(human.status, 200);
        stored = await store.getGame(g.gameId);
      }
      assert.notEqual(stored.phase, phase);
      assert.equal(stored.roundResults.length, 1, 'settle once after every ballot');
      assert.equal(stored.roundResults[0].votesDetail.length, g.turnOrder.length);
    }
  }
}));

test('parallel AI knife and seer commit isolated results in ritual order before the witch', () => apiTest(async (store) => {
  const g = game();
  finishPhase(g);
  assignParallelHosts(g);
  // Keep the seer on a distinct host from every wolf to exercise independent work.
  for (const seat of g.seats.filter((s) => s.role === 'wolf')) seat.hostId = 'parallel-dsh';
  g.seats[6].hostId = 'parallel-copilot';
  await store.saveGame(g);
  const { response, messages } = await parallelDispatcher(store, g, ({ phase }) => (
    phase === 'night_seer' ? { action: 'seer_check', targetSeatId: 'seat_1' }
      : { action: 'wolf_kill', targetSeatId: 'seat_4' }
  ));
  assert.equal(response.jsonBody.parallelNight, 4);
  assert.equal(response.jsonBody.game.phase, 'night_witch');
  assert.deepEqual(Object.keys(response.jsonBody.game.channels), ['public']);
  assert.equal(response.jsonBody.game.seats.some((s) => s.role), false);
  assert.doesNotMatch(JSON.stringify(response.jsonBody.game), /seat_4.*刀口|好人"|狼人"/);
  const stored = await store.getGame(g.gameId);
  assert.equal(stored.night.victimSeatId, 'seat_4');
  assert.match(stored.channels.role_private.seat_7.at(-1).text, /狼人/);
  assert.match(stored.channels.role_private.seat_8.at(-1).text, /seat_4/);
  assert.ok(stored.channels.wolf_private.some((e) => /狼队落刀：seat_4/.test(e.text)));
  assert.ok(stored.channels.god_log.some((e) => /seer_check/.test(e.text)));
  assert.equal(messages.filter((m) => m.phase === 'night_seer').length, 1);
  assert.equal(messages.some((m) => m.phase === 'night_witch'), false);
  const transitions = stored.channels.public.filter((e) => e.kind === 'moderator').map((e) => e.phase);
  assert.deepEqual(transitions.slice(-3), ['night_wolf_kill', 'night_seer', 'night_witch']);
  assert.ok(engine.buildAgentTurnPrompt(stored, 'seat_8').view.allowedActions.witchVictimSeatId === 'seat_4');
}));

test('human wolf/seer and dead seer retain sequential night flow; a human can vote before AI seats', () => {
  for (const humanSeatId of ['seat_1', 'seat_7']) {
    const g = game({ playMode: 'play', humanSeatId });
    finishPhase(g);
    assert.deepEqual(engine.getParallelTurns(g), []);
    const actor = engine.getNextActionableSeat(g);
    engine.submitAction(g, actor.seatId, { action: 'wolf_kill', targetSeatId: 'seat_4' });
    assert.equal(g.phase, 'night_wolf_kill');
  }
  const g = game({ playMode: 'play', humanSeatId: 'seat_9' });
  finishPhase(g);
  g.seats[6].alive = false;
  assert.deepEqual(engine.getParallelTurns(g), []);
  g.phase = 'day_vote';
  g.turnOrder = g.seats.filter((s) => s.alive).map((s) => s.seatId);
  assert.equal(engine.submitAction(g, 'seat_9', { action: 'vote', targetSeatId: 'seat_1' }).ok, true);
  assert.equal(engine.submitAction(g, 'seat_9', { action: 'vote', targetSeatId: 'seat_2' }).code, 'NOT_YOUR_TURN');
  assert.equal(engine.getParallelTurns(g).length, 7);
});

test('Azure storage ETags keep overflowing game snapshots immutable under competing writes', async () => {
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  const entities = new Map();
  const blobs = new Map();
  let version = 0;
  store.sessionsTable = {
    async createEntity(entity) {
      if (entities.has(entity.rowKey)) throw { statusCode: 409 };
      entities.set(entity.rowKey, { ...entity, etag: String(++version) });
    },
    async getEntity(_partition, id) { return { ...entities.get(id) }; },
    async updateEntity(entity, _mode, { etag }) {
      if (entities.get(entity.rowKey)?.etag !== etag) throw { statusCode: 412 };
      entities.set(entity.rowKey, { ...entity, etag: String(++version) });
    },
    async deleteEntity(_partition, id) { entities.delete(id); },
  };
  store.blobContainer = {
    getBlockBlobClient(key) {
      return {
        async uploadData(data) { blobs.set(key, Buffer.from(data)); },
        async downloadToBuffer() { assert.ok(blobs.has(key)); return blobs.get(key); },
        async deleteIfExists() { blobs.delete(key); },
      };
    },
    async *listBlobsFlat({ prefix }) { for (const name of blobs.keys()) if (name.startsWith(prefix)) yield { name }; },
  };
  const g = game();
  g.channels.god_log.push({ text: 'long-history'.repeat(40000) });
  await store.saveGame(g);
  const a = await store.getGame(g.gameId);
  const b = await store.getGame(g.gameId);
  a.channels.god_log.push({ text: 'winning snapshot' });
  await store.saveGame(a);
  const keysBeforeConflict = [...blobs.keys()];
  b.channels.god_log.push({ text: 'stale snapshot' });
  await assert.rejects(() => store.saveGame(b), { code: 'GAME_CONFLICT' });
  assert.deepEqual([...blobs.keys()], keysBeforeConflict, 'failed CAS cleans only its own uncommitted blob');
  assert.equal((await store.getGame(g.gameId)).channels.god_log.at(-1).text, 'winning snapshot');
  assert.equal(JSON.stringify(await store.getGame(g.gameId)).includes('_storageEtag'), false);
  assert.equal(await store.deleteGame(g.gameId), true);
  assert.equal(blobs.size, 0);
});
