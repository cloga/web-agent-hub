'use strict';

const { app } = require('@azure/functions');
const { authenticateHostRequestAsync, findMemberById } = require('../lib/auth');
const { sanitizeId } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { spillA2aTextPayload, buildA2aPayloadMeta } = require('../lib/a2aPayload');
const { isInteractiveSuperMasterSession } = require('../lib/superMaster');
const { consumeSourceCallback } = require('../lib/callbackReceipts');
const { createDispatchSessionLinkResolver, withDispatchSessionLinks } = require('../lib/dispatchSessionLinks');
const {
  MAX_SUMMARY_CHARS,
  MAX_PROMPT_CHARS,
  formatHandoffPrompt,
  findPrimaryChiefSession,
  dispatchChiefHandoffToChief,
  createDeferredChiefHandoffApproval,
  latestChiefReply,
  recentHandoff,
  isChiefHandoffPolicyAllowed,
} = require('../lib/chiefHandoffApproval');
const { classifyChiefHandoffSensitivity, VOICE_LOW_RISK_MODE } = require('../lib/chiefHandoffPolicy');
const { DEV_INTAKE, voiceSource, authorizeVoiceHandoff } = require('../lib/voiceChiefHandoff');

const MAX_REPLY_CHARS = 16000;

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
  if (body.actionCategory !== undefined && (scope !== 'action' || body.actionCategory !== DEV_INTAKE)) {
    return { status: 400, jsonBody: { error: 'Invalid actionCategory for this scope.', code: 'INVALID_ACTION_CATEGORY' } };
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

  const member = findMemberById(sourceSession.memberId);
  if (!member) {
    return { status: 403, jsonBody: { error: 'Source session member is no longer active.', code: 'MEMBER_NOT_FOUND' } };
  }

  const voice = await voiceSource(store, sourceSession, sourceTurnId);
  const isVoice = Boolean(voice);
  if (body.actionCategory === DEV_INTAKE && !isVoice) {
    return { status: 400, jsonBody: { error: '纯研发需求声纹直转仅适用于语音会话。', code: 'INVALID_ACTION_CATEGORY' } };
  }
  const sensitivity = classifyChiefHandoffSensitivity({
    summary,
    prompt,
    sourceSession,
    isVoice,
    scope,
    member,
    env: process.env,
  });
  const directAction = !isVoice && scope === 'action' && body.userApproved !== true && body.deferApproval !== true;
  const autoApproved = directAction && sensitivity.autoApproveEligible && isChiefHandoffPolicyAllowed(member)
    && typeof body.summary === 'string' && body.summary.trim() === summary
    && typeof body.prompt === 'string' && body.prompt.trim() === prompt;
  if (directAction && !autoApproved) {
    return {
      status: 403,
      jsonBody: {
        error: 'Action handoffs to Chief require explicit user approval.',
        code: 'HANDOFF_APPROVAL_REQUIRED',
        decisionExplanation: sensitivity.highPrivacy ? '涉及隐私，须由用户确认转交。'
          : sensitivity.highRisk ? '涉及高风险操作，须由用户确认转交。' : '未启用或不符合 Owner 低风险自动放行条件，须由用户确认转交。',
      },
    };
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

  const voiceprintAudit = isVoice && isChiefHandoffPolicyAllowed(member)
    ? await authorizeVoiceHandoff(store, { sourceSession, sourceTurnId, voice, body, scope, summary, prompt, sensitivity })
    : null;
  const voiceAuto = voiceprintAudit?.authMode === (scope === 'action' ? VOICE_LOW_RISK_MODE : 'voiceprint_owner_auto');
  if (voiceAuto && scope === 'action') {
    const prior = await recentHandoff(store, { sourceSession, sourceTurnId, scope, summary, prompt });
    if (prior) return prior;
  }
  const deferApproval = isVoice ? !voiceAuto : scope === 'action' && body.deferApproval === true && body.userApproved !== true;
  if (deferApproval) {
    return createDeferredChiefHandoffApproval(store, {
      hostAuth,
      sourceSession,
      sourceSessionId,
      sourceTurnId,
      chiefSession,
      member,
      summary,
      prompt,
      scope,
      voiceprintAudit,
      privacyGated: sensitivity.voicePrivacyGateRequired,
      isVoice,
    });
  }

  const asyncCallback = body?.asyncCallback === true;
  const dispatched = await dispatchChiefHandoffToChief(store, {
    sourceSession,
    sourceSessionId,
    sourceTurnId,
    chiefSession,
    member,
    summary,
    prompt,
    scope,
    isVoice,
    asyncCallback,
    voiceprintAudit,
    autoApproved,
  });
  if (!dispatched.ok) {
    return dispatched.response;
  }

  return {
    status: 202,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: true,
      chiefSessionId: dispatched.chiefSessionId,
      turnId: dispatched.turnId,
      queued: dispatched.queued,
      scope,
      summary: voiceprintAudit?.summary || summary,
      ...(autoApproved ? { autoApproved: true, decisionExplanation: 'Owner 低风险自动放行，已转交 Chief。' } : {}),
      ...(voiceprintAudit ? {
        authMode: voiceprintAudit.authMode, decisionExplanation: voiceprintAudit.decisionExplanation,
        status: dispatched.queued ? 'queued' : 'dispatched',
      } : {}),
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

  const replyMsg = await latestChiefReply(store, chiefSession.sessionId, turnId);

  if (replyMsg) {
    const rawContent = String(replyMsg.content || '');
    const spilled = await spillA2aTextPayload(store, {
      scopeSessionId: sourceSessionId,
      text: rawContent,
      inlineMaxChars: MAX_REPLY_CHARS,
      inlineMaxBytes: MAX_REPLY_CHARS * 4,
      kind: 'a2a_chief_handoff',
      filename: `${turnId}.txt`,
      createdBy: chiefSession.sessionId,
    });
    const replyTruncated = spilled.truncated;
    const reply = spilled.text;
    const msgStatus = String(replyMsg.status || '').toLowerCase();
    const status = msgStatus === 'cancelled'
      ? 'cancelled'
      : (msgStatus === 'error' || msgStatus === 'failed' || replyMsg.role === 'system' ? 'failed' : 'completed');
    const resolver = createDispatchSessionLinkResolver(store, findMemberById(sourceSession.memberId), { hostId: hostAuth.hostId });
    const links = await withDispatchSessionLinks({}, () => resolver.forHandoff(sourceSession, receipt));
    await consumeSourceCallback(store, sourceSessionId, 'chief', turnId);
    await store.mutateSession(chiefSession.sessionId, (latest) => {
      if (latest.chiefHandoffCallbacks?.[turnId]?.sourceSessionId !== sourceSessionId) return { abort: true };
      const next = { ...latest.chiefHandoffCallbacks };
      delete next[turnId];
      return { patch: { chiefHandoffCallbacks: next } };
    }, { preserveUpdatedAt: true });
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
        ...buildA2aPayloadMeta(spilled),
        ...links,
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
