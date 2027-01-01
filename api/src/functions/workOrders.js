'use strict';

const {
  appendDispatchLeaseSeq,
  appendTarget,
  findBoundAppend,
  findStoredAppendReceipt,
  isActiveAppend,
  isStoppedWorkOrder,
  matchesAppendRegistration,
  promoteQueuedAppend,
  reserveAppendRecovery,
  settleAppend,
  verifiedDelivery,
  workOrderTurnFields,
} = require('../lib/workOrderAppendLifecycle');
const { canRecoverRunningAppend } = require('../lib/dueWorkOrderSweep');
const { reconcileSilentExecution } = require('../lib/dueWorkOrderSweep/silentExecution');
const { extractWorkOrderDeliveryEvidence, matchesExecutionReceipt, dispatchDeliveryContract } = require('../lib/workOrderDeliveryEvidence');
const { buildResultArtifactRef, readWorkOrderResultArtifactPage } = require('../lib/workOrderResultArtifact');
const { matchesSerialSource, serialSource } = require('../lib/workOrderSerialVerification');
const { isHostExecutionHealthy, isHostOnline } = require('../lib/hostCapacity');
const { copilotAuthStatus } = require('../lib/hostCopilotAuth');
const {
  canObserveAbsence, reportedTurnState, isWorkOrderTurnOrphaned, hasRecentWorkOrderTurnActivity, ORPHAN_RUNNING_REASON,
} = require('../lib/turnLiveness');
const { evaluateDequeueHostCandidate, selectDequeueHost, hasVerifiedWriteReadiness, normalizeRequiredToolchains,
  executionHostFault, requiresRepoWrite } = require('../lib/workOrderDequeueRouting');
const { collectMachineLoads, requiredToolchainTaints } = require('../lib/clusterModel');
const { queuedClaimHostIds, scheduleWorkOrderClaim } = require('../lib/workOrderClaim');
const { hasHumanBoundary, hasPendingHumanApproval, hasBlockedHumanDecision } = require('../lib/humanBoundaryGate');
const { classifyTrustedDeliveryState } = require('../lib/criticAcceptance');
const {
  stampWorkOrderOrchestration, emitWorkOrderCreatedLifecycle, emitWorkOrderStoppedLifecycle,
  emitWorkOrderExecutionReceiptLifecycle, handleWorkOrderFallbackLegacy,
} = require('../lib/durableWorkOrderCutover');

const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { recordAnomaly, recordUnifiedPremergeDegradation } = require('../lib/anomalyInbox');
const { observePostDeployCanary } = require('../lib/postDeployCanary');
const { app } = require('@azure/functions');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessAgentNode,
  canMemberDispatchHost,
  canMemberAccessSession,
  loadMembers,
} = require('../lib/auth');
const {
  EVENT_TYPES,
  EXECUTION_MODES,
  PROJECT_COORDINATOR_ROLE,
  ROUTED_FOLLOWUP_ROLE,
  ROLES,
  buildEnvelope,
  resolveDefaultExecutionMode,
  sanitizeId,
  sessionGroup,
} = require('../lib/protocol');
const {
  evaluateStrictDelegationGate,
  normalizeAcceptanceCriteria,
  readWorkOrderContinuation,
  loadBoundedPivotRoot,
  isWorkOrderTimeout,
  runnerEpoch,
  isInteractiveSuperMasterSession,
} = require('../lib/superMaster');
const {
  CONCRETE_REASONING_EFFORTS,
  resolveDerivedRoleReasoningEffort,
} = require('../lib/superMasterReasoning');
const { loadGithubReadinessBindings, mergeAgentWithHeartbeat, RECOMMENDED_ADAPTER_VERSIONS } = require('./hosts');
const { matchHostModel, resolveTaskModelRouting, resolveWorkOrderNodeModel, sanitizeModelId, summarizeModelRouting } = require('../lib/modelPolicy');
const { VERIFIER_ROLE, verifiedPremergePr, resetHumanDecisionState } = require('../lib/superMasterVerifier');
const { createWorkOrderInboxProjector, hasLiveWork, isFailedHistory, isInternalWorkOrder, normalizeContextualOrder } = require('../lib/workOrderInbox');
const { isVisibleWorkOrderOwner, canAccessWorkOrder } = require('../lib/workOrderVisibility');
const {
  FOLLOWUP_STATUSES,
  TERMINAL_FOLLOWUP_STATUSES,
  normalizeRepo,
  normalizeFollowupSpec,
  hasTrustedPrMergedEvidence,
  buildInitialFollowupHook,
  registerWorkOrderFollowup,
  readVerifiedFollowupReceipt,
  cancelWorkOrderFollowup,
  disposeWorkOrderFollowup,
  reserveFollowupSuccessor,
  releaseFollowupSuccessorReservation,
  isFollowupWakeMessage,
  resolveFollowupOwnerSession,
  summarizeFollowupHook,
} = require('../lib/workOrderFollowup');
const { isUrgentFollowupTrigger } = require('../lib/workOrderFollowupBatch');
const {
  DEQUEUE_LEASE_MS,
  normalizeConflictScope,
  normalizeConflictPaths,
  normalizeDependsOn,
  validatePrerequisiteRefs,
  detectDependencyCycle,
  createDependencyPrReader,
  evaluateWorkOrderDependencies,
  dependencyRecoveryPatch,
  matchesQueuedDependencySnapshot,
  dependencyStallFields,
  persistQueuedDependencyEvaluation,
} = require('../lib/workOrderDependencies');
const {
  getRoomHostIds,
  matchWorkspaceForRepo,
  normalizeGitRepoSpec,
  resolveParticipantHostId,
  ROOM_TIMELINE_LIST_LIMIT,
} = require('../lib/groupChat');
const {
  WORK_ORDER_NODE_STATUSES,
  WORK_ORDER_APPEND_STATUSES,
  VERIFICATION_STRATEGIES,
  isUnifiedPremergeOrder,
  TERMINAL_NODE_STATUSES,
  RETRYABLE_NODE_STATUSES,
  isExecutionModeEscalation,
  retainsAcceptanceCriteria,
  computeDispatchKey,
  computeAppendKey,
  evaluateDispatchGate,
  findDuplicateWorkOrder,
  findDuplicateAppend,
  resolveWorkOrderOfflineGraceMs,
  formatOfflineGraceDuration,
  deriveWorkOrderStatus,
  summarizeWorkOrder,
  compactStoredWorkOrderForStatus,
  compactWorkOrderStatusList,
  isActiveWorkOrderForStatus,
  executionModeLabel,
  buildWorkOrderPrompt,
  buildWorkOrderAppendPrompt,
  isReadOnlyWorkOrder,
  explainVerificationStrategy,
  detectBlockedWorkOrderReply,
  formatWorkOrderCompletionSummary,
  formatWorkOrderAppendSummary,
} = require('../lib/workOrders');
const { getStore, pendingTurnDigest } = require('../lib/store');
const { sendToGroup, sendToUser } = require('../lib/webPubSub');
const { contextForSession } = require('../lib/azureRouting');
const { detectReadonlyDispatchContradiction } = require('../lib/workOrderOpsClassification');
const { createSuperMasterVerificationHandlers } = require('../lib/superMasterVerificationHandlers');
const {
  LEAD_TRIAGE,
  LEAD_TRIAGE_ROLE,
  LEAD_TRIAGE_CONTINUATION,
  LEAD_TRIAGE_INCOMPLETE,
  leadContinuationAuthorized,
  isLeadTriageHandbackMessage,
  authorizeLeadTriageHandback,
  needsLeadTriageHandback,
  resolveLeadTriageParent,
  canAccessLeadTriage,
} = require('../lib/leadTriage');
const {
  evaluateContinuationAccess, canAccessWorkOrderTargets, reserveWorkOrderContinuation, sameOrder, explicitContinuationAccess,
} = require('../lib/workOrderContinuation');
const {
  HOST_RESTART_CONTINUATION, isHostRestartContinuationAuthorized, appendOrphanReason, MAX_APPEND_ORPHAN_RECOVERIES,
  hostRecoveryExecutionMode, projectHostRecoveryRoute, isHealthyHostRecoveryRoute, isWritableHostRecoveryRoute,
} = require('../lib/hostRestartRecovery');
const {
  loadNodeAndHostMaps,
  buildParticipantInfos,
  checkParticipantRepoDispatchReady,
} = require('../lib/roomParticipants');
const { dispatchTurnStartReliably, clearWorkOrderTurnDispatch } = require('../lib/sessionTurnDispatch');

const {
  loadSuperMasterPolicy,
  checkSuperMasterPolicyGate,
  triggerSuperMasterWorkOrderVerification,
  reconcileSerialVerification,
  handleVerifyWorkOrder,
  handleWorkOrderMergeResult,
  returnVerifierRework,
  wakeTriage,
  wakeFollowup,
  routeVerifiedFollowup,
  wakeTerminalFollowup,
  reconcileFollowup,
  flushFollowupBatches,
  detectMissedFollowups,
  closeAndHandBackTriage,
  routeTriage,
} = createSuperMasterVerificationHandlers({
  getStore,
  sendToGroup,
  sendToUser,
  loadNodeAndHostMaps,
  mergeAgentWithHeartbeat,
  loadGithubReadinessBindings,
  isWorkOrderOwnerSession,
  authenticateWorkOrderActor,
  buildParticipantInfos,
  canMemberDispatchHost,
  resolveWorkOrderNodeWorkspace,
  dispatchAutomaticWorkOrder: (...args) => dispatchAutomaticWorkOrder(...args),
  dispatchTurnStartReliably,
  appendWorkOrder: (...args) => appendWorkOrder(...args),
});

const { activeCoordinatorProject, authenticateProjectCoordinator, isProjectCoordinator, normalizeRepo: normalizeProjectRepo,
  isReadableProjectPhase, matchesProjectPhase, projectLedgerContainsOrder, projectOwnsOrder, projectRepos,
  matchingProjectWorkspaces, resolveProjectOrderCoordinator, resolveProjectPhase } = require('../lib/projects');
const { authorizeDependencyStallWake, isDependencyStallWakeMessage } = require('../lib/workOrderDependencyWake');
const { CHIEF_READONLY, deniesChiefMutation } = require('../lib/chiefTurnAccess');
const { ADO_HOST } = require('../lib/adoGit.cjs');

function isWorkOrderOwnerSession(session) {
  return Boolean(session && (session.kind === 'room' || session.isSuperMaster || isProjectCoordinator(session)));
}

function projectRoomDenial() {
  return { status: 403, code: 'PROJECT_COORDINATOR_SCOPE_DENIED', error: 'Project Lead operations are limited to its own session ledger.' };
}

function normalizeProjectRepoInput(raw) {
  if (!raw) return null;
  return normalizeGitRepoSpec(raw);
}

async function postWorkOrderSummaryToRoom(store, roomId, workOrder) {
  if (!store || !roomId || !workOrder) return null;
  if (workOrder.dispatchedBySuperMasterSessionId || workOrder.ownerKind === 'super_master') {
    return null;
  }
  const summary = summarizeWorkOrder(workOrder);
  const summaryMsg = await store.appendMessage(roomId, {
    role: 'system',
    senderType: 'system',
    senderName: '派单验收摘要',
    content: formatWorkOrderCompletionSummary(workOrder),
    replyToTurnId: workOrder.sourceTurnId || '',
    dispatchMeta: {
      workOrderId: workOrder.workOrderId,
      roomId,
      kind: 'work_order_summary',
      title: workOrder.title || '派单任务',
      status: summary ? summary.status : workOrder.status,
      executionMode: (workOrder.configSnapshot && workOrder.configSnapshot.executionMode) || 'hitl',
      summary,
    },
  });
  await sendToGroup({
    group: sessionGroup(roomId),
    message: buildEnvelope(
      'session.message',
      { message: summaryMsg },
      { sessionId: roomId },
    ),
  }).catch(() => {});
  return summaryMsg;
}

async function postWorkOrderAppendSummaryToRoom(store, roomId, workOrder, append, appendIndex = 1) {
  if (!store || !roomId || !workOrder || !append) return null;
  if (workOrder.dispatchedBySuperMasterSessionId || workOrder.ownerKind === 'super_master') {
    return null;
  }
  const summary = summarizeWorkOrder(workOrder);
  const summaryMsg = await store.appendMessage(roomId, {
    role: 'system',
    senderType: 'system',
    senderName: '派单追加摘要',
    content: formatWorkOrderAppendSummary(workOrder, append, appendIndex),
    replyToTurnId: workOrder.sourceTurnId || '',
    dispatchMeta: {
      workOrderId: workOrder.workOrderId,
      appendId: append.appendId,
      roomId,
      kind: 'work_order_append_summary',
      title: workOrder.title || '派单任务',
      status: summary ? summary.status : workOrder.status,
      appendStatus: append.status,
      executionMode: (workOrder.configSnapshot && workOrder.configSnapshot.executionMode) || 'hitl',
      summary,
    },
  });
  await sendToGroup({
    group: sessionGroup(roomId),
    message: buildEnvelope(
      'session.message',
      { message: summaryMsg },
      { sessionId: roomId },
    ),
  }).catch(() => {});
  return summaryMsg;
}

async function authenticateWorkOrderActor(request, store, session, {
  requireSourceMessage = false,
  body = {},
  nodeMap = null,
  verifierAction = '',
  allowProjectHistory = false,
} = {}) {
  const routedDeny = { ok: false, status: 403, code: 'FOLLOWUP_WAKE_SCOPE_DENIED',
    error: 'Follow-up wake delegation is limited to its bound work order and cannot grant explicit approval.' };
  const member = authenticateMemberRequest(request);
  const query = request.query?.get ? request.query : new URL(request.url || 'http://localhost/').searchParams;
  const coordinatorId = body.projectCoordinatorSessionId || query.get('projectCoordinatorSessionId');
  if (coordinatorId || isProjectCoordinator(session)) {
    const deny = { ok: false, ...projectRoomDenial() };
    if (!isProjectCoordinator(session)
      || (body.roomId != null && body.roomId !== session.sessionId)) return deny;
    // Isolated verifiers still use their existing target/run-bound authorization below.
    if (member || coordinatorId || !sanitizeId(body.superMasterSessionId || query.get('superMasterSessionId'))) {
      if (member) {
        if ((coordinatorId && coordinatorId !== session.sessionId)
          || member.role !== ROLES.OWNER || member.memberId !== session.memberId) return deny;
        const history = allowProjectHistory && !coordinatorId && session.archivedAt && !session.hidden;
        const project = history ? await store.getProject(member.memberId, session.projectId)
          : await activeCoordinatorProject(store, session);
        if (!project || (history && !matchesProjectPhase(project, session))) return deny;
        return { ok: true, actorType: 'member', member, project, dispatchSource: 'human' };
      }
      if (!coordinatorId || body.explicitApproval === true
        || !['read', 'dispatch', 'append', 'stop', 'followup'].includes(verifierAction)) return deny;
      if (verifierAction === 'dispatch' && coordinatorId !== session.sessionId) return deny;
      const coordinatorSession = coordinatorId === session.sessionId ? session : await store.getSession(coordinatorId);
      const actor = await authenticateProjectCoordinator(
        request, store, coordinatorSession, body.sourceMessageId || query.get('sourceMessageId'), undefined, { allowBackgroundWake: true },
      );
      if (!actor.ok) return actor;
      if (!isReadableProjectPhase(actor.project, session)) return deny;
      if (actor.backgroundWake) {
        const src = actor.sourceMessage;
        if (isFollowupWakeMessage(src)) {
          if (!['read', 'followup', 'dispatch'].includes(verifierAction)) return deny;
          const meta = src.superMasterVerificationMeta;
          const allowedItems = Array.isArray(meta.batchItems) && meta.batchItems.length > 0
            ? meta.batchItems
            : [{ roomId: meta.roomId, workOrderId: meta.workOrderId, followupId: meta.followupId }];
          let matchedRef = allowedItems[0];
          if (verifierAction === 'dispatch') {
            const fo = body.followupOf;
            if (!fo || typeof fo !== 'object' || Array.isArray(fo)) return deny;
            const foRoom = sanitizeId(fo.roomId || session.sessionId);
            const foWo = sanitizeId(fo.workOrderId);
            const foId = sanitizeId(fo.followupId || '');
            const matches = allowedItems.filter((item) => item.roomId === foRoom
              && item.workOrderId === foWo && (!foId || item.followupId === foId));
            if (matches.length !== 1) return deny;
            [matchedRef] = matches;
          } else if (verifierAction !== 'read') {
            const reqWo = sanitizeId(request.params?.workOrderId);
            matchedRef = allowedItems.find((item) => item.roomId === session.sessionId && item.workOrderId === reqWo);
            if (!matchedRef) return deny;
          }
          const [boundRoom, bound] = await Promise.all([
            store.getSession(matchedRef.roomId),
            store.getWorkOrder(matchedRef.roomId, matchedRef.workOrderId),
          ]);
          const boundHook = bound?.followupHook;
          if (!boundRoom || !bound || !isReadableProjectPhase(actor.project, boundRoom)
            || !projectOwnsOrder(actor.project, bound, boundRoom)
            || bound.stoppedAt || bound.status === 'stopped' || bound.supersededBy
            || !boundHook || boundHook.followupId !== matchedRef.followupId
            || (verifierAction !== 'read' && TERMINAL_FOLLOWUP_STATUSES.has(boundHook.status))
            || !await canAccessWorkOrderTargets(store, actor.member, bound, nodeMap)) return deny;
        } else if (isLeadTriageHandbackMessage(src)) {
          if (!['read', 'append', 'stop', 'dispatch'].includes(verifierAction)) return deny;
          const meta = src.superMasterVerificationMeta;
          if (verifierAction === 'dispatch') {
            let continuation;
            try { continuation = readWorkOrderContinuation(body, String(body.prompt || '').trim().slice(0, 6000)); }
            catch (error) { return { ok: false, status: 400, code: 'INVALID_CONTINUATION', error: error.message }; }
            if (!continuation || continuation.roomId !== meta.roomId || continuation.workOrderId !== meta.workOrderId) return deny;
          } else if (verifierAction !== 'read' && (session.sessionId !== meta.roomId || sanitizeId(request.params?.workOrderId) !== meta.workOrderId)) {
            return deny;
          }
          const bound = await store.getWorkOrder(meta.roomId, meta.workOrderId);
          if (!await authorizeLeadTriageHandback(store, coordinatorSession, bound, meta, actor.member, nodeMap)) return deny;
        } else if (isDependencyStallWakeMessage(src)) {
          if (!await authorizeDependencyStallWake(
            store, coordinatorSession, actor.member, src, src.superMasterVerificationMeta.turnId, nodeMap,
          )) return deny;
        } else {
          return deny;
        }
      }
      return { ...actor, actorType: 'host', dispatchSource: 'lead_auto', requestedByHostId: actor.hostId, coordinatorSession };
    }
  }
  if (member) {
    if (session.sessionRole === ROUTED_FOLLOWUP_ROLE) return routedDeny;
    if (!canMemberAccessSession(member, session, nodeMap ? (nodeMap.get(session.hostId) || null) : null, nodeMap)) {
      return { ok: false, status: 403, code: 'FORBIDDEN', error: 'Forbidden' };
    }
    return {
      ok: true,
      actorType: 'member',
      member,
      hostId: '',
      dispatchSource: body && body.dispatchSource ? body.dispatchSource : 'human',
      requestedByHostId: sanitizeId((body && body.requestedByHostId) || ''),
      sourceMessage: null,
    };
  }

  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Unauthorized' };
  }

  if (!isWorkOrderOwnerSession(session)) {
    return { ok: false, status: 400, code: 'ROOM_REQUIRED', error: '仅群聊讨论室或 Super Master 会话支持工单代调。' };
  }

  const leadPid = session.kind === 'room' ? sanitizeId(session.leadHostId || '') : '';
  const leadBackingHostId = leadPid
    ? resolveParticipantHostId(leadPid, session.participantConfigs)
    : '';
  const isRoomLead = Boolean(leadPid && (hostAuth.hostId === leadPid || hostAuth.hostId === leadBackingHostId));

  let reqUrl = null;
  try {
    reqUrl = new URL(request.url);
  } catch {}
  const superMasterSessionId = sanitizeId(
    (body && body.superMasterSessionId)
    || (reqUrl && reqUrl.searchParams.get('superMasterSessionId'))
    || (session.isSuperMaster ? session.sessionId : '')
    || '',
  );
  const superMasterSourceMsgId = String(
    (body && body.sourceMessageId)
    || (reqUrl && reqUrl.searchParams.get('sourceMessageId'))
    || '',
  ).trim().slice(0, 80);

  let delegatedBySuperMaster = false;
  let superMasterSession = null;
  if (superMasterSessionId) {
    const candidateSm = superMasterSessionId === session.sessionId
      ? session
      : await store.getSession(superMasterSessionId).catch(() => null);
    if (candidateSm && candidateSm.isSuperMaster && sanitizeId(candidateSm.hostId) === sanitizeId(hostAuth.hostId)) {
      delegatedBySuperMaster = true;
      superMasterSession = candidateSm;
    }
  }

  if (!isRoomLead && !delegatedBySuperMaster) {
    return {
      ok: false,
      status: 403,
      code: 'LEAD_ONLY_DELEGATION',
      error: '执行门禁拦截：仅本群群主（Master）或授权的 Super Master 可代调工单操作。',
    };
  }
  if (isProjectCoordinator(session) && ![VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(superMasterSession?.sessionRole)) {
    return { ok: false, ...projectRoomDenial() };
  }
  const routedFollowup = superMasterSession?.sessionRole === ROUTED_FOLLOWUP_ROLE;
  if (session.sessionRole === ROUTED_FOLLOWUP_ROLE
    && (!routedFollowup || verifierAction !== 'dispatch' || session.sessionId !== superMasterSession.sessionId)) return routedDeny;
  if (superMasterSession?.sessionRole === LEAD_TRIAGE_ROLE) {
    const triage = superMasterSession;
    const targetId = sanitizeId(request.params && request.params.workOrderId);
    const bound = await store.getWorkOrder(triage.targetWorkOrderRoomId, triage.targetWorkOrderId);
    if (!['read', 'append'].includes(verifierAction) || triage.archivedAt
      || session.sessionId !== triage.targetWorkOrderRoomId || targetId !== triage.targetWorkOrderId
      || bound?.triageState !== LEAD_TRIAGE || bound.triageWakeSessionId !== triage.sessionId) {
      return { ok: false, status: 403, code: 'LEAD_TRIAGE_SCOPE_DENIED', error: 'Triage is limited to reading or reworking its current bound work order.' };
    }
    if (isProjectCoordinator(session)) {
      const resolved = await resolveProjectOrderCoordinator(store, bound);
      if (!resolved || resolved.roomSession.sessionId !== session.sessionId
        || triage.memberId !== resolved.project.ownerMemberId
        || triage.parentSuperMasterSessionId !== resolved.coordinator.sessionId) {
        return { ok: false, ...projectRoomDenial() };
      }
    }
  }
  if (superMasterSession && superMasterSession.sessionRole === VERIFIER_ROLE) {
    const verifier = superMasterSession;
    const targetId = sanitizeId(request.params && request.params.workOrderId);
    const bound = await store.getWorkOrder(verifier.targetWorkOrderRoomId, verifier.targetWorkOrderId);
    if (!['read', 'verify', 'append'].includes(verifierAction)
      || session.sessionId !== verifier.targetWorkOrderRoomId || targetId !== verifier.targetWorkOrderId
      || !bound || bound.verificationRunId !== verifier.verificationRunId
      || bound.verifierSessionId !== verifier.sessionId
      || !(verifierAction === 'append'
        ? (bound.verificationReworkPending && bound.verificationStatus !== 'escalated'
          && bound.verificationReworkRunId === verifier.verificationRunId)
        : ['preparing', 'verifying'].includes(bound.verificationStatus))) {
      return { ok: false, status: 403, code: 'VERIFIER_SCOPE_DENIED', error: 'Verifier access is limited to its active bound work order and run.' };
    }
    if (isProjectCoordinator(session)) {
      const resolved = await resolveProjectOrderCoordinator(store, bound);
      if (!resolved || resolved.roomSession.sessionId !== session.sessionId || verifier.memberId !== resolved.project.ownerMemberId) {
        return { ok: false, ...projectRoomDenial() };
      }
    }
  }

  const members = loadMembers();
  let sourceMessage = null;
  let effectiveMember = null;
  let routedOwner = null;
  let routedFollowupRef = null;
  let expectedRoutedWake = null;

  if (delegatedBySuperMaster) {
    if (routedFollowup && !superMasterSourceMsgId) return routedDeny;
    if (requireSourceMessage || superMasterSourceMsgId) {
      if (!superMasterSourceMsgId) {
        return {
          ok: false,
          status: 403,
          code: 'HUMAN_SOURCE_MESSAGE_REQUIRED',
          error: '执行门禁拦截：Super Master 代调必须绑定本轮由人类发言触发的 sourceMessageId。',
        };
      }
      if (typeof store.getMessage === 'function') {
        sourceMessage = await store.getMessage(superMasterSession.sessionId, superMasterSourceMsgId).catch(() => null);
      }
      if (!sourceMessage && typeof store.listMessages === 'function') {
        const msgs = await store.listMessages(superMasterSession.sessionId, ROOM_TIMELINE_LIST_LIMIT).catch(() => []);
        sourceMessage = msgs.find((m) => m && m.messageId === superMasterSourceMsgId) || null;
      }
      const isHumanSmMessage = Boolean(
        sourceMessage
        && sourceMessage.role === 'user'
        && (!sourceMessage.senderType || sourceMessage.senderType === 'user' || sourceMessage.senderType === 'human' || sourceMessage.senderType === 'member')
        && !sourceMessage.peerMessageMeta,
      );
      const isSmVerificationTrigger = Boolean(
        sourceMessage
        && sourceMessage.role === 'system'
        && sourceMessage.superMasterVerificationMeta
        && sourceMessage.superMasterVerificationMeta.workOrderId,
      );
      if (!isHumanSmMessage && !isSmVerificationTrigger) {
        return {
          ok: false,
          status: 403,
          code: 'HUMAN_SOURCE_MESSAGE_REQUIRED',
          error: '执行门禁拦截：sourceMessageId 不存在或并非 Super Master 会话中的人类成员发言，已拒绝代调。',
        };
      }
    }
    if (!['read', 'listAgents'].includes(verifierAction) && await deniesChiefMutation(store, superMasterSession, sourceMessage)) {
      return CHIEF_READONLY;
    }
    const smOwnerId = sanitizeId(superMasterSession.memberId || '');
    effectiveMember = members.find((m) => m && m.memberId === smOwnerId) || null;
    if (!effectiveMember) {
      return {
        ok: false,
        status: 403,
        code: 'MEMBER_ACL_DENIED',
        error: '无法解析 Super Master 会话所属人类成员身份，已拒绝代调。',
      };
    }
    if (isLeadTriageHandbackMessage(sourceMessage)) {
      const meta = sourceMessage.superMasterVerificationMeta;
      const deny = { ok: false, status: 403, code: 'LEAD_TRIAGE_HANDBACK_SCOPE_DENIED',
        error: 'Handback delegation is limited to its bound work order and cannot grant explicit approval.' };
      if (body.explicitApproval || !['read', 'append', 'verify', 'stop', 'dispatch'].includes(verifierAction)) return deny;
      if (verifierAction === 'dispatch') {
        let continuation;
        try { continuation = readWorkOrderContinuation(body, String(body.prompt || '').trim().slice(0, 6000)); }
        catch (error) { return { ok: false, status: 400, code: 'INVALID_CONTINUATION', error: error.message }; }
        if (!continuation || continuation.roomId !== meta.roomId || continuation.workOrderId !== meta.workOrderId) return deny;
      } else if (session.sessionId !== meta.roomId || sanitizeId(request.params?.workOrderId) !== meta.workOrderId) {
        return deny;
      }
      const bound = await store.getWorkOrder(meta.roomId, meta.workOrderId);
      if (!await authorizeLeadTriageHandback(store, superMasterSession, bound, meta, effectiveMember, nodeMap)) return deny;
    }
    if (routedFollowup && (!isFollowupWakeMessage(sourceMessage) || !sourceMessage.hidden || !superMasterSession.hidden
      || superMasterSession.archivedAt || !superMasterSession.parentSuperMasterSessionId
      || sourceMessage.superMasterVerificationMeta.routedOwnerSessionId !== superMasterSession.parentSuperMasterSessionId)) return routedDeny;
    if (isFollowupWakeMessage(sourceMessage)) {
      const meta = sourceMessage.superMasterVerificationMeta;
      const deny = routedDeny;
      if (body.explicitApproval || !['read', 'followup', 'dispatch', 'verify'].includes(verifierAction)) return deny;
      const allowedItems = Array.isArray(meta.batchItems) && meta.batchItems.length > 0
        ? meta.batchItems
        : [{ roomId: meta.roomId, workOrderId: meta.workOrderId, followupId: meta.followupId }];
      let matchedRef = allowedItems[0];
      if (verifierAction === 'dispatch') {
        const fo = body.followupOf;
        if (!fo || typeof fo !== 'object' || Array.isArray(fo)) return deny;
        const inferRoom = routedFollowup && !fo.roomId;
        const foRoom = sanitizeId(fo.roomId || session.sessionId);
        const foWo = sanitizeId(fo.workOrderId);
        const foId = sanitizeId(fo.followupId || '');
        const matches = allowedItems.filter((item) => (inferRoom || item.roomId === foRoom)
          && item.workOrderId === foWo && (!foId || item.followupId === foId));
        if (matches.length !== 1) return deny;
        [matchedRef] = matches;
      } else if (verifierAction !== 'read' || routedFollowup) {
        const reqWo = sanitizeId(request.params?.workOrderId);
        matchedRef = allowedItems.find((item) => item.roomId === session.sessionId && item.workOrderId === reqWo);
        if (!matchedRef) return deny;
      }
      const bound = await store.getWorkOrder(matchedRef.roomId, matchedRef.workOrderId);
      const boundHook = bound?.followupHook;
      if (!bound || bound.stoppedAt || bound.status === 'stopped' || bound.supersededBy
        || !boundHook || boundHook.followupId !== matchedRef.followupId) return deny;
      if (!await canAccessWorkOrderTargets(store, effectiveMember, bound, nodeMap)) return deny;
      if (verifierAction !== 'read' && TERMINAL_FOLLOWUP_STATUSES.has(boundHook.status)) return deny;
      if (routedFollowup) {
        const active = superMasterSession.superMasterActiveTurns?.[boundHook.wakeTurnId];
        if (!active || active.sourceMessageId !== sourceMessage.messageId || active.hostId !== hostAuth.hostId
          || active.runnerEpoch !== runnerEpoch(superMasterSession) || boundHook.wakeMessageId !== sourceMessage.messageId
          || boundHook.wakeSessionId !== superMasterSession.sessionId || boundHook.wakeHostId !== hostAuth.hostId
          || (matchedRef.wakeEventKey && matchedRef.wakeEventKey !== boundHook.wakeEventKey)) return deny;
        routedOwner = await resolveFollowupOwnerSession(store, bound);
        const boundRoom = await store.getSession(matchedRef.roomId);
        if (!routedOwner || routedOwner.sessionId !== superMasterSession.parentSuperMasterSessionId
          || !isInteractiveSuperMasterSession(routedOwner)
          || !canMemberAccessSession(effectiveMember, superMasterSession, nodeMap.get(superMasterSession.hostId), nodeMap)
          || !canMemberAccessSession(effectiveMember, routedOwner, nodeMap.get(routedOwner.hostId), nodeMap)
          || !boundRoom || boundRoom.hidden || !canMemberAccessSession(effectiveMember, boundRoom, nodeMap.get(boundRoom.hostId), nodeMap)) return deny;
        if (verifierAction === 'dispatch' && ![superMasterSession.sessionId, routedOwner.sessionId, matchedRef.roomId].includes(session.sessionId)) return deny;
        routedFollowupRef = matchedRef;
        expectedRoutedWake = boundHook;
      }
    }
  } else if (requireSourceMessage) {
    const sourceMessageId = String((body && body.sourceMessageId) || '').trim().slice(0, 80);
    if (!sourceMessageId) {
      return {
        ok: false,
        status: 403,
        code: 'HUMAN_SOURCE_MESSAGE_REQUIRED',
        error: '执行门禁拦截：Master 代调必须绑定本轮由人类发言触发的 sourceMessageId。',
      };
    }
    if (typeof store.getMessage === 'function') {
      sourceMessage = await store.getMessage(session.sessionId, sourceMessageId).catch(() => null);
    }
    if (!sourceMessage && typeof store.listMessages === 'function') {
      const msgs = await store.listMessages(session.sessionId, ROOM_TIMELINE_LIST_LIMIT).catch(() => []);
      sourceMessage = msgs.find((m) => m && m.messageId === sourceMessageId) || null;
    }
    const isHumanRoomMessage = Boolean(
      sourceMessage
      && sourceMessage.role === 'user'
      && sourceMessage.senderType === 'member'
      && !sourceMessage.peerMessageMeta,
    );
    if (!isHumanRoomMessage) {
      return {
        ok: false,
        status: 403,
        code: 'HUMAN_SOURCE_MESSAGE_REQUIRED',
        error: '执行门禁拦截：sourceMessageId 不存在或并非本群人类成员发言，已拒绝代调。',
      };
    }
    const triggerMemberId = sanitizeId(sourceMessage.senderId || '');
    effectiveMember = members.find((m) => m && m.memberId === triggerMemberId) || null;
    if (!effectiveMember) {
      return {
        ok: false,
        status: 403,
        code: 'MEMBER_ACL_DENIED',
        error: '无法解析触发该指令的人类成员身份，已拒绝代调。',
      };
    }
  } else {
    const ownerMemberId = sanitizeId(session.memberId || '');
    effectiveMember = members.find((m) => m && m.memberId === ownerMemberId)
      || members.find((m) => m && m.role === ROLES.OWNER)
      || null;
    if (!effectiveMember) {
      return { ok: false, status: 403, code: 'MEMBER_ACL_DENIED', error: '无有效成员权限。' };
    }
  }

  if (!canMemberAccessSession(effectiveMember, session, nodeMap ? (nodeMap.get(session.hostId) || null) : null, nodeMap)) {
    return {
      ok: false,
      status: 403,
      code: 'MEMBER_ACL_DENIED',
      error: '触发成员无权访问本群，已拒绝代调。',
    };
  }

  return {
    ok: true,
    actorType: 'host',
    member: effectiveMember,
    hostId: hostAuth.hostId,
    dispatchSource: 'lead_auto',
    requestedByHostId: hostAuth.hostId,
    delegatedBySuperMaster,
    superMasterSessionId: routedOwner?.sessionId || superMasterSession?.sessionId || '',
    ...(routedOwner ? { routedOwner, routedFollowupRef, expectedRoutedWake } : {}),
    verifierSession: superMasterSession && superMasterSession.sessionRole === VERIFIER_ROLE ? superMasterSession : null,
    sourceMessage,
  };
}

// Replay through the normal receipt path without loading sessions during route registration.
function replayWorkOrderReceipt(...args) {
  return require('./sessions').handleAppendMessage(...args);
}

