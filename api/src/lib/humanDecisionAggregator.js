'use strict';

const {
  canMemberAccessAgentNode,
  canMemberAccessSession,
} = require('./auth');
const { LEAD_TRIAGE_ROLE } = require('./leadTriage');
const { isRetiredWorkOrder } = require('./humanBoundaryGate');
const { PROJECT_COORDINATOR_ROLE, ROUTED_FOLLOWUP_ROLE } = require('./protocol');
const { loadNodeAndHostMaps } = require('./roomParticipants');
const { VERIFIER_ROLE } = require('./superMasterVerifier');
const { isInternalWorkOrder } = require('./workOrderInbox');
const { canAccessWorkOrder, workOrderTargetIds } = require('./workOrderVisibility');

const MAX_WO_CONTAINERS = 30;
const WO_PER_CONTAINER_LIMIT = 60;
const INTERNAL_SESSION_ROLES = new Set([VERIFIER_ROLE, LEAD_TRIAGE_ROLE, ROUTED_FOLLOWUP_ROLE]);
const DECISION_WO_STATUSES = new Set(['blocked', 'escalated', 'waiting']);
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const WORK_ORDER_L3_OPTIONS = Object.freeze([
  Object.freeze({ id: 'approve', label: '批准合并 (绑定 SHA)', style: 'primary' }),
  Object.freeze({ id: 'rework', label: '退回修改', style: 'danger' }),
]);

function isAwaitingL3Approval(wo) {
  return Boolean(wo?.pendingHumanApproval === true || wo?.mergeState?.status === 'awaiting_l3_approval');
}

function buildWorkOrderActionMeta(category, prMeta, wo, woId, sourceSessionId, createdAt) {
  const headSha = prMeta?.headSha || '';
  if (isAwaitingL3Approval(wo) && category === 'l3_merge' && FULL_SHA_RE.test(headSha) && woId && sourceSessionId) {
    const expectedDecisionVersion = Number.isInteger(wo.humanDecisionVersion) ? wo.humanDecisionVersion : 0;
    return {
      readOnlyActions: false,
      options: WORK_ORDER_L3_OPTIONS.map((o) => ({ ...o })),
      actionTarget: {
        kind: 'work_order_l3',
        roomId: sourceSessionId,
        workOrderId: woId,
        headSha,
        expectedUpdatedAt: String(wo.updatedAt || createdAt),
        expectedDecisionVersion,
      },
    };
  }
  return {
    readOnlyActions: true,
    options: [],
  };
}

function cleanText(raw, maxLen = 400) {
  return typeof raw === 'string'
    ? raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen)
    : '';
}

function safeIso(raw, fallbackIso) {
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return fallbackIso;
}

function extractPrMeta(wo, pendingDecision = null) {
  const prUrl = cleanText(
    pendingDecision?.prUrl || wo?.prUrl || wo?.deliveryEvidence?.prUrl || wo?.pr?.url || '',
    300,
  );
  const rawPrNum = pendingDecision?.prNumber ?? wo?.prNumber ?? wo?.deliveryEvidence?.prNumber ?? wo?.pr?.number;
  const prNumber = Number.isInteger(Number(rawPrNum)) && Number(rawPrNum) > 0 ? Number(rawPrNum) : null;
  const rawSha = cleanText(
    pendingDecision?.headSha || wo?.headSha || wo?.mergeState?.headSha || wo?.deliveryEvidence?.headSha || wo?.pr?.headSha || '',
    40,
  );
  const headSha = /^[0-9a-f]{7,40}$/i.test(rawSha) ? rawSha : '';
  return {
    ...(prUrl && /^https:\/\/[^\s]+$/i.test(prUrl) ? { prUrl } : {}),
    ...(prNumber ? { prNumber } : {}),
    ...(headSha ? { headSha } : {}),
  };
}

function collectWorkOrderHostIds(wo) {
  return [...new Set([
    wo.hostId,
    ...workOrderTargetIds(wo),
    ...Object.keys(wo.configSnapshot?.nodes || {}),
    ...Object.values(wo.configSnapshot?.nodes || {}).map((node) => node?.hostId),
    wo.queuedDispatchSpec?.targetHostId,
  ].filter(Boolean))];
}

