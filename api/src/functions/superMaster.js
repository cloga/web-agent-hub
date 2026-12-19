'use strict';

const crypto = require('node:crypto');
const { app } = require('@azure/functions');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessAgentNode,
  canMemberAccessSession,
  findMemberById,
  loadHostTokens,
  loadMembers,
} = require('../lib/auth');
const {
  EVENT_TYPES,
  ROLES,
  buildEnvelope,
  hostGroup,
  sanitizeId,
  sessionGroup,
  memberGroup,
} = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { createHostLoadComparator, opaqueMachineGroupId, projectHostTelemetry } = require('../lib/hostCapacity');
const { handleSuperMasterMemory } = require('./memory');
const {
  activeCoordinatorProject, authorizeProjectCoordinatorTool, isProjectCoordinator, isProjectWorkOrder,
  matchesProjectPhase, matchingProjectWorkspaces, normalizeRepo: normalizeProjectRepo,
  projectLedgerContainsOrder, projectRepos, PROJECT_COORDINATOR_SCOPE_DENIED, resolveProjectOrderCoordinator, resolveProjectPhase,
  validateProjectId,
} = require('../lib/projects');
const { sendToGroup, sendToUser } = require('../lib/webPubSub');
const { azureDirectorySummary, display } = require('../lib/azureAuth');
const {
  githubDirectorySummary, hubPremergeReadiness, isValidProfileId, normalizeRepo, resolveGithubBindingForRepo, sanitizeGithubAuth,
} = require('../lib/githubAuth');
const { REPO_CONTROL } = require('../lib/githubRepoAddress');
const { readFactoryMetamonitorHeartbeat } = require('../lib/factoryMetamonitor');
const { createGitHubIssueReader, parseIssueRef, unknownPullRequest, MAX_EVIDENCE_PRS } = require('../lib/githubIssueEvidence');
const { MAX_PRS_PER_ORDER } = require('../lib/workOrderIssueLinks');
const { sameOrder } = require('../lib/workOrderContinuation');
const { boundWorkOrderPr } = require('../lib/workOrderDeliveryEvidence');
const { hasActiveDeliveryAppend, hasMergedDependencyPr, isClosed, orderRepo, orderTime } = require('../lib/workOrderLineage');
const {
  mergeAgentWithHeartbeat,
  loadGithubReadinessBindings,
  filterWorkspaceTreeForMember,
  resolveBoundedAskCapability,
  ONLINE_TTL_MS,
} = require('./hosts');
const { matchWorkspaceForRepo } = require('../lib/groupChat');
const {
  resolveDerivedRoleReasoningEffort,
  summarizeReasoningTelemetry,
} = require('../lib/superMasterReasoning');
const {
  MAX_CAPABILITY_PACKS,
  SUPER_MASTER_POLICY_ACTIONS,
  buildCollabRunSummary,
  buildSuperMasterAskPrompt,
  countActiveSuperMasterGuards,
  normalizeSuperMasterPolicy,
  normalizeSuperMasterAskResult,
  normalizeControlPlaneTelemetry,
  compactSuperMasterDirectory,
  resolveReadonlyCapability,
  loadReadonlyCapabilityFailures,
  summarizeMcpHealth,
  validateSuperMasterAskPayload,
  validateSuperMasterPolicyInput,
} = require('../lib/superMaster');
const { VERIFIER_ROLE, normalizeFullSha, isUnifiedPremergeOrder, dispatchHostPrMerge, verifiedPremergePr } = require('../lib/superMasterVerifier');
const { verifiedDelivery } = require('../lib/workOrderAppendLifecycle');
const { workOrderGitProvider } = require('../lib/workOrderGitProvider');
const { ledgerEvidenceFor, redactLedgerText, ledgerExcerpt } = require('../lib/workOrderLedgerEvidence');
const { isWithinSuperMasterToolBudget } = require('../lib/superMasterToolBudget');
const { createSourceAttempt, acceptsSourceReply, recordSourceAttemptEvent, recordUnboundAskStage, hashSourceValue, askElapsed,
  TERMINAL_WINDOW_MS } = require('../lib/superMasterSourceAttempt');
const { canonicalAskWorkspacePath, matchesAskWorkspacePathHash } = require('../lib/askWorkspaceBindings');
const { recordAnswerReceipt, summarizeAskTelemetry } = require('../lib/superMasterAskTelemetry');
const { LEAD_TRIAGE, LEAD_TRIAGE_ROLE, isActiveLeadTriageRun,
  canAccessLeadTriage, resolveLeadTriageParent } = require('../lib/leadTriage');
const { scanSuperMasterProactive } = require('../lib/superMasterProactive');
const {
  getSuperMasterCadence, setSuperMasterCadence,
} = require('../lib/superMasterCadence');
const { CATEGORIES, summarizeAnomalies, recordAnomaly } = require('../lib/anomalyInbox');
const { PRESETS, BOUNDARY, buildReflection } = require('../lib/autonomousPatrol');
const { isCurrentMergedDelivery } = require('../lib/humanBoundaryGate');
const {
  BUCKETS, classifyWorkOrder, countProjectedWorkOrderBuckets, countWorkOrderBuckets, summarizeStaleCleanupCandidates,
  workOrderInboxState, validateHumanDecision, humanDecisionStateError,
  isInternalWorkOrder, createWorkOrderInboxProjector, projectWorkOrderInbox, hasLiveWork, hasHumanBoundary,
  isActiveWorkOrder, needsHumanDecision, TERMINAL_STATUSES,
  normalizeContextualOrder,
  failureReferenceTime, workOrderStaleAfter, normalizeReleaseStatus,
} = require('../lib/workOrderInbox');
const {
  canMemberAccessSessionRecord, workOrderTargetIds, canAccessWorkOrder, isVisibleWorkOrderOwner,
  resolveHumanWorkOrderLedger, humanLedgerContainsOrder,
} = require('../lib/workOrderVisibility');
const { LedgerSnapshotCache } = require('../lib/ledgerSnapshotCache');

const ledgerSnapshotCache = new LedgerSnapshotCache();

// In-process notification waiters so single-instance / test runs resolve immediately on reply
const runWaiters = new Map(); // runId -> Set<() => void>

function notifyRunWaiters(runId) {
  const set = runWaiters.get(runId);
  if (!set) return;
  for (const fn of Array.from(set)) {
    try {
      fn();
    } catch {}
  }
}

function askWorkspaceMatchesRepo(ws, projectRepo) {
  const repoKey = String(projectRepo || '').trim().toLowerCase();
  if (!repoKey || !ws) return false;
  const wsRepo = String(ws.git && ws.git.repo ? ws.git.repo : '').trim().toLowerCase();
  if (repoKey.includes('/')) {
    if (wsRepo) return wsRepo === repoKey;
    return String(ws.workspaceId || '').trim().toLowerCase() === repoKey
      || String(ws.title || '').trim().toLowerCase() === repoKey;
  }
  if (wsRepo) return wsRepo === repoKey || wsRepo.split('/').pop() === repoKey;
  return String(ws.workspaceId || '').trim().toLowerCase() === repoKey
    || String(ws.title || '').trim().toLowerCase() === repoKey;
}

const REMOTE_READONLY_MCP_SERVERS = new Set(['github-mcp-server']);

function isRemoteReadonlyMcpWithoutLocalWorkspace(validated, waitMode) {
  const mcp = String(validated?.requiredMcp || '').trim().toLowerCase();
  return Boolean(
    validated?.requireLocalWorkspace === false
    && mcp
    && REMOTE_READONLY_MCP_SERVERS.has(mcp)
    && !validated?.workspaceId
    && waitMode !== 'background',
  );
}

function resolveAskTargetWorkspace(merged, { projectRepo = '', workspaceId = '' } = {}) {
  const tree = Array.isArray(merged?.workspaceTree)
    ? merged.workspaceTree
    : (Array.isArray(merged?.workspaces) ? merged.workspaces : []);
  const displayName = merged?.displayName || merged?.hostId || '目标节点';
  if (workspaceId && projectRepo) {
    const ws = tree.find((item) => item && String(item.workspaceId) === workspaceId
      && typeof item.path === 'string' && item.path.trim());
    if (!ws || !askWorkspaceMatchesRepo(ws, projectRepo)) {
      return {
        ok: false,
        error: `目标节点 ${displayName} 未找到与指定工作区「${workspaceId}」及仓库「${projectRepo}」匹配且有权访问的工作区，已拦截静默回退。`,
      };
    }
    return { ok: true, workspace: ws };
  }
  if (workspaceId) {
    const ws = tree.find((item) => item && String(item.workspaceId) === workspaceId
      && typeof item.path === 'string' && item.path.trim());
    if (!ws) {
      return {
        ok: false,
        error: `目标节点 ${displayName} 未找到指定工作区「${workspaceId}」或当前用户无权访问，已拦截静默回退。`,
      };
    }
    return { ok: true, workspace: ws };
  }
  if (projectRepo) {
    if (projectRepo.includes('/')) {
      const match = matchWorkspaceForRepo(tree, projectRepo);
      if (match.status === 'ready' && match.matched) return { ok: true, workspace: match.matched };
      if (match.status === 'ambiguous') {
        return {
          ok: false,
          error: `目标节点 ${displayName} 存在多个匹配项目仓库「${projectRepo}」的工作区，请补充 workspaceId 精确指定。`,
        };
      }
      return {
        ok: false,
        error: `目标节点 ${displayName} 未找到匹配项目仓库「${projectRepo}」的本地工作区，已拦截静默回退。`,
      };
    }
    const candidates = tree.filter((item) => item && item.workspaceId
      && typeof item.path === 'string' && item.path.trim()
      && askWorkspaceMatchesRepo(item, projectRepo));
    if (candidates.length === 1) return { ok: true, workspace: candidates[0] };
    if (candidates.length > 1) {
      return {
        ok: false,
        error: `目标节点 ${displayName} 存在多个匹配项目仓库「${projectRepo}」的工作区，请补充 workspaceId 精确指定。`,
      };
    }
    return {
      ok: false,
      error: `目标节点 ${displayName} 未找到匹配项目仓库「${projectRepo}」的本地工作区，已拦截静默回退。`,
    };
  }
  return { ok: true, workspace: null };
}

const TRIAGE_DIRECTORY_DENIED = {
  ok: false, status: 403, code: 'LEAD_TRIAGE_SCOPE_DENIED', error: 'Lead triage is limited to its active bound work order.',
};
const CALLER_HOST_FORBIDDEN = {
  ok: false, status: 403, code: 'ACL_FORBIDDEN', error: 'The current member cannot access the Super Master host.',
};
const PROJECT_SCOPE_ERRORS = {
  repo_out_of_scope: 'Choose a repository configured for this Project. For a new ask, omit projectRepo to use the primary repository.',
  target_workspace_not_matched: 'Choose an accessible Project host with a matching workspace, and use its exact workspaceId if specified.',
  receipt_scope_mismatch: 'Use a receipt from a readable phase of this Project with source workspaces still in scope.',
  unsupported_ask_option: 'Project Lead asks require a local read-only workspace. Remove requiredMcp and do not disable requireLocalWorkspace.',
};
const projectScopeDenied = (reason) => ({
  status: 403, jsonBody: { ...PROJECT_COORDINATOR_SCOPE_DENIED, reason, error: PROJECT_SCOPE_ERRORS[reason] },
});
const projectReceiptDenied = (project) => project
  ? projectScopeDenied('receipt_scope_mismatch') : { status: 403, jsonBody: { code: 'ACL_FORBIDDEN', error: 'Forbidden' } };
const callerErrorBody = ({ code, error, reason }) => ({ code, error, ...(reason ? { reason } : {}) });

async function resolveSuperMasterCaller(request, store, { body = null, requireSourceMessage = false, allowVerifier = false,
  allowLeadTriageDirectory = false, allowProjectCoordinator = false } = {}) {
  const query = new URL(request.url || 'http://localhost/', 'http://localhost').searchParams;
  if (allowProjectCoordinator && (Object.hasOwn(body || {}, 'projectCoordinatorSessionId') || query.has('projectCoordinatorSessionId'))) {
    const actor = await authorizeProjectCoordinatorTool(request, store, query, { body });
    return actor.ok ? { ...actor, superMasterSession: actor.session } : actor;
  }
  const member = authenticateMemberRequest(request);
  if (member) {
    const url = new URL(request.url || 'http://localhost/', 'http://localhost');
    const superMasterSessionId = sanitizeId(
      (body && body.superMasterSessionId)
      || url.searchParams.get('superMasterSessionId')
      || '',
    );
    const sourceMessageId = String(
      (body && body.sourceMessageId)
      || url.searchParams.get('sourceMessageId')
      || '',
    ).trim().slice(0, 80);

    if (requireSourceMessage) {
      if (!superMasterSessionId) {
        return { ok: false, status: 400, code: 'SUPER_MASTER_SESSION_REQUIRED', error: 'superMasterSessionId is required.' };
      }
      const smSession = await store.getSession(superMasterSessionId);
      if (!smSession || !smSession.isSuperMaster) {
        return { ok: false, status: 403, code: 'NOT_SUPER_MASTER_SESSION', error: '仅允许从 Super Master 会话发起跨来源询问。' };
      }
      if (smSession.memberId !== member.memberId && member.role !== 'owner') {
        return { ok: false, status: 403, code: 'FORBIDDEN', error: '无权访问该 Super Master 会话。' };
      }
      if (!sourceMessageId) {
        return { ok: false, status: 403, code: 'SUPER_MASTER_SOURCE_REQUIRED', error: '执行门禁拦截：必须绑定本轮人类原始 sourceMessageId。' };
      }
      const srcMsg = await findHumanSourceMessage(store, superMasterSessionId, sourceMessageId);
      if (!srcMsg) {
        return { ok: false, status: 403, code: 'SUPER_MASTER_SOURCE_INVALID', error: '执行门禁拦截：sourceMessageId 不存在或并非本会话人类成员发言。' };
      }
      return { ok: true, mode: 'member', member, superMasterSession: smSession, sourceMessageId };
    }
    return { ok: true, mode: 'member', member, superMasterSession: null, sourceMessageId };
  }

  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Unauthorized' };
  }

  const url = new URL(request.url || 'http://localhost/', 'http://localhost');
  const superMasterSessionId = sanitizeId(
    (body && body.superMasterSessionId)
    || url.searchParams.get('superMasterSessionId')
    || '',
  );
  const sourceMessageId = String(
    (body && body.sourceMessageId)
    || url.searchParams.get('sourceMessageId')
    || '',
  ).trim().slice(0, 80);

  if (!superMasterSessionId) {
    return { ok: false, status: 400, code: 'SUPER_MASTER_SESSION_REQUIRED', error: 'superMasterSessionId is required.' };
  }
  const smSession = await store.getSession(superMasterSessionId);
  if (!smSession || !smSession.isSuperMaster) {
    return { ok: false, status: 403, code: 'NOT_SUPER_MASTER_SESSION', error: '仅允许 Super Master 会话调用该接口。' };
  }
  if (sanitizeId(smSession.hostId) !== sanitizeId(hostAuth.hostId)) {
    return { ok: false, status: 403, code: 'HOST_MISMATCH', error: '调用宿主机与 Super Master 会话承载宿主不一致。' };
  }
  let triageOrder;
  if (smSession.sessionRole === LEAD_TRIAGE_ROLE) {
    if (!allowLeadTriageDirectory || !smSession.targetWorkOrderId || !smSession.targetWorkOrderRoomId) return TRIAGE_DIRECTORY_DENIED;
    triageOrder = await store.getWorkOrder(smSession.targetWorkOrderRoomId, smSession.targetWorkOrderId);
    if (!isActiveLeadTriageRun(smSession, triageOrder)) return TRIAGE_DIRECTORY_DENIED;
    const parent = await resolveLeadTriageParent(store, triageOrder);
    if (parent?.sessionId !== smSession.parentSuperMasterSessionId || parent?.memberId !== smSession.memberId
      || (triageOrder.createdBy?.memberId && triageOrder.createdBy.memberId !== smSession.memberId)) return TRIAGE_DIRECTORY_DENIED;
  }
  if (smSession.sessionRole === VERIFIER_ROLE) {
    const bound = await store.getWorkOrder(smSession.targetWorkOrderRoomId, smSession.targetWorkOrderId);
    if (!allowVerifier || !bound || bound.verificationRunId !== smSession.verificationRunId
      || !['preparing', 'verifying'].includes(bound.verificationStatus)) {
      return { ok: false, status: 403, code: 'VERIFIER_SCOPE_DENIED', error: 'Isolated verifier is limited to active readonly inspection.' };
    }
  }
  if (!sourceMessageId) {
    return { ok: false, status: 403, code: 'SUPER_MASTER_SOURCE_REQUIRED', error: '执行门禁拦截：Super Master 代调必须绑定本轮人类原始 sourceMessageId。' };
  }
  const srcMsg = await findHumanSourceMessage(store, superMasterSessionId, sourceMessageId);
  if (triageOrder && (srcMsg?.superMasterVerificationMeta?.roomId !== triageOrder.roomId
    || srcMsg?.superMasterVerificationMeta?.workOrderId !== triageOrder.workOrderId)) return TRIAGE_DIRECTORY_DENIED;
  if (!srcMsg) {
    return { ok: false, status: 403, code: 'SUPER_MASTER_SOURCE_INVALID', error: '执行门禁拦截：sourceMessageId 不存在或并非本会话人类成员发言。' };
  }
  const ownerMember = findMemberById(smSession.memberId);
  if (!ownerMember) {
    return { ok: false, status: 403, code: 'MEMBER_NOT_FOUND', error: '未找到会话所属人类成员。' };
  }
  return {
    ok: true,
    mode: 'host',
    member: ownerMember,
    hostAuth,
    superMasterSession: smSession,
    sourceMessageId,
    ...(triageOrder ? { triageOrder } : {}),
  };
}

async function findHumanSourceMessage(store, sessionId, sourceMessageId) {
  if (!sessionId || !sourceMessageId) return null;
  let msg = null;
  if (typeof store.getMessage === 'function') {
    msg = await store.getMessage(sessionId, sourceMessageId).catch(() => null);
  }
  if (!msg && typeof store.listMessages === 'function') {
    const list = await store.listMessages(sessionId, 120).catch(() => []);
    msg = list.find((m) => m && m.messageId === sourceMessageId) || null;
  }
  if (!msg) return null;
  if (msg.role === 'user') {
    if (msg.senderType && msg.senderType !== 'user' && msg.senderType !== 'human' && msg.senderType !== 'member') return null;
    if (msg.peerMessageMeta) return null;
    return msg;
  }
  if (msg.role === 'system' && msg.superMasterVerificationMeta && msg.superMasterVerificationMeta.workOrderId) {
    return msg;
  }
  return null;
}

async function loadHostAndNodeMaps(store, options) {
  const [heartbeats, agentNodes] = await Promise.all([
    store.listHosts(options),
    typeof store.listAgentNodes === 'function' ? store.listAgentNodes() : [],
  ]);
  const hbMap = new Map(heartbeats.map((h) => [h.hostId, h]));
  const nodeMap = new Map(agentNodes.map((n) => [n.agentId, n]));
  return { hbMap, nodeMap };
}

function canAccessAvailableHost(member, hostId, node, heartbeat) {
  return Boolean((node || heartbeat) && node?.enabled !== false && node?.disabled !== true
    && canMemberAccessAgentNode(member, hostId, node));
}

async function resolveSuperMasterReadCaller(request, store, options) {
  const caller = await resolveSuperMasterCaller(request, store, options);
  if (!caller.ok || !caller.superMasterSession) return caller;
  const { hostId } = caller.superMasterSession;
  const [node, heartbeat] = await Promise.all([store.getAgentNode(hostId), store.getHost(hostId)]);
  return canAccessAvailableHost(caller.member, hostId, node, heartbeat) ? caller : CALLER_HOST_FORBIDDEN;
}

const PENDING_WORK_ORDER_VERIFICATIONS = new Set(['pending_verification', 'preparing', 'verifying']);

