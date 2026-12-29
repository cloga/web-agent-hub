'use strict';

async function settleSteeredOutTurn(store, { sessionId, hostId, turnId, steeredTurnIds = [], settleSessionQueue }) {
  await store.mutateSession(sessionId, (cur) => {
    const patch = {};
    if (cur.superMasterActiveTurns?.[turnId]) {
      patch.superMasterActiveTurns = { ...cur.superMasterActiveTurns };
      delete patch.superMasterActiveTurns[turnId];
    }
    if (cur.activeHopChain?.activeTurns?.[turnId]) {
      patch.activeHopChain = {
        ...cur.activeHopChain,
        activeTurns: { ...cur.activeHopChain.activeTurns },
      };
      delete patch.activeHopChain.activeTurns[turnId];
    }
    return Object.keys(patch).length ? { patch } : { abort: true };
  }).catch(() => {});
  await store.ackPendingTurn(hostId, turnId).catch(() => {});
  await settleSessionQueue(store, sessionId, [turnId, ...steeredTurnIds], hostId, {
    receipt: { role: 'system', status: 'superseded', turnId },
  });
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { ok: true, steeredOut: true, turnId },
  };
}

function isContinuationSupersededFailure(session, body) {
  return Boolean(
    body && body.role === 'system'
    && (body.status === 'failed' || body.status === 'cancelled')
    && body.turnId
    && session?.queueActiveTurns?.[body.turnId]?.cancelReason === 'continuation_merge'
  );
}

module.exports = { settleSteeredOutTurn, isContinuationSupersededFailure };