async function settleWorkOrderExecutionReceipt({ store, session, sessionId, hostAuth, body, message, settleQueue, orphanRecovery, silentStall }) {
  // A terminal retry may have returned a different, already durable receipt.
  const receipt = message.workOrderWait ? body : message;
  const silentRestart = orphanRecovery && silentStall && receipt.failurePhase === 'orphan' && receipt.interruption?.reason === 'worker_restart';
  const resultText = message.content;
  const isFailureReply = receipt.role === 'system' || ['failed', 'timed_out', 'cancelled', 'stopped'].includes(receipt.status);
  const blockedCheck = isFailureReply ? { blocked: false, reason: '' } : detectBlockedWorkOrderReply(resultText, receipt.status);
  const isBlockedReply = Boolean(blockedCheck && blockedCheck.blocked);
  const terminalNodeStatus = isFailureReply
    ? WORK_ORDER_NODE_STATUSES.FAILED
    : (isBlockedReply ? WORK_ORDER_NODE_STATUSES.BLOCKED : WORK_ORDER_NODE_STATUSES.COMPLETED);
  const terminalError = isFailureReply
    ? String(receipt.executionError || resultText || '执行失败').slice(0, 400)
    : (isBlockedReply ? String(blockedCheck.reason || resultText || '前置条件或环境阻塞').slice(0, 400) : '');
  const nowIso = new Date().toISOString();
  const { workOrder: updatedWo, result: woResult } = await store.mutateWorkOrder(
    session.workOrderRoomId,
    session.workOrderId,
    (latest) => {
      if (isStoppedWorkOrder(latest)) return { abort: true };
      const nodes = (latest.nodes && typeof latest.nodes === 'object') ? { ...latest.nodes } : {};
      const node = nodes[hostAuth.hostId];
      if (!node) return { abort: true };
      const matched = findBoundAppend(latest, hostAuth.hostId, sessionId, body.turnId);
      if (matched) return settleAppend(latest, matched, message.workOrderWait ? {
        ...message,
        ...(body.deliveryState ? { deliveryState: body.deliveryState } : {}),
        ...(body.executionState ? { executionState: body.executionState } : {}),
        ...(body.backgroundWait ? { backgroundWait: body.backgroundWait } : {}),
        ...(body.deliveryBinding ? { deliveryBinding: body.deliveryBinding } : {}),
        ...(body.eventId ? { eventId: body.eventId } : {}),
      } : message, hostAuth.hostId, sessionId, body);

      if (node.execSessionId !== sessionId || !matchesExecutionReceipt(body, latest, sessionId, node.turnId)) {
        return { abort: true };
      }
      const canHealOffline = node.status === WORK_ORDER_NODE_STATUSES.OFFLINE;
      if (node.status !== WORK_ORDER_NODE_STATUSES.RUNNING && !canHealOffline) {
        return { abort: true };
      }
      const expectedBinding = {
        workOrderId: latest.workOrderId,
        turnId: node.turnId || body.turnId || '',
        repo: latest.verificationPrecheck?.prReady?.repo || latest.configSnapshot?.projectRepo?.repo || latest.projectRepo?.repo || '',
        prNumber: latest.verificationPrecheck?.prReady?.prNumber || latest.prNumber || 0,
        headSha: latest.headSha || latest.verificationPrecheck?.headSha || '',
      };
      const trustedState = classifyTrustedDeliveryState(receipt, {
        nowMs: Date.now(),
        priorWaitState: node.backgroundWait || null,
        seenEventIds: node.seenDeliveryEventIds || [],
        expectedBinding,
      });
      if (trustedState.phase === 'in_flight') {
        if (trustedState.isDuplicate) return { abort: true };
        nodes[hostAuth.hostId] = {
          ...node,
          status: WORK_ORDER_NODE_STATUSES.RUNNING,
          deliveryPhase: 'in_flight',
          backgroundWait: trustedState.backgroundWait,
          seenDeliveryEventIds: trustedState.seenEventIds,
          effectiveModel: body.effectiveModel ? String(body.effectiveModel).slice(0, 80) : (node.effectiveModel || ''),
        };
        const targetIds = Array.isArray(latest.targetHostIds) ? latest.targetHostIds : Object.keys(nodes);
        return {
          patch: { nodes, status: deriveWorkOrderStatus(nodes, targetIds, latest.appends || []) },
          result: { shouldPostSummary: false, inFlightWait: true },
        };
      }
      if (trustedState.isDuplicate || (message.workOrderWait && trustedState.phase !== 'failed_or_timed_out')) return { abort: true };

      const appends = Array.isArray(latest.appends) ? [...latest.appends] : [];
      const promotedAppend = promoteQueuedAppend(latest, appends, hostAuth.hostId, sessionId, nowIso);
      const legacyPromotion = promotedAppend && !promotedAppend.execSessionId;
      const waitExpired = trustedState.reason === 'background_wait_deadline_exceeded';
      const executionFailed = trustedState.phase === 'failed_or_timed_out';
      const resolvedNodeStatus = waitExpired || trustedState.reason === 'execution_timed_out'
        ? WORK_ORDER_NODE_STATUSES.TIMED_OUT
        : executionFailed ? WORK_ORDER_NODE_STATUSES.FAILED : terminalNodeStatus;
      const resolvedNodeError = waitExpired ? '后台等待（Critic/CI）超过最大时限，已转入有界恢复。' : terminalError;
      const deliveryEvidence = resolvedNodeStatus === WORK_ORDER_NODE_STATUSES.COMPLETED && !resolvedNodeError
        ? (message.deliveryEvidenceResolved === true ? message.deliveryEvidence ?? null
          : extractWorkOrderDeliveryEvidence(receipt, latest, { sessionId, turnId: node.turnId }))
        : null;
      const resultArtifact = executionFailed ? null : buildResultArtifactRef({
        sessionId,
        messageId: message.messageId,
        createdAt: message.createdAt || nowIso,
        content: resultText,
        previewLength: 2400,
      });
      const nextNode = {
        ...node,
        status: legacyPromotion
          ? WORK_ORDER_NODE_STATUSES.RUNNING
          : resolvedNodeStatus,
        deliveryPhase: trustedState.phase,
        backgroundWait: null,
        seenDeliveryEventIds: trustedState.seenEventIds,
        turnId: legacyPromotion ? promotedAppend.turnId : node.turnId,
        activeAppendId: legacyPromotion ? promotedAppend.appendId : '',
        completedAt: nowIso,
        effectiveModel: receipt.effectiveModel ? String(receipt.effectiveModel).slice(0, 80) : (node.effectiveModel || ''),
        resultPreview: executionFailed ? '' : resultText.trim().slice(0, 2400),
        ...(!executionFailed && resultText.trim().length > 2400 ? { resultTruncated: true, resultTotalChars: resultText.trim().length } : {}),
        receiptMessageId: executionFailed ? '' : (message.messageId || ''),
        resultArtifact: resultArtifact || null,
        error: resolvedNodeError,
        ...(silentRestart ? { interruptionKind: 'host_restart' } : {}),
        ...(orphanRecovery && receipt.failurePhase === 'orphan' && resolvedNodeError.startsWith(`${ORPHAN_RUNNING_REASON}:`)
          ? { failureReason: ORPHAN_RUNNING_REASON } : {}),
      };
      nodes[hostAuth.hostId] = nextNode;
      const targetIds = Array.isArray(latest.targetHostIds) ? latest.targetHostIds : Object.keys(nodes);
      const nextStatus = deriveWorkOrderStatus(nodes, targetIds, appends);
      const allTerminal = targetIds.every((hid) => nodes[hid] && TERMINAL_NODE_STATUSES.has(nodes[hid].status));
      const batchAttempt = Number(latest.batchAttempt || 1);
      const shouldPostSummary = Boolean((allTerminal || promotedAppend) && Number(latest.summaryAttempt || 0) < batchAttempt);
      return {
        patch: {
          nodes,
          ...(appends.length > 0 ? { appends } : {}),
          status: nextStatus,
          ...(deliveryEvidence || latest.deliveryEvidence ? { deliveryEvidence } : {}),
          ...(nextStatus === WORK_ORDER_NODE_STATUSES.COMPLETED ? { verificationPrecheck: null } : {}),
          ...(shouldPostSummary ? { summaryAttempt: batchAttempt } : {}),
        },
        result: { shouldPostSummary, waitExpired },
      };
    },
  );

  if (woResult && silentRestart) {
    await recordAnomaly(store, {
      category: 'silent_work_order_stalled', source: 'work_order_liveness', memberId: session.memberId,
      sessionId, workOrderId: session.workOrderId, hostId: hostAuth.hostId,
      signalKey: `${session.workOrderId}:${body.turnId}`, message: 'Silent execution lost after host restart',
      sample: silentStall,
    });
  }
  // Keep the active turn available for heartbeat replay until the ledger has accepted the receipt.
  if (body.turnId && (!message.workOrderWait || woResult?.waitExpired || woResult?.completedAppend)) await settleQueue();
  if (woResult && !woResult.inFlightWait && body.turnId && !message.workOrderWait && !orphanRecovery) {
    void scheduleWorkOrderClaim(store, hostAuth.hostId, isFailureReply ? 'turn.error' : 'turn.done',
      `turn:${sessionId}:${body.turnId}`);
  }
  if (updatedWo) {
    await sendToGroup({
      group: sessionGroup(session.workOrderRoomId),
      message: buildEnvelope(
        EVENT_TYPES.ROOM_WORK_ORDER,
        { workOrder: updatedWo, summary: summarizeWorkOrder(updatedWo) },
        { sessionId: session.workOrderRoomId, hostId: hostAuth.hostId },
      ),
    }).catch(() => {});

    if (woResult && woResult.shouldPostSummary) {
      await postWorkOrderSummaryToRoom(store, session.workOrderRoomId, updatedWo).catch(() => {});
    }
    if (woResult && woResult.completedAppend) {
      await postWorkOrderAppendSummaryToRoom(
        store,
        session.workOrderRoomId,
        updatedWo,
        woResult.completedAppend,
        woResult.completedAppendIndex || 1,
      ).catch(() => {});
    }
    const continued = !message.workOrderWait || woResult?.waitExpired || woResult?.completedAppend
      ? await resumePendingAppendDispatch(store, updatedWo, hostAuth.hostId, sessionId) : updatedWo;
    await settleWorkOrderFollowupAndVerification(store, session.workOrderRoomId, continued);
    emitWorkOrderExecutionReceiptLifecycle(continued, { turnId: message?.turnId, sessionType: session?.type });
  }
}

function isHostOfflineBeyondGrace(hostRecord, startedAt, nowMs, graceMs) {
  if (hostRecord && hostRecord.lastSeenAt) {
    const lastSeenMs = Date.parse(hostRecord.lastSeenAt);
    if (Number.isFinite(lastSeenMs)) {
      return (nowMs - lastSeenMs) >= graceMs;
    }
  }
  const startedMs = startedAt ? Date.parse(startedAt) : NaN;
  return Number.isFinite(startedMs) && (nowMs - startedMs) >= graceMs;
}

async function settleWorkOrderFollowupAndVerification(store, roomId, order, nowMs = Date.now()) {
  let updated = order;
  try {
    if (order.dispatchedBySuperMasterSessionId && order.status !== WORK_ORDER_NODE_STATUSES.RUNNING) {
      const verification = await triggerSuperMasterWorkOrderVerification(store, roomId, order);
      if (verification?.workOrder) updated = verification.workOrder;
    }
  } finally {
    // Let synchronous failure routing claim triage before attempting a terminal wake.
    updated = await wakeTerminalFollowup(store, updated, nowMs);
  }
  return updated;
}

const APPEND_ACCESS_REVOKED = 'Append recovery cannot dispatch: the original requester or execution route is no longer authorized.';

async function dispatchStoredAppend(store, order, append, index) {
  const member = loadMembers().find((m) => m.memberId === append.requestedBy?.memberId);
  const room = await store.getSession(order.roomId);
  if (!room || !member) return { workOrder: order, accessDenied: true };
  // Dispatch rechecks the bound owner phase and execution session on every attempt.
  return dispatchWorkOrderAppendTurn(store, room, order, append, index + 1, member);
}

async function resumePendingAppendDispatch(store, order, hostId, sessionId, nowMs = Date.now()) {
  const index = (order.appends || []).findIndex((append) => append?.status === 'running'
    && append.dispatchStatus === 'pending' && !append.orphanRecoveryAttempts
    && findBoundAppend(order, hostId, sessionId, append.turnId) === append);
  if (index < 0 || !canRecoverRunningAppend(order) || executionHostFault(await store.getHost(hostId), nowMs)) return order;
  const append = order.appends[index];
  if (await findStoredAppendReceipt(store, order, append)) return order;
  const dispatch = await dispatchStoredAppend(store, order, append, index);
  if (!dispatch.accessDenied) return dispatch.workOrder;
  const result = await replayWorkOrderReceipt({
    params: { sessionId },
    json: async () => ({ turnId: append.turnId, role: 'system', status: 'failed', content: APPEND_ACCESS_REVOKED }),
  }, { authenticatedHost: { hostId }, store });
  if (result.status >= 400) throw new Error(`Could not settle undeliverable append ${append.appendId}: ${result.jsonBody.error}`);
  return store.getWorkOrder(order.roomId, order.workOrderId);
}

async function reconcileOrphanedWorkOrderAppend(store, order, append, host, nowMs) {
  const { hostId, sessionId } = appendTarget(order, append);
  const settle = async (body, receipt = null) => {
    const result = await replayWorkOrderReceipt({ params: { sessionId }, json: async () => body }, {
      authenticatedHost: { hostId }, persistedMessage: receipt, store,
    });
    if (result.status >= 400) throw new Error(`Could not reconcile append ${append.appendId}: ${result.jsonBody.error}`);
    const latest = await store.getWorkOrder(order.roomId, order.workOrderId);
    if (!latest) throw new Error('Work order disappeared during append recovery.');
    return latest;
  };
  const dispatch = async (current, pending, index) => {
    const result = await dispatchStoredAppend(store, current, pending, index);
    if (!result.accessDenied) return result.workOrder;
    return settle({
      turnId: pending.turnId, role: 'system', status: 'failed',
      content: APPEND_ACCESS_REVOKED,
    });
  };

  if (executionHostFault(host, nowMs)) return order;
  if (append.orphanRecoveryAttempts && append.dispatchStatus === 'pending') {
    const [session, heartbeat, pending] = await Promise.all([
      store.getSession(sessionId), store.getHost(hostId), store.getPendingTurn(hostId, append.turnId),
    ]);
    const active = session?.queueActiveTurns?.[append.turnId];
    if (heartbeat?.activeTurnIds?.includes(append.turnId) || active?.deliveredAt || pending) {
      return markAppendDispatchQueued(store, order, append);
    }
    // An unacknowledged registration may still be delivering. Let the heartbeat retire it before retrying.
    if (active || executionHostFault(heartbeat, nowMs) || !canObserveAbsence(heartbeat, sessionId, nowMs)) return order;
    return dispatch(order, append, order.appends.indexOf(append));
  }
  if (!appendOrphanReason(append, host, nowMs, sessionId)) return order;
  const claimed = await store.mutateWorkOrder(order.roomId, order.workOrderId, async (latest) => {
    const current = findBoundAppend(latest, hostId, sessionId, append.turnId);
    if (!canRecoverRunningAppend(latest)
      || current?.appendId !== append.appendId || current?.status !== 'running') return { abort: true };
    const [session, heartbeat] = await Promise.all([store.getSession(sessionId), store.getHost(hostId)]);
    const reason = appendOrphanReason(current, heartbeat, nowMs, sessionId);
    if (!reason || session?.workOrderId !== latest.workOrderId || session.workOrderRoomId !== latest.roomId
      || session.archivedAt || session.hostId !== hostId || session.queueActiveTurns?.[current.turnId]
      || session.superMasterActiveTurns?.[current.turnId]
      || session.queueOutbox?.some((entry) => entry.hostId === hostId && entry.turnId === current.turnId)
      || await store.getPendingTurn(hostId, current.turnId)) return { abort: true };
    const receipt = await findStoredAppendReceipt(store, latest, current);
    if (receipt) return { abort: true, result: { receipt } };
    if (!await canDeliverWorkOrderAppend(store, latest, current, current.requestedBy?.memberId)) {
      return { abort: true, result: { accessDenied: true } };
    }
    const attempts = current.orphanRecoveryAttempts || 0;
    if (attempts >= MAX_APPEND_ORPHAN_RECOVERIES) return { abort: true, result: { exhausted: true } };
    return {
      patch: reserveAppendRecovery(latest, current, attempts + 1, reason, nowMs),
      result: { index: latest.appends.indexOf(current) },
    };
  });
  if (claimed.result?.receipt) return settle(claimed.result.receipt, claimed.result.receipt);
  if (claimed.result?.accessDenied) return settle({
    turnId: append.turnId, role: 'system', status: 'failed', content: APPEND_ACCESS_REVOKED,
  });
  if (claimed.result?.exhausted) return settle({
    turnId: append.turnId, role: 'system', status: 'failed', failurePhase: 'orphan',
    content: `Append recovery exhausted after ${MAX_APPEND_ORPHAN_RECOVERIES} retries without a terminal receipt.`,
  });
  if (claimed.result?.index != null) {
    const { index } = claimed.result;
    return dispatch(claimed.workOrder, claimed.workOrder.appends[index], index);
  }
  return claimed.workOrder || order;
}

// Reconcile work-order liveness without enforcing a fixed wall-clock execution deadline.
async function reconcileWorkOrderLiveness(store, roomId, workOrder, nowMs = Date.now(), options = {}) {
  if (!store || !roomId || !workOrder || typeof store.mutateWorkOrder !== 'function') return workOrder;
  const graceMs = resolveWorkOrderOfflineGraceMs();
  let hostMap = options.hostMap;
  if (!hostMap) ({ hostMap } = await loadNodeAndHostMaps(store));
  if (options.silentHostId) return await reconcileSilentExecution(store, workOrder, options.silentHostId,
    hostMap.get(options.silentHostId), nowMs, replayWorkOrderReceipt) || workOrder;
  const settleUnregisteredTurn = async (entry, hostId, sessionId, allowAbsent) => {
    const { turnId, backgroundWait } = entry;
    if (!turnId || !sessionId || backgroundWait) return;
    const lost = (host) => {
      if (allowAbsent && isWorkOrderTurnOrphaned(host, entry, nowMs)) return ORPHAN_RUNNING_REASON;
      return reportedTurnState(host, turnId, nowMs, sessionId) === 'stalled' ? 'stalled' : '';
    };
    if (!lost(hostMap.get(hostId))) return;
    const [session, host, pending] = await Promise.all([
      store.getSession(sessionId), store.getHost(hostId), store.getPendingTurn(hostId, turnId),
    ]);
    // Queue registrations have their own confirmation and CAS before clearing an orphan.
    const reason = lost(host);
    if (!reason || pending || !session || session.archivedAt || session.queueActiveTurns?.[turnId]
      || session.superMasterActiveTurns?.[turnId]
      || session.queueOutbox?.some((item) => item.hostId === hostId && item.turnId === turnId)) return;
    if (reason === ORPHAN_RUNNING_REASON) {
      const messages = await store.listMessages(sessionId, 100);
      if (hasRecentWorkOrderTurnActivity(messages, turnId, nowMs, 100)
        || !isWorkOrderTurnOrphaned(await store.getHost(hostId), entry, nowMs)) return;
    }
    const result = await replayWorkOrderReceipt({ params: { sessionId }, json: async () => ({
      turnId, role: 'system', status: 'failed', failurePhase: 'orphan', zeroSideEffect: false,
      content: reason === ORPHAN_RUNNING_REASON
        ? `${ORPHAN_RUNNING_REASON}: 宿主机连续三次未报告此工单回合，已转入恢复。`
        : '宿主机仍报告此回合，但长时间没有执行进展，已回收停滞回合。',
    }) }, { authenticatedHost: { hostId }, orphanedAt: nowMs, store });
    if (result.status >= 400) throw new Error(`Could not reconcile work-order turn ${turnId}: ${result.jsonBody.error}`);
    return store.getWorkOrder(roomId, workOrder.workOrderId);
  };
  for (const append of (workOrder.appends || []).filter(isActiveAppend)) {
    const { hostId, sessionId } = appendTarget(workOrder, append);
    if (!hostId || !sessionId || !append.turnId) continue;
    const receipt = await findStoredAppendReceipt(store, workOrder, append);
    const waitExpired = Boolean(append.backgroundWait?.deadlineAt && nowMs >= Date.parse(append.backgroundWait.deadlineAt));
    const livenessAnchor = append.backgroundWait?.lastHeartbeatAt || append.backgroundWait?.startedAt || append.startedAt || append.createdAt;
    const offline = (append.execSessionId || append.backgroundWait)
      && isHostOfflineBeyondGrace(hostMap.get(hostId), livenessAnchor, nowMs, graceMs);
    if (!receipt && append.status === 'running' && canRecoverRunningAppend(workOrder)) {
      if (append.dispatchStatus === 'pending' && !append.orphanRecoveryAttempts) {
        if (!offline && !waitExpired) workOrder = await resumePendingAppendDispatch(store, workOrder, hostId, sessionId, nowMs);
      } else {
        workOrder = await reconcileOrphanedWorkOrderAppend(store, workOrder, append, hostMap.get(hostId), nowMs);
      }
    }
    if (!receipt && append.status === 'running') {
      const reconciled = await settleUnregisteredTurn(append, hostId, sessionId, false);
      if (reconciled) {
        workOrder = reconciled;
        continue;
      }
    }
    if (options.appendOnly && !receipt) continue;
    if (!receipt && !offline && !waitExpired) continue;
    const result = await replayWorkOrderReceipt({ params: { sessionId }, json: async () => receipt || {
      turnId: append.turnId, role: 'system', status: 'failed',
      content: waitExpired
        ? '后台等待（Critic/CI）超过最大时限，已转入有界恢复。'
        : `宿主机离线（超过 ${formatOfflineGraceDuration(graceMs)} 无心跳）`,
    } }, {
      authenticatedHost: { hostId }, persistedMessage: receipt, store,
    });
    if (result.status >= 400) throw new Error(`Could not reconcile work-order append ${append.appendId}: ${result.jsonBody.error}`);
    workOrder = await store.getWorkOrder(roomId, workOrder.workOrderId);
    if (!workOrder) throw new Error('Work order disappeared during append reconciliation.');
  }
  if (options.appendOnly) return workOrder;
  const nodes = workOrder.nodes && typeof workOrder.nodes === 'object' ? workOrder.nodes : {};
  const runningEntries = Object.entries(nodes).filter(([, n]) => n && n.status === WORK_ORDER_NODE_STATUSES.RUNNING);
  if (runningEntries.length === 0) return workOrder;

  for (const [hostId, node] of runningEntries) {
    workOrder = await reconcileSilentExecution(store, workOrder, hostId, hostMap.get(hostId), nowMs, replayWorkOrderReceipt)
      || await settleUnregisteredTurn(node, hostId, node.execSessionId, true) || workOrder;
  }
  const needsRecovery = runningEntries.some(([hid, n]) => {
    const waitExpired = Boolean(n.backgroundWait?.deadlineAt && nowMs >= Date.parse(n.backgroundWait.deadlineAt));
    const livenessAnchor = n.backgroundWait?.lastHeartbeatAt || n.backgroundWait?.startedAt || n.startedAt;
    return waitExpired || isHostOfflineBeyondGrace(hostMap.get(hid) || null, livenessAnchor, nowMs, graceMs);
  });
  if (!needsRecovery) return workOrder;

  const nowIso = new Date(nowMs).toISOString();
  const graceLabel = formatOfflineGraceDuration(graceMs);
  const { workOrder: updated, result } = await store.mutateWorkOrder(roomId, workOrder.workOrderId, (latest) => {
    const latestNodes = latest.nodes && typeof latest.nodes === 'object' ? { ...latest.nodes } : {};
    const markedOffline = [];
    for (const [hid, n] of Object.entries(latestNodes)) {
      if (!n || n.status !== WORK_ORDER_NODE_STATUSES.RUNNING) continue;
      const waitExpired = Boolean(n.backgroundWait?.deadlineAt && nowMs >= Date.parse(n.backgroundWait.deadlineAt));
      const livenessAnchor = n.backgroundWait?.lastHeartbeatAt || n.backgroundWait?.startedAt || n.startedAt;
      if (waitExpired || isHostOfflineBeyondGrace(hostMap.get(hid) || null, livenessAnchor, nowMs, graceMs)) {
        latestNodes[hid] = {
          ...n,
          status: waitExpired ? WORK_ORDER_NODE_STATUSES.TIMED_OUT : WORK_ORDER_NODE_STATUSES.OFFLINE,
          deliveryPhase: 'failed_or_timed_out',
          backgroundWait: null,
          error: waitExpired
            ? '后台等待（Critic/CI）超过最大时限，已转入有界恢复。'
            : `宿主机离线（超过 ${graceLabel} 无心跳）`,
          completedAt: nowIso,
        };
        markedOffline.push({ hostId: hid, turnId: n.turnId || '', execSessionId: n.execSessionId || '' });
      }
    }
    if (markedOffline.length === 0) return { abort: true };
    const targetIds = Array.isArray(latest.targetHostIds) ? latest.targetHostIds : Object.keys(latestNodes);
    const nextStatus = deriveWorkOrderStatus(latestNodes, targetIds, latest.appends);
    const allTerminal = targetIds.every((hid) => latestNodes[hid] && TERMINAL_NODE_STATUSES.has(latestNodes[hid].status));
    const batchAttempt = Number(latest.batchAttempt || 1);
    const shouldPostSummary = Boolean(allTerminal && Number(latest.summaryAttempt || 0) < batchAttempt);
    return {
      patch: {
        nodes: latestNodes,
        status: nextStatus,
        ...(shouldPostSummary ? { summaryAttempt: batchAttempt } : {}),
      },
      result: { markedOffline, shouldPostSummary },
    };
  });

  if (!result || !updated) return workOrder;

  for (const target of result.markedOffline) {
    if (target.turnId && target.execSessionId) await clearWorkOrderTurnDispatch(store, target);
  }
  await sendToGroup({
    group: sessionGroup(roomId),
    message: buildEnvelope(
      EVENT_TYPES.ROOM_WORK_ORDER,
      { workOrder: updated, summary: summarizeWorkOrder(updated) },
      { sessionId: roomId },
    ),
  }).catch(() => {});

  if (result.shouldPostSummary) {
    await postWorkOrderSummaryToRoom(store, roomId, updated).catch(() => {});
  }
  return settleWorkOrderFollowupAndVerification(store, roomId, updated, nowMs);
}

const reconcileWorkOrderTimeout = reconcileWorkOrderLiveness;

function resolveWorkOrderNodeWorkspace({
  hostId,
  hostInfo,
  hostRecord,
  agentNode,
  member,
  projectRepo,
  overrideWorkspaceId = '',
}) {
  const isOwner = Boolean(member && member.role === ROLES.OWNER);
  const hiddenMap = (agentNode && agentNode.hiddenWorkspaces && typeof agentNode.hiddenWorkspaces === 'object')
    ? agentNode.hiddenWorkspaces
    : {};
  const hiddenForMember = (!isOwner && member && Array.isArray(hiddenMap[member.memberId]))
    ? hiddenMap[member.memberId]
    : [];
  const tree = (hostRecord && Array.isArray(hostRecord.workspaceTree)) ? hostRecord.workspaceTree : [];

  if (overrideWorkspaceId && projectRepo && projectRepo.repo) {
    const match = matchWorkspaceForRepo(
      tree.filter((ws) => ws && String(ws.workspaceId) === overrideWorkspaceId),
      projectRepo.repo,
      { preferredWorkspaceId: overrideWorkspaceId, hiddenWorkspaceIds: hiddenForMember },
    );
    if (match.status !== 'ready') {
      return {
        ready: false,
        reason: '指定工作区不属于目标节点、无权访问或未匹配项目仓库（不自动切换目录）',
        workspaceId: '',
        workspaceTitle: '',
        workspacePath: '',
        matchedGit: null,
      };
    }
    return {
      ready: true,
      reason: '',
      workspaceId: String(match.matched.workspaceId),
      workspaceTitle: String(match.matched.title || match.matched.workspaceId).slice(0, 60),
      workspacePath: match.matched.path.trim().slice(0, 260),
      matchedGit: match.matched.git || null,
    };
  }

  if (projectRepo && projectRepo.repo) {
    const repoCheck = checkParticipantRepoDispatchReady(hostInfo, projectRepo);
    if (!repoCheck.ready) {
      return {
        ready: false,
        reason: repoCheck.reason,
        workspaceId: '',
        workspaceTitle: '',
        workspacePath: '',
        matchedGit: null,
      };
    }
    return {
      ready: true,
      reason: '',
      workspaceId: hostInfo.workspaceId || '',
      workspaceTitle: hostInfo.workspaceTitle || '',
      workspacePath: hostInfo.workspacePath || '',
      matchedGit: hostInfo.matchedGit || null,
    };
  }

  const chosenId = String(overrideWorkspaceId || (hostInfo && hostInfo.workspaceId) || '').trim().slice(0, 80);
  if (!chosenId || chosenId === '__ungrouped__') {
    return {
      ready: true,
      reason: '',
      workspaceId: '',
      workspaceTitle: '默认隔离目录',
      workspacePath: '',
      matchedGit: null,
    };
  }
  if (hiddenForMember.includes(chosenId)) {
    return {
      ready: false,
      reason: '无权访问该节点配置的工作目录',
      workspaceId: '',
      workspaceTitle: '',
      workspacePath: '',
      matchedGit: null,
    };
  }
  if (tree.length > 0) {
    const matchedWs = tree.find((w) => w && String(w.workspaceId) === chosenId);
    if (!matchedWs || !matchedWs.path || typeof matchedWs.path !== 'string') {
      return {
        ready: false,
        reason: '本机工作区不存在或未匹配（不自动切换目录）',
        workspaceId: '',
        workspaceTitle: '',
        workspacePath: '',
        matchedGit: null,
      };
    }
    return {
      ready: true,
      reason: '',
      workspaceId: String(matchedWs.workspaceId),
      workspaceTitle: String(matchedWs.title || matchedWs.workspaceId).slice(0, 60),
      workspacePath: matchedWs.path.trim().slice(0, 260),
      matchedGit: matchedWs.git || null,
    };
  }
  return {
    ready: true,
    reason: '',
    workspaceId: chosenId,
    workspaceTitle: (hostInfo && hostInfo.workspaceTitle) || chosenId,
    workspacePath: (hostInfo && hostInfo.workspacePath) || '',
    matchedGit: (hostInfo && hostInfo.matchedGit) || null,
  };
}

async function handleListWorkOrders(request) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) return { status: 400, jsonBody: { error: 'Missing sessionId' } };

  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };
  const projectLead = session.sessionRole === PROJECT_COORDINATOR_ROLE;
  if (!isWorkOrderOwnerSession(session) && !projectLead) {
    return { status: 400, jsonBody: { error: '仅群聊讨论室或 Super Master 会话支持派单工作台。' } };
  }
  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  const actor = await authenticateWorkOrderActor(request, store, session, {
    requireSourceMessage: false,
    allowProjectHistory: true,
    nodeMap,
    verifierAction: 'read',
  });
  if (!actor.ok) {
    return { status: actor.status, jsonBody: { error: actor.error, code: actor.code } };
  }
  const member = actor.member;

  const query = request.query?.get ? request.query : new URL(request.url || 'http://localhost/').searchParams;
  const compact = ['1', 'true'].includes(query.get('compact'));
  const status = query.get('status') ?? 'all';
  if (!['active', 'terminal', 'all', 'queued_blocked'].includes(status)) {
    return { status: 400, jsonBody: { error: 'status must be active, terminal, all, or queued_blocked', code: 'INVALID_STATUS_FILTER' } };
  }
  const queueOnly = status === 'queued_blocked';
  const rawLimit = query.get('limit');
  if (rawLimit != null && !/^(?:[1-9]|[1-4][0-9]|50)$/.test(rawLimit)) {
    return { status: 400, jsonBody: { error: 'limit must be an integer from 1 to 50', code: 'INVALID_LIMIT' } };
  }
  const limit = rawLimit == null ? (compact ? 12 : 50) : Number(rawLimit);
  const legacyView = rawLimit == null && !query.has('compact') && !query.has('status');
  const rawList = typeof store.listWorkOrders === 'function' ? await store.listWorkOrders(sessionId, 50, { includeAll: true }) : [];
  const nowMs = Date.now();
  const workOrders = [];
  const legacyOrders = legacyView ? [] : null;
  const seenWorkOrderIds = new Set();
  const seenExecSessionIds = new Set();
  const legacyWorkOrderIds = legacyView ? new Set() : seenWorkOrderIds;
  const legacyExecSessionIds = legacyView ? new Set() : seenExecSessionIds;
  for (const [index, wo] of rawList.entries()) {
    if (actor.project && (isInternalWorkOrder(wo) || !(actor.actorType === 'member'
      ? projectLedgerContainsOrder(actor.project, session, wo) : projectOwnsOrder(actor.project, wo, session)))) continue;
    if (queueOnly && wo.status !== 'queued_blocked') continue;
    const reconciled = (projectLead && session.archivedAt) || (status === 'all' && index >= 50)
      ? wo
      : await reconcileWorkOrderLiveness(store, sessionId, wo, nowMs, { hostMap }).catch(() => wo);
    if (!reconciled) continue;
    workOrders.push(reconciled);
    const legacyVisible = legacyOrders && index < 50;
    if (legacyVisible) legacyOrders.push(reconciled);
    if (reconciled.workOrderId) {
      seenWorkOrderIds.add(reconciled.workOrderId);
      if (legacyVisible) legacyWorkOrderIds.add(reconciled.workOrderId);
    }
    if (reconciled.nodes && typeof reconciled.nodes === 'object') {
      for (const n of Object.values(reconciled.nodes)) {
        if (n && n.execSessionId) {
          seenExecSessionIds.add(n.execSessionId);
          if (legacyVisible) legacyExecSessionIds.add(n.execSessionId);
        }
      }
    }
  }

  let totalLegacyCount = workOrders.length;
  const hasBackingOrder = (s, orderIds, execIds) => execIds.has(s.sessionId) || orderIds.has(s.workOrderId);
  // Fallback recovery: also include any persisted backing/dispatched sessions linked via
  // workOrderRoomId or sourceSessionId so room<->dispatch associations survive page refresh
  // even for legacy single-session dispatches or if a wo_ record was missing.
  if (!actor.project && !queueOnly && typeof store.listSessionsForMember === 'function') {
    const allSessions = await store.listSessionsForMember(member.memberId, member.role === ROLES.OWNER).catch(() => []);
    const linkedSessions = allSessions.filter((s) => (
      s
      && s.kind !== 'room'
      && s.sessionRole !== PROJECT_COORDINATOR_ROLE
      && (s.workOrderRoomId === sessionId || s.sourceSessionId === sessionId)
      && !hasBackingOrder(s, legacyWorkOrderIds, legacyExecSessionIds)
    ));
    const grouped = new Map();
    for (const s of linkedSessions) {
      const groupId = s.workOrderId || `legacy_${s.sessionId}`;
      if (!grouped.has(groupId)) grouped.set(groupId, []);
      grouped.get(groupId).push(s);
    }
    for (const [woId, groupSessions] of grouped.entries()) {
      const first = groupSessions[0];
      const nodes = {};
      const targetHostIds = [];
      for (const s of groupSessions) {
        const hid = s.hostId || 'unknown';
        if (!targetHostIds.includes(hid)) targetHostIds.push(hid);
        const hRec = hostMap.get(hid) || null;
        const nodeRec = nodeMap.get(hid) || null;
        nodes[hid] = {
          hostId: hid,
          displayName: (nodeRec && nodeRec.displayName) || (hRec && hRec.displayName) || hid,
          adapterType: (nodeRec && nodeRec.adapterType) || (hRec && hRec.adapterType) || (s.agentType === 'copilot' ? 'copilot-cli' : 'dsh'),
          machine: (hRec && hRec.machine) || '',
          model: '',
          workspaceTitle: s.workspaceTitle || '',
          workspacePath: s.workspacePath || '',
          execSessionId: s.sessionId,
          turnId: '',
          attempt: 1,
          status: WORK_ORDER_NODE_STATUSES.COMPLETED,
          startedAt: s.createdAt || '',
          deadlineAt: '',
          completedAt: s.updatedAt || s.createdAt || '',
          effectiveModel: '',
          resultPreview: s.lastMessagePreview || '',
          error: '',
        };
      }
      if (legacyOrders && groupSessions.some((s) => !hasBackingOrder(s, seenWorkOrderIds, seenExecSessionIds))) {
        totalLegacyCount += 1;
      }
      (legacyOrders || workOrders).push({
        workOrderId: woId,
        roomId: sessionId,
        title: String(first.title || '派单任务').replace(/^\[派单\]\s*/, ''),
        prompt: '',
        sourceMessageId: '',
        sourceTurnId: first.sourceTurnId || '',
        sourceSnippet: '',
        createdAt: first.createdAt || '',
        updatedAt: first.updatedAt || first.createdAt || '',
        status: WORK_ORDER_NODE_STATUSES.COMPLETED,
        configSnapshot: {
          executionMode: resolveDefaultExecutionMode(),
          projectRepo: session.projectRepo || null,
          nodes: {},
        },
        targetHostIds,
        nodes,
        batchAttempt: 1,
        recoveredFromSession: true,
      });
    }
  }

  const visible = legacyOrders || workOrders;
  visible.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const contextualOrder = (order) => normalizeContextualOrder(session, order);
  const mayProject = (order) => canAccessWorkOrder(member, order, nodeMap);
  let projector;
  if (!actor.project && (status === 'active' || status === 'terminal') && isVisibleWorkOrderOwner(member, session, nodeMap)
    && visible.some((order) => isFailedHistory(order) && isActiveWorkOrderForStatus(order) && mayProject(order))) {
    const owners = (await store.listSessionsForMember(member.memberId, member.role === 'owner'))
      .filter((owner) => owner.sessionId !== sessionId && isVisibleWorkOrderOwner(member, owner, nodeMap));
    const lists = await Promise.all(owners.map(async (owner) => (
      (await store.listWorkOrders(owner.sessionId, 200, { includeAll: true, projection: 'summary' }))
        .filter(mayProject).map((order) => normalizeContextualOrder(owner, order))
    )));
    projector = createWorkOrderInboxProjector([...visible.filter(mayProject).map(contextualOrder), ...lists.flat()],
      { includeBrief: false });
  }
  const matches = status === 'all' ? visible : visible.filter(
    (wo) => queueOnly ? wo.status === 'queued_blocked'
      : isActiveWorkOrderForStatus((projector && mayProject(wo) && projector.projectOne(contextualOrder(wo), nowMs)) || wo)
        === (status === 'active'),
  );
  // Optionless clients historically receive the first 50 stored records plus legacy recoveries.
  const page = legacyOrders ? matches : matches.slice(0, limit);
  const totalCount = legacyOrders ? totalLegacyCount : matches.length;
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: compact ? await compactWorkOrderStatusList(store, page, totalCount) : {
      workOrders: page,
      totalCount,
      truncated: totalCount > page.length,
      compact,
    },
  };
}

