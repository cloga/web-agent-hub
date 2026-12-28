'use strict';

const { app } = require('@azure/functions');
const { authenticateHostRequestAsync, findMemberById } = require('../lib/auth');
const { sanitizeId } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { isInteractiveSuperMasterSession } = require('../lib/superMaster');
const { submitInteractiveSessionTurn } = require('./sessionQueue');

const MAX_SUMMARY_CHARS = 200;
const MAX_PROMPT_CHARS = 8000;
const MAX_STORED_HANDOFF_RECEIPTS = 30;
const MAX_REPLY_CHARS = 16000;
const HANDOFF_MESSAGE_SCAN_LIMIT = 100;

function resolveQueuedHandoffTurn(chiefSession, memberId, clientItemId) {
  if (!chiefSession || !clientItemId) return { turnId: null, queueItemId: null };
  const receipt = (chiefSession.queueReceipts || []).find(
    (r) => r && r.memberId === memberId && r.clientItemId === clientItemId && r.itemId,
  );
  if (receipt) {
    return { turnId: `t_${receipt.itemId}`, queueItemId: receipt.itemId };
  }
  const queuedItem = (chiefSession.queuedTurns || []).find(
    (q) => q && q.clientItemId === clientItemId && q.id,
  );
  if (queuedItem) {
    return { turnId: `t_${queuedItem.id}`, queueItemId: queuedItem.id };
  }
  return { turnId: null, queueItemId: null };
}

function appendHandoffReceipt(existing, entry) {
  const list = Array.isArray(existing) ? existing.filter((r) => r && typeof r === 'object') : [];
  let preservedScope = null;
  const filtered = list.filter((r) => {
    const matchesTurn = entry.handoffTurnId && r.handoffTurnId === entry.handoffTurnId;
    const matchesClient = entry.clientItemId && r.clientItemId === entry.clientItemId;
    if (matchesTurn || matchesClient) {
      if (r.scope === 'action' || (!preservedScope && r.scope)) {
        preservedScope = r.scope;
      }
      return false;
    }
    return true;
  });
  filtered.push(preservedScope ? { ...entry, scope: preservedScope } : entry);
  return filtered.slice(-MAX_STORED_HANDOFF_RECEIPTS);
}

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
    .filter((s) => s && s.memberId === memberId && isInteractiveSuperMasterSession(s))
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

  // One handoff per (source turn, scope) — isolating scope prevents a readonly replay from colliding with an action receipt.
  const clientItemId = `handoff_${sourceSessionId}_${sourceTurnId}_${scope}`.slice(0, 96);
  const turnBody = {
    prompt: formattedPrompt,
    clientItemId,
    ...(scope === 'readonly' ? { executionMode: 'readonly' } : {}),
  };

  const dispatched = await submitInteractiveSessionTurn(store, chiefSession, member, turnBody);
  if (!dispatched || dispatched.status < 200 || dispatched.status >= 300) {
    return dispatched || { status: 502, jsonBody: { error: 'Failed to dispatch handoff to Chief.', code: 'CHIEF_DISPATCH_FAILED' } };
  }

  const targetChiefSessionId = dispatched.jsonBody?.session?.sessionId || chiefSession.sessionId;
  const queued = Boolean(dispatched.jsonBody?.queued);
  let resolvedTurnId = sanitizeId(dispatched.jsonBody?.turnId) || null;
  let queueItemId = null;
  if (!resolvedTurnId) {
    const latestChief = await store.getSession(targetChiefSessionId);
    const resolved = resolveQueuedHandoffTurn(latestChief, member.memberId, clientItemId);
    resolvedTurnId = sanitizeId(resolved.turnId) || null;
    queueItemId = resolved.queueItemId || null;
  }

  if (resolvedTurnId || clientItemId) {
    const receipt = {
      handoffTurnId: resolvedTurnId,
      queueItemId,
      clientItemId,
      chiefSessionId: targetChiefSessionId,
      scope,
      summary,
      sourceTurnId,
      createdAt: new Date().toISOString(),
    };
    if (typeof store.mutateSession === 'function') {
      await store.mutateSession(sourceSessionId, (latest) => ({
        patch: { chiefHandoffs: appendHandoffReceipt(latest.chiefHandoffs, receipt) },
      }));
    } else {
      await store.updateSession(sourceSessionId, {
        chiefHandoffs: appendHandoffReceipt(sourceSession.chiefHandoffs, receipt),
      });
    }
  }

  return {
    status: 202,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: true,
      chiefSessionId: targetChiefSessionId,
      turnId: resolvedTurnId,
      queued,
      scope,
      summary,
    },
  };
}

function getQueryParam(request, name) {
  if (request?.query && typeof request.query.get === 'function') {
    return request.query.get(name);
  }
  if (request?.query && typeof request.query === 'object') {
    return request.query[name];
  }
  if (request?.url) {
    try {
      return new URL(request.url, 'http://localhost').searchParams.get(name);
    } catch {
      return null;
    }
  }
  return null;
}

