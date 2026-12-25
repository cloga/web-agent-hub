'use strict';

const { sanitizeId } = require('./protocol');
const cabin = require('./gameCabinAuction');

async function handleCabinAuctionAction({ store, gameId, member, body, saveGameWithNotify, gameResponse, withLock }) {
  return withLock(gameId, async () => {
    const latest = await store.getGame(gameId);
    if (!latest) return { status: 404, jsonBody: { error: 'Game not found' } };
    const result = cabin.applySpectatorAction(latest, body);
    if (!result.ok) return { status: 400, jsonBody: { code: result.code, error: result.error } };
    await saveGameWithNotify(store, latest);
    return gameResponse(latest, member, body.viewMode);
  });
}

async function handleCabinAuctionStep({
  store,
  gameId,
  member,
  body,
  timeoutMs,
  loadAgents,
  dispatchSeatTurn,
  syncSeatAssignment,
  syncSeatEffectiveModel,
  saveGameWithNotify,
  pruneFinished,
  gameResponse,
  sendToGroupImpl,
}) {
  let game = await store.getGame(gameId);
  if (!game) return { status: 404, jsonBody: { error: 'Game not found' } };
  const viewMode = String(body.viewMode || 'blind').trim().toLowerCase();

  if (game.phase === cabin.CABIN_PHASES.FINISHED) {
    return gameResponse(game, member, viewMode, 200, { stepped: false });
  }

  const agents = await loadAgents(store, member);
  const pendingSeats = cabin.getPendingSeatsForCurrentPhase(game);
  const hasOnlineAgent = (agents || []).some((a) => a && a.online && a.hostId && a.hostId !== 'rule-bot');
  const forceRuleBot = Boolean(body.forceRuleBot) || !hasOnlineAgent;

  if (pendingSeats.length > 0) {
    const groupedByHost = new Map();
    for (const seat of pendingSeats) {
      const key = sanitizeId(seat.hostId || '') || 'rule-bot';
      if (!groupedByHost.has(key)) groupedByHost.set(key, []);
      groupedByHost.get(key).push(seat);
    }

    const groupResults = await Promise.all(
      Array.from(groupedByHost.values()).map(async (hostSeats) => {
        const out = [];
        for (const seat of hostSeats) {
          const r = await dispatchSeatTurn({
            store,
            game,
            seat,
            member,
            agents,
            timeoutMs,
            forceRuleBot,
            sendToGroupImpl,
          });
          out.push(r);
        }
        return out;
      }),
    );

    const refreshed = await store.getGame(game.gameId);
    if (refreshed) game = refreshed;

    for (const r of groupResults.flat()) {
      if (r.seatUpdated) syncSeatAssignment(game, r.seat);
      const output = r.ok && r.agentOutput
        ? r.agentOutput
        : cabin.generateRuleBotAction(game, r.seat.seatId);
      if (r.ok && r.usedSource === 'agent' && r.effectiveModel) {
        syncSeatEffectiveModel(game, r.seat.seatId, r.effectiveModel);
      }
      if (game.phase === cabin.CABIN_PHASES.AUCTION) {
        cabin.submitAuctionBid(game, r.seat.seatId, output);
      } else if (game.phase === cabin.CABIN_PHASES.DUEL) {
        cabin.submitDuelMove(game, r.seat.seatId, output);
      }
    }
  }

  const prevPhase = game.phase;
  if (game.phase === cabin.CABIN_PHASES.AUCTION) {
    cabin.resolveAuctionPhase(game);
  } else if (game.phase === cabin.CABIN_PHASES.DUEL) {
    cabin.resolveDuelPhase(game);
  }

  await saveGameWithNotify(store, game);
  if (prevPhase !== cabin.CABIN_PHASES.FINISHED && game.phase === cabin.CABIN_PHASES.FINISHED) {
    await pruneFinished(store, member, 'cabin_auction');
  }
  return gameResponse(game, member, viewMode, 200, { stepped: true });
}

module.exports = {
  handleCabinAuctionAction,
  handleCabinAuctionStep,
};