async function handleCreateWorkOrder(request) {
  return createWorkOrder(request);
}

const DISPATCH_RESERVATION_TTL_MS = 120_000;

function directFeatureRepo(session, actor, projectRepo) {
  return actor.delegatedBySuperMaster && session.sessionId === actor.superMasterSessionId
    && isInteractiveSuperMasterSession(session) && actor.sourceMessage?.role === 'user'
    ? normalizeRepo(projectRepo?.repo) : '';
}

function ownsFeatureSource(order, sourceMessageId, repo) {
  const awaitingCandidate = order?.status === 'queued_blocked' && order.queuedDispatchSpec?.candidateHostIds?.length;
  return (awaitingCandidate || order?.singleDeliveryExecutor === true || isUnifiedPremergeOrder(order)) && !order.independentTask
    && normalizeRepo(order.configSnapshot?.projectRepo?.repo) === repo
    && ((!order.continuationOf && !order.followupOf && !order.dependsOn?.length && order.sourceMessageId === sourceMessageId)
      || order.appends?.some((append) => append?.sourceMessageId === sourceMessageId));
}

const staleExecutor = () => ({ status: 409, jsonBody: {
  code: 'STALE_EXECUTOR_RESERVATION', error: 'The executor reservation expired or changed. Check get_task_status before retrying.',
} });

function ownsMerge(order, repo, contract) {
  const pr = order && verifiedPremergePr(order);
  return pr?.prNumber === contract.prNumber && pr.headSha === contract.headSha && normalizeRepo(pr.repo) === normalizeRepo(repo);
}

async function existingDelivery(store, member, nodeMap, owner) {
  if (!await canAccessWorkOrderTargets(store, member, owner, nodeMap)) {
    return { status: 403, jsonBody: { code: 'FORBIDDEN', error: 'Access to the original executor is required.' } };
  }
  return { status: 409, jsonBody: {
    code: 'UNIFIED_DELIVERY_EXISTS', roomId: owner.roomId, workOrderId: owner.workOrderId,
    error: `Use get_task_status for ${owner.workOrderId}. The Hub owns review, rework and merge. Use append_task for this feature, or independentTask=true only for a distinct objective.`,
  } };
}

const automationRouteRevoked = () => ({ status: 403, jsonBody: {
  code: 'AUTOMATION_ROUTE_REVOKED', error: 'The exact frozen execution session and workspace must remain authorized before delivery.',
} });

async function duplicateDispatchReceipt(store, member, nodeMap, order, {
  includeSummary = false, followupDisposition, room, automatic = false,
} = {}) {
  if ((room && !canMemberAccessSession(member, room, nodeMap.get(room.hostId), nodeMap))
    || !await canAccessWorkOrderTargets(store, member, order, nodeMap)) {
    return automatic ? automationRouteRevoked()
      : { status: 403, jsonBody: { code: 'FORBIDDEN', error: 'Access to the original dispatch is required.' } };
  }
  return { status: 200, headers: { 'Cache-Control': 'no-store' }, jsonBody: {
    workOrder: order, deduplicated: true,
    ...(includeSummary ? { summary: summarizeWorkOrder(order), queuedBlocked: order.status === 'queued_blocked' } : {}),
    ...(followupDisposition ? { followupDisposition } : {}),
  } };
}

async function reserveFeatureExecutor(store, member, nodeMap, { roomId, sourceMessageId, repo, workOrderId }) {
  // Keep the internal reservation outside the 120-character caller idempotency-key namespace.
  const key = `executor_${crypto.createHash('sha512').update(JSON.stringify([sourceMessageId, repo])).digest('hex')}`;
  const createdMs = Date.now();
  const leaseId = crypto.randomUUID();
  const claim = await store.reserveWorkOrderDispatch(roomId, key, { workOrderId, createdMs, leaseId }, {
    allowReplace: (prior) => !prior.committed && createdMs - prior.createdMs > DISPATCH_RESERVATION_TTL_MS,
  });
  if (claim.reserved) return { key, leaseId, expiresAt: createdMs + DISPATCH_RESERVATION_TTL_MS };
  const owner = claim.reservation?.workOrderId && await store.getWorkOrder(roomId, claim.reservation.workOrderId);
  if (ownsFeatureSource(owner, sourceMessageId, repo)) {
    if (owner.workOrderId === workOrderId) return {};
    return { error: await existingDelivery(store, member, nodeMap, owner) };
  }
  return { error: { status: 409, jsonBody: {
    code: 'WORK_ORDER_DISPATCH_IN_PROGRESS', error: 'This request is already assigning an executor. Check get_task_status.',
  } } };
}

async function releaseFeatureExecutor(store, roomId, { key, leaseId }, workOrderId) {
  try {
    await store.releaseWorkOrderDispatch(roomId, key, workOrderId, leaseId);
  } catch (error) {
    // A transient cleanup failure must not strand an already persisted turn before dispatch.
    console.warn('[work-order] Executor reservation cleanup deferred to expiry.', workOrderId, error.message);
  }
}