function workOrderTouchesHiddenWorkspace(member, wo, hostIds, nodeMap) {
  if (member.role === 'owner') return false;
  for (const hid of hostIds) {
    const hidden = nodeMap.get(hid)?.hiddenWorkspaces?.[member.memberId];
    if (!Array.isArray(hidden) || hidden.length === 0) continue;
    const workspaceIds = [
      wo.workspaceId,
      wo.nodes?.[hid]?.workspaceId,
      wo.configSnapshot?.nodes?.[hid]?.workspaceId,
      ...(Array.isArray(wo.targets)
        ? wo.targets.filter((t) => t && (!t.hostId || t.hostId === hid)).map((t) => t.workspaceId)
        : []),
      ...Object.values(wo.nodes || {}).filter((n) => n?.hostId === hid).map((n) => n.workspaceId),
      ...Object.values(wo.configSnapshot?.nodes || {}).filter((n) => n?.hostId === hid).map((n) => n.workspaceId),
      wo.queuedDispatchSpec?.targetHostId === hid ? wo.queuedDispatchSpec.workspaceId : '',
    ].filter(Boolean);
    if (workspaceIds.some((wsId) => hidden.includes(wsId))) return true;
  }
  return false;
}

function canSeeWorkOrder(member, wo, nodeMap) {
  if (!wo || isInternalWorkOrder(wo)) return false;
  if (!canAccessWorkOrder(member, wo, nodeMap)) return false;
  const allHostIds = collectWorkOrderHostIds(wo);
  if (!allHostIds.every((hid) => canMemberAccessAgentNode(member, hid, nodeMap.get(hid) || null))) {
    return false;
  }
  if (workOrderTouchesHiddenWorkspace(member, wo, allHostIds, nodeMap)) {
    return false;
  }
  return true;
}

function isInactiveWorkOrder(wo) {
  if (!wo || typeof wo !== 'object') return true;
  if (isRetiredWorkOrder(wo)) return true;
  if (wo.supersededBy || wo.stoppedAt || wo.cancelledAt || wo.revokedAt || wo.closed || wo.closedAt || wo.humanResolvedAt) {
    return true;
  }
  const st = String(wo.status || '').trim().toLowerCase();
  return ['stopped', 'cancelled', 'canceled', 'archived', 'superseded', 'closed'].includes(st);
}

