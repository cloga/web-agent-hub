'use strict';

const { randomUUID } = require('node:crypto');
const {
  EVENT_TYPES,
  EXECUTION_MODES,
  resolveDefaultExecutionMode,
  buildEnvelope,
  hostGroup,
  sessionGroup,
  sanitizeId,
} = require('./protocol');
const { sendToUser } = require('./webPubSub');
const { canMemberDispatchHost } = require('./auth');
const { DIRECT_CHAT_REASONING_ADAPTERS, resolveSessionModelPreference, resolveSessionContextTier } = require('./chatPreferences');
const { sanitizeRelayInlineAttachments } = require('./cloudAgentSanitizers');
const { sanitizeExternalSessionId, sanitizeTurnOptions } = require('./storeShared');
const { routeAdmittedTurn } = require('./adaptiveModelEscalation');

function sanitizeRelayReplyTo(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const messageId = typeof raw.messageId === 'string' ? raw.messageId.trim().slice(0, 128) : '';
  const role = typeof raw.role === 'string' ? raw.role.trim().slice(0, 32) : '';
  const senderName = typeof raw.senderName === 'string' ? raw.senderName.trim().slice(0, 80) : '';
  const excerpt = typeof raw.excerpt === 'string' ? raw.excerpt.trim().slice(0, 300) : '';
  if (!messageId && !excerpt) return null;
  return {
    ...(messageId ? { messageId } : {}),
    ...(role ? { role } : {}),
    ...(senderName ? { senderName } : {}),
    ...(excerpt ? { excerpt } : {}),
  };
}