async function createWorkOrder(request, { automaticActor = null, recoveryLease, store = getStore() } = {}) {
  let sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) return { status: 400, jsonBody: { error: 'Missing sessionId' } };

  let session = await store.getSession(sessionId);
  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };
  if (!isWorkOrderOwnerSession(session)) {
    return { status: 400, jsonBody: { error: '仅群聊讨论室或 Super Master 会话支持发起派单。' } };
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }

  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  const actor = automaticActor || await authenticateWorkOrderActor(request, store, session, {
    requireSourceMessage: true,
    body,
    nodeMap,
    verifierAction: 'dispatch',
  });
  if (!actor.ok) {
    return { status: actor.status, jsonBody: { error: actor.error, code: actor.code } };
  }
  if (actor.routedOwner && session.sessionRole === ROUTED_FOLLOWUP_ROLE) {
    session = actor.routedOwner;
    sessionId = session.sessionId;
  }
  const member = actor.member;
  const project = actor.project || (automaticActor && await activeCoordinatorProject(store, session));
  if (isProjectCoordinator(session) && !project) return { status: 403, jsonBody: projectRoomDenial() };
  if (project && (body.roomId != null && body.roomId !== sessionId)) return { status: 403, jsonBody: projectRoomDenial() };
  if (automaticActor && (session.sessionRole === ROUTED_FOLLOWUP_ROLE
    || !canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap))) {
    return { status: 403, jsonBody: { code: 'FORBIDDEN', error: 'Automatic dispatch owner access is required.' } };
  }

  const prompt = String(body.prompt || '').trim().slice(0, automaticActor ? 24000 : 6000);
  if (!prompt) {
    return { status: 400, jsonBody: { error: '任务指令不能为空。' } };
  }

  const rawTargets = [];
  if (typeof body.targetHostId === 'string' && body.targetHostId.trim()) {
    rawTargets.push(body.targetHostId);
  }
  if (Array.isArray(body.targetHostIds)) {
    rawTargets.push(...body.targetHostIds);
  }
  const targetHostIds = Array.from(new Set(rawTargets.map((id) => sanitizeId(id)).filter(Boolean)));
  let candidateHostIds = null;
  if (body.candidateHostIds !== undefined) {
    const supplied = body.candidateHostIds;
    if (!(project || (actor.delegatedBySuperMaster && session.isSuperMaster)) || rawTargets.length
      || !Array.isArray(supplied) || supplied.length < 1 || supplied.length > 8
      || supplied.some((id) => typeof id !== 'string' || !sanitizeId(id) || sanitizeId(id) !== id)) {
      return { status: 400, jsonBody: { code: 'INVALID_ROUTING_CANDIDATES',
        error: 'Direct dispatch accepts 1–8 candidate host IDs instead of a pinned target.' } };
    }
    candidateHostIds = [...new Set(supplied)].filter((id) => canMemberAccessAgentNode(member, id, nodeMap.get(id) || null));
  }
  if (targetHostIds.length === 0 && !candidateHostIds) {
    return { status: 400, jsonBody: { error: '请选择 1 位执行人。' } };
  }
  if (targetHostIds.length > 1) {
    return { status: 400, jsonBody: { error: '派单仅支持指定 1 位执行人。' } };
  }
  let continuationOf;
  try {
    continuationOf = readWorkOrderContinuation(body, prompt);
  } catch (error) {
    return { status: 400, jsonBody: { code: 'INVALID_CONTINUATION', error: error.message } };
  }
  const leadContinuation = automaticActor && body.automationMeta?.kind === LEAD_TRIAGE_CONTINUATION
    ? body.automationMeta : null;
  const restartContinuation = automaticActor && body.automationMeta?.kind === HOST_RESTART_CONTINUATION
    ? body.automationMeta : null;
  const roomHostIds = session.kind === 'room' ? getRoomHostIds(session) : [];
  const roomParticipants = session.kind === 'room' && Array.isArray(session.participants) ? session.participants : [];
  for (const hid of targetHostIds) {
    if (session.kind === 'room') {
      const inRoomScope = roomHostIds.includes(hid) || roomParticipants.includes(hid);
      if ((actor.actorType === 'host' || (session.projectRepo && session.projectRepo.repo)) && !inRoomScope) {
        return {
          status: 403,
          jsonBody: {
            error: `目标节点 ${hid} 不在本群 Scope 内，已拒绝派单。`,
            code: 'SCOPE_VIOLATION',
          },
        };
      }
    }
    if (!canMemberAccessAgentNode(member, hid, nodeMap.get(hid) || null)) {
      if (continuationOf) return continuationFailure('forbidden');
      return { status: 403, jsonBody: { error: `无权派单给节点 ${hid}。`, code: 'FORBIDDEN' } };
    }
  }

  let bodyProjectRepo = null;
  if (body.projectRepo !== undefined && body.projectRepo !== null && body.projectRepo !== '') {
    try {
      bodyProjectRepo = normalizeProjectRepoInput(body.projectRepo);
    } catch (err) {
      return {
        status: 400,
        jsonBody: { error: (err && err.message) || 'projectRepo 格式无效。', code: 'INVALID_PROJECT_REPO' },
      };
    }
  }
  let effectiveProjectRepo = bodyProjectRepo || session.projectRepo || null;
  if (project) {
    const repo = normalizeProjectRepo(bodyProjectRepo?.repo || project.primaryRepo);
    if (!projectRepos(project).includes(repo)) {
      return { status: 403, jsonBody: { code: 'PROJECT_REPO_OUT_OF_SCOPE', error: 'Repository is outside this Project.' } };
    }
    effectiveProjectRepo = { ...normalizeGitRepoSpec(repo), ...(bodyProjectRepo?.ref ? { ref: bodyProjectRepo.ref } : {}) };
  }
  const projectAdo = Boolean(project && effectiveProjectRepo?.repo.startsWith(`${ADO_HOST}/`));
  const projectGithubConfig = project && !projectAdo ? await loadGithubReadinessBindings(store, member) : null;
  const hostForWorkspace = (hostId) => {
    const host = hostMap.get(hostId) || null;
    return project && host ? mergeAgentWithHeartbeat(nodeMap.get(hostId), host, Date.now(), member, projectGithubConfig,
      { preserveReportedGitCapabilities: true }) : host;
  };
  let continuationRoot = null;
  let continuationSource = null;
  if (restartContinuation && !sameOrder(continuationOf, restartContinuation.source)) return continuationRevokedResponse(true);
  if (leadContinuation && !continuationOf) return continuationRevokedResponse(false);
  if (continuationOf) {
    const sourceSession = await store.getSession(continuationOf.roomId);
    if (project && (!sourceSession || !isReadableProjectPhase(project, sourceSession))) {
      return { status: 403, jsonBody: projectRoomDenial() };
    }
    if (!sourceSession || !canMemberAccessSession(member, sourceSession, nodeMap.get(sourceSession.hostId) || null, nodeMap)) {
      return continuationFailure('forbidden');
    }
    continuationSource = await store.getWorkOrder(continuationOf.roomId, continuationOf.workOrderId);
    if (!continuationSource || (project && !projectOwnsOrder(project, continuationSource, sourceSession))) return continuationFailure('not_found');
    const sourceTargets = continuationSource.targetHostIds || Object.keys(continuationSource.nodes || {});
    if (sourceTargets.some((id) => !canMemberAccessAgentNode(member, id, nodeMap.get(id) || null))) {
      return continuationFailure('forbidden');
    }
    if (String(continuationSource.configSnapshot?.projectRepo?.repo || '').toLowerCase()
      !== String(effectiveProjectRepo?.repo || '').toLowerCase()) {
      return { status: 409, jsonBody: { code: 'CONTINUATION_SCOPE_MISMATCH', error: 'A continuation must retain the original repository.' } };
    }
    try { continuationRoot = await loadBoundedPivotRoot(store, continuationSource); } catch (error) {
      console.warn('[super-master] Continuation lineage unavailable', error.message);
      return { status: 409, jsonBody: { code: 'CONTINUATION_LINEAGE_UNAVAILABLE', error: 'Cannot verify the original pivot budget. Restore the source record before continuing.' } };
    }
  }

  const rawMode = String(body.executionMode || resolveDefaultExecutionMode()).toLowerCase();
  let executionMode = EXECUTION_MODES.includes(rawMode) ? rawMode : resolveDefaultExecutionMode();
  // Never escalate beyond host/member role boundaries (e.g. kid role cannot use autopilot)
  if (member.role === ROLES.KID && executionMode === 'autopilot') {
    executionMode = 'hitl';
  }
  const rawWorkOrderEffort = body.reasoningEffort !== undefined && body.reasoningEffort !== null
    ? String(body.reasoningEffort).trim().toLowerCase()
    : '';
  if (rawWorkOrderEffort && !CONCRETE_REASONING_EFFORTS.includes(rawWorkOrderEffort)) {
    return {
      status: 400,
      jsonBody: {
        error: `工单推理深度（reasoningEffort）无效（仅支持 ${CONCRETE_REASONING_EFFORTS.join(' / ')}）。`,
        code: 'INVALID_REASONING_EFFORT',
      },
    };
  }
  if (continuationSource && isExecutionModeEscalation(executionMode, continuationSource.configSnapshot?.executionMode || 'hitl')) {
    return { status: 403, jsonBody: { code: 'EXECUTION_MODE_ESCALATION_BLOCKED', error: 'A continuation cannot increase the original execution mode.' } };
  }

  const title = String(body.title || '派单任务').trim().slice(0, 80) || '派单任务';
  const sourceMessageId = actor.sourceMessage?.messageId || String(body.sourceMessageId || '').trim().slice(0, 80);
  const sourceTurnId = String(body.sourceTurnId || '').trim().slice(0, 80);
  const sourceSnippet = String(body.sourceSnippet || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  let workspaceOverrides = (body.workspaceOverrides && typeof body.workspaceOverrides === 'object' && !Array.isArray(body.workspaceOverrides))
    ? { ...body.workspaceOverrides }
    : {};
  const explicitWorkspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim().slice(0, 120) : '';
  if (explicitWorkspaceId) {
    for (const hid of targetHostIds) {
      if (!workspaceOverrides[hid]) {
        workspaceOverrides[hid] = explicitWorkspaceId;
      }
    }
  }
  const modelOverrides = (body.modelOverrides && typeof body.modelOverrides === 'object' && !Array.isArray(body.modelOverrides))
    ? body.modelOverrides
    : {};
  const isSuperMasterDispatch = Boolean(project || actor.delegatedBySuperMaster || session.isSuperMaster);
  const delegated = Boolean(actor.delegatedBySuperMaster || (project && actor.actorType === 'host'));
  const superMasterPolicy = isSuperMasterDispatch ? await loadSuperMasterPolicy(store, member) : null;
  const delegationConfirmed = Boolean(actor.delegatedBySuperMaster && body.explicitApproval === true);

  // Constrained-autonomy execution gate (phase, lead-only/permissions, stopped state, high-risk explicit approval)
  if (delegated) {
    const policyCheck = await checkSuperMasterPolicyGate(store, { ...actor, delegatedBySuperMaster: true },
      'dispatch_task', delegationConfirmed && !project, superMasterPolicy);
    if (!policyCheck.allowed) {
      return {
        status: policyCheck.status,
        jsonBody: {
          error: policyCheck.error,
          code: policyCheck.code,
          action: policyCheck.action,
          decision: policyCheck.decision,
        },
      };
    }
  }

  const gate = evaluateDispatchGate({
    session,
    executionMode,
    taskType: body.taskType,
    prompt,
    riskActions: body.riskActions,
    dispatchSource: actor.dispatchSource,
    requestedByHostId: actor.requestedByHostId,
    delegatedBySuperMaster: delegated,
    explicitApproval: actor.actorType === 'host' ? false : body.explicitApproval,
    allowStoppedOverride: actor.actorType === 'host' ? false : Boolean(body.allowStoppedOverride),
  });
  if (!gate.allowed) {
    return {
      status: gate.status || 403,
      jsonBody: {
        error: gate.error,
        code: gate.code,
        ...(gate.detectedHighRiskActions && gate.detectedHighRiskActions.length > 0
          ? { detectedHighRiskActions: gate.detectedHighRiskActions }
          : {}),
      },
    };
  }

  const taskType = gate.taskType;
  if (taskType === 'review' && requiresRepoWrite(executionMode)) executionMode = 'readonly';
  const isWriteTask = requiresRepoWrite(executionMode);
  const projectWorkspaceRejection = (hostRecord, agentNode, wsCheck) => {
    if (!project) return null;
    if (!agentNode || agentNode.enabled === false || agentNode.disabled === true
      || !matchingProjectWorkspaces(hostRecord, effectiveProjectRepo.repo)
        .some((workspace) => workspace.workspaceId === wsCheck.workspaceId && workspace.path === wsCheck.workspacePath)) {
      return { status: 409, jsonBody: { code: 'NO_MATCHING_WORKSPACE', error: 'Target has no matching registered Project workspace.' } };
    }
    if (projectAdo && executionMode !== 'readonly' && !hasVerifiedWriteReadiness(wsCheck.matchedGit, true)) {
      return { status: 409, jsonBody: { code: 'TARGET_WORKSPACE_PUSH_UNVERIFIED', error: 'Azure DevOps push readiness has not been verified for this workspace.' } };
    }
    return null;
  };
  const requiredToolchains = normalizeRequiredToolchains(body.requiredToolchains ?? continuationSource?.configSnapshot?.requiredToolchains);
  if (!requiredToolchains || (Object.hasOwn(body, 'requiredToolchains') && (!candidateHostIds || body.requiredToolchains === null))) {
    return { status: 400, jsonBody: { code: 'INVALID_REQUIRED_TOOLCHAINS',
      error: 'requiredToolchains accepts az and/or playwright with candidateHostIds.' } };
  }
  const acceptanceCriteria = normalizeAcceptanceCriteria(body.acceptanceCriteria);
  let deliveryContract;
  try {
    deliveryContract = dispatchDeliveryContract(acceptanceCriteria);
  } catch (error) {
    return { status: 400, jsonBody: { code: 'INVALID_DELIVERY_CONTRACT', error: error.message } };
  }
  if (deliveryContract && (!isSuperMasterDispatch || projectAdo || taskType !== 'implementation'
    || executionMode === 'readonly' || !effectiveProjectRepo?.repo)) {
    return { status: 400, jsonBody: { code: 'INVALID_DELIVERY_CONTRACT', error: 'GitHub operation contracts require a writable, repository-bound Super Master implementation order.' } };
  }
  if (continuationSource && JSON.stringify(deliveryContract) !== JSON.stringify(continuationSource.configSnapshot?.deliveryContract || null)) {
    return { status: 400, jsonBody: { code: 'INVALID_DELIVERY_CONTRACT', error: 'A continuation must retain the original delivery contract.' } };
  }
  if (continuationSource && !retainsAcceptanceCriteria(continuationSource.acceptanceCriteria, acceptanceCriteria)) {
    return { status: 400, jsonBody: { code: 'CONTINUATION_CRITERIA_REQUIRED', error: 'A continuation must retain all original acceptance criteria.' } };
  }
  let capacityWait = false;
  if (candidateHostIds) {
    if (!effectiveProjectRepo?.repo || continuationOf || (isWriteTask && !['implementation', 'refactor'].includes(taskType))
      || explicitWorkspaceId || Object.keys(workspaceOverrides).length
      || Object.keys(modelOverrides).length) {
      return { status: 400, jsonBody: { code: 'INVALID_ROUTING_CANDIDATES',
        error: 'Load routing requires a repo-bound implementation, refactor or restricted execution mode without continuation or host-specific overrides.' } };
    }
    const githubConfig = project ? projectGithubConfig : isWriteTask ? await loadGithubReadinessBindings(store, member) : null;
    const routeNowMs = Date.now();
    const strictGate = evaluateStrictDelegationGate({ policy: superMasterPolicy, taskType, acceptanceCriteria, isSuperMasterDispatch });
    if (!strictGate.allowed) {
      const { status, allowed, ...details } = strictGate;
      return { status, jsonBody: details };
    }
    const { chosen, blockingTaintKeys, capacityBlockers } = selectDequeueHost({
      hostMap, nodeMap, roomSession: session, member, candidateHostIds, requiredToolchains,
      projectScoped: Boolean(project),
      targetRepo: effectiveProjectRepo, isWriteTask, nowMs: routeNowMs,
      mergeHost: (node, host) => mergeAgentWithHeartbeat(node, host, routeNowMs, member, githubConfig, {
        preserveReportedGitCapabilities: true,
      }),
    });
    capacityWait = !chosen && capacityBlockers.length > 0;
    if (!chosen && !capacityWait) {
      return { status: 409, jsonBody: { code: 'NO_QUALIFIED_ROUTING_HOST',
        error: blockingTaintKeys.length ? `No candidate is schedulable; cluster taints blocked eligible hosts: ${blockingTaintKeys.join(', ')}.`
          : isWriteTask ? 'No authorized candidate has healthy toolchains and verified push and PR capability for this repository.'
            : 'No authorized candidate has a matching workspace and is ready to run this order.',
        ...(blockingTaintKeys.length ? { blockingTaintKeys } : {}),
      } };
    }
    if (chosen) {
      targetHostIds.push(chosen.hostId);
      workspaceOverrides = { [chosen.hostId]: chosen.workspaceId };
    }
  }
  let followupSpec = null;
  const wakeOnTerminal = body.wakeOnTerminal === true;
  const rawFollowupInput = (body.followup !== undefined && body.followup !== null)
    ? { ...body.followup, ...(wakeOnTerminal ? { wakeOnTerminal: true } : {}) }
    : (wakeOnTerminal ? {
      precondition: { kind: project ? 'terminal' : 'verified' },
      nextGoal: String(body.nextGoal || '核对工单终态/验收/阻塞回执并决定后续动作').trim().slice(0, 500),
      wakeOnTerminal: true,
    } : null);
  if (rawFollowupInput) {
    try {
      followupSpec = normalizeFollowupSpec(rawFollowupInput, { boundRepo: effectiveProjectRepo?.repo || '' });
    } catch (err) {
      return { status: err.status || 400, jsonBody: { error: err.message, code: err.code || 'INVALID_FOLLOWUP_SPEC' } };
    }
  }
  const parentHook = continuationSource?.followupHook;
  let inheritedHook = null;
  if (body.followup == null && !(wakeOnTerminal && body.nextGoal != null)
    && parentHook?.ownerMemberId === member.memberId
    && parentHook.precondition && parentHook.nextGoal
    && ![FOLLOWUP_STATUSES.CANCELLED, FOLLOWUP_STATUSES.DISPOSED].includes(parentHook.status)
    && !parentHook.cancelledAt && !parentHook.disposedAt) {
    const owner = await resolveFollowupOwnerSession(store, continuationSource);
    if (owner?.memberId === member.memberId && isInteractiveSuperMasterSession(owner)
      && await canAccessLeadTriage(store, member, owner, continuationSource, nodeMap)) inheritedHook = parentHook;
  }
  const buildDispatchFollowup = (order, nowIso) => {
    const spec = inheritedHook ? {
      precondition: inheritedHook.precondition,
      nextGoal: inheritedHook.nextGoal,
      projectRepo: inheritedHook.projectRepo || effectiveProjectRepo?.repo,
      dedupeKey: crypto.createHash('sha256').update(JSON.stringify([
        inheritedHook.followupId || inheritedHook.dedupeKey, order.roomId, order.workOrderId,
      ])).digest('hex').slice(0, 24),
    } : followupSpec;
    if (!spec) return null;
    return buildInitialFollowupHook(order, spec, {
      ownerMemberId: inheritedHook?.ownerMemberId || member.memberId,
      ownerSuperMasterSessionId: inheritedHook?.ownerSuperMasterSessionId || order.dispatchedBySuperMasterSessionId
        || (session.isSuperMaster ? session.sessionId : ''),
      wakeOnTerminal: wakeOnTerminal || inheritedHook?.wakeOnTerminal,
      source: { originKind: actor.actorType === 'host' ? 'tool' : 'api',
        sourceMessageId, sourceTurnId, registeredByHostId: actor.hostId || '', registeredByMemberId: member.memberId },
      nowIso,
    });
  };

  const readonlyContradiction = !continuationOf ? detectReadonlyDispatchContradiction({ executionMode, taskType, title, prompt, acceptanceCriteria }) : null;
  if (readonlyContradiction?.contradictory) {
    return { status: 400, jsonBody: { error: readonlyContradiction.error, code: readonlyContradiction.code, matchedSignals: readonlyContradiction.matchedSignals, hint: readonlyContradiction.hint } };
  }
  // Native dependsOn[] + conflictScope / conflictPaths validation and persistent queued_blocked enqueue
  const depNorm = normalizeDependsOn(body.dependsOn, {
    defaultRoomId: sessionId,
    boundRepo: effectiveProjectRepo?.repo || '',
  });
  if (!depNorm.ok) {
    return { status: 400, jsonBody: { error: depNorm.error, code: depNorm.code } };
  }
  const normalizedDependsOn = depNorm.dependsOn;
  if (project && normalizedDependsOn.some((dependency) => dependency.roomId && dependency.roomId !== sessionId)) {
    return { status: 403, jsonBody: projectRoomDenial() };
  }
  const normalizedConflictScope = normalizeConflictScope(body.conflictScope);
  if (normalizedConflictScope === null) {
    return { status: 400, jsonBody: { error: 'Invalid conflictScope.', code: 'INVALID_CONFLICT_CONFIG' } };
  }
  const normalizedConflictPaths = normalizeConflictPaths(body.conflictPaths);
  if (normalizedConflictPaths === null) {
    return { status: 400, jsonBody: { error: 'Invalid conflictPaths (expected relative POSIX paths).', code: 'INVALID_CONFLICT_CONFIG' } };
  }
  const hasDependencyOrConflict = normalizedDependsOn.length > 0 || Boolean(normalizedConflictScope) || normalizedConflictPaths.length > 0;
  // Queue readiness changes over time; it must not change the identity of a dispatch.
  const dispatchIdentity = {
    roomId: sessionId, sourceMessageId, sourceTurnId, title, prompt,
    targetHostIds: candidateHostIds || targetHostIds, executionMode, taskType,
    requiredToolchains,
    dispatchKey: body.dispatchKey, deliveryContract, dependsOn: normalizedDependsOn,
    projectRepo: project ? normalizeProjectRepo(effectiveProjectRepo) : normalizeRepo(effectiveProjectRepo?.repo),
    querySourceTurn: !body.sourceMessageId && actor.sourceMessage?.turnId
      && (!sourceTurnId || sourceTurnId === actor.sourceMessage.turnId) ? actor.sourceMessage.turnId : '',
  };
  const continuationFields = continuationOf ? {
    continuationOf, boundedPivot: continuationRoot.boundedPivot || { count: 0 },
    ...(!automaticActor ? { explicitContinuation: true } : {}),
    ...(continuationRoot.timeoutContinuation ? { timeoutContinuation: continuationRoot.timeoutContinuation } : {}),
    verificationAttempts: continuationSource.verificationAttempts || 0,
    verificationHistory: continuationSource.verificationHistory || [],
    ...((continuationSource.triageAttempts || continuationSource.hostRestartRecoveryAttempts) ? {
      ...(continuationSource.triageAttempts ? {
        triageAttempts: continuationSource.triageAttempts,
        maxTriageAttempts: continuationSource.maxTriageAttempts,
      } : {}),
      ...(continuationSource.hostRestartRecoveryAttempts ? {
        hostRestartRecoveryAttempts: continuationSource.hostRestartRecoveryAttempts,
        maxHostRestartRecoveries: continuationSource.maxHostRestartRecoveries,
      } : {}),
      triageHistory: continuationSource.triageHistory || [],
    } : {}),
  } : {};
  const pivotRoot = (workOrderId) => continuationRoot
    ? { roomId: continuationRoot.roomId, workOrderId: continuationRoot.workOrderId }
    : { roomId: sessionId, workOrderId };
  const deliveryFields = (at) => deliveryContract ? {
    deliveryContract,
    deliveryContractAt: continuationSource?.configSnapshot?.deliveryContractAt || continuationSource?.createdAt || at,
  } : {};
  const memberPayload = {
    memberId: member.memberId,
    displayName: member.displayName,
    role: member.role,
    workspaceKey: member.workspaceKey,
    approvalPolicy: member.approvalPolicy,
    systemPromptHint: member.systemPromptHint,
  };
  const verificationTargets = (at) => targetHostIds.map((hid) => (
    mergeAgentWithHeartbeat(nodeMap.get(hid) || null, hostMap.get(hid) || null, at, member)
  ));
  const verificationForTargets = (targetHosts) => isSuperMasterDispatch ? explainVerificationStrategy({
    isSuperMasterWorkOrder: true, taskType, title, prompt, executionMode, deliveryContract, targetHosts,
    projectRepo: effectiveProjectRepo?.repo,
    parallelVerification: superMasterPolicy?.parallelVerification !== false,
  }) : {};
  let initialDependencyState = null;
  const capacityWaitState = (checkedAt) => ({
    status: 'waiting', blockers: [], waitingOn: 'host',
    reason: 'Dependencies satisfied; waiting for a schedulable host.', checkedAt,
  });
  if (hasDependencyOrConflict && !automaticActor) {
    const roomOrders = typeof store.listWorkOrders === 'function'
      ? await store.listWorkOrders(sessionId, 200, {
        includeAll: Boolean(normalizedDependsOn.length || deliveryContract?.state === 'pr_merged'),
      }) : [];
    const orderMap = new Map(roomOrders.filter((o) => o?.workOrderId && (!project || projectOwnsOrder(project, o)))
      .map((o) => [o.workOrderId, o]));
    const refCheck = validatePrerequisiteRefs(normalizedDependsOn, orderMap, {
      boundRepo: effectiveProjectRepo?.repo || '',
      roomId: sessionId,
      memberId: member.memberId,
    });
    if (!refCheck.ok) {
      return { status: 400, jsonBody: { error: refCheck.error, code: refCheck.code } };
    }
    const candidateWoId = `wo_${crypto.randomUUID().slice(0, 12)}`;
    const cycleCheck = detectDependencyCycle(candidateWoId, normalizedDependsOn, roomOrders);
    if (cycleCheck.hasCycle) {
      return {
        status: 400,
        jsonBody: {
          code: 'DEPENDENCY_CYCLE',
          error: `检测到循环依赖：${cycleCheck.cycle.join(' -> ')}`,
          cycle: cycleCheck.cycle,
        },
      };
    }
    const depEval = await evaluateWorkOrderDependencies({
      workOrderId: candidateWoId,
      roomId: sessionId,
      createdBy: { memberId: member.memberId },
      dependsOn: normalizedDependsOn,
      conflictScope: normalizedConflictScope,
      conflictPaths: normalizedConflictPaths,
      configSnapshot: { projectRepo: effectiveProjectRepo },
    }, { roomOrders, prReader: createDependencyPrReader({ signal: AbortSignal.timeout(8500) }) });
    const nowIsoQueued = new Date().toISOString();
    initialDependencyState = {
      status: depEval.state,
      blockers: depEval.blockers,
      reason: depEval.reason || '',
      checkedAt: nowIsoQueued,
    };
    if (depEval.state !== 'ready' && !candidateHostIds) {
      // Enforce target-host ACL, strict delegation gate, and idempotency deduplication before persisting queued_blocked.
      const queuedParticipantInfos = buildParticipantInfos(targetHostIds, hostMap, nodeMap, session.participantConfigs, {
        projectRepo: effectiveProjectRepo, member,
      });
      let queuedTarget;
      for (const hid of targetHostIds) {
        const pInfo = queuedParticipantInfos.find((p) => p.hostId === hid) || { hostId: hid, displayName: hid, adapterType: 'dsh' };
        const perm = canMemberDispatchHost(member, hid, pInfo, nodeMap);
        if (!perm.allowed) {
          if (continuationOf) return continuationFailure('forbidden');
          return { status: 403, jsonBody: { error: perm.reason || '无权派单给目标节点。', code: 'FORBIDDEN' } };
        }
        const hostRecord = hostMap.get(hid) || null;
        const agentNode = nodeMap.get(hid) || null;
        const wsCheck = resolveWorkOrderNodeWorkspace({
          hostId: hid, hostInfo: pInfo, hostRecord: hostForWorkspace(hid), agentNode, member,
          projectRepo: effectiveProjectRepo, overrideWorkspaceId: workspaceOverrides[hid] || (project ? pInfo.workspaceId : ''),
        });
        if (projectAdo && isWriteTask) {
          const rejection = projectWorkspaceRejection(hostRecord, agentNode, wsCheck);
          if (rejection) return rejection;
        }
        queuedTarget = { hostId: hid, workspaceId: wsCheck.workspaceId || workspaceOverrides[hid], workspacePath: wsCheck.workspacePath };
        const strictGate = evaluateStrictDelegationGate({
          policy: superMasterPolicy,
          taskType,
          acceptanceCriteria,
          targetNodeSnapshots: isWriteTask ? [{ hostId: hid, matchedGit: wsCheck.matchedGit }] : [],
          isSuperMasterDispatch,
        });
        if (!strictGate.allowed) {
          const { status, allowed, ...details } = strictGate;
          return { status, jsonBody: details };
        }
      }
      if (!continuationOf && deliveryContract?.state === 'pr_merged') {
        const owner = roomOrders.find((order) => ownsMerge(order, effectiveProjectRepo.repo, deliveryContract));
        if (owner) return existingDelivery(store, member, nodeMap, owner);
      }
      const queuedDispatchKeyInfo = computeDispatchKey({ ...dispatchIdentity, idempotencyKey: body.idempotencyKey });
      if (!continuationOf && queuedDispatchKeyInfo.key) {
        const existingDup = findDuplicateWorkOrder(roomOrders, queuedDispatchKeyInfo);
        if (existingDup) return duplicateDispatchReceipt(store, member, nodeMap, existingDup, {
          includeSummary: true, automatic: Boolean(automaticActor),
        });
      }

      let queuedWorkOrderId = candidateWoId;
      if (continuationOf) {
        const reservation = await reserveChild(queuedDispatchKeyInfo, queuedTarget, candidateWoId);
        if (reservation.response) return reservation.response;
        queuedWorkOrderId = reservation.workOrderId;
      }
      const queuedWo = buildQueuedOrder(queuedWorkOrderId, queuedDispatchKeyInfo, nowIsoQueued, targetHostIds);
      if (continuationOf) {
        const access = await authorizeContinuation(queuedTarget, queuedWo, explicitContinuationAccess(queuedWo));
        if (!access.ok) return continuationFailure(access.reason);
      }
      const savedQueued = await store.createWorkOrder(sessionId, queuedWo, continuationOf ? { ifAbsent: true } : undefined);
      if (!savedQueued) return continuationFailure('in_progress');
      if (continuationOf) await linkManualContinuation(store, savedQueued, nowIsoQueued);
      return publishQueuedOrder(savedQueued);
    }
  }
  const queueCandidateOrder = Boolean(candidateHostIds && (capacityWait
    || (initialDependencyState && initialDependencyState.status !== 'ready')));
  if (queueCandidateOrder) {
    targetHostIds.length = 0;
    if (!initialDependencyState || initialDependencyState.status === 'ready') {
      initialDependencyState = capacityWaitState(new Date().toISOString());
    }
  }

  function buildQueuedOrder(queuedWorkOrderId, queuedDispatchKeyInfo, nowIsoQueued, queuedHostIds, followupOf) {
    const queuedTitle = String(body.title || '').trim().slice(0, 120) || prompt.split(/\r?\n/)[0].slice(0, 80);
    const pinnedHostId = queuedHostIds[0];
    const queuedWo = {
      workOrderId: queuedWorkOrderId,
      roomId: sessionId,
      sourceMessageId,
      sourceTurnId,
      ...(body.independentTask === true ? { independentTask: true } : {}),
      pivotRoot: pivotRoot(queuedWorkOrderId),
      ownerKind: project ? 'project_coordinator' : session.isSuperMaster ? 'super_master' : 'room',
      ...(project ? { projectId: project.projectId } : {}),
      ...(queuedDispatchKeyInfo.key ? { dispatchKey: queuedDispatchKeyInfo.key } : {}),
      taskType,
      dispatchSource: gate.dispatchSource,
      title: queuedTitle,
      prompt,
      ...(acceptanceCriteria.length > 0 ? { acceptanceCriteria } : {}),
      ...(isSuperMasterDispatch ? {
        dispatchedBySuperMasterSessionId: project || session.isSuperMaster ? session.sessionId : (actor.superMasterSessionId || ''),
        ...verificationForTargets(verificationTargets(Date.parse(nowIsoQueued))),
        verificationStatus: 'pending_delivery',
        verificationEvidence: '',
        verificationAttempts: 0,
        verificationNotifiedAttempt: 0,
        verifiedAt: '',
      } : {}),
      ...continuationFields,
      ...(followupOf || continuationSource?.followupOf ? { followupOf: followupOf || continuationSource.followupOf } : {}),
      createdBy: {
        memberId: member.memberId,
        displayName: member.displayName || member.memberId,
        role: member.role,
      },
      createdAt: nowIsoQueued,
      updatedAt: nowIsoQueued,
      status: 'queued_blocked',
      dependsOn: normalizedDependsOn,
      ...(normalizedConflictScope ? { conflictScope: normalizedConflictScope } : {}),
      ...(normalizedConflictPaths.length > 0 ? { conflictPaths: normalizedConflictPaths } : {}),
      dependencyState: initialDependencyState,
      queuedDispatchSpec: {
        ...(pinnedHostId ? { targetHostId: pinnedHostId } : {}),
        ...(candidateHostIds ? { candidateHostIds } : {}),
        projectRepo: effectiveProjectRepo || null,
        workspaceId: workspaceOverrides[pinnedHostId] || '',
        executionMode,
        taskType,
        modelOverride: resolveWorkOrderNodeModel({ hostId: pinnedHostId, modelOverride: body.modelOverride, modelOverrides }),
        reasoningEffort: typeof body.reasoningEffort === 'string' ? body.reasoningEffort.trim() : '',
        acceptanceCriteria,
        followup: rawFollowupInput || null,
        wakeOnTerminal,
        explicitApproval: actor.actorType !== 'host' && body.explicitApproval === true,
        // Delegation confirmation is distinct from human approval for high-risk actions.
        ...(delegationConfirmed ? { delegationConfirmed } : {}),
        delegatedBySuperMaster: delegated,
        requestedByHostId: actor.requestedByHostId || '',
        deliveryContract: deliveryContract || null,
      },
      configSnapshot: {
        executionMode,
        taskType,
        ...(requiredToolchains.length ? { requiredToolchains } : {}),
        detectedHighRiskActions: Array.isArray(body.riskActions) && body.riskActions.some((action) => String(action || '').trim())
          ? gate.detectedHighRiskActions : [],
        ...(effectiveProjectRepo ? { projectRepo: effectiveProjectRepo } : {}),
        ...deliveryFields(nowIsoQueued),
      },
      targetHostIds: queuedHostIds,
      nodes: {},
      appends: [],
      noticeMessageId: '',
      batchAttempt: 1,
      summaryAttempt: 0,
    };
    const hook = buildDispatchFollowup(queuedWo, nowIsoQueued);
    if (hook) queuedWo.followupHook = hook;
    stampWorkOrderOrchestration(queuedWo, { repo: effectiveProjectRepo?.repo || '', sessionType: session.type });
    return queuedWo;
  }

  async function publishQueuedOrder(savedQueued, followupDisposition) {
    emitWorkOrderCreatedLifecycle(savedQueued, { repo: effectiveProjectRepo?.repo || '', sessionType: session.type });
    const queuedSummary = summarizeWorkOrder(savedQueued);
    await sendToGroup({
      group: sessionGroup(sessionId),
      message: buildEnvelope(EVENT_TYPES.ROOM_WORK_ORDER, { workOrder: savedQueued, summary: queuedSummary }, { sessionId }),
    }).catch(() => console.warn('[work-order] Could not publish queued order.', savedQueued.workOrderId));
    return {
      status: 201,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { workOrder: savedQueued, summary: queuedSummary, queuedBlocked: true,
        ...(followupDisposition ? { followupDisposition } : {}) },
    };
  }
  let followupSource = null;
  let followupSourceRef = null;
  let existingFollowupSuccessorResponse = null;
  async function replaySuccessor(ref, followupDisposition) {
    const [existing, ownerRoom] = await Promise.all([
      store.getWorkOrder(ref.roomId, ref.workOrderId), store.getSession(ref.roomId),
    ]);
    if (!existing || !ownerRoom || (project && (!isReadableProjectPhase(project, ownerRoom) || !projectOwnsOrder(project, existing, ownerRoom)))) return null;
    return duplicateDispatchReceipt(store, member, nodeMap, existing, { room: ownerRoom, followupDisposition });
  }
  let derivedIdempotencyKey = body.idempotencyKey;
  if (body.followupOf && typeof body.followupOf === 'object' && !Array.isArray(body.followupOf)) {
    const fRoomId = actor.routedFollowupRef?.roomId || sanitizeId(body.followupOf.roomId || sessionId);
    const fWoId = sanitizeId(body.followupOf.workOrderId);
    const fId = sanitizeId(body.followupOf.followupId || '');
    if (!fRoomId || !fWoId) {
      return { status: 400, jsonBody: { code: 'INVALID_FOLLOWUP_OF', error: 'followupOf requires roomId and workOrderId.' } };
    }
    const [predRoom, predOrder] = await Promise.all([
      store.getSession(fRoomId),
      store.getWorkOrder(fRoomId, fWoId),
    ]);
    if (project && (!predRoom || !isReadableProjectPhase(project, predRoom))) {
      return { status: 403, jsonBody: projectRoomDenial() };
    }
    if (!predRoom || !predOrder || (project && !projectOwnsOrder(project, predOrder, predRoom))) {
      return { status: 404, jsonBody: { code: 'FOLLOWUP_SOURCE_NOT_FOUND', error: 'Follow-up source work order not found.' } };
    }
    if (!canMemberAccessSession(member, predRoom, nodeMap.get(predRoom.hostId) || null, nodeMap)
      || !await canAccessWorkOrderTargets(store, member, predOrder, nodeMap)) {
      return { status: 403, jsonBody: { code: 'FORBIDDEN', error: 'Not authorized to link follow-up from this work order.' } };
    }
    const predHook = predOrder.followupHook;
    if (!predHook || (fId && predHook.followupId !== fId)) {
      return { status: 404, jsonBody: { code: 'FOLLOWUP_NOT_FOUND', error: 'Matching follow-up hook not found on source work order.' } };
    }
    if (predHook.successorWorkOrder?.roomId && predHook.successorWorkOrder?.workOrderId) {
      existingFollowupSuccessorResponse = await replaySuccessor(predHook.successorWorkOrder, {
        followupId: predHook.followupId, status: predHook.status,
      });
      if (!existingFollowupSuccessorResponse) {
        return { status: 409, jsonBody: { code: 'FOLLOWUP_ALREADY_DISPOSED', error: 'Follow-up already linked to a successor work order.' } };
      }
    } else if (TERMINAL_FOLLOWUP_STATUSES.has(predHook.status)) {
      const code = predHook.status === FOLLOWUP_STATUSES.CANCELLED ? 'FOLLOWUP_CANCELLED' : 'FOLLOWUP_ALREADY_TERMINAL';
      return { status: 409, jsonBody: { code, error: `Follow-up hook is already ${predHook.status}; cannot dispatch successor.` } };
    }
    const normalizeFollowupRepo = project ? normalizeProjectRepo : normalizeRepo;
    const boundFollowupRepo = normalizeFollowupRepo(predHook.projectRepo);
    if (!existingFollowupSuccessorResponse && predHook.projectRepo
      && (!boundFollowupRepo || normalizeFollowupRepo(effectiveProjectRepo?.repo) !== boundFollowupRepo)) {
      return {
        status: 403,
        jsonBody: {
          code: 'FOLLOWUP_REPO_MISMATCH',
          error: project ? 'Follow-up successor repo must match the bound follow-up repo.'
            : 'Follow-up successor repo must match the bound follow-up GitHub repo.',
        },
      };
    }
    if (project && !existingFollowupSuccessorResponse && predHook.precondition?.kind !== 'pr_merged'
      && predHook.preconditionSatisfied !== true) {
      return { status: 409, jsonBody: { code: 'FOLLOWUP_PRECONDITION_UNMET', error: 'The follow-up precondition is not satisfied.' } };
    }
    if (!existingFollowupSuccessorResponse && predHook.precondition?.kind === 'pr_merged') {
      const ev = (!project && body.followupOf.prMergedEvidence) || predHook.prMergedEvidence || predOrder.prMergedEvidence;
      if (!hasTrustedPrMergedEvidence(ev, predHook.precondition)) {
        return {
          status: 409,
          jsonBody: {
            code: 'FOLLOWUP_PRECONDITION_UNMET',
            error: `Trusted same-repo merged PR #${predHook.precondition.prNumber} evidence is required before dispatching successor.`,
          },
        };
      }
    }
    if (!existingFollowupSuccessorResponse) {
      followupSource = predOrder;
      followupSourceRef = {
        roomId: fRoomId,
        workOrderId: fWoId,
        followupId: predHook.followupId,
        prMergedEvidence: !project ? body.followupOf.prMergedEvidence || null : null,
      };
      if (!derivedIdempotencyKey) derivedIdempotencyKey = `followup_${predHook.followupId}`;
    }
  }
  const dispatchSource = gate.dispatchSource;
  const detectedHighRiskActions = gate.detectedHighRiskActions || [];
  const directRepo = !automaticActor && !continuationOf && !followupSourceRef
    ? directFeatureRepo(session, actor, effectiveProjectRepo) : '';
  const singleDelivery = directRepo && !normalizedDependsOn.length && body.independentTask !== true && !deliveryContract
    && ['implementation', 'refactor', 'review'].includes(taskType);
  const dispatchKeyInfo = computeDispatchKey({
    ...dispatchIdentity,
    projectRepo: project || deliveryContract || hasDependencyOrConflict ? dispatchIdentity.projectRepo : directRepo,
    idempotencyKey: derivedIdempotencyKey,
  });

  const participants = Array.isArray(session.participants) ? session.participants : [];
  const allTargetPool = Array.from(new Set([...participants, ...targetHostIds]));
  const participantInfos = buildParticipantInfos(allTargetPool, hostMap, nodeMap, session.participantConfigs, {
    projectRepo: effectiveProjectRepo,
    toolkits: session.toolkits || [],
    member,
  });

  let workOrderId = `wo_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  async function authorizeContinuation(target, replacement, options) {
    const { nodeMap: currentNodes } = await loadNodeAndHostMaps(store);
    return evaluateContinuationAccess(store, member, continuationOf, continuationRoot,
      { ...target, kind: 'direct' }, currentNodes, replacement, { ...options, targetRoomId: sessionId });
  }
  async function reserveChild(keyInfo, target, candidateId) {
    const automationKind = automaticActor ? body.automationMeta?.kind : undefined;
    const key = automationKind ? `${automationKind}:${body.dispatchKey}`
      : `manual:${crypto.createHash('sha256').update(JSON.stringify([
        sessionId, member.memberId, keyInfo.key, targetHostIds, effectiveProjectRepo,
        executionMode, prompt, acceptanceCriteria, workspaceOverrides, modelOverrides,
      ])).digest('hex')}`;
    const options = { allowStoppedSource: !automaticActor, reservationKey: key };
    const access = await authorizeContinuation(target, null, options);
    if (!access.ok) return { response: continuationFailure(access.reason) };
    if (!continuationSource.continuationReservation && continuationRoot.timeoutContinuation?.state === 'preparing'
      && !(automationKind === 'timeout_continuation' && body.dispatchKey === continuationRoot.timeoutContinuation.dispatchKey)) {
      return { response: continuationFailure('in_progress') };
    }
    if (leadContinuation && !await leadContinuationAuthorized(store, leadContinuation, targetHostIds[0])) {
      return { response: continuationRevokedResponse(false) };
    }
    const legacy = !continuationSource.stoppedAt && !continuationSource.continuationReservation
      ? findDuplicateWorkOrder(
        (await store.listWorkOrders(sessionId, 200, { includeAll: true }))
          .filter((order) => sameOrder(order.continuationOf, continuationOf)
            && order.automationMeta?.kind === automationKind
            && (automaticActor || order.createdBy?.memberId === member.memberId)), keyInfo,
      ) : null;
    if (legacy) {
      const legacyAccess = await authorizeContinuation(legacy.configSnapshot?.nodes?.[targetHostIds[0]] || {}, legacy, options);
      if (!legacyAccess.ok) return { response: continuationFailure(legacyAccess.reason) };
    }
    const authorizeReservation = restartContinuation
      ? (latest) => isHostRestartContinuationAuthorized(latest, restartContinuation, recoveryLease) : undefined;
    const reservation = await reserveWorkOrderContinuation(
      store, continuationOf, key, { roomId: sessionId, workOrderId: legacy?.workOrderId || candidateId }, authorizeReservation, options,
    );
    if (!reservation.ok) return { response: reservation.reason === 'revoked'
      ? continuationRevokedResponse(true) : continuationFailure(reservation.reason) };
    if (reservation.replacement.roomId !== sessionId) {
      return { response: continuationFailure('in_progress') };
    }
    const { workOrderId: reservedId } = reservation.replacement;
    let existing = await store.getWorkOrder(sessionId, reservedId);
    if (existing && !automaticActor) {
      const resumed = await resumeManualContinuation(existing, target);
      if (resumed.error) return { response: resumed.error };
      existing = resumed.workOrder;
    }
    return existing ? { response: { status: 200, jsonBody: { workOrder: existing, deduplicated: true } } }
      : { workOrderId: reservedId };
  }
  let continuationReserved = false;
  let followupReserved = false;
  let dispatchReserved = false;
  let workOrderPersisted = false;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const deadlineAt = '';

  const snapshotNodes = {};
  const nodes = {};
  const plannedDispatches = [];
  let inferredCommit = String(body.baselineCommit || '').trim().slice(0, 64);
  const baselineRef = String(body.baselineRef || (effectiveProjectRepo && effectiveProjectRepo.ref) || '').trim().slice(0, 80);

  async function resumeManualContinuation(order, queuedTarget) {
    const hostId = targetHostIds[0];
    const snapshot = order.status === 'queued_blocked' ? queuedTarget : order.configSnapshot?.nodes?.[hostId];
    if (!snapshot) return { error: continuationFailure('forbidden') };
    const checkAccess = (replacement) => authorizeContinuation(snapshot, replacement, explicitContinuationAccess(replacement));
    const access = await checkAccess(order);
    if (!access.ok) return { error: continuationFailure(access.reason) };
    if (order.stoppedAt || order.supersededBy) return { error: continuationFailure('in_progress') };
    const link = (replacement) => linkManualContinuation(store, replacement, new Date().toISOString());
    if (order.continuationDispatchPending !== true) {
      await link(order);
      return { workOrder: order };
    }
    const leaseId = crypto.randomUUID();
    const now = Date.now();
    const update = (mutator) => store.mutateWorkOrder(order.roomId, order.workOrderId, mutator);
    const claim = await update((latest) => {
      if (!latest.continuationDispatchPending || latest.stoppedAt || latest.supersededBy
        || latest.continuationDispatchLease?.until > now) return { abort: true };
      return { patch: { continuationDispatchLease: { id: leaseId, until: now + 120000 } }, result: true };
    });
    if (!claim.result) return { error: continuationFailure('in_progress') };
    let delivered = false;
    let saved;
    try {
      const node = claim.workOrder.nodes?.[hostId];
      const execution = node?.execSessionId && await store.getSession(node.execSessionId);
      if (!node?.turnId || !execution || execution.archivedAt || execution.hostId !== hostId
        || execution.workOrderId !== order.workOrderId || execution.workOrderRoomId !== order.roomId
        || (execution.workspaceId || '') !== (snapshot.workspaceId || '')
        || (execution.workspacePath || '') !== (snapshot.workspacePath || '')) return { error: continuationFailure('forbidden') };
      // Acknowledgement is persisted on the session before the pending turn is deleted.
      if (node.status !== 'running' || await store.getPendingTurn(hostId, node.turnId)
        || (await store.getSession(node.execSessionId))?.queueActiveTurns?.[node.turnId]?.deliveredAt) {
        delivered = true;
      } else {
        let failure = 'in_progress';
        const authorizeDispatch = async () => {
          const latest = await store.getWorkOrder(order.roomId, order.workOrderId);
          if (latest?.continuationDispatchLease?.id !== leaseId || latest.stoppedAt || latest.supersededBy) return false;
          const currentAccess = await checkAccess(latest);
          if (!currentAccess.ok) failure = currentAccess.reason;
          return currentAccess.ok;
        };
        const dispatchAccess = await checkAccess(claim.workOrder);
        if (!dispatchAccess.ok) return { error: continuationFailure(dispatchAccess.reason) };
        const execPrompt = buildWorkOrderPrompt({
          workOrder: claim.workOrder, nodeSnapshot: snapshot,
          roomTitle: session.isSuperMaster ? 'Super Master 直派' : (session.title || 'Group Chat'),
          continuationSource: dispatchAccess.sourceOrder,
        });
        await store.appendMessage(node.execSessionId, {
          messageId: sanitizeId(`resume_${node.turnId}`), createdAt: order.createdAt, turnId: node.turnId,
          role: 'user', content: execPrompt, senderType: 'member',
          senderId: member.memberId, senderName: member.displayName || member.memberId,
        });
        const mode = order.configSnapshot.executionMode;
        const contEffort = order.reasoningEffort || order.configSnapshot?.reasoningEffort || '';
        const result = await dispatchTurnStartReliably(store, hostId, buildEnvelope(EVENT_TYPES.TURN_START, {
          prompt: execPrompt, attachments: [], ...(snapshot.model ? { model: snapshot.model } : {}),
          ...(snapshot.workspacePath ? { workspacePath: snapshot.workspacePath } : {}),
          requireWorkspacePath: Boolean(snapshot.workspacePath || order.configSnapshot.projectRepo?.repo),
          executionMode: mode, taskType: order.taskType, deliveryMode: 'normal', autoApprove: mode === 'autopilot',
          ...(contEffort ? { reasoningEffort: contEffort } : {}),
          ...workOrderTurnFields(claim.workOrder),
          reportFailureToHub: true, member: memberPayload,
        }, { sessionId: node.execSessionId, turnId: node.turnId, hostId, sessionGroup: sessionGroup(node.execSessionId) }),
        { authorizeDispatch, requireDurability: true });
        delivered = result.reason !== 'already_delivered';
        if (!delivered) return { error: continuationFailure(failure) };
      }
    } finally {
      saved = await update((latest) => latest.continuationDispatchLease?.id === leaseId ? {
        patch: { continuationDispatchLease: null, ...(delivered ? { continuationDispatchPending: false } : {}) },
        result: true,
      } : { abort: true });
    }
    if (!saved.result) return { error: continuationFailure('in_progress') };
    await link(saved.workOrder);
    return { workOrder: saved.workOrder };
  }

  // Phase 1: Complete all read-only auth, ACL, workspace, and strict delegation checks
  // BEFORE any deduplication early-return or atomic reservation.
  const workOrderReasoningEffort = resolveDerivedRoleReasoningEffort('dispatch_task', {
    requestedEffort: rawWorkOrderEffort, taskType, title, prompt, acceptanceCriteria,
    boundedPivotCount: Number(continuationRoot?.boundedPivot?.count || 0), isContinuation: Boolean(continuationOf),
  });
  const resolvedTargets = [];
  for (const hid of targetHostIds) {
    const pInfo = participantInfos.find((p) => p.hostId === hid) || { hostId: hid, displayName: hid, adapterType: 'dsh' };
    const hostRecord = hostMap.get(hid) || null;
    const agentNode = nodeMap.get(hid) || null;
    const perm = canMemberDispatchHost(member, hid, pInfo, nodeMap);
    const wsCheck = resolveWorkOrderNodeWorkspace({
      hostId: hid,
      hostInfo: pInfo,
      hostRecord: hostForWorkspace(hid),
      agentNode,
      member,
      projectRepo: effectiveProjectRepo,
      overrideWorkspaceId: workspaceOverrides[hid] || (project ? pInfo.workspaceId : ''),
    });
    const rejection = projectWorkspaceRejection(hostRecord, agentNode, wsCheck);
    if (rejection) return rejection;
    if (continuationOf && (!perm.allowed || !canMemberAccessSession(member, {
      kind: 'direct', hostId: hid, workspaceId: wsCheck.workspaceId || workspaceOverrides[hid],
    }, agentNode, nodeMap))) return continuationFailure('forbidden');

    if (!inferredCommit && wsCheck.matchedGit && wsCheck.matchedGit.commit) {
      inferredCommit = String(wsCheck.matchedGit.commit).slice(0, 64);
    }

    const rawExplicitModel = resolveWorkOrderNodeModel({ hostId: hid, modelOverride: body.modelOverride, modelOverrides });
    const explicitNodeModel = (candidateHostIds && rawExplicitModel)
      ? (matchHostModel(hostRecord, rawExplicitModel, { allowSuffixMatch: true, emptyCatalogPolicy: 'fail_open' }).modelId || '')
      : rawExplicitModel;
    const nodeModelRouting = resolveTaskModelRouting({
      role: 'dispatch_task', reasoningEffort: workOrderReasoningEffort, hostRecord,
      explicitModel: explicitNodeModel, participantModel: pInfo.model, policy: superMasterPolicy,
    });
    const nodeSnap = {
      hostId: hid,
      displayName: pInfo.displayName || hid,
      adapterType: pInfo.adapterType || 'dsh',
      machine: pInfo.machine || '',
      model: nodeModelRouting.model,
      modelRouting: summarizeModelRouting(nodeModelRouting),
      rolePrompt: pInfo.rolePrompt || '',
      workspaceId: wsCheck.workspaceId,
      workspaceTitle: wsCheck.workspaceTitle,
      workspacePath: wsCheck.workspacePath,
      matchedGit: wsCheck.matchedGit,
    };
    const azureContext = await contextForSession(store, {
      memberId: member.memberId, hostId: hid,
      workspaceId: nodeSnap.workspaceId, workspacePath: nodeSnap.workspacePath,
      sourceSessionId: sessionId,
    }, hid);
    if (azureContext) nodeSnap.azureContext = azureContext;
    snapshotNodes[hid] = nodeSnap;
    const strictGate = evaluateStrictDelegationGate({
      policy: superMasterPolicy,
      taskType,
      acceptanceCriteria,
      targetNodeSnapshots: isWriteTask ? [nodeSnap] : [],
      isSuperMasterDispatch,
    });
    if (!strictGate.allowed) {
      const { status, allowed, ...details } = strictGate;
      return { status, jsonBody: details };
    }

    if (perm.allowed && copilotAuthStatus(hostRecord) === 'signed_out') {
      return { status: 409, jsonBody: { code: 'TARGET_HOST_COPILOT_SIGNED_OUT', hostId: hid,
        error: 'The target host is signed out of Copilot CLI.' } };
    }
    const fault = perm.allowed && executionHostFault(hostRecord, nowMs);
    if (fault) {
      const code = fault === 'host_offline' ? 'TARGET_HOST_OFFLINE'
        : fault === 'host_draining' ? 'TARGET_HOST_DRAINING' : 'TARGET_HOST_UNHEALTHY';
      return { status: 409, jsonBody: { code, hostId: hid, reason: fault,
        error: `目标节点 ${nodeSnap.displayName} 暂不可执行（${fault}），请切换节点或等待恢复。` } };
    }
    if (perm.allowed && requiredToolchainTaints(hostRecord || {}, requiredToolchains).length) {
      return { status: 409, jsonBody: { code: 'TARGET_TOOLCHAINS_UNAVAILABLE', hostId: hid,
        error: 'The target host has not verified the required toolchains.' } };
    }

    const hasBoundProjectRepo = Boolean(effectiveProjectRepo && effectiveProjectRepo.repo);
    if (hasBoundProjectRepo) {
      if (!perm.allowed) {
        return {
          status: 403,
          jsonBody: { error: perm.reason || '无权派单给目标节点。', code: 'FORBIDDEN' },
        };
      }
      if (!wsCheck.ready) {
        return {
          status: 409,
          jsonBody: {
            error: wsCheck.reason || `目标节点 ${nodeSnap.displayName} 本地无匹配项目仓库 ${effectiveProjectRepo.repo} 的 Git 工作目录，已阻塞派单。`,
            code: 'NO_MATCHING_WORKSPACE',
            hostId: hid,
            projectRepo: effectiveProjectRepo.repo,
          },
        };
      }
    }
    resolvedTargets.push({ hid, perm, wsCheck, nodeSnap });
  }

  // Phase 2: Durable receipt deduplication & atomic canonical-identity reservation
  // (strictly after auth, ACL, approval, and strict delegation validation).
  if (existingFollowupSuccessorResponse) {
    return existingFollowupSuccessorResponse;
  }
  const targetHostRecords = verificationTargets(nowMs);
  const verification = verificationForTargets(targetHostRecords);
  const { verificationStrategy } = verification;
  if (!continuationOf && dispatchKeyInfo.key) {
    if (typeof store.listWorkOrders === 'function') {
      const mergeContract = deliveryContract?.state === 'pr_merged';
      const existingList = await store.listWorkOrders(sessionId, 50, {
        includeAll: Boolean(automaticActor || singleDelivery || mergeContract || dispatchKeyInfo.legacyKey),
      });
      if (mergeContract) {
        const matches = (order) => ownsMerge(order, effectiveProjectRepo.repo, deliveryContract);
        const owner = matches(followupSource) ? followupSource : existingList.find(matches);
        if (owner) return existingDelivery(store, member, nodeMap, owner);
      }
      const duplicate = findDuplicateWorkOrder(existingList, dispatchKeyInfo, nowMs);
      if (duplicate) return duplicateDispatchReceipt(store, member, nodeMap, duplicate, { automatic: Boolean(automaticActor) });
      if (singleDelivery) {
        const owner = existingList.find((order) => ownsFeatureSource(order, sourceMessageId, directRepo));
        if (owner) return existingDelivery(store, member, nodeMap, owner);
      }
    }
    if (typeof store.reserveWorkOrderDispatch === 'function') {
      const resv = await store.reserveWorkOrderDispatch(
        sessionId,
        dispatchKeyInfo.key,
        {
          roomId: sessionId,
          dispatchKey: dispatchKeyInfo.key,
          workOrderId,
          explicit: Boolean(dispatchKeyInfo.explicit),
          createdAt: nowIso,
          createdMs: nowMs,
        },
        {
          allowReplace: async (existing) => {
            const existingOrder = existing?.workOrderId && typeof store.getWorkOrder === 'function'
              ? await store.getWorkOrder(sessionId, existing.workOrderId)
              : null;
            if (existingOrder) {
              return !findDuplicateWorkOrder([existingOrder], dispatchKeyInfo, nowMs);
            }
            const reservedAt = Number(existing?.createdMs || 0);
            return !Number.isFinite(reservedAt) || (nowMs - reservedAt) > DISPATCH_RESERVATION_TTL_MS;
          },
        },
      );
      if (!resv.reserved) {
        const existingOrder = resv.reservation?.workOrderId && typeof store.getWorkOrder === 'function'
          ? await store.getWorkOrder(sessionId, resv.reservation.workOrderId)
          : null;
        if (existingOrder && findDuplicateWorkOrder([existingOrder], dispatchKeyInfo, nowMs)) {
          return duplicateDispatchReceipt(store, member, nodeMap, existingOrder, { automatic: Boolean(automaticActor) });
        }
        return {
          status: 409,
          headers: { 'Cache-Control': 'no-store' },
          jsonBody: {
            code: 'WORK_ORDER_DISPATCH_IN_PROGRESS',
            error: 'An equivalent work-order dispatch is already in progress. Check get_task_status for its persisted receipt before retrying.',
            ...(resv.reservation?.workOrderId ? { workOrderId: resv.reservation.workOrderId } : {}),
          },
        };
      }
      dispatchReserved = true;
    }
  }

  let workOrder;
  let summary;
  let noticeMessage = null;
  let allImmediatelyTerminal = false;
  let isSuperMasterWorkOrder = false;
  let executorReservation;
  async function reserveSuccessor() {
    if (!followupSourceRef || followupReserved) return null;
    const resv = await reserveFollowupSuccessor(store, followupSourceRef.roomId, followupSourceRef.workOrderId, {
      followupId: followupSourceRef.followupId,
      expectedWake: actor.expectedRoutedWake,
      successor: { roomId: sessionId, workOrderId },
      prMergedEvidence: followupSourceRef.prMergedEvidence,
    });
    if (!resv.ok) {
      if (resv.existingSuccessor?.roomId && resv.existingSuccessor?.workOrderId) {
        const replay = await replaySuccessor(resv.existingSuccessor);
        if (replay) return replay;
      }
      return { status: resv.status || 409, jsonBody: { code: resv.code || 'FOLLOWUP_IN_PROGRESS', error: resv.error } };
    }
    followupReserved = true;
    return null;
  }
  async function finalizeSuccessor() {
    if (!followupSource || !followupSourceRef) return undefined;
    const disposed = await disposeWorkOrderFollowup(store, followupSourceRef.roomId, followupSourceRef.workOrderId, {
      disposition: 'dispatched_successor',
      expectedFollowupId: followupSourceRef.followupId,
      successorWorkOrder: { roomId: sessionId, workOrderId: workOrder.workOrderId },
      prMergedEvidence: followupSourceRef.prMergedEvidence,
      note: `Linked successor work order ${workOrder.workOrderId}.`,
    });
    return { followupId: followupSourceRef.followupId, status: disposed.ok ? disposed.followup.status : 'unconfirmed' };
  }

  try {
  // An unassigned executor also owns the delivery; its eventual route cannot reopen the reservation.
  if (singleDelivery) {
    const claim = await reserveFeatureExecutor(store, member, nodeMap, {
      roomId: sessionId, sourceMessageId, repo: directRepo, workOrderId,
    });
    if (claim.error) return claim.error;
    executorReservation = { ...claim, temporary: !queueCandidateOrder && verificationStrategy !== VERIFICATION_STRATEGIES.HUB_UNIFIED_PREMERGE };
  }
  if (queueCandidateOrder) {
    const response = await reserveSuccessor();
    if (response) return response;
    const successorOf = followupSourceRef && {
      roomId: followupSourceRef.roomId, workOrderId: followupSourceRef.workOrderId, followupId: followupSourceRef.followupId,
    };
    const queued = buildQueuedOrder(workOrderId, dispatchKeyInfo, nowIso, [], successorOf);
    if (executorReservation) queued.singleDeliveryExecutor = true;
    workOrder = await store.createWorkOrder(sessionId, queued, { ifAbsent: true, executor: executorReservation });
    if (!workOrder) return staleExecutor();
    workOrderPersisted = true;
    return await publishQueuedOrder(workOrder, await finalizeSuccessor());
  }
  for (const { hid, perm, wsCheck, nodeSnap } of resolvedTargets) {
    if (continuationOf) {
      const reservation = await reserveChild(dispatchKeyInfo, nodeSnap, workOrderId);
      if (reservation.response) return reservation.response;
      workOrderId = reservation.workOrderId;
      continuationReserved = true;
    }

    if (!perm.allowed) {
      nodes[hid] = {
        hostId: hid,
        displayName: nodeSnap.displayName,
        adapterType: nodeSnap.adapterType,
        machine: nodeSnap.machine,
        model: nodeSnap.model,
        workspaceTitle: nodeSnap.workspaceTitle,
        workspacePath: nodeSnap.workspacePath,
        execSessionId: '',
        turnId: '',
        attempt: 1,
        status: WORK_ORDER_NODE_STATUSES.FAILED,
        startedAt: nowIso,
        deadlineAt: '',
        completedAt: nowIso,
        effectiveModel: '',
        resultPreview: '',
        error: perm.reason,
      };
      continue;
    }

    if (!wsCheck.ready) {
      nodes[hid] = {
        hostId: hid,
        displayName: nodeSnap.displayName,
        adapterType: nodeSnap.adapterType,
        machine: nodeSnap.machine,
        model: nodeSnap.model,
        workspaceTitle: nodeSnap.workspaceTitle,
        workspacePath: nodeSnap.workspacePath,
        execSessionId: '',
        turnId: '',
        attempt: 1,
        status: WORK_ORDER_NODE_STATUSES.FAILED,
        startedAt: nowIso,
        deadlineAt: '',
        completedAt: nowIso,
        effectiveModel: '',
        resultPreview: '',
        error: wsCheck.reason || '本机工作区校验未通过（不自动切换目录）',
      };
      continue;
    }

    const response = await reserveSuccessor();
    if (response) return response;

    const execSession = await store.createSession({
      ...(nodeSnap.azureContext ? { azureContext: nodeSnap.azureContext } : {}),
      memberId: member.memberId,
      hostId: hid,
      title: `[派单] ${title}`.slice(0, 80),
      agentType: nodeSnap.adapterType === 'copilot-cli' ? 'copilot' : 'dsh',
      workspaceKey: member.workspaceKey,
      workspaceId: nodeSnap.workspaceId,
      workspaceTitle: nodeSnap.workspaceTitle,
      workspacePath: nodeSnap.workspacePath,
      sourceSessionId: sessionId,
      sourceSessionTitle: session.title || '',
      sourceTurnId,
      workOrderId,
      workOrderRoomId: sessionId,
    });
    const turnId = `t_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    nodes[hid] = {
      hostId: hid,
      displayName: nodeSnap.displayName,
      adapterType: nodeSnap.adapterType,
      machine: nodeSnap.machine,
      model: nodeSnap.model,
      workspaceTitle: nodeSnap.workspaceTitle,
      workspacePath: nodeSnap.workspacePath,
      execSessionId: execSession.sessionId,
      turnId,
      attempt: 1,
      status: WORK_ORDER_NODE_STATUSES.RUNNING,
      startedAt: nowIso,
      deadlineAt,
      completedAt: '',
      effectiveModel: '',
      resultPreview: '',
      error: '',
    };
    plannedDispatches.push({ hostId: hid, nodeSnap, execSessionId: execSession.sessionId, turnId });
  }

  const primaryModelRouting = targetHostIds.length === 1 ? snapshotNodes[targetHostIds[0]]?.modelRouting : undefined;
  const configSnapshot = {
    executionMode,
    taskType,
    ...(requiredToolchains.length ? { requiredToolchains } : {}),
    ...deliveryFields(nowIso),
    dispatchSource,
    reasoningEffort: workOrderReasoningEffort,
    ...(primaryModelRouting ? { modelRouting: primaryModelRouting } : {}),
    explicitApproval: body.explicitApproval === true,
    detectedHighRiskActions,
    projectRepo: effectiveProjectRepo ? { ...effectiveProjectRepo } : null,
    baselineRef,
    baselineCommit: inferredCommit,
    frozenAt: nowIso,
    nodes: snapshotNodes,
  };

  const initialStatus = deriveWorkOrderStatus(nodes, targetHostIds);
  allImmediatelyTerminal = targetHostIds.every((hid) => nodes[hid] && TERMINAL_NODE_STATUSES.has(nodes[hid].status));
  const ownerKind = project ? 'project_coordinator' : session.isSuperMaster ? 'super_master' : 'room';
  const dispatchedBySuperMasterSessionId = project ? sessionId : actor.delegatedBySuperMaster && actor.superMasterSessionId
    ? actor.superMasterSessionId
    : (session.isSuperMaster ? session.sessionId : '');
  isSuperMasterWorkOrder = Boolean(dispatchedBySuperMasterSessionId || session.isSuperMaster);
  if (isSuperMasterWorkOrder && verificationStrategy === VERIFICATION_STRATEGIES.LEGACY_DUAL && !deliveryContract && verification.verificationFallbackReason !== 'host_ops_order') {
    await recordUnifiedPremergeDegradation(store, {
      verificationStrategy,
      isSuperMasterWorkOrder,
      isReadOnly: isReadOnlyWorkOrder({ taskType }, executionMode),
      parallelVerification: superMasterPolicy?.parallelVerification !== false,
      targetHosts: targetHostRecords,
      recommendedVersions: RECOMMENDED_ADAPTER_VERSIONS,
      memberId: member.memberId,
      sessionId,
      workOrderId,
    });
  }

  workOrder = {
    workOrderId,
    roomId: sessionId,
    ...(project ? { projectId: project.projectId } : {}),
    pivotRoot: pivotRoot(workOrderId),
    ...continuationFields,
    ownerKind,
    ...(directRepo && body.independentTask === true ? { independentTask: true } : {}),
    ...(automaticActor && body.automationMeta ? { automationMeta: body.automationMeta } : {}),
    ...(continuationOf && !automaticActor && plannedDispatches.length ? { continuationDispatchPending: true } : {}),
    ...(dispatchKeyInfo.key ? { dispatchKey: dispatchKeyInfo.key } : {}),
    taskType,
    dispatchSource,
    reasoningEffort: workOrderReasoningEffort,
    title,
    prompt,
    ...(acceptanceCriteria.length > 0 ? { acceptanceCriteria } : {}),
    ...(followupSourceRef
      ? { followupOf: { roomId: followupSourceRef.roomId, workOrderId: followupSourceRef.workOrderId, followupId: followupSourceRef.followupId } }
      : (continuationSource?.followupOf ? { followupOf: continuationSource.followupOf } : {})),
    ...(dispatchedBySuperMasterSessionId ? {
      dispatchedBySuperMasterSessionId,
      ...verification,
      verificationStatus: allImmediatelyTerminal ? 'pending_verification' : 'pending_delivery',
      verificationEvidence: '',
      verificationAttempts: continuationSource?.verificationAttempts || 0,
      verificationNotifiedAttempt: 0,
      verifiedAt: '',
    } : {}),
    sourceMessageId,
    sourceTurnId,
    sourceSnippet,
    createdBy: {
      memberId: member.memberId,
      displayName: member.displayName || member.memberId,
      role: member.role,
    },
    createdAt: nowIso,
    updatedAt: nowIso,
    status: initialStatus,
    ...(normalizedDependsOn.length > 0 ? { dependsOn: normalizedDependsOn } : {}),
    ...(normalizedConflictScope ? { conflictScope: normalizedConflictScope } : {}),
    ...(normalizedConflictPaths.length > 0 ? { conflictPaths: normalizedConflictPaths } : {}),
    ...(initialDependencyState ? { dependencyState: initialDependencyState } : {}),
    configSnapshot,
    targetHostIds,
    nodes,
    appends: [],
    noticeMessageId: '',
    batchAttempt: 1,
    summaryAttempt: allImmediatelyTerminal ? 1 : 0,
  };
  const dispatchFollowup = buildDispatchFollowup(workOrder, nowIso);
  if (dispatchFollowup) workOrder.followupHook = dispatchFollowup;
  stampWorkOrderOrchestration(workOrder, { repo: effectiveProjectRepo?.repo || '', sessionType: session.type });

  if (continuationReserved) {
    const discardExecutionSessions = async () => {
      for (const item of plannedDispatches) await store.deleteSession(item.execSessionId);
      if (followupReserved && followupSourceRef) {
        await releaseFollowupSuccessorReservation(store, followupSourceRef.roomId, followupSourceRef.workOrderId, { roomId: sessionId, workOrderId }).catch(() => {});
      }
    };
    const access = await authorizeContinuation(snapshotNodes[targetHostIds[0]], workOrder, explicitContinuationAccess(workOrder));
    if (!access.ok) {
      await discardExecutionSessions();
      return continuationFailure(access.reason);
    }
    if (leadContinuation && !await leadContinuationAuthorized(store, leadContinuation, targetHostIds[0])) {
      await discardExecutionSessions();
      return continuationRevokedResponse(false);
    }
    if (restartContinuation && !isHostRestartContinuationAuthorized(
      await store.getWorkOrder(continuationOf.roomId, continuationOf.workOrderId), restartContinuation, recoveryLease, workOrder,
    )) {
      await discardExecutionSessions();
      return continuationRevokedResponse(true);
    }
    const saved = await store.createWorkOrder(sessionId, workOrder, { ifAbsent: true });
    if (!saved) {
      await discardExecutionSessions();
      return continuationFailure('in_progress');
    }
    workOrder = saved;
    workOrderPersisted = true;
  }
  const hostNames = targetHostIds.map((hid) => (nodes[hid] && nodes[hid].displayName) || hid);
  summary = summarizeWorkOrder(workOrder);
  if (!isSuperMasterWorkOrder) {
    noticeMessage = await store.appendMessage(sessionId, {
      role: 'system',
      senderType: 'system',
      senderName: '派单工作台',
      content: `已发起派单「${title}」→ ${hostNames.join('、')}（${executionModeLabel(executionMode)}）`,
      replyToTurnId: sourceTurnId,
      dispatchMeta: {
        workOrderId,
        roomId: sessionId,
        kind: 'work_order',
        title,
        executionMode,
        targetHostIds,
        hostNames,
        status: initialStatus,
        summary,
      },
    });
    workOrder.noticeMessageId = noticeMessage.messageId;
    if (continuationReserved) {
      const { workOrder: updated } = await store.mutateWorkOrder(sessionId, workOrderId, () => ({
        patch: { noticeMessageId: noticeMessage.messageId },
      }));
      workOrder = updated;
    }
  }
  if (!continuationReserved) {
    if (dispatchReserved) {
      const saved = await store.createWorkOrder(sessionId, workOrder, { ifAbsent: true, executor: executorReservation });
      if (executorReservation && !saved) {
        for (const item of plannedDispatches) await store.deleteSession(item.execSessionId);
        return staleExecutor();
      }
      workOrder = saved || await store.getWorkOrder(sessionId, workOrderId) || workOrder;
    } else {
      workOrder = await store.createWorkOrder(sessionId, workOrder);
    }
    workOrderPersisted = true;
  }
  } finally {
    if (queueCandidateOrder && followupReserved && !workOrderPersisted) {
      await releaseFollowupSuccessorReservation(store, followupSourceRef.roomId, followupSourceRef.workOrderId,
        { roomId: sessionId, workOrderId });
    }
    if (dispatchReserved && !workOrderPersisted && typeof store.releaseWorkOrderDispatch === 'function') {
      await store.releaseWorkOrderDispatch(sessionId, dispatchKeyInfo.key, workOrderId).catch(() => {});
    }
    if (executorReservation && (!workOrderPersisted || executorReservation.temporary)) {
      await releaseFeatureExecutor(store, sessionId, executorReservation, workOrderId);
    }
  }
  if (workOrderPersisted) {
    emitWorkOrderCreatedLifecycle(workOrder, { repo: effectiveProjectRepo?.repo || '', sessionType: session.type });
  }

  if (noticeMessage) {
    await sendToGroup({
      group: sessionGroup(sessionId),
      message: buildEnvelope(
        'session.message',
        { message: noticeMessage },
        { sessionId },
      ),
    }).catch(() => {});
  }

  await sendToGroup({
    group: sessionGroup(sessionId),
    message: buildEnvelope(
      EVENT_TYPES.ROOM_WORK_ORDER,
      { workOrder, summary },
      { sessionId },
    ),
  }).catch(() => {});

  if (!automaticActor && continuationOf && workOrder.continuationDispatchPending) {
    const resumed = await resumeManualContinuation(workOrder);
    if (resumed.error) return resumed.error;
    workOrder = resumed.workOrder;
  }
  const canaryHosts = [];
  for (const item of automaticActor || continuationOf ? [] : plannedDispatches) {
    const execPrompt = buildWorkOrderPrompt({
      workOrder,
      nodeSnapshot: item.nodeSnap,
      roomTitle: session.isSuperMaster ? 'Super Master 直派' : (session.title || 'Group Chat'),
    });
    await store.appendMessage(item.execSessionId, {
      turnId: item.turnId,
      role: 'user',
      content: execPrompt,
      senderType: 'member',
      senderId: member.memberId,
      senderName: member.displayName || member.memberId,
    });
    const env = buildEnvelope(
      EVENT_TYPES.TURN_START,
      {
        prompt: execPrompt,
        attachments: [],
        ...(item.nodeSnap.model ? { model: item.nodeSnap.model } : {}),
        ...(item.nodeSnap.workspacePath ? { workspacePath: item.nodeSnap.workspacePath } : {}),
        ...(item.nodeSnap.workspacePath || (effectiveProjectRepo && effectiveProjectRepo.repo) ? { requireWorkspacePath: true } : {}),
        executionMode,
        taskType: workOrder.taskType,
        deliveryMode: 'normal',
        autoApprove: executionMode === 'autopilot',
        ...(workOrderReasoningEffort ? { reasoningEffort: workOrderReasoningEffort } : {}),
        reportFailureToHub: true,
        ...workOrderTurnFields(workOrder),
        member: memberPayload,
      },
      {
        sessionId: item.execSessionId,
        turnId: item.turnId,
        hostId: item.hostId,
        sessionGroup: sessionGroup(item.execSessionId),
      },
    );
    const delivery = await dispatchTurnStartReliably(store, item.hostId, env);
    if (delivery?.reason !== 'already_delivered') {
      canaryHosts.push({
        hostId: item.hostId, adapterType: item.nodeSnap.adapterType,
        version: hostMap.get(item.hostId)?.version, strategy: env.payload.verificationStrategy,
      });
    }
  }
  if (canaryHosts.length) {
    try {
      await observePostDeployCanary({ store, order: workOrder, targetHosts: canaryHosts });
    } catch (error) {
      console.warn('[post-deploy-canary] Could not record first production handoff:', error.code || error.name);
    }
  }

  if (allImmediatelyTerminal) {
    await postWorkOrderSummaryToRoom(store, sessionId, workOrder).catch(() => {});
    if (isSuperMasterWorkOrder && !automaticActor) await triggerSuperMasterWorkOrderVerification(store, sessionId, workOrder);
    if (workOrder.followupHook?.status === FOLLOWUP_STATUSES.WAKE_PENDING) {
      if (workOrder.followupHook.wakeOnTerminal) {
        if (isUrgentFollowupTrigger(workOrder, workOrder.followupHook)) {
          await flushFollowupBatches(store, [workOrder]);
          workOrder = await store.getWorkOrder(sessionId, workOrder.workOrderId) || workOrder;
        }
      } else {
        workOrder = await wakeFollowup(store, workOrder);
      }
    }
  }
  const followupDisposition = await finalizeSuccessor();

  return {
    status: 201,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { workOrder, ...(noticeMessage ? { noticeMessage } : {}), ...(followupDisposition ? { followupDisposition } : {}) },
  };
}

