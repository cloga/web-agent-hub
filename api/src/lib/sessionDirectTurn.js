'use strict';

const crypto = require('node:crypto');
const { isHostOnline } = require('./hostCapacity');
const {
  canRequestProjectLeadLocalEdit,
  getProjectLeadLocalEditPolicy,
  isInteractiveProjectLead,
  isProjectCoordinator,
  prepareProjectCoordinatorTurn,
} = require('./projects');
const {
  compactProjectLead,
  projectHandoverContext,
  projectLeadRunnerPayload,
} = require('./projectCoordinator');
const { coordinatorContextSwitchReason } = require('./coordinatorContext');
const { sanitizeTurnOptions } = require('./cloudAgentSanitizers');
const { routeAdmittedTurn } = require('./adaptiveModelEscalation');
const { resolveHostDefaultModel } = require('./modelPolicy');
const { admissionPolicy, queuedEscalation } = require('./turnEscalationPolicy');
const { resolveInteractiveTurnPolicy } = require('./interactiveTurnPolicy');
const { canUsePhoneTools } = require('./devicePhoneAccess');
const { DIRECT_CHAT_REASONING_ADAPTERS, resolveSessionModelPreference, resolveDirectChatReasoning, resolveSessionContextTier } = require('./chatPreferences');
const { buildPromptWithPageContext } = require('./pageContext');
const { canMemberAccessSession } = require('./auth');
const { EVENT_TYPES, buildEnvelope, sanitizeId, sessionGroup } = require('./protocol');
const { superMasterRunnerPayload, isInteractiveSuperMasterSession } = require('./superMaster');
const {
  failoverSuperMasterHost,
  compactSuperMaster,
  prepareSuperMasterHandover,
  recordSuperMasterDelivery,
} = require('./superMasterSessions');
const { SUPER_MASTER_REASONING_EFFORTS } = require('./superMasterReasoning');
const { VERIFIER_ROLE } = require('./superMasterVerifier');
const { selectPhaseHandover } = require('./superMasterHandover');
const { resolveReplyToContext, buildPromptWithReplyQuote } = require('./sessionMessageHelpers');

function preparationConflict() {
  const { QueueError } = require('./sessionQueue');
  return new QueueError(409, 'Preparation was cancelled or replaced; command was not dispatched.');
}

