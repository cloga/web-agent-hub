'use strict';

const { app } = require('@azure/functions');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
} = require('../lib/auth');
const { ROLES, sanitizeId } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const {
  A2A_DEFAULT_PAGE_BYTES,
  isA2aArtifactId,
  readA2aPayloadPage,
} = require('../lib/a2aPayload');

const NO_STORE_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' });

function getQueryParam(request, name) {
  if (request?.query && typeof request.query.get === 'function') return request.query.get(name);
  if (request?.query && typeof request.query === 'object') return request.query[name];
  if (request?.url) {
    try { return new URL(request.url, 'http://localhost').searchParams.get(name); } catch { return null; }
  }
  return null;
}

async function handleA2aPayloadPage(request, { store: injectedStore = null } = {}) {
  const store = injectedStore || getStore();

  const hostAuth = await authenticateHostRequestAsync(request, store);
  const member = hostAuth ? null : authenticateMemberRequest(request);
  if (!hostAuth && !member) {
    return {
      status: 401,
      headers: NO_STORE_HEADERS,
      jsonBody: { ok: false, code: 'UNAUTHORIZED', error: 'Unauthorized.' },
    };
  }

  const sessionId = sanitizeId(request?.params?.sessionId);
  const artifactId = String(request?.params?.artifactId || '').trim();
  if (!sessionId || !isA2aArtifactId(artifactId)) {
    return {
      status: 400,
      headers: NO_STORE_HEADERS,
      jsonBody: { ok: false, code: 'INVALID_ARTIFACT_ID', error: 'Valid sessionId and a2a_ artifactId are required.' },
    };
  }

  if (hostAuth) {
    const sourceSessionId = sanitizeId(getQueryParam(request, 'sourceSessionId')) || sessionId;
    const sourceSession = await store.getSession(sourceSessionId);
    if (!sourceSession || sourceSession.hostId !== hostAuth.hostId) {
      return {
        status: 403,
        headers: NO_STORE_HEADERS,
        jsonBody: { ok: false, code: 'SOURCE_SESSION_FORBIDDEN', error: 'Source session does not belong to this host.' },
      };
    }

    const targetSession = sourceSessionId === sessionId
      ? sourceSession
      : await store.getSession(sessionId);
    if (!targetSession) {
      return {
        status: 404,
        headers: NO_STORE_HEADERS,
        jsonBody: { ok: false, code: 'SESSION_NOT_FOUND', error: 'Target session not found.' },
      };
    }
    if (!targetSession.memberId || !sourceSession.memberId || targetSession.memberId !== sourceSession.memberId) {
      return {
        status: 403,
        headers: NO_STORE_HEADERS,
        jsonBody: { ok: false, code: 'CROSS_MEMBER_FORBIDDEN', error: 'Host cannot access A2A payloads belonging to another member.' },
      };
    }
  } else {
    const targetSession = await store.getSession(sessionId);
    if (!targetSession) {
      return {
        status: 404,
        headers: NO_STORE_HEADERS,
        jsonBody: { ok: false, code: 'SESSION_NOT_FOUND', error: 'Session not found.' },
      };
    }
    const isAdminOrOwner = member.role === ROLES.OWNER || member.role === 'admin';
    if (!isAdminOrOwner && targetSession.memberId !== member.memberId) {
      return {
        status: 403,
        headers: NO_STORE_HEADERS,
        jsonBody: { ok: false, code: 'FORBIDDEN', error: 'You do not have access to this session.' },
      };
    }
  }

  const rawOffset = getQueryParam(request, 'offset');
  const rawLimit = getQueryParam(request, 'limit');
  const offset = rawOffset !== null && rawOffset !== undefined && rawOffset !== '' ? Number(rawOffset) : 0;
  const limit = rawLimit !== null && rawLimit !== undefined && rawLimit !== '' ? Number(rawLimit) : A2A_DEFAULT_PAGE_BYTES;

  const page = await readA2aPayloadPage(store, { sessionId, artifactId, offset, limit });
  if (!page.ok) {
    return {
      status: page.status || 404,
      headers: NO_STORE_HEADERS,
      jsonBody: { ok: false, code: page.code || 'NOT_FOUND', error: page.error || 'Payload artifact not found.' },
    };
  }

  return {
    status: 200,
    headers: NO_STORE_HEADERS,
    jsonBody: page,
  };
}

app.http('a2aPayloadPage', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'a2a/payloads/{sessionId}/{artifactId}/page',
  handler: async (request) => handleA2aPayloadPage(request),
});

module.exports = {
  handleA2aPayloadPage,
};
