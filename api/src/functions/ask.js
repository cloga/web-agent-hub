'use strict';

const { app } = require('@azure/functions');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessSession,
} = require('../lib/auth');
const { getRoomHostIds } = require('../lib/groupChat');
const { ROUTED_FOLLOWUP_ROLE, sanitizeId } = require('../lib/protocol');
const { loadNodeAndHostMapsForSession } = require('../lib/roomParticipants');
const { getStore } = require('../lib/store');
const {
  findActivePendingAsk,
  projectPendingAsks,
  registerSessionAsk,
  respondToSessionAsk,
} = require('../lib/askContract');

function strictId(raw) {
  const s = String(raw || '').trim();
  if (!s || s === '.' || s === '..') return '';
  const clean = sanitizeId(s);
  return clean === s ? clean : '';
}

function noStore(status, jsonBody) {
  return { status, headers: { 'Cache-Control': 'no-store' }, jsonBody };
}

function hostOwnsSession(hostId, session) {
  if (!hostId || !session) return false;
  if (session.kind === 'room') return getRoomHostIds(session).includes(hostId);
  return session.hostId === hostId;
}

async function handleListSessionAsks(request) {
  const sessionId = strictId(request.params && request.params.sessionId);
  if (!sessionId) return noStore(400, { error: 'Missing sessionId' });

  const member = authenticateMemberRequest(request);
  if (!member) return noStore(401, { error: 'Unauthorized' });

  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session || session.sessionRole === ROUTED_FOLLOWUP_ROLE) {
    return noStore(404, { error: 'Session not found' });
  }

  const { nodeMap } = await loadNodeAndHostMapsForSession(store, session);
  if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    return noStore(403, { error: 'Forbidden' });
  }

  const nowMs = Date.now();
  const asks = projectPendingAsks(session.pendingAsks, nowMs);
  const activeAsk = findActivePendingAsk({ pendingAsks: asks }, nowMs);
  return noStore(200, {
    sessionId,
    activeAsk,
    asks,
  });
}

async function handleRegisterSessionAsk(request) {
  const sessionId = strictId(request.params && request.params.sessionId);
  if (!sessionId) return noStore(400, { error: 'Missing sessionId' });

  const store = getStore();
  const member = authenticateMemberRequest(request);
  const hostAuth = member ? null : await authenticateHostRequestAsync(request, store);
  if (!member && !hostAuth) return noStore(401, { error: 'Unauthorized' });

  const session = await store.getSession(sessionId);
  if (!session || session.sessionRole === ROUTED_FOLLOWUP_ROLE) {
    return noStore(404, { error: 'Session not found' });
  }

  if (hostAuth) {
    if (!hostOwnsSession(hostAuth.hostId, session)) {
      return noStore(403, { error: 'Forbidden' });
    }
  } else {
    const { nodeMap } = await loadNodeAndHostMapsForSession(store, session);
    if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
      return noStore(403, { error: 'Forbidden' });
    }
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return noStore(400, { code: 'INVALID_BODY', error: 'Invalid JSON body.' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return noStore(400, { code: 'INVALID_ASK', error: 'Invalid ask payload.' });
  }

  const outcome = await registerSessionAsk(store, sessionId, body);
  if (!outcome.ok) {
    return noStore(outcome.status || 400, {
      ok: false,
      code: outcome.code,
      error: outcome.error,
      ...(outcome.currentAskId !== undefined ? { currentAskId: outcome.currentAskId } : {}),
    });
  }
  return noStore(outcome.status || 201, {
    ok: true,
    ask: outcome.ask,
    activeAskId: outcome.ask.id,
  });
}

async function handleRespondSessionAsk(request) {
  const sessionId = strictId(request.params && request.params.sessionId);
  const askId = strictId(request.params && request.params.askId);
  if (!sessionId || !askId) return noStore(400, { error: 'Missing sessionId or askId' });

  const member = authenticateMemberRequest(request);
  if (!member) return noStore(401, { error: 'Unauthorized' });

  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session || session.sessionRole === ROUTED_FOLLOWUP_ROLE) {
    return noStore(404, { error: 'Session not found' });
  }

  const { nodeMap } = await loadNodeAndHostMapsForSession(store, session);
  if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    return noStore(403, { error: 'Forbidden' });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return noStore(400, { code: 'INVALID_ASK_ANSWER', error: 'Invalid JSON body.' });
  }

  const outcome = await respondToSessionAsk(store, sessionId, askId, body, {
    actorMemberId: member.memberId,
  });
  if (!outcome.ok) {
    return noStore(outcome.status || 400, {
      ok: false,
      code: outcome.code,
      error: outcome.error,
      ...(outcome.currentAskId !== undefined ? { currentAskId: outcome.currentAskId } : {}),
    });
  }
  return noStore(200, {
    ok: true,
    ask: outcome.ask,
    envelopeType: outcome.envelopeType,
    dispatched: outcome.dispatched,
  });
}

app.http('sessionAsksList', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/asks',
  handler: handleListSessionAsks,
});

app.http('sessionAsksRegister', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/asks',
  handler: handleRegisterSessionAsk,
});

app.http('sessionAskRespond', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/asks/{askId}/respond',
  handler: handleRespondSessionAsk,
});

module.exports = {
  handleListSessionAsks,
  handleRegisterSessionAsk,
  handleRespondSessionAsk,
};
