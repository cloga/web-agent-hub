'use strict';

const { app } = require('@azure/functions');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessAgentNode,
  canMemberAccessSession,
} = require('../lib/auth');
const { mergeCapabilitiesMonotonic } = require('../lib/cloudAgentSanitizers');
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

const MAX_ASK_REQUEST_BYTES = 64 * 1024;

function strictId(raw) {
  const s = String(raw || '').trim();
  if (!s || s === '.' || s === '..') return '';
  const clean = sanitizeId(s);
  return clean === s ? clean : '';
}

function noStore(status, jsonBody) {
  return { status, headers: { 'Cache-Control': 'no-store' }, jsonBody };
}

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '');
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return String(v || '');
  }
  return '';
}

async function readBoundedJson(request, invalidCode) {
  const declaredLen = Number(headerValue(request.headers, 'content-length'));
  if (Number.isFinite(declaredLen) && declaredLen > MAX_ASK_REQUEST_BYTES) {
    return { error: noStore(413, { code: 'PAYLOAD_TOO_LARGE', error: 'Request payload exceeds 64KB limit.' }) };
  }
  let body;
  if (typeof request.text === 'function') {
    let raw;
    try { raw = await request.text(); } catch { return { error: noStore(400, { code: invalidCode, error: 'Invalid JSON body.' }) }; }
    if (Buffer.byteLength(String(raw || ''), 'utf8') > MAX_ASK_REQUEST_BYTES) {
      return { error: noStore(413, { code: 'PAYLOAD_TOO_LARGE', error: 'Request payload exceeds 64KB limit.' }) };
    }
    try { body = JSON.parse(raw); } catch { return { error: noStore(400, { code: invalidCode, error: 'Invalid JSON body.' }) }; }
  } else {
    try { body = await request.json(); } catch { return { error: noStore(400, { code: invalidCode, error: 'Invalid JSON body.' }) }; }
    if (Buffer.byteLength(JSON.stringify(body ?? null), 'utf8') > MAX_ASK_REQUEST_BYTES) {
      return { error: noStore(413, { code: 'PAYLOAD_TOO_LARGE', error: 'Request payload exceeds 64KB limit.' }) };
    }
  }
  return { body };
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

  const { hostMap, nodeMap } = await loadNodeAndHostMapsForSession(store, session);
  let effectiveHostId = sanitizeId(session.hostId);
  if (hostAuth) {
    if (!hostOwnsSession(hostAuth.hostId, session)) {
      return noStore(403, { error: 'Forbidden' });
    }
    effectiveHostId = hostAuth.hostId;
  } else if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    return noStore(403, { error: 'Forbidden' });
  }

  const parsed = await readBoundedJson(request, 'INVALID_BODY');
  if (parsed.error) return parsed.error;
  const body = parsed.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return noStore(400, { code: 'INVALID_ASK', error: 'Invalid ask payload.' });
  }

  if (!hostAuth && body.hostId !== undefined && body.hostId !== '') {
    const requestedHostId = strictId(body.hostId);
    if (!requestedHostId) {
      return noStore(400, { code: 'INVALID_HOST_ID', error: 'Invalid hostId.' });
    }
    if (!hostOwnsSession(requestedHostId, session)
      || !canMemberAccessAgentNode(member, requestedHostId, nodeMap.get(requestedHostId) || null)) {
      return noStore(403, { error: 'Forbidden' });
    }
    effectiveHostId = requestedHostId;
  }

  const targetCaps = mergeCapabilitiesMonotonic(hostMap.get(effectiveHostId), nodeMap.get(effectiveHostId));
  if (session.relayOnly === true || targetCaps.relayOnly === true) {
    return noStore(403, {
      ok: false,
      code: 'RELAY_ONLY_NO_CLOUD_STORAGE',
      error: 'Relay-only sessions do not persist asks to cloud storage.',
    });
  }

  const outcome = await registerSessionAsk(store, sessionId, body, { hostId: effectiveHostId });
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

  const parsed = await readBoundedJson(request, 'INVALID_ASK_ANSWER');
  if (parsed.error) return parsed.error;
  const body = parsed.body;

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
