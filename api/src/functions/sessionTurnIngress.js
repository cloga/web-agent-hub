'use strict';

const { randomUUID } = require('node:crypto');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessSession,
  canMemberDispatchHost,
} = require('../lib/auth');
const { authorizeDeviceGatewaySessionAccess, clampDeviceGatewayExecutionMode, resolveDeviceGatewayArchivedPhase } = require('../lib/deviceGatewayAuth');
const { sanitizeVoiceprintAttestation, routingVoiceprint } = require('../lib/voiceprintAttestation');
const { prepareAdaptiveTurn, routeAdmittedTurn } = require('../lib/adaptiveModelEscalation');
const { voiceResponseForViewer } = require('../lib/sessionVoicePrivacy');
const { DIRECT_CHAT_REASONING_ADAPTERS, resolveSessionContextTier, resolveSessionModelPreference } = require('../lib/chatPreferences');
const { sanitizeClientMessageId, sanitizeRelayInlineAttachments, stripRelayInlineAttachmentData } = require('../lib/cloudAgentSanitizers');
const { prepareCoordinatorIngress, withAutomaticPhase } = require('../lib/coordinatorPhase');
const { LEAD_TRIAGE_ROLE } = require('../lib/leadTriage');
const { isPlainObject } = require('../lib/pageContext');
const { activeProjectForLead, canRequestProjectLeadLocalEdit, isProjectCoordinator } = require('../lib/projects');
const {
  EVENT_TYPES,
  EXECUTION_MODES,
  ROUTED_FOLLOWUP_ROLE,
  buildEnvelope,
  hostGroup,
  resolveDefaultExecutionMode,
  sanitizeId,
  sessionGroup,
} = require('../lib/protocol');
const { loadNodeAndHostMapsForSession } = require('../lib/roomParticipants');
const { getStore } = require('../lib/store');
const {
  sanitizeExternalSessionId,
  sanitizeTurnOptions,
} = require('../lib/storeShared');
const { isOrdinarySuperMaster } = require('../lib/superMaster');
const { VERIFIER_ROLE } = require('../lib/superMasterVerifier');
const { sendToGroup } = require('../lib/webPubSub');

function projectLocalEditForbidden() {
  return { status: 403, jsonBody: { error: 'Only the Project Owner can grant local execution for a Project Lead turn.' } };
}

