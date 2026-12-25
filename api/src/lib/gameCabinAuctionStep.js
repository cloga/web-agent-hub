'use strict';

const crypto = require('node:crypto');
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
  withLock,
}) {
  const viewMode = String(body.viewMode || 'blind').trim().toLowerCase();
  const runLocked = typeof withLock === 'function' ? withLock : (_id, fn) => fn();

  // Atomically claim a single in-flight step per game to prevent overlapping /step races.
  const claim = await runLocked(gameId, async () => {
    const game = await store.getGame(gameId);
    if (!game) return { response: { status: 404, jsonBody: { error: 'Game not found' } } };
    if (game.phase === cabin.CABIN_PHASES.FINISHED) {
      return { response: gameResponse(game, member, viewMode, 200, { stepped: false }) };
    }
    if (game.pendingTurn && Date.parse(game.pendingTurn.expiresAt) > Date.now()) {
      return { response: { status: 409, jsonBody: { code: 'TURN_PENDING', error: 'A game step is already in progress.' } } };
    }
    const claimId = crypto.randomUUID();
    const initialPhase = game.phase;
    game.revision += 1;
    const claimedRevision = game.revision;
    game.pendingTurn = {
      claimId,
      phase: initialPhase,
      revision: claimedRevision,
      startedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + timeoutMs * 2 + 15000).toISOString(),
    };
    await store.saveGame(game);
    return { game: structuredClone(game), claimId, initialPhase, claimedRevision };
  });
  if (claim.response) return claim.response;

  const { game: snapshot, claimId, initialPhase, claimedRevision } = claim;
  const agents = await loadAgents(store, member);
  const pendingSeats = cabin.getPendingSeatsForCurrentPhase(snapshot);
  const hasOnlineAgent = (agents || []).some((a) => a && a.online && a.hostId && a.hostId !== 'rule-bot');
  const forceRuleBot = Boolean(body.forceRuleBot) || !hasOnlineAgent;

  let turnResults = [];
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
            game: snapshot,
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
    turnResults = groupResults.flat();
  }

  return runLocked(gameId, async () => {
    const latest = await store.getGame(gameId);
    if (!latest) return { status: 404, jsonBody: { error: 'Game not found' } };
    if (
      latest.pendingTurn?.claimId !== claimId
      || latest.revision !== claimedRevision
      || latest.phase !== initialPhase
    ) {
      return { status: 409, jsonBody: { code: 'STALE_STEP', error: 'Step was superseded by a newer state.' } };
    }

    for (const r of turnResults) {
      if (r.seatUpdated) syncSeatAssignment(latest, r.seat);
      const output = r.ok && r.agentOutput
        ? r.agentOutput
        : cabin.generateRuleBotAction(latest, r.seat.seatId);
      if (r.ok && r.usedSource === 'agent' && r.effectiveModel) {
        syncSeatEffectiveModel(latest, r.seat.seatId, r.effectiveModel);
      }
      if (latest.phase === cabin.CABIN_PHASES.AUCTION) {
        cabin.submitAuctionBid(latest, r.seat.seatId, output);
      } else if (latest.phase === cabin.CABIN_PHASES.DUEL) {
        cabin.submitDuelMove(latest, r.seat.seatId, output);
      }
    }

    const prevPhase = latest.phase;
    latest.pendingTurn = null;
    if (latest.phase === cabin.CABIN_PHASES.AUCTION) {
      cabin.resolveAuctionPhase(latest);
    } else if (latest.phase === cabin.CABIN_PHASES.DUEL) {
      cabin.resolveDuelPhase(latest);
    }

    await saveGameWithNotify(store, latest);
    if (prevPhase !== cabin.CABIN_PHASES.FINISHED && latest.phase === cabin.CABIN_PHASES.FINISHED) {
      await pruneFinished(store, member, 'cabin_auction');
    }
    return gameResponse(latest, member, viewMode, 200, { stepped: true });
  });
}

module.exports = {
  handleCabinAuctionAction,
  handleCabinAuctionStep,
};