async function loadAccessibleWorkOrders(store, member, nodeMap, allSessions, { projection = 'full' } = {}) {
  const sessions = allSessions || await store.listSessionsForMember(member.memberId, member.role === 'owner');
  const accessibleSessions = sessions.filter((session) => (
    ![VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(session.sessionRole) && canMemberAccessSessionRecord(member, session, nodeMap)
  ));
  const workOrdersByOwner = await Promise.all(
    accessibleSessions.filter((session) => isVisibleWorkOrderOwner(member, session, nodeMap)).map(async (ownerSession) => ({
      ownerSession,
      list: await store.listWorkOrders(ownerSession.sessionId, 200, { includeAll: true, projection }),
    })),
  );
  return { accessibleSessions, workOrdersByOwner };
}

async function loadInboxRecords(store, member, nodeMap, { unavailableIds, sources, scopedProject } = {}) {
  const workOrdersByOwner = sources || await Promise.all(
    (await loadHumanWorkOrderLedgers(store, member, nodeMap)).map(async ({ session: ownerSession, project }) => ({
      ownerSession, project,
      list: await store.listWorkOrders(ownerSession.sessionId, 200, { includeAll: true }),
    })),
  );
  const records = [];
  const seen = new Set();
  for (const { ownerSession, project, list } of workOrdersByOwner) {
    // Pre-binding coordinator orders stay visible only in their Project's cockpit.
    const inProjectCockpit = scopedProject && project?.projectId === scopedProject.projectId;
    for (const wo of list) {
      const key = `${ownerSession.sessionId}/${wo?.workOrderId}`;
      if (!wo?.workOrderId || seen.has(key)) continue;
      const inLedger = inProjectCockpit ? projectLedgerContainsOrder(project, ownerSession, wo)
        : humanLedgerContainsOrder({ session: ownerSession, project }, wo);
      if (isInternalWorkOrder(wo) || !inLedger
        || !canAccessWorkOrder(member, wo, nodeMap)) {
        unavailableIds?.add(wo.workOrderId);
        continue;
      }
      seen.add(key);
      records.push({ ownerSession, order: normalizeContextualOrder(ownerSession, wo) });
    }
  }
  return records;
}

async function loadHumanWorkOrderLedgers(store, member, nodeMap, sessions, scopedProject) {
  sessions ??= await store.listSessionsForMember(member.memberId, member.role === 'owner');
  return (await Promise.all(sessions.map((session) => {
    if (scopedProject && session.archivedAt && !session.hidden && matchesProjectPhase(scopedProject, session)
      && canMemberAccessSessionRecord(member, session, nodeMap)) return { session, project: scopedProject };
    return resolveHumanWorkOrderLedger(store, member, session, nodeMap);
  })))
    .filter(Boolean);
}

function projectInboxRecords(records, now = Date.now()) {
  const projected = projectWorkOrderInbox(records.map(({ order }) => order), now);
  const byKey = new Map(projected.map((order) => [`${order.roomId}/${order.workOrderId}`, order]));
  return records.map((record) => ({ ...record, projection: byKey.get(`${record.order.roomId}/${record.order.workOrderId}`) }));
}

function summarizeWorkOrder(ownerSession, wo, projection = null) {
  const targets = Array.isArray(wo.targets) ? wo.targets : [];
  const primaryTarget = targets[0] || {};
  const targetIds = Array.isArray(wo.targetHostIds) ? wo.targetHostIds : [];
  const nodes = wo.nodes && typeof wo.nodes === 'object' ? wo.nodes : {};
  const firstNodeId = primaryTarget.hostId || wo.targetHostId || targetIds[0] || Object.keys(nodes)[0] || '';
  const firstNode = nodes[firstNodeId] || {};
  const appends = Array.isArray(wo.appends) ? wo.appends : [];
  const latestAppend = appends.at(-1);
  const ownerKind = isProjectCoordinator(ownerSession) ? 'project_coordinator'
    : ownerSession.isSuperMaster || wo.ownerKind === 'super_master' ? 'super_master' : 'room';
  const validIso = (value) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : '');
  const latestRunningStart = (items) => items
    .filter((item) => item?.status === 'running' && validIso(item.startedAt))
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0]?.startedAt || '';
  const runningAppendStart = latestRunningStart(appends);
  const runningNodeStart = latestRunningStart(Object.values(nodes));
  const currentRunStartedAt = runningAppendStart
    || (wo.verificationStatus === 'verifying' ? validIso(wo.verificationStartedAt) : '')
    || runningNodeStart
    || (wo.status === 'running' && wo.verificationStatus !== 'pending_delivery' ? validIso(wo.startedAt) : '');
  const { deliverySummary, latestReview, detectedHighRiskActions } = ledgerEvidenceFor(wo);
  const approvalStartsMerge = wo.pendingHumanApproval === true && isUnifiedPremergeOrder(wo)
    && wo.mergeState?.status === 'awaiting_l3_approval' && wo.mergeState?.reviewerVerified === true
    && wo.mergeState?.provider !== 'ado' && workOrderGitProvider(wo).provider !== 'ado'
    && deliverySummary?.prNumber === wo.mergeState.prNumber
    && Boolean(normalizeFullSha(wo.headSha)) && normalizeFullSha(wo.mergeState.reviewedHeadSha) === normalizeFullSha(wo.headSha);
  return {
    workOrderId: wo.workOrderId,
    ownerKind,
    origin: wo.dispatchedBySuperMasterSessionId || ownerKind === 'super_master' ? 'super_master' : 'room',
    roomId: ownerSession.sessionId,
    roomTitle: ownerKind === 'room' ? (ownerSession.title || 'Group Chat') : '',
    projectRepo: normalizeProjectRepo(wo.projectRepo) || normalizeProjectRepo(wo.configSnapshot?.projectRepo)
      || normalizeProjectRepo(ownerSession.projectRepo) || '',
    workspaceTitle: firstNode.workspaceTitle || '',
    title: wo.title || '工单',
    status: wo.status || 'queued',
    executionMode: (wo.configSnapshot && wo.configSnapshot.executionMode) || wo.executionMode || 'autopilot',
    targetHostId: firstNodeId,
    targetDisplayName: firstNode.displayName || firstNodeId,
    targetSessionId: primaryTarget.sessionId || firstNode.execSessionId || '',
    targetHostIds: targetIds.length ? targetIds : Array.from(new Set([
      ...targets.map((target) => target.hostId), wo.targetHostId, ...Object.keys(nodes),
    ].filter(Boolean))),
    appendsCount: appends.length,
    ...(latestAppend ? { latestAppendStatus: latestAppend.status || '', latestAppendAt: latestAppend.createdAt || '' } : {}),
    ...(wo.dispatchedBySuperMasterSessionId ? { dispatchedBySuperMasterSessionId: wo.dispatchedBySuperMasterSessionId } : {}),
    ...(wo.verificationStatus ? { verificationStatus: wo.verificationStatus } : {}),
    ...(wo.verificationStrategy ? { verificationStrategy: wo.verificationStrategy } : {}),
    ...(wo.verificationFallbackReason ? { verificationFallbackReason: wo.verificationFallbackReason } : {}),
    ...(Number.isFinite(Number(wo.verificationAttempts)) ? { verificationAttempts: Number(wo.verificationAttempts) } : {}),
    ...(wo.verifiedAt ? { verifiedAt: wo.verifiedAt } : {}),
    attemptCount: Math.max(0, Number(wo.attemptCount) || 0, ...Object.values(nodes).map((node) => Number(node && node.attempt) || 0)),
    summary: redactLedgerText(wo.resultPreview || wo.summary || primaryTarget.summary
      || firstNode.latestAppendPreview || firstNode.resultPreview || firstNode.error),
    error: redactLedgerText(wo.error || firstNode.error),
    createdAt: wo.createdAt || '',
    updatedAt: wo.updatedAt || wo.createdAt || '',
    ...(validIso(wo.startedAt) ? { startedAt: wo.startedAt } : {}),
    ...(currentRunStartedAt ? { currentRunStartedAt } : {}),
    ...workOrderInboxState(wo, Date.now(), projection),
    ...(projection?.inboxLabel ? { inboxLabel: projection.inboxLabel } : {}),
    continuationOf: wo.continuationOf || null,
    dispatchKey: wo.dispatchKey || '',
    recoveredFromSession: wo.recoveredFromSession === true,
    humanAckAt: wo.humanAckAt || '', humanAckNote: wo.humanAckNote || '',
    humanResolvedAt: wo.humanResolvedAt || '', resolutionNote: wo.resolutionNote || '',
    humanApprovedAt: wo.humanApprovedAt || '', approvalNote: wo.approvalNote || '',
    approvedHeadSha: wo.approvedHeadSha || '', headSha: wo.headSha || '',
    pendingHumanApproval: wo.pendingHumanApproval === true,
    humanDecisionVersion: wo.humanDecisionVersion || 0,
    escalationMeta: wo.escalationMeta ? {
      ...wo.escalationMeta, whyNotSelfHealable: ledgerExcerpt(wo.escalationMeta.whyNotSelfHealable, 600),
    } : null,
    deliverySummary, latestReview, detectedHighRiskActions, approvalStartsMerge,
    dependencyState: wo.dependencyState ? {
      status: wo.dependencyState.status, reason: ledgerExcerpt(wo.dependencyState.reason),
    } : null,
    verificationEvidence: redactLedgerText(wo.verificationEvidence),
    verificationHistory: (Array.isArray(wo.verificationHistory) ? wo.verificationHistory : []).filter(Boolean).map((entry) => ({
      verdict: entry.verdict, status: entry.status, at: entry.at, createdAt: entry.createdAt, attempt: entry.attempt,
      verificationRunId: entry.verificationRunId, reason: redactLedgerText(entry.reason), evidence: redactLedgerText(entry.evidence),
    })),
    verificationRunId: wo.verificationRunId || '',
    verificationReworkPending: wo.verificationReworkPending === true,
    acceptanceCriteria: wo.acceptanceCriteria || [],
    releaseStatus: normalizeReleaseStatus(wo),
  };
}

function sortWorkOrderSummaries(orders) {
  return orders.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    || String(a.workOrderId).localeCompare(String(b.workOrderId))
    || String(a.roomId).localeCompare(String(b.roomId)));
}

async function readLedgerSnapshot(store, member, { status, bucket, requestedSnapshotKey, offset, limit, generatedAt, project }) {
  const nowMs = Date.parse(generatedAt);
  const [nodes, sessions] = await Promise.all([
    store.listAgentNodes(), store.listSessionsForMember(member.memberId, member.role === 'owner'),
  ]);
  const nodeMap = new Map(nodes.map((node) => [node.agentId, node]));
  const scopedSessions = project ? sessions.filter((session) => session.memberId === member.memberId
    && (!isProjectCoordinator(session) || matchesProjectPhase(project, session))) : sessions;
  const owners = (await loadHumanWorkOrderLedgers(store, member, nodeMap, scopedSessions, project))
    .sort((a, b) => a.session.sessionId.localeCompare(b.session.sessionId));
  const scope = [
    [...(member.allowedHosts || [])].sort(),
    [...nodeMap].map(([id, node]) => [id, canMemberAccessAgentNode(member, id, node)]).sort(),
    owners.map(({ session: { sessionId, isSuperMaster, title, projectRepo }, project: ledgerProject }) =>
      [sessionId, isSuperMaster, title, projectRepo, ledgerProject && [ledgerProject.projectId, ledgerProject.primaryRepo, ledgerProject.additionalRepos]]),
    ...(project ? [[project.projectId, project.coordinatorSessionId, project.primaryRepo, project.additionalRepos]] : []),
  ];
  const viewKey = crypto.createHash('sha256').update(JSON.stringify([
    member.memberId, member.role, status, bucket, 'active-v5', project?.projectId,
  ])).digest('hex');
  const slice = (snapshot) => ({ ...snapshot, orders: snapshot.orders.slice(offset, offset + limit) });

  for (let attempt = 0; attempt < 4; attempt++) {
    const source = await store.getWorkOrderLedgerSources(owners.map(({ session }) => session.sessionId));
    const revision = crypto.createHash('sha256').update(JSON.stringify([scope, source.revision])).digest('hex');
    const cacheOptions = { memberId: member.memberId, role: member.role, status, bucket, revision, nowMs };
    const cached = ledgerSnapshotCache.get(store, { ...cacheOptions, snapshotKey: offset > 0 ? requestedSnapshotKey : '' })
      || (offset > 0 && ledgerSnapshotCache.get(store, cacheOptions));
    if (cached) return slice(cached);

    const stored = await source.pages?.read(viewKey, revision, { offset, limit, nowMs });
    if (stored) return { ...stored, generatedAt };

    const lists = await source.load();
    if (!lists) continue;
    const sources = owners.map(({ session: ownerSession, project }, i) => ({ ownerSession, project, list: lists[i] }));
    const accessible = await loadInboxRecords(store, member, nodeMap, { sources, scopedProject: project });
    const records = projectInboxRecords(project ? accessible.filter(({ order, ownerSession }) =>
      (!order.createdBy?.memberId || order.createdBy.memberId === member.memberId)
        && isProjectWorkOrder(project, order, ownerSession)) : accessible, nowMs);
    const orders = [];
    let expiresAt = null;
    for (const { ownerSession, order, projection } of records) {
      const pending = PENDING_WORK_ORDER_VERIFICATIONS.has(order.verificationStatus);
      const active = isActiveWorkOrder(projection);
      if (status === 'pending_verification' && (!active || !pending)) continue;
      if (status === 'terminal' && active) continue;
      if (status === 'active' && !active) continue;
      if (bucket !== 'all' && projection.bucket !== bucket) continue;
      orders.push(summarizeWorkOrder(ownerSession, order, projection));
      if (!projection.autoArchivedReason) {
        const staleAfter = workOrderStaleAfter(order);
        if (staleAfter >= nowMs) expiresAt = Math.min(expiresAt ?? Infinity, staleAfter + 1);
      }
    }
    sortWorkOrderSummaries(orders);
    const snapshotKey = crypto.createHash('sha256')
      .update(JSON.stringify(orders.map(({ roomId, workOrderId }) => [roomId, workOrderId])))
      .digest('hex');
    const counts = countProjectedWorkOrderBuckets(records.map(({ projection }) => projection));
    const snapshot = { generatedAt, counts, orders, total: orders.length, snapshotKey, expiresAt };
    await source.pages?.save(viewKey, revision, snapshot);
    ledgerSnapshotCache.set(store, { ...cacheOptions, ...snapshot });
    return slice(snapshot);
  }
  throw new Error('Ledger sources changed while reading work orders.');
}

async function handleSuperMasterWorkOrders(request, context) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized', code: 'UNAUTHORIZED' } };
  const params = new URL(request.url || 'http://localhost/', 'http://localhost').searchParams;
  const limit = Number(params.get('limit') ?? 50);
  const offset = Number(params.get('offset') ?? 0);
  const status = params.get('status') || 'all';
  const bucket = params.get('bucket') || 'all';
  const requestedSnapshotKey = params.get('snapshotKey') || '';
  const projectId = params.get('projectId');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100
    || !Number.isSafeInteger(offset) || offset < 0
    || !['all', 'active', 'pending_verification', 'terminal'].includes(status)
    || !['all', ...BUCKETS].includes(bucket)
    || (requestedSnapshotKey && !/^[a-f0-9]{64}$/.test(requestedSnapshotKey))) {
    return { status: 400, jsonBody: { error: 'Use limit=1..100, offset>=0 and a supported status.', code: 'INVALID_LEDGER_QUERY' } };
  }
  const generatedAt = new Date().toISOString();
  try {
    const store = getStore();
    let project;
    if (projectId !== null) {
      if (member.role !== ROLES.OWNER) return { status: 403, jsonBody: { error: 'Forbidden', code: 'FORBIDDEN' } };
      project = await store.getProject(member.memberId, validateProjectId(projectId));
      if (!project) return { status: 404, jsonBody: { error: 'Project not found.', code: 'PROJECT_NOT_FOUND' } };
    }
    const snapshot = await readLedgerSnapshot(store, member, { status, bucket, requestedSnapshotKey, offset, limit, generatedAt, project });
    const workOrders = snapshot.orders;
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        generatedAt: snapshot.generatedAt,
        counts: snapshot.counts,
        workOrders,
        total: snapshot.total,
        limit,
        offset,
        hasMore: offset + workOrders.length < snapshot.total,
        snapshotKey: snapshot.snapshotKey,
      },
    };
  } catch (error) {
    if (error.code === 'INVALID_PROJECT') return { status: 400, jsonBody: { error: error.message, code: error.code } };
    context?.error?.('Global work-order ledger unavailable', error);
    return {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { error: 'Task ledger unavailable. Retry the request.', code: 'WORK_ORDER_LEDGER_UNAVAILABLE' },
    };
  }
}

const ledgerIssueResponse = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });
const unavailableIssueLink = () => ledgerIssueResponse(404, {
  code: 'LEDGER_ISSUE_NOT_FOUND', error: 'No accessible work order or GitHub reference was found.',
});
const ledgerIssueFailure = (context, error) => {
  if (error) context?.error?.('Issue ledger request failed', error);
  return ledgerIssueResponse(503, {
    code: 'LEDGER_ISSUE_UNAVAILABLE', error: 'The Issue ledger could not verify or save the result. Retry the request.',
  });
};
const repoSlug = (value) => normalizeRepo(typeof value === 'string' ? value : value?.repo);

async function ledgerIssueAccess(request, store) {
  const member = authenticateMemberRequest(request);
  if (!member) return null;
  const nodes = new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
  return async (roomId, workOrderId) => {
    const session = await store.getSession(roomId);
    const ledger = await resolveHumanWorkOrderLedger(store, member, session, nodes);
    if (!ledger || !canMemberAccessSession(member, session, nodes.get(session.hostId), nodes)) return null;
    const order = await store.getWorkOrder(roomId, workOrderId);
    if (!humanLedgerContainsOrder(ledger, order) || order.roomId !== roomId
      || isInternalWorkOrder(order) || !canAccessWorkOrder(member, order, nodes)) return null;
    const repo = repoSlug(order.configSnapshot?.projectRepo || order.projectRepo);
    if (!ledger.project && repo && (session.kind === 'room' || session.projectRepo) && repo !== repoSlug(session.projectRepo)) return null;
    if (member.role !== 'owner' && workOrderTargetIds(order).some((id) => {
      const node = nodes.get(id);
      const workspaceId = order.configSnapshot?.nodes?.[id]?.workspaceId || order.nodes?.[id]?.workspaceId;
      return workspaceId && node?.hiddenWorkspaces?.[member.memberId]?.includes(workspaceId);
    })) return null;
    return { order, session, repo };
  };
}

const sameIssueSource = (source, link) => source?.repo === link.issue.repo
  && (source.order.createdAt || '') === link.sourceCreatedAt;

function ledgerIssueOrder({ order, session }, link) {
  return {
    roomId: session.sessionId, workOrderId: order.workOrderId, ownerKind: session.kind === 'room' ? 'room' : 'super_master',
    title: order.title || order.workOrderId, roomTitle: session.title || '', prNumbers: link?.prNumbers || [],
    execution: { status: order.status || 'unknown', source: 'work_order', observedAt: order.updatedAt || '' },
    acceptance: {
      status: order.verificationStatus || 'unknown', source: 'work_order_verification',
      ...(order.verificationStatus === 'verified' && order.verifiedAt ? { observedAt: order.verifiedAt } : {}),
    },
  };
}