async function handleRelayOnlyTurn({ session, sessionId, member, body, targetHostRecord, nodeMap }) {
  if (session.kind === 'room' || session.isSuperMaster) {
    return {
      status: 400,
      jsonBody: {
        error: 'Relay-only mode is only supported for direct sessions.',
        code: 'RELAY_ONLY_DIRECT_ONLY',
      },
    };
  }
  const dispatchPerm = canMemberDispatchHost(member, session.hostId, session, nodeMap);
  if (!dispatchPerm || !dispatchPerm.allowed) {
    return { status: 403, jsonBody: { error: dispatchPerm?.reason || 'Host not permitted.' } };
  }
  const validatedAttachments = sanitizeRelayInlineAttachments(body.attachments);
  if (validatedAttachments.error) {
    return validatedAttachments.error;
  }
  const inlineAttachments = validatedAttachments.attachments;
  if (String(body.deliveryMode || '').trim().toLowerCase() === 'queue') {
    const queue = require('./sessionQueue');
    return queue.handleRelayOnlyQueueCommand({
      store: getStore(),
      session,
      sessionId,
      member,
      method: 'POST',
      itemId: '',
      body,
      targetHostRecord,
      nodeMap,
    });
  }
  if (!body.prompt && inlineAttachments.length === 0) {
    return { status: 400, jsonBody: { error: 'Prompt or image attachment is required.' } };
  }

  const turnId = `t_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const messageId = `m_${turnId}`;
  const nowIso = new Date().toISOString();
  const resolvedModel = resolveSessionModelPreference({ session, host: targetHostRecord, bodyModel: body.model });
  const model = typeof resolvedModel.effectiveModel === 'string' ? resolvedModel.effectiveModel.trim().slice(0, 120) : '';
  const hostAdapterType = targetHostRecord?.adapterType || nodeMap.get(session.hostId)?.adapterType || session.agentType || '';
  const resolvedContextTier = resolveSessionContextTier({
    session,
    hostAdapterType,
    bodyContextTier: body.contextTier,
  });
  if (!resolvedContextTier.ok) {
    return {
      status: resolvedContextTier.status,
      jsonBody: { error: resolvedContextTier.error, code: resolvedContextTier.code },
    };
  }
  const contextTier = resolvedContextTier.contextTier;
  const turnOptions = sanitizeTurnOptions(body, { dispatch: true });
  const routing = routeAdmittedTurn({ body, member, session, host: targetHostRecord,
    supported: DIRECT_CHAT_REASONING_ADAPTERS.has(hostAdapterType) });
  const externalSessionId = sanitizeExternalSessionId(body.externalSessionId || session.dshSessionId || '');
  const deliveryMode = String(body.deliveryMode || '').trim().toLowerCase() === 'steer' ? 'steer' : 'normal';
  const rawExecMode = String(body.executionMode || '').trim().toLowerCase();
  const executionMode = Object.values(EXECUTION_MODES).includes(rawExecMode)
    ? rawExecMode
    : resolveDefaultExecutionMode(member.role);
  const sGroup = sessionGroup(sessionId);
  const memberPayload = {
    memberId: member.memberId,
    displayName: member.displayName || member.memberId,
    role: member.role,
    workspaceKey: member.workspaceKey || '',
  };

  const env = buildEnvelope(
    EVENT_TYPES.TURN_START,
    {
      prompt: body.prompt,
      ...(inlineAttachments.length > 0 ? { attachments: inlineAttachments } : {}),
      ...(model ? { model } : {}),
      ...(resolvedModel.useHostDefaultModel ? { useHostDefaultModel: true } : {}),
      ...(contextTier ? { contextTier } : {}),
      ...turnOptions,
      ...routing,
      ...(externalSessionId ? { externalSessionId, dshSessionId: externalSessionId } : {}),
      relayOnly: true,
      sessionGroup: sGroup,
      workspacePath: session.workspacePath || '',
      executionMode,
      deliveryMode,
      autoApprove: executionMode === EXECUTION_MODES.AUTOPILOT,
      reportFailureToHub: false,
      member: memberPayload,
    },
    {
      sessionId,
      turnId,
      hostId: session.hostId,
      sessionGroup: sGroup,
    },
  );

  const delivery = await sendToGroup({
    group: hostGroup(session.hostId),
    message: env,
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

  const clientMessageId = sanitizeClientMessageId(body.clientMessageId || body.optimisticId);
  return {
    status: 202,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      turnId,
      relayOnly: true,
      realtimeDispatched: true,
      ...(routing.escalationMeta ? { escalationMeta: routing.escalationMeta } : {}),
      message: {
        messageId,
        ...(clientMessageId ? { clientMessageId, optimisticId: clientMessageId } : {}),
        turnId,
        role: 'user',
        content: body.prompt,
        ...(inlineAttachments.length > 0 ? { attachments: stripRelayInlineAttachmentData(inlineAttachments) } : {}),
        createdAt: nowIso,
        relayOnly: true,
      },
    },
  };
}

async function handleSubmitTurn(request, { allowContentAlias = false } = {}) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) return { status: 400, jsonBody: { error: 'Missing sessionId' } };
  const store = getStore();
  let member = authenticateMemberRequest(request);
  const hostAuth = member ? null : await authenticateHostRequestAsync(request, store);
  if (!member && !hostAuth) return { status: 401, jsonBody: { error: 'Unauthorized' } };

  const session = await store.getSession(sessionId);
  if (!session || session.sessionRole === ROUTED_FOLLOWUP_ROLE) return { status: 404, jsonBody: { error: 'Session not found' } };
  if ([VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(session.sessionRole)) {
    return { status: 403, jsonBody: { error: 'Verifier sessions are readonly audit records. Inspect the bound work-order ledger instead.', code: 'VERIFIER_READONLY_ARCHIVE' } };
  }
  const { hostMap, nodeMap } = await loadNodeAndHostMapsForSession(store, session);
  const targetAgentNode = nodeMap.get(session.hostId) || null;
  const targetHostRecord = hostMap.get(session.hostId) || null;
  if (!hostAuth && !canMemberAccessSession(member, session, targetAgentNode, nodeMap)) {
    return { status: 403, jsonBody: { error: 'Host not permitted.' } };
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }
  if (!isPlainObject(body)) return { status: 400, jsonBody: { error: 'JSON body must be an object.' } };
  let deviceAuth = null;
  if (hostAuth) {
    deviceAuth = await authorizeDeviceGatewaySessionAccess(store, hostAuth, session, {
      nodeMap, preferredDeviceId: body.voiceprintAttestation?.deviceId,
    });
    if (!deviceAuth) {
      const archivedFollow = await resolveDeviceGatewayArchivedPhase(store, hostAuth, session, { nodeMap });
      if (archivedFollow) return archivedFollow;
      return { status: 403, jsonBody: { error: 'Host not permitted.' } };
    }
    member = deviceAuth.member;
  }
  if (allowContentAlias && Object.hasOwn(body, 'prompt') && Object.hasOwn(body, 'content') && body.prompt !== body.content) {
    return { status: 400, jsonBody: { error: 'Specify either prompt or content, not conflicting values.' } };
  }
  const prompt = allowContentAlias && !Object.hasOwn(body, 'prompt') ? body.content : body.prompt;
  body = { ...body, prompt: String(prompt || '').trim() };
  const voiceprintAttestation = sanitizeVoiceprintAttestation(body.voiceprintAttestation, deviceAuth);
  // Keep admission evidence for interactive Chief turns, without replacing their runner policy.
  body = prepareAdaptiveTurn(body, deviceAuth, routingVoiceprint(voiceprintAttestation, deviceAuth), session,
    { admissionOnly: isOrdinarySuperMaster(session) });
  if (deviceAuth) {
    body = { ...body, executionMode: clampDeviceGatewayExecutionMode(body.executionMode, deviceAuth.grant) };
  }

  const { isArchivedDirectPhase, archivedDirectPhaseResponse } = require('../lib/directPhase');
  if (isArchivedDirectPhase(session)) return archivedDirectPhaseResponse(session);

  const isRelayOnly = session.relayOnly === true
    || targetHostRecord?.capabilities?.relayOnly === true
    || targetAgentNode?.capabilities?.relayOnly === true;
  if (isRelayOnly) {
    return handleRelayOnlyTurn({ session, sessionId, member, body, targetHostRecord, nodeMap });
  }
  if (Array.isArray(body.attachments) && body.attachments.some((a) => a && typeof a === 'object' && (a.inline === true || a.dataBase64 !== undefined))) {
    return { status: 400, jsonBody: { error: 'Inline attachments are only allowed in Pure Relay mode.', code: 'INLINE_ATTACHMENTS_RELAY_ONLY' } };
  }

  const queue = require('./sessionQueue');
  if (hostAuth && body.deliveryMode === 'queue') {
    return { status: 403, jsonBody: { error: 'Device gateway cannot enqueue turns via queue mode.' } };
  }
  if (body.deliveryMode === 'queue') return queue.enqueueSessionTurn(request, body);
  if ((isOrdinarySuperMaster(session) || isProjectCoordinator(session)) && String(body.deliveryMode || '').toLowerCase() === 'steer') {
    return queue.enqueueSessionTurn(request, {
      ...body,
      clientItemId: body.clientItemId ?? randomUUID(),
      replyTo: body.replyToMessageId ? { ...(isPlainObject(body.replyTo) ? body.replyTo : {}), messageId: body.replyToMessageId } : null,
    }, { steer: true });
  }
  const phase = body.prompt || body.attachments?.length
    ? await prepareCoordinatorIngress(store, session, member, nodeMap, hostMap, body.clientItemId) : null;
  if (phase?.status === 409) return phase;
  const target = phase?.session || session;
  if (body.allowLocalEditOnce === true && (hostAuth || !canRequestProjectLeadLocalEdit(target, member))) return projectLocalEditForbidden();
  if (isProjectCoordinator(target) && !await activeProjectForLead(store, target)) {
    return { status: 409, jsonBody: { error: 'Open the current Project Lead chat before sending.', code: 'PROJECT_SESSION_UNAVAILABLE' } };
  }
  const response = target.isSuperMaster
    ? await queue.submitInteractiveSessionTurn(store, target, member, body)
    : await queue.submitSessionTurn(store, target.sessionId, member, body, { voiceprintAttestation });
  return voiceResponseForViewer(hostAuth ? null : member, withAutomaticPhase(response, phase));
}

module.exports = { handleSubmitTurn, projectLocalEditForbidden };
