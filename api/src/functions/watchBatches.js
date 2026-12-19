'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest, authenticateHostRequestAsync, findMemberById, canMemberAccessSession } = require('../lib/auth');
const { getStore } = require('../lib/store');
const { sanitizeId } = require('../lib/protocol');
const { ROLES } = require('../lib/protocol');
const { isInteractiveSuperMasterSession } = require('../lib/superMaster');
const {
  activeCoordinatorProject, authorizeProjectCoordinatorTool, isProjectCoordinator, PROJECT_COORDINATOR_SCOPE_DENIED,
} = require('../lib/projects');
const { WatchBatchError, canReadProjectWatchBatch, canWatchOrder, createWatchBatch, closeWatchBatch } = require('../lib/watchBatch');

const reply = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });
const summarizeBatch = ({ items, wake, notifiedL3Keys, ...summary }) => ({ ...summary, itemCount: items.length });

async function handleWatchBatches(request, store = getStore()) {
  const memberAuth = authenticateMemberRequest(request);
  const hostAuth = memberAuth ? null : await authenticateHostRequestAsync(request, store);
  if (!memberAuth && !hostAuth) return reply(401, { error: 'Authentication required.' });
  const sessionId = sanitizeId(request.params.sessionId);
  const batchId = sanitizeId(request.params.batchId);
  const session = await store.getSession(sessionId);
  const method = request.method.toUpperCase();
  const query = request.query?.getAll ? request.query : new URL(request.url || 'http://localhost/', 'http://localhost').searchParams;
  let body = {};
  if (method === 'POST' || method === 'PATCH') {
    try { body = await request.json(); } catch { return reply(400, { error: 'Invalid JSON body.' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, { error: 'Expected a JSON object.' });
  }
  const hasCoordinatorParam = query.has('projectCoordinatorSessionId') || Object.hasOwn(body, 'projectCoordinatorSessionId');
  const projectSession = isProjectCoordinator(session);
  const projectRequest = projectSession || hasCoordinatorParam;
  let projectAuth = null;
  if (projectRequest) {
    if (memberAuth && !hasCoordinatorParam && projectSession) {
      const project = memberAuth.role === ROLES.OWNER && memberAuth.memberId === session.memberId
        ? await activeCoordinatorProject(store, session) : null;
      projectAuth = project
        ? { ok: true, project, member: memberAuth, session, mode: 'member' }
        : PROJECT_COORDINATOR_SCOPE_DENIED;
    } else {
      projectAuth = await authorizeProjectCoordinatorTool(request, store, query, { body, sessionId });
    }
  }
  if (projectAuth && !projectAuth.ok) return reply(projectAuth.status, projectAuth);
  const member = projectAuth?.member || memberAuth || findMemberById(session?.memberId);
  const nodeMap = new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
  const scopeDenied = () => reply(403, projectAuth ? PROJECT_COORDINATOR_SCOPE_DENIED : { code: 'WATCH_BATCH_SCOPE_DENIED' });
  if (!member || !session || session.memberId !== member.memberId || (!projectAuth && !isInteractiveSuperMasterSession(session))
    || !canMemberAccessSession(member, session, nodeMap.get(session.hostId), nodeMap)
    || (hostAuth && session.hostId !== hostAuth.hostId)) return scopeDenied();
  if (!projectAuth && hostAuth) {
    const sourceId = sanitizeId(body.sourceMessageId || query.get('sourceMessageId'));
    const source = sourceId && await store.getMessage(sessionId, sourceId);
    if (source?.role !== 'user' || source.hidden || source.peerMessageMeta
      || !Object.values(session.superMasterActiveTurns || {}).some((turn) => turn.hostId === hostAuth.hostId
        && turn.sourceMessageId === sourceId)) return reply(403, { code: 'WATCH_BATCH_SOURCE_DENIED' });
  }

  const authorizeBatch = projectAuth ? (batch) => canReadProjectWatchBatch(store, session, member, batch, nodeMap) : null;
  const notFound = () => projectAuth ? scopeDenied() : reply(404, { code: 'WATCH_BATCH_NOT_FOUND' });
  try {
    if (method === 'GET') {
      const { batches } = await store.getWatchBatchSet(sessionId);
      const owned = batches.filter((batch) => batch.ownerMemberId === member.memberId);
      if (!batchId) {
        const visible = authorizeBatch ? (await Promise.all(owned.map(async (batch) =>
          await authorizeBatch(batch) ? batch : null))).filter(Boolean) : owned;
        return reply(200, { batches: visible.map(summarizeBatch) });
      }
      const batch = owned.find((item) => item.batchId === batchId);
      if (!batch) return notFound();
      if (authorizeBatch) return await authorizeBatch(batch) ? reply(200, { batch }) : scopeDenied();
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
      const batch = await closeWatchBatch(store, sessionId, member.memberId, batchId, method === 'DELETE' ? 'cancel' : 'dispose', authorizeBatch);
      return batch ? reply(200, { batch: summarizeBatch(batch) }) : notFound();
    }
    return reply(400, { code: 'INVALID_WATCH_BATCH_ACTION' });
  } catch (error) {
    if (!(error instanceof WatchBatchError)) throw error;
    if (error.code === PROJECT_COORDINATOR_SCOPE_DENIED.code) {
      return reply(error.status, { code: error.code, reason: 'project_scope_mismatch',
        error: `${error.message} Choose an authorized work order from a readable Project phase.` });
    }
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