async function handleLedgerOrderIssue(request, context) {
  if (!authenticateMemberRequest(request)) return ledgerIssueResponse(401, { code: 'UNAUTHORIZED', error: 'Unauthorized' });
  const { roomId, workOrderId } = request.params || {};
  if (!roomId || sanitizeId(roomId) !== roomId || !workOrderId || sanitizeId(workOrderId) !== workOrderId) return unavailableIssueLink();
  try {
    const store = getStore();
    const readSource = async () => (await ledgerIssueAccess(request, store))?.(roomId, workOrderId);
    const source = await readSource();
    if (!source) return unavailableIssueLink();
    const { repo, order } = source;
    if (request.method === 'GET') {
      const view = new URL(request.url || 'http://localhost/').searchParams.get('view');
      if (view === 'source') return ledgerIssueResponse(200, { workOrder: ledgerIssueOrder(source) });
      const stored = repo ? await store.getWorkOrderIssueLink(repo, roomId, workOrderId) : null;
      if (!stored) {
        const current = await readSource();
        return current?.repo === repo
          ? ledgerIssueResponse(200, { repo, link: null, workOrder: ledgerIssueOrder(current) }) : unavailableIssueLink();
      }
      if (!sameIssueSource(source, stored)) return unavailableIssueLink();
      const { issue, unavailable } = await createGitHubIssueReader(repo).getIssue(stored.issue);
      const current = await readSource();
      if (!sameIssueSource(current, stored)) return unavailableIssueLink();
      if (unavailable) return ledgerIssueFailure(context);
      return issue ? ledgerIssueResponse(200, {
        repo, link: { issue, prNumbers: stored.prNumbers }, workOrder: ledgerIssueOrder(current, stored),
      }) : unavailableIssueLink();
    }
    const invalid = () => ledgerIssueResponse(400, {
      code: 'INVALID_LEDGER_ISSUE', error: `Use owner/repo#number and at most ${MAX_PRS_PER_ORDER} positive PR numbers.`,
    });
    let body;
    try { body = await request.json(); } catch { return invalid(); }
    const ref = parseIssueRef(body?.issue);
    const prNumbers = body?.prNumbers === undefined ? [] : body.prNumbers;
    if (!ref || !Array.isArray(prNumbers) || prNumbers.length > MAX_PRS_PER_ORDER
      || prNumbers.some((number) => !Number.isSafeInteger(number) || number <= 0)) return invalid();
    if (ref.repo !== repo) return unavailableIssueLink();
    const reader = createGitHubIssueReader(repo);
    const { issue, unavailable } = await reader.getIssue(ref);
    const input = { issue: ref, roomId, workOrderId, sourceCreatedAt: order.createdAt || '',
      prNumbers: [...new Set(prNumbers)].sort((a, b) => a - b), linkedAt: new Date().toISOString() };
    const authorize = async () => sameIssueSource(await readSource(), input);
    if (!await authorize()) return unavailableIssueLink();
    if (unavailable) return ledgerIssueFailure(context);
    if (!issue) return unavailableIssueLink();
    const prs = await Promise.all(input.prNumbers.map(reader.getPullRequest));
    if (!await authorize()) return unavailableIssueLink();
    if (prs.some((pr) => pr.unavailable)) return ledgerIssueFailure(context);
    if (prs.some((pr) => !pr.value)) return unavailableIssueLink();
    const saved = await store.saveWorkOrderIssueLink(input, authorize);
    const current = await readSource();
    if (saved.denied || !sameIssueSource(current, input)) return unavailableIssueLink();
    if (saved.conflict) return ledgerIssueResponse(409, {
      code: 'LEDGER_ISSUE_CONFLICT', error: 'This work order already has a different Issue or the PR limit was exceeded.',
    });
    return ledgerIssueResponse(200, {
      repo, link: { issue, prNumbers: saved.link.prNumbers }, workOrder: ledgerIssueOrder(current, saved.link),
    });
  } catch (error) {
    return ledgerIssueFailure(context, error);
  }
}

async function handleLedgerIssueLookup(request, context) {
  if (!authenticateMemberRequest(request)) return ledgerIssueResponse(401, { code: 'UNAUTHORIZED', error: 'Unauthorized' });
  const params = new URL(request.url).searchParams;
  const ref = parseIssueRef(params.get('issue'));
  const requestedPage = Number(params.get('prPage') ?? 1);
  if (!ref || !Number.isSafeInteger(requestedPage) || requestedPage < 1) {
    return ledgerIssueResponse(400, { code: 'INVALID_LEDGER_ISSUE', error: 'Use owner/repo#number and a positive PR page.' });
  }
  try {
    const store = getStore();
    const readSource = await ledgerIssueAccess(request, store);
    if (!readSource) return unavailableIssueLink();
    const links = [];
    for await (const link of store.listWorkOrderIssueLinks(ref)) {
      if (link.issue.key === ref.key && sameIssueSource(await readSource(link.roomId, link.workOrderId), link)) links.push(link);
    }
    if (!links.length) return unavailableIssueLink();
    const reader = createGitHubIssueReader(ref.repo);
    const { issue, unavailable } = await reader.getIssue(ref);
    const readOrders = async () => {
      const current = await ledgerIssueAccess(request, store);
      const orders = [];
      if (!current) return orders;
      for (const link of links) {
        const source = await current(link.roomId, link.workOrderId);
        if (sameIssueSource(source, link)) orders.push(ledgerIssueOrder(source, link));
      }
      return orders;
    };
    let workOrders = await readOrders();
    if (!workOrders.length) return unavailableIssueLink();
    if (unavailable) return ledgerIssueFailure(context);
    if (!issue) return unavailableIssueLink();
    const pullPage = (orders) => {
      const numbers = [...new Set(orders.flatMap((order) => order.prNumbers))].sort((a, b) => a - b);
      const pages = Math.max(1, Math.ceil(numbers.length / MAX_EVIDENCE_PRS));
      const page = Math.min(requestedPage, pages);
      return { page, pages, total: numbers.length,
        numbers: numbers.slice((page - 1) * MAX_EVIDENCE_PRS, page * MAX_EVIDENCE_PRS) };
    };
    const evidence = await Promise.all(pullPage(workOrders).numbers.map(reader.pullRequestEvidence));
    workOrders = await readOrders();
    if (!workOrders.length) return unavailableIssueLink();
    const byNumber = new Map(evidence.map((pr) => [pr.number, pr]));
    const { numbers, ...pagination } = pullPage(workOrders);
    const pullRequests = numbers.map((number) => byNumber.get(number) || unknownPullRequest(number));
    return ledgerIssueResponse(200, { issue, workOrders, pullRequests, pullRequestPage: pagination });
  } catch (error) {
    return ledgerIssueFailure(context, error);
  }
}

async function broadcastHumanDecision(workOrder, context, memberIds, signal) {
  // Supersession evidence is member-scoped; shared broadcasts must not expose a hidden successor.
  const { bucket, autoArchivedReason, supersededByWorkOrderId, staleEligible, decisionAbandonEligible, decisionBrief, ...sharedOrder } = workOrder;
  const sessions = new Set([workOrder.roomId, workOrder.dispatchedBySuperMasterSessionId].filter(Boolean));
  const groups = [
    ...[...sessions].map((sessionId) => [sessionGroup(sessionId), sessionId]),
    ...[...new Set(memberIds)].map((memberId) => [memberGroup(memberId), workOrder.roomId]),
  ];
  let syncPending = false;
  for (const [group, sessionId] of groups) {
    if (signal?.aborted) return true;
    try {
      const sent = await sendToGroup({
        group,
        message: buildEnvelope(EVENT_TYPES.ROOM_WORK_ORDER, { workOrder: sharedOrder }, { sessionId }),
        ...(signal ? { fetchImpl: (url, options) => fetch(url, { ...options, signal }) } : {}),
      });
      if (sent?.sent !== true) {
        syncPending = true;
        (context?.warn || console.warn)('Human decision saved; realtime delivery unconfirmed', sent?.status || sent?.reason);
      }
    } catch (error) {
      syncPending = true;
      (context?.error || console.error)('Human decision saved; realtime broadcast failed', error);
    }
  }
  return syncPending;
}

function decisionRecipients(order, session, member, nodeMap) {
  return [...loadMembers(), member].filter((candidate) => (
    canMemberAccessSessionRecord(candidate, session, nodeMap) && canAccessWorkOrder(candidate, order, nodeMap)
  )).map((candidate) => candidate.memberId);
}

async function broadcastBulkResolutions(store, member, orders, context) {
  if (!orders.length) return false;
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      sendBulkResolutionNotifications(store, member, orders, context, controller.signal),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          context?.warn?.('Bulk resolution saved; realtime notification deadline exceeded');
          resolve(true);
        }, 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function sendBulkResolutionNotifications(store, member, orders, context, signal) {
  let nodeMap;
  try {
    const nodes = await store.listAgentNodes();
    if (signal.aborted) return true;
    nodeMap = new Map(nodes.map((node) => [node.agentId, node]));
  } catch (error) {
    context?.warn?.('Bulk resolution saved; realtime delivery unconfirmed', error);
    return true;
  }
  const sessionPromises = new Map();
  const getSessionCached = (roomId) => {
    if (!sessionPromises.has(roomId)) {
      sessionPromises.set(roomId, store.getSession(roomId));
    }
    return sessionPromises.get(roomId);
  };
  let syncPending = false;
  for (let index = 0; index < orders.length; index += 8) {
    if (signal.aborted) return true;
    const results = await Promise.all(orders.slice(index, index + 8).map(async ({ roomId, workOrderId }) => {
      try {
        const [session, order] = await Promise.all([
          getSessionCached(roomId), store.getWorkOrder(roomId, workOrderId),
        ]);
        if (signal.aborted) return true;
        const ledger = await resolveHumanWorkOrderLedger(store, member, session, nodeMap);
        if (!humanLedgerContainsOrder(ledger, order) || order.roomId !== roomId || !canAccessWorkOrder(member, order, nodeMap)) {
          context?.warn?.('Bulk resolution saved; work-order access changed before realtime delivery');
          return true;
        }
        return await broadcastHumanDecision(order, context, decisionRecipients(order, session, member, nodeMap), signal);
      } catch (error) {
        context?.warn?.('Bulk resolution saved; realtime delivery unconfirmed', error);
        return true;
      }
    }));
    syncPending ||= results.some(Boolean);
  }
  return syncPending;
}

async function contextualInboxOrder(store, member, nodeMap, session, latest) {
  const records = await loadInboxRecords(store, member, nodeMap);
  const order = normalizeContextualOrder(session, latest);
  const others = records.filter((record) => record.order.roomId !== order.roomId || record.order.workOrderId !== order.workOrderId);
  return createWorkOrderInboxProjector([...others.map((record) => record.order), order]).projectOne(order);
}

function bulkStateError(order, projection, scope) {
  if (isInternalWorkOrder(order) || hasLiveWork(order) || !TERMINAL_STATUSES.has(order.status)) {
    return { status: 409, code: 'WORK_ORDER_STILL_ACTIVE', error: 'Only stopped user work orders can be archived.' };
  }
  if (scope === 'stale' && (!projection?.staleEligible || hasHumanBoundary(order))) {
    return { status: 409, code: 'STALE_SCOPE_INELIGIBLE', error: 'This order requires review and cannot be archived as stale.' };
  }
  if (order.pendingHumanApproval || (scope === 'needs_decision' && order.pendingApproval)) {
    return { status: 409, code: 'APPROVAL_PENDING', error: 'Review the pending approval individually.' };
  }
  if (scope === 'needs_decision' && !projection?.decisionAbandonEligible && !order.humanResolvedAt) {
    return { status: 409, code: 'DECISION_NOT_REQUIRED', error: 'Only unresolved orders awaiting your decision can be abandoned.' };
  }
  return null;
}

function bulkReviewedState(order) {
  return crypto.createHash('sha256').update(JSON.stringify([
    order.updatedAt, order.status, order.verificationStatus, order.verificationRunId, order.headSha,
    order.verificationAttempts, order.humanDecisionVersion, order.nodes, order.targets, order.appends,
    order.escalationMeta, order.pendingHumanApproval, order.continuationOf, order.humanResolvedAt,
  ])).digest('hex');
}

async function handleSuperMasterWorkOrdersBulkResolve(request, context) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized', code: 'UNAUTHORIZED' } };
  let body;
  try { body = await request.json(); } catch {}
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some((key) => !['scope', 'workOrderIds', 'note', 'idempotencyKey'].includes(key))
    || typeof body.idempotencyKey !== 'string' || !/^[\w-]{8,128}$/.test(body.idempotencyKey)
    || !['stale', 'ids', 'needs_decision'].includes(body.scope)
    || (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 2000))
    || (body.scope === 'stale' && body.workOrderIds !== undefined)
    || (body.scope !== 'stale' && (!Array.isArray(body.workOrderIds) || body.workOrderIds.length < 1 || body.workOrderIds.length > 100
      || new Set(body.workOrderIds).size !== body.workOrderIds.length
      || body.workOrderIds.some((id) => typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id))))) {
    return { status: 400, jsonBody: { error: 'Provide an idempotencyKey (8..128 word characters or hyphens), scope=stale or scope=ids/needs_decision with 1..100 unique workOrderIds, and an optional note of at most 2000 characters.', code: 'INVALID_BULK_RESOLVE' } };
  }
  const workOrders = [], notifications = [];
  let resolvedCount = 0, alreadyResolvedCount = 0;
  let store, failure, remainingCount = 0, cleanupSummary = null;
  try {
    store = getStore();
    const nodeMap = new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
    const unavailableIds = new Set();
    const rawRecords = await loadInboxRecords(store, member, nodeMap, { unavailableIds });
    const projector = createWorkOrderInboxProjector(rawRecords.map(({ order }) => order));
    const projected = projector.projectAll();
    const records = rawRecords.map((record, index) => ({ ...record, projection: projected[index] }));
    const recordKey = ({ roomId, workOrderId }) => `${roomId}/${workOrderId}`;
    const byKey = new Map(records.map((record) => [recordKey(record.order), record]));
    const byId = new Map();
    for (const record of records) {
      const { workOrderId } = record.order;
      if (byId.has(workOrderId)) unavailableIds.add(workOrderId);
      byId.set(workOrderId, record);
    }
    const sessionCache = new Map(records.map(({ ownerSession }) => [ownerSession.sessionId, ownerSession]));
    if (body.scope === 'stale') {
      cleanupSummary = summarizeStaleCleanupCandidates(records.map(({ projection }) => projection), { batchLimit: 100 });
    }
    const fingerprint = JSON.stringify([body.scope, [...(body.workOrderIds || [])].sort(), (body.note || '').trim()]);
    let reservation = await store.getBulkResolveRequest(member.memberId, body.idempotencyKey);
    if (reservation && reservation.fingerprint !== fingerprint) {
      return { status: 409, jsonBody: { code: 'IDEMPOTENCY_CONFLICT', error: 'Use a new request key for a different archive request.' } };
    }
    const previousDecision = (order) => (order.humanDecisions || []).find((decision) => (
      decision.source === 'bulk_resolve' && decision.id === body.idempotencyKey && decision.memberId === member.memberId
    ));
    const replay = records.filter(({ order }) => previousDecision(order));
    if (replay.some(({ order }) => previousDecision(order).fingerprint !== fingerprint)) {
      return { status: 409, jsonBody: { code: 'IDEMPOTENCY_CONFLICT', error: 'Use a new request key for a different archive request.' } };
    }
    let selected;
    const reservedNoops = reservation?.selection.filter((entry) => entry.alreadyResolved
      && !replay.some(({ order }) => order.roomId === entry.roomId && order.workOrderId === entry.workOrderId)).length || 0;
    if (replay.length && body.scope !== 'stale' && replay.length + reservedNoops !== body.workOrderIds.length) {
      return { status: 409, jsonBody: {
        code: 'BULK_RESOLVE_INCOMPLETE', error: 'The previous batch only partially completed. Refresh and explicitly confirm the remaining records with a new request key.',
        alreadyResolvedCount: replay.length + reservedNoops, remainingCount: body.workOrderIds.length - replay.length - reservedNoops, refreshRequired: true,
      } };
    }
    if (reservation) {
      selected = [];
    } else if (replay.length) {
      selected = replay;
      if (body.scope === 'stale') remainingCount = records.filter(({ projection }) => projection.staleEligible && !projection.humanResolvedAt).length;
    }
    else if (body.scope === 'stale') {
      const eligible = records.filter(({ projection }) => projection.staleEligible && !projection.humanResolvedAt);
      selected = eligible.slice(0, 100);
      remainingCount = eligible.length - selected.length;
    }
    else {
      selected = [];
      for (const id of body.workOrderIds) {
        const record = byId.get(id);
        if (!record || unavailableIds.has(id)) {
          const denied = unavailableIds.has(id);
          return { status: denied ? 403 : 404, jsonBody: { code: denied ? 'FORBIDDEN' : 'NOT_FOUND', error: 'A requested work order is unavailable.' } };
        }
        selected.push(record);
      }
    }
    if (selected.length > 100) return { status: 400, jsonBody: { code: 'BULK_LIMIT_EXCEEDED', error: 'Select at most 100 records by id.' } };
    // Validate the entire request before the first write.
    for (const { order, projection } of selected) {
      const error = previousDecision(order) ? null : bulkStateError(order, projection, body.scope);
      if (error) return { status: error.status, jsonBody: error };
    }
    if (!reservation) {
      reservation = await store.reserveBulkResolveRequest(member.memberId, body.idempotencyKey, {
        fingerprint,
        selection: selected.map(({ order }) => ({
          roomId: order.roomId, workOrderId: order.workOrderId,
          reviewedState: bulkReviewedState(order), alreadyResolved: !!order.humanResolvedAt,
        })),
      });
    }
    if (reservation.fingerprint !== fingerprint) {
      return { status: 409, jsonBody: { code: 'IDEMPOTENCY_CONFLICT', error: 'Use a new request key for a different archive request.' } };
    }
    selected = [];
    for (const entry of reservation.selection) {
      const record = byKey.get(recordKey(entry));
      if (!record) return { status: 403, jsonBody: { code: 'FORBIDDEN', error: 'A previously selected work order is no longer accessible.', refreshRequired: true } };
      selected.push({ ...record, reserved: entry });
    }
    if (body.scope !== 'ids') {
      const reservedKeys = new Set(reservation.selection.map(recordKey));
      remainingCount = records.filter(({ projection }) => !projection.humanResolvedAt && !reservedKeys.has(recordKey(projection))
        && (body.scope === 'stale' ? projection.staleEligible : projection.decisionAbandonEligible)).length;
    }
    for (const { ownerSession, order: reviewed, reserved } of selected) {
      const claim = await store.mutateWorkOrder(reviewed.roomId, reviewed.workOrderId, async (latest) => {
        const session = (!reviewed.projectId && sessionCache.get(reviewed.roomId)) || await store.getSession(reviewed.roomId);
        if (session && !reviewed.projectId) sessionCache.set(reviewed.roomId, session);
        const currentNodes = reviewed.projectId ? new Map((await store.listAgentNodes()).map((node) => [node.agentId, node])) : nodeMap;
        const ledger = await resolveHumanWorkOrderLedger(store, member, session, currentNodes);
        if (!humanLedgerContainsOrder(ledger, latest) || latest.roomId !== reviewed.roomId
          || !canAccessWorkOrder(member, latest, currentNodes)) {
          return { abort: true, result: { error: { status: 403, code: 'FORBIDDEN', error: 'Work-order access changed.' } } };
        }
        const previous = previousDecision(latest);
        if (previous) {
          if (previous.fingerprint !== fingerprint) return { abort: true, result: { error: { status: 409, code: 'IDEMPOTENCY_CONFLICT', error: 'Use a new request key for a different archive request.' } } };
          return { abort: true, result: { alreadyResolved: true } };
        }
        if (reserved.alreadyResolved) return { abort: true, result: { alreadyResolved: true } };
        const projection = body.scope !== 'ids' ? projector.projectOne(normalizeContextualOrder(session, latest)) : null;
        const stateError = bulkStateError(latest, projection, body.scope);
        if (stateError) return { abort: true, result: { error: stateError } };
        if (latest.humanResolvedAt) return { abort: true, result: { alreadyResolved: true } };
        if (bulkReviewedState(latest) !== reserved.reviewedState) {
          return { abort: true, result: { error: { status: 409, code: 'STALE_HUMAN_DECISION', error: 'A selected work order changed. Refresh before archiving.' } } };
        }
        const now = new Date().toISOString();
        const decision = {
          id: body.idempotencyKey, fingerprint, action: 'resolve', status: 'applied',
          memberId: member.memberId, at: now, note: (body.note || '').trim(), source: 'bulk_resolve', scope: body.scope,
          headSha: latest.headSha || '', verificationRunId: latest.verificationRunId || '', deliveryStatus: latest.status,
          reviewedUpdatedAt: latest.updatedAt, reviewedDecisionVersion: latest.humanDecisionVersion || 0,
          reviewedFailureAt: Number.isFinite(failureReferenceTime(latest)) ? new Date(failureReferenceTime(latest)).toISOString() : '',
        };
        return { patch: {
          humanResolvedAt: now, resolutionNote: decision.note, verificationAlertPending: false,
          humanDecisionVersion: (latest.humanDecisionVersion || 0) + 1,
          humanDecisions: [...(latest.humanDecisions || []), decision],
        }, result: { resolved: true } };
      });
      if (!claim.workOrder || claim.result?.error) {
        failure = claim.result?.error || { status: 409, code: 'STALE_HUMAN_DECISION', error: 'A selected work order disappeared.' };
        break;
      }
      if (claim.result?.alreadyResolved) alreadyResolvedCount++;
      else resolvedCount++;
      notifications.push({ roomId: reviewed.roomId, workOrderId: reviewed.workOrderId });
      const projection = projector.projectOne(normalizeContextualOrder(ownerSession, claim.workOrder));
      const order = { ...claim.workOrder, ...workOrderInboxState(claim.workOrder, Date.now(), projection) };
      workOrders.push(order);
    }
  } catch (error) {
    context?.error?.('Bulk human resolution unavailable', error);
    failure = { code: 'BULK_RESOLVE_UNAVAILABLE', error: 'Refresh and retry the archive request.' };
  }
  // Keep CAS writes fail-fast and ordered; fan out only after the write phase, including partial batches.
  const syncPending = await broadcastBulkResolutions(store, member, notifications, context);
  if (failure) {
    return { status: failure.status || 503, jsonBody: { ...failure, workOrders, resolvedCount, alreadyResolvedCount, syncPending, refreshRequired: true } };
  }
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      workOrders,
      resolvedCount,
      alreadyResolvedCount,
      syncPending,
      remainingCount,
      ...(cleanupSummary ? {
        batchLimit: cleanupSummary.batchLimit,
        eligibleCount: Math.max(cleanupSummary.eligibleCount, resolvedCount + alreadyResolvedCount + remainingCount),
        excludedSummary: cleanupSummary.excludedSummary,
      } : {}),
    },
  };
}