function createDirectTurnSubmitter({ submitTurnForMember }) {
  return async function submitDirectTurn({
    store, session, member, hostMap, nodeMap, body, prompt, attachments, pageContext,
    executionMode, deliveryMode, memberPayload, options, messageIdentity, dispatchPreparedTurn,
  }) {
    if (!session.isSuperMaster && !isProjectCoordinator(session) && (session.archivedAt || session.rolloverTargetId)) {
      return {
        status: 409,
        jsonBody: {
          error: '该单聊阶段已归档，请在新阶段继续对话。',
          code: 'DIRECT_PHASE_ARCHIVED',
          nextSessionId: session.nextSessionId || session.rolloverTargetId || '',
        },
      };
    }
    const sessionId = session.sessionId;
    const isProjectLeadTurn = isInteractiveProjectLead(session);
    const usesRunnerLedger = session.isSuperMaster || isProjectLeadTurn;
    const inputOutboxId = usesRunnerLedger && session.queueDispatch?.turnId === options.turnId
      ? session.queueDispatch?.inputOutboxId : null;
    let history = usesRunnerLedger ? (await store.listMessagePage(sessionId, { limit: 80 })).messages : [];
    const inputMessageId = options.nativeReplayMessageId || (inputOutboxId ? messageIdentity.messageId : options.preparedUserMessage?.messageId);
    if (inputMessageId) history = history.filter((m) => m.messageId !== inputMessageId);
    let compactNotice = null;
    if (session.isSuperMaster && session.sessionRole !== VERIFIER_ROLE) {
      const compacted = await compactSuperMaster(store, session, member, nodeMap, hostMap, {
        automatic: true, preparationOwner: options.preparationOwner || '', messages: history, inputOutboxId,
      });
      if (!compacted) throw preparationConflict();
      session = compacted.session;
      compactNotice = compacted.message;
      if (compactNotice) history = [...history, compactNotice];
    } else if (isProjectLeadTurn) {
      const host = hostMap.get(session.hostId);
      const reason = coordinatorContextSwitchReason(session, history, host);
      if (reason) {
        try {
          const checkpoint = await compactProjectLead(store, session, host, {
            reason, preparationOwner: options.preparationOwner, excludeMessageId: inputMessageId,
          });
          session = checkpoint.session;
          compactNotice = checkpoint.message;
        } catch (error) {
          if (error.code !== 'PROJECT_COORDINATOR_BUSY') throw error;
        }
      }
    }
    const ownSlot = inputOutboxId && session.superMasterActiveTurns?.[options.turnId]?.sourceMessageId === inputMessageId
      ? options.turnId : null;
    if (session.isSuperMaster && Object.keys(session.superMasterActiveTurns || {}).filter((id) => id !== ownSlot).length >= 20) {
      return { status: 409, jsonBody: { error: '待处理指令较多，请等待当前轮次或切换宿主后重试。', code: 'SUPER_MASTER_QUEUE_FULL' } };
    }
    const turnId = options.turnId || `t_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const host = hostMap.get(session.hostId);
    const continuation = await queuedEscalation(store, session, turnId, member, host, deliveryMode);
    if (continuation?.denied) {
      return { status: 403, jsonBody: { error: 'Model escalation is no longer authorized for this turn.' } };
    }
    const rawReplyToMessageId = sanitizeId(body.replyToMessageId);
    let replyCtx = rawReplyToMessageId
      ? await resolveReplyToContext(store, sessionId, rawReplyToMessageId)
      : null;
    if (rawReplyToMessageId && !replyCtx && usesRunnerLedger && session.previousSessionId) {
      const previous = await store.getSession(session.previousSessionId);
      if (previous?.automaticRolloverReason && previous.nextSessionId === sessionId && previous.memberId === member.memberId
        && canMemberAccessSession(member, previous, nodeMap.get(previous.hostId) || null, nodeMap)) {
        replyCtx = await resolveReplyToContext(store, previous.sessionId, rawReplyToMessageId);
      }
    }
    const replyToMessageId = replyCtx ? replyCtx.messageId : '';
    const { project, effectivePrompt, projectSender, projectTurnFields } = await prepareProjectCoordinatorTurn(
      store, session, member, continuation?.prompt || buildPromptWithReplyQuote(prompt, replyCtx));
    const canEdit = project && canRequestProjectLeadLocalEdit(session, member);
    const projectDefault = getProjectLeadLocalEditPolicy(canEdit ? project : null);
    const localEditOverride = canEdit && projectDefault === 'orchestrate_only' && body.allowLocalEditOnce === true
      && !options.nativeReplayMessageId ? 'turn_once' : '';
    const projectLeadLocalEditPolicy = localEditOverride ? 'allow_local_edit' : projectDefault;
    // A local-edit turn must start with its own tools, not inherit the running turn's tools via Steer.
    if (isProjectLeadTurn && projectLeadLocalEditPolicy === 'allow_local_edit' && deliveryMode === 'steer') deliveryMode = 'normal';
    const replaySource = options.nativeReplayMessageId && await store.getMessage(sessionId, options.nativeReplayMessageId);
    if (options.nativeReplayMessageId && (!(isInteractiveSuperMasterSession(session) || isProjectLeadTurn)
      || replaySource?.role !== 'user' || replaySource.hidden)) {
      return { status: 409, jsonBody: { error: '原始消息不可用，无法安全重放。' } };
    }
    const isSuperMasterTurn = Boolean(session.isSuperMaster);
    // A readonly handoff restricts orchestration too, unlike the local-edit policy of a normal Chief turn.
    const chiefReadonly = isSuperMasterTurn && (body.chiefReadonly === true || replaySource?.chiefReadonly === true
      || options.preparedUserMessage?.chiefReadonly === true);
    if (chiefReadonly && executionMode !== 'no_tools') executionMode = 'readonly';
    const model = resolveSessionModelPreference({ session, host, bodyModel: continuation?.routing.model ?? body.model });
    const superMasterOrchestrateOnly = isSuperMasterTurn && options.superMasterOrchestrateOnly === true;
    const { isInteractiveHumanSession } = require('./sessionQueue');
    const isDirectChatTurn = !usesRunnerLedger && session.kind !== 'room' && !session.dshSessionId && isInteractiveHumanSession(session);
    let directChatReasoningEffort = '';
    const rawEffort = usesRunnerLedger ? String(body.reasoningEffort ?? '').trim().toLowerCase() : '';
    const rawSuperMasterTurnReasoningOverride = isProjectLeadTurn && rawEffort === 'model-default' ? 'auto' : rawEffort;
    if (usesRunnerLedger && rawSuperMasterTurnReasoningOverride
      && !SUPER_MASTER_REASONING_EFFORTS.includes(rawSuperMasterTurnReasoningOverride)) {
      return {
        status: 400,
        jsonBody: {
          error: `推理深度（reasoningEffort）无效（仅支持 ${SUPER_MASTER_REASONING_EFFORTS.join(' / ')}）。`,
          code: 'INVALID_REASONING_EFFORT',
        },
      };
    }
    const turnHostAdapter = hostMap.get(session.hostId)?.adapterType
      || nodeMap.get(session.hostId)?.adapterType
      || session.agentType
      || '';
    const resolvedContextTier = resolveSessionContextTier({
      session,
      hostAdapterType: turnHostAdapter,
      bodyContextTier: body.contextTier,
    });
    if (!resolvedContextTier.ok) {
      return {
        status: resolvedContextTier.status,
        jsonBody: {
          error: resolvedContextTier.error,
          code: resolvedContextTier.code,
        },
      };
    }
    const turnContextTier = resolvedContextTier.contextTier;
    if (isDirectChatTurn) {
      const directResolved = resolveDirectChatReasoning({
        session,
        model: model.effectiveModel || resolveHostDefaultModel(host),
        hostAdapterType: turnHostAdapter,
        bodyReasoningEffort: body.reasoningEffort,
      });
      if (!directResolved.ok) {
        return {
          status: directResolved.status,
          jsonBody: {
            error: directResolved.error,
            code: directResolved.code,
          },
        };
      }
      directChatReasoningEffort = directResolved.reasoningEffort;
    }

    const routing = continuation?.routing || (!usesRunnerLedger && !options.nativeReplayMessageId
      ? routeAdmittedTurn({ body, member, session, host, options,
        supported: DIRECT_CHAT_REASONING_ADAPTERS.has(turnHostAdapter) })
      : {});
    const turnPolicy = usesRunnerLedger ? await resolveInteractiveTurnPolicy({
      store, member, session, orchestrateOnly: superMasterOrchestrateOnly,
      projectLead: isProjectLeadTurn, projectLeadLocalEditPolicy, history, turnOverrideEffort: rawSuperMasterTurnReasoningOverride,
      prompt, effectivePrompt, attachments, pageContext,
    }) : {};
    const { reasoning: superMasterReasoningRouting, systemPrompt: superMasterSystemPrompt,
      localEditPolicy: superMasterLocalEditPolicy, capabilityPacks = [], reasoningEffort, reasoningEffortSource } = turnPolicy;
    const superMasterRestrictedEdit = usesRunnerLedger
      && (superMasterLocalEditPolicy === 'orchestrate_only' || superMasterLocalEditPolicy === 'readonly');
    const effectiveExecutionMode = superMasterRestrictedEdit && executionMode !== 'no_tools' ? 'readonly' : executionMode;
    const midTurnPolicy = !continuation && admissionPolicy({ session, member, body, options, host, routing, model,
      executionMode: effectiveExecutionMode, reasoningEffort: reasoningEffort || directChatReasoningEffort, reasoningEffortSource });
    // The original request and a reclaiming heartbeat can both reach the first transcript write.
    const userMessage = replaySource || options.preparedUserMessage || await store.appendMessage(sessionId, {
      ...messageIdentity, ...projectSender,
      turnId,
      role: 'user',
      content: prompt,
      ...(midTurnPolicy ? { midTurnPolicy } : {}),
      ...(continuation ? { senderType: 'agent', replyToTurnId: routing.escalationSourceTurnId } : {}),
      ...(routing.escalationMeta ? { escalationMeta: routing.escalationMeta } : {}),
      attachments,
      ...(replyToMessageId ? { replyToMessageId, replyToMeta: replyCtx.replyToMeta } : {}),
      ...(model.explicitModel ? { requestedModel: model.explicitModel } : {}),
      ...(executionMode ? { executionMode } : {}),
      ...(chiefReadonly ? { chiefReadonly: true } : {}),
      ...(superMasterOrchestrateOnly ? { superMasterOrchestrateOnly: true } : {}),
      ...(localEditOverride ? { localEditOverride } : {}),
    }, { insertOnly: Boolean(inputOutboxId) });
    if (inputOutboxId) options.onInputSaved?.(userMessage);

    if (!options.internalCallback && !session.isSuperMaster && !session.titleCustom && session.title === '新对话' && prompt) {
      const nextTitle = prompt.replace(/\s+/g, ' ').slice(0, 28);
      await store.updateSession(sessionId, {
        title: nextTitle,
      });
    }

    const phoneToolsEnabled = !options.internalCallback && await canUsePhoneTools(store, session, member, effectiveExecutionMode, userMessage);
    const interactiveChiefDevices = !chiefReadonly && !options.internalCallback
      && isInteractiveSuperMasterSession(session) && effectiveExecutionMode !== 'no_tools';
    const phase = isInteractiveSuperMasterSession(session) ? selectPhaseHandover(session, turnId) : null;
    const handoverPhase = phase?.base || phase?.brief ? phase : undefined;
    const handover = isSuperMasterTurn
      ? await prepareSuperMasterHandover(store, session, member, nodeMap, history, { phase: handoverPhase })
      : isProjectLeadTurn ? projectHandoverContext(session) : '';
    const superMasterSteerParentTurnId = options.superMasterSteerParentTurnId;
    const recordDelivery = (preparationOwner) => recordSuperMasterDelivery(store, session, userMessage, turnId, deliveryMode,
      { reasoning: superMasterReasoningRouting, superMasterSteerParentTurnId, preparationOwner, handoverPhase });
    const effectiveCopilotAccount = require('./copilotQuota').resolveEffectiveCopilotAccount(session, nodeMap, hostMap);
    const envelope = buildEnvelope(
      EVENT_TYPES.TURN_START,
      {
        prompt: buildPromptWithPageContext([handover, effectivePrompt].filter(Boolean).join('\n\n'), pageContext),
        ...projectTurnFields,
        ...(pageContext ? { sourceMessageId: userMessage.messageId } : {}),
        attachments,
        model: model.effectiveModel || undefined,
        ...(model.useHostDefaultModel ? { useHostDefaultModel: true } : {}),
        ...(effectiveCopilotAccount ? { copilotAccount: effectiveCopilotAccount } : {}), ...sanitizeTurnOptions(body, { dispatch: true }),
        executionMode: effectiveExecutionMode,
        deliveryMode,
        ...((body.fleetMode === true || /^\/(?:fleet|team)(?:\s+[\s\S]*)?$/i.test(String(body.prompt || '').trim())) && effectiveExecutionMode !== 'readonly' && !isSuperMasterTurn && session.kind !== 'room' ? { fleetMode: true } : {}),
        ...(!isSuperMasterTurn && !session.workOrderId && !session.hidden && (!session.sessionRole || isProjectLeadTurn)
          && deliveryMode === 'normal' && !continuation && !options.internalCallback && !pageContext && !attachments.length && !replyToMessageId
          ? { restartReplayEligible: true } : {}),
        reportFailureToHub: true,
        autoApprove: effectiveExecutionMode === 'autopilot',
        dshSessionId: session.dshSessionId || undefined,
        ...(session.phaseProfile ? { phaseProfile: session.phaseProfile } : {}),
        workspacePath: session.workspacePath || undefined,
        member: { ...memberPayload, ...(phoneToolsEnabled && { phoneToolsEnabled }),
          ...(isInteractiveSuperMasterSession(session) && effectiveExecutionMode !== 'no_tools' && { quickSummaryEnabled: true }),
          ...(interactiveChiefDevices && { screenPushEnabled: true, deviceCommandMode: effectiveExecutionMode }) },
        ...(isInteractiveSuperMasterSession(session) || isProjectCoordinator(session) ? { hubMemoryContext: true } : {}),
        ...(!isSuperMasterTurn && session.kind !== 'room' && !session.workOrderId && !session.targetWorkOrderId
          && !session.hidden && (!session.sessionRole || isProjectCoordinator(session)) && isInteractiveHumanSession(session)
          ? { foregroundInteractive: true } : {}),
        ...(!isSuperMasterTurn && directChatReasoningEffort ? { reasoningEffort: directChatReasoningEffort } : {}),
        ...routing,
        ...(turnContextTier ? { contextTier: turnContextTier } : {}),
        ...(isProjectLeadTurn ? projectLeadRunnerPayload(session, userMessage.messageId) : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(reasoningEffortSource ? { reasoningEffortSource } : {}),
        ...(capabilityPacks.length ? { capabilityPacks } : {}),
        ...(isProjectLeadTurn ? { superMasterSystemPrompt, localEditPolicy: superMasterLocalEditPolicy } : {}),
        ...(isSuperMasterTurn ? {
          isSuperMaster: true,
          ...(chiefReadonly ? { chiefReadonly: true } : {}),
          ...(handoverPhase ? { handoverPhase } : {}),
          ...superMasterRunnerPayload(session),
          ...(isInteractiveSuperMasterSession(session)
            ? {
              turnProfile: 'super_master_interactive',
              ...(options.queuedAt ? { queuedAt: options.queuedAt } : {}),
              ...(executionMode === 'autopilot' ? { superMasterNativeAutopilot: true } : {}),
              ...(superMasterSteerParentTurnId ? { superMasterSteerParentTurnId } : {}),
            } : {}),
          reportFailureToHub: true,
          sourceMessageId: userMessage.messageId,
          superMasterSystemPrompt,
          localEditPolicy: superMasterLocalEditPolicy,
        } : {}),
      },
      {
        sessionId,
        turnId,
        hostId: session.hostId,
        sessionGroup: sessionGroup(sessionId),
      },
    );

    if (options.dispatch && usesRunnerLedger) {
      const registered = await recordDelivery(options.preparationOwner);
      if (!registered) {
        // No envelope has left preparation. Rebuild once under a fresh lease, without appending the input again.
        const current = await store.getSession(sessionId);
        if (options.preparedUserMessage || !options.preparationOwner
          || current?.queueDispatch?.leaseOwner !== options.preparationOwner || current.queueDispatch.turnId !== turnId) {
          throw preparationConflict();
        }
        return submitTurnForMember(store, current, member, body, {
          ...options, superMasterLeaseToken: '', preparedUserMessage: userMessage,
        });
      }
    }
    let dispatch = await dispatchPreparedTurn(store, session.hostId, envelope, {
      requireDurability: usesRunnerLedger,
      ...(usesRunnerLedger ? { beforeSend: () => recordDelivery() } : {}),
    });
    if (options.afterPreparation) {
      const delivered = await options.afterPreparation({ status: 202, jsonBody: { turnId, message: userMessage } });
      // A receipt for an input recovered by another owner is not a failed send.
      dispatch = delivered.dispatch;
    }
    const systemMessages = compactNotice ? [compactNotice] : [];
    if (isSuperMasterTurn && dispatch && !dispatch.sent && !['pubsub_not_configured', 'already_delivered'].includes(dispatch.reason)) {
      const currentHost = (await store.listHosts()).find((h) => h.hostId === session.hostId);
      if (!isHostOnline(currentHost) || ['failed', 'unhealthy', 'unreachable', 'offline', 'error'].includes(currentHost?.status)
        || ['failed', 'unhealthy', 'unreachable', 'offline', 'error'].includes(currentHost?.health)) {
        const moved = await failoverSuperMasterHost(store, session, member, hostMap, nodeMap, {
          reason: 'dispatch_unreachable',
          failedTurn: { envelope, userMessage, prompt: effectivePrompt, pageContext, explicitModel: model.explicitModel },
        });
        if (moved.notice) systemMessages.push(moved.notice);
        if (moved.session.hostId !== session.hostId) {
          const deliveries = await require('../functions/sessionQueue').flushSessionOutbox(store, sessionId);
          dispatch = deliveries.find((entry) => entry.turnId === turnId);
        }
      }
    }

    return {
      status: 202,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        turnId,
        message: userMessage,
        realtimeDispatched: Boolean(dispatch && dispatch.sent),
        ...(isSuperMasterTurn ? { session: await store.getSession(sessionId) } : {}),
        ...(systemMessages.length ? { systemMessages } : {}),
        ...(isSuperMasterTurn && model.effectiveModel ? { effectiveModel: model.effectiveModel } : {}),
        ...(model.reason ? { modelFallbackNotice: model.reason } : {}),
      },
    };
  };
}

module.exports = {
  preparationConflict,
  createDirectTurnSubmitter,
};
