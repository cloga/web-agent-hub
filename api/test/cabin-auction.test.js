'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

const {
  AUCTION_PERIOD_DAYS,
  CABIN_PHASES,
  INITIAL_GOLD,
  createCabinAuctionGame,
  isAuctionDay,
  submitAuctionBid,
  resolveAuctionPhase,
  submitDuelMove,
  resolveDuelPhase,
  buildAgentTurnPrompt,
  parseAgentTurnOutput,
  projectGameView,
} = require('../src/lib/gameCabinAuction');

const origLoad = Module._load;
Module._load = function (name, ...args) {
  if (name === '@azure/functions') return { app: { http() {} } };
  if (name === '../lib/webPubSub') return { sendToGroup: async () => ({ sent: true }) };
  return origLoad.call(this, name, ...args);
};
const { signSessionToken } = require('../src/lib/auth');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { handleCreateGame, handleStepGame, handleListGames } = require('../src/functions/games');
Module._load = origLoad;

test('weekly auction schedule, sealed-bid resolution, and non-stacking daily 1-bullet refresh', () => {
  assert.equal(isAuctionDay(1), true);
  assert.equal(isAuctionDay(2), false);
  assert.equal(isAuctionDay(7), false);
  assert.equal(isAuctionDay(8), true);
  assert.equal(AUCTION_PERIOD_DAYS, 7);

  const game = createCabinAuctionGame({ seatCount: 4, seed: 42, gameNumber: 1 });
  assert.equal(game.playMode, 'spectate');
  assert.equal(game.seats.length, 4);
  assert.ok(game.seats.every((s) => s.kind === 'ai' && s.gold === INITIAL_GOLD && s.ammo === 1));
  assert.equal(game.phase, CABIN_PHASES.AUCTION);
  assert.equal(game.currentAuction.lots.length, 2);

  // Day 1 Auction: seat_1 wins lot 1, seat_2 wins lot 2.
  const [lot1, lot2] = game.currentAuction.lots;
  submitAuctionBid(game, 'seat_1', { bids: { [lot1.itemId]: lot1.basePrice + 15 }, speech: '我志在必得。' });
  submitAuctionBid(game, 'seat_2', { bids: { [lot1.itemId]: lot1.basePrice, [lot2.itemId]: lot2.basePrice + 10 } });
  submitAuctionBid(game, 'seat_3', { bids: {} });
  submitAuctionBid(game, 'seat_4', { bids: { [lot2.itemId]: lot2.basePrice } });
  resolveAuctionPhase(game);

  assert.equal(game.phase, CABIN_PHASES.DUEL);
  assert.equal(game.seats[0].items.includes(lot1.itemId), true);
  assert.equal(game.seats[0].gold, INITIAL_GOLD - (lot1.basePrice + 15));
  assert.equal(game.seats[1].items.includes(lot2.itemId), true);
  assert.equal(game.seats[1].gold, INITIAL_GOLD - (lot2.basePrice + 10));

  // Day 1 Duel: everyone holds fire -> ammo stays 1 on Day 2 and NEVER stacks to 2.
  for (const s of game.seats) submitDuelMove(game, s.seatId, { action: 'hold', speech: '观望一天。' });
  resolveDuelPhase(game);
  assert.equal(game.day, 2);
  assert.equal(game.phase, CABIN_PHASES.DUEL);
  assert.ok(game.seats.every((s) => s.ammo === 1), 'unused bullets must NEVER stack above 1');

  // Advance days 2..7 holding fire -> Day 8 triggers Week 2 Auction automatically.
  for (let d = 2; d <= 7; d += 1) {
    for (const s of game.seats) submitDuelMove(game, s.seatId, { action: 'hold' });
    resolveDuelPhase(game);
  }
  assert.equal(game.day, 8);
  assert.equal(game.week, 2);
  assert.equal(game.phase, CABIN_PHASES.AUCTION);
  assert.equal(game.currentAuction.lots.length, 2);
});