async function handleSuperMasterWorkOrderDecision(request, context) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized', code: 'UNAUTHORIZED' } };
  let body;
  try { body = await request.json(); } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.', code: 'INVALID_HUMAN_DECISION' } };
  }
  const invalid = validateHumanDecision(body);
  if (invalid) return { status: invalid.status, jsonBody: invalid };
  const workOrderId = request.params?.workOrderId;
  if (typeof workOrderId !== 'string' || !/^[\w-]{1,64}$/.test(workOrderId)) {
    return { status: 400, jsonBody: { error: 'Invalid workOrderId.', code: 'INVALID_HUMAN_DECISION' } };
  }
  try {
    const store = getStore();
    const [session, nodes] = await Promise.all([store.getSession(body.roomId), store.listAgentNodes()]);
    const nodeMap = new Map(nodes.map((node) => [node.agentId, node]));
    if (!await resolveHumanWorkOrderLedger(store, member, session, nodeMap)) {
      return { status: 403, jsonBody: { error: 'Forbidden', code: 'FORBIDDEN' } };
    }
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([
      body.action, (body.note || '').trim(), body.approvedHeadSha || '', body.expectedUpdatedAt, body.expectedDecisionVersion,
    ])).digest('hex');
    const now = new Date().toISOString();
    const claim = await store.mutateWorkOrder(body.roomId, workOrderId, async (latest) => {
      if (latest.roomId !== body.roomId) return { abort: true, result: { error: { status: 403, code: 'FORBIDDEN', error: 'Forbidden' } } };
      const currentSession = await store.getSession(body.roomId);
      const currentNodes = new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
      const ledger = await resolveHumanWorkOrderLedger(store, member, currentSession, currentNodes);
      if (!humanLedgerContainsOrder(ledger, latest)
        || !canAccessWorkOrder(member, latest, currentNodes)) {
        return { abort: true, result: { error: { status: 403, code: 'FORBIDDEN', error: 'Work-order execution node access is required.' } } };
      }
      const previous = (latest.humanDecisions || []).find((entry) => entry.id === body.idempotencyKey);
      if (previous) {
        return { abort: true, result: previous.memberId !== member.memberId || previous.fingerprint !== fingerprint
          ? { error: { status: 409, code: 'IDEMPOTENCY_CONFLICT', error: 'This idempotency key was already used for a different decision.' } }
          : { decision: previous, deduplicated: true } };
      }
      const projection = await contextualInboxOrder(store, member, currentNodes, currentSession, latest);
      const stateError = humanDecisionStateError(latest, body, projection);
      if (stateError) return { abort: true, result: { error: stateError } };
      let adoApprovalPatch = {};
      if (body.action === 'approve' && isUnifiedPremergeOrder(latest)
        && latest.mergeState?.status === 'awaiting_l3_approval') {
        const explicitApprovedSha = normalizeFullSha(body.approvedHeadSha || '');
        const latestHeadSha = normalizeFullSha(latest.headSha || '');
        if (!explicitApprovedSha) {
          return {
            abort: true,
            result: {
              error: {
                status: 409,
                code: 'APPROVAL_HEAD_REQUIRED',
                error: 'L3 unified pre-merge approval requires explicit full 40-character approvedHeadSha.',
              },
            },
          };
        }
        if (!latestHeadSha || explicitApprovedSha !== latestHeadSha) {
          return {
            abort: true,
            result: {
              error: {
                status: 409,
                code: 'APPROVAL_HEAD_MISMATCH',
                error: 'The approved HEAD no longer matches the delivery HEAD.',
              },
            },
          };
        }
        if (latest.mergeState.provider === 'ado' || workOrderGitProvider(latest).provider === 'ado') {
          const pr = verifiedPremergePr(latest);
          const merge = latest.mergeState;
          if (pr?.provider !== 'ado' || merge.provider !== 'ado' || merge.reviewerVerified !== true || merge.repo !== pr.repo
            || merge.prNumber !== pr.prNumber || merge.prUrl !== pr.prUrl || merge.headSha !== explicitApprovedSha
            || merge.reviewedHeadSha !== explicitApprovedSha) {
            return { abort: true, result: { error: {
              status: 409, code: 'ADO_APPROVAL_BINDING_MISMATCH', error: 'The verified ADO PR or reviewed head no longer matches this decision.',
            } } };
          }
          adoApprovalPatch = {
            verificationStatus: 'verified',
            verificationAlertPending: false,
            acceptedDelivery: verifiedDelivery({ ...latest, verificationStatus: 'verified' }),
            mergeState: { ...merge, status: 'awaiting_ado_completion', approvedHeadSha: explicitApprovedSha, updatedAt: now },
          };
        }
      }
      const decision = {
        id: body.idempotencyKey, fingerprint, action: body.action, note: (body.note || '').trim(),
        memberId: member.memberId, at: now, headSha: latest.headSha || '',
        reviewedUpdatedAt: body.expectedUpdatedAt, reviewedDecisionVersion: body.expectedDecisionVersion,
        reviewedFailureAt: Number.isFinite(failureReferenceTime(latest)) ? new Date(failureReferenceTime(latest)).toISOString() : '',
        verificationRunId: latest.verificationRunId || '', deliveryStatus: latest.status,
        status: body.action === 'reject_rework' ? 'pending' : 'applied',
      };
      const fields = body.action === 'ack' ? { humanAckAt: now, humanAckNote: decision.note }
        : body.action === 'resolve' ? { humanResolvedAt: now, resolutionNote: decision.note, verificationAlertPending: false }
          : body.action === 'approve' ? {
            humanApprovedAt: now, approvalNote: decision.note, approvedHeadSha: latest.headSha || '',
            pendingHumanApproval: false, pendingApproval: false,
          } : {};
      if (ledger.project && !humanLedgerContainsOrder(
        await resolveHumanWorkOrderLedger(store, member, await store.getSession(body.roomId), currentNodes), latest,
      )) return { abort: true, result: { error: { status: 403, code: 'FORBIDDEN', error: 'Project work-order access changed.' } } };
      return { patch: {
        ...fields, ...adoApprovalPatch, humanDecisionVersion: (latest.humanDecisionVersion || 0) + 1,
        humanDecisions: [...(latest.humanDecisions || []), decision],
      }, result: { decision, completedAdoApproval: Boolean(adoApprovalPatch.mergeState) } };
    });
    if (!claim.workOrder) return { status: 404, jsonBody: { error: 'Work order not found.', code: 'NOT_FOUND' } };
    if (claim.result?.error) return { status: claim.result.error.status, jsonBody: claim.result.error };
    let order = claim.workOrder;
    let decision = claim.result.decision;
    if (decision.status === 'pending') {
      // Reuse the durable append path and its frozen execution mode, ACL and risk gates.
      const { appendHumanDecisionRework } = require('./sessions');
      const rework = await appendHumanDecisionRework(request, order, decision, member, store);
      const error = rework.status >= 400 ? {
        status: rework.status, code: rework.jsonBody.code || 'REWORK_NOT_STARTED',
        error: rework.jsonBody.error,
        continuation: {
          required: true, roomId: body.roomId, workOrderId,
          nextAction: 'create_continuation', reason: rework.jsonBody.reason || rework.jsonBody.code,
          note: decision.note,
          continuationOf: { roomId: body.roomId, workOrderId },
          promptPrefix: `continuationOf: ${body.roomId}/${workOrderId}`,
        },
      } : null;
      const finished = await store.mutateWorkOrder(body.roomId, workOrderId, (latest) => ({
        patch: { humanDecisions: (latest.humanDecisions || []).map((entry) => entry.id === decision.id
          ? { ...entry, status: error ? 'failed' : 'applied', ...(error ? { error } : {}) } : entry) },
      }));
      order = finished.workOrder;
      decision = order.humanDecisions.find((entry) => entry.id === decision.id);
    }
    let mergeDispatch = null;
    if (claim.result.completedAdoApproval) {
      const { routeVerifiedFollowup } = require('./workOrders');
      order = await routeVerifiedFollowup(store, order);
    }
    if (body.action === 'approve' && !claim.result.deduplicated && isUnifiedPremergeOrder(order)
      && order.mergeState?.status === 'awaiting_l3_approval'
      && order.mergeState?.reviewerVerified === true
      && normalizeFullSha(body.approvedHeadSha)
      && normalizeFullSha(body.approvedHeadSha) === normalizeFullSha(order.headSha)
      && normalizeFullSha(order.approvedHeadSha)
      && normalizeFullSha(order.approvedHeadSha) === normalizeFullSha(order.headSha)
      && normalizeFullSha(order.mergeState.reviewedHeadSha) === normalizeFullSha(order.headSha)) {
      mergeDispatch = await dispatchHostPrMerge({
        store,
        workOrder: order,
        nodeMap,
        member,
        sendToUser,
      });
      if (mergeDispatch?.workOrder) order = mergeDispatch.workOrder;
    }
    const projection = await contextualInboxOrder(store, member, nodeMap, session, order);
    order = { ...order, ...workOrderInboxState(order, Date.now(), projection) };
    const recipients = decisionRecipients(order, session, member, nodeMap);
    const syncPending = await broadcastHumanDecision(order, context, recipients);
    return {
      status: decision.error?.status || 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        ...(decision.error || {}), workOrder: order,
        decision, deduplicated: claim.result.deduplicated === true, syncPending,
        ...(mergeDispatch ? { mergeDispatch: { dispatched: mergeDispatch.dispatched === true, reason: mergeDispatch.reason || '', requestId: mergeDispatch.requestId || '', hostId: mergeDispatch.hostId || '' } } : {}),
      },
    };
  } catch (error) {
    (context?.error || console.error)('Human decision failed; retry with the same idempotency key', error);
    return { status: 503, jsonBody: {
      error: 'Decision could not finish. Refresh, then retry with the same idempotency key.',
      code: 'HUMAN_DECISION_UNAVAILABLE', retryWithSameKey: true,
    } };
  }
}

async function handleSuperMasterPullRequests(request) {
  const respond = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });
  const store = getStore();
  const auth = await resolveSuperMasterCaller(request, store, { requireSourceMessage: true, allowProjectCoordinator: true });
  if (!auth.ok) return respond(auth.status, { ok: false, ...callerErrorBody(auth) });
  if ([VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(auth.superMasterSession.sessionRole)) {
    return respond(403, { ok: false, status: 'forbidden', error: 'The PR snapshot is limited to the main Super Master session.' });
  }

  const params = new URL(request.url || 'http://localhost/', 'http://localhost').searchParams;
  const repo = normalizeRepo(params.get('repo'));
  if (auth.project && !projectRepos(auth.project).includes(repo)) return respond(403, projectScopeDenied('repo_out_of_scope').jsonBody);
  const state = params.get('state') ?? 'open';
  const limit = params.get('limit') ?? '20';
  const includeChecks = params.get('includeChecks') ?? 'true';
  if (!repo || !['open', 'closed', 'all'].includes(state) || !/^[1-9]\d*$/.test(limit)
    || !Number.isSafeInteger(Number(limit)) || !['true', 'false'].includes(includeChecks)) {
    return respond(400, { ok: false, status: 'invalid_request', error: 'Expected a GitHub owner/repo, a valid PR state, a positive integer limit, and a boolean includeChecks.' });
  }

  const { hbMap, nodeMap } = await loadHostAndNodeMaps(store);
  const onlineSince = Date.now() - ONLINE_TTL_MS;
  const callerHostId = auth.superMasterSession.hostId;
  if (!canAccessAvailableHost(auth.member, callerHostId, nodeMap.get(callerHostId), hbMap.get(callerHostId))) {
    return respond(403, auth.project ? PROJECT_COORDINATOR_SCOPE_DENIED : { ok: false, status: 'forbidden', error: CALLER_HOST_FORBIDDEN.error });
  }
  const accessible = [...hbMap.values()].some((hb) => {
    const node = nodeMap.get(hb.hostId);
    return (node || Date.parse(hb.lastSeenAt) >= onlineSince)
      && canAccessAvailableHost(auth.member, hb.hostId, node, hb)
      && filterWorkspaceTreeForMember(hb.workspaceTree, auth.member, node).some((ws) => ws?.workspaceId
        && typeof ws.path === 'string' && ws.path.trim()
        && ['github.com', 'ssh.github.com'].includes(ws.git?.remoteHost)
        && normalizeRepo(ws.git.repo) === repo);
  });
  if (!accessible) {
    return respond(403, auth.project ? PROJECT_COORDINATOR_SCOPE_DENIED
      : { ok: false, status: 'forbidden', error: 'This repository is not registered in an accessible GitHub workspace.' });
  }

  const snapshot = await createGitHubIssueReader(repo).listPullRequests({
    state, limit: Number(limit), includeChecks: includeChecks === 'true',
  });
  return respond(snapshot.ok ? 200 : snapshot.status === 'not_found' ? 404 : 503, snapshot);
}

async function handleSuperMasterGithubAuth(request) {
  const respond = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });
  const store = getStore();
  const auth = await resolveSuperMasterCaller(request, store, { requireSourceMessage: true, allowProjectCoordinator: true });
  if (!auth.ok) return respond(auth.status, { ok: false, ...callerErrorBody(auth) });
  if (auth.member.role !== ROLES.OWNER) {
    return respond(403, { ok: false, status: 'forbidden', error: 'GitHub Auth diagnostics are limited to owners.' });
  }
  if ([VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(auth.superMasterSession.sessionRole)) {
    return respond(403, { ok: false, status: 'forbidden', error: 'GitHub Auth diagnostics are limited to the main Super Master session.' });
  }

  const params = new URL(request.url || 'http://localhost/', 'http://localhost').searchParams;
  const hostId = params.get('hostId');
  const profileId = params.get('profileId');
  const includeEvents = params.get('includeEvents') ?? 'true';
  if ((hostId !== null && (!hostId || sanitizeId(hostId) !== hostId || ['.', '..'].includes(hostId)))
    || (profileId !== null && !isValidProfileId(profileId))
    || !['true', 'false'].includes(includeEvents)
    || ['hostId', 'profileId', 'includeEvents'].some((key) => params.getAll(key).length > 1)) {
    return respond(400, { ok: false, status: 'invalid_request', error: 'Expected valid hostId and profileId filters and a boolean includeEvents.' });
  }

  const { hbMap, nodeMap } = await loadHostAndNodeMaps(store);
  const available = (id) => canAccessAvailableHost(auth.member, id, nodeMap.get(id), hbMap.get(id));
  if (!available(auth.superMasterSession.hostId)) {
    return respond(403, auth.project ? PROJECT_COORDINATOR_SCOPE_DENIED : { ok: false, status: 'forbidden', error: CALLER_HOST_FORBIDDEN.error });
  }
  if (hostId && !available(hostId)) {
    return respond(403, auth.project ? PROJECT_COORDINATOR_SCOPE_DENIED
      : { ok: false, status: 'forbidden', error: 'The requested host is not accessible.' });
  }

  const githubConfig = auth.project ? await loadGithubReadinessBindings(store, auth.member) : null;
  const githubRepos = auth.project ? projectRepos(auth.project).filter((value) => normalizeRepo(value)) : [];
  const onlineSince = Date.now() - ONLINE_TTL_MS;
  const hosts = [];
  for (const id of hostId ? [hostId] : [...new Set([...nodeMap.keys(), ...hbMap.keys()])].sort()) {
    if (!available(id)) continue;
    const node = nodeMap.get(id), hb = hbMap.get(id);
    const githubAuth = sanitizeGithubAuth(hb?.githubAuth, { includeEvents: includeEvents === 'true', includeOAuth: !auth.project });
    if (auth.project) {
      const workspaceTree = filterWorkspaceTreeForMember(hb?.workspaceTree || [], auth.member, node);
      const workspaces = githubRepos.flatMap((repo) => matchingProjectWorkspaces({ workspaceTree }, repo));
      if (!workspaces.length) continue;
      const profileIds = new Set(workspaces.map(({ git }) =>
        resolveGithubBindingForRepo(githubConfig, git.repo, hb?.githubAuth)?.profileId || git.githubProfileId || 'default'));
      if (githubAuth) githubAuth.profiles = githubAuth.profiles.filter((entry) => profileIds.has(entry.profileId));
    }
    if (profileId) {
      const profile = githubAuth?.profiles.find((entry) => entry.profileId === profileId);
      if (!profile) continue;
      githubAuth.profiles = [profile];
    }
    const machineGroupId = opaqueMachineGroupId(hb?.machineGroupId);
    hosts.push({
      hostId: id, displayName: display(node?.displayName || hb?.displayName || id, 80) || id,
      online: Date.parse(hb?.lastSeenAt) >= onlineSince,
      ...(machineGroupId ? { machineGroupId } : {}),
      githubAuth,
    });
  }

  if (auth.project && (hostId || profileId) && !hosts.length) return respond(403, PROJECT_COORDINATOR_SCOPE_DENIED);
  const body = { ok: true, hosts };
  if (isWithinSuperMasterToolBudget(body)) return respond(200, body);
  const profilesWithEvents = hosts.flatMap((host) => host.githubAuth?.profiles.filter((profile) => profile.recentEvents) || []);
  if (profilesWithEvents.length) {
    body.recentEventsTruncated = true;
    body.recentEventsTotalCount = profilesWithEvents.reduce((total, profile) => total + profile.recentEvents.length, 0);
    for (const limit of [5, 2, 1, 0]) {
      for (const profile of profilesWithEvents) {
        if (limit) profile.recentEvents = profile.recentEvents.slice(-limit);
        else delete profile.recentEvents;
      }
      if (isWithinSuperMasterToolBudget(body)) return respond(200, body);
    }
  }
  return respond(413, { ok: false, code: 'GITHUB_AUTH_BUDGET_EXCEEDED', error: 'GitHub Auth summaries exceed the tool budget. Filter by hostId or profileId.' });
}