function continuationFailure(reason) {
  const [status, code, error] = {
    forbidden: [403, 'FORBIDDEN', 'The caller and original work order must retain access to both execution routes.'],
    stopped: [409, 'CONTINUATION_SOURCE_STOPPED', 'The source work order was stopped and cannot be automatically continued.'],
    in_progress: [409, 'CONTINUATION_IN_PROGRESS', 'This source already has a reserved continuation. Continue from its replacement instead.'],
    superseded: [409, 'CONTINUATION_SUPERSEDED', 'Continue the replacement work order instead.'],
    not_found: [409, 'CONTINUATION_SOURCE_REQUIRED', 'The original task was not found; its pivot budget cannot be established.'],
  }[reason];
  return { status, jsonBody: { code, error } };
}

async function linkManualContinuation(store, order, nowIso) {
  const source = order.continuationOf;
  if (!source || order.stoppedAt || (order.status !== 'queued_blocked' && order.status !== 'running'
    && order.verificationStatus !== 'verified')) return;
  await store.mutateWorkOrder(source.roomId, source.workOrderId, (latest) => {
    if (latest.supersededBy || !sameOrder(latest.continuationReservation?.replacement, order)
      || latest.humanResolvedAt || hasPendingHumanApproval(latest)
      || hasBlockedHumanDecision(latest.blockedAsWork)) return { abort: true };
    if (!latest.stoppedAt && (order.status === 'queued_blocked' || hasLiveWork(latest)
      || (latest.triageState !== LEAD_TRIAGE && latest.verificationStatus !== LEAD_TRIAGE_INCOMPLETE))) return { abort: true };
    return { patch: {
      supersededBy: { roomId: order.roomId, workOrderId: order.workOrderId }, supersededAt: nowIso, archivedAt: nowIso,
      ...(!latest.stoppedAt ? {
        verificationStatus: 'superseded', verificationAlertPending: false, verificationReworkPending: false, triageState: '',
      } : {}),
    } };
  });
}

function continuationRevokedResponse(hostRestart) {
  return { status: 409, jsonBody: {
    code: hostRestart ? 'HOST_RESTART_CONTINUATION_REVOKED' : 'LEAD_TRIAGE_CONTINUATION_REVOKED',
    error: hostRestart ? 'The bound host restart recovery lease is no longer active.'
      : 'The bound lead triage reservation is no longer active.',
  } };
}

function isAutomaticHostReady(host, requiredToolchains, nowMs = Date.now()) {
  return !executionHostFault(host, nowMs)
    && isHostExecutionHealthy(host, { requireSdk: true }) && !requiredToolchainTaints(host, requiredToolchains).length;
}

const automationHostUnavailable = () => ({ status: 409, jsonBody: {
  code: 'AUTOMATION_HOST_UNAVAILABLE', error: 'The selected execution host no longer meets the frozen routing requirements.',
} });

async function dispatchAutomaticWorkOrder({ store, ownerSession, member, body, recoveryLease }) {
  const actor = {
    ok: true, actorType: 'host', member, delegatedBySuperMaster: true,
    superMasterSessionId: ownerSession.isSuperMaster ? ownerSession.sessionId : body.superMasterSessionId,
    dispatchSource: 'lead_auto', requestedByHostId: ownerSession.hostId,
  };
  const response = await createWorkOrder({
    params: { sessionId: ownerSession.sessionId }, json: async () => ({ ...body, explicitApproval: false }),
  }, { automaticActor: actor, recoveryLease, store });
  const order = response.jsonBody?.workOrder;
  if (response.status >= 400 || !order) return response;
  const meta = order.automationMeta;
  const hostRestart = meta?.kind === HOST_RESTART_CONTINUATION;
  const isWriteTask = requiresRepoWrite(order.configSnapshot?.executionMode);
  if (hostRestart && isWorkOrderStopped(order)) return continuationRevokedResponse(true);
  if (order.automationDispatchComplete) return response;
  const [{ hostMap, nodeMap }, githubConfig] = await Promise.all([
    loadNodeAndHostMaps(store), hostRestart && isWriteTask ? loadGithubReadinessBindings(store, member) : null,
  ]);
  const nowMs = Date.now();
  const requiredToolchains = order.configSnapshot?.requiredToolchains;
  const routeHosts = hostRestart ? new Map(order.targetHostIds.flatMap((id) => {
    const heartbeat = hostMap.get(id);
    return heartbeat ? [[id, mergeAgentWithHeartbeat(nodeMap.get(id), heartbeat, nowMs, member, githubConfig,
      { preserveReportedGitCapabilities: true })]] : [];
  })) : hostMap;
  const infos = buildParticipantInfos(order.targetHostIds, routeHosts, nodeMap, ownerSession.participantConfigs, {
    projectRepo: order.configSnapshot?.projectRepo, member,
  });
  for (const node of Object.values(order.nodes || {})) {
    if (node.status !== 'running') continue;
    const snapshot = order.configSnapshot?.nodes?.[node.hostId];
    const execution = node.execSessionId && await store.getSession(node.execSessionId);
    const info = infos.find((item) => item.hostId === node.hostId);
    const workspace = snapshot && resolveWorkOrderNodeWorkspace({
      hostId: node.hostId, hostInfo: info, hostRecord: routeHosts.get(node.hostId),
      agentNode: nodeMap.get(node.hostId), member, projectRepo: order.configSnapshot.projectRepo,
      overrideWorkspaceId: snapshot.workspaceId,
    });
    const heartbeat = hostMap.get(node.hostId);
    const route = hostRestart && heartbeat
      && projectHostRecoveryRoute(heartbeat, routeHosts.get(node.hostId), workspace?.matchedGit, nowMs);
    if (!snapshot || !execution || !info
      || !canMemberAccessAgentNode(member, node.hostId, nodeMap.get(node.hostId))
      || !canMemberDispatchHost(member, node.hostId, hostRestart ? workspace : info, nodeMap).allowed
      || !canMemberAccessSession(member, execution, nodeMap.get(node.hostId), nodeMap)
      || execution.archivedAt || execution.hostId !== node.hostId
      || execution.workOrderId !== order.workOrderId || execution.workOrderRoomId !== order.roomId
      || !workspace?.ready || workspace.workspaceId !== snapshot.workspaceId
      || workspace.workspacePath !== snapshot.workspacePath
      || execution.workspaceId !== snapshot.workspaceId || execution.workspacePath !== snapshot.workspacePath) {
      return automationRouteRevoked();
    }
    if (!isAutomaticHostReady(heartbeat, requiredToolchains, nowMs)
      || (hostRestart && (!isHealthyHostRecoveryRoute(route, requiredToolchains) || (isWriteTask && !isWritableHostRecoveryRoute(route))))) {
      return automationHostUnavailable();
    }
  }
  // Replay only frozen turn/session identifiers after a crash; the durable queue is idempotent by turnId.
  for (const node of Object.values(order.nodes || {})) {
    if (node.status !== 'running' || !node.execSessionId || !node.turnId) continue;
    const binding = {
      roomId: order.roomId, workOrderId: order.workOrderId,
      hostId: node.hostId, execSessionId: node.execSessionId, turnId: node.turnId,
    };
    const readReplacement = () => store.getWorkOrder(order.roomId, order.workOrderId);
    const reconcileStoppedRestart = async (mayHaveSent) => {
      const sourceRef = order.continuationOf;
      const [source, replacement] = await Promise.all([
        store.getWorkOrder(sourceRef.roomId, sourceRef.workOrderId), readReplacement(),
      ]);
      if (source && !isWorkOrderStopped(source) && replacement && !isWorkOrderStopped(replacement)) return false;
      if (replacement && !isWorkOrderStopped(replacement)) {
        await stopWorkOrder(store, binding, source?.stoppedAt || new Date().toISOString(), sourceRef);
      } else if (mayHaveSent) {
        // A cancel sent by stop can arrive before an in-flight start.
        await cancelWorkOrderTurn(store, node, order.workOrderId);
      } else {
        await clearWorkOrderTurnDispatch(store, node);
      }
      return true;
    };
    let accessFailure, continuationSource, readinessChanged;
    const authorizeDispatch = order.continuationOf ? async ({ confirmLease = false } = {}) => {
      const { hostMap: currentHosts, nodeMap: currentNodes } = await loadNodeAndHostMaps(store);
      const access = await evaluateContinuationAccess(store, member, order.continuationOf, order.pivotRoot,
        { ...order.configSnapshot.nodes[node.hostId], kind: 'direct' }, currentNodes, order, { targetRoomId: order.roomId });
      if (!access.ok) {
        accessFailure = access.reason;
        return false;
      }
      continuationSource = access.sourceOrder;
      if (!isAutomaticHostReady(currentHosts.get(node.hostId), requiredToolchains)) {
        readinessChanged = true;
        return false;
      }
      if (hostRestart) {
        const { roomId, workOrderId } = order.continuationOf;
        const ownsLease = (source) => isHostRestartContinuationAuthorized(source, meta, recoveryLease, order);
        if (!confirmLease) return ownsLease(await store.getWorkOrder(roomId, workOrderId));
        // Publish the exact cancellation target on the row that stop updates.
        const { result } = await store.mutateWorkOrder(roomId, workOrderId, (source) =>
          ownsLease(source) ? { patch: { hostRestartReplacement: binding }, result: true } : { abort: true });
        const replacement = result && await readReplacement();
        return Boolean(replacement && !isWorkOrderStopped(replacement));
      }
      return meta?.kind !== LEAD_TRIAGE_CONTINUATION || leadContinuationAuthorized(store, meta, node.hostId, order);
    } : undefined;
    if (authorizeDispatch && !await authorizeDispatch()) {
      if (hostRestart) await reconcileStoppedRestart(false);
      return readinessChanged ? automationHostUnavailable()
        : accessFailure ? continuationFailure(accessFailure) : continuationRevokedResponse(hostRestart);
    }
    if (await store.getPendingTurn(node.hostId, node.turnId)
      || (await store.getSession(node.execSessionId))?.queueActiveTurns?.[node.turnId]?.deliveredAt) continue;
    const snapshot = order.configSnapshot.nodes[node.hostId];
    const prompt = buildWorkOrderPrompt({
      workOrder: order, nodeSnapshot: snapshot, roomTitle: ownerSession.title, continuationSource,
    });
    await store.appendMessage(node.execSessionId, {
      messageId: sanitizeId(`auto_${node.turnId}`), createdAt: order.createdAt, turnId: node.turnId,
      role: 'user', content: prompt, senderType: 'member', senderId: member.memberId,
      senderName: member.displayName || member.memberId,
    });
    const envelope = buildEnvelope(EVENT_TYPES.TURN_START, {
      prompt, attachments: [], ...(snapshot.model ? { model: snapshot.model } : {}),
      ...(snapshot.workspacePath ? { workspacePath: snapshot.workspacePath } : {}),
      requireWorkspacePath: Boolean(snapshot.workspacePath || order.configSnapshot.projectRepo?.repo),
      executionMode: order.configSnapshot.executionMode, taskType: order.taskType, deliveryMode: 'queue',
      autoApprove: order.configSnapshot.executionMode === 'autopilot', reportFailureToHub: true,
      ...workOrderTurnFields(order),
      ...(order.reasoningEffort || order.configSnapshot?.reasoningEffort
        ? { reasoningEffort: order.reasoningEffort || order.configSnapshot.reasoningEffort } : {}),
      member: {
        memberId: member.memberId, displayName: member.displayName, role: member.role,
        workspaceKey: member.workspaceKey, approvalPolicy: member.approvalPolicy, systemPromptHint: member.systemPromptHint,
      },
    }, { sessionId: node.execSessionId, turnId: node.turnId, hostId: node.hostId, sessionGroup: sessionGroup(node.execSessionId) });
    let delivered, stopped;
    try {
      delivered = await dispatchTurnStartReliably(store, node.hostId, envelope, {
        requireDurability: true,
        authorizeDispatch,
        ...(authorizeDispatch ? { authorizeTransport: () => authorizeDispatch({ confirmLease: true }) } : {}),
      });
    } finally {
      if (hostRestart) stopped = await reconcileStoppedRestart(delivered?.reason !== 'already_delivered');
    }
    if (readinessChanged) {
      await clearWorkOrderTurnDispatch(store, node);
      return automationHostUnavailable();
    }
    if (stopped || (authorizeDispatch && delivered.reason === 'already_delivered')) {
      return accessFailure ? continuationFailure(accessFailure) : continuationRevokedResponse(hostRestart);
    }
  }
  const marked = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) =>
    hostRestart && isWorkOrderStopped(latest) ? { abort: true } : { patch: { automationDispatchComplete: true } });
  if (hostRestart && (!marked.workOrder || isWorkOrderStopped(marked.workOrder))) return continuationRevokedResponse(true);
  response.jsonBody.workOrder = marked.workOrder;
  return response;
}

async function repairSuperMasterFinding({ store, finding, member, nowMs = Date.now() }) {
  const ownerSession = await store.getSession(finding.roomId);
  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  if (!ownerSession || (ownerSession.memberId !== member.memberId && member.role !== ROLES.OWNER)
    || !canMemberAccessSession(member, ownerSession, nodeMap.get(ownerSession.hostId) || null, nodeMap)) {
    return { status: 403, jsonBody: { code: 'FORBIDDEN', error: 'Repair owner access is required.' } };
  }
  let order = await store.getWorkOrder(finding.roomId, finding.workOrderId);
  const targets = order?.targetHostIds || Object.keys(order?.nodes || {});
  const receipt = order?.proactiveRepairReceipt;
  const replay = Boolean(finding.dispatchKey && receipt?.dispatchKey === finding.dispatchKey
    && receipt.defect === finding.defect && receipt.targetHostId === finding.targetHostId);
  const restartingTarget = order?.verificationAutoRestartPending
    && finding.targetHostId === order.verificationRestartHostId;
  const verifierTarget = finding.defect === 'stalled_verification'
    && (['preparing', 'verifying'].includes(order?.verificationStatus) || restartingTarget)
    && (finding.targetHostId === order?.verifierHostId || restartingTarget);
  const resolvedVerifierTarget = finding.defect === 'stalled_verification'
    && (order?.verificationStatus === 'verified' || Boolean(order?.supersededBy))
    && finding.targetHostId === order?.verifierHostId;
  const verifierSession = verifierTarget && await store.getSession(
    restartingTarget ? order.verificationRestartSessionId : order.verifierSessionId,
  );
  if (!order || targets.some((id) => !canMemberAccessAgentNode(member, id, nodeMap.get(id) || null))
    || (finding.targetHostId && !canMemberAccessAgentNode(member, finding.targetHostId, nodeMap.get(finding.targetHostId)))
    || (finding.targetHostId && !targets.includes(finding.targetHostId) && !verifierTarget && !resolvedVerifierTarget
      && finding.defect !== LEAD_TRIAGE_INCOMPLETE && !replay)
    || (!replay && verifierTarget && (!verifierSession
      || verifierSession.sessionRole !== VERIFIER_ROLE || verifierSession.hostId !== finding.targetHostId
      || verifierSession.targetWorkOrderId !== order.workOrderId
      || verifierSession.targetWorkOrderRoomId !== order.roomId
      || verifierSession.verificationRunId !== (restartingTarget ? order.verificationRestartOfRunId : order.verificationRunId)
      || !canMemberAccessAgentNode(member, finding.targetHostId, nodeMap.get(finding.targetHostId))
      || !canMemberAccessSession(member, verifierSession, nodeMap.get(finding.targetHostId), nodeMap)))) {
    return { status: 403, jsonBody: { code: 'FORBIDDEN', error: 'Repair target access is required.' } };
  }
  if (order.stoppedAt || order.verificationStatus === 'stopped') {
    return { status: 409, jsonBody: { code: 'WORK_ORDER_STOPPED', error: 'Stopped work orders cannot be repaired automatically.' } };
  }
  if (replay && finding.defect === 'stalled_verification') {
    return { status: 200, jsonBody: { workOrder: order, deduplicated: true } };
  }
  if (finding.defect === LEAD_TRIAGE_INCOMPLETE) {
    if (!needsLeadTriageHandback(order)) {
      return { status: 200, jsonBody: { workOrder: order, alreadyResolved: true } };
    }
    if (order.pendingHumanApproval || order.pendingApproval || order.escalationTier === 'needs_human_decision') {
      return { status: 409, jsonBody: { code: 'HUMAN_APPROVAL_REQUIRED', error: 'Human boundary orders cannot be auto-woken.' } };
    }
    const parent = await resolveLeadTriageParent(store, order);
    if (!parent || (finding.targetHostId && parent.hostId !== finding.targetHostId)
      || !await canAccessLeadTriage(store, member, parent, order, nodeMap)) {
      return { status: 403, jsonBody: { code: 'FORBIDDEN', error: 'Authorized parent Super Master access is required.' } };
    }
    if (Number(order.triageParentHandbackLeaseUntil || 0) > 0 && Number(order.triageParentHandbackLeaseUntil) <= nowMs) {
      const cleared = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => (
        Number(latest.triageParentHandbackLeaseUntil || 0) > 0 && Number(latest.triageParentHandbackLeaseUntil) <= nowMs
          ? { patch: { triageParentHandbackLeaseUntil: 0 } }
          : { abort: true }
      ));
      if (cleared.workOrder) order = cleared.workOrder;
    }
    const woken = await wakeTriage(store, order);
    const latest = (await store.getWorkOrder(order.roomId, order.workOrderId)) || woken || order;
    return { status: 200, jsonBody: { workOrder: latest } };
  }
  if (finding.defect === 'orphan_timeout' && isWorkOrderTimeout(order)) {
    const result = await triggerSuperMasterWorkOrderVerification(store, order.roomId, order);
    const ref = result?.workOrder?.supersededBy;
    if (ref) {
      const replacementOwner = await store.getSession(ref.roomId);
      const replacement = await store.getWorkOrder(ref.roomId, ref.workOrderId);
      if (!replacementOwner || !replacement
        || !canMemberAccessSession(member, replacementOwner, nodeMap.get(replacementOwner.hostId), nodeMap)
        || (replacement.targetHostIds || Object.keys(replacement.nodes || {}))
          .some((id) => !canMemberAccessAgentNode(member, id, nodeMap.get(id)))) {
        return { status: 403, jsonBody: { code: 'FORBIDDEN', error: 'Replacement access is required.' } };
      }
      return { status: 200, jsonBody: { workOrder: replacement } };
    }
    return { status: 409, jsonBody: {
      code: 'TIMEOUT_RECOVERY_NOT_APPLIED', error: result?.workOrder?.verificationEvidence || 'Continuation is pending or unavailable.',
    } };
  }
  if (finding.defect === 'stalled_verification') {
    if (order.verificationStatus === 'verified' || order.supersededBy) {
      return { status: 200, jsonBody: { workOrder: order, alreadyResolved: true } };
    }
    if (order.verificationStatus === 'pending_verification' && !order.verificationAutoRestartPending
      && !order.pendingHumanApproval && !order.pendingApproval
      && !order.humanResolvedAt && order.escalationTier !== 'needs_human_decision'
      && !['running', 'queued', 'retrying'].includes(order.status)) {
      await triggerSuperMasterWorkOrderVerification(store, order.roomId, order);
      const updated = await store.getWorkOrder(order.roomId, order.workOrderId);
      if (updated && updated.verificationStatus !== 'pending_verification') {
        return { status: 200, jsonBody: { workOrder: updated } };
      }
    }
    const activeVerifier = order.verifierSessionId && await store.getSession(order.verifierSessionId);
    const { verificationProgressAt } = require('../lib/superMasterProactive');
    const restarted = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => {
      if (latest.stoppedAt || latest.verificationStatus === 'stopped'
        || latest.supersededBy || latest.humanResolvedAt || latest.pendingHumanApproval
        || ['running', 'queued', 'retrying'].includes(latest.status)) return { abort: true };
      if (latest.verificationAutoRestartPending) return { abort: true, result: { resume: true } };
      if (!['preparing', 'verifying'].includes(latest.verificationStatus)
        || latest.verificationRunId !== order.verificationRunId
        || !(verificationProgressAt(latest, activeVerifier?.updatedAt) <= nowMs - 30 * 60000)) return { abort: true };
      return { patch: {
        verificationAutoRestartPending: true, verificationRestartOfRunId: latest.verificationRunId,
        verificationRestartDispatchKey: finding.dispatchKey || '',
        verificationRestartHostId: latest.verifierHostId, verificationRestartSessionId: latest.verifierSessionId,
        verificationDeliveryKey: '', verificationStatus: 'pending_verification',
        verificationAlertPending: false,
      }, result: { resume: true } };
    });
    order = restarted.workOrder;
    if (restarted.result?.resume) {
      if (order.verificationRunId === order.verificationRestartOfRunId && order.verifierSessionId) {
        await store.updateSession(order.verifierSessionId, { hidden: true, archivedAt: new Date(nowMs).toISOString() });
        await store.deletePendingTurnsForSession(order.verifierHostId, order.verifierSessionId);
      }
      await triggerSuperMasterWorkOrderVerification(store, order.roomId, order);
      order = await store.getWorkOrder(order.roomId, order.workOrderId);
      if (order.verificationRunId !== order.verificationRestartOfRunId
        && order.verificationStatus === 'verifying') {
        if (!order.verificationAutoRestartPending && (!finding.dispatchKey
          || order.proactiveRepairReceipt?.dispatchKey === finding.dispatchKey)) {
          return { status: 200, jsonBody: { workOrder: order } };
        }
        const marked = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => (
          latest.verificationRunId === order.verificationRunId
            ? { patch: {
              verificationAutoRestartPending: false,
              ...(finding.dispatchKey ? { proactiveRepairReceipt: {
                dispatchKey: finding.dispatchKey, defect: finding.defect, targetHostId: finding.targetHostId,
                verificationRunId: latest.verificationRunId, completedAt: new Date(nowMs).toISOString(),
              } } : {}),
            }, result: { applied: true } } : { abort: true }
        ));
        if (marked.result?.applied) return { status: 200, jsonBody: { workOrder: marked.workOrder } };
      }
    }
  }
  return { status: 409, jsonBody: { code: 'REPAIR_NOT_APPLIED', error: 'The finding changed, repair is pending, or human attention is required.' } };
}