function projectWorkOrderDecisions(wo, parentSession, nowIso) {
  if (isInactiveWorkOrder(wo)) return [];
  const woId = cleanText(wo.workOrderId || wo.id || '', 80);
  if (!woId) return [];
  const sourceSessionId = cleanText(wo.roomId || parentSession?.sessionId || '', 80);
  const sourceSessionTitle = cleanText(parentSession?.title || wo.workspaceTitle || 'Chief / 工单会话', 120);
  const woTitle = cleanText(wo.title || wo.workspaceTitle || woId, 120);
  const createdAt = safeIso(wo.updatedAt || wo.createdAt, nowIso);
  const out = [];

  const awaitingL3 = isAwaitingL3Approval(wo);
  const pendingEmbedded = Array.isArray(wo.humanDecisions)
    ? wo.humanDecisions.filter((d) => d && d.status === 'pending')
    : [];

  if (pendingEmbedded.length > 0) {
    for (const d of pendingEmbedded.slice(0, 3)) {
      const dId = cleanText(d.id || 'pending', 64) || 'pending';
      const hint = `${d.type || ''} ${d.category || ''} ${d.reason || ''} ${d.title || ''}`;
      const category = (awaitingL3 || /l3|merge/i.test(hint)) ? 'l3_merge' : 'other';
      const title = cleanText(d.title || woTitle, 120) || woTitle;
      const summary = cleanText(
        d.summary || d.reason || d.prompt || wo.resultSummary || wo.resultPreview || '工单等待你拍板确认',
        400,
      );
      const prMeta = extractPrMeta(wo, d);
      out.push({
        id: `wo_dec_${woId}_${dId}`.slice(0, 120),
        status: 'pending',
        category,
        title,
        summary,
        sourceSessionId,
        sourceSessionTitle,
        sourceKind: 'work_order',
        workOrderId: woId,
        ...buildWorkOrderActionMeta(category, prMeta, wo, woId, sourceSessionId, createdAt),
        ...prMeta,
        createdAt: safeIso(d.createdAt || wo.updatedAt, createdAt),
        updatedAt: createdAt,
      });
    }
    return out;
  }

  const woStatus = String(wo.status || '').trim().toLowerCase();
  const needsHuman = awaitingL3 || wo.escalationTier === 'needs_human_decision' || DECISION_WO_STATUSES.has(woStatus);
  if (!needsHuman) return [];

  const summary = cleanText(
    wo.failureReason || wo.blockedReason || wo.resultSummary || wo.resultPreview || `工单状态：${woStatus || '待人工决策'}`,
    400,
  );
  const isL3 = Boolean(awaitingL3 || wo.riskTier === 'L3' || /l3|merge/i.test(`${woTitle} ${summary}`));
  const category = isL3 ? 'l3_merge' : 'other';
  const prMeta = extractPrMeta(wo);
  out.push({
    id: `wo_att_${woId}`.slice(0, 120),
    status: 'pending',
    category,
    title: woTitle,
    summary,
    sourceSessionId,
    sourceSessionTitle,
    sourceKind: 'work_order',
    workOrderId: woId,
    ...buildWorkOrderActionMeta(category, prMeta, wo, woId, sourceSessionId, createdAt),
    ...prMeta,
    createdAt,
    updatedAt: createdAt,
  });
  return out;
}

function projectSessionPendingDecision(session, nowIso) {
  if (!session || session.archivedAt || session.hidden) return null;
  if (session.pendingApproval !== true && session.pendingQuestion !== true) return null;
  const sid = cleanText(session.sessionId, 80);
  if (!sid) return null;
  const isApproval = session.pendingApproval === true;
  const sessionTitle = cleanText(session.title || session.workspaceTitle || sid, 120);
  const createdAt = safeIso(session.updatedAt || session.createdAt, nowIso);
  return {
    id: `sess_att_${sid}`.slice(0, 120),
    status: 'pending',
    category: isApproval ? 'host_action' : 'other',
    title: isApproval ? `待审批：${sessionTitle}`.slice(0, 120) : `待回答：${sessionTitle}`.slice(0, 120),
    summary: isApproval
      ? '该会话有待确认的工具/操作审批，请前往原会话处理。'
      : '该会话有等待你回答的交互问题，请前往原会话回复。',
    sourceSessionId: sid,
    sourceSessionTitle: sessionTitle,
    sourceKind: 'session',
    readOnlyActions: true,
    options: [],
    createdAt,
    updatedAt: createdAt,
  };
}

/**
 * Aggregate live pending decisions from accessible WorkOrders and Sessions so the
 * global Decision Inbox reflects real actionable items beyond standalone request_human_decision calls.
 */