async function handleLeadTriageDirectory(store, { member, superMasterSession, triageOrder }) {
  const { hbMap, nodeMap } = await loadHostAndNodeMaps(store);
  const { hostId } = superMasterSession;
  if (!canAccessAvailableHost(member, hostId, nodeMap.get(hostId), hbMap.get(hostId))
    || !await canAccessLeadTriage(store, member, superMasterSession, triageOrder, nodeMap)) {
    return { status: 403, jsonBody: { code: TRIAGE_DIRECTORY_DENIED.code, error: TRIAGE_DIRECTORY_DENIED.error } };
  }
  const githubConfig = await loadGithubReadinessBindings(store, member);
  const now = Date.now();
  const projectScoped = triageOrder.projectId ? await resolveProjectOrderCoordinator(store, triageOrder) : null;
  if (triageOrder.projectId && !projectScoped) {
    return { status: 403, jsonBody: { code: TRIAGE_DIRECTORY_DENIED.code, error: TRIAGE_DIRECTORY_DENIED.error } };
  }
  const projectRepoInput = triageOrder.configSnapshot?.projectRepo ?? triageOrder.projectRepo;
  const projectName = typeof projectRepoInput === 'string' ? projectRepoInput : projectRepoInput?.repo;
  const repo = projectScoped
    ? normalizeProjectRepo(projectName)
    : (typeof projectName === 'string' ? projectName.toLowerCase() : '');
  if (projectScoped && (!repo || !projectRepos(projectScoped.project).includes(repo))) {
    return { status: 403, jsonBody: { code: TRIAGE_DIRECTORY_DENIED.code, error: TRIAGE_DIRECTORY_DENIED.error } };
  }
  if (!projectScoped && projectRepoInput && !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    return { status: 403, jsonBody: { code: TRIAGE_DIRECTORY_DENIED.code, error: TRIAGE_DIRECTORY_DENIED.error } };
  }
  const agents = [];
  for (const [id, heartbeat] of hbMap) {
    const node = nodeMap.get(id);
    if (!canAccessAvailableHost(member, id, node, heartbeat)
      || ['offline', 'failed', 'unhealthy'].includes(heartbeat.status)
      || ['failed', 'unhealthy'].includes(heartbeat.health)) continue;
    const host = mergeAgentWithHeartbeat(node, heartbeat, now, member, githubConfig,
      projectScoped ? { preserveReportedGitCapabilities: true } : undefined);
    if (!host.online || host.draining || host.copilotAuthStatus === 'signed_out') continue;
    const workspaces = projectScoped
      ? matchingProjectWorkspaces(host, repo).map((ws) => ({
        workspaceId: ws.workspaceId,
        git: { repo, pushHealth: ws.git.pushHealth, canGitPush: ws.git.canGitPush, canCreatePr: ws.git.canCreatePr },
      }))
      : host.workspaceTree.filter((ws) => /^[\w.-]+\/[\w.-]+$/.test(ws.git?.repo || '')
        && (!repo || ws.git.repo.toLowerCase() === repo)).map((ws) => ({
        ...(repo ? { workspaceId: ws.workspaceId } : {}),
        git: { repo: ws.git.repo, pushHealth: ws.git.pushHealth, canGitPush: ws.git.canGitPush, canCreatePr: ws.git.canCreatePr },
      }));
    if (repo && !workspaces.length) continue;
    const { toolchains, probes, canCreatePr } = host.controlPlane || {};
    agents.push({
      hostId: id, adapterType: host.adapterType, online: true, busy: host.busy,
      controlPlane: { toolchains, probes: probes && {
        spawnPipe: probes.spawnPipe && { ok: probes.spawnPipe.ok },
        githubApi: probes.githubApi && { ok: probes.githubApi.ok },
      }, canCreatePr: canCreatePr === true },
      workspaces,
    });
  }
  const jsonBody = { scope: 'lead_triage', agents, activeWorkOrders: [{
    roomId: triageOrder.roomId, workOrderId: triageOrder.workOrderId, projectRepo: repo || null,
    status: triageOrder.status, verificationStatus: triageOrder.verificationStatus,
  }] };
  if (!isWithinSuperMasterToolBudget(jsonBody)) {
    return { status: 413, jsonBody: { code: 'DIRECTORY_TOO_LARGE', error: 'Scoped routing metadata exceeds the directory tool budget.' } };
  }
  return { status: 200, headers: { 'Cache-Control': 'no-store' }, jsonBody };
}

function directoryQueueOrderProtected(order) {
  const live = (item) => ['running', 'retrying', 'verifying', 'pending_verification', 'needs_human_decision'].includes(item?.status);
  return PENDING_WORK_ORDER_VERIFICATIONS.has(order.verificationStatus) || order.verificationStatus === 'needs_human_decision'
    || order.verificationReworkPending || order.pendingApproval || hasHumanBoundary(order)
    || order.humanDecisions?.some((decision) => decision.status === 'pending')
    || hasActiveDeliveryAppend(order) || Object.values(order.nodes || {}).some(live) || order.targets?.some(live);
}

async function handleSuperMasterDirectory(request) {
  const store = getStore();
  const auth = await resolveSuperMasterCaller(request, store, { allowVerifier: true, allowLeadTriageDirectory: true });
  if (!auth.ok) {
    return { status: auth.status, jsonBody: { error: auth.error, code: auth.code } };
  }
  if (auth.triageOrder) return handleLeadTriageDirectory(store, auth);
  const member = auth.member;
  const [{ hbMap, nodeMap }, allSessions, githubConfig, factoryHeartbeat] = await Promise.all([
    loadHostAndNodeMaps(store),
    store.listSessionsForMember(member.memberId, member.role === 'owner'),
    loadGithubReadinessBindings(store, member),
    readFactoryMetamonitorHeartbeat({ store, nowMs: Date.now() }),
  ]);
  const callerHostId = auth.superMasterSession?.hostId;
  if (auth.superMasterSession && !canAccessAvailableHost(member, callerHostId, nodeMap.get(callerHostId), hbMap.get(callerHostId))) {
    return { status: 403, jsonBody: { code: CALLER_HOST_FORBIDDEN.code, error: CALLER_HOST_FORBIDDEN.error } };
  }
  // A heartbeat committed during the reads can be newer than the request.
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const readonlyFailures = await loadReadonlyCapabilityFailures(store, member.memberId, allSessions);

  // 1. Agent capability cards (strictly ACL-filtered)
  const allHostIds = Array.from(new Set([...nodeMap.keys(), ...hbMap.keys()]));
  const agents = [];
  const copilotAuthByHost = new Map();
  const scheduledTasks = [];
  for (const id of allHostIds) {
    const node = nodeMap.get(id) || null;
    if (!canMemberAccessAgentNode(member, id, node)) continue;
    const heartbeat = hbMap.get(id) || null;
    const merged = mergeAgentWithHeartbeat(node, heartbeat, now, member, githubConfig);
    if (merged.copilotAuthStatus) copilotAuthByHost.set(id, {
      copilotAuthStatus: merged.copilotAuthStatus, authDegraded: merged.authDegraded,
    });
    const azureAuth = heartbeat?.azureAuth;
    const authenticatedProfiles = Array.isArray(azureAuth?.profiles)
      ? azureAuth.profiles.filter((profile) => profile?.status === 'authenticated').length : 0;
    const az = azureAuth?.cliAvailable !== true ? null
      : authenticatedProfiles > 0 ? `auth:${authenticatedProfiles}` : 'installed';
    const workspaces = (Array.isArray(merged.workspaceTree) ? merged.workspaceTree : []).map((ws) => ({
      workspaceId: ws.workspaceId,
      title: ws.title,
      path: ws.path,
      ...(ws.git ? { git: ws.git } : {}),
    }));
    agents.push({
      hostId: merged.hostId,
      displayName: merged.displayName,
      adapterType: merged.adapterType,
      ...resolveReadonlyCapability(merged, readonlyFailures.get(id)),
      online: merged.online,
      busy: merged.busy,
      activeTurnsCount: merged.activeTurnsCount,
      queuedTurnsCount: merged.queuedTurnsCount,
      ...(merged.machineGroupId ? { machineGroupId: merged.machineGroupId } : {}),
      loadSummary: merged.loadSummary,
      resourcePressure: merged.resourcePressure,
      lastSeenAt: merged.lastSeenAt,
      version: merged.version,
      recommendedVersion: merged.recommendedVersion,
      updateAvailable: merged.updateAvailable,
      updateAvailableSince: merged.updateAvailableSince,
      updateLagHours: merged.updateLagHours,
      updateStale: merged.updateStale,
      roles: merged.roles,
      mutedDefects: merged.mutedDefects,
      controlPlane: {
        autoUpdateCapable: ['copilot-cli', 'dsh'].includes(merged.adapterType),
        canDispatchSelfHeal: Boolean(merged.online),
        runningVersion: String(merged.version || '').slice(0, 40),
        recommendedVersion: String(merged.recommendedVersion || '').slice(0, 40),
        updateAvailable: Boolean(merged.updateAvailable),
        ghPrOwners: merged.controlPlane?.ghPrOwners || [],
        canCreatePr: merged.controlPlane?.canCreatePr === true,
        ...merged.controlPlane,
          toolchains: { ...merged.controlPlane?.toolchains, az },
      },
      ...(member.role === 'owner' && merged.azureAuth ? { azureAuth: azureDirectorySummary(merged.azureAuth) } : {}),
      ...(member.role === 'owner' && merged.githubAuth ? { githubAuth: githubDirectorySummary(merged.githubAuth) } : {}),
      workspaces,
      mcpServers: merged.mcpServers || [],
      models: Array.isArray(merged.models)
        ? merged.models.slice(0, 20).map((m) => (typeof m === 'string' ? m : (m && (m.id || m.name)) || '')).filter(Boolean)
        : [],
    });

    if (Array.isArray(merged.scheduledTasks)) {
      for (const task of merged.scheduledTasks) {
        const lastSuccessMs = Date.parse(task.lastSuccessAt || '') || 0;
        const freshMinutes = lastSuccessMs > 0 ? Math.max(0, Math.round((now - lastSuccessMs) / 60000)) : null;
        scheduledTasks.push({
          taskId: task.taskId,
          title: task.title,
          schedule: task.schedule || '',
          hostId: merged.hostId,
          hostDisplayName: merged.displayName,
          status: task.status || (lastSuccessMs > 0 ? 'ok' : 'unknown'),
          ...(task.sessionId ? { sessionId: task.sessionId } : {}),
          ...(task.artifactId ? { artifactId: task.artifactId } : {}),
          lastSuccessAt: task.lastSuccessAt || null,
          freshMinutes,
          summary: task.summary || '',
        });
      }
    }
  }

  // 2. Accessible Groups & 3. Work Orders + Referenceable Session metadata (NEVER private message bodies)
  const { accessibleSessions, workOrdersByOwner } = await loadAccessibleWorkOrders(store, member, nodeMap, allSessions);
  const visibleRecords = await loadInboxRecords(store, member, nodeMap, { sources: workOrdersByOwner });
  const projector = createWorkOrderInboxProjector(visibleRecords.map(({ order }) => order), { includeBrief: false });
  const groups = [];
  const activeWorkOrders = [];
  const referenceableSessions = [];
  const queuePriorities = new Map();
  const searchParams = new URL(request.url || 'http://localhost/', 'http://localhost').searchParams;
  const requestedSessionId = auth.superMasterSession?.sessionId || sanitizeId(searchParams.get('superMasterSessionId'));
  const sessionsById = new Map(accessibleSessions.map((session) => [session.sessionId, session]));
  const currentSessionId = sessionsById.get(requestedSessionId)?.isSuperMaster ? requestedSessionId : '';
  const archived = (session) => session?.archivedAt || session?.rolloverTargetId;
  const queueReplacements = new Map();
  for (const { order } of visibleRecords) {
    if (order.continuationOf && !isClosed(order)
      && (['running', 'retrying', 'completed', 'done'].includes(order.status) || order.verificationStatus === 'verified')) {
      queueReplacements.set(`${order.roomId}/${order.workOrderId}`, order.continuationOf);
    }
  }
  let queuedBlockedReconciled = 0;

  const seenWorkOrderIds = new Set();
  for (const { ownerSession, list } of workOrdersByOwner) {
    const activeBefore = activeWorkOrders.length;
    for (const wo of list) {
      if (!wo?.workOrderId || !canAccessWorkOrder(member, wo, nodeMap)) continue;
      const key = `${ownerSession.sessionId}/${wo.workOrderId}`;
      if (seenWorkOrderIds.has(key)) continue;
      seenWorkOrderIds.add(key);
      const projected = projector.projectOne(normalizeContextualOrder(ownerSession, wo), now);
      if (!projected || !isActiveWorkOrder(projected)) {
        if (wo.status === 'queued_blocked' && (isClosed(wo) || isCurrentMergedDelivery(wo))) queuedBlockedReconciled++;
        continue;
      }
      if (wo.status === 'queued_blocked' && !directoryQueueOrderProtected(wo)) {
        const replacement = wo.continuationReservation?.replacement;
        const source = { roomId: ownerSession.sessionId, workOrderId: wo.workOrderId };
        const replaced = wo.triageState === LEAD_TRIAGE && replacement && !sameOrder(source, replacement)
          && sameOrder(source, queueReplacements.get(`${replacement.roomId}/${replacement.workOrderId}`));
        const binding = wo.mergeState?.status === 'merged' && boundWorkOrderPr(wo);
        if (isClosed(wo) || replaced || (binding && binding.repo === orderRepo(wo) && hasMergedDependencyPr(wo, binding))) {
          queuedBlockedReconciled++;
          continue;
        }
        // Archived phases can still have queued rows until the sweep retires them.
        const sourceId = wo.dispatchedBySuperMasterSessionId || ownerSession.sessionId;
        const tier = (archived(ownerSession) || archived(sessionsById.get(sourceId))) ? 0
          : currentSessionId && sourceId !== currentSessionId ? 1 : 2;
        queuePriorities.set(wo.workOrderId, { tier, createdAt: orderTime(wo.createdAt || wo.updatedAt) });
      }
      const summary = summarizeWorkOrder(ownerSession, wo);
      const pointerKeys = [
        'workOrderId', 'roomId', 'title', 'status', 'ownerKind', 'origin', 'projectRepo',
        'targetHostId', 'targetHostIds', 'verificationStatus', 'dispatchedBySuperMasterSessionId', 'updatedAt',
      ];
      const pointer = Object.fromEntries(pointerKeys.filter((key) => summary[key] !== undefined)
        .map((key) => [key, summary[key]]));
      if (needsHumanDecision(projected)) pointer.needsHumanDecision = true;
      if (isUnifiedPremergeOrder(wo)) pointer.verificationStrategy = wo.verificationStrategy;
      if (wo.mergeState?.status) pointer.mergeStatus = wo.mergeState.status;
      pointer.title = Array.from(summary.title).slice(0, 80).join('');
      if (summary.summary) pointer.summary = Array.from(summary.summary).slice(0, 60).join('');
      activeWorkOrders.push(pointer);
    }
    if (ownerSession.kind === 'room') {
      groups.push({
        sessionId: ownerSession.sessionId,
        title: ownerSession.title || 'Group Chat',
        projectRepo: ownerSession.projectRepo || null,
        participants: Array.isArray(ownerSession.participants) ? ownerSession.participants : [],
        leadHostId: ownerSession.leadHostId || '',
        stopped: Boolean(ownerSession.activeHopChain && ownerSession.activeHopChain.stopped),
        updatedAt: ownerSession.updatedAt || ownerSession.createdAt || '',
        activeWorkOrderCount: activeWorkOrders.length - activeBefore,
        totalWorkOrderCount: list.length,
      });
    }
  }

  const byLoad = createHostLoadComparator(agents.filter((host) => host.online), now);
  agents.sort((a, b) => Number(b.online) - Number(a.online)
    || (a.online && b.online ? byLoad(a, b) : 0) || a.hostId.localeCompare(b.hostId));
  sortWorkOrderSummaries(activeWorkOrders);
  const delegatedWorkOrders = activeWorkOrders
    .filter((w) => Boolean(w.dispatchedBySuperMasterSessionId) || w.ownerKind === 'super_master')
    .map((w) => ({
      workOrderId: w.workOrderId,
      ...(w.verificationStatus ? { verificationStatus: w.verificationStatus } : {}),
    }));
  const pendingVerifications = delegatedWorkOrders
    .filter((w) => ['pending_verification', 'preparing', 'verifying'].includes(w.verificationStatus));

  const rawPolicy = typeof store.getSuperMasterPolicy === 'function'
    ? await store.getSuperMasterPolicy(member.memberId).catch(() => null)
    : null;
  const policy = normalizeSuperMasterPolicy(rawPolicy);
  const activeGuardCount = countActiveSuperMasterGuards(policy);

  // Build metadata-only referenceable sessions index (explicitly excluding lastMessagePreview / private bodies)
  const ledgerView = searchParams.get('view') === 'ledger' || searchParams.get('compact') === '1';
  const includeDispatchSessions = searchParams.get('includeDispatchSessions') === '1';
  const recentSessions = accessibleSessions
    .filter((s) => includeDispatchSessions || !(s.workOrderId || s.workOrderRoomId || /^\s*\[派单\]/.test(s.title || '')))
    .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))
    .slice(0, 60);
  for (const s of ledgerView ? [] : recentSessions) {
    referenceableSessions.push({
      sessionId: s.sessionId,
      title: s.title || (s.kind === 'room' ? 'Group Chat' : '会话'),
      kind: s.kind || 'direct',
      hostId: s.hostId || '',
      ...(s.isSuperMaster ? { isSuperMaster: true } : {}),
      ...(s.workspaceTitle ? { workspaceTitle: s.workspaceTitle } : {}),
      ...(s.projectRepo && s.projectRepo.repo ? { projectRepo: s.projectRepo.repo } : {}),
      ...(s.workOrderId ? { workOrderId: s.workOrderId, workOrderRoomId: s.workOrderRoomId || '' } : {}),
      updatedAt: s.updatedAt || s.createdAt || '',
    });
  }

  const jsonBody = {
    anomalies24h: await compactAnomalies(store, member, nodeMap),
    hubControlPlane: {
      ...hubPremergeReadiness({ includeRepoNames: member.role === 'owner' }),
      ...(!factoryHeartbeat.stale ? { factoryHealthAlertCount: factoryHeartbeat.activeAlertCount } : {}),
    },
    generatedAt: nowIso,
    memberId: member.memberId,
    policy,
    activeGuardCount,
    ...(ledgerView ? { view: 'ledger' } : { policyActions: SUPER_MASTER_POLICY_ACTIONS }),
    agents: ledgerView ? [] : agents,
    groups: ledgerView ? [] : groups,
    scheduledTasks: ledgerView ? [] : scheduledTasks,
    serverTasks: (await getSuperMasterCadence({ store, member })).tasks,
    activeWorkOrders,
    delegatedWorkOrders,
    pendingVerifications,
    referenceableSessions,
    workOrderSummariesCompacted: true,
    ...(queuedBlockedReconciled ? { queuedBlockedReconciled } : {}),
  };
  for (const agent of jsonBody.agents) Object.assign(agent, copilotAuthByHost.get(agent.hostId));
  // Budget the auth summary separately only if compaction may drop agent-card fields.
  if (copilotAuthByHost.size && !isWithinSuperMasterToolBudget(jsonBody)) {
    for (const agent of jsonBody.agents) {
      delete agent.copilotAuthStatus;
      delete agent.authDegraded;
    }
    jsonBody.copilotAuthByHost = Object.fromEntries(copilotAuthByHost);
  }
  if (!compactSuperMasterDirectory(jsonBody, queuePriorities)) {
    return {
      status: 413,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        error: 'Minimum host routing metadata exceeds the 16 KB tool budget; no incomplete directory returned. Use the ledger view or get_task_status for work orders.',
        code: 'DIRECTORY_BUDGET_EXCEEDED',
        requiredBytes: Buffer.byteLength(JSON.stringify({ ok: true, httpStatus: 200, ...jsonBody })),
      },
    };
  }
  delete jsonBody.copilotAuthByHost;
  for (const agent of jsonBody.agents) Object.assign(agent, copilotAuthByHost.get(agent.hostId));
  const cordonedAgents = jsonBody.agents.filter(({ hostId }) => hbMap.get(hostId)?.cordoned === true);
  for (const agent of cordonedAgents) agent.cordoned = true;
  if (cordonedAgents.length && !isWithinSuperMasterToolBudget(jsonBody)) {
    for (const agent of cordonedAgents) delete agent.cordoned;
  }
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody,
  };
}

