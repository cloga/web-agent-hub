'use strict';

const crypto = require('node:crypto');
const { app } = require('@azure/functions');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessAgentNode,
  findMemberById,
  loadMembers,
} = require('../lib/auth');
const {
  EVENT_TYPES,
  buildEnvelope,
  hostGroup,
  sanitizeId,
  sessionGroup,
  memberGroup,
} = require('../lib/protocol');
const { getStore } = require('../lib/store');
const {
  MAX_MEMORY_ITEMS, MAX_MEMORY_PROMPT_CHARS, MEMORY_CATEGORIES,
  saveSuperMasterMemory, sortSuperMasterMemory, formatSuperMasterMemoryBlock,
} = require('../lib/superMasterMemory');
const { sendToGroup } = require('../lib/webPubSub');
const { azureDirectorySummary } = require('../lib/azureAuth');
const { githubDirectorySummary } = require('../lib/githubAuth');
const {
  mergeAgentWithHeartbeat,
  loadGithubReadinessBindings,
} = require('./hosts');
const { matchWorkspaceForRepo } = require('../lib/groupChat');
const { validateWorkspaceQueries, workspaceFingerprint, selectAskWorkspaceRoutes } = require('../lib/askWorkspaceRouting');
const {
  resolveDerivedRoleReasoningEffort,
  summarizeReasoningTelemetry,
} = require('../lib/superMasterReasoning');
const {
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
const { VERIFIER_ROLE } = require('../lib/superMasterVerifier');
const { LEAD_TRIAGE_ROLE } = require('../lib/leadTriage');
const { scanSuperMasterProactive } = require('../lib/superMasterProactive');
const {
  getSuperMasterCadence, setSuperMasterCadence,
} = require('../lib/superMasterCadence');
const { CATEGORIES, summarizeAnomalies, recordAnomaly } = require('../lib/anomalyInbox');
const { PRESETS, BOUNDARY, buildReflection } = require('../lib/autonomousPatrol');
const {
  BUCKETS, classifyWorkOrder, countWorkOrderBuckets, workOrderInboxState, validateHumanDecision, humanDecisionStateError,
  isInternalWorkOrder, projectWorkOrderInbox, hasLiveWork, hasHumanBoundary, TERMINAL_STATUSES,
  failureReferenceTime, normalizeReleaseStatus,
} = require('../lib/workOrderInbox');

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

function canMemberAccessSessionRecord(member, session, nodeMap) {
  if (!member || !session) return false;
  if (session.memberId !== member.memberId && member.role !== 'owner') {
    return false;
  }
  if (session.kind === 'room') {
    const participants = Array.isArray(session.participants) ? session.participants : [];
    const cfgs = (session.participantConfigs && typeof session.participantConfigs === 'object')
      ? session.participantConfigs
      : {};
    if (participants.length === 0) return true;
    return participants.some((pid) => {
      const cfg = cfgs[pid];
      const hid = (cfg && cfg.hostId) ? sanitizeId(cfg.hostId) : sanitizeId(pid);
      return canMemberAccessAgentNode(member, hid, nodeMap.get(hid) || null);
    });
  }
  return canMemberAccessAgentNode(member, session.hostId, nodeMap.get(session.hostId) || null);
}

async function resolveSuperMasterCaller(request, store, { body = null, requireSourceMessage = false, allowVerifier = false } = {}) {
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
  if (smSession.sessionRole === LEAD_TRIAGE_ROLE) {
    return { ok: false, status: 403, code: 'LEAD_TRIAGE_SCOPE_DENIED', error: 'Lead triage is limited to its bound work order.' };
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

async function loadHostAndNodeMaps(store) {
  const [heartbeats, agentNodes] = await Promise.all([
    store.listHosts(),
    typeof store.listAgentNodes === 'function' ? store.listAgentNodes() : [],
  ]);
  const hbMap = new Map(heartbeats.map((h) => [h.hostId, h]));
  const nodeMap = new Map(agentNodes.map((n) => [n.agentId, n]));
  return { hbMap, nodeMap };
}

const TERMINAL_WORK_ORDER_STATUSES = new Set([
  'done', 'completed', 'partial', 'blocked', 'offline', 'timed_out', 'failed',
  'error', 'stopped', 'cancelled', 'canceled',
]);
const PENDING_WORK_ORDER_VERIFICATIONS = new Set(['pending_verification', 'preparing', 'verifying']);

async function loadAccessibleWorkOrders(store, member, nodeMap, allSessions) {
  const sessions = allSessions || await store.listSessionsForMember(member.memberId, member.role === 'owner');
  const accessibleSessions = sessions.filter((session) => (
    ![VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(session.sessionRole) && canMemberAccessSessionRecord(member, session, nodeMap)
  ));
  const workOrdersByOwner = await Promise.all(
    accessibleSessions.filter((session) => session.kind === 'room' || session.isSuperMaster).map(async (ownerSession) => ({
      ownerSession,
      list: await store.listWorkOrders(ownerSession.sessionId, 200, { includeAll: true }),
    })),
  );
  return { accessibleSessions, workOrdersByOwner };
}

function workOrderTargetIds(order) {
  return [...new Set([
    order.targetHostId, ...(order.targetHostIds || []),
    ...(order.targets || []).map((target) => target.hostId),
    ...Object.keys(order.nodes || {}), ...Object.values(order.nodes || {}).map((node) => node?.hostId),
  ].filter(Boolean))];
}

function canAccessWorkOrder(member, order, nodeMap) {
  return workOrderTargetIds(order).every((id) => canMemberAccessAgentNode(member, id, nodeMap.get(id) || null));
}

async function loadInboxRecords(store, member, nodeMap) {
  const { workOrdersByOwner } = await loadAccessibleWorkOrders(store, member, nodeMap);
  const records = [];
  const seen = new Set();
  for (const { ownerSession, list } of workOrdersByOwner) {
    for (const wo of list) {
      const key = `${ownerSession.sessionId}/${wo?.workOrderId}`;
      if (!wo?.workOrderId || seen.has(key) || isInternalWorkOrder(wo) || !canAccessWorkOrder(member, wo, nodeMap)) continue;
      seen.add(key);
      records.push({ ownerSession, order: {
        ...wo, roomId: ownerSession.sessionId,
        ownerKind: ownerSession.isSuperMaster || wo.ownerKind === 'super_master' ? 'super_master' : 'room',
        projectRepo: wo.projectRepo || wo.configSnapshot?.projectRepo || ownerSession.projectRepo || '',
      } });
    }
  }
  return records;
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
  const ownerKind = ownerSession.isSuperMaster || wo.ownerKind === 'super_master' ? 'super_master' : 'room';
  return {
    workOrderId: wo.workOrderId,
    ownerKind,
    origin: wo.dispatchedBySuperMasterSessionId || ownerKind === 'super_master' ? 'super_master' : 'room',
    roomId: ownerSession.sessionId,
    roomTitle: ownerKind === 'room' ? (ownerSession.title || 'Group Chat') : '',
    projectRepo: (wo.configSnapshot && wo.configSnapshot.projectRepo && wo.configSnapshot.projectRepo.repo)
      || (ownerSession.projectRepo && ownerSession.projectRepo.repo) || '',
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
    ...(Number.isFinite(Number(wo.verificationAttempts)) ? { verificationAttempts: Number(wo.verificationAttempts) } : {}),
    ...(wo.verifiedAt ? { verifiedAt: wo.verifiedAt } : {}),
    attemptCount: Math.max(0, Number(wo.attemptCount) || 0, ...Object.values(nodes).map((node) => Number(node && node.attempt) || 0)),
    summary: String(wo.resultPreview || wo.summary || primaryTarget.summary
      || firstNode.latestAppendPreview || firstNode.resultPreview || firstNode.error || ''),
    error: String(wo.error || firstNode.error || ''),
    createdAt: wo.createdAt || '',
    updatedAt: wo.updatedAt || wo.createdAt || '',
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
    escalationMeta: wo.escalationMeta || null,
    verificationEvidence: wo.verificationEvidence || '',
    verificationHistory: wo.verificationHistory || [],
    verificationRunId: wo.verificationRunId || '',
    verificationReworkPending: wo.verificationReworkPending === true,
    acceptanceCriteria: wo.acceptanceCriteria || [],
    releaseStatus: normalizeReleaseStatus(wo),
  };
}

function sortWorkOrderSummaries(orders) {
  return orders.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    || String(a.workOrderId).localeCompare(String(b.workOrderId)));
}

async function handleSuperMasterWorkOrders(request, context) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized', code: 'UNAUTHORIZED' } };
  const params = new URL(request.url || 'http://localhost/', 'http://localhost').searchParams;
  const limit = Number(params.get('limit') ?? 50);
  const offset = Number(params.get('offset') ?? 0);
  const status = params.get('status') || 'all';
  const bucket = params.get('bucket') || 'all';
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100
    || !Number.isSafeInteger(offset) || offset < 0
    || !['all', 'active', 'pending_verification', 'terminal'].includes(status)
    || !['all', ...BUCKETS].includes(bucket)) {
    return { status: 400, jsonBody: { error: 'Use limit=1..100, offset>=0 and a supported status.', code: 'INVALID_LEDGER_QUERY' } };
  }
  const generatedAt = new Date().toISOString();
  try {
    const store = getStore();
    const nodeMap = new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
    const records = projectInboxRecords(await loadInboxRecords(store, member, nodeMap), Date.parse(generatedAt));
    const orders = [];
    const accessibleOrders = [];
    for (const { ownerSession, order: wo, projection } of records) {
        accessibleOrders.push(projection);
        const pending = PENDING_WORK_ORDER_VERIFICATIONS.has(wo.verificationStatus);
        const terminal = TERMINAL_WORK_ORDER_STATUSES.has(String(wo.status || 'queued').toLowerCase()) && !pending;
        if (status === 'pending_verification' && !pending) continue;
        if (status === 'terminal' && !terminal) continue;
        if (status === 'active' && (terminal || pending)) continue;
        if (bucket !== 'all' && projection.bucket !== bucket) continue;
        orders.push(summarizeWorkOrder(ownerSession, wo, projection));
    }
    sortWorkOrderSummaries(orders);
    const total = orders.length;
    const workOrders = orders.slice(offset, offset + limit);
    const snapshotKey = crypto.createHash('sha256')
      .update(JSON.stringify(orders.map(({ roomId, workOrderId }) => [roomId, workOrderId])))
      .digest('hex');
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        generatedAt,
        counts: countWorkOrderBuckets(accessibleOrders, Date.parse(generatedAt)),
        workOrders, total, limit, offset, hasMore: offset + workOrders.length < total, snapshotKey,
      },
    };
  } catch (error) {
    context?.error?.('Global work-order ledger unavailable', error);
    return {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { error: 'Task ledger unavailable. Retry the request.', code: 'WORK_ORDER_LEDGER_UNAVAILABLE' },
    };
  }
}