async function runSuperMasterAutomationTick({ store = getStore(), triggerHostId, nowMs = Date.now() } = {}) {
  return require('../lib/superMasterCadence').runSuperMasterCadence({
    store, triggerHostId, nowMs, dispatch: dispatchAutomaticWorkOrder,
    repair: ({ finding, member }) => repairSuperMasterFinding({ store, finding, member, nowMs }),
  });
}

async function handleRetryWorkOrder(request) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  const workOrderId = sanitizeId(request.params && request.params.workOrderId);
  if (!sessionId || !workOrderId) {
    return { status: 400, jsonBody: { error: 'Missing sessionId or workOrderId' } };
  }

  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };

  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };
  if (session.kind !== 'room') {
    return { status: 400, jsonBody: { error: '仅群聊讨论室支持派单重试。' } };
  }

  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    return { status: 403, jsonBody: { error: 'Forbidden' } };
  }

  const existing = typeof store.getWorkOrder === 'function' ? await store.getWorkOrder(sessionId, workOrderId) : null;
  if (!existing) return { status: 404, jsonBody: { error: '派单记录不存在。' } };

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  if (session.activeHopChain && session.activeHopChain.stopped === true && !body.allowStoppedOverride) {
    return {
      status: 409,
      jsonBody: {
        error: '执行门禁拦截：当前群聊已处于停止状态，禁止重试派单。',
        code: 'ROOM_STOPPED',
      },
    };
  }

  const targetIds = Array.isArray(existing.targetHostIds) ? existing.targetHostIds : Object.keys(existing.nodes || {});
  const requestedIds = Array.isArray(body.hostIds) && body.hostIds.length > 0
    ? body.hostIds.map((id) => sanitizeId(id)).filter((id) => targetIds.includes(id))
    : targetIds;

  // Partial retry strictly preserves already-completed nodes and only retries failed/timed_out/offline nodes
  const retryHostIds = Array.from(new Set(requestedIds)).filter((hid) => {
    const n = existing.nodes && existing.nodes[hid];
    return n && RETRYABLE_NODE_STATUSES.has(n.status);
  });

  if (retryHostIds.length === 0) {
    return { status: 400, jsonBody: { error: '没有可重试的失败、超时或离线节点（已完成节点将自动保留）。' } };
  }

  const snap = existing.configSnapshot || {};
  const executionMode = EXECUTION_MODES.includes(snap.executionMode) ? snap.executionMode : 'hitl';
  const frozenProjectRepo = snap.projectRepo || null;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const deadlineAt = '';

  const memberPayload = {
    memberId: member.memberId,
    displayName: member.displayName,
    role: member.role,
    workspaceKey: member.workspaceKey,
    approvalPolicy: member.approvalPolicy,
    systemPromptHint: member.systemPromptHint,
  };

  const retryPlan = {};
  const plannedDispatches = [];
  const checkContinuationRetry = async (order, target, currentNodes) => {
    if (order.automationMeta?.kind === LEAD_TRIAGE_CONTINUATION
      && !await leadContinuationAuthorized(store, order.automationMeta, target.hostId, order)) {
      return { ok: false, reason: 'forbidden' };
    }
    return evaluateContinuationAccess(store, member, order.continuationOf, order.pivotRoot,
      { ...target, kind: 'direct' }, currentNodes, order,
      { ...explicitContinuationAccess(order), targetRoomId: order.roomId });
  };
  const latestPInfos = buildParticipantInfos(retryHostIds, hostMap, nodeMap, session.participantConfigs, {
    projectRepo: frozenProjectRepo,
    toolkits: session.toolkits || [],
    member,
  });

  for (const hid of retryHostIds) {
    const frozenNode = (snap.nodes && snap.nodes[hid]) || {
      hostId: hid,
      displayName: (existing.nodes && existing.nodes[hid] && existing.nodes[hid].displayName) || hid,
      adapterType: (existing.nodes && existing.nodes[hid] && existing.nodes[hid].adapterType) || 'dsh',
      machine: '',
      model: '',
      rolePrompt: '',
      workspaceId: '',
      workspaceTitle: '',
      workspacePath: '',
      matchedGit: null,
    };
    const hostRecord = hostMap.get(hid) || null;
    const agentNode = nodeMap.get(hid) || null;
    const liveInfo = latestPInfos.find((p) => p.hostId === hid) || frozenNode;
    const perm = canMemberDispatchHost(member, hid, frozenNode, nodeMap);

    if (!perm.allowed) {
      retryPlan[hid] = { status: WORK_ORDER_NODE_STATUSES.FAILED, error: perm.reason };
      continue;
    }
    const fault = executionHostFault(hostRecord, nowMs);
    if (fault) {
      retryPlan[hid] = fault === 'host_offline' ? { status: WORK_ORDER_NODE_STATUSES.OFFLINE, error: '节点当前离线' }
        : { status: WORK_ORDER_NODE_STATUSES.FAILED, error: `节点暂不可执行（${fault}）` };
      continue;
    }

    const wsCheck = resolveWorkOrderNodeWorkspace({
      hostId: hid,
      hostInfo: liveInfo,
      hostRecord,
      agentNode,
      member,
      projectRepo: frozenProjectRepo,
      overrideWorkspaceId: frozenNode.workspaceId || '',
    });
    if (!wsCheck.ready) {
      retryPlan[hid] = {
        status: WORK_ORDER_NODE_STATUSES.FAILED,
        error: wsCheck.reason || '本机工作区校验未通过（不自动切换目录）',
      };
      continue;
    }
    if (frozenNode.workspacePath && wsCheck.workspacePath && frozenNode.workspacePath !== wsCheck.workspacePath) {
      retryPlan[hid] = {
        status: WORK_ORDER_NODE_STATUSES.FAILED,
        error: '本机工作区路径与冻结快照不一致，已拦截执行（不自动切换目录）',
      };
      continue;
    }

    const effectiveSnap = {
      ...frozenNode,
      workspaceId: frozenNode.workspaceId || wsCheck.workspaceId,
      workspaceTitle: frozenNode.workspaceTitle || wsCheck.workspaceTitle,
      workspacePath: frozenNode.workspacePath || wsCheck.workspacePath,
      matchedGit: frozenNode.matchedGit || wsCheck.matchedGit,
    };

    if (existing.continuationOf) {
      const access = await checkContinuationRetry(existing, { ...effectiveSnap, hostId: hid }, nodeMap);
      if (!access.ok) return continuationFailure(access.reason);
    }

    let execSessionId = (existing.nodes && existing.nodes[hid] && existing.nodes[hid].execSessionId) || '';
    if (!execSessionId) {
      const execSession = await store.createSession({
        ...(effectiveSnap.azureContext ? { azureContext: effectiveSnap.azureContext } : {}),
        memberId: member.memberId,
        hostId: hid,
        title: `[派单] ${existing.title || '派单任务'}`.slice(0, 80),
        agentType: effectiveSnap.adapterType === 'copilot-cli' ? 'copilot' : 'dsh',
        workspaceKey: member.workspaceKey,
        workspaceId: effectiveSnap.workspaceId,
        workspaceTitle: effectiveSnap.workspaceTitle,
        workspacePath: effectiveSnap.workspacePath,
        sourceSessionId: sessionId,
        sourceSessionTitle: session.title || '',
        sourceTurnId: existing.sourceTurnId || '',
        workOrderId,
        workOrderRoomId: sessionId,
      });
      execSessionId = execSession.sessionId;
    }
    const turnId = `t_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    retryPlan[hid] = {
      status: WORK_ORDER_NODE_STATUSES.RUNNING,
      execSessionId,
      turnId,
      workspaceTitle: effectiveSnap.workspaceTitle,
      workspacePath: effectiveSnap.workspacePath,
    };
    plannedDispatches.push({ hostId: hid, nodeSnap: effectiveSnap, execSessionId, turnId });
  }

  const { workOrder: updatedWo, result: mutResult } = await store.mutateWorkOrder(sessionId, workOrderId, (latest) => {
    if ((latest.stoppedAt || '') !== (existing.stoppedAt || '')) {
      return { abort: true, result: { stopped: true } };
    }
    const nextNodes = { ...(latest.nodes || {}) };
    const nextBatchAttempt = Number(latest.batchAttempt || 1) + 1;
    for (const hid of retryHostIds) {
      const prev = nextNodes[hid];
      const plan = retryPlan[hid];
      if (!prev || !plan || prev.status === WORK_ORDER_NODE_STATUSES.COMPLETED) continue;
      if (plan.status === WORK_ORDER_NODE_STATUSES.RUNNING) {
        nextNodes[hid] = {
          ...prev,
          execSessionId: plan.execSessionId,
          turnId: plan.turnId,
          workspaceTitle: plan.workspaceTitle || prev.workspaceTitle,
          workspacePath: plan.workspacePath || prev.workspacePath,
          attempt: Number(prev.attempt || 1) + 1,
          status: WORK_ORDER_NODE_STATUSES.RUNNING,
          startedAt: nowIso,
          deadlineAt,
          completedAt: '',
          stoppedAt: '',
          error: '',
        };
      } else {
        nextNodes[hid] = {
          ...prev,
          attempt: Number(prev.attempt || 1) + 1,
          status: plan.status,
          startedAt: nowIso,
          deadlineAt: '',
          completedAt: nowIso,
          error: plan.error || '重试失败',
        };
      }
    }
    const nextStatus = deriveWorkOrderStatus(nextNodes, targetIds);
    const allTerminal = targetIds.every((hid) => nextNodes[hid] && TERMINAL_NODE_STATUSES.has(nextNodes[hid].status));
    return {
      patch: {
        nodes: nextNodes,
        status: nextStatus,
        batchAttempt: nextBatchAttempt,
        stoppedAt: '',
        ...resetHumanDecisionState(),
        verificationStatus: latest.dispatchedBySuperMasterSessionId ? 'pending_delivery' : '',
        verificationPrecheck: null,
        ...(allTerminal ? { summaryAttempt: nextBatchAttempt } : {}),
      },
      result: { allTerminal },
    };
  });

  if (mutResult?.stopped) {
    return { status: 409, jsonBody: { code: 'WORK_ORDER_STOPPED', error: 'The work order was stopped during retry preparation.' } };
  }
  if (!updatedWo) {
    return { status: 404, jsonBody: { error: '派单记录不存在。' } };
  }

  await sendToGroup({
    group: sessionGroup(sessionId),
    message: buildEnvelope(
      EVENT_TYPES.ROOM_WORK_ORDER,
      { workOrder: updatedWo, summary: summarizeWorkOrder(updatedWo) },
      { sessionId },
    ),
  }).catch(() => {});

  for (const item of plannedDispatches) {
    let access;
    const authorizeDispatch = updatedWo.continuationOf ? async () => {
      access = null;
      const [latest, { nodeMap: currentNodes }] = await Promise.all([
        store.getWorkOrder(sessionId, workOrderId), loadNodeAndHostMaps(store),
      ]);
      if (!sameOrder(latest?.continuationOf, updatedWo.continuationOf) || isWorkOrderStopped(latest)
        || latest.supersededBy || latest.nodes?.[item.hostId]?.turnId !== item.turnId) return false;
      access = await checkContinuationRetry(latest, { ...item.nodeSnap, hostId: item.hostId }, currentNodes);
      return access.ok;
    } : undefined;
    const rejectRetry = async () => {
      if (!access) return { status: 409, jsonBody: { code: 'WORK_ORDER_RETRY_CHANGED', error: 'The retry route changed before dispatch.' } };
      const failure = continuationFailure(access.reason);
      await store.mutateWorkOrder(sessionId, workOrderId, (latest) => {
        const node = latest.nodes?.[item.hostId];
        if (node?.turnId !== item.turnId || node.status !== WORK_ORDER_NODE_STATUSES.RUNNING || isWorkOrderStopped(latest)) {
          return { abort: true };
        }
        const nodes = { ...latest.nodes, [item.hostId]: {
          ...node, status: WORK_ORDER_NODE_STATUSES.FAILED, completedAt: new Date().toISOString(), error: failure.jsonBody.error,
        } };
        return { patch: { nodes, status: deriveWorkOrderStatus(nodes, targetIds) } };
      });
      return failure;
    };
    if (authorizeDispatch && !await authorizeDispatch()) return rejectRetry();
    const execPrompt = buildWorkOrderPrompt({
      workOrder: updatedWo,
      nodeSnapshot: item.nodeSnap,
      roomTitle: session.isSuperMaster ? (session.title || 'Super Master') : (session.title || 'Group Chat'),
      continuationSource: access?.sourceOrder,
    });
    await store.appendMessage(item.execSessionId, {
      turnId: item.turnId,
      role: 'user',
      content: execPrompt,
      senderType: 'member',
      senderId: member.memberId,
      senderName: member.displayName || member.memberId,
    });
    const env = buildEnvelope(
      EVENT_TYPES.TURN_START,
      {
        prompt: execPrompt,
        attachments: [],
        ...(item.nodeSnap.model ? { model: item.nodeSnap.model } : {}),
        ...(item.nodeSnap.workspacePath ? { workspacePath: item.nodeSnap.workspacePath } : {}),
        ...(item.nodeSnap.workspacePath || (frozenProjectRepo && frozenProjectRepo.repo) ? { requireWorkspacePath: true } : {}),
        executionMode,
        taskType: updatedWo.taskType,
        deliveryMode: 'normal',
        autoApprove: executionMode === 'autopilot',
        ...(updatedWo.reasoningEffort || updatedWo.configSnapshot?.reasoningEffort
          ? { reasoningEffort: updatedWo.reasoningEffort || updatedWo.configSnapshot.reasoningEffort } : {}),
        reportFailureToHub: true,
        ...workOrderTurnFields(updatedWo),
        member: memberPayload,
      },
      {
        sessionId: item.execSessionId,
        turnId: item.turnId,
        hostId: item.hostId,
        sessionGroup: sessionGroup(item.execSessionId),
      },
    );
    await dispatchTurnStartReliably(store, item.hostId, env, {
      authorizeDispatch, authorizeTransport: authorizeDispatch, requireDurability: Boolean(authorizeDispatch),
    });
    if (authorizeDispatch && !access?.ok) {
      await clearWorkOrderTurnDispatch(store, item);
      return rejectRetry();
    }
  }

  if (mutResult && mutResult.allTerminal) {
    await postWorkOrderSummaryToRoom(store, sessionId, updatedWo).catch(() => {});
  }

  return {
    status: 202,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      workOrder: updatedWo,
      retriedHostIds: retryHostIds,
    },
  };
}

async function handleListRoomAgents(request) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) return { status: 400, jsonBody: { error: 'Missing sessionId' } };

  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };
  if (session.kind !== 'room') {
    return { status: 400, jsonBody: { error: '仅群聊讨论室支持查询成员列表。' } };
  }

  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  const actor = await authenticateWorkOrderActor(request, store, session, {
    requireSourceMessage: false,
    nodeMap, verifierAction: 'listAgents',
  });
  if (!actor.ok) {
    return { status: actor.status, jsonBody: { error: actor.error, code: actor.code } };
  }
  const member = actor.member;
  const nowMs = Date.now();
  const participants = Array.isArray(session.participants) ? session.participants : [];
  const participantInfos = buildParticipantInfos(participants, hostMap, nodeMap, session.participantConfigs, {
    projectRepo: session.projectRepo || null,
    toolkits: session.toolkits || [],
    member,
  });

  const leadPid = sanitizeId(session.leadHostId || '');
  const hasProjectRepo = Boolean(session.projectRepo && session.projectRepo.repo);
  const agents = participantInfos.map((info) => {
    const backingHostId = info.hostId;
    const hostRecord = hostMap.get(backingHostId) || null;
    const agentNode = nodeMap.get(backingHostId) || null;
    const online = isHostOnline(hostRecord, nowMs);
    const wsCheck = resolveWorkOrderNodeWorkspace({
      hostId: backingHostId,
      hostInfo: info,
      hostRecord,
      agentNode,
      member,
      projectRepo: session.projectRepo || null,
    });
    const workspaceMatched = hasProjectRepo ? Boolean(wsCheck.ready && wsCheck.workspacePath) : Boolean(wsCheck.ready);
    return {
      participantId: info.participantId || backingHostId,
      hostId: backingHostId,
      displayName: info.displayName || backingHostId,
      adapterType: info.adapterType || 'dsh',
      machine: info.machine || '',
      online,
      isLead: Boolean(leadPid && (info.participantId === leadPid || backingHostId === leadPid)),
      rolePrompt: info.rolePrompt || '',
      model: info.model || '',
      workspaceMatched,
      workspaceId: wsCheck.workspaceId || '',
      workspaceTitle: wsCheck.workspaceTitle || '',
      workspacePath: wsCheck.workspacePath || '',
      matchedGit: wsCheck.matchedGit || null,
      workspaceReason: wsCheck.ready ? '' : (wsCheck.reason || '无匹配工作目录'),
    };
  });

  agents.sort((a, b) => {
    const score = (x) => (x.online && x.workspaceMatched ? 0 : (x.online ? 1 : (x.workspaceMatched ? 2 : 3)));
    return score(a) - score(b);
  });

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      roomId: sessionId,
      projectRepo: session.projectRepo || null,
      agents,
      hasMatchingOnlineAgent: agents.some((a) => a.online && a.workspaceMatched),
    },
  };
}

async function handleGetWorkOrder(request) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  const workOrderId = sanitizeId(request.params && request.params.workOrderId);
  if (!sessionId || !workOrderId) {
    return { status: 400, jsonBody: { error: 'Missing sessionId or workOrderId' } };
  }

  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };
  if (!isWorkOrderOwnerSession(session)) {
    return { status: 400, jsonBody: { error: '仅群聊讨论室或 Super Master 会话支持查询工单。' } };
  }

  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  const actor = await authenticateWorkOrderActor(request, store, session, {
    requireSourceMessage: false,
    allowProjectHistory: true,
    nodeMap,
    verifierAction: 'read',
  });
  if (!actor.ok) {
    return { status: actor.status, jsonBody: { error: actor.error, code: actor.code } };
  }

  const existing = typeof store.getWorkOrder === 'function'
    ? await store.getWorkOrder(sessionId, workOrderId)
    : null;
  if (!existing || existing.roomId !== sessionId || (actor.project && !(actor.actorType === 'member'
    ? projectLedgerContainsOrder(actor.project, session, existing) : projectOwnsOrder(actor.project, existing, session)))) {
    return { status: 404, jsonBody: { error: '派单记录不存在或不属于本群。', code: 'NOT_FOUND' } };
  }
  const reconciled = await reconcileWorkOrderLiveness(store, sessionId, existing, Date.now(), { hostMap }).catch(() => existing);
  const query = request.query?.get ? request.query : new URL(request.url || 'http://localhost/').searchParams;
  const compact = ['1', 'true'].includes(query.get('compact'));
  const workOrder = compact ? await compactStoredWorkOrderForStatus(store, reconciled) : reconciled;
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      workOrder,
      summary: compact ? workOrder.summary : summarizeWorkOrder(workOrder),
    },
  };
}

async function handleGetWorkOrderResult(request) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  const workOrderId = sanitizeId(request.params && request.params.workOrderId);
  if (!sessionId || !workOrderId) {
    return { status: 400, jsonBody: { error: 'Missing sessionId or workOrderId' } };
  }
  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };
  if (!isWorkOrderOwnerSession(session)) {
    return { status: 400, jsonBody: { error: '仅群聊讨论室或 Super Master 会话支持查询工单。' } };
  }
  const { nodeMap } = await loadNodeAndHostMaps(store);
  const actor = await authenticateWorkOrderActor(request, store, session, {
    requireSourceMessage: false, allowProjectHistory: true, nodeMap, verifierAction: 'read',
  });
  if (!actor.ok) return { status: actor.status, jsonBody: { error: actor.error, code: actor.code } };
  const existing = typeof store.getWorkOrder === 'function' ? await store.getWorkOrder(sessionId, workOrderId) : null;
  if (!existing || existing.roomId !== sessionId || (actor.project && !(actor.actorType === 'member'
    ? projectLedgerContainsOrder(actor.project, session, existing) : projectOwnsOrder(actor.project, existing, session)))) {
    return { status: 404, jsonBody: { error: '派单记录不存在或不属于本群。', code: 'NOT_FOUND' } };
  }
  const query = request.query?.get ? request.query : new URL(request.url || 'http://localhost/').searchParams;
  const page = await readWorkOrderResultArtifactPage(store, existing, {
    hostId: sanitizeId(query.get('hostId') || ''),
    appendId: sanitizeId(query.get('appendId') || ''),
    offset: query.get('offset'),
    limit: query.get('limit'),
  });
  if (!page.ok) return { status: page.status || 404, jsonBody: { error: page.error, code: page.code } };
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { workOrderId, roomId: sessionId, ...page },
  };
}

async function handleAppendWorkOrder(request) {
  return appendWorkOrder(request);
}

async function appendHumanDecisionRework(request, workOrder, decision, member, store) {
  return appendWorkOrder({
    headers: request.headers,
    params: { sessionId: workOrder.roomId, workOrderId: workOrder.workOrderId },
    json: async () => ({
      content: decision.note, idempotencyKey: `human_${decision.id}`,
      riskActions: evaluateDispatchGate({ prompt: decision.note }).detectedHighRiskActions,
    }),
  }, {
    ok: true, actorType: 'member', member, hostId: '', dispatchSource: 'human',
    humanDecision: decision,
  }, store);
}

async function appendWorkOrder(request, reworkActor = null, store = getStore()) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  const workOrderId = sanitizeId(request.params && request.params.workOrderId);
  if (!sessionId || !workOrderId) {
    return { status: 400, jsonBody: { error: 'Missing sessionId or workOrderId' } };
  }

  const session = await store.getSession(sessionId);
  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };
  if (!isWorkOrderOwnerSession(session)) {
    return { status: 400, jsonBody: { error: '仅群聊讨论室或 Super Master 会话支持工单追加。' } };
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }

  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  let actor = reworkActor || await authenticateWorkOrderActor(request, store, session, {
    requireSourceMessage: true,
    body,
    nodeMap,
    verifierAction: 'append',
  });
  if (!actor.ok) {
    return { status: actor.status, jsonBody: { error: actor.error, code: actor.code } };
  }
  if (reworkActor && isProjectCoordinator(session)) {
    const phase = await resolveProjectPhase(store, session);
    const project = phase?.project || null;
    if (!project || actor.member.role !== ROLES.OWNER || actor.member.memberId !== project.ownerMemberId) {
      return { status: 403, jsonBody: projectRoomDenial() };
    }
    actor = { ...actor, project };
  }
  if (actor.delegatedBySuperMaster || (actor.project && actor.actorType === 'host')) {
    const policyCheck = await checkSuperMasterPolicyGate(store, { ...actor, delegatedBySuperMaster: true },
      'append_task', !actor.project && Boolean(body.explicitApproval));
    if (!policyCheck.allowed) {
      return {
        status: policyCheck.status,
        jsonBody: {
          error: policyCheck.error,
          code: policyCheck.code,
          action: policyCheck.action,
          decision: policyCheck.decision,
        },
      };
    }
  }
  const member = actor.member;

  const existing = typeof store.getWorkOrder === 'function'
    ? await store.getWorkOrder(sessionId, workOrderId)
    : null;
  if (!existing || existing.roomId !== sessionId || (actor.project && !projectOwnsOrder(actor.project, existing, session))) {
    return { status: 404, jsonBody: { error: '派单记录不存在或不属于本群。', code: 'NOT_FOUND' } };
  }
  const reworkIntent = reworkActor?.reworkIntent || (actor.verifierSession ? {
    runId: actor.verifierSession.verificationRunId,
    appendId: existing.verificationReworkAppendId, turnId: existing.verificationReworkTurnId,
  } : null);
  const serialTrigger = serialSource(actor);
  const canStartSerialRework = (order) => order.verificationStatus === 'rejected'
    && order.verificationSerialRework?.sourceMessageId === serialTrigger.messageId
    && order.verificationSerialRework.turnId === order.verificationSerial?.turnId
    && matchesSerialSource(order, actor, serialTrigger);
  const staleSerialRework = () => ({ status: 409, jsonBody: {
    code: 'STALE_VERIFICATION_RUN', error: 'This serial verification trigger has no active rework decision.',
  } });
  if (serialTrigger && !matchesSerialSource(existing, actor, serialTrigger)) return staleSerialRework();
  if (reworkIntent && (existing.verificationRunId !== reworkIntent.runId
    || existing.verificationReworkRunId !== reworkIntent.runId || !existing.verificationReworkPending)) {
    return { status: 200, jsonBody: { workOrder: existing, superseded: true } };
  }
  if (actor.verifierSession) {
    body = {
      ...body, idempotencyKey: `rework_${existing.verificationRunId}`,
      content: `[自动验收返工] ${existing.verificationReworkEvidence}`, explicitApproval: false,
    };
  }
  const content = String(body.content || '').trim().slice(0, 6000);
  if (!content) {
    return { status: 400, jsonBody: { error: '追加需求内容不能为空。', code: 'EMPTY_CONTENT' } };
  }

  const snap = existing.configSnapshot || {};
  const frozenExecMode = reworkActor?.hostRestartResume ? hostRecoveryExecutionMode(existing)
    : EXECUTION_MODES.includes(snap.executionMode) ? snap.executionMode : 'hitl';
  if (body.executionMode && isExecutionModeEscalation(body.executionMode, frozenExecMode)) {
    return {
      status: 403,
      jsonBody: {
        error: `执行门禁拦截：追加需求必须严格沿用原工单已批准的执行模式（${frozenExecMode}），禁止提权为 ${body.executionMode}。`,
        code: 'EXECUTION_MODE_ESCALATION_BLOCKED',
      },
    };
  }

  const gate = evaluateDispatchGate({
    session,
    executionMode: frozenExecMode,
    taskType: existing.taskType || 'implementation',
    prompt: content,
    riskActions: body.riskActions,
    dispatchSource: actor.dispatchSource,
    requestedByHostId: actor.requestedByHostId,
    delegatedBySuperMaster: Boolean(actor.delegatedBySuperMaster),
    explicitApproval: actor.actorType === 'host' ? false : body.explicitApproval,
    allowStoppedOverride: actor.actorType === 'host' ? false : Boolean(body.allowStoppedOverride),
  });
  if (!gate.allowed) {
    return {
      status: gate.status || 403,
      jsonBody: {
        error: gate.error,
        code: gate.code,
        ...(gate.detectedHighRiskActions && gate.detectedHighRiskActions.length > 0
          ? { detectedHighRiskActions: gate.detectedHighRiskActions }
          : {}),
      },
    };
  }

  const sourceMessageId = actor.sourceMessage?.messageId || String(body.sourceMessageId || '').trim().slice(0, 80);
  const appendKeyInfo = computeAppendKey({
    workOrderId,
    idempotencyKey: serialTrigger ? `serial_rework_${existing.verificationSerial.turnId}` : body.idempotencyKey,
    sourceMessageId,
    content,
  });
  const existingAppends = Array.isArray(existing.appends) ? existing.appends : [];
  const appendAccessDenied = () => ({ status: 403, jsonBody: {
    code: 'FORBIDDEN', error: 'Access to the bound append owner session, execution session, or workspace has been revoked.',
  } });
  const dupAppend = findDuplicateAppend(existingAppends, appendKeyInfo);
  if (dupAppend) {
    const recovered = dupAppend.dispatchStatus === 'pending'
      ? await dispatchWorkOrderAppendTurn(store, session, existing, dupAppend, existingAppends.indexOf(dupAppend) + 1, member)
      : { workOrder: existing };
    if (recovered.accessDenied) return appendAccessDenied();
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        workOrder: recovered.workOrder,
        append: dupAppend,
        deduplicated: true,
        route: dupAppend.route || (dupAppend.status === WORK_ORDER_APPEND_STATUSES.QUEUED ? 'queue' : 'resume'),
      },
    };
  }
  if (serialTrigger && !canStartSerialRework(existing)) return staleSerialRework();

  const targetIds = Array.isArray(existing.targetHostIds) ? existing.targetHostIds : Object.keys(existing.nodes || {});
  const targetHostId = targetIds[0] || '';
  const node = targetHostId && existing.nodes ? existing.nodes[targetHostId] : null;
  if (!targetHostId || !node) {
    return {
      status: 409,
      jsonBody: { error: '工单缺少有效执行节点，无法追加。', code: 'WORK_ORDER_NOT_APPENDABLE' },
    };
  }
  if (!canMemberAccessAgentNode(member, targetHostId, nodeMap.get(targetHostId) || null)) {
    return { status: 403, jsonBody: { error: `无权向节点 ${targetHostId} 追加任务。`, code: 'FORBIDDEN' } };
  }

  const hostRecord = hostMap.get(targetHostId) || null;
  const fault = executionHostFault(hostRecord, Date.now());
  const online = !fault;
  const allowHostRestartResume = Boolean(reworkActor?.hostRestartResume) && online && Boolean(node.execSessionId);
  if (!online || (node.status === WORK_ORDER_NODE_STATUSES.OFFLINE && !allowHostRestartResume)) {
    return {
      status: 409,
      jsonBody: {
        error: `执行节点 ${node.displayName || targetHostId} 暂不可执行，无法追加需求。`,
        code: 'WORK_ORDER_NOT_APPENDABLE',
        reason: !fault || fault === 'host_offline' ? 'offline' : fault,
      },
    };
  }
  if (
    (node.status === WORK_ORDER_NODE_STATUSES.FAILED && !allowHostRestartResume)
    || node.status === WORK_ORDER_NODE_STATUSES.TIMED_OUT
    || !node.execSessionId
  ) {
    return {
      status: 409,
      jsonBody: {
        error: `当前工单状态为「${node.status}」且不可直接追加，请先重试或新建工单。`,
        code: 'WORK_ORDER_NOT_APPENDABLE',
        reason: node.status || 'missing_exec_session',
      },
    };
  }

  const hasActiveAppend = existingAppends.some(
    (a) => a && (a.status === WORK_ORDER_APPEND_STATUSES.QUEUED || a.status === WORK_ORDER_APPEND_STATUSES.RUNNING),
  );
  const isBusy = node.status === WORK_ORDER_NODE_STATUSES.RUNNING || hasActiveAppend;
  const route = isBusy ? 'queue' : 'resume';
  const initialAppendStatus = isBusy ? WORK_ORDER_APPEND_STATUSES.QUEUED : WORK_ORDER_APPEND_STATUSES.RUNNING;

  const nowIso = new Date().toISOString();
  const appendId = reworkIntent?.appendId || `app_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const turnId = reworkIntent?.turnId || `t_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const appendRecord = {
    appendId,
    turnId,
    targetHostId,
    execSessionId: node.execSessionId,
    ...(reworkActor || actor.verifierSession || serialTrigger ? { rework: true } : {}),
    ...(allowHostRestartResume ? { hostRestartResume: true } : {}),
    content,
    sourceMessageId,
    idempotencyKey: appendKeyInfo.key,
    createdAt: nowIso,
    startedAt: isBusy ? '' : nowIso,
    completedAt: '',
    status: initialAppendStatus,
    route,
    dispatchStatus: 'pending',
    resultPreview: '',
    error: '',
    requestedBy: {
      actorType: actor.actorType,
      memberId: member.memberId,
      displayName: member.displayName || member.memberId,
      ...(actor.hostId ? { hostId: actor.hostId } : {}),
    },
  };
  if (!await canDeliverWorkOrderAppend(store, existing, appendRecord, member.memberId, { beforeCommit: true })) {
    return appendAccessDenied();
  }

  const commitAppend = (executor) => store.mutateWorkOrder(sessionId, workOrderId, async (latest) => {
    if (actor.project) {
      const phase = await resolveProjectPhase(store, await store.getSession(sessionId));
      if (!phase || !projectOwnsOrder(phase.project, latest, phase.phaseSession)) {
        return { abort: true, result: { projectScopeChanged: true } };
      }
      if (!reworkActor && !actor.verifierSession && !await resolveProjectOrderCoordinator(store, latest)) {
        return { abort: true, result: { projectScopeChanged: true } };
      }
    }
    if ((latest.stoppedAt || latest.verificationStatus === 'stopped')
      && (actor.actorType !== 'member' || actor.delegatedBySuperMaster || reworkIntent
        || (latest.stoppedAt || '') !== (existing.stoppedAt || ''))) {
      return { abort: true, result: { stopped: true } };
    }
    if (reworkActor?.humanDecision) {
      const decision = reworkActor.humanDecision;
      const saved = (latest.humanDecisions || []).find((entry) => entry.id === decision.id);
      const alreadyAppended = findDuplicateAppend(latest.appends || [], appendKeyInfo);
      if (!saved || saved.memberId !== member.memberId || (saved.status !== 'pending' && !alreadyAppended)
        || (!alreadyAppended && (String(latest.headSha || '') !== decision.headSha
          || String(latest.verificationRunId || '') !== decision.verificationRunId || latest.status !== decision.deliveryStatus))) {
        return { abort: true, result: { staleHumanDecision: true } };
      }
    }
    if (reworkIntent && (latest.verificationRunId !== reworkIntent.runId
      || latest.verificationReworkRunId !== reworkIntent.runId || !latest.verificationReworkPending)) {
      return { abort: true, result: { superseded: true } };
    }
    const latestAppends = Array.isArray(latest.appends) ? [...latest.appends] : [];
    const raceDup = findDuplicateAppend(latestAppends, appendKeyInfo);
    if (raceDup) {
      return { abort: true, result: { deduplicated: true, append: raceDup } };
    }
    if (serialTrigger && !canStartSerialRework(latest)) return { abort: true, result: { staleSerialRework: true } };
    const nextNodes = latest.nodes || {};
    const latestNode = nextNodes[targetHostId];
    const canResumeHostRestartNode = Boolean(reworkActor?.hostRestartResume)
      && [WORK_ORDER_NODE_STATUSES.FAILED, WORK_ORDER_NODE_STATUSES.OFFLINE].includes(latestNode?.status);
    if (latestNode?.execSessionId !== appendRecord.execSessionId
      || latestNode?.status === WORK_ORDER_NODE_STATUSES.TIMED_OUT
      || (!canResumeHostRestartNode && [WORK_ORDER_NODE_STATUSES.FAILED, WORK_ORDER_NODE_STATUSES.OFFLINE].includes(latestNode?.status))) {
      return { abort: true, result: { staleExecution: true } };
    }
    const busy = latestNode.status === WORK_ORDER_NODE_STATUSES.RUNNING || latestAppends.some(isActiveAppend);
    const added = {
      ...appendRecord, status: busy ? WORK_ORDER_APPEND_STATUSES.QUEUED : WORK_ORDER_APPEND_STATUSES.RUNNING,
      route: busy ? 'queue' : 'resume', startedAt: busy ? '' : nowIso,
    };
    if (reworkIntent) {
      // Reusing a turn ID after withdrawal must supersede its unsent fence, not a real host ACK.
      const { result: seq } = await store.mutateSession(sessionId, (room) => {
        const next = (room.workOrderAppendLeaseSeq || 1) + 1;
        return { patch: { workOrderAppendLeaseSeq: next }, result: next };
      }, { preserveUpdatedAt: true });
      if (!seq) throw new Error('Could not allocate a verifier rework dispatch fence.');
      added.dispatchLeaseSeq = seq;
    }
    latestAppends.push(added);
    const nextStatus = deriveWorkOrderStatus(nextNodes, targetIds, latestAppends);
    const acceptedDelivery = verifiedDelivery(latest);
    const reset = {
      stoppedAt: '',
      ...(acceptedDelivery ? { acceptedDelivery } : {}),
      ...resetHumanDecisionState(),
      ...(serialTrigger ? { verificationSerialRework: null } : {}),
      verificationStatus: latest.dispatchedBySuperMasterSessionId || reworkActor?.humanDecision || acceptedDelivery ? 'pending_delivery' : '',
      verificationPrecheck: null,
    };
    return {
      patch: { appends: latestAppends, status: nextStatus, ...reset },
      result: { deduplicated: false, append: added, appendIndex: latestAppends.length, prior: latest, resetFields: Object.keys(reset) },
    };
  }, { executor });

  const repo = !reworkActor && isUnifiedPremergeOrder(existing) && !existing.independentTask
    ? directFeatureRepo(session, actor, snap.projectRepo) : '';
  const claim = repo && await reserveFeatureExecutor(store, member, nodeMap, {
    roomId: sessionId, sourceMessageId, repo, workOrderId,
  });
  if (claim?.error) return claim.error;
  let committed;
  try {
    committed = await commitAppend(claim?.key ? claim : undefined);
  } finally {
    if (claim?.key && !ownsFeatureSource(committed?.workOrder, sourceMessageId, repo)) {
      await releaseFeatureExecutor(store, sessionId, claim, workOrderId);
    }
  }
  const { workOrder: updatedWo, result: mutRes } = committed;
  if (mutRes?.staleExecutor) return staleExecutor();
  if (mutRes?.stopped) return { status: 409, jsonBody: {
    code: 'WORK_ORDER_STOPPED', error: 'Stopped work orders cannot resume automatic rework.',
  } };
  if (mutRes?.projectScopeChanged) return { status: 403, jsonBody: projectRoomDenial() };
  if (mutRes?.staleHumanDecision) return { status: 409, jsonBody: {
    code: 'STALE_HUMAN_DECISION', error: 'Delivery changed before human rework could start. Create a continuation after reviewing the new evidence.',
  } };
  if (mutRes?.superseded) return { status: 200, jsonBody: { workOrder: updatedWo, superseded: true } };
  if (mutRes?.staleSerialRework) return staleSerialRework();
  if (mutRes?.staleExecution) return { status: 409, jsonBody: {
    code: 'WORK_ORDER_NOT_APPENDABLE', error: 'The execution node changed before the append was saved.',
  } };
  if (mutRes && mutRes.deduplicated) {
    const recovered = mutRes.append.dispatchStatus === 'pending'
      ? await dispatchWorkOrderAppendTurn(store, session, updatedWo, mutRes.append, updatedWo.appends.findIndex((a) => a.appendId === mutRes.append.appendId) + 1, member)
      : { workOrder: updatedWo };
    if (recovered.accessDenied) return appendAccessDenied();
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        workOrder: recovered.workOrder,
        append: mutRes.append,
        deduplicated: true,
        route: mutRes.append.route || route,
      },
    };
  }
  if (!updatedWo) {
    return { status: 404, jsonBody: { error: '派单记录不存在。', code: 'NOT_FOUND' } };
  }
  const dispatch = await dispatchWorkOrderAppendTurn(store, session, updatedWo, mutRes.append, mutRes.appendIndex, member);
  let dispatchedWo = dispatch.workOrder;
  if (dispatch.accessDenied) {
    const outcome = await rollbackDeniedAppend(store, updatedWo, mutRes, claim?.key ? { ...claim, repo } : null);
    if (!outcome?.delivered) return appendAccessDenied();
    dispatchedWo = await markAppendDispatchQueued(store, updatedWo, mutRes.append);
  }
  const summary = summarizeWorkOrder(dispatchedWo);
  await sendToGroup({
    group: sessionGroup(sessionId),
    message: buildEnvelope(
      EVENT_TYPES.ROOM_WORK_ORDER,
      { workOrder: dispatchedWo, summary },
      { sessionId },
    ),
  }).catch(() => {});

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      workOrder: dispatchedWo,
      append: dispatchedWo.appends.find((a) => a.appendId === appendId),
      route: mutRes.append.route,
      summary,
    },
  };
}

const isWorkOrderStopped = (order) => Boolean(order?.stoppedAt || order?.verificationStatus === 'stopped');
const sameAppendDispatch = (current, append) => current?.appendId === append.appendId
  && current.createdAt === append.createdAt && appendDispatchLeaseSeq(current) === appendDispatchLeaseSeq(append);

async function canDeliverWorkOrderAppend(store, workOrder, append, memberId, { beforeCommit = false } = {}) {
  const { hostId, sessionId } = appendTarget(workOrder, append);
  const target = sessionId && await store.getSession(sessionId);
  const node = workOrder.nodes?.[hostId];
  if (!memberId || !target || target.archivedAt || node?.execSessionId !== sessionId || target.hostId !== hostId
    || (target.workOrderId && target.workOrderId !== workOrder.workOrderId)
    || (target.workOrderRoomId && target.workOrderRoomId !== workOrder.roomId)) return false;
  if (append.hostRestartResume && !isAutomaticHostReady(await store.getHost(hostId), workOrder.configSnapshot?.requiredToolchains)) return false;
  const workspacePath = workOrder.configSnapshot?.nodes?.[hostId]?.workspacePath || node.workspacePath || '';
  return Boolean(await require('./sessionQueue').resolveQueueMember(store, memberId, target, hostId, {
    turnId: append.turnId, payload: { workspacePath, ...workOrderTurnFields(workOrder, append) },
  }, false, beforeCommit ? append : null));
}

async function rollbackDeniedAppend(store, committed, { append, prior, resetFields }, claim) {
  const { hostId, sessionId } = appendTarget(committed, append);
  const { workOrder, result } = await store.mutateWorkOrder(committed.roomId, committed.workOrderId, async (latest) => {
    const current = findBoundAppend(latest, hostId, sessionId, append.turnId);
    if (!sameAppendDispatch(current, append)
      || current.requestedBy?.memberId !== append.requestedBy.memberId
      || current.dispatchStatus !== 'pending' || !isActiveAppend(current)) return { abort: true };
    const execution = await store.getSession(sessionId);
    const active = execution?.queueActiveTurns?.[append.turnId];
    if ((matchesAppendRegistration(active, hostId, appendDispatchLeaseSeq(append)) && active.deliveredAt)
      || await findStoredAppendReceipt(store, latest, current)) {
      return { abort: true, result: { delivered: true } };
    }

    const appends = latest.appends.filter((entry) => entry !== current);
    const node = latest.nodes?.[hostId];
    const sameGeneration = !isStoppedWorkOrder(latest) && latest.batchAttempt === prior.batchAttempt;
    const successor = sameGeneration && current.status === WORK_ORDER_APPEND_STATUSES.RUNNING
      && node?.execSessionId === sessionId && node.status !== WORK_ORDER_NODE_STATUSES.RUNNING
      ? promoteQueuedAppend(latest, appends, hostId, sessionId, new Date().toISOString()) : null;
    const sameAppends = isDeepStrictEqual(appends, prior.appends || []);
    const patch = { appends: sameAppends ? prior.appends : appends };
    // Keep a newer delivery, verification result or stop instead of restoring a stale snapshot.
    if (sameGeneration) {
      if (latest.status === committed.status) {
        const sameTargets = isDeepStrictEqual(latest.nodes, prior.nodes) && isDeepStrictEqual(latest.targetHostIds, prior.targetHostIds);
        patch.status = sameAppends && sameTargets ? prior.status : deriveWorkOrderStatus(latest.nodes, latest.targetHostIds, appends);
      }
      if (sameAppends && latest.verificationStatus === committed.verificationStatus
        && latest.verificationRunId === prior.verificationRunId && latest.verificationDeliveryKey === prior.verificationDeliveryKey) {
        for (const key of resetFields) if (isDeepStrictEqual(latest[key], committed[key])) patch[key] = prior[key];
      }
    }
    return {
      patch, result: { rolledBack: true, resumeSuccessor: successor?.dispatchStatus === 'pending' },
      ...(claim && !ownsFeatureSource({ ...latest, ...patch }, append.sourceMessageId, claim.repo) ? { releaseExecutor: claim } : {}),
    };
  });
  if (result?.staleExecutor) throw new Error('Could not roll back the denied append executor reservation.');
  if (result?.rolledBack && claim) await releaseFeatureExecutor(store, committed.roomId, claim, committed.workOrderId);
  if (result?.resumeSuccessor) {
    try {
      await resumePendingAppendDispatch(store, workOrder, hostId, sessionId);
    } catch (error) {
      // The successor is already durably running/pending; normal liveness recovery can retry it.
      console.warn('[work-order] Successor dispatch deferred after denied append rollback.', committed.workOrderId, error.message);
    }
  }
  return result;
}

async function markAppendDispatchQueued(store, workOrder, append) {
  const { workOrder: updated } = await store.mutateWorkOrder(workOrder.roomId, workOrder.workOrderId, (latest) => {
    if (isStoppedWorkOrder(latest)) return { abort: true };
    const { hostId, sessionId } = appendTarget(workOrder, append);
    const current = findBoundAppend(latest, hostId, sessionId, append.turnId);
    if (!sameAppendDispatch(current, append) || !isActiveAppend(current) || current.dispatchStatus !== 'pending') {
      return { abort: true };
    }
    return { patch: { appends: latest.appends.map((a) => a === current ? { ...a, dispatchStatus: 'queued' } : a) } };
  });
  if (!updated) throw new Error('Work order disappeared while confirming append dispatch.');
  return updated;
}

async function hasDeliveredAppend(store, workOrder, append) {
  const { hostId, sessionId } = appendTarget(workOrder, append);
  const execution = await store.getSession(sessionId);
  const active = execution?.queueActiveTurns?.[append.turnId];
  return (matchesAppendRegistration(active, hostId, appendDispatchLeaseSeq(append)) && Boolean(active.deliveredAt))
    || Boolean(await findStoredAppendReceipt(store, workOrder, append));
}

async function withdrawUnsentAppend(store, target, order, append) {
  const { hostId, execSessionId, turnId } = target;
  const seq = appendDispatchLeaseSeq(append);
  const { result } = await store.mutateSession(execSessionId, async (session) => {
    const active = session.queueActiveTurns?.[turnId];
    if ((matchesAppendRegistration(active, hostId, seq) && active.deliveredAt)
      || await findStoredAppendReceipt(store, order, append)) return { abort: true, result: 'delivered' };
    if (active && !matchesAppendRegistration(active, hostId, seq)) return { abort: true, result: 'superseded' };
    const outbox = (session.queueOutbox || []).filter((entry) => entry.hostId !== hostId || entry.turnId !== turnId);
    if (!active && outbox.length === (session.queueOutbox || []).length) return { abort: true };
    const { [turnId]: removed, ...queueActiveTurns } = session.queueActiveTurns || {};
    return { patch: { queueActiveTurns, queueOutbox: outbox } };
  });
  if (result === 'delivered' || result === 'superseded') return result;
  // Stop polling first. Retire only this reservation, never a later deterministic retry.
  const matches = (pending) => pending?.sessionId === execSessionId && pending.dispatchLeaseSeq === seq
    && pending.envelope?.payload?.workOrderAppendId === append.appendId;
  const pending = await store.getPendingTurn(hostId, turnId);
  if (matches(pending)) {
    const retired = await store.ackPendingTurn(hostId, turnId, { expectedDigest: pendingTurnDigest(pending), retireUnsent: true });
    if (!retired && matches(await store.getPendingTurn(hostId, turnId))) {
      throw new Error('Pending append changed during unsent withdrawal.');
    }
  }
  return 'withdrawn';
}

async function dispatchWorkOrderAppendTurn(store, session, workOrder, append, appendIndex, member) {
  const snap = workOrder.configSnapshot || {};
  const { hostId: targetHostId, sessionId } = appendTarget(workOrder, append);
  const node = workOrder.nodes?.[targetHostId];
  const target = { hostId: targetHostId, execSessionId: sessionId, turnId: append.turnId };
  let accessDenied = false;
  let stale = false;
  const readLatest = async () => ({ workOrder: await store.getWorkOrder(workOrder.roomId, workOrder.workOrderId), accessDenied });
  const markQueued = async () => ({ workOrder: await markAppendDispatchQueued(store, workOrder, append) });
  const onVeto = async () => {
    if (accessDenied || stale) {
      const outcome = await withdrawUnsentAppend(store, target, workOrder, append);
      if (outcome === 'delivered') return markQueued();
    }
    return readLatest();
  };
  const authorizeDispatch = async () => {
    if (await findStoredAppendReceipt(store, workOrder, append)) return false;
    const latest = await store.getWorkOrder(workOrder.roomId, workOrder.workOrderId);
    const current = findBoundAppend(latest, targetHostId, sessionId, append.turnId);
    if (!sameAppendDispatch(current, append) || !isActiveAppend(current) || isStoppedWorkOrder(latest)) {
      stale = true;
      return false;
    }
    if (current.requestedBy?.memberId !== member.memberId) {
      accessDenied = true;
      return false;
    }
    // Promotion reissues dispatch with the current queue position, not the original queued snapshot.
    if (append.status === WORK_ORDER_APPEND_STATUSES.QUEUED && current.status === WORK_ORDER_APPEND_STATUSES.RUNNING) return false;
    if (current.dispatchStatus !== 'pending'
      || (append.orphanRecoveryAttempts && !canRecoverRunningAppend(latest))
      || (append.rework && latest.verificationRunId !== workOrder.verificationRunId)) return false;
    if (executionHostFault(await store.getHost(targetHostId), Date.now())) return false;
    // Two request/receipt handlers may race to dispatch; neither may bypass an earlier unsent append.
    if (latest.appends.slice(0, latest.appends.indexOf(current)).some((entry) => isActiveAppend(entry)
      && entry.dispatchStatus === 'pending' && appendTarget(latest, entry).sessionId === sessionId)) return false;
    if (!await canDeliverWorkOrderAppend(store, latest, current, member.memberId)) {
      accessDenied = true;
      return false;
    }
    return true;
  };
  if (!node?.execSessionId || node.execSessionId !== sessionId || append.requestedBy?.memberId !== member.memberId) {
    return { workOrder, accessDenied: true };
  }
  if (await hasDeliveredAppend(store, workOrder, append)) return markQueued();
  if (!await authorizeDispatch()) return onVeto();
  const frozenExecMode = append.hostRestartResume ? hostRecoveryExecutionMode(workOrder)
    : EXECUTION_MODES.includes(snap.executionMode) ? snap.executionMode : 'hitl';
  const nodeSnap = (snap.nodes && snap.nodes[targetHostId]) || {
    workspacePath: node.workspacePath || '',
    model: node.model || '',
  };
  const execPrompt = buildWorkOrderAppendPrompt({
    workOrder,
    append,
    appendIndex,
    nodeSnapshot: nodeSnap,
    roomTitle: session.isSuperMaster ? (session.title || 'Super Master') : (session.title || 'Group Chat'),
  });
  await store.appendMessage(node.execSessionId, {
    messageId: append.orphanRecoveryAttempts ? `m_${append.turnId}` : sanitizeId(`m_${append.appendId}`),
    turnId: append.turnId,
    role: 'user',
    content: execPrompt,
    senderType: 'member',
    senderId: member.memberId,
    senderName: member.displayName || member.memberId,
  }, { insertOnly: true });

  const memberPayload = {
    memberId: member.memberId,
    displayName: member.displayName,
    role: member.role,
    workspaceKey: member.workspaceKey,
    approvalPolicy: member.approvalPolicy,
    systemPromptHint: member.systemPromptHint,
  };
  const appendReasoningEffort = resolveDerivedRoleReasoningEffort('dispatch_task', {
    requestedEffort: workOrder.reasoningEffort || snap.reasoningEffort || '',
    taskType: workOrder.taskType || snap.taskType || 'implementation',
    title: workOrder.title || '',
    prompt: `${workOrder.prompt || ''}\n${append.content || ''}`,
    acceptanceCriteria: workOrder.acceptanceCriteria || [],
    boundedPivotCount: Number(workOrder.boundedPivot?.count || 0),
    isRework: Boolean(workOrder.verificationReworkPending || (workOrder.verificationAttempts || 0) >= 1),
  });
  const env = buildEnvelope(
    EVENT_TYPES.TURN_START,
    {
      prompt: execPrompt,
      attachments: [],
      ...(nodeSnap.model ? { model: nodeSnap.model } : {}),
      ...(nodeSnap.workspacePath ? { workspacePath: nodeSnap.workspacePath } : {}),
      ...(nodeSnap.workspacePath || (snap.projectRepo && snap.projectRepo.repo) ? { requireWorkspacePath: true } : {}),
      executionMode: frozenExecMode,
      taskType: workOrder.taskType,
      deliveryMode: append.route === 'queue' ? 'queue' : 'normal',
      autoApprove: frozenExecMode === 'autopilot',
      ...(appendReasoningEffort ? { reasoningEffort: appendReasoningEffort } : {}),
      reportFailureToHub: true,
      ...workOrderTurnFields(workOrder, append),
      member: memberPayload,
    },
    {
      sessionId: node.execSessionId,
      turnId: append.turnId,
      hostId: targetHostId,
      sessionGroup: sessionGroup(node.execSessionId),
    },
  );
  const delivery = await dispatchTurnStartReliably(store, targetHostId, env, {
    requireDurability: true, authorizeDispatch, dispatchLeaseSeq: appendDispatchLeaseSeq(append), reportAcknowledged: true,
    ...(append.orphanRecoveryAttempts ? {
      authorizeTransport: authorizeDispatch, requireNewRegistration: true,
    } : {}),
  });
  if (delivery.reason === 'already_delivered') return onVeto();
  if (delivery.reason === 'already_acknowledged' && !await hasDeliveredAppend(store, workOrder, append)) {
    throw new Error('Append dispatch has an acknowledgement without delivery evidence.');
  }
  if (delivery.reason === 'dispatch_not_reserved') throw new Error('Could not reserve append dispatch.');
  return markQueued();
}

async function promoteQueuedBlockedWorkOrder(store, roomId, workOrderId, {
  nowMs = Date.now(), hostMap = null, nodeMap = null, prReader = null, claimHostId = '', machineLoads, abortSignal,
} = {}) {
  const wo = typeof store.getWorkOrder === 'function' ? await store.getWorkOrder(roomId, workOrderId, { abortSignal }) : null;
  if (!wo || wo.status !== 'queued_blocked') {
    return { changed: false, state: 'skipped' };
  }
  const noChange = (state) => ({ changed: false, state });
  const spec = wo.queuedDispatchSpec || {};
  const controlled = Boolean(claimHostId || spec.candidateHostIds?.length);
  const roomSession = await store.getSession(roomId);
  const member = loadMembers().find((m) => m && m.memberId === (wo.createdBy?.memberId || roomSession?.memberId));
  const projectScoped = Boolean(wo.projectId || isProjectCoordinator(roomSession));
  const targetRepo = spec.projectRepo || wo.configSnapshot?.projectRepo || null;
  const projectRouteAllowed = async (session) => {
    if (!isProjectCoordinator(session) || member?.role !== ROLES.OWNER) return false;
    const project = session.archivedAt ? (await resolveProjectPhase(store, session))?.project
      : await activeCoordinatorProject(store, session);
    const repo = normalizeProjectRepo(targetRepo);
    return Boolean(project && member.memberId === project.ownerMemberId && projectOwnsOrder(project, wo, session)
      && repo && repo === normalizeProjectRepo(wo.configSnapshot?.projectRepo));
  };
  const isArchivedPhase = (session) => Boolean(session?.archivedAt && (session.isSuperMaster || isProjectCoordinator(session)));
  if (projectScoped && !await projectRouteAllowed(roomSession)) return noChange('room_ineligible');
  let maps = (hostMap && nodeMap) ? { hostMap, nodeMap } : null;
  if (controlled) {
    if (claimHostId && !queuedClaimHostIds(wo).includes(claimHostId)) return noChange('outside_target_scope');
    maps ||= await loadNodeAndHostMaps(store);
    if (claimHostId && !canMemberAccessAgentNode(member, claimHostId, maps.nodeMap.get(claimHostId))) return noChange('acl_denied');
    if (!isWorkOrderOwnerSession(roomSession) || (claimHostId && roomSession.archivedAt && !projectScoped)
      || !canMemberAccessSession(member, roomSession, maps.nodeMap.get(roomSession.hostId), maps.nodeMap)) return noChange('room_ineligible');
  }
  const hasConflicts = Boolean(wo.conflictScope || wo.conflictPaths?.length);
  const loadRoomOrders = () => controlled
    ? (wo.dependsOn?.length ? store.listWorkOrders(roomId, 200, { includeAll: true, abortSignal }) : [wo])
    : (typeof store.listWorkOrders === 'function'
      ? store.listWorkOrders(roomId, 200, { includeAll: Boolean(wo.dependsOn?.length) }) : [wo]);
  const evaluate = async (reader, { includeConflicts = true } = {}) => {
    const roomOrders = await loadRoomOrders();
    const conflictOrders = controlled
      ? (includeConflicts && hasConflicts ? await store.listClaimFences({ abortSignal }) : []) : undefined;
    abortSignal?.throwIfAborted();
    return evaluateWorkOrderDependencies(wo, { roomOrders, nowMs, prReader: reader, conflictOrders,
      claimFencesAt: controlled ? Date.now() : 0 });
  };
  const prTimeout = AbortSignal.timeout(8500);
  const readPr = prReader || createDependencyPrReader({ signal: abortSignal ? AbortSignal.any([abortSignal, prTimeout]) : prTimeout });
  const prReads = new Map();
  const closedUnmergedPrs = new Set();
  const depEval = await evaluate((repo, number) => {
    const key = `${repo}#${number}`;
    const read = Promise.resolve().then(() => readPr(repo, number)).then((pr) => {
      if (pr?.state === 'closed' && pr.merged === false) closedUnmergedPrs.add(key);
      return pr;
    });
    prReads.set(key, read);
    return read;
  });
  const nowIso = new Date(nowMs).toISOString();
  const persistEvaluation = async ({ archivedPhase = false, leaseToken = '', evaluation = depEval } = {}) => {
    const closedPrerequisitePr = archivedPhase && evaluation.blockers.some(({ kind, repo, prNumber }) =>
      kind === 'pr_merged' && closedUnmergedPrs.has(`${repo}#${prNumber}`));
    const { workOrder: updated, queueChanged } = await persistQueuedDependencyEvaluation(store, wo, evaluation, {
      nowMs, archivedPhase, leaseToken, closedPrerequisitePr,
    });
    if (queueChanged) return { changed: false, state: 'queue_changed' };
    if (updated) {
      await sendToGroup({
        group: sessionGroup(roomId),
        message: buildEnvelope(EVENT_TYPES.ROOM_WORK_ORDER, { workOrder: updated, summary: summarizeWorkOrder(updated) }, { sessionId: roomId }),
      }).catch((error) => console.warn('[work-order.dequeue] Could not publish dependency update.', workOrderId, error?.message));
    }
    return { changed: Boolean(updated), state: updated?.dependencyState?.status || evaluation.state };
  };
  const blockerCode = ({ blockers }, fallback) => blockers.every(({ kind }) => kind.startsWith('conflict_'))
    ? blockers[0]?.kind || fallback : fallback;
  if (isArchivedPhase(roomSession)) return persistEvaluation({ archivedPhase: true });
  if (wo.stoppedAt || wo.verificationStatus === 'stopped') return { changed: false, state: 'skipped' };
  if (depEval.state !== 'ready') {
    if (claimHostId) return noChange(blockerCode(depEval, 'dependency_blocked'));
    return persistEvaluation();
  }
  if (wo.dequeueLease?.expiresAt > nowMs) return { changed: false, state: 'lease_busy' };

  maps ||= await loadNodeAndHostMaps(store);
  if (!member) return { changed: false, state: 'missing_member' };
  const preferredHostId = spec.targetHostId || wo.targetHostId || wo.targetHostIds?.[0] || '';
  const preferredWorkspaceId = preferredHostId ? spec.workspaceId || '' : '';
  const execMode = spec.executionMode || wo.configSnapshot?.executionMode || 'autopilot';
  const isWriteTask = requiresRepoWrite(execMode);
  const requiredToolchains = wo.configSnapshot?.requiredToolchains;
  const taskType = spec.taskType || wo.taskType || 'implementation';
  const smOrder = Boolean(wo.dispatchedBySuperMasterSessionId || roomSession?.isSuperMaster);
  const checkedRoute = async (targetHostId, currentRoom, currentMaps, at, loads) => {
    const reject = (reason) => ({ candidate: null, reason });
    if (!queuedClaimHostIds(wo).includes(targetHostId)) return reject('outside_target_scope');
    if (!isWorkOrderOwnerSession(currentRoom) || currentRoom.archivedAt
      || !canMemberAccessSession(member, currentRoom, currentMaps.nodeMap.get(currentRoom.hostId), currentMaps.nodeMap)) return reject('room_ineligible');
    if (projectScoped && !await projectRouteAllowed(currentRoom)) return reject('room_ineligible');
    if (hasHumanBoundary(wo) || wo.pendingApproval || wo.verificationScopeRequiresApproval
      || String(wo.riskTier || '').toUpperCase() === 'L3') return reject('human_approval_required');
    if (member.role === ROLES.KID && execMode === 'autopilot') return reject('execution_mode_denied');
    const delegated = spec.delegatedBySuperMaster === true
      || (spec.delegatedBySuperMaster === undefined && Boolean(spec.candidateHostIds));
    const policy = smOrder ? await loadSuperMasterPolicy(store, member) : null;
    if (!(await checkSuperMasterPolicyGate(store, { member, delegatedBySuperMaster: delegated }, 'dispatch_task',
      spec.delegationConfirmed === true || spec.explicitApproval === true, policy)).allowed) return reject('dispatch_policy_denied');
    const gate = evaluateDispatchGate({
      session: currentRoom, executionMode: execMode, taskType, prompt: wo.prompt,
      dispatchSource: wo.dispatchSource, requestedByHostId: spec.requestedByHostId, delegatedBySuperMaster: delegated,
      riskActions: wo.configSnapshot?.detectedHighRiskActions, explicitApproval: spec.explicitApproval === true,
    });
    if (!gate.allowed) return reject(gate.code);
    const github = isWriteTask && targetRepo?.repo ? await loadGithubReadinessBindings(store, member) : null;
    const result = evaluateDequeueHostCandidate(targetHostId, {
      ...currentMaps, member, roomHostIds: currentRoom.isSuperMaster || projectScoped ? null : new Set(getRoomHostIds(currentRoom)),
      projectScoped,
      preferredWorkspaceId, requiredToolchains,
      targetRepo, isWriteTask, nowMs: at, requireVerifiedWriteReadiness: true, requireAvailableCapacity: true,
      machineLoads: loads || collectMachineLoads([...currentMaps.hostMap.values()], at),
      mergeHost: (node, host) => mergeAgentWithHeartbeat(node, host, at, member, github, { preserveReportedGitCapabilities: true }),
    });
    if (!result.candidate) return result;
    if (preferredWorkspaceId && result.candidate.workspaceId !== preferredWorkspaceId) return reject('workspace_changed');
    if (!evaluateStrictDelegationGate({
      policy, taskType, acceptanceCriteria: wo.acceptanceCriteria, isSuperMasterDispatch: smOrder,
      targetNodeSnapshots: isWriteTask ? [{ matchedGit: result.candidate.workspace?.git }] : [],
    }).allowed) return reject('strict_delegation_denied');
    return { ...result, policy };
  };
  const githubConfig = !claimHostId && isWriteTask && targetRepo?.repo ? await loadGithubReadinessBindings(store, member) : null;
  const claimed = claimHostId ? await checkedRoute(claimHostId, roomSession, maps, nowMs, machineLoads) : null;
  if (claimed && !claimed.candidate) return noChange(claimed.reason);
  const { chosen: selected, rerouted, preferredRejectionReason, blockingTaintKeys } = claimed ? {
    chosen: claimed.candidate, rerouted: !preferredHostId, preferredRejectionReason: '',
  } : selectDequeueHost({
    ...maps, roomSession, member, preferredHostId, preferredWorkspaceId, projectScoped,
    candidateHostIds: controlled ? queuedClaimHostIds(wo) : spec.candidateHostIds,
    targetRepo, isWriteTask, nowMs, requiredToolchains,
    mergeHost: (node, host) => mergeAgentWithHeartbeat(node, host, nowMs, member, githubConfig, {
      preserveReportedGitCapabilities: true,
    }),
  });
  const checked = claimed || (controlled && selected ? await checkedRoute(selected.hostId, roomSession, maps, nowMs) : null);
  if (checked && !checked.candidate) return noChange(checked.reason);
  const chosen = checked?.candidate || selected;
  // An append can reopen a prerequisite while the PR read or host lookup is in flight.
  const recheckDependencies = (options) => evaluate(
    (repo, number) => prReads.get(`${repo}#${number}`) || { unavailable: true }, options,
  );

  if (!chosen) {
    const confirmed = await recheckDependencies();
    if (confirmed.state !== 'ready') return persistEvaluation({ evaluation: confirmed });
    const { workOrder: updated, queueChanged } = await persistQueuedDependencyEvaluation(store, wo, {
      ...confirmed,
      state: 'waiting',
      waitingOn: 'host',
      reason: blockingTaintKeys.length
        ? `Dependencies satisfied; waiting for a schedulable host (cluster taints: ${blockingTaintKeys.join(', ')}).`
        : preferredRejectionReason
        ? `Dependencies satisfied; waiting for a healthy host (preferred ${preferredHostId} ineligible: ${preferredRejectionReason}).`
        : 'Dependencies satisfied; waiting for a healthy host.',
    }, { nowMs });
    return { changed: Boolean(updated), state: queueChanged ? 'queue_changed' : 'no_healthy_host' };
  }

  // Acquire an atomic dequeue lease to prevent concurrent double-dispatch across simultaneous sweeps.
  abortSignal?.throwIfAborted();
  const leaseToken = `dq_${crypto.randomUUID().slice(0, 12)}`;
  const leaseNow = controlled ? Date.now() : nowMs;
  const leaseExpiresAt = leaseNow + DEQUEUE_LEASE_MS;
  const leased = await store.mutateWorkOrder(roomId, workOrderId, (latest) => {
    if (!matchesQueuedDependencySnapshot(latest, wo)) return { abort: true, result: 'queue_changed' };
    if (latest.dequeueLease?.expiresAt > leaseNow) return { abort: true, result: 'lease_busy' };
    return {
      patch: { dequeueLease: { token: leaseToken, expiresAt: leaseExpiresAt } },
      result: true,
    };
  });
  if (leased.result !== true) return { changed: false, state: leased.result || 'queue_changed' };
  const canCommitRoute = (latest) => !abortSignal?.aborted && latest?.dequeueLease?.token === leaseToken
    && (!controlled || latest.dequeueLease.expiresAt > Date.now()) && matchesQueuedDependencySnapshot(latest, wo);

  let assignment;
  let createdExecSessionId = '';
  try {
    const confirmed = await recheckDependencies({ includeConflicts: false });
    if (confirmed.state !== 'ready') return { changed: false, state: 'dependency_changed' };
    const recoveryPatch = dependencyRecoveryPatch(wo, confirmed.resolutions || [], nowIso);

    const chosenHostId = chosen.hostId;
    const execSessionId = `exec_${crypto.randomUUID().slice(0, 12)}`;
    const turnId = `t_wo_${workOrderId}_${chosenHostId}`.slice(0, 80);
    const dequeuePolicy = smOrder ? (checked?.policy || await loadSuperMasterPolicy(store, member)) : null;
    const verification = smOrder ? explainVerificationStrategy({
      isSuperMasterWorkOrder: true, taskType, title: wo.title, prompt: wo.prompt, executionMode: execMode, targetHosts: [chosen.host],
      deliveryContract: wo.configSnapshot?.deliveryContract,
      projectRepo: targetRepo?.repo,
      parallelVerification: dequeuePolicy.parallelVerification !== false,
    }) : {};
    const reasoningEffort = smOrder ? resolveDerivedRoleReasoningEffort('dispatch_task', {
      requestedEffort: spec.reasoningEffort, taskType, title: wo.title, prompt: wo.prompt,
      acceptanceCriteria: wo.acceptanceCriteria,
    }) : spec.reasoningEffort;
    const wsId = chosen.workspaceId;
    const wsPath = chosen.workspace?.path || '';
    const wsTitle = chosen.workspace?.title || chosen.workspace?.name || '';
    const checkContinuation = (order, currentNodes) => evaluateContinuationAccess(
      store, member, order.continuationOf, order.pivotRoot,
      { kind: 'direct', hostId: chosenHostId, workspaceId: wsId, workspacePath: wsPath },
      currentNodes, order, { ...explicitContinuationAccess(order), targetRoomId: order.roomId },
    );
    let continuationSource;
    if (wo.continuationOf) {
      const access = await checkContinuation(wo, maps.nodeMap);
      if (!access.ok) return { changed: false, state: `continuation_${access.reason}` };
      continuationSource = access.sourceOrder;
    }
    const preferredAdapter = preferredHostId ? (maps.nodeMap.get(preferredHostId)?.adapterType || maps.hostMap.get(preferredHostId)?.adapterType) : '';
    const candidateOverride = (!preferredHostId && spec.modelOverride) ? matchHostModel(chosen.host, spec.modelOverride, { allowSuffixMatch: true, emptyCatalogPolicy: 'fail_open' }) : null;
    const explicitDequeueModel = !preferredHostId
      ? (candidateOverride?.matched ? candidateOverride.modelId : '')
      : ((!rerouted || (preferredAdapter && preferredAdapter === chosen.host.adapterType && matchHostModel(chosen.host, spec.modelOverride, { emptyCatalogPolicy: 'fail_closed' }).matched)) ? spec.modelOverride : '');

    await store.createSession({
      sessionId: execSessionId,
      memberId: member.memberId,
      hostId: chosenHostId,
      title: wo.title || 'Queued Work Order',
      kind: 'single',
      hidden: true,
      workOrderId,
      workOrderRoomId: roomId,
      workspaceId: wsId,
      workspacePath: wsPath,
      executionMode: execMode,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    createdExecSessionId = execSessionId;

    const dequeueModelRouting = resolveTaskModelRouting({
      role: 'dispatch_task', reasoningEffort, hostRecord: chosen.host,
      explicitModel: explicitDequeueModel, participantModel: roomSession?.participantConfigs?.[chosenHostId]?.model || '', policy: dequeuePolicy,
    });
    const nodeSnap = {
      hostId: chosenHostId,
      displayName: chosen.host.displayName || chosenHostId,
      adapterType: chosen.host.adapterType || 'copilot-cli',
      machine: chosen.host.machine || '',
      model: dequeueModelRouting.model,
      modelRouting: summarizeModelRouting(dequeueModelRouting),
      workspaceId: wsId,
      workspaceTitle: wsTitle,
      workspacePath: wsPath,
      matchedGit: chosen.workspace?.git || null,
    };
    const nodeEntry = {
      hostId: chosenHostId,
      displayName: nodeSnap.displayName,
      execSessionId,
      turnId,
      status: WORK_ORDER_NODE_STATUSES.RUNNING,
      startedAt: nowIso,
      updatedAt: nowIso,
      workspaceId: wsId,
      workspacePath: wsPath,
    };

    const promoted = await store.mutateWorkOrder(roomId, workOrderId, async (latest) => {
      if (!canCommitRoute(latest)) return { abort: true, result: null };
      const currentRoom = (controlled || roomSession?.isSuperMaster || projectScoped) ? await store.getSession(roomId) : roomSession;
      if (projectScoped && !await projectRouteAllowed(currentRoom)) return { abort: true, result: 'room_ineligible' };
      if (isArchivedPhase(currentRoom)) {
        return { abort: true, result: 'phase_archived' };
      }
      if (controlled) {
        const currentMaps = await loadNodeAndHostMaps(store);
        const route = await checkedRoute(chosenHostId, currentRoom, currentMaps, Date.now());
        if (!route.candidate || route.candidate.workspaceId !== wsId || (route.candidate.workspace?.path || '') !== wsPath) {
          return { abort: true, result: route.reason || 'workspace_changed' };
        }
        const fresh = await recheckDependencies();
        if (fresh.state !== 'ready') return { abort: true, result: blockerCode(fresh, 'dependency_changed') };
        if (!canCommitRoute(latest)) return { abort: true, result: null };
      }
      return {
        patch: {
          status: 'running',
          targetHostIds: [chosenHostId],
          nodes: { [chosenHostId]: nodeEntry },
          ...(smOrder ? { ...verification, reasoningEffort } : {}),
          configSnapshot: {
            ...(latest.configSnapshot || {}),
            modelRouting: nodeSnap.modelRouting,
            nodes: { [chosenHostId]: nodeSnap },
            dequeueRouting: {
              preferredHostId, chosenHostId, rerouted, chosenWorkspaceId: wsId, evaluatedAt: nowIso,
              reason: preferredRejectionReason || (rerouted ? 'no_preferred_host' : 'preferred_host_eligible'),
            },
          },
          dequeuedAt: nowIso,
          dequeueLease: null,
          queuedDispatchSpec: null,
          dependencyState: { status: 'ready', blockers: [], reason: '', checkedAt: nowIso },
          ...recoveryPatch,
          updatedAt: nowIso,
        },
        result: true,
      };
    });

    if (promoted.result === 'phase_archived') return await persistEvaluation({ archivedPhase: true, leaseToken });
    if (promoted.result !== true) return noChange(promoted.result || 'lease_lost');
    assignment = { changed: true, hostId: chosenHostId, workOrder: promoted.workOrder };

    const execPrompt = buildWorkOrderPrompt({
      workOrder: promoted.workOrder,
      nodeSnapshot: nodeSnap,
      roomTitle: roomSession?.isSuperMaster ? 'Super Master 直派' : (roomSession?.title || 'Group Chat'),
      continuationSource,
    });
    await store.appendMessage(execSessionId, {
      turnId,
      role: 'user',
      content: execPrompt,
      senderType: 'member',
      senderId: member.memberId,
      senderName: member.displayName || member.memberId,
    });

    const envelope = buildEnvelope(EVENT_TYPES.TURN_START, {
      prompt: execPrompt,
      attachments: [],
      ...(nodeSnap.model ? { model: nodeSnap.model } : {}),
      ...(wsPath ? { workspacePath: wsPath } : {}),
      ...(wsPath || targetRepo?.repo ? { requireWorkspacePath: true } : {}),
      executionMode: execMode,
      taskType,
      deliveryMode: 'normal',
      autoApprove: execMode === 'autopilot',
      ...(reasoningEffort ? { reasoningEffort } : {}),
      reportFailureToHub: true,
      ...workOrderTurnFields(promoted.workOrder),
      member: { memberId: member.memberId, displayName: member.displayName || member.memberId, role: member.role },
    }, {
      sessionId: execSessionId,
      turnId,
      hostId: chosenHostId,
      sessionGroup: sessionGroup(execSessionId),
    });

    let accessFailure;
    const authorizeDispatch = wo.continuationOf ? async () => {
      const { nodeMap: currentNodes } = await loadNodeAndHostMaps(store);
      const access = await checkContinuation(promoted.workOrder, currentNodes);
      if (!access.ok) accessFailure = access.reason;
      return access.ok;
    } : undefined;
    const delivery = await dispatchTurnStartReliably(store, chosenHostId, envelope, { requireDurability: true, authorizeDispatch }).catch(() => {
      console.error('[work-order.dequeue] Turn dispatch failed; pending turn / liveness will recover.', workOrderId);
    });
    if (wo.continuationOf && delivery && delivery.reason !== 'already_delivered') {
      await linkManualContinuation(store, promoted.workOrder, nowIso);
    }
    if (accessFailure) return { ...assignment, state: `continuation_${accessFailure}` };

    await sendToGroup({
      group: sessionGroup(roomId),
      message: buildEnvelope(EVENT_TYPES.ROOM_WORK_ORDER, {
        workOrder: promoted.workOrder,
        summary: summarizeWorkOrder(promoted.workOrder),
      }, { sessionId: roomId }),
    }).catch(() => {});

    return { ...assignment, state: delivery ? 'dispatched' : 'dispatch_failed' };
  } catch (error) {
    if (!assignment) throw error;
    console.error('[work-order.dequeue] Post-commit delivery failed; assignment retained for recovery.', workOrderId);
    return { ...assignment, state: 'dispatch_failed' };
  } finally {
    if (!assignment) {
      if (createdExecSessionId) {
        await store.deleteSession(createdExecSessionId).catch(() => {
          console.warn('[work-order.dequeue] Could not remove unused execution session.', workOrderId);
        });
      }
      await store.mutateWorkOrder(roomId, workOrderId, (latest) => {
        if (!latest || latest.dequeueLease?.token !== leaseToken) return { abort: true };
        return { patch: { dequeueLease: null } };
      }).catch(() => {
        console.warn('[work-order.dequeue] Could not release lease; it will expire.', workOrderId);
      });
    }
  }
}

async function handleUpdateWorkOrderDependencies(request) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  const workOrderId = sanitizeId(request.params && request.params.workOrderId);
  if (!sessionId || !workOrderId) {
    return { status: 400, jsonBody: { error: 'Missing sessionId or workOrderId' } };
  }
  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };
  if (!isWorkOrderOwnerSession(session)) {
    return { status: 400, jsonBody: { error: '仅群聊讨论室或 Super Master 会话支持调整工单依赖。' } };
  }
  let body = {};
  try { body = await request.json(); } catch { return { status: 400, jsonBody: { error: 'Invalid JSON body.' } }; }
  const { nodeMap } = await loadNodeAndHostMaps(store);
  const actor = await authenticateWorkOrderActor(request, store, session, { body, nodeMap, verifierAction: 'dependencies' });
  if (!actor.ok) return { status: actor.status, jsonBody: { error: actor.error, code: actor.code } };

  if (actor.delegatedBySuperMaster) {
    const smPolicy = await loadSuperMasterPolicy(store, actor.member);
    const policyCheck = await checkSuperMasterPolicyGate(store, actor, 'dispatch_task', Boolean(body.explicitApproval), smPolicy);
    if (!policyCheck.allowed) {
      return {
        status: policyCheck.status,
        jsonBody: { error: policyCheck.error, code: policyCheck.code, action: policyCheck.action, decision: policyCheck.decision },
      };
    }
  }

  const existing = await store.getWorkOrder(sessionId, workOrderId);
  if (!existing || existing.roomId !== sessionId) {
    return { status: 404, jsonBody: { error: '派单记录不存在或不属于本群。', code: 'NOT_FOUND' } };
  }
  if (!await canAccessWorkOrderTargets(store, actor.member, existing, nodeMap)) {
    return { status: 403, jsonBody: { error: '无权调整该工单的依赖配置。', code: 'FORBIDDEN' } };
  }
  if (existing.status !== 'queued_blocked' || existing.stoppedAt) {
    return { status: 409, jsonBody: { error: '仅 queued_blocked 状态的工单允许调整依赖或冲突域。', code: 'NOT_QUEUED_BLOCKED' } };
  }

  const boundRepo = existing.configSnapshot?.projectRepo?.repo || '';
  const depNorm = body.dependsOn !== undefined
    ? normalizeDependsOn(body.dependsOn, { defaultRoomId: sessionId, boundRepo })
    : { ok: true, dependsOn: existing.dependsOn || [] };
  if (!depNorm.ok) return { status: 400, jsonBody: { error: depNorm.error, code: depNorm.code } };

  const nextScope = body.conflictScope !== undefined
    ? normalizeConflictScope(body.conflictScope)
    : (existing.conflictScope || '');
  if (nextScope === null) return { status: 400, jsonBody: { error: 'Invalid conflictScope.', code: 'INVALID_CONFLICT_CONFIG' } };

  const nextPaths = body.conflictPaths !== undefined
    ? normalizeConflictPaths(body.conflictPaths)
    : (existing.conflictPaths || []);
  if (nextPaths === null) return { status: 400, jsonBody: { error: 'Invalid conflictPaths.', code: 'INVALID_CONFLICT_CONFIG' } };

  const roomOrders = await store.listWorkOrders(sessionId, 200, { includeAll: depNorm.dependsOn.length > 0 });
  const orderMap = new Map(roomOrders.filter((o) => o?.workOrderId).map((o) => [o.workOrderId, o]));
  const refCheck = validatePrerequisiteRefs(depNorm.dependsOn, orderMap, {
    boundRepo, roomId: sessionId, memberId: existing.createdBy?.memberId || actor.member.memberId,
  });
  if (!refCheck.ok) return { status: 400, jsonBody: { error: refCheck.error, code: refCheck.code } };

  const cycleCheck = detectDependencyCycle(workOrderId, depNorm.dependsOn, roomOrders);
  if (cycleCheck.hasCycle) {
    return {
      status: 400,
      jsonBody: {
        code: 'DEPENDENCY_CYCLE',
        error: `检测到循环依赖：${cycleCheck.cycle.join(' -> ')}`,
        cycle: cycleCheck.cycle,
      },
    };
  }

  const depEval = await evaluateWorkOrderDependencies({
    ...existing,
    dependsOn: depNorm.dependsOn,
    conflictScope: nextScope,
    conflictPaths: nextPaths,
  }, { roomOrders, prReader: createDependencyPrReader({ signal: AbortSignal.timeout(8500) }) });
  const nowIso = new Date().toISOString();

  const { workOrder: updated, result: saved } = await store.mutateWorkOrder(sessionId, workOrderId, (latest) => {
    if (!matchesQueuedDependencySnapshot(latest, existing)) return { abort: true };
    return {
      patch: {
        dependsOn: depNorm.dependsOn,
        conflictScope: nextScope,
        conflictPaths: nextPaths,
        dependencyState: { status: depEval.state, blockers: depEval.blockers, reason: depEval.reason || '', checkedAt: nowIso,
          ...dependencyStallFields(isDeepStrictEqual(latest.dependsOn || [], depNorm.dependsOn)
            ? latest.dependencyState : null, depEval, nowIso) },
        updatedAt: nowIso,
      },
      result: true,
    };
  });
  if (!saved) {
    return { status: 409, jsonBody: { error: '工单状态已变化，无法调整依赖。', code: 'NOT_QUEUED_BLOCKED' } };
  }
  const summary = summarizeWorkOrder(updated);
  await sendToGroup({
    group: sessionGroup(sessionId),
    message: buildEnvelope(EVENT_TYPES.ROOM_WORK_ORDER, { workOrder: updated, summary }, { sessionId }),
  }).catch(() => {});
  return { status: 200, headers: { 'Cache-Control': 'no-store' }, jsonBody: { workOrder: updated, summary } };
}