async function withAskDeadline(operation, deadline) {
  const controller = new AbortController();
  let timer;
  const expired = () => Object.assign(new Error('Super Master synchronous wait deadline exceeded.'), { code: 'ASK_TIMEOUT' });
  if (Date.now() >= deadline) throw expired();
  try {
    return await Promise.race([
      Promise.resolve().then(() => operation(controller.signal)),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(expired());
          controller.abort();
        }, Math.max(1, deadline - Date.now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function waitForSuperMasterTarget(store, runId, target, signal) {
  while (!signal.aborted) {
    const latest = await store.getSuperMasterRun(runId);
    signal.throwIfAborted();
    if (!latest || !Array.isArray(latest.results)) throw new Error('Collaboration run receipts are missing or invalid.');
    const receipt = latest.results.find((r) => r && r.hostId === target.hostId);
    if (!receipt) throw new Error('Target receipt is missing from the collaboration run.');
    const normalized = normalizeSuperMasterAskResult(receipt, target);
    if (normalized.status !== 'pending') return normalized;
    await new Promise((resolve) => {
      let timer = null;
      const done = () => {
        if (timer) clearTimeout(timer);
        signal.removeEventListener('abort', done);
        const set = runWaiters.get(runId);
        if (set) {
          set.delete(done);
          if (set.size === 0) runWaiters.delete(runId);
        }
        resolve();
      };
      let set = runWaiters.get(runId);
      if (!set) {
        set = new Set();
        runWaiters.set(runId, set);
      }
      set.add(done);
      signal.addEventListener('abort', done, { once: true });
      timer = setTimeout(done, 400);
    });
  }
  signal.throwIfAborted();
}

function settleSuperMasterRun(run) {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const deadline = Date.parse(run.deadlineAt || '') || Date.parse(run.createdAt) + (run.overallTimeoutMs || 25000);
  const expired = nowMs >= deadline;
  const results = run.results.map((r) => {
    if (r.status !== 'pending' || !expired) return r;
    const { pendingReply: _pendingReply, ...target } = r;
    return { ...target, status: 'timeout', error: 'Super Master overall query deadline exceeded.', checkedAt: now,
      ...(run.askWaitMode && r.pendingReply && r.stages?.reply === 'received'
        ? { stages: { ...r.stages, reply: 'storage_deadline' } } : {}) };
  });
  const pending = results.some((r) => r.status === 'pending');
  const status = pending ? 'running' : results.every((r) => r.status === 'ok') ? 'completed' : 'partial';
  if (status === run.status && (pending || run.completedAt) && results.every((r, i) => r === run.results[i])) return run;
  return {
    ...run,
    results,
    status,
    completedAt: pending ? '' : run.completedAt || now,
  };
}

function collaborationCardText(summary) {
  if (summary.status === 'completed') return `Super Master 已完成 ${summary.checkedCount} 个来源的只读核查。`;
  const counts = [['ok', '已返回'], ['pending', '待回执'], ['timeout', '等待超时'], ['offline', '离线'],
    ['mcp_unavailable', 'MCP 不可用'], ['forbidden', '无权访问'], ['failed', '失败']]
    .filter(([status]) => summary.statusCounts[status] > 0)
    .map(([status, label]) => `${label} ${summary.statusCounts[status]} 个`);
  return `Super Master 只读核查：${counts.join('，')}。`;
}

function collaborationCardId(runId) {
  return sanitizeId(`smrun_${runId}`);
}

const isHiddenProjectAskWorkspace = (node, member, workspaceId) =>
  node?.hiddenWorkspaces?.[member.memberId]?.includes(workspaceId) === true;

function canAccessProjectAskHost(member, hostId, node, hostTokens) {
  const configured = Object.hasOwn(hostTokens, hostId) && Boolean(hostTokens[hostId]);
  return Boolean((node || configured) && node?.enabled !== false && node?.disabled !== true
    && canMemberAccessAgentNode(member, hostId, node));
}

const knownAskWorkspace = (hb, id) => hb?.askWorkspaceBindings?.find((ws) => ws.workspaceId === id);
const askWorkspaceTree = (hb) => Array.isArray(hb?.workspaceTree) ? hb.workspaceTree : [];
const projectAskWorkspaces = (tree, repo) => matchingProjectWorkspaces({ workspaceTree: tree }, repo);

function resolveProjectAskWorkspace(hb, node, member, repo, workspaceId) {
  const tree = askWorkspaceTree(hb);
  const matches = projectAskWorkspaces(tree, repo).filter((ws) => (!workspaceId || ws.workspaceId === workspaceId)
    && !isHiddenProjectAskWorkspace(node, member, ws.workspaceId));
  if (!matches.length) return {};
  const [workspace] = matches;
  const binding = knownAskWorkspace(hb, workspace.workspaceId);
  if (matches.length > 1 || binding?.ambiguous || tree.filter((ws) => ws?.workspaceId === workspace.workspaceId).length !== 1) {
    return { ambiguous: true };
  }
  if (hb.askWorkspaceBindings && (!projectAskWorkspaces(binding ? [binding] : [], repo).length
    || canonicalAskWorkspacePath(binding.path) !== canonicalAskWorkspacePath(workspace.path))) return {};
  return { workspace };
}

function isUnroutedAskPreflight(source) {
  return ['offline', 'failed', 'forbidden', 'mcp_unavailable'].includes(source.status)
    && source.stages?.dispatch === 'not_sent' && !source.receiptId && !source.answer && !source.sources?.length;
}

async function canReadBoundedRun(store, run, member, { onlyHostId, callerProject } = {}) {
  if (!member || member.memberId !== run.memberId) return false;
  const session = await store.getSession(run.superMasterSessionId, { readOnly: true });
  if (!session || session.memberId !== member.memberId) return false;
  const project = session.isSuperMaster ? null : onlyHostId
    ? await activeCoordinatorProject(store, session) : (await resolveProjectPhase(store, session))?.project;
  if (callerProject && project?.projectId !== callerProject.projectId) return false;
  if (!session.isSuperMaster && (!session.hostId || !project || !projectRepos(project).includes(run.projectRepo))) return false;
  const sources = run.results.filter((r) => (project || !(r.status === 'forbidden' && r.stages?.dispatch === 'not_sent'))
    && (!onlyHostId || onlyHostId === r.hostId));
  const routes = (run.sourceRoutes || []).filter((r) => !onlyHostId || onlyHostId === r.hostId);
  const settledRead = !onlyHostId && run.completedAt && !run.results.some((r) => r.status === 'pending');
  const hostTokens = project ? loadHostTokens() : null;
  const nodeIds = new Set([session.hostId, ...sources.map((r) => r.hostId)]);
  if (session.kind === 'room' && Array.isArray(session.participants)) {
    for (const pid of session.participants) nodeIds.add(String(session.participantConfigs?.[pid]?.hostId || pid));
  }
  const nodeMap = new Map(await Promise.all([...nodeIds].filter(Boolean)
    .map(async (id) => [id, await store.getAgentNode(id, { readOnly: true })])));
  if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId), nodeMap)) return false;
  const hostIds = project ? sources.map(({ hostId }) => hostId) : routes.map(({ hostId }) => hostId);
  const hosts = new Map(await Promise.all(hostIds.map(async (hostId) =>
    [hostId, await store.getHost(hostId, { includeAskWorkspaceBindings: Boolean(project) })])));
  return sources.every((source) => {
    const node = nodeMap.get(source.hostId);
    const sourceRoutes = routes.filter((r) => r.hostId === source.hostId);
    const [route] = sourceRoutes;
    const hb = hosts.get(source.hostId);
    if (project) {
      if (!canAccessProjectAskHost(member, source.hostId, node, hostTokens) || sourceRoutes.length > 1) return false;
      const attempt = run.sourceAttempts?.find((item) => item.hostId === source.hostId);
      if (!route && !attempt) return !onlyHostId && isUnroutedAskPreflight(source)
        && (!run.workspaceId || !isHiddenProjectAskWorkspace(node, member, run.workspaceId));
      const { workspaceId, pathHash, projectRepo: repo } = route ?? { ...attempt, projectRepo: attempt.repo };
      if (!workspaceId || repo !== run.projectRepo || (run.workspaceId && run.workspaceId !== workspaceId)
        || isHiddenProjectAskWorkspace(node, member, workspaceId)) return false;
      if (askWorkspaceTree(hb).some((ws) => ws?.workspaceId === workspaceId)) {
        const { workspace } = resolveProjectAskWorkspace(hb, node, member, repo, workspaceId);
        return Boolean(workspace && matchesAskWorkspacePathHash(workspace.path, pathHash));
      }
      const binding = knownAskWorkspace(hb, workspaceId);
      return Boolean(settledRead && binding && projectAskWorkspaces([binding], repo).length
        && matchesAskWorkspacePathHash(binding.path, pathHash));
    }
    if (!canMemberAccessAgentNode(member, source.hostId, node)) return false;
    if (!route) return true;
    const tree = filterWorkspaceTreeForMember(hb?.workspaceTree || [], member, node);
    const { workspace } = resolveAskTargetWorkspace({ workspaceTree: tree }, route);
    return Boolean(workspace && matchesAskWorkspacePathHash(workspace.path, route.pathHash));
  });
}

async function publishSuperMasterRun(store, run, { createCard = true, onlyIfCardMissing = false, context = console } = {}) {
  const deadline = Date.now() + 2000;
  const messageId = collaborationCardId(run.runId);
  const findCard = () => store.getMessage(run.superMasterSessionId, messageId,
    run.askWaitMode ? { createdAt: run.createdAt } : undefined);
  if (onlyIfCardMissing) {
    try {
      if (await withAskDeadline(findCard, deadline)) return [];
    } catch {
      const warnings = ['card_delivery_unconfirmed'];
      (context.warn || context.log).call(context, 'Super Master notification warnings', warnings);
      return warnings;
    }
  }
  if (run.askWaitMode && !await canReadBoundedRun(store, run, findMemberById(run.memberId))) return ['receipt_scope_changed'];
  const summary = buildCollabRunSummary(run);
  const notifications = await Promise.allSettled([
    withAskDeadline(async () => {
      const existing = !onlyIfCardMissing && (await findCard()
        || (!run.async && (await store.listMessages(run.superMasterSessionId, 200))
          .find((m) => m.superMasterRun?.runId === run.runId)));
      if (!createCard && !existing) return;
      await store.appendMessage(run.superMasterSessionId, {
        ...existing,
        messageId: existing?.messageId || messageId,
        createdAt: existing?.createdAt || run.createdAt,
        role: 'system',
        senderType: 'system',
        senderName: 'Super Master 协作核查',
        content: collaborationCardText(summary),
        superMasterRun: summary,
      });
    }, deadline),
    withAskDeadline((signal) => sendToGroup({
      group: sessionGroup(run.superMasterSessionId),
      fetchImpl: (url, options) => fetch(url, { ...options, signal }),
      message: buildEnvelope(EVENT_TYPES.SUPER_MASTER_RUN, { run: summary }, { sessionId: run.superMasterSessionId }),
    }), deadline),
  ]);
  const warnings = notifications.flatMap((outcome, i) => {
    if (run.askWaitMode) return outcome.status === 'rejected' || (i === 1 && !outcome.value?.sent)
      ? [i === 0 ? 'card_delivery_unconfirmed' : 'live_update_unconfirmed'] : [];
    if (outcome.status === 'rejected') return [`${i === 0 ? 'card' : 'live_update'}: ${outcome.reason.message || outcome.reason}`];
    if (i === 1 && !outcome.value?.sent) return [`live_update: ${outcome.value?.reason || outcome.value?.error || 'delivery failed'}`];
    return [];
  });
  if (warnings.length) (context.warn || context.log).call(context, 'Super Master notification warnings', warnings);
  return warnings;
}

async function handleSuperMasterAsk(request, context = console, requireBounded = false) {
  const startedAt = Date.now();
  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.', code: 'INVALID_BODY' } };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.', code: 'INVALID_BODY' } };
  }

  const store = getStore();
  const auth = await resolveSuperMasterCaller(request, store, {
    body, requireSourceMessage: true, allowVerifier: true, allowProjectCoordinator: true,
  });
  if (!auth.ok) {
    return { status: auth.status, jsonBody: callerErrorBody(auth) };
  }

  const projectRepo = auth.project && body?.projectRepo === undefined ? auth.project.primaryRepo
    : typeof body?.projectRepo === 'string' ? body.projectRepo : body?.projectRepo?.repo;
  const canonicalRepo = auth.project ? normalizeProjectRepo(projectRepo) : normalizeRepo(projectRepo);
  if (auth.project && !projectRepos(auth.project).includes(canonicalRepo)) return projectScopeDenied('repo_out_of_scope');
  if (auth.project && (body.requireLocalWorkspace === false || String(body.requiredMcp || '').trim())) {
    return projectScopeDenied('unsupported_ask_option');
  }
  if (typeof projectRepo === 'string' && (REPO_CONTROL.test(projectRepo) || (!canonicalRepo && projectRepo.includes('/')))) {
    return { status: 400, jsonBody: { code: 'INVALID_PROJECT_REPO', error: '请使用仓库名、owner/repo 或完整 GitHub 仓库地址。' } };
  }
  // The shared ask validator accepts GitHub slugs. Project ADO identities are already
  // canonicalized and allowlisted above; apply the same validation to the remaining fields.
  const adoProjectAsk = auth.project && !normalizeRepo(canonicalRepo);
  const validated = validateSuperMasterAskPayload(canonicalRepo ? { ...body, projectRepo: adoProjectAsk ? '' : canonicalRepo } : body);
  if (!validated.ok) {
    return { status: validated.status, jsonBody: { error: validated.error, code: validated.code } };
  }
  if (adoProjectAsk) validated.projectRepo = canonicalRepo;
  const deadline = startedAt + validated.timeoutMs;

  const member = auth.member;
  const smSession = auth.superMasterSession;
  const waitMode = smSession.sessionRole !== VERIFIER_ROLE ? validated.waitMode : undefined;
  if ((requireBounded || auth.project) && !waitMode && smSession.sessionRole !== VERIFIER_ROLE) {
    return { status: 400, jsonBody: { code: 'INVALID_ASK_WAIT_MODE', error: 'Asynchronous wait mode required.' } };
  }
  if (waitMode && smSession.memberId !== member.memberId) {
    return { status: 403, jsonBody: { code: 'ASK_RUN_SCOPE_MISMATCH', error: 'Forbidden' } };
  }
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const { hbMap, nodeMap } = await loadHostAndNodeMaps(store, { includeAskWorkspaceBindings: Boolean(auth.project) });
  if (waitMode && !canMemberAccessSession(member, smSession, nodeMap.get(smSession.hostId), nodeMap)) {
    return { status: 403, jsonBody: auth.project ? PROJECT_COORDINATOR_SCOPE_DENIED : { code: 'ACL_FORBIDDEN', error: 'Forbidden' } };
  }
  const projectWorkspaces = new Map();
  if (auth.project) {
    if (body.targets.some((id) => typeof id !== 'string' || !validated.targets.includes(id.trim()))) {
      return projectScopeDenied('target_workspace_not_matched');
    }
    const hostTokens = loadHostTokens();
    for (const hostId of validated.targets) {
      const hb = hbMap.get(hostId), node = nodeMap.get(hostId);
      if (!canAccessProjectAskHost(member, hostId, node, hostTokens)) {
        return projectScopeDenied('target_workspace_not_matched');
      }
      const { workspace, ambiguous } = resolveProjectAskWorkspace(hb, node, member, canonicalRepo, validated.workspaceId);
      if (ambiguous) return { status: 409, jsonBody: {
        code: 'ASK_WORKSPACE_AMBIGUOUS', error: 'Select a unique matching workspace. If its ID is duplicated, refresh the target inventory.',
      } };
      if (!workspace) return projectScopeDenied('target_workspace_not_matched');
      projectWorkspaces.set(hostId, workspace);
    }
  }
  const readonlyFailures = await loadReadonlyCapabilityFailures(store, member.memberId);

  const scopeIdentity = [member.memberId, smSession.sessionId, validated.question, validated.requiredMcp];
  const requestKey = waitMode ? hashSourceValue(JSON.stringify([smSession.sessionId, auth.sourceMessageId,
    validated.question, [...validated.targets].sort(), validated.requiredMcp, validated.projectRepo, validated.workspaceId,
    ...(validated.requireLocalWorkspace === false ? ['no_local_workspace'] : [])])) : '';
  const runId = waitMode
    ? `smr_${requestKey.slice(0, 60)}`
    : `smr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const results = [];
  const toDispatch = [];
  let forbiddenCount = 0;

  for (const targetHostId of validated.targets) {
    const node = nodeMap.get(targetHostId) || null;
    if (!canMemberAccessAgentNode(member, targetHostId, node)) {
      forbiddenCount += 1;
      results.push({
        hostId: targetHostId,
        displayName: targetHostId,
        status: 'forbidden',
        answer: '',
        sources: [],
        error: '当前用户无权访问该 Agent 节点。',
        checkedAt: nowIso,
      });
      continue;
    }

    let merged;
    try {
      merged = mergeAgentWithHeartbeat(node, hbMap.get(targetHostId) || null, now, member);
    } catch (error) {
      results.push(normalizeSuperMasterAskResult({
        status: 'failed',
        error: `Invalid target heartbeat: ${error.message || error}`,
        checkedAt: nowIso,
      }, { hostId: targetHostId }));
      continue;
    }
    if (!merged.online) {
      results.push({
        hostId: targetHostId,
        displayName: merged.displayName,
        status: 'offline',
        answer: '',
        sources: [],
        error: '目标 Agent 当前离线，无法执行只读查询。',
        checkedAt: merged.lastSeenAt || nowIso,
      });
      continue;
    }

    if (resolveReadonlyCapability(merged, readonlyFailures.get(targetHostId)).readonlyCapable === false) {
      const confirmedUnsupported = resolveReadonlyCapability(merged, null, { explicitOnly: true }).readonlyCapable === false;
      results.push({ ...normalizeSuperMasterAskResult({
        status: 'failed',
        error: '目标节点不支持只读隔离：需要可用的 Copilot SDK 或 DSH scoped tools 支持，请选择其他节点。',
        checkedAt: nowIso,
      }, { hostId: targetHostId, displayName: merged.displayName }),
      ...(confirmedUnsupported ? { preflightFailure: 'readonly_unsupported' } : {}) });
      continue;
    }

    if (validated.requiredMcp) {
      const mcpCheck = summarizeMcpHealth(merged.mcpServers, validated.requiredMcp, merged);
      if (!mcpCheck.ok) {
        results.push({
          hostId: targetHostId,
          displayName: merged.displayName,
          status: 'mcp_unavailable',
          mcpStatus: mcpCheck.status,
          answer: '',
          sources: [],
          error: mcpCheck.error,
          checkedAt: (mcpCheck.server && mcpCheck.server.checkedAt) || merged.lastSeenAt || nowIso,
        });
        continue;
      }
    }

    let matchedWorkspace = projectWorkspaces.get(targetHostId) || null;
    if (!matchedWorkspace && (validated.projectRepo || validated.workspaceId)) {
      const wsCheck = resolveAskTargetWorkspace(merged, validated);
      if (!wsCheck.ok) {
        if (!isRemoteReadonlyMcpWithoutLocalWorkspace(validated, waitMode)) {
          results.push({ ...normalizeSuperMasterAskResult({
            status: 'failed',
            error: wsCheck.error,
            checkedAt: nowIso,
          }, { hostId: targetHostId, displayName: merged.displayName }), preflightFailure: 'workspace_unavailable' });
          continue;
        }
      } else {
        matchedWorkspace = wsCheck.workspace;
      }
    }

    results.push({
      hostId: targetHostId,
      displayName: merged.displayName,
      status: 'pending',
      answer: '',
      sources: [],
      error: '',
      checkedAt: nowIso,
    });
    const target = {
      hostId: targetHostId,
      displayName: merged.displayName,
      ...(matchedWorkspace ? {
        workspaceId: String(matchedWorkspace.workspaceId),
        workspacePath: String(matchedWorkspace.path).trim(),
        projectRepo: validated.projectRepo || (matchedWorkspace.git && matchedWorkspace.git.repo) || '',
      } : (validated.projectRepo ? { projectRepo: validated.projectRepo } : {})),
    };
    const attempt = smSession.sessionRole !== VERIFIER_ROLE
      ? createSourceAttempt(target, matchedWorkspace, hbMap.get(targetHostId)?.askRuntimeId, validated.requiredMcp)
      : null;
    const boundedCapable = waitMode && resolveBoundedAskCapability(merged.adapterType, hbMap.get(targetHostId));
    if ((waitMode === 'fast' && !attempt && !boundedCapable)
      || (waitMode === 'background' && (!attempt || !boundedCapable))) {
      results.at(-1).status = 'failed';
      results.at(-1).preflightFailure = boundedCapable === false ? 'bounded_version_unsupported' : 'bounded_unconfirmed';
      continue;
    }
    toDispatch.push(attempt ? { ...target, attempt } : target);
  }

  // If every requested target was forbidden by ACL, return 403 explicitly
  if (forbiddenCount === validated.targets.length) {
    return {
      status: 403,
      jsonBody: {
        error: 'ACL 拦截：当前用户无权询问所选目标 Agent。',
        code: 'ACL_FORBIDDEN',
        results,
      },
    };
  }

  const resolvedAskEffort = resolveDerivedRoleReasoningEffort('ask_agents', {
    requestedEffort: validated.reasoningEffort || '',
    question: validated.question,
    purpose: validated.purpose,
  });
  const deadlineAt = new Date(deadline).toISOString();
  const prompt = buildSuperMasterAskPrompt(validated);
  const dispatches = new Map(toDispatch.map((target) => {
    const payload = {
      runId,
      superMasterSessionId: smSession.sessionId,
      sourceMessageId: auth.sourceMessageId,
      question: validated.question,
      prompt,
      purpose: validated.purpose,
      requiredMcp: validated.requiredMcp,
      timeoutMs: validated.timeoutMs,
      deadlineAt,
      ...(waitMode ? { boundedAsk: true, answerReceiptTelemetry: true } : {}),
      ...(waitMode && !target.attempt ? { askLifecycleAcks: true } : {}),
      reasoningEffort: resolvedAskEffort,
      ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
      ...(target.workspacePath ? { workspacePath: target.workspacePath } : {}),
      ...(target.projectRepo ? { projectRepo: target.projectRepo } : {}),
      ...(auth.project ? { projectScopedAsk: true } : {}),
      executionMode: 'readonly',
      allowWrite: false,
      disableSkills: true,
      member: {
        memberId: member.memberId, displayName: member.displayName, role: member.role, workspaceKey: member.workspaceKey,
      },
    };
    if (target.attempt) {
      const { id, runtimeId, hostId, workspaceId, repo, pathHash, toolScope, requiredMcp } = target.attempt;
      target.attempt.memberRole = payload.member.role;
      target.attempt.memberWorkspaceKey = payload.member.workspaceKey;
      target.attempt.dispatchHash = hashSourceValue(JSON.stringify(payload));
      payload.attempt = { id, runtimeId, hostId, workspaceId, repo, pathHash, toolScope, requiredMcp };
    }
    return [target.hostId, buildEnvelope(
      target.attempt ? EVENT_TYPES.SUPER_MASTER_BOUND_ASK
        : waitMode ? EVENT_TYPES.SUPER_MASTER_BOUNDED_ASK : EVENT_TYPES.SUPER_MASTER_ASK,
      payload, { sessionId: smSession.sessionId, hostId: target.hostId },
    )];
  }));
  const routeTargets = auth.project
    ? [...projectWorkspaces].map(([hostId, ws]) => ({
      hostId, workspaceId: ws.workspaceId, workspacePath: ws.path, projectRepo: canonicalRepo,
    }))
    : toDispatch.filter((target) => target.workspaceId);
  const sourceAttempts = toDispatch.flatMap((target) => target.attempt ? [target.attempt] : []);

  const record = {
    runId,
    superMasterSessionId: smSession.sessionId,
    sourceMessageId: auth.sourceMessageId,
    memberId: member.memberId,
    question: validated.question,
    purpose: validated.purpose,
    requiredMcp: validated.requiredMcp,
    ...(validated.projectRepo ? { projectRepo: validated.projectRepo } : {}),
    ...(validated.workspaceId ? { workspaceId: validated.workspaceId } : {}),
    reasoningEffort: resolvedAskEffort,
    executionMode: 'readonly',
    allowWrite: false,
    targets: validated.targets,
    status: toDispatch.length > 0 ? 'running' : 'partial',
    results: waitMode ? results.map((r) => r.status === 'pending' ? r : { ...r, stages: { dispatch: 'not_sent' } }) : results,
    ...(sourceAttempts.length ? { sourceAttempts } : {}),
    createdAt: nowIso,
    completedAt: toDispatch.length > 0 ? '' : nowIso,
    deadlineAt,
    ...(waitMode ? { askWaitMode: waitMode, askStartedAt: startedAt, askRequestKey: requestKey, answerReceiptTelemetry: true,
      sourceRoutes: routeTargets.map((target) => ({
        hostId: target.hostId, workspaceId: target.workspaceId, projectRepo: target.projectRepo,
        pathHash: hashSourceValue(canonicalAskWorkspacePath(target.workspacePath)),
      })) } : {}),
    ...(validated.async ? {
      async: true,
      overallTimeoutMs: validated.overallTimeoutMs,
    } : {}),
  };
  let runRecord;
  if (waitMode) {
    const scopes = toDispatch.map((target) => ({
      hostId: target.hostId,
      key: `scope_${hashSourceValue(JSON.stringify([...scopeIdentity, target.hostId, target.workspaceId || '']))}`,
    }));
    const reserved = await store.reserveSuperMasterAsk(record, scopes);
    if (reserved.blocked) {
      return { status: 409, jsonBody: { code: 'ASK_SCOPE_UNRESOLVED',
        relatedRunIds: reserved.blocked, error: '已有相同来源的只读核查尚未确认结束，请回查原批次。' } };
    }
    if (reserved.existing) {
      if (reserved.existing.askRequestKey !== requestKey
        || !await canReadBoundedRun(store, reserved.existing, member)) {
        return auth.project ? projectReceiptDenied(auth.project)
          : { status: 403, jsonBody: { code: 'ACL_FORBIDDEN', error: '无权回查原批次。' } };
      }
      const existing = settleSuperMasterRun(reserved.existing);
      return { status: 200, headers: { 'Cache-Control': 'no-store' },
        jsonBody: { ok: true, runId: existing.runId, pending: existing.status === 'running', run: buildCollabRunSummary(existing) } };
    }
    runRecord = reserved.created;
  } else {
    runRecord = await store.saveSuperMasterRun(record);
  }

  if (validated.async) {
    const dispatchDeadline = Math.min(deadline, Date.now() + 3000);
    const dispatched = await Promise.all(toDispatch.map(async (target) => {
      const stage = (dispatch) => ({ dispatch, dispatchMs: askElapsed(runRecord) });
      const notSent = () => ({ hostId: target.hostId, status: 'failed', stages: stage('not_sent') });
      if (waitMode && Date.now() >= dispatchDeadline) return notSent();
      try {
        const delivery = await withAskDeadline((signal) => sendToGroup({
          group: hostGroup(target.hostId),
          fetchImpl: (url, options) => fetch(url, { ...options, signal }),
          message: dispatches.get(target.hostId),
        }), dispatchDeadline);
        if (waitMode && delivery?.reason === 'pubsub_not_configured') return notSent();
        if (!delivery?.sent) throw new Error(`Target delivery failed: ${delivery?.error || delivery?.reason || delivery?.status || 'empty transport response'}`);
        return waitMode ? { hostId: target.hostId, stages: stage('sent') } : null;
      } catch (error) {
        if (waitMode) return { hostId: target.hostId, stages: stage('unconfirmed') };
        return normalizeSuperMasterAskResult({
          status: 'failed', error: `Target delivery failed: ${error.message || error}`, checkedAt: new Date().toISOString(),
        }, target);
      }
    }));
    const failures = new Map(dispatched.filter(Boolean).map((r) => [r.hostId, r]));
    const latest = toDispatch.length === 0 ? settleSuperMasterRun(runRecord)
      : await store.mutateSuperMasterRun(runId, (run) => settleSuperMasterRun({
        ...run,
        results: run.results.map((r) => {
          const outcome = failures.get(r.hostId);
          if (!outcome) return r;
          if (waitMode) return { ...r, ...(r.status === 'pending' && outcome.status ? { status: outcome.status } : {}),
            stages: { ...r.stages, ...outcome.stages } };
          return r.status === 'pending' ? outcome : r;
        }),
      }));
    const pending = latest.status === 'running';
    if (waitMode && !await canReadBoundedRun(store, latest, findMemberById(latest.memberId))) {
      return projectReceiptDenied(auth.project);
    }
    const warnings = pending ? [] : await publishSuperMasterRun(store, latest, { context });
    if (warnings.includes('receipt_scope_changed')) {
      return projectReceiptDenied(auth.project);
    }
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { ok: true, pending, runId, run: buildCollabRunSummary(latest), ...(warnings.length ? { warnings } : {}) },
    };
  }

  let settled = [];
  if (toDispatch.length > 0) {
    settled = await Promise.allSettled(
      toDispatch.map(async (target) => {
        try {
          return await withAskDeadline(async (signal) => {
            const { hostId } = target;
            const delivery = await sendToGroup({
              group: hostGroup(hostId),
              fetchImpl: (url, options) => fetch(url, { ...options, signal }),
              message: dispatches.get(hostId),
            });
            if (!delivery || !delivery.sent) {
              throw new Error(`Target delivery failed: ${(delivery && (delivery.error || delivery.reason || delivery.status)) || 'empty transport response'}`);
            }
            return waitForSuperMasterTarget(store, runId, target, signal);
          }, deadline);
        } catch (error) {
          return normalizeSuperMasterAskResult({
            status: error && error.code === 'ASK_TIMEOUT' ? 'timeout' : 'failed',
            error: error && error.message ? error.message : 'Target query failed.',
            checkedAt: new Date().toISOString(),
          }, target);
        }
      }),
    );
  }

  const completedAt = new Date().toISOString();
  const dispatchedResults = new Map(toDispatch.map((target, i) => {
    const outcome = settled[i];
    return [target.hostId, outcome.status === 'fulfilled' ? outcome.value : normalizeSuperMasterAskResult({
      status: 'failed',
      error: String(outcome.reason && outcome.reason.message || 'Target query failed.'),
      checkedAt: completedAt,
    }, target)];
  }));
  const finalize = (run) => settleSuperMasterRun({
    ...run,
    results: run.results.map((r) => r.status === 'pending' ? dispatchedResults.get(r.hostId) || r : r),
    completedAt: run.completedAt || completedAt,
  });
  const finalRecord = finalize({
    ...runRecord,
    results,
  });
  let summary = buildCollabRunSummary(finalRecord);
  const finalizationDeadline = Date.now() + 2000;
  try {
    const updated = await withAskDeadline(() => store.mutateSuperMasterRun(runId, finalize), finalizationDeadline);
    if (!updated) throw new Error('Collaboration run not found during finalization.');
    summary = buildCollabRunSummary(updated);
  } catch (error) {
    (context.error || context.log).call(context, 'Super Master run persistence failed', error);
    return { status: 503, jsonBody: { error: 'Unable to persist collaboration results.', code: 'RUN_PERSIST_FAILED', run: summary } };
  }

  // Persist a lightweight collaboration card message in the Super Master session and push live update
  const notifications = await Promise.allSettled([
    withAskDeadline(() => store.appendMessage(smSession.sessionId, {
      messageId: `smrun_${runId}`,
      createdAt: runRecord.createdAt,
      role: 'system',
      senderType: 'system',
      senderName: 'Super Master 协作核查',
      content: collaborationCardText(summary),
      superMasterRun: summary,
    }), finalizationDeadline),

    withAskDeadline((signal) => sendToGroup({
      group: sessionGroup(smSession.sessionId),
      fetchImpl: (url, options) => fetch(url, { ...options, signal }),
      message: buildEnvelope(
        EVENT_TYPES.SUPER_MASTER_RUN,
        { run: summary },
        { sessionId: smSession.sessionId },
      ),
    }), finalizationDeadline),
  ]);
  const warnings = notifications.flatMap((outcome, i) => {
    if (outcome.status === 'rejected') return [`${i === 0 ? 'card' : 'live_update'}: ${outcome.reason.message || outcome.reason}`];
    if (i === 1 && !outcome.value?.sent) return [`live_update: ${outcome.value?.reason || outcome.value?.error || 'delivery failed'}`];
    return [];
  });
  if (warnings.length) (context.warn || context.log).call(context, 'Super Master notification warnings', warnings);

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: true,
      run: summary,
      ...(warnings.length ? { warnings } : {}),
    },
  };
}

async function authorizeSourceClaim(store, run, attempt) {
  if (run.executionMode !== 'readonly' || run.allowWrite !== false
    || run.requiredMcp !== attempt.requiredMcp) return false;
  const [{ hbMap, nodeMap }, session, message] = await Promise.all([
    loadHostAndNodeMaps(store, { includeAskWorkspaceBindings: true }),
    store.getSession(run.superMasterSessionId),
    findHumanSourceMessage(store, run.superMasterSessionId, run.sourceMessageId),
  ]);
  const member = findMemberById(run.memberId);
  const project = await activeCoordinatorProject(store, session);
  if (!member || member.role !== attempt.memberRole || member.workspaceKey !== attempt.memberWorkspaceKey
    || (!session?.isSuperMaster && (!project || session.memberId !== member.memberId
      || run.projectRepo !== attempt.repo || !projectRepos(project).includes(attempt.repo)))
    || [LEAD_TRIAGE_ROLE, VERIFIER_ROLE].includes(session.sessionRole)
    || (session.memberId !== member.memberId && member.role !== 'owner') || !message) return false;
  if (run.askWaitMode && !canMemberAccessSession(member, session, nodeMap.get(session.hostId), nodeMap)) return false;
  const hb = hbMap.get(attempt.hostId);
  const node = nodeMap.get(attempt.hostId) || null;
  if (hb?.askRuntimeId !== attempt.runtimeId || !canMemberAccessAgentNode(member, attempt.hostId, node)) return false;
  const host = mergeAgentWithHeartbeat(node, hb, Date.now(), member);
  if (!host.online || resolveReadonlyCapability(host).readonlyCapable === false
    || (attempt.requiredMcp && !summarizeMcpHealth(host.mcpServers, attempt.requiredMcp, host).ok)) return false;
  if (project && !canAccessProjectAskHost(member, attempt.hostId, node, loadHostTokens())) return false;
  const { workspace } = project
    ? resolveProjectAskWorkspace(hb, node, member, attempt.repo, attempt.workspaceId)
    : resolveAskTargetWorkspace(host, { projectRepo: attempt.repo, workspaceId: attempt.workspaceId });
  return Boolean(workspace && workspace.git?.repo === attempt.repo && hashSourceValue(workspace.path.trim()) === attempt.pathHash);
}

async function handleSuperMasterRunReply(request) {
  const runId = sanitizeId(request.params && request.params.runId);
  if (!runId) return { status: 400, jsonBody: { error: 'Missing runId' } };

  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { status: 401, jsonBody: { error: 'Invalid host token.' } };
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, jsonBody: { error: 'Invalid reply body.', code: 'INVALID_BODY' } };
  }

  const run = await store.getSuperMasterRun(runId);
  if (!run) {
    return { status: 404, jsonBody: { error: 'Super Master run not found.' } };
  }

  const hostId = sanitizeId(hostAuth.hostId);
  const existingResults = Array.isArray(run.results) ? run.results : [];
  const idx = existingResults.findIndex((r) => r && sanitizeId(r.hostId) === hostId);
  if (idx < 0) {
    return { status: 403, jsonBody: { error: '该宿主机不在本次 Super Master 询问目标列表中。' } };
  }
  if (['attempt.claim', 'attempt.started', 'attempt.terminal'].includes(body.kind)) {
    return recordSourceAttemptEvent(store, runId, hostId, body,
      (latest, attempt) => authorizeSourceClaim(store, latest, attempt));
  }
  if (['ask.received', 'ask.started'].includes(body.kind)) {
    if (!await canReadBoundedRun(store, run, findMemberById(run.memberId), { onlyHostId: hostId })) {
      return { status: 403, jsonBody: { code: 'ACL_FORBIDDEN', error: 'Forbidden' } };
    }
    return recordUnboundAskStage(store, runId, hostId, body.kind);
  }
  if (body.kind === 'answer.receipt') {
    if (!run.askWaitMode || run.answerReceiptTelemetry !== true) {
      return { status: 409, jsonBody: { code: 'ANSWER_RECEIPT_CONFLICT', error: 'This run does not accept answer observations.' } };
    }
    if (!await canReadBoundedRun(store, run, findMemberById(run.memberId), { onlyHostId: hostId })) {
      return { status: 403, jsonBody: { code: 'ACL_FORBIDDEN', error: 'Forbidden' } };
    }
    return recordAnswerReceipt(store, run, hostId, body);
  }
  if (body.kind !== undefined) {
    return { status: 400, jsonBody: { code: 'INVALID_ATTEMPT_EVENT', error: 'Invalid source attempt event.' } };
  }
  if (!acceptsSourceReply(run, hostId, body.attempt)) {
    return { status: 409, jsonBody: { code: 'ASK_ATTEMPT_CONFLICT', error: 'Reply is not bound to the claimed source attempt.' } };
  }
  if (run.askWaitMode) {
    const member = findMemberById(run.memberId);
    if (!await canReadBoundedRun(store, run, member, { onlyHostId: hostId })) {
      return { status: 403, jsonBody: { code: 'ACL_FORBIDDEN', error: 'Forbidden' } };
    }
  }

  const receiptId = crypto.randomUUID();
  const normalized = normalizeSuperMasterAskResult({
    ...body,
    status: body.status === undefined ? 'ok' : body.status === 'pending' ? 'failed' : body.status,
    checkedAt: body.checkedAt || new Date().toISOString(),
  }, existingResults[idx]);
  const receipt = { ...normalized, receiptId,
    ...(run.askWaitMode && normalized.status !== 'ok' ? { answer: '', sources: [], error: '' } : {}) };
  const acceptsReceipt = (latest) => acceptsSourceReply(latest, hostId, body.attempt, receipt.status);
  const deadlineBound = Boolean(run.askWaitMode || body.attempt) || body.deadlineBound === true || (receipt.status !== 'ok' && Boolean(run.deadlineAt));
  const replyExpired = (latest) => {
    const deadline = Date.parse(latest?.deadlineAt || '');
    return !Number.isFinite(deadline) || deadline <= Date.now();
  };
  const conflict = (latest) => ({
    status: 409,
    jsonBody: replyExpired(latest)
      ? { code: 'ASK_TIMEOUT', error: 'Super Master ask deadline expired.' }
      : { code: 'ASK_REPLY_CONFLICT', error: 'The target is no longer accepting this reply.' },
  });
  const isTarget = (r) => sanitizeId(r.hostId) === hostId;
  const isPendingTarget = (r) => isTarget(r) && r.status === 'pending';
  const ownsReservation = (r) => isPendingTarget(r) && r.pendingReply?.id === receiptId;
  if (deadlineBound) {
    const reserved = await store.mutateSuperMasterRun(runId, (latest) => {
      if (replyExpired(latest)) {
        if (!latest.askWaitMode || !body.attempt || !acceptsSourceReply(latest, hostId, body.attempt)
          || Date.now() >= Date.parse(latest.deadlineAt) + TERMINAL_WINDOW_MS
          || !latest.results.some((r) => isTarget(r) && !r.receiptId && r.stages?.firstReplyMs === undefined)) return null;
        return { ...latest, results: latest.results.map((r) => !isTarget(r) ? r
          : { ...r, stages: { ...r.stages, firstReplyMs: askElapsed(latest), reply: 'late' } }) };
      }
      if (!acceptsReceipt(latest) || !latest.results.some((r) => isPendingTarget(r) && !r.pendingReply)) return null;
      return { ...latest, results: latest.results.map((r) => isPendingTarget(r)
        ? { ...r, pendingReply: { id: receiptId },
          ...(latest.askWaitMode ? { stages: { ...r.stages, firstReplyMs: r.stages?.firstReplyMs ?? askElapsed(latest),
            reply: 'received' } } : {}) } : r) };
    });
    if (replyExpired(reserved) || !reserved.results.some(ownsReservation)) return conflict(reserved);
    // The target stays pending until the answer payload is acknowledged by storage.
    const staged = await store.mutateSuperMasterRun(runId, (latest) => {
      if (replyExpired(latest) || !latest.results.some(ownsReservation)) return null;
      return { ...latest, results: latest.results.map((r) => ownsReservation(r)
        ? { ...r, pendingReply: { id: receiptId, receipt } } : r) };
    });
    if (replyExpired(staged) || !staged.results.some((r) => ownsReservation(r) && r.pendingReply.receipt)) {
      return conflict(staged);
    }
  }
  const updated = await store.mutateSuperMasterRun(runId, (latest) => {
    if (!acceptsReceipt(latest)) {
      if (!latest.results.some(ownsReservation)) return null;
      return { ...latest, results: latest.results.map((r) => {
        if (!ownsReservation(r)) return r;
        const { pendingReply, ...target } = r;
        return target;
      }) };
    }
    const canAccept = deadlineBound
      ? (r) => !replyExpired(latest) && ownsReservation(r) && r.pendingReply.receipt?.receiptId === receiptId
      : (r) => isTarget(r) && !r.pendingReply && !r.receiptId && (
        r.status === 'pending'
        // Pre-deadline-aware hosts can still backfill a successful answer after an API timeout.
        || (receipt.status === 'ok' && r.status === 'timeout' && [
          'Super Master overall query deadline exceeded.',
          'Super Master synchronous wait deadline exceeded.',
        ].includes(r.error))
      );
    if (!latest.results.some(canAccept)) return null;
    const next = {
      ...latest,
      results: latest.results.map((r) => !canAccept(r) ? r
        : deadlineBound ? { ...r, pendingReply: { ...r.pendingReply, promote: true } } : receipt),
    };
    if (!latest.async && !latest.completedAt) return next;
    return settleSuperMasterRun({ ...next, completedAt: '' });
  });
  if (!updated?.results.some((r) => isTarget(r) && r.receiptId === receiptId)) return conflict(updated);

  notifyRunWaiters(runId);
  const warnings = (run.async || run.completedAt) && run.superMasterSessionId
    && (!run.askWaitMode || updated.status !== 'running')
    ? await publishSuperMasterRun(store, updated, { createCard: updated.status !== 'running' })
    : [];

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { ok: true, runId, hostId, status: receipt.status, ...(warnings.length ? { warnings } : {}) },
  };
}

async function handleSuperMasterRunGet(request) {
  let member = authenticateMemberRequest(request);
  const store = getStore();
  const url = new URL(request.url || 'http://localhost/', 'http://localhost');
  const projectCaller = url.searchParams.has('projectCoordinatorSessionId')
    ? await authorizeProjectCoordinatorTool(request, store, url.searchParams) : null;
  if (projectCaller && !projectCaller.ok) return { status: projectCaller.status, jsonBody: projectCaller };
  if (!member && !projectCaller && !await authenticateHostRequestAsync(request, store)) {
    return { status: 401, jsonBody: { error: 'Unauthorized' } };
  }
  const runId = sanitizeId(request.params && request.params.runId);
  if (!runId) return { status: 400, jsonBody: { error: 'Missing runId' } };

  const run = await store.getSuperMasterRun(runId);
  if (projectCaller) {
    if (!run?.askWaitMode) return projectReceiptDenied(projectCaller.project);
    member = projectCaller.member;
  } else if (!run) return { status: 404, jsonBody: { error: 'Run not found' } };
  const scope = url.searchParams.get('superMasterSessionId');
  if (scope !== null && scope !== run.superMasterSessionId) {
    return { status: 403, jsonBody: { code: 'ASK_RUN_SCOPE_MISMATCH', error: 'Forbidden' } };
  }
  if (!member) {
    const caller = await resolveSuperMasterReadCaller(request, store, {
      body: { superMasterSessionId: run.superMasterSessionId, sourceMessageId: run.sourceMessageId },
      requireSourceMessage: true,
    });
    if (!caller.ok) return { status: caller.status, jsonBody: { error: caller.error, code: caller.code } };
    member = caller.member;
  }
  if (run.memberId !== member.memberId && (scope !== null || run.askWaitMode || member.role !== 'owner')) {
    return projectCaller ? projectReceiptDenied(projectCaller.project) : { status: 403, jsonBody: { error: 'Forbidden' } };
  }
  if (run.askWaitMode) {
    if (!await canReadBoundedRun(store, run, member, { callerProject: projectCaller?.project })) {
      return projectReceiptDenied(projectCaller?.project);
    }
  } else if (scope !== null) {
    const [session, ...checked] = await Promise.all([
      store.getSession(run.superMasterSessionId),
      ...run.results.filter((r) => r.status !== 'forbidden')
        .map(async (r) => canMemberAccessAgentNode(member, r.hostId, await store.getAgentNode(r.hostId))),
    ]);
    if (!session?.isSuperMaster || checked.includes(false)) {
      return projectReceiptDenied(projectCaller?.project);
    }
  }
  const settled = settleSuperMasterRun(run);
  const latest = settled === run ? run : await store.mutateSuperMasterRun(runId, (current) => {
    const next = settleSuperMasterRun(current);
    return next === current ? null : next;
  });
  const pending = latest.results.some((r) => r.status === 'pending');
  const warnings = !pending && latest.superMasterSessionId
    ? await publishSuperMasterRun(store, latest, { onlyIfCardMissing: Boolean(run.askWaitMode) })
    : [];
  if (warnings.includes('receipt_scope_changed')) {
    return projectReceiptDenied(projectCaller?.project);
  }
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { ok: true, pending, ...(scope !== null || projectCaller ? { receiptScopeVerified: true } : {}),
      run: buildCollabRunSummary(latest), ...(warnings.length ? { warnings } : {}) },
  };
}

async function handleSuperMasterAskTelemetry(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  const ids = new URL(request.url || 'http://localhost/', 'http://localhost').searchParams.getAll('runId');
  if (!ids.length || ids.length > 8 || ids.some((id) => !/^smr_[0-9a-f]{60}$/.test(id))) {
    return { status: 400, jsonBody: { error: 'Specify one to eight bounded ask run IDs.' } };
  }
  const store = getStore();
  const runs = await Promise.all([...new Set(ids)].map((id) => store.getSuperMasterRun(id, { readOnly: true })));
  const allowed = await Promise.all(runs.map((run) => run?.askWaitMode && canReadBoundedRun(store, run, member)));
  if (allowed.some((access) => !access)) return { status: 404, jsonBody: { error: 'Run not found' } };
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { ok: true, ...summarizeAskTelemetry(runs) },
  };
}

async function handleSuperMasterPolicyGet(request) {
  const store = getStore();
  const caller = await resolveSuperMasterReadCaller(request, store, { allowVerifier: true });
  if (!caller.ok) {
    return { status: caller.status, jsonBody: { error: caller.error, code: caller.code } };
  }
  const raw = typeof store.getSuperMasterPolicy === 'function'
    ? await store.getSuperMasterPolicy(caller.member.memberId).catch(() => null)
    : null;
  const policy = normalizeSuperMasterPolicy(raw);
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      policy,
      activeGuardCount: countActiveSuperMasterGuards(policy),
      actions: SUPER_MASTER_POLICY_ACTIONS,
    },
  };
}

async function handleSuperMasterPolicyPut(request) {
  const store = getStore();
  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.', code: 'INVALID_BODY' } };
  }
  const caller = await resolveSuperMasterCaller(request, store, { body, requireSourceMessage: false });
  if (!caller.ok) {
    return { status: caller.status, jsonBody: { error: caller.error, code: caller.code } };
  }
  const packs = body?.capabilityPacks;
  const policyInput = Array.isArray(packs) && packs.length <= MAX_CAPABILITY_PACKS ? {
    ...body,
    capabilityPacks: packs.map((pack) => {
      if (!pack || typeof pack !== 'object' || Array.isArray(pack)) return pack;
      const { repo, url, ...settings } = pack;
      return { ...settings, repo: normalizeRepo(repo || url) };
    }),
  } : body;
  const validated = validateSuperMasterPolicyInput(policyInput);
  if (!validated.ok) {
    return { status: validated.status, jsonBody: { error: validated.error, code: validated.code } };
  }
  const saved = typeof store.saveSuperMasterPolicy === 'function'
    ? await store.saveSuperMasterPolicy(caller.member.memberId, validated.policy)
    : validated.policy;
  const policy = normalizeSuperMasterPolicy(saved);
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      policy,
      activeGuardCount: countActiveSuperMasterGuards(policy),
      actions: SUPER_MASTER_POLICY_ACTIONS,
    },
  };
}

async function handleSuperMasterProactiveScan(request) {
  const store = getStore();
  const caller = await resolveSuperMasterReadCaller(request, store);
  if (!caller.ok) return { status: caller.status, jsonBody: { error: caller.error, code: caller.code } };
  return { status: 200, jsonBody: await scanSuperMasterProactive({ store, member: caller.member }) };
}

async function handleSuperMasterCadenceGet(request) {
  const store = getStore();
  const caller = await resolveSuperMasterReadCaller(request, store);
  if (!caller.ok) return { status: caller.status, jsonBody: { error: caller.error, code: caller.code } };
  return { status: 200, jsonBody: await getSuperMasterCadence({ store, member: caller.member }) };
}

async function handleSuperMasterCadencePut(request) {
  const store = getStore();
  const caller = await resolveSuperMasterCaller(request, store);
  if (!caller.ok) return { status: caller.status, jsonBody: { error: caller.error, code: caller.code } };
  if (caller.mode !== 'member') {
    return { status: 403, jsonBody: { code: 'MEMBER_REQUIRED', error: 'Only a human member may change cadence switches.' } };
  }
  let settings;
  try { settings = await request.json(); } catch {
    return { status: 400, jsonBody: { code: 'INVALID_JSON', error: 'Supply cadence boolean switches.' } };
  }
  try {
    return { status: 200, jsonBody: await setSuperMasterCadence({ store, member: caller.member, settings }) };
  } catch (error) {
    if (![400, 409].includes(error.status)) throw error;
    return { status: error.status, jsonBody: { code: 'INVALID_CADENCE_SETTINGS', error: error.message } };
  }
}

app.http('superMasterProactiveScan', {
  methods: ['GET'], authLevel: 'anonymous', route: 'super-master/proactive-scan',
  handler: handleSuperMasterProactiveScan,
});

app.http('superMasterCadenceGet', {
  methods: ['GET'], authLevel: 'anonymous', route: 'super-master/cadence',
  handler: handleSuperMasterCadenceGet,
});

app.http('superMasterCadencePut', {
  methods: ['PUT'], authLevel: 'anonymous', route: 'super-master/cadence',
  handler: handleSuperMasterCadencePut,
});

app.http('superMasterMemory', {
  methods: ['GET', 'POST'], authLevel: 'anonymous', route: 'super-master/memory', handler: handleSuperMasterMemory,
});
app.http('superMasterMemoryItem', {
  methods: ['PATCH', 'DELETE'], authLevel: 'anonymous', route: 'super-master/memory/{memoryId}', handler: handleSuperMasterMemory,
});

async function accessibleAnomalies(store, member, nodeMap) {
  const records = await store.listAnomalies();
  if (member.role === 'owner') return records;
  const sessions = new Map((await store.listSessionsForMember(member.memberId, false))
    .map((session) => [session.sessionId, session]));
  return records.filter((r) => {
    if (r.memberId && r.memberId !== member.memberId) return false;
    if (r.hostId && !canMemberAccessAgentNode(member, r.hostId, nodeMap.get(r.hostId) || null)) return false;
    if (r.sessionId && !canMemberAccessSessionRecord(member, sessions.get(r.sessionId), nodeMap)) return false;
    return Boolean(r.memberId || r.hostId || r.sessionId);
  });
}

async function compactAnomalies(store, member, nodeMap) {
  let summary;
  try { summary = summarizeAnomalies(await accessibleAnomalies(store, member, nodeMap)); }
  catch { console.warn('Optional anomaly directory summary unavailable.'); return undefined; }
  const result = { total: summary.total, recurring: summary.recurring, byCategory: summary.byCategory };
  // Keep the entire optional field below 200 UTF-8 bytes, including its key.
  if (Buffer.byteLength(JSON.stringify({ anomalies24h: result })) >= 200) result.byCategory = {};
  return result;
}

function integerParam(params, name, fallback, max) {
  const raw = params.get(name);
  const value = raw === null ? fallback : Number(raw);
  return Number.isSafeInteger(value) && value >= 1 && value <= max ? value : null;
}

async function handleSuperMasterAnomalies(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  const params = new URL(request.url || 'http://localhost').searchParams;
  const hours = integerParam(params, 'hours', 24, 168);
  const minOccurrences = integerParam(params, 'minOccurrences', 1, Number.MAX_SAFE_INTEGER);
  const category = params.get('category') || undefined;
  if (!hours || !minOccurrences || (category && !CATEGORIES.includes(category))) return { status: 400, jsonBody: { error: 'Invalid anomaly query.' } };
  const store = getStore();
  const { nodeMap } = await loadHostAndNodeMaps(store);
  return { status: 200, headers: { 'Cache-Control': 'no-store' }, jsonBody: summarizeAnomalies(
    await accessibleAnomalies(store, member, nodeMap), { hours, category, minOccurrences },
  ) };
}

async function handleSuperMasterReflection(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  const days = integerParam(new URL(request.url || 'http://localhost').searchParams, 'days', 7, 30);
  if (!days) return { status: 400, jsonBody: { error: 'days must be in 1..30.' } };
  const store = getStore();
  const { nodeMap } = await loadHostAndNodeMaps(store);
  const { workOrdersByOwner } = await loadAccessibleWorkOrders(store, member, nodeMap);
  const anomalies = summarizeAnomalies(await accessibleAnomalies(store, member, nodeMap), { hours: Math.min(days * 24, 168) });
  return { status: 200, headers: { 'Cache-Control': 'no-store' }, jsonBody: buildReflection(
    workOrdersByOwner.flatMap(({ list }) => list), anomalies, { days },
  ) };
}

async function handleSuperMasterPatrolPresets(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  const store = getStore();
  if (request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return { status: 400, jsonBody: { error: 'Invalid JSON body.' } }; }
    const preset = PRESETS.find((p) => p.taskId === body?.presetId);
    if (!preset || typeof body.timeZone !== 'string' || body.timeZone.length > 80) return { status: 400, jsonBody: { error: 'A valid presetId and IANA timeZone are required.' } };
    try { new Intl.DateTimeFormat('en', { timeZone: body.timeZone }); }
    catch { return { status: 400, jsonBody: { error: 'Invalid IANA timeZone.' } }; }
    await store.enablePatrolPreset(member.memberId, {
      ...preset, timeZone: body.timeZone, enabled: true, status: 'pending_host_installation',
      createdAt: new Date().toISOString(),
    });
  }
  return { status: 200, headers: { 'Cache-Control': 'no-store' }, jsonBody: {
    presets: PRESETS, scheduledTasks: await store.listPatrolPresets(member.memberId), boundary: BOUNDARY,
    execution: 'Install the saved template in an existing host scheduler; this API does not execute tasks or send messages.',
  } };
}

for (const [name, route, methods, handler] of [
  ['superMasterAnomalies', 'super-master/anomalies', ['GET'], handleSuperMasterAnomalies],
  ['superMasterReflection', 'super-master/reflection', ['GET'], handleSuperMasterReflection],
  ['superMasterPatrolPresets', 'super-master/patrol/presets', ['GET', 'POST'], handleSuperMasterPatrolPresets],
]) app.http(name, { route, methods, authLevel: 'anonymous', handler });

if (app.hook?.postInvocation) app.hook.postInvocation(async (invocation) => {
  try {
    const status = Number(invocation.result?.status || invocation.result?.statusCode || 200);
    if (invocation.invocationContext?.options?.trigger?.type !== 'httpTrigger') return;
    if (!invocation.error && status < 500) return;
    const route = invocation.invocationContext?.functionName || 'http';
    const input = {
      category: 'api_5xx', source: route, message: `HTTP ${invocation.error ? 500 : status}`,
      sample: invocation.error?.message || `HTTP ${status}`,
    };
    await recordAnomaly(getStore(), input);
    if (/game/i.test(route)) await recordAnomaly(getStore(), { ...input, category: 'game_fallback' });
  } catch {}
});

app.http('superMasterDirectory', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'super-master/directory',
  handler: handleSuperMasterDirectory,
});

app.http('superMasterPullRequests', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'super-master/pull-requests',
  handler: handleSuperMasterPullRequests,
});

app.http('superMasterGithubAuth', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'super-master/github-auth',
  handler: handleSuperMasterGithubAuth,
});

app.http('superMasterWorkOrders', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'super-master/work-orders',
  handler: handleSuperMasterWorkOrders,
});

app.http('ledgerOrderIssue', {
  methods: ['GET', 'PUT'],
  authLevel: 'anonymous',
  route: 'super-master/work-orders/{roomId}/{workOrderId}/github-issue',
  handler: handleLedgerOrderIssue,
});

app.http('ledgerIssueLookup', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'super-master/work-orders/github-issue',
  handler: handleLedgerIssueLookup,
});

app.http('superMasterWorkOrderDecision', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'super-master/work-orders/{workOrderId}/decision',
  handler: handleSuperMasterWorkOrderDecision,
});

app.http('superMasterWorkOrdersBulkResolve', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'super-master/work-orders/bulk-resolve',
  handler: handleSuperMasterWorkOrdersBulkResolve,
});

app.http('superMasterPolicyGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'super-master/policy',
  handler: handleSuperMasterPolicyGet,
});

app.http('superMasterPolicyPut', {
  methods: ['PUT'],
  authLevel: 'anonymous',
  route: 'super-master/policy',
  handler: handleSuperMasterPolicyPut,
});

app.http('superMasterAsk', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'super-master/ask',
  handler: handleSuperMasterAsk,
});

app.http('superMasterBoundedAsk', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'super-master/ask-bounded',
  handler: (request, context) => handleSuperMasterAsk(request, context, true),
});

app.http('superMasterRunReply', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'super-master/runs/{runId}/reply',
  handler: handleSuperMasterRunReply,
});

app.http('superMasterHandoverBriefEvent', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'super-master/session/{sessionId}/handover-brief',
  handler: async (request) => {
    const store = getStore();
    const auth = await authenticateHostRequestAsync(request, store);
    if (!auth) return { status: 401, jsonBody: { error: 'Invalid host token.' } };
    const sessionId = sanitizeId(request.params?.sessionId);
    let body;
    try { body = await request.json(); } catch {
      return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
    }
    if (!sessionId || !body || typeof body !== 'object' || Array.isArray(body)) {
      return { status: 400, jsonBody: { error: 'Invalid Brief event.' } };
    }
    const accepted = await require('../lib/superMasterHandover').recordBriefEvent(store, sessionId, auth.hostId, body);
    return accepted ? { status: 200, headers: { 'Cache-Control': 'no-store' }, jsonBody: { ok: true, ...accepted } }
      : { status: 409, jsonBody: { error: 'Brief generation lease is not active for this host.' } };
  },
});

async function handleSuperMasterReasoningTelemetry(request) {
  const member = authenticateMemberRequest(request);
  if (!member) {
    return { status: 401, jsonBody: { error: 'Unauthorized', code: 'UNAUTHORIZED' } };
  }
  const store = getStore();
  const rawLimit = Number(request.query && typeof request.query.get === 'function' ? request.query.get('limit') : undefined);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
    : 100;

  const sessions = await store.listSessionsForMember(member.memberId, false);
  const smSessions = (sessions || [])
    .filter((s) => s && s.memberId === member.memberId && s.isSuperMaster
      && !s.hidden && !['super_master_verifier', 'super_master_lead_triage'].includes(s.sessionRole))
    .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))
    .slice(0, 4);

  const collected = [];
  let remaining = limit;
  for (const sm of smSessions) {
    if (remaining <= 0) break;
    const msgs = typeof store.listMessagePage === 'function'
      ? ((await store.listMessagePage(sm.sessionId, { limit: remaining }))?.messages || [])
      : (typeof store.listMessages === 'function' ? await store.listMessages(sm.sessionId, remaining) : []);
    if (msgs.length > 0) {
      collected.push(...msgs);
      remaining -= msgs.length;
    }
  }
  const ordered = collected
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
    .slice(-limit);
  const summary = summarizeReasoningTelemetry(ordered);

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: true,
      sampleWindow: limit,
      scannedMessages: ordered.length,
      summary,
    },
  };
}

app.http('superMasterReasoningTelemetry', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'super-master/reasoning-telemetry',
  handler: handleSuperMasterReasoningTelemetry,
});

app.http('superMasterRunGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'super-master/runs/{runId}',
  handler: handleSuperMasterRunGet,
});

app.http('superMasterAskTelemetry', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'super-master/ask-telemetry',
  handler: handleSuperMasterAskTelemetry,
});

module.exports = {
  handleSuperMasterProactiveScan,
  handleSuperMasterCadenceGet,
  handleSuperMasterCadencePut,
  handleSuperMasterMemory,
  handleSuperMasterAnomalies,
  handleSuperMasterReflection,
  handleSuperMasterPatrolPresets,
  handleSuperMasterDirectory,
  handleSuperMasterPullRequests,
  handleSuperMasterGithubAuth,
  handleSuperMasterWorkOrders,
  handleLedgerOrderIssue,
  handleLedgerIssueLookup,
  handleSuperMasterWorkOrderDecision,
  handleSuperMasterWorkOrdersBulkResolve,
  handleSuperMasterPolicyGet,
  handleSuperMasterPolicyPut,
  handleSuperMasterReasoningTelemetry,
  handleSuperMasterAsk,
  handleSuperMasterAskTelemetry,
  handleSuperMasterRunReply,
  handleSuperMasterRunGet,
};
