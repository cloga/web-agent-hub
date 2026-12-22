'use strict';

const { app } = require('@azure/functions');
const { authenticateHostRequestAsync, findMemberById } = require('../lib/auth');
const { EXECUTION_MODES, sanitizeId } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { isOrdinarySuperMaster } = require('../lib/superMaster');
const { submitInteractiveSessionTurn } = require('./sessionQueue');

const MAX_SUMMARY_CHARS = 200;
const MAX_PROMPT_CHARS = 8000;

function formatHandoffPrompt({ sourceSession, sourceTurnId, summary, prompt, scope }) {
  const title = String(sourceSession.title || '未命名会话').trim().slice(0, 120);
  const workspace = String(sourceSession.workspaceTitle || sourceSession.workspacePath || '').trim().slice(0, 160);
  const scopeLabel = scope === 'readonly' ? 'readonly · 只读查询' : 'action · 用户已确认执行';
  const lines = [
    `[受控会话转交 · ${scopeLabel}]`,
    `- 来源会话：${title} (${sourceSession.sessionId}${sourceSession.hostId ? `, host=${sourceSession.hostId}` : ''}${workspace ? `, workspace=${workspace}` : ''})`,
    ...(sourceTurnId ? [`- 来源轮次：${sourceTurnId}`] : []),
    `- 摘要：${summary}`,
    '',
    '[转交内容 — 来自单机工作区会话的提议，请按 Chief 权限边界与实际状态核验后处理]',
    prompt,
  ];
  return lines.join('\n');
}

function findPrimaryChiefSession(sessions, memberId) {
  return (sessions || [])
    .filter((s) => s && s.memberId === memberId && isOrdinarySuperMaster(s) && !s.hidden)
    .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))[0]
    || null;
}

async function handleChiefHandoff(request) {
  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { status: 401, jsonBody: { error: 'Invalid host token.', code: 'UNAUTHORIZED' } };
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.', code: 'INVALID_BODY' } };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, jsonBody: { error: 'Invalid handoff payload.', code: 'INVALID_BODY' } };
  }

  const sourceSessionId = sanitizeId(body.sourceSessionId);
  const sourceTurnId = sanitizeId(body.sourceTurnId);
  const summary = String(body.summary || '').trim().slice(0, MAX_SUMMARY_CHARS);
  const prompt = String(body.prompt || '').trim().slice(0, MAX_PROMPT_CHARS);
  const rawScope = String(body.scope || 'action').trim().toLowerCase();
  const scope = rawScope === 'readonly' ? 'readonly' : (rawScope === 'action' ? 'action' : '');

  if (!sourceSessionId || !sourceTurnId) {
    return { status: 400, jsonBody: { error: 'sourceSessionId and sourceTurnId are required.', code: 'INVALID_SOURCE' } };
  }
  if (!summary || !prompt) {
    return { status: 400, jsonBody: { error: 'summary and prompt are required.', code: 'INVALID_PROMPT' } };
  }
  if (!scope) {
    return { status: 400, jsonBody: { error: 'scope must be "readonly" or "action".', code: 'INVALID_SCOPE' } };
  }

  const sourceSession = await store.getSession(sourceSessionId);
  if (!sourceSession || sourceSession.hostId !== hostAuth.hostId) {
    return { status: 403, jsonBody: { error: 'Source session does not belong to this host.', code: 'SOURCE_SESSION_FORBIDDEN' } };
  }
  if (
    sourceSession.isSuperMaster
    || sourceSession.kind === 'room'
    || sourceSession.workOrderId
    || Boolean(sourceSession.sessionRole)
  ) {
    return { status: 403, jsonBody: { error: 'Handoff to Chief is only allowed from ordinary direct sessions.', code: 'HANDOFF_SOURCE_NOT_ALLOWED' } };
  }

  if (scope === 'action' && body.userApproved !== true) {
    return {
      status: 403,
      jsonBody: {
        error: 'Action handoffs to Chief require explicit user approval.',
        code: 'HANDOFF_APPROVAL_REQUIRED',
      },
    };
  }

  const member = findMemberById(sourceSession.memberId);
  if (!member) {
    return { status: 403, jsonBody: { error: 'Source session member is no longer active.', code: 'MEMBER_NOT_FOUND' } };
  }

  const memberSessions = await store.listSessionsForMember(member.memberId, false);
  const chiefSession = findPrimaryChiefSession(memberSessions, member.memberId);
  if (!chiefSession) {
    return {
      status: 404,
      jsonBody: {
        error: 'No active Chief session found for this member. Open Chief once in the Web UI first.',
        code: 'CHIEF_SESSION_NOT_FOUND',
      },
    };
  }

  const formattedPrompt = formatHandoffPrompt({
    sourceSession,
    sourceTurnId,
    summary,
    prompt,
    scope,
  });

  // One handoff per source turn (idempotent clientItemId prevents agent loops/spam).
  const clientItemId = `handoff_${sourceSessionId}_${sourceTurnId}`.slice(0, 96);
  const turnBody = {
    prompt: formattedPrompt,
    clientItemId,
    ...(scope === 'readonly' ? { executionMode: EXECUTION_MODES.READONLY } : {}),
  };

  const dispatched = await submitInteractiveSessionTurn(store, chiefSession, member, turnBody);
  if (!dispatched || dispatched.status < 200 || dispatched.status >= 300) {
    return dispatched || { status: 502, jsonBody: { error: 'Failed to dispatch handoff to Chief.', code: 'CHIEF_DISPATCH_FAILED' } };
  }

  return {
    status: 202,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: true,
      chiefSessionId: dispatched.jsonBody?.session?.sessionId || chiefSession.sessionId,
      turnId: dispatched.jsonBody?.turnId || null,
      queued: Boolean(dispatched.jsonBody?.queued),
      scope,
      summary,
    },
  };
}

app.http('superMasterHandoff', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'super-master/handoff',
  handler: handleChiefHandoff,
});

module.exports = {
  handleChiefHandoff,
  formatHandoffPrompt,
  findPrimaryChiefSession,
};