async function handleStopWorkOrder(request) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  const workOrderId = sanitizeId(request.params && request.params.workOrderId);
  if (!sessionId || !workOrderId) {
    return { status: 400, jsonBody: { error: 'Missing sessionId or workOrderId' } };
  }

  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };
  if (!isWorkOrderOwnerSession(session)) {
    return { status: 400, jsonBody: { error: '仅群聊讨论室或 Super Master 会话支持停止工单。' } };
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const { nodeMap } = await loadNodeAndHostMaps(store);
  const actor = await authenticateWorkOrderActor(request, store, session, {
    requireSourceMessage: true,
    body,
    nodeMap,
    verifierAction: 'stop',
  });
  if (!actor.ok) {
    return { status: actor.status, jsonBody: { error: actor.error, code: actor.code } };
  }
  if (actor.delegatedBySuperMaster || (actor.project && actor.actorType === 'host')) {
    const policyCheck = await checkSuperMasterPolicyGate(store, { ...actor, delegatedBySuperMaster: true },
      'stop_task', !actor.project && Boolean(body.explicitApproval));
    if (!policyCheck.allowed) {
      return {
        status: policyCheck.status,
        jsonBody: {
          error: policyCheck.error,
          code: policyCheck.code,
          action: policyCheck.action,
          decision: policyCheck.decision,
        },
      };
    }
  }

  const existing = typeof store.getWorkOrder === 'function'
    ? await store.getWorkOrder(sessionId, workOrderId)
    : null;
  if (!existing || existing.roomId !== sessionId || (actor.project && !projectOwnsOrder(actor.project, existing, session))) {
    return { status: 404, jsonBody: { error: '派单记录不存在或不属于本群。', code: 'NOT_FOUND' } };
  }

  const { workOrder: updatedWo, cancelled } = await stopWorkOrder(store, existing, new Date().toISOString());
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      stopped: true,
      immediate: true,
      workOrderId,
      workOrder: updatedWo || existing,
      cancelled,
    },
  };
}