async function handleRelayOnlyQueueCommand({
  store,
  session,
  sessionId,
  member,
  method,
  itemId = '',
  body = null,
  targetHostRecord = null,
  nodeMap = null,
  resyncRequestId = '',
}) {
  if (session.kind === 'room' || session.isSuperMaster) {
    return {
      status: 400,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        error: 'Relay-only mode is only supported for direct sessions.',
        code: 'RELAY_ONLY_DIRECT_ONLY',
      },
    };
  }
  const resolvedNodeMap = nodeMap || new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
  const hostRecord = targetHostRecord || await store.getHost(session.hostId).catch(() => null);
  const sGroup = sessionGroup(sessionId);

  if (method === 'GET' || method === 'RECOVER') {
    const cleanResyncId = typeof resyncRequestId === 'string' ? resyncRequestId.trim().slice(0, 128) : '';
    await sendToUser({
      userId: hostGroup(session.hostId),
      message: buildEnvelope(
        EVENT_TYPES.SESSION_QUEUE_COMMAND,
        { operation: 'GET', relayOnly: true, sessionGroup: sGroup, ...(cleanResyncId ? { resyncRequestId: cleanResyncId } : {}) },
        { sessionId, hostId: session.hostId, sessionGroup: sGroup },
      ),
    }).catch(() => {});
    if (method === 'RECOVER') {
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: { ok: true, action: String(body?.action || ''), relayOnly: true },
      };
    }
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        sessionId,
        queuedTurns: [],
        queueVersion: -1,
        queueEditLock: null,
        queuePaused: null,
        relayOnly: true,
      },
    };
  }

  const dispatchPerm = canMemberDispatchHost(member, session.hostId, session, resolvedNodeMap);
  if (!dispatchPerm || !dispatchPerm.allowed) {
    return {
      status: 403,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { error: dispatchPerm?.reason || 'Host not permitted.' },
    };
  }

  const hostCaps = hostRecord?.capabilities || resolvedNodeMap.get(session.hostId)?.capabilities || null;
  if (hostCaps && hostCaps.allowQueue === false) {
    return {
      status: 400,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        error: 'Turn queuing is disabled by this host.',
        code: 'HOST_QUEUE_DISABLED',
      },
    };
  }

  const payload = body && typeof body === 'object' ? body : {};
  const memberPayload = {
    memberId: member.memberId,
    displayName: member.displayName || member.memberId,
    role: member.role,
    workspaceKey: member.workspaceKey || '',
  };

  let commandPayload;
  let turnId = '';
  let generatedItemId = itemId;

  if (method === 'POST') {
    const validatedAttachments = sanitizeRelayInlineAttachments(payload.attachments);
    if (validatedAttachments.error) {
      return {
        ...validatedAttachments.error,
        headers: { 'Cache-Control': 'no-store' },
      };
    }
    const inlineAttachments = validatedAttachments.attachments;
    const prompt = String(payload.prompt || '').trim();
    if (!prompt && inlineAttachments.length === 0) {
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: { error: 'Prompt or image attachment is required.' },
      };
    }
    const clientItemId = typeof payload.clientItemId === 'string' ? payload.clientItemId.trim().slice(0, 128) : '';
    generatedItemId = `q_${Date.now()}_${randomUUID().slice(0, 8)}`;
    turnId = `t_${generatedItemId}`;
    const resolvedModel = resolveSessionModelPreference({ session, host: hostRecord, bodyModel: payload.model });
    const model = typeof resolvedModel.effectiveModel === 'string' ? resolvedModel.effectiveModel.trim().slice(0, 120) : '';
    const turnOptions = sanitizeTurnOptions(payload, { dispatch: true });
    const externalSessionId = sanitizeExternalSessionId(payload.externalSessionId || session.dshSessionId || '');
    const rawExecMode = String(payload.executionMode || '').trim().toLowerCase();
    const executionMode = Object.values(EXECUTION_MODES).includes(rawExecMode)
      ? rawExecMode
      : resolveDefaultExecutionMode(member.role);
    const replyTo = sanitizeRelayReplyTo(payload.replyTo);
    const reasoningEffort = typeof payload.reasoningEffort === 'string' ? payload.reasoningEffort.trim().slice(0, 32) : '';
    const hostAdapterType = hostRecord?.adapterType || resolvedNodeMap.get(session.hostId)?.adapterType || session.agentType || '';
    const resolvedContextTier = resolveSessionContextTier({
      session,
      hostAdapterType,
      bodyContextTier: payload.contextTier,
    });
    if (!resolvedContextTier.ok) {
      return {
        status: resolvedContextTier.status,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: {
          error: resolvedContextTier.error,
          code: resolvedContextTier.code,
        },
      };
    }
    const contextTier = resolvedContextTier.contextTier;
    commandPayload = {
      operation: 'POST',
      itemId: generatedItemId,
      turnId,
      ...(clientItemId ? { clientItemId } : {}),
      prompt,
      ...(inlineAttachments.length > 0 ? { attachments: inlineAttachments } : {}),
      ...(model ? { model } : {}),
      ...(resolvedModel.useHostDefaultModel ? { useHostDefaultModel: true } : {}),
      ...turnOptions,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...routeAdmittedTurn({ body: payload, session, member, host: hostRecord,
        supported: DIRECT_CHAT_REASONING_ADAPTERS.has(hostAdapterType) }),
      ...(contextTier ? { contextTier } : {}),
      ...(externalSessionId ? { externalSessionId, dshSessionId: externalSessionId } : {}),
      ...(replyTo ? { replyTo } : {}),
      workspacePath: session.workspacePath || '',
      executionMode,
      autoApprove: executionMode === EXECUTION_MODES.AUTOPILOT,
      member: memberPayload,
      sessionGroup: sGroup,
      relayOnly: true,
    };
  } else if (method === 'PATCH') {
    const prompt = typeof payload.prompt === 'string' ? payload.prompt : undefined;
    const targetIndex = Number.isInteger(payload.targetIndex) ? payload.targetIndex : undefined;
    const order = Array.isArray(payload.order) ? payload.order.map((id) => sanitizeId(id)).filter(Boolean).slice(0, 100) : undefined;
    const editLock = typeof payload.editLock === 'string' && ['acquire', 'refresh', 'release'].includes(payload.editLock)
      ? payload.editLock
      : undefined;
    const lockToken = typeof payload.lockToken === 'string' ? payload.lockToken.trim().slice(0, 128) : undefined;
    const queueCollapsed = typeof payload.queueCollapsed === 'boolean' ? payload.queueCollapsed : undefined;
    commandPayload = {
      operation: 'PATCH',
      ...(itemId ? { itemId } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(targetIndex !== undefined ? { targetIndex } : {}),
      ...(order !== undefined ? { order } : {}),
      ...(editLock ? { editLock } : {}),
      ...(lockToken ? { lockToken } : {}),
      ...(queueCollapsed !== undefined ? { queueCollapsed } : {}),
      sessionGroup: sGroup,
      relayOnly: true,
    };
  } else if (method === 'DELETE') {
    const lockToken = typeof payload.lockToken === 'string' ? payload.lockToken.trim().slice(0, 128) : undefined;
    commandPayload = {
      operation: 'DELETE',
      ...(itemId ? { itemId } : {}),
      ...(lockToken ? { lockToken } : {}),
      sessionGroup: sGroup,
      relayOnly: true,
    };
  } else if (method === 'STEER') {
    if (!itemId) {
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: { error: 'Missing itemId.' },
      };
    }
    commandPayload = {
      operation: 'STEER',
      itemId,
      member: memberPayload,
      sessionGroup: sGroup,
      relayOnly: true,
    };
  } else {
    return {
      status: 405,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { error: 'Unsupported queue operation.' },
    };
  }

  const delivery = await sendToUser({
    userId: hostGroup(session.hostId),
    message: buildEnvelope(
      EVENT_TYPES.SESSION_QUEUE_COMMAND,
      commandPayload,
      {
        sessionId,
        ...(turnId ? { turnId } : {}),
        hostId: session.hostId,
        sessionGroup: sGroup,
      },
    ),
  }).catch(() => ({ sent: false, reason: 'dispatch_exception' }));

  if (!delivery || !delivery.sent) {
    return {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        error: 'Relay host is offline or realtime transport unavailable.',
        code: 'RELAY_HOST_UNAVAILABLE',
      },
    };
  }

  if (method === 'POST') {
    return {
      status: 202,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        queued: true,
        relayOnly: true,
        realtimeDispatched: true,
        sessionId,
        itemId: generatedItemId,
        turnId,
      },
    };
  }

  return {
    status: 202,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: true,
      relayOnly: true,
      realtimeDispatched: true,
      sessionId,
      ...(itemId ? { itemId } : {}),
    },
  };
}

module.exports = { handleRelayOnlyQueueCommand };