test('items resolution: invisibility vs spyglass, kevlar before undying totem, and golden watch first-strike', () => {
  const game = createCabinAuctionGame({ seatCount: 4, seed: 7, gameNumber: 2 });
  game.phase = CABIN_PHASES.DUEL;
  game.currentAuction = null;

  const [s1, s2, s3, s4] = game.seats;
  // s1 drinks invisibility; s2 shoots s1 without spyglass (misses); s3 shoots s1 with spyglass (hits s1's kevlar then survives).
  s1.items = ['invisibility_potion', 'kevlar_coat', 'undying_totem'];
  s3.items = ['spyglass'];
  // s4 uses golden_watch to first-strike s2 before s2's regular shot can even fire? Let's test s4 -> s2 first-strike kills s2!
  s4.items = ['golden_watch'];

  submitDuelMove(game, s1.seatId, { action: 'hold', useItems: ['invisibility_potion'] });
  submitDuelMove(game, s2.seatId, { action: 'shoot', targetSeatId: s3.seatId }); // should be cancelled by s4's golden_watch kill
  submitDuelMove(game, s3.seatId, { action: 'shoot', targetSeatId: s1.seatId, useItems: ['spyglass'] });
  submitDuelMove(game, s4.seatId, { action: 'shoot', targetSeatId: s2.seatId, useItems: ['golden_watch'] });
  resolveDuelPhase(game);

  // s2 was eliminated by s4's first-strike before firing, so s3 is untouched!
  assert.equal(s2.alive, false);
  assert.equal(s2.eliminatedBy, s4.seatId);
  assert.equal(s3.alive, true);
  // s3's spyglass pierced s1's invisibility and broke s1's kevlar_coat, leaving undying_totem intact.
  assert.equal(s1.alive, true);
  assert.deepEqual(s1.items, ['undying_totem']);

  // Next day: s3 shoots s1 -> s1's undying_totem shatters and saves s1!
  submitDuelMove(game, s1.seatId, { action: 'hold' });
  submitDuelMove(game, s3.seatId, { action: 'shoot', targetSeatId: s1.seatId });
  submitDuelMove(game, s4.seatId, { action: 'hold' });
  resolveDuelPhase(game);

  assert.equal(s1.alive, true, 'undying totem must save bearer from lethal shot');
  assert.deepEqual(s1.items, [], 'undying totem must be consumed on trigger');

  // Next day: s1 drinks fresh invisibility_potion; s3 shoots s1 without spyglass -> misses!
  s1.items = ['invisibility_potion'];
  submitDuelMove(game, s1.seatId, { action: 'hold', useItems: ['invisibility_potion'] });
  submitDuelMove(game, s3.seatId, { action: 'shoot', targetSeatId: s1.seatId });
  submitDuelMove(game, s4.seatId, { action: 'hold' });
  resolveDuelPhase(game);
  assert.equal(s1.alive, true, 'invisibility potion must dodge regular shot');
});

test('prompt builder, strict JSON parser, and full REST API play-through to survivor victory', async (t) => {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_SESSION_SECRET = 'cabin-auction-test-secret';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner-1', name: 'Owner', role: 'owner' }]);

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
  });

  const makeReq = (body = null, { method = 'POST', params = {}, url = 'http://localhost/api/games' } = {}) => ({
    method,
    url,
    params,
    headers: { cookie: `hub_session=${signSessionToken('owner-1')}`, 'content-type': 'application/json' },
    async json() { return body; },
  });

  // Catalog includes cabin_auction
  const listRes = await handleListGames(makeReq(null, { method: 'GET' }));
  assert.equal(listRes.status, 200);
  assert.ok(listRes.jsonBody.catalog.some((c) => c.gameType === 'cabin_auction'));

  // Create game
  const createRes = await handleCreateGame(makeReq({ gameType: 'cabin_auction', seatCount: 4, seed: 2026 }));
  assert.equal(createRes.status, 201);
  const gameId = createRes.jsonBody.game.gameId;

  // Verify prompt & parser
  const stored = await store.getGame(gameId);
  const prompt = buildAgentTurnPrompt(stored, 'seat_1');
  assert.ok(prompt.prompt.includes('auctionLots'));
  const parsed = parseAgentTurnOutput('```json\n{"bids":{"invisibility_potion":50},"speech":"我出50","thought":"保命"}\n```', stored);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.bids.invisibility_potion, 50);

  // Step through via API with forceRuleBot until finished
  let cur = createRes.jsonBody.game;
  let steps = 0;
  while (cur.phase !== CABIN_PHASES.FINISHED && steps < 80) {
    const stepRes = await handleStepGame(makeReq({ forceRuleBot: true, viewMode: 'god' }, { params: { gameId } }));
    assert.equal(stepRes.status, 200);
    cur = stepRes.jsonBody.game;
    steps += 1;
  }
  assert.equal(cur.phase, CABIN_PHASES.FINISHED, 'all-AI game must converge cleanly to FINISHED');
  assert.ok(cur.aliveCount <= 1 || cur.day >= 35);

  // Verify frontend module exposes CabinAuction & render_game_to_text cleanly
  const uiCode = fs.readFileSync(path.join(__dirname, '../../web/cabin-auction.js'), 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(uiCode, sandbox);
  assert.equal(typeof sandbox.window.CabinAuction.renderLobby, 'function');
  assert.equal(typeof sandbox.window.CabinAuction.renderMatch, 'function');
  assert.equal(typeof sandbox.window.render_game_to_text, 'function');
  const projected = projectGameView(await store.getGame(gameId), { viewMode: 'god' });
  assert.equal(projected.canToggleGodView, true);

  // Overlapping /step while pendingTurn is live must return 409 TURN_PENDING.
  const createRes2 = await handleCreateGame(makeReq({ gameType: 'cabin_auction', seatCount: 4, seed: 99 }));
  const g2Id = createRes2.jsonBody.game.gameId;
  const g2 = await store.getGame(g2Id);
  g2.pendingTurn = {
    claimId: 'claim-1',
    phase: g2.phase,
    revision: g2.revision,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  await store.saveGame(g2);
  const overlapRes = await handleStepGame(makeReq({ forceRuleBot: true }, { params: { gameId: g2Id } }));
  assert.equal(overlapRes.status, 409);
  assert.equal(overlapRes.jsonBody.code, 'TURN_PENDING');
});