async function cancelWorkOrderTurn(store, item, workOrderId) {
  const cancel = sendToUser({
    userId: `host:${item.hostId}`,
    message: buildEnvelope(
      EVENT_TYPES.TURN_CANCEL,
      { reason: 'work_order_stop', workOrderId },
      { sessionId: item.execSessionId, turnId: item.turnId, hostId: item.hostId },
    ),
  }).catch((error) => ({ sent: false, error: error.message })).then((delivery) => {
    if (!delivery.sent) {
      console.error('[work-order] Stop cancel delivery failed.', item.execSessionId, delivery.error || delivery.reason || delivery.status);
    }
  });
  try {
    await clearWorkOrderTurnDispatch(store, item);
  } finally {
    await cancel;
  }
}

async function stopWorkOrder(store, ref, nowIso, recoverySource) {
  const { roomId: sessionId, workOrderId } = ref;
  const { workOrder: updatedWo, result } = await store.mutateWorkOrder(sessionId, workOrderId, (latest) => {
    if (recoverySource && (latest.automationMeta?.kind !== HOST_RESTART_CONTINUATION
      || !sameOrder(latest.continuationOf, recoverySource))) return { abort: true };
    const cancelTargets = [];
    if (recoverySource && ref.hostId && ref.execSessionId && ref.turnId) {
      cancelTargets.push({ hostId: ref.hostId, execSessionId: ref.execSessionId, turnId: ref.turnId });
    }
    const nextNodes = { ...(latest.nodes || {}) };
    const nextAppends = Array.isArray(latest.appends) ? latest.appends.map((a) => ({ ...a })) : [];
    const targetIds = Array.isArray(latest.targetHostIds) ? latest.targetHostIds : Object.keys(nextNodes);

    for (const hid of targetIds) {
      const n = nextNodes[hid];
      if (!n) continue;
      if (n.execSessionId && n.turnId
        && (n.status === WORK_ORDER_NODE_STATUSES.RUNNING || n.stoppedAt || (recoverySource && !ref.hostId))) {
        cancelTargets.push({ hostId: hid, execSessionId: n.execSessionId, turnId: n.turnId });
      }
      if (n.status === WORK_ORDER_NODE_STATUSES.RUNNING) {
        nextNodes[hid] = {
          ...n,
          status: WORK_ORDER_NODE_STATUSES.FAILED,
          completedAt: nowIso,
          stoppedAt: nowIso,
          backgroundWait: null,
          error: '已急停终止',
        };
      }
    }

    for (let i = 0; i < nextAppends.length; i += 1) {
      const a = nextAppends[i];
      if (!a) continue;
      const { hostId, sessionId: execSessionId } = appendTarget(latest, a);
      if (hostId && execSessionId && a.turnId && (isActiveAppend(a) || a.stoppedAt)) {
        cancelTargets.push({ hostId, execSessionId, turnId: a.turnId });
      }
      if (isActiveAppend(a)) {
        nextAppends[i] = {
          ...a,
          status: WORK_ORDER_APPEND_STATUSES.FAILED,
          completedAt: nowIso,
          stoppedAt: nowIso,
          backgroundWait: null,
          error: '已急停取消',
        };
      }
    }

    const nextStatus = deriveWorkOrderStatus(nextNodes, targetIds, nextAppends);
    if (latest.verifierSessionId && latest.verifierHostId) {
      cancelTargets.push({
        hostId: latest.verifierHostId, execSessionId: latest.verifierSessionId,
        turnId: sanitizeId(`t_${latest.verificationRunId || latest.verifierSessionId}`),
      });
    }
    let nextFollowupHook;
    if (latest.followupHook && !TERMINAL_FOLLOWUP_STATUSES.has(latest.followupHook.status)) {
      nextFollowupHook = {
        ...latest.followupHook,
        status: FOLLOWUP_STATUSES.CANCELLED,
        wakeLeaseUntil: 0,
        cancelledAt: nowIso,
        cancelReason: 'work_order_stopped',
        updatedAt: nowIso,
        auditTrail: [
          ...(Array.isArray(latest.followupHook.auditTrail) ? latest.followupHook.auditTrail.slice(-11) : []),
          { state: FOLLOWUP_STATUSES.CANCELLED, at: nowIso, reason: 'work_order_stopped' },
        ],
      };
    }
    const revokedContinuations = {};
    for (const field of ['leadTriageContinuation', 'timeoutContinuation']) {
      const reservation = latest[field];
      if (reservation?.state === 'preparing') {
        revokedContinuations[field] = {
          ...reservation, state: 'blocked', reason: 'work_order_stopped', leaseId: '', leaseUntil: 0,
        };
      }
    }
    const reservation = latest.continuationReservation;
    const replacement = latest.hostRestartReplacement
      || (reservation?.key?.startsWith(`${HOST_RESTART_CONTINUATION}:`) ? reservation.replacement : null);
    return {
      patch: {
        nodes: nextNodes,
        ...(nextAppends.length > 0 ? { appends: nextAppends } : {}),
        ...(nextFollowupHook ? { followupHook: nextFollowupHook } : {}),
        status: nextStatus,
        stoppedAt: nowIso,
        triageState: '',
        triageWakeLeaseUntil: 0,
        triageWakeLeaseToken: '',
        triageParentHandbackLeaseUntil: 0,
        ...revokedContinuations,
        ...(replacement ? { hostRestartReplacement: replacement } : {}),
        // An explicit replacement is not stopped by stopping its predecessor.
        continuationReservation: reservation?.key?.startsWith('manual:') ? reservation : null,
        continuationDispatchPending: false,
        continuationDispatchLease: null,
        verificationStatus: 'stopped',
        verificationAlertPending: false,
        verificationLeaseUntil: '',
        verificationReworkPending: false,
        verificationAutoRestartPending: false,
      },
      result: { cancelTargets, replacement },
    };
  });

  const cancelled = [];
  if (!result) return { workOrder: updatedWo, cancelled };
  if (result.replacement) {
    // Keep the binding after clearing the reservation so a repeated stop can retry child cleanup.
    const child = await stopWorkOrder(store, result.replacement, nowIso, updatedWo);
    cancelled.push(...child.cancelled);
  }
  if (updatedWo?.verifierSessionId) {
    await store.updateSession(updatedWo.verifierSessionId, { hidden: true, archivedAt: nowIso });
    await store.deletePendingTurnsForSession(updatedWo.verifierHostId, updatedWo.verifierSessionId);
  }
  if (updatedWo?.followupHook?.wakeHostId && updatedWo.followupHook.wakeTurnId
    && typeof store.ackPendingTurn === 'function') {
    await store.ackPendingTurn(updatedWo.followupHook.wakeHostId, updatedWo.followupHook.wakeTurnId).catch(() => {});
  }

  // Deduplicate cancel signals and send immediately (never queued)
  const seenCancel = new Set();
  for (const item of result.cancelTargets) {
    const key = `${item.hostId}:${item.execSessionId}:${item.turnId}`;
    if (seenCancel.has(key)) continue;
    seenCancel.add(key);
    await cancelWorkOrderTurn(store, item, workOrderId);
    cancelled.push(item);
  }

  if (updatedWo) {
    emitWorkOrderStoppedLifecycle(updatedWo, { stoppedAt: nowIso });
    await sendToGroup({
      group: sessionGroup(sessionId),
      message: buildEnvelope(
        EVENT_TYPES.ROOM_WORK_ORDER,
        { workOrder: updatedWo, summary: summarizeWorkOrder(updatedWo) },
        { sessionId },
      ),
    }).catch(() => {});
  }

  return { workOrder: updatedWo, cancelled };
}

async function handleGetWorkOrderFollowup(request) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  const workOrderId = sanitizeId(request.params && request.params.workOrderId);
  if (!sessionId || !workOrderId) return { status: 400, jsonBody: { error: 'Missing sessionId or workOrderId' } };
  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };
  if (!isWorkOrderOwnerSession(session)) return { status: 400, jsonBody: { error: '仅群聊讨论室或 Super Master 会话支持工单跟进。' } };
  const { nodeMap } = await loadNodeAndHostMaps(store);
  const actor = await authenticateWorkOrderActor(request, store, session, {
    requireSourceMessage: false, allowProjectHistory: true, nodeMap, verifierAction: 'read',
  });
  if (!actor.ok) return { status: actor.status, jsonBody: { error: actor.error, code: actor.code } };
  const existing = await store.getWorkOrder(sessionId, workOrderId);
  if (!existing || existing.roomId !== sessionId || (actor.project && !projectOwnsOrder(actor.project, existing, session))) {
    return { status: 404, jsonBody: { error: '派单记录不存在或不属于本群。', code: 'NOT_FOUND' } };
  }
  if (!await canAccessWorkOrderTargets(store, actor.member, existing, nodeMap)) {
    return { status: 403, jsonBody: { error: '无权访问该工单的跟进状态。', code: 'FORBIDDEN' } };
  }
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      roomId: sessionId,
      workOrderId,
      followup: existing.followupHook || null,
      summary: summarizeFollowupHook(existing.followupHook),
      receipt: await readVerifiedFollowupReceipt(store, sessionId, workOrderId),
    },
  };
}

async function handleUpsertWorkOrderFollowup(request) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  const workOrderId = sanitizeId(request.params && request.params.workOrderId);
  if (!sessionId || !workOrderId) return { status: 400, jsonBody: { error: 'Missing sessionId or workOrderId' } };
  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };
  if (!isWorkOrderOwnerSession(session)) return { status: 400, jsonBody: { error: '仅群聊讨论室或 Super Master 会话支持工单跟进。' } };
  let body = {};
  try { body = await request.json(); } catch { return { status: 400, jsonBody: { error: 'Invalid JSON body.' } }; }
  const { nodeMap } = await loadNodeAndHostMaps(store);
  const actor = await authenticateWorkOrderActor(request, store, session, { requireSourceMessage: true, body, nodeMap, verifierAction: 'followup' });
  if (!actor.ok) return { status: actor.status, jsonBody: { error: actor.error, code: actor.code } };
  const existing = await store.getWorkOrder(sessionId, workOrderId);
  if (!existing || existing.roomId !== sessionId || (actor.project && !projectOwnsOrder(actor.project, existing, session))) {
    return { status: 404, jsonBody: { error: '派单记录不存在或不属于本群。', code: 'NOT_FOUND' } };
  }
  if (!await canAccessWorkOrderTargets(store, actor.member, existing, nodeMap)) {
    return { status: 403, jsonBody: { error: '无权操作该工单的重点跟进。', code: 'FORBIDDEN' } };
  }
  if (String(body.action || '').trim().toLowerCase() === 'dispose') {
    if (body.successorWorkOrder && body.successorWorkOrder.roomId && body.successorWorkOrder.workOrderId) {
      const sRoom = sanitizeId(body.successorWorkOrder.roomId);
      const sWo = sanitizeId(body.successorWorkOrder.workOrderId);
      const [succRoom, succOrder] = await Promise.all([
        store.getSession(sRoom),
        store.getWorkOrder(sRoom, sWo),
      ]);
      if (actor.project && (!succRoom || !isReadableProjectPhase(actor.project, succRoom))) {
        return { status: 403, jsonBody: projectRoomDenial() };
      }
      if (!succRoom || !succOrder || (actor.project && !projectOwnsOrder(actor.project, succOrder, succRoom))) {
        return { status: 404, jsonBody: { error: 'Referenced successor work order not found.', code: 'SUCCESSOR_NOT_FOUND' } };
      }
      if (!canMemberAccessSession(actor.member, succRoom, nodeMap.get(succRoom.hostId) || null, nodeMap)
        || !await canAccessWorkOrderTargets(store, actor.member, succOrder, nodeMap)) {
        return { status: 403, jsonBody: { error: '无权关联该后继工单。', code: 'FORBIDDEN' } };
      }
    }
    if (actor.project && (body.successorWorkOrder || body.disposition === 'dispatched_successor')
      && existing.followupHook?.precondition?.kind !== 'pr_merged' && existing.followupHook?.preconditionSatisfied !== true) {
      return { status: 409, jsonBody: { code: 'FOLLOWUP_PRECONDITION_UNMET', error: 'The follow-up precondition is not satisfied.' } };
    }
    const disposed = await disposeWorkOrderFollowup(store, sessionId, workOrderId, {
      expectedWake: actor.expectedRoutedWake,
      disposition: body.disposition,
      successorWorkOrder: body.successorWorkOrder || null,
      note: body.note || '',
      evidence: body.evidence || '',
      prMergedEvidence: actor.project ? null : body.prMergedEvidence || null,
      verifySuccessorExists: Boolean(body.successorWorkOrder),
    });
    if (!disposed.ok) return { status: disposed.status || 400, jsonBody: { error: disposed.error, code: disposed.code, followup: disposed.followup || null } };
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { ok: true, followup: disposed.followup, summary: summarizeFollowupHook(disposed.followup), workOrder: disposed.workOrder },
    };
  }
  let reg;
  try {
    reg = await registerWorkOrderFollowup(store, sessionId, workOrderId, {
      wakeOnTerminal: body.wakeOnTerminal === true,
      precondition: body.precondition || (actor.project && body.wakeOnTerminal === true ? { kind: 'terminal' } : undefined),
      nextGoal: body.nextGoal,
      dedupeKey: body.dedupeKey,
      replace: body.replace === true,
      expectedWake: actor.expectedRoutedWake,
      ownerMemberId: actor.member.memberId,
      ownerSuperMasterSessionId: actor.superMasterSessionId
        || (actor.project ? actor.project.coordinatorSessionId : '')
        || existing.dispatchedBySuperMasterSessionId
        || (session.isSuperMaster ? session.sessionId : ''),
      source: {
        originKind: actor.actorType === 'host' ? 'tool' : 'api',
        sourceMessageId: body.sourceMessageId || '',
        sourceTurnId: body.sourceTurnId || '',
        registeredByHostId: actor.hostId || '',
        registeredByMemberId: actor.member.memberId,
      },
    });
  } catch (err) {
    return { status: err.status || 400, jsonBody: { error: err.message, code: err.code || 'INVALID_FOLLOWUP_SPEC' } };
  }
  if (!reg.ok) return { status: reg.status || 400, jsonBody: { error: reg.error, code: reg.code, followup: reg.followup || null } };
  let finalOrder = reg.workOrder;
  if (reg.shouldWakeNow) {
    if (reg.workOrder?.followupHook?.wakeOnTerminal) {
      if (isUrgentFollowupTrigger(reg.workOrder, reg.workOrder.followupHook)) {
        await flushFollowupBatches(store, [reg.workOrder]);
        finalOrder = await store.getWorkOrder(sessionId, workOrderId) || reg.workOrder;
      }
    } else {
      finalOrder = await wakeFollowup(store, reg.workOrder);
    }
  }
  return {
    status: reg.created ? 201 : 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: true,
      created: Boolean(reg.created),
      followup: finalOrder?.followupHook || reg.followup,
      summary: summarizeFollowupHook(finalOrder?.followupHook || reg.followup),
      receipt: await readVerifiedFollowupReceipt(store, sessionId, workOrderId, reg.followup?.followupId),
      workOrder: finalOrder,
    },
  };
}

async function handleCancelWorkOrderFollowup(request) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  const workOrderId = sanitizeId(request.params && request.params.workOrderId);
  if (!sessionId || !workOrderId) return { status: 400, jsonBody: { error: 'Missing sessionId or workOrderId' } };
  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };
  if (!isWorkOrderOwnerSession(session)) return { status: 400, jsonBody: { error: '仅群聊讨论室或 Super Master 会话支持工单跟进。' } };
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const { nodeMap } = await loadNodeAndHostMaps(store);
  const actor = await authenticateWorkOrderActor(request, store, session, { requireSourceMessage: true, body, nodeMap, verifierAction: 'followup' });
  if (!actor.ok) return { status: actor.status, jsonBody: { error: actor.error, code: actor.code } };
  const existing = await store.getWorkOrder(sessionId, workOrderId);
  if (!existing || existing.roomId !== sessionId || (actor.project && !projectOwnsOrder(actor.project, existing, session))) {
    return { status: 404, jsonBody: { error: '派单记录不存在或不属于本群。', code: 'NOT_FOUND' } };
  }
  if (!await canAccessWorkOrderTargets(store, actor.member, existing, nodeMap)) {
    return { status: 403, jsonBody: { error: '无权取消该工单的重点跟进。', code: 'FORBIDDEN' } };
  }
  const cancelled = await cancelWorkOrderFollowup(store, sessionId, workOrderId, {
    expectedWake: actor.expectedRoutedWake,
    reason: body.reason || 'cancelled_by_actor',
  });
  if (!cancelled.ok) return { status: cancelled.status || 400, jsonBody: { error: cancelled.error, code: cancelled.code, followup: cancelled.followup || null } };
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { ok: true, followup: cancelled.followup, summary: summarizeFollowupHook(cancelled.followup), workOrder: cancelled.workOrder },
  };
}

app.http('sessionWorkOrdersList', { methods: ['GET'], authLevel: 'anonymous', route: 'sessions/{sessionId}/work-orders', handler: handleListWorkOrders });
app.http('sessionWorkOrdersCreate', { methods: ['POST'], authLevel: 'anonymous', route: 'sessions/{sessionId}/work-orders', handler: handleCreateWorkOrder });
app.http('sessionWorkOrdersRetry', { methods: ['POST'], authLevel: 'anonymous', route: 'sessions/{sessionId}/work-orders/{workOrderId}/retry', handler: handleRetryWorkOrder });
app.http('sessionWorkOrdersGet', { methods: ['GET'], authLevel: 'anonymous', route: 'sessions/{sessionId}/work-orders/{workOrderId}', handler: handleGetWorkOrder });
app.http('sessionWorkOrdersResultGet', { methods: ['GET'], authLevel: 'anonymous', route: 'sessions/{sessionId}/work-orders/{workOrderId}/result', handler: handleGetWorkOrderResult });
app.http('sessionWorkOrdersAppend', { methods: ['POST'], authLevel: 'anonymous', route: 'sessions/{sessionId}/work-orders/{workOrderId}/append', handler: handleAppendWorkOrder });
app.http('sessionWorkOrdersStop', { methods: ['POST'], authLevel: 'anonymous', route: 'sessions/{sessionId}/work-orders/{workOrderId}/stop', handler: handleStopWorkOrder });
app.http('sessionWorkOrdersDependencies', { methods: ['PATCH'], authLevel: 'anonymous', route: 'sessions/{sessionId}/work-orders/{workOrderId}/dependencies', handler: handleUpdateWorkOrderDependencies });
app.http('sessionWorkOrdersVerify', { methods: ['POST'], authLevel: 'anonymous', route: 'sessions/{sessionId}/work-orders/{workOrderId}/verify', handler: handleVerifyWorkOrder });
app.http('sessionWorkOrdersMergeResult', { methods: ['POST'], authLevel: 'anonymous', route: 'sessions/{sessionId}/work-orders/{workOrderId}/merge-result', handler: handleWorkOrderMergeResult });
app.http('sessionWorkOrdersFollowupGet', { methods: ['GET'], authLevel: 'anonymous', route: 'sessions/{sessionId}/work-orders/{workOrderId}/followup', handler: handleGetWorkOrderFollowup });
app.http('sessionWorkOrdersFollowupUpsert', { methods: ['POST'], authLevel: 'anonymous', route: 'sessions/{sessionId}/work-orders/{workOrderId}/followup', handler: handleUpsertWorkOrderFollowup });
app.http('sessionWorkOrdersFollowupCancel', { methods: ['DELETE'], authLevel: 'anonymous', route: 'sessions/{sessionId}/work-orders/{workOrderId}/followup', handler: handleCancelWorkOrderFollowup });
app.http('sessionRoomAgentsList', { methods: ['GET'], authLevel: 'anonymous', route: 'sessions/{sessionId}/agents', handler: handleListRoomAgents });
app.http('superMasterWorkOrderFallbackLegacy', { methods: ['POST'], authLevel: 'anonymous', route: 'super-master/work-orders/{roomId}/{workOrderId}/fallback-legacy', handler: handleWorkOrderFallbackLegacy });

module.exports = {
  handleListRoomAgents,
  handleListWorkOrders,
  handleGetWorkOrder,
  handleGetWorkOrderResult,
  handleCreateWorkOrder,
  handleWorkOrderFallbackLegacy,
  dispatchAutomaticWorkOrder,
  repairSuperMasterFinding,
  runSuperMasterAutomationTick,
  handleAppendWorkOrder,
  appendHumanDecisionRework,
  handleStopWorkOrder,
  handleUpdateWorkOrderDependencies,
  promoteQueuedBlockedWorkOrder,
  handleVerifyWorkOrder,
  handleWorkOrderMergeResult,
  handleGetWorkOrderFollowup,
  handleUpsertWorkOrderFollowup,
  handleCancelWorkOrderFollowup,
  routeVerifiedFollowup,
  flushFollowupBatches,
  detectMissedFollowups,
  handleRetryWorkOrder,
  reconcileWorkOrderLiveness,
  reconcileWorkOrderTimeout,
  triggerSuperMasterWorkOrderVerification,
  closeAndHandBackTriage,
  reconcileFollowup,
  reconcileSerialVerification,
  returnVerifierRework,
  routeTriage,
  settleWorkOrderExecutionReceipt,
  wakeTriage,
};