async function broadcastHumanDecision(workOrder, context, memberIds, signal) {
  // Supersession evidence is member-scoped; shared broadcasts must not expose a hidden successor.
  const { bucket, autoArchivedReason, supersededByWorkOrderId, staleEligible, decisionBrief, ...sharedOrder } = workOrder;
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
  let syncPending = false;
  for (let index = 0; index < orders.length; index += 8) {
    if (signal.aborted) return true;
    const results = await Promise.all(orders.slice(index, index + 8).map(async ({ roomId, workOrderId }) => {
      try {
        const [session, order, nodes] = await Promise.all([
          store.getSession(roomId), store.getWorkOrder(roomId, workOrderId), store.listAgentNodes(),
        ]);
        if (signal.aborted) return true;
        const nodeMap = new Map(nodes.map((node) => [node.agentId, node]));
        if (!session || !order || order.roomId !== roomId || session.sessionRole === VERIFIER_ROLE || !(session.kind === 'room' || session.isSuperMaster)
          || !canMemberAccessSessionRecord(member, session, nodeMap) || !canAccessWorkOrder(member, order, nodeMap)) {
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
  const order = {
    ...latest, roomId: session.sessionId,
    ownerKind: session.isSuperMaster || latest.ownerKind === 'super_master' ? 'super_master' : 'room',
    projectRepo: latest.projectRepo || latest.configSnapshot?.projectRepo || session.projectRepo || '',
  };
  const others = records.filter((record) => record.order.roomId !== order.roomId || record.order.workOrderId !== order.workOrderId);
  return projectWorkOrderInbox([...others.map((record) => record.order), order])
    .find((record) => record.roomId === order.roomId && record.workOrderId === order.workOrderId);
}

function bulkStateError(order, projection, scope) {
  if (isInternalWorkOrder(order) || hasLiveWork(order) || !TERMINAL_STATUSES.has(order.status)
    || (order.humanDecisions || []).some((decision) => decision.status === 'pending')) {
    return { status: 409, code: 'WORK_ORDER_STILL_ACTIVE', error: 'Only stopped user work orders can be archived.' };
  }
  if (scope === 'stale' && (!projection?.staleEligible || hasHumanBoundary(order))) {
    return { status: 409, code: 'STALE_SCOPE_INELIGIBLE', error: 'This order requires review and cannot be archived as stale.' };
  }
  if (order.pendingHumanApproval) {
    return { status: 409, code: 'APPROVAL_PENDING', error: 'Review the pending approval individually.' };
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
    || !['stale', 'ids'].includes(body.scope)
    || (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 2000))
    || (body.scope === 'stale' && body.workOrderIds !== undefined)
    || (body.scope === 'ids' && (!Array.isArray(body.workOrderIds) || body.workOrderIds.length < 1 || body.workOrderIds.length > 100
      || new Set(body.workOrderIds).size !== body.workOrderIds.length
      || body.workOrderIds.some((id) => typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id))))) {
    return { status: 400, jsonBody: { error: 'Provide an idempotencyKey (8..128 word characters or hyphens), scope=stale or scope=ids with 1..100 unique workOrderIds, and an optional note of at most 2000 characters.', code: 'INVALID_BULK_RESOLVE' } };
  }
  const workOrders = [], notifications = [];
  let resolvedCount = 0, alreadyResolvedCount = 0;
  let store, failure, remainingCount = 0;
  try {
    store = getStore();
    const nodeMap = new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
    const records = projectInboxRecords(await loadInboxRecords(store, member, nodeMap));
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
    if (replay.length && body.scope === 'ids' && replay.length + reservedNoops !== body.workOrderIds.length) {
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
      const { workOrdersByOwner } = await loadAccessibleWorkOrders(store, member, nodeMap);
      for (const id of body.workOrderIds) {
        const matches = records.filter(({ order }) => order.workOrderId === id);
        if (matches.length !== 1) {
          const denied = workOrdersByOwner.some(({ list }) => list.some((order) => order.workOrderId === id));
          return { status: denied ? 403 : 404, jsonBody: { code: denied ? 'FORBIDDEN' : 'NOT_FOUND', error: 'A requested work order is unavailable.' } };
        }
        selected.push(matches[0]);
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
      const record = records.find(({ order }) => order.roomId === entry.roomId && order.workOrderId === entry.workOrderId);
      if (!record) return { status: 403, jsonBody: { code: 'FORBIDDEN', error: 'A previously selected work order is no longer accessible.', refreshRequired: true } };
      selected.push({ ...record, reserved: entry });
    }
    if (body.scope === 'stale') {
      remainingCount = records.filter(({ projection }) => projection.staleEligible && !projection.humanResolvedAt
        && !reservation.selection.some((entry) => entry.roomId === projection.roomId && entry.workOrderId === projection.workOrderId)).length;
    }
    for (const { ownerSession, order: reviewed, reserved } of selected) {
      const claim = await store.mutateWorkOrder(reviewed.roomId, reviewed.workOrderId, async (latest) => {
        const freshNodes = new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
        const session = await store.getSession(reviewed.roomId);
        if (!session || session.sessionRole === VERIFIER_ROLE || !(session.kind === 'room' || session.isSuperMaster)
          || latest.roomId !== reviewed.roomId || !canMemberAccessSessionRecord(member, session, freshNodes)
          || !canAccessWorkOrder(member, latest, freshNodes)) {
          return { abort: true, result: { error: { status: 403, code: 'FORBIDDEN', error: 'Work-order access changed.' } } };
        }
        const previous = previousDecision(latest);
        if (previous) {
          if (previous.fingerprint !== fingerprint) return { abort: true, result: { error: { status: 409, code: 'IDEMPOTENCY_CONFLICT', error: 'Use a new request key for a different archive request.' } } };
          return { abort: true, result: { alreadyResolved: true } };
        }
        if (reserved.alreadyResolved) return { abort: true, result: { alreadyResolved: true } };
        const projection = body.scope === 'stale' ? await contextualInboxOrder(store, member, freshNodes, session, latest) : null;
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
      const freshNodes = new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
      const projection = await contextualInboxOrder(store, member, freshNodes, ownerSession, claim.workOrder);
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
  return { status: 200, headers: { 'Cache-Control': 'no-store' }, jsonBody: { workOrders, resolvedCount, alreadyResolvedCount, syncPending, remainingCount } };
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
    if (!session || session.sessionRole === VERIFIER_ROLE
      || !(session.kind === 'room' || session.isSuperMaster)
      || !canMemberAccessSessionRecord(member, session, nodeMap)) {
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
      if (!currentSession || currentSession.sessionRole === VERIFIER_ROLE
        || !canMemberAccessSessionRecord(member, currentSession, currentNodes)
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
      return { patch: {
        ...fields, humanDecisionVersion: (latest.humanDecisionVersion || 0) + 1,
        humanDecisions: [...(latest.humanDecisions || []), decision],
      }, result: { decision } };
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

async function handleSuperMasterDirectory(request) {
  const store = getStore();
  const auth = await resolveSuperMasterCaller(request, store, { requireSourceMessage: false, allowVerifier: true });
  if (!auth.ok) {
    return { status: auth.status, jsonBody: { error: auth.error, code: auth.code } };
  }
  const member = auth.member;
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const [{ hbMap, nodeMap }, allSessions, githubConfig] = await Promise.all([
    loadHostAndNodeMaps(store),
    store.listSessionsForMember(member.memberId, member.role === 'owner'),
    loadGithubReadinessBindings(store, member),
  ]);
  const readonlyFailures = await loadReadonlyCapabilityFailures(store, member.memberId, allSessions);

  // 1. Agent capability cards (strictly ACL-filtered)
  const allHostIds = Array.from(new Set([...nodeMap.keys(), ...hbMap.keys()]));
  const agents = [];
  const scheduledTasks = [];
  for (const id of allHostIds) {
    const node = nodeMap.get(id) || null;
    if (!canMemberAccessAgentNode(member, id, node)) continue;
    const merged = mergeAgentWithHeartbeat(node, hbMap.get(id) || null, now, member, githubConfig);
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
      lastSeenAt: merged.lastSeenAt,
      version: merged.version,
      recommendedVersion: merged.recommendedVersion,
      updateAvailable: merged.updateAvailable,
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
  const groups = [];
  const activeWorkOrders = [];
  const referenceableSessions = [];

  const seenWorkOrderIds = new Set();
  for (const { ownerSession, list } of workOrdersByOwner) {
    const isRoomOwner = ownerSession.kind === 'room';
    if (isRoomOwner) {
      const activeCount = list.filter((w) => w && ['queued', 'running', 'retrying'].includes(String(w.status || '').toLowerCase())).length;
      groups.push({
        sessionId: ownerSession.sessionId,
        title: ownerSession.title || 'Group Chat',
        projectRepo: ownerSession.projectRepo || null,
        participants: Array.isArray(ownerSession.participants) ? ownerSession.participants : [],
        leadHostId: ownerSession.leadHostId || '',
        stopped: Boolean(ownerSession.activeHopChain && ownerSession.activeHopChain.stopped),
        updatedAt: ownerSession.updatedAt || ownerSession.createdAt || '',
        activeWorkOrderCount: activeCount,
        totalWorkOrderCount: list.length,
      });
    }

    for (const wo of list) {
      if (!wo || !wo.workOrderId) continue;
      if (seenWorkOrderIds.has(wo.workOrderId)) continue;
      seenWorkOrderIds.add(wo.workOrderId);
      const summary = summarizeWorkOrder(ownerSession, wo);
      const pointerKeys = [
        'workOrderId', 'roomId', 'title', 'status', 'ownerKind', 'origin', 'projectRepo',
        'targetHostId', 'targetHostIds', 'verificationStatus', 'dispatchedBySuperMasterSessionId', 'updatedAt',
      ];
      const pointer = Object.fromEntries(pointerKeys.filter((key) => summary[key] !== undefined)
        .map((key) => [key, summary[key]]));
      pointer.title = Array.from(summary.title).slice(0, 80).join('');
      if (summary.summary) pointer.summary = Array.from(summary.summary).slice(0, 60).join('');
      activeWorkOrders.push(pointer);
    }
  }

  sortWorkOrderSummaries(activeWorkOrders);
  const terminalStatuses = TERMINAL_WORK_ORDER_STATUSES;
  let terminalCount = 0;
  const directoryWorkOrders = activeWorkOrders.filter((w) => (
    ['pending_verification', 'preparing', 'verifying'].includes(w.verificationStatus)
    || !terminalStatuses.has(String(w.status).toLowerCase())
    || terminalCount++ < 15
  ));
  const delegatedWorkOrders = directoryWorkOrders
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
  const searchParams = new URL(request.url || 'http://localhost/', 'http://localhost').searchParams;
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
    generatedAt: nowIso,
    memberId: member.memberId,
    policy,
    activeGuardCount,
    ...(ledgerView ? { view: 'ledger' } : { policyActions: SUPER_MASTER_POLICY_ACTIONS }),
    agents: ledgerView ? [] : agents,
    groups: ledgerView ? [] : groups,
    scheduledTasks: ledgerView ? [] : scheduledTasks,
    serverTasks: (await getSuperMasterCadence({ store, member })).tasks,
    activeWorkOrders: directoryWorkOrders,
    delegatedWorkOrders,
    pendingVerifications,
    referenceableSessions,
    workOrderSummariesCompacted: true,
    ...(directoryWorkOrders.length < activeWorkOrders.length ? { workOrderHistoryTruncated: true } : {}),
  };
  if (!compactSuperMasterDirectory(jsonBody, terminalStatuses)) {
    return {
      status: 413,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        error: 'Online capabilities and live work-order pointers exceed 25KB; no incomplete directory returned. Use scoped work-order lists or get_task_status.',
        code: 'DIRECTORY_BUDGET_EXCEEDED',
        requiredBytes: Buffer.byteLength(JSON.stringify(jsonBody)),
      },
    };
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
  const now = new Date().toISOString();
  const deadline = Date.parse(run.deadlineAt || '') || Date.parse(run.createdAt) + (run.overallTimeoutMs || 25000);
  const expired = Date.now() >= deadline;
  const results = run.results.map((r) => {
    if (r.status !== 'pending' || !expired) return r;
    const { pendingReply: _pendingReply, ...target } = r;
    return { ...target, status: 'timeout', error: 'Super Master overall query deadline exceeded.', checkedAt: now };
  });
  const pending = results.some((r) => r.status === 'pending');
  return {
    ...run,
    results,
    status: pending ? 'running' : results.every((r) => r.status === 'ok') ? 'completed' : 'partial',
    completedAt: pending ? '' : run.completedAt || now,
  };
}

async function publishSuperMasterRun(store, run, { createCard = true, context = console } = {}) {
  const summary = buildAskCardSummary(await projectAuthorizedAskResults(store, run));
  const deadline = Date.now() + 2000;
  const notifications = await Promise.allSettled([
    withAskDeadline(async () => {
      const messageId = `smrun_${run.runId}`;
      const existing = await store.getMessage(run.superMasterSessionId, messageId)
        || (!run.async && (await store.listMessages(run.superMasterSessionId, 200))
          .find((m) => m.superMasterRun?.runId === run.runId));
      if (!createCard && !existing) return;
      await store.appendMessage(run.superMasterSessionId, {
        ...existing,
        messageId: existing?.messageId || messageId,
        createdAt: existing?.createdAt || run.createdAt,
        role: 'system',
        senderType: 'system',
        senderName: 'Super Master 协作核查',
        content: summary.unavailableCount > 0
          ? `Super Master 已向 ${summary.checkedCount} 个来源发起只读核查（${summary.okCount} 个返回，${summary.unavailableCount} 个离线/未登录/超时）。`
          : `Super Master 已完成 ${summary.checkedCount} 个来源的只读核查。`,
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
    if (outcome.status === 'rejected') return [`${i === 0 ? 'card' : 'live_update'}: ${outcome.reason.message || outcome.reason}`];
    if (i === 1 && !outcome.value?.sent) return [`live_update: ${outcome.value?.reason || outcome.value?.error || 'delivery failed'}`];
    return [];
  });
  if (warnings.length) (context.warn || context.log).call(context, 'Super Master notification warnings', warnings);
  return warnings;
}

function askWorkspaceDispatch(target, validated, prompt) {
  if (!target.workspaceScopes) return {
    question: validated.question,
    prompt: prompt || buildSuperMasterAskPrompt(validated),
    purpose: validated.purpose,
  };
  return {
    workspaceScopes: target.workspaceScopes.map(({ question, ...scope }) => ({
      ...scope,
      prompt: buildSuperMasterAskPrompt({ question, projectRepo: scope.projectRepo }),
    })),
  };
}

async function handleSuperMasterAsk(request, context = console) {
  const startedAt = Date.now();
  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.', code: 'INVALID_BODY' } };
  }

  const store = getStore();
  const auth = await resolveSuperMasterCaller(request, store, { body, requireSourceMessage: true, allowVerifier: true });
  if (!auth.ok) {
    return { status: auth.status, jsonBody: { error: auth.error, code: auth.code } };
  }

  const validated = validateSuperMasterAskPayload(body);
  if (!validated.ok) {
    return { status: validated.status, jsonBody: { error: validated.error, code: validated.code } };
  }
  const scoped = validateWorkspaceQueries(body);
  if (!scoped.ok || (scoped.queries.length && body.targets != null
    && (!Array.isArray(body.targets) || body.targets.length > 8
      || body.targets.some((id) => typeof id !== 'string' || !id || sanitizeId(id) !== id)))) {
    return { status: 400, jsonBody: { error: 'Invalid workspace queries or unsupported combination with MCP or legacy bindings.', code: 'INVALID_WORKSPACE_QUERIES' } };
  }
  for (const query of scoped.queries) {
    const checked = validateSuperMasterAskPayload({ ...body, question: query.question });
    if (!checked.ok) return { status: checked.status, jsonBody: { error: checked.error, code: checked.code } };
  }
  const workspaceScopeRequired = scoped.queries.length > 0
    || Boolean(!validated.requiredMcp && (validated.projectRepo || validated.workspaceId));
  const deadline = startedAt + validated.timeoutMs;

  const member = auth.member;
  const smSession = auth.superMasterSession;
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const { hbMap, nodeMap } = await loadHostAndNodeMaps(store);
  const readonlyFailures = await loadReadonlyCapabilityFailures(store, member.memberId);
  let scopedRoutes = null;
  if (scoped.queries.length) {
    const searchHosts = validated.targets.length ? validated.targets : [...new Set([...nodeMap.keys(), ...hbMap.keys()])];
    const catalog = searchHosts.flatMap((hostId) => {
      const node = nodeMap.get(hostId);
      const heartbeat = hbMap.get(hostId);
      if ((!node && !heartbeat) || !canMemberAccessAgentNode(member, hostId, node)) return [];
      const host = mergeAgentWithHeartbeat(node, heartbeat, now, member);
      return host.workspaceTree.filter((workspace) => workspace.workspaceId && workspace.path)
        .map((workspace) => ({
          hostId, workspace, online: host.online,
          supportsScope: heartbeat?.askWorkspaceScope === 1
            && resolveReadonlyCapability(host, readonlyFailures.get(hostId)).readonlyCapable !== false,
        }));
    });
    const route = selectAskWorkspaceRoutes(scoped.queries, catalog);
    if (!route.ok) return {
      status: 409,
      jsonBody: {
        error: 'The requested workspace scope is unavailable, ambiguous, duplicate, or unsupported.',
        code: route.code,
        ...(route.workspaceMap ? { workspaceMap: route.workspaceMap } : {}),
      },
    };
    scopedRoutes = route.scopes;
    validated.targets = [...scopedRoutes.keys()];
  }

  const runId = `smr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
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
      results.push(normalizeSuperMasterAskResult({
        status: 'failed',
        error: '目标节点不支持只读隔离：需要可用的 Copilot SDK 或 DSH scoped tools 支持，请选择其他节点。',
        checkedAt: nowIso,
      }, { hostId: targetHostId, displayName: merged.displayName }));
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

    let matchedWorkspace = null;
    if (validated.projectRepo || validated.workspaceId) {
      const wsCheck = resolveAskTargetWorkspace(merged, validated);
      if (!wsCheck.ok) {
        results.push(normalizeSuperMasterAskResult({
          status: 'failed',
          error: wsCheck.error,
          checkedAt: nowIso,
        }, { hostId: targetHostId, displayName: merged.displayName }));
        continue;
      }
      matchedWorkspace = wsCheck.workspace;
    }
    if (matchedWorkspace && !validated.requiredMcp && hbMap.get(targetHostId)?.askWorkspaceScope !== 1) {
      results.push(normalizeSuperMasterAskResult({
        status: 'failed',
        error: 'The target host does not support authorized workspace reads.',
        checkedAt: nowIso,
      }, { hostId: targetHostId, displayName: merged.displayName }));
      continue;
    }
    const workspaceScopes = scopedRoutes?.get(targetHostId)
      || (matchedWorkspace && !validated.requiredMcp ? [{
        workspaceId: String(matchedWorkspace.workspaceId),
        projectRepo: matchedWorkspace.git?.repo || '',
        fingerprint: workspaceFingerprint(matchedWorkspace),
        paths: ['.'],
        question: validated.question,
      }] : null);

    results.push({
      hostId: targetHostId,
      displayName: merged.displayName,
      status: 'pending',
      answer: '',
      sources: [],
      error: '',
      checkedAt: nowIso,
    });
    toDispatch.push({
      hostId: targetHostId,
      displayName: merged.displayName,
      ...(workspaceScopes ? { workspaceScopes } : {}),
      ...(matchedWorkspace && !workspaceScopes ? {
        workspaceId: String(matchedWorkspace.workspaceId),
        workspacePath: String(matchedWorkspace.path).trim(),
        projectRepo: validated.projectRepo || (matchedWorkspace.git && matchedWorkspace.git.repo) || '',
      } : {}),
    });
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

  const scopedTargets = toDispatch.filter((target) => target.workspaceScopes);
  const runRecord = await store.saveSuperMasterRun({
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
    ...(workspaceScopeRequired ? { workspaceScopeRequired: true } : {}),
    ...(scopedTargets.length ? {
      workspaceScopeBindings: Object.fromEntries(scopedTargets.map(({ hostId, workspaceScopes }) =>
        [hostId, workspaceScopes.map(({ workspaceId, fingerprint }) => ({ workspaceId, fingerprint }))])),
    } : {}),
    status: toDispatch.length > 0 ? 'running' : 'partial',
    results,
    createdAt: nowIso,
    completedAt: toDispatch.length > 0 ? '' : nowIso,
    deadlineAt: new Date(deadline).toISOString(),
    ...(validated.async ? {
      async: true,
      overallTimeoutMs: validated.overallTimeoutMs,
    } : {}),
  });

  const askBudget = {
    requiredMcp: validated.requiredMcp,
    timeoutMs: validated.timeoutMs,
    deadlineAt: runRecord.deadlineAt,
    reasoningEffort: resolvedAskEffort,
  };
  if (validated.async) {
    const dispatchDeadline = Math.min(deadline, Date.now() + 3000);
    const dispatched = await Promise.all(toDispatch.map(async (target) => {
      try {
        const delivery = await withAskDeadline((signal) => sendToGroup({
          group: hostGroup(target.hostId),
          fetchImpl: (url, options) => fetch(url, { ...options, signal }),
          message: buildEnvelope(EVENT_TYPES.SUPER_MASTER_ASK, {
            runId,
            superMasterSessionId: smSession.sessionId,
            sourceMessageId: auth.sourceMessageId,
            ...askWorkspaceDispatch(target, validated),
            ...askBudget,
            ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
            ...(target.workspacePath ? { workspacePath: target.workspacePath } : {}),
            ...(target.projectRepo ? { projectRepo: target.projectRepo } : {}),
            executionMode: 'readonly',
            allowWrite: false,
            disableSkills: true,
            member: {
              memberId: member.memberId, displayName: member.displayName,
              role: member.role, workspaceKey: member.workspaceKey,
            },
          }, { sessionId: smSession.sessionId, hostId: target.hostId }),
        }), dispatchDeadline);
        if (!delivery?.sent) throw new Error(`Target delivery failed: ${delivery?.error || delivery?.reason || delivery?.status || 'empty transport response'}`);
        return null;
      } catch (error) {
        return normalizeSuperMasterAskResult({
          status: 'failed', error: `Target delivery failed: ${error.message || error}`, checkedAt: new Date().toISOString(),
        }, target);
      }
    }));
    const failures = new Map(dispatched.filter(Boolean).map((r) => [r.hostId, r]));
    const saved = await store.mutateSuperMasterRun(runId, (run) => settleSuperMasterRun({
      ...run,
      results: run.results.map((r) => r.status === 'pending' ? failures.get(r.hostId) || r : r),
    }));
    const pending = saved.status === 'running';
    const warnings = pending ? [] : await publishSuperMasterRun(store, saved, { context });
    const latest = await projectAuthorizedAskResults(store, saved);
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        ok: pending || !workspaceScopeRequired || latest.results.every((r) => r.status === 'ok'),
        pending, runId, run: buildCollabRunSummary(latest), ...(warnings.length ? { warnings } : {}),
      },
    };
  }

  let settled = [];
  if (toDispatch.length > 0) {
    const askPrompt = buildSuperMasterAskPrompt(validated);
    settled = await Promise.allSettled(
      toDispatch.map(async (target) => {
        try {
          return await withAskDeadline(async (signal) => {
            const { hostId } = target;
            const delivery = await sendToGroup({
              group: hostGroup(hostId),
              fetchImpl: (url, options) => fetch(url, { ...options, signal }),
              message: buildEnvelope(
                EVENT_TYPES.SUPER_MASTER_ASK,
                {
                  runId,
                  superMasterSessionId: smSession.sessionId,
                  sourceMessageId: auth.sourceMessageId,
                  ...askWorkspaceDispatch(target, validated, askPrompt),
                  ...askBudget,
                  ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
                  ...(target.workspacePath ? { workspacePath: target.workspacePath } : {}),
                  ...(target.projectRepo ? { projectRepo: target.projectRepo } : {}),
                  executionMode: 'readonly',
                  allowWrite: false,
                  disableSkills: true,
                  member: {
                    memberId: member.memberId,
                    displayName: member.displayName,
                    role: member.role,
                    workspaceKey: member.workspaceKey,
                  },
                },
                { sessionId: smSession.sessionId, hostId },
              ),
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
  let summary = buildCollabRunSummary(await projectAuthorizedAskResults(store, finalRecord));
  let saved = finalRecord;
  const finalizationDeadline = Date.now() + 2000;
  try {
    const updated = await withAskDeadline(() => store.mutateSuperMasterRun(runId, finalize), finalizationDeadline);
    if (!updated) throw new Error('Collaboration run not found during finalization.');
    saved = updated;
    summary = buildCollabRunSummary(await projectAuthorizedAskResults(store, updated));
  } catch (error) {
    (context.error || context.log).call(context, 'Super Master run persistence failed', error);
    return {
      status: 503,
      jsonBody: {
        error: 'Unable to persist collaboration results.',
        code: 'RUN_PERSIST_FAILED',
        run: redactScopedAskCard(summary, workspaceScopeRequired),
      },
    };
  }

  // Persist a lightweight collaboration card message in the Super Master session and push live update
  const cardText = summary.unavailableCount > 0
    ? `Super Master 已向 ${summary.checkedCount} 个来源发起只读核查（${summary.okCount} 个返回，${summary.unavailableCount} 个离线/未登录/超时）。`
    : `Super Master 已完成 ${summary.checkedCount} 个来源的只读核查。`;
  const cardSummary = redactScopedAskCard(summary, workspaceScopeRequired);

  const notifications = await Promise.allSettled([
    withAskDeadline(() => store.appendMessage(smSession.sessionId, {
      messageId: `smrun_${runId}`,
      createdAt: runRecord.createdAt,
      role: 'system',
      senderType: 'system',
      senderName: 'Super Master 协作核查',
      content: cardText,
      superMasterRun: cardSummary,
    }), finalizationDeadline),

    withAskDeadline((signal) => sendToGroup({
      group: sessionGroup(smSession.sessionId),
      fetchImpl: (url, options) => fetch(url, { ...options, signal }),
      message: buildEnvelope(
        EVENT_TYPES.SUPER_MASTER_RUN,
        { run: cardSummary },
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

  if (workspaceScopeRequired) summary = buildCollabRunSummary(await projectAuthorizedAskResults(store, saved));
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: !workspaceScopeRequired || summary.okCount === summary.checkedCount,
      run: summary,
      ...(warnings.length ? { warnings } : {}),
    },
  };
}

const ASK_ACCESS_LOST = 'The authorized ask workspace scope is no longer available.';

function redactScopedAskCard(summary, scoped) {
  if (!scoped) return summary;
  return {
    ...summary,
    question: '',
    purpose: '',
    results: summary.results.map((r) => ({ ...r, answer: '', sources: [] })),
  };
}

function buildAskCardSummary(run) {
  return redactScopedAskCard(buildCollabRunSummary(run), run.workspaceScopeRequired);
}

function redactAskWorkspaceReceipt(receipt) {
  return { ...receipt, status: 'failed', answer: '', sources: [], error: ASK_ACCESS_LOST };
}

async function hasCurrentAskWorkspaceAccess(store, run, hostId, { checkDeadline = true, maps } = {}) {
  const bindings = run.workspaceScopeBindings?.[hostId];
  if (!Array.isArray(bindings) || !bindings.length
    || (checkDeadline && !(Date.parse(run.deadlineAt) > Date.now()))) return false;
  const member = findMemberById(run.memberId);
  if (!member) return false;
  const { hbMap, nodeMap } = maps || await loadHostAndNodeMaps(store);
  const node = nodeMap.get(hostId);
  const hb = hbMap.get(hostId);
  if (!hb || hb.askWorkspaceScope !== 1 || !canMemberAccessAgentNode(member, hostId, node)) return false;
  const host = mergeAgentWithHeartbeat(node, hb, Date.now(), member);
  return host.online && bindings.every(({ workspaceId, fingerprint }) => {
    const matches = host.workspaceTree.filter((ws) => ws.workspaceId === workspaceId);
    return matches.length === 1 && workspaceFingerprint(matches[0]) === fingerprint;
  });
}

async function projectAuthorizedAskResults(store, run) {
  const isScopedSuccess = (r) => r.status === 'ok' && Object.hasOwn(run.workspaceScopeBindings || {}, r.hostId);
  if (!run.results.some(isScopedSuccess)) return run;
  // Run and ACL rows have independent ETags. Never expose a committed answer using the pre-commit ACL snapshot.
  const maps = await loadHostAndNodeMaps(store);
  const results = await Promise.all(run.results.map(async (r) =>
    isScopedSuccess(r) && !await hasCurrentAskWorkspaceAccess(store, run, r.hostId, { checkDeadline: false, maps })
      ? redactAskWorkspaceReceipt(r) : r));
  return results.every((r, i) => r === run.results[i]) ? run : settleSuperMasterRun({ ...run, results });
}

async function handleSuperMasterRunScope(request) {
  const store = getStore();
  const host = await authenticateHostRequestAsync(request, store);
  if (!host) return { status: 401, jsonBody: { error: 'Invalid host token.' } };
  const run = await store.getSuperMasterRun(sanitizeId(request.params?.runId));
  if (!run?.results.some((r) => r.hostId === host.hostId && r.status === 'pending')
    || !await hasCurrentAskWorkspaceAccess(store, run, host.hostId)) {
    return { status: 403, jsonBody: { error: ASK_ACCESS_LOST } };
  }
  return { status: 200, jsonBody: { ok: true }, headers: { 'Cache-Control': 'no-store' } };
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
  const scopedReply = Object.hasOwn(run.workspaceScopeBindings || {}, hostId);
  if (scopedReply && body.status !== 'ok') {
    const status = body.status === undefined ? 'failed' : body.status;
    body = { status, answer: '', sources: [], error: 'Authorized workspace read failed.', deadlineBound: true };
  }
  if (scopedReply && (body.status === undefined || body.status === 'ok')
    && !await hasCurrentAskWorkspaceAccess(store, run, hostId)) {
    body = redactAskWorkspaceReceipt(body);
  }

  const receiptId = crypto.randomUUID();
  const receipt = { ...normalizeSuperMasterAskResult({
    ...body,
    status: body.status === undefined ? 'ok' : body.status === 'pending' ? 'failed' : body.status,
    checkedAt: body.checkedAt || new Date().toISOString(),
  }, existingResults[idx]), receiptId };
  if (scopedReply) {
    if (receipt.status === 'ok') {
      receipt.error = '';
    } else {
      receipt.answer = '';
      receipt.sources = [];
    }
  }
  const deadlineBound = scopedReply || body.deadlineBound === true || (receipt.status !== 'ok' && Boolean(run.deadlineAt));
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
      if (replyExpired(latest) || !latest.results.some((r) => isPendingTarget(r) && !r.pendingReply)) return null;
      return { ...latest, results: latest.results.map((r) => isPendingTarget(r)
        ? { ...r, pendingReply: { id: receiptId } } : r) };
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
  const updated = await store.mutateSuperMasterRun(runId, async (latest) => {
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
    const acceptedReceipt = scopedReply && receipt.status === 'ok' && !await hasCurrentAskWorkspaceAccess(store, latest, hostId)
      ? redactAskWorkspaceReceipt(receipt)
      : receipt;
    const next = {
      ...latest,
      results: latest.results.map((r) => !canAccept(r) ? r
        : deadlineBound ? { ...r, pendingReply: { ...r.pendingReply, receipt: acceptedReceipt, promote: true } } : acceptedReceipt),
    };
    if (!latest.async && !latest.completedAt) return next;
    return settleSuperMasterRun({ ...next, completedAt: '' });
  });
  const projected = updated && await projectAuthorizedAskResults(store, updated);
  const accepted = projected?.results.find((r) => isTarget(r) && r.receiptId === receiptId);
  if (!accepted) return conflict(updated);
  if (accepted.status === 'failed' && updated.results.some((r) => r.receiptId === receiptId && r.status === 'ok')) {
    await store.mutateSuperMasterRun(runId, (latest) => settleSuperMasterRun({
      ...latest,
      results: latest.results.map((r) => r.receiptId === receiptId ? accepted : r),
    }));
  }

  notifyRunWaiters(runId);
  const warnings = (run.async || run.completedAt) && run.superMasterSessionId
    ? await publishSuperMasterRun(store, projected, { createCard: projected.status !== 'running' })
    : [];

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { ok: true, runId, hostId, status: accepted.status, ...(warnings.length ? { warnings } : {}) },
  };
}

async function handleSuperMasterRunGet(request) {
  let member = authenticateMemberRequest(request);
  const store = getStore();
  if (!member && !await authenticateHostRequestAsync(request, store)) {
    return { status: 401, jsonBody: { error: 'Unauthorized' } };
  }
  const runId = sanitizeId(request.params && request.params.runId);
  if (!runId) return { status: 400, jsonBody: { error: 'Missing runId' } };

  const run = await store.getSuperMasterRun(runId);
  if (!run) return { status: 404, jsonBody: { error: 'Run not found' } };
  if (!member) {
    const caller = await resolveSuperMasterCaller(request, store, {
      body: { superMasterSessionId: run.superMasterSessionId, sourceMessageId: run.sourceMessageId },
      requireSourceMessage: true,
    });
    if (!caller.ok) return { status: caller.status, jsonBody: { error: caller.error, code: caller.code } };
    member = caller.member;
  }
  if (run.memberId !== member.memberId && member.role !== 'owner') {
    return { status: 403, jsonBody: { error: 'Forbidden' } };
  }
  const saved = await store.mutateSuperMasterRun(runId, (current) => settleSuperMasterRun(current));
  const pending = saved.results.some((r) => r.status === 'pending');
  const warnings = !pending && saved.superMasterSessionId
    ? await publishSuperMasterRun(store, saved)
    : [];
  const latest = await projectAuthorizedAskResults(store, saved);
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: pending || !latest.workspaceScopeRequired || latest.results.every((r) => r.status === 'ok'),
      pending, run: buildCollabRunSummary(latest), ...(warnings.length ? { warnings } : {}),
    },
  };
}

async function handleSuperMasterPolicyGet(request) {
  const store = getStore();
  const caller = await resolveSuperMasterCaller(request, store, { requireSourceMessage: false, allowVerifier: true });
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
  const validated = validateSuperMasterPolicyInput(body);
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
  const caller = await resolveSuperMasterCaller(request, store);
  if (!caller.ok) return { status: caller.status, jsonBody: { error: caller.error, code: caller.code } };
  return { status: 200, jsonBody: await scanSuperMasterProactive({ store, member: caller.member }) };
}

async function handleSuperMasterCadenceGet(request) {
  const store = getStore();
  const caller = await resolveSuperMasterCaller(request, store);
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

async function handleSuperMasterMemory(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { ok: false, error: 'Member authentication required.', code: 'UNAUTHORIZED' } };
  const store = getStore();
  const headers = { 'Cache-Control': 'no-store' };
  const method = String(request.method || 'GET').toUpperCase();
  try {
    if (method === 'GET') {
      const url = new URL(request.url || 'http://localhost/');
      const category = url.searchParams.get('category');
      if (category && !MEMORY_CATEGORIES.includes(category)) {
        return { status: 400, headers, jsonBody: { ok: false, error: 'Invalid category.', code: 'INVALID_MEMORY' } };
      }
      const all = await store.listSuperMasterMemory(member.memberId);
      const items = sortSuperMasterMemory(all.filter((item) =>
        (url.searchParams.get('includeArchived') === '1' || item.active !== false) && (!category || item.category === category)));
      return { status: 200, headers, jsonBody: {
        ok: true, items, activeCount: all.filter((item) => item.active !== false).length,
        maxItems: MAX_MEMORY_ITEMS, promptChars: formatSuperMasterMemoryBlock(all).length,
        maxPromptChars: MAX_MEMORY_PROMPT_CHARS,
      } };
    }
    if (!['POST', 'PATCH', 'DELETE'].includes(method)) {
      return { status: 405, headers, jsonBody: { ok: false, error: 'Method not allowed.' } };
    }
    let body = { active: false };
    if (method !== 'DELETE') {
      try { body = await request.json(); }
      catch { return { status: 400, headers, jsonBody: { ok: false, error: 'Invalid JSON body.', code: 'INVALID_BODY' } }; }
    }
    const memoryId = method === 'POST' ? '' : request.params?.memoryId;
    if (method !== 'POST' && !memoryId) {
      return { status: 400, headers, jsonBody: { ok: false, error: 'memoryId is required.', code: 'INVALID_MEMORY' } };
    }
    const item = await saveSuperMasterMemory(store, member.memberId, body, { memoryId });
    return { status: 200, headers, jsonBody: { ok: true, item } };
  } catch (error) {
    if (error.status === 400 || error.status === 404) {
      return { status: error.status, headers, jsonBody: { ok: false, error: error.message, code: error.code } };
    }
    console.warn('[super-master-memory] Memory storage unavailable.');
    return { status: 503, headers, jsonBody: { ok: false, error: 'Memory storage unavailable. Retry later.', code: 'MEMORY_UNAVAILABLE' } };
  }
}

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

app.http('superMasterWorkOrders', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'super-master/work-orders',
  handler: handleSuperMasterWorkOrders,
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

app.http('superMasterRunReply', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'super-master/runs/{runId}/reply',
  handler: handleSuperMasterRunReply,
});

app.http('superMasterRunScope', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'super-master/runs/{runId}/scope',
  handler: handleSuperMasterRunScope,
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

module.exports = {
  handleSuperMasterProactiveScan,
  handleSuperMasterCadenceGet,
  handleSuperMasterCadencePut,
  handleSuperMasterMemory,
  handleSuperMasterAnomalies,
  handleSuperMasterReflection,
  handleSuperMasterPatrolPresets,
  handleSuperMasterDirectory,
  handleSuperMasterWorkOrders,
  handleSuperMasterWorkOrderDecision,
  handleSuperMasterWorkOrdersBulkResolve,
  handleSuperMasterPolicyGet,
  handleSuperMasterPolicyPut,
  handleSuperMasterReasoningTelemetry,
  handleSuperMasterAsk,
  handleSuperMasterRunReply,
  handleSuperMasterRunScope,
  handleSuperMasterRunGet,
};
