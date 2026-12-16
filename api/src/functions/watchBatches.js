'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest, authenticateHostRequestAsync, findMemberById, canMemberAccessSession } = require('../lib/auth');
const { getStore } = require('../lib/store');
const { sanitizeId } = require('../lib/protocol');
const { isInteractiveSuperMasterSession } = require('../lib/superMaster');
const { WatchBatchError, canWatchOrder, createWatchBatch, closeWatchBatch } = require('../lib/watchBatch');

const reply = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });
const summarizeBatch = ({ items, wake, notifiedL3Keys, ...summary }) => ({ ...summary, itemCount: items.length });

async function handleWatchBatches(request, store = getStore()) {
  const memberAuth = authenticateMemberRequest(request);
  const hostAuth = memberAuth ? null : await authenticateHostRequestAsync(request, store);
  if (!memberAuth && !hostAuth) return reply(401, { error: 'Authentication required.' });
  const sessionId = sanitizeId(request.params.sessionId);
  const batchId = sanitizeId(request.params.batchId);
  const session = await store.getSession(sessionId);
  const member = memberAuth || findMemberById(session?.memberId);
  const nodes = await store.listAgentNodes();
  const nodeMap = new Map(nodes.map((node) => [node.agentId, node]));
  if (!member || !session || session.memberId !== member.memberId || !isInteractiveSuperMasterSession(session)
    || !canMemberAccessSession(member, session, nodeMap.get(session.hostId), nodeMap)
    || (hostAuth && session.hostId !== hostAuth.hostId)) return reply(403, { code: 'WATCH_BATCH_SCOPE_DENIED' });

  const method = request.method.toUpperCase();
  let body = {};
  if (method === 'POST' || method === 'PATCH') {
    try { body = await request.json(); } catch { return reply(400, { error: 'Invalid JSON body.' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, { error: 'Expected a JSON object.' });
  }
  if (hostAuth) {
    const sourceId = sanitizeId(body.sourceMessageId || request.query.get('sourceMessageId'));
    const source = sourceId && await store.getMessage(sessionId, sourceId);
    if (source?.role !== 'user' || source.hidden || source.peerMessageMeta
      || !Object.values(session.superMasterActiveTurns || {}).some((turn) => turn.hostId === hostAuth.hostId
        && turn.sourceMessageId === sourceId)) return reply(403, { code: 'WATCH_BATCH_SOURCE_DENIED' });
  }

  try {
    if (method === 'GET') {
      const { batches } = await store.getWatchBatchSet(sessionId);
      const owned = batches.filter((batch) => batch.ownerMemberId === member.memberId);
      if (!batchId) return reply(200, { batches: owned.map(summarizeBatch) });
      const batch = owned.find((item) => item.batchId === batchId);
      if (!batch) return reply(404, { code: 'WATCH_BATCH_NOT_FOUND' });
      for (const item of batch.items) {
        const currentRoomId = item.currentRoomId || item.roomId;
        const original = await store.getWorkOrder(item.roomId, item.originalWorkOrderId);
        const current = item.roomId === currentRoomId && item.originalWorkOrderId === item.currentWorkOrderId
          ? original : await store.getWorkOrder(currentRoomId, item.currentWorkOrderId);
        if (!await canWatchOrder(store, session, member, original, nodeMap)
          || (current !== original && !await canWatchOrder(store, session, member, current, nodeMap))) {
          return reply(403, { code: 'WATCH_BATCH_SCOPE_DENIED' });
        }
      }
      return reply(200, { batch });
    }
    if (method === 'POST' && !batchId) return reply(201, { batch: await createWatchBatch(store, session, member, body, nodeMap) });
    if (batchId && (method === 'DELETE' || (['POST', 'PATCH'].includes(method) && body.action === 'dispose'))) {
      const batch = await closeWatchBatch(store, sessionId, member.memberId, batchId, method === 'DELETE' ? 'cancel' : 'dispose');
      return batch ? reply(200, { batch: summarizeBatch(batch) }) : reply(404, { code: 'WATCH_BATCH_NOT_FOUND' });
    }
    return reply(400, { code: 'INVALID_WATCH_BATCH_ACTION' });
  } catch (error) {
    if (!(error instanceof WatchBatchError)) throw error;
    return reply(error.status, { code: error.code, error: error.message });
  }
}

app.http('watchBatchCollection', {
  methods: ['GET', 'POST'], route: 'sessions/{sessionId}/watch-batches', authLevel: 'anonymous',
  handler: (request) => handleWatchBatches(request),
});
app.http('watchBatchItem', {
  methods: ['GET', 'PATCH', 'POST', 'DELETE'], route: 'sessions/{sessionId}/watch-batches/{batchId}', authLevel: 'anonymous',
  handler: (request) => handleWatchBatches(request),
});

module.exports = { handleWatchBatches };