async function handleChiefHandoffReadback(request) {
  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { status: 401, jsonBody: { error: 'Invalid host token.', code: 'UNAUTHORIZED' } };
  }

  const turnId = sanitizeId(request?.params?.turnId);
  const sourceSessionId = sanitizeId(getQueryParam(request, 'sourceSessionId'));
  if (!turnId || !sourceSessionId) {
    return {
      status: 400,
      jsonBody: { error: 'turnId and sourceSessionId are required.', code: 'INVALID_PARAMS' },
    };
  }

  const sourceSession = await store.getSession(sourceSessionId);
  if (!sourceSession || sourceSession.hostId !== hostAuth.hostId) {
    return {
      status: 403,
      jsonBody: { error: 'Source session does not belong to this host.', code: 'SOURCE_SESSION_FORBIDDEN' },
    };
  }
  if (
    sourceSession.isSuperMaster
    || sourceSession.kind === 'room'
    || sourceSession.workOrderId
    || Boolean(sourceSession.sessionRole)
  ) {
    return {
      status: 403,
      jsonBody: { error: 'Handoff readback is only allowed from ordinary direct sessions.', code: 'HANDOFF_SOURCE_NOT_ALLOWED' },
    };
  }

  const receipts = Array.isArray(sourceSession.chiefHandoffs) ? sourceSession.chiefHandoffs : [];
  const receipt = receipts.find((r) => r && r.handoffTurnId === turnId);
  if (!receipt) {
    return {
      status: 404,
      jsonBody: { error: 'Handoff turn not found for this source session.', code: 'HANDOFF_NOT_FOUND' },
    };
  }
  if (receipt.scope !== 'readonly' && receipt.scope !== 'action') {
    return {
      status: 403,
      jsonBody: { error: 'Readback is only permitted for readonly or approved action Chief handoffs.', code: 'HANDOFF_READBACK_FORBIDDEN' },
    };
  }
  const receiptScope = receipt.scope;

  const chiefSession = await store.getSession(receipt.chiefSessionId);
  if (!chiefSession || chiefSession.memberId !== sourceSession.memberId || !isInteractiveSuperMasterSession(chiefSession)) {
    return {
      status: 404,
      jsonBody: { error: 'Chief session is no longer accessible.', code: 'CHIEF_SESSION_NOT_FOUND' },
    };
  }

  const messages = await store.listMessages(chiefSession.sessionId, HANDOFF_MESSAGE_SCAN_LIMIT);
  const assistantMessages = (messages || []).filter(
    (m) => m && m.turnId === turnId && (m.role === 'assistant' || m.role === 'system'),
  );
  const replyMsg = assistantMessages.length > 0 ? assistantMessages[assistantMessages.length - 1] : null;

  if (replyMsg) {
    const rawContent = String(replyMsg.content || '');
    const replyTruncated = rawContent.length > MAX_REPLY_CHARS;
    const reply = replyTruncated ? rawContent.slice(0, MAX_REPLY_CHARS) : rawContent;
    const msgStatus = String(replyMsg.status || '').toLowerCase();
    const status = msgStatus === 'cancelled'
      ? 'cancelled'
      : (msgStatus === 'error' || msgStatus === 'failed' || replyMsg.role === 'system' ? 'failed' : 'completed');
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        ok: true,
        status,
        turnId,
        chiefSessionId: chiefSession.sessionId,
        scope: receiptScope,
        summary: receipt.summary,
        reply,
        replyTruncated,
        messageId: replyMsg.messageId || null,
        createdAt: receipt.createdAt || null,
        completedAt: replyMsg.createdAt || null,
      },
    };
  }

  const isQueued = Array.isArray(chiefSession.queuedTurns) && chiefSession.queuedTurns.some(
    (q) => q && (`t_${q.id}` === turnId || (receipt.queueItemId && q.id === receipt.queueItemId)),
  );
  if (isQueued) {
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        ok: true,
        status: 'queued',
        turnId,
        chiefSessionId: chiefSession.sessionId,
        scope: receiptScope,
        summary: receipt.summary,
        reply: null,
        replyTruncated: false,
        createdAt: receipt.createdAt || null,
      },
    };
  }

  const pendingTurn = chiefSession.hostId
    ? await store.getPendingTurn(chiefSession.hostId, turnId).catch(() => null)
    : null;
  const isRunning = Boolean(chiefSession.queueActiveTurns?.[turnId])
    || chiefSession.activeTurnId === turnId
    || Boolean(pendingTurn);
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: true,
      status: isRunning ? 'running' : 'pending',
      turnId,
      chiefSessionId: chiefSession.sessionId,
      scope: receiptScope,
      summary: receipt.summary,
      reply: null,
      replyTruncated: false,
      createdAt: receipt.createdAt || null,
    },
  };
}

app.http('superMasterHandoff', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'super-master/handoff',
  handler: handleChiefHandoff,
});

app.http('superMasterHandoffReadback', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'super-master/handoff/{turnId}',
  handler: handleChiefHandoffReadback,
});

module.exports = {
  handleChiefHandoff,
  handleChiefHandoffReadback,
  formatHandoffPrompt,
  findPrimaryChiefSession,
};