async function collectDerivedPendingDecisions(store, member, { now = Date.now(), abortSignal = null } = {}) {
  if (!store || !member || typeof store.listSessionsForMember !== 'function') return [];
  const nowIso = new Date(now).toISOString();
  const signal = abortSignal || (typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(8_000) : undefined);

  let allSessions = [];
  let nodeMap = new Map();
  try {
    const [sessionsRes, maps] = await Promise.all([
      store.listSessionsForMember(member.memberId, false, signal ? { abortSignal: signal } : undefined),
      typeof loadNodeAndHostMaps === 'function' ? loadNodeAndHostMaps(store) : { nodeMap: new Map() },
    ]);
    allSessions = Array.isArray(sessionsRes) ? sessionsRes : [];
    nodeMap = maps?.nodeMap || new Map();
  } catch {
    return [];
  }

  const accessible = allSessions.filter((s) => (
    s
    && !s.archivedAt
    && !s.hidden
    && !INTERNAL_SESSION_ROLES.has(s.sessionRole)
    && (!s.isSuperMaster || s.memberId === member.memberId || member.role === 'owner')
    && canMemberAccessSession(member, s, nodeMap.get(s.hostId) || null, nodeMap)
  ));

  const derived = [];
  for (const s of accessible) {
    const sessItem = projectSessionPendingDecision(s, nowIso);
    if (sessItem) derived.push(sessItem);
  }

  if (typeof store.listWorkOrders === 'function') {
    const containers = accessible
      .filter((s) => s.kind === 'room' || s.isSuperMaster || s.sessionRole === PROJECT_COORDINATOR_ROLE)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .slice(0, MAX_WO_CONTAINERS);

    for (let i = 0; i < containers.length; i += 6) {
      const batch = containers.slice(i, i + 6);
      const lists = await Promise.all(batch.map((parent) => (
        store.listWorkOrders(parent.sessionId, WO_PER_CONTAINER_LIMIT, {
          includeAll: true,
          projection: 'summary',
          ...(signal ? { abortSignal: signal } : {}),
        }).catch(() => [])
      )));
      for (let j = 0; j < lists.length; j += 1) {
        const parent = batch[j];
        for (const wo of (Array.isArray(lists[j]) ? lists[j] : [])) {
          if (!canSeeWorkOrder(member, wo, nodeMap)) continue;
          derived.push(...projectWorkOrderDecisions(wo, parent, nowIso));
        }
      }
    }
  }

  return derived;
}

function mergeStandaloneAndDerivedDecisions(standaloneItems, derivedItems, { statusFilter = 'all' } = {}) {
  const allStandalone = Array.isArray(standaloneItems) ? standaloneItems : [];
  const seenKeys = new Set();
  const pendingApprovalSessionIds = new Set();
  const pendingQuestionSessionIds = new Set();
  for (const item of allStandalone) {
    if (!item || item.status !== 'pending') continue;
    if (item.sourceSessionId && item.prNumber) seenKeys.add(`pr:${item.sourceSessionId}:${item.prNumber}`);
    if (item.sourceSessionId && item.title) seenKeys.add(`title:${item.sourceSessionId}:${item.title}`);
    if (item.sourceSessionId && item.approvalId) pendingApprovalSessionIds.add(item.sourceSessionId);
    if (item.sourceSessionId && item.questionId) pendingQuestionSessionIds.add(item.sourceSessionId);
  }

  const dedupedDerived = [];
  for (const d of (Array.isArray(derivedItems) ? derivedItems : [])) {
    if (!d) continue;
    if (d.sourceKind === 'session' && d.sourceSessionId) {
      if (d.category === 'host_action' && pendingApprovalSessionIds.has(d.sourceSessionId)) continue;
      if (d.category !== 'host_action' && pendingQuestionSessionIds.has(d.sourceSessionId)) continue;
    }
    const prKey = d.sourceSessionId && d.prNumber ? `pr:${d.sourceSessionId}:${d.prNumber}` : '';
    const titleKey = d.sourceSessionId && d.title ? `title:${d.sourceSessionId}:${d.title}` : '';
    if ((prKey && seenKeys.has(prKey)) || (titleKey && seenKeys.has(titleKey))) continue;
    if (prKey) seenKeys.add(prKey);
    if (titleKey) seenKeys.add(titleKey);
    dedupedDerived.push(d);
  }

  const allMerged = [...allStandalone, ...dedupedDerived];
  const pendingCount = allMerged.filter((d) => d && d.status === 'pending').length;

  const filtered = statusFilter === 'all'
    ? allMerged
    : allMerged.filter((d) => d && d.status === statusFilter);

  filtered.sort((a, b) => {
    const aPending = a?.status === 'pending' ? 0 : 1;
    const bPending = b?.status === 'pending' ? 0 : 1;
    if (aPending !== bPending) return aPending - bPending;
    return String(b?.createdAt || '').localeCompare(String(a?.createdAt || ''));
  });

  return { items: filtered, pendingCount };
}

module.exports = {
  collectDerivedPendingDecisions,
  mergeStandaloneAndDerivedDecisions,
};
