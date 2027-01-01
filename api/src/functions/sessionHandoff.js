'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest } = require('../lib/auth');
const { ROUTED_FOLLOWUP_ROLE, sanitizeId } = require('../lib/protocol');
const { createSessionHandoff } = require('../lib/sessionHandoff');
const { getStore } = require('../lib/store');
const { voiceResponseForViewer } = require('../lib/sessionVoicePrivacy');

function noStore(status, jsonBody) {
  return { status, headers: { 'Cache-Control': 'no-store' }, jsonBody };
}

function strictId(raw) {
  const s = String(raw || '').trim();
  if (!s || s === '.' || s === '..') return '';
  const clean = sanitizeId(s);
  return clean === s ? clean : '';
}

async function handleSessionHandoff(request) {
  const sessionId = strictId(request.params && request.params.sessionId);
  if (!sessionId) return noStore(400, { code: 'INVALID_SESSION_ID', error: 'Missing sessionId' });

  const member = authenticateMemberRequest(request);
  if (!member) return noStore(401, { code: 'UNAUTHORIZED', error: 'Unauthorized' });

  let body;
  try {
    body = await request.json();
  } catch {
    return noStore(400, { code: 'INVALID_BODY', error: 'Invalid JSON body.' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return noStore(400, { code: 'INVALID_BODY', error: 'Invalid handoff payload.' });
  }

  const store = getStore();
  const sourceSession = await store.getSession(sessionId);
  if (!sourceSession || sourceSession.sessionRole === ROUTED_FOLLOWUP_ROLE) {
    return noStore(404, { code: 'SOURCE_SESSION_NOT_FOUND', error: 'Session not found' });
  }

  const outcome = await createSessionHandoff(store, {
    sourceSession,
    member,
    targetHostId: body.targetHostId,
    targetWorkspacePath: body.targetWorkspacePath,
    targetWorkspaceTitle: body.targetWorkspaceTitle,
    targetWorkspaceId: body.targetWorkspaceId,
    targetModel: body.targetModel,
    title: body.title,
    note: body.note,
  });

  if (!outcome.ok) {
    return noStore(outcome.status || 400, {
      ok: false,
      code: outcome.code,
      error: outcome.error,
    });
  }

  return voiceResponseForViewer(member, noStore(outcome.status || 201, {
    ok: true,
    session: outcome.session,
    sourceSession: outcome.sourceSession,
    handoffFrom: outcome.handoffFrom,
    handoffTo: outcome.handoffTo,
    handoffBrief: outcome.handoffBrief,
  }));
}

app.http('sessionHandoffCreate', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/handoff',
  handler: handleSessionHandoff,
});

module.exports = {
  handleSessionHandoff,
};
