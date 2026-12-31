'use strict';

const {
  canMemberAccessAgentNode,
  canMemberAccessSession,
} = require('./auth');
const { LEAD_TRIAGE_ROLE } = require('./leadTriage');
const { hasHumanBoundary, hasPendingHumanApproval, isHumanBoundaryClosed, isRetiredWorkOrder } = require('./humanBoundaryGate');
const { PROJECT_COORDINATOR_ROLE, ROUTED_FOLLOWUP_ROLE } = require('./protocol');
const { loadNodeAndHostMaps } = require('./roomParticipants');
const { VERIFIER_ROLE } = require('./superMasterVerifier');
const {
  TERMINAL_STATUSES,
  buildDecisionBrief,
  classifyWorkOrder,
  createWorkOrderInboxProjector,
  hasLiveWork,
  isInternalWorkOrder,
  isResolvableAttentionOrder,
  isResolvableWorkOrderStatus,
  normalizeContextualOrder,
  parseWorkOrderTitlePrefixes,
} = require('./workOrderInbox');
const { cleanReadableSummaryText, extractWorkOrderPromptPreview } = require('./workOrderLedgerEvidence');
const {
  buildMergedIssueIndex,
  buildWorkOrderEvidenceLines,
  resolveRelatedMergedPr,
} = require('./humanDecisionEvidence');
const {
  canAccessWorkOrder,
  canMemberAccessSessionRecord,
  humanLedgerContainsOrder,
  isVisibleWorkOrderOwner,
  resolveHumanWorkOrderLedger,
  workOrderTargetIds,
} = require('./workOrderVisibility');

const LEDGER_LOAD_ATTEMPTS = 3;
const LEDGER_FALLBACK_BATCH_SIZE = 8;
const LEDGER_FALLBACK_TIMEOUT_MS = 20_000;
const INTERNAL_SESSION_ROLES = new Set([VERIFIER_ROLE, LEAD_TRIAGE_ROLE, ROUTED_FOLLOWUP_ROLE]);
const NON_L3_POLICY_BOUNDARIES = new Set(['cost_or_cloud_resource', 'product_or_safety_policy']);
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const WORK_ORDER_L3_OPTIONS = Object.freeze([
  Object.freeze({ id: 'approve', label: '批准合并 (绑定 SHA)', style: 'primary' }),
  Object.freeze({ id: 'rework', label: '退回修改', style: 'danger' }),
]);

function hasPendingWorkOrderApproval(wo) {
  return Boolean(wo && !isHumanBoundaryClosed(wo) && hasPendingHumanApproval(wo));
}

function hasExplicitL3Signal(wo, signalText = '') {
  const blockerCategory = wo?.escalationMeta?.blockerCategory;
  if (wo?.mergeState?.status === 'awaiting_l3_approval') return true;
  if (wo?.riskTier === 'L3' || wo?.deliveryEvidence?.riskTier === 'L3'
    || wo?.ledgerEvidence?.deliverySummary?.riskTier === 'L3'
    || blockerCategory === 'l3_human_approval') return true;
  return !NON_L3_POLICY_BOUNDARIES.has(blockerCategory) && /l3|merge/i.test(signalText);
}

function isAwaitingL3MergeApproval(wo, signalText = '') {
  if (!hasPendingWorkOrderApproval(wo)) return false;
  return Boolean(
    wo?.mergeState?.status === 'awaiting_l3_approval'
    || hasExplicitL3Signal(wo, signalText),
  );
}

function isWritableCoordinatorSession(session) {
  return Boolean(
    session
    && !session.archivedAt
    && !session.nextSessionId
    && !session.rolloverTargetId
    && !session.hidden
    && !INTERNAL_SESSION_ROLES.has(session.sessionRole)
    && (session.isSuperMaster || session.sessionRole === PROJECT_COORDINATOR_ROLE || session.kind === 'room'),
  );
}

function resolveRecheckSessionId(wo, parentSession, accessibleSessions = []) {
  const list = Array.isArray(accessibleSessions) ? accessibleSessions : [];
  const byId = new Map(list.map((s) => [s.sessionId, s]));
  const preferredIds = [wo?.dispatchedBySuperMasterSessionId, wo?.roomId, parentSession?.sessionId].filter(Boolean);
  for (const sid of preferredIds) {
    const found = byId.get(sid);
    if (isWritableCoordinatorSession(found)) return found.sessionId;
  }
  const projectId = String(wo?.projectId || parentSession?.projectId || '').trim();
  if (projectId) {
    const activeProject = list
      .filter((s) => s.sessionRole === PROJECT_COORDINATOR_ROLE && s.projectId === projectId && isWritableCoordinatorSession(s))
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0];
    return activeProject ? activeProject.sessionId : '';
  }
  if (parentSession?.isSuperMaster || wo?.ownerKind === 'super_master' || wo?.dispatchedBySuperMasterSessionId) {
    const activeSm = list
      .filter((s) => s.isSuperMaster && isWritableCoordinatorSession(s))
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0];
    return activeSm ? activeSm.sessionId : '';
  }
  return isWritableCoordinatorSession(parentSession) ? cleanText(parentSession.sessionId, 80) : '';
}

function buildWorkOrderActionMeta(category, prMeta, wo, woId, sourceSessionId, createdAt, {
  decisionBrief = null,
  recheckSessionId = '',
  woTitle = '',
  parentSession = null,
  awaitingL3Merge = false,
} = {}) {
  const headSha = prMeta?.headSha || '';
  const expectedDecisionVersion = Number.isInteger(wo.humanDecisionVersion) ? wo.humanDecisionVersion : 0;
  const expectedUpdatedAt = String(wo.updatedAt || createdAt);
  const woStatus = String(wo.status || '').trim().toLowerCase();
  const hasLive = hasLiveWork(wo);
  const canResolveAttention = Boolean(
    woId
    && sourceSessionId
    && !hasLive
    && isResolvableWorkOrderStatus(woStatus)
    && isResolvableAttentionOrder(wo, wo),
  );
  if (awaitingL3Merge && category === 'l3_merge') {
    if (FULL_SHA_RE.test(headSha) && woId && sourceSessionId) {
      return {
        readOnlyActions: false,
        options: WORK_ORDER_L3_OPTIONS.map((o) => ({ ...o })),
        actionTarget: {
          kind: 'work_order_l3',
          roomId: sourceSessionId,
          workOrderId: woId,
          headSha,
          expectedUpdatedAt,
          expectedDecisionVersion,
          canResolve: canResolveAttention,
        },
      };
    }
    if (canResolveAttention) {
      return {
        readOnlyActions: false,
        options: [],
        actionTarget: {
          kind: 'work_order_l3',
          roomId: sourceSessionId,
          workOrderId: woId,
          expectedUpdatedAt,
          expectedDecisionVersion,
          canResolve: true,
        },
      };
    }
    return { readOnlyActions: true, options: [] };
  }

  const canDecide = Boolean(
    woId
    && sourceSessionId
    && TERMINAL_STATUSES.has(woStatus)
    && !hasLive
    && classifyWorkOrder(wo) === 'needs_decision',
  );
  const kind = decisionBrief?.decisionKind || 'manual_review';
  const isRetryableKind = ['timeout_retry', 'host_offline'].includes(kind);
  const canContinueOnly = Boolean(
    !canDecide
    && woId
    && sourceSessionId
    && TERMINAL_STATUSES.has(woStatus)
    && !hasLive
    && !awaitingL3Merge
    && isRetryableKind
    && recheckSessionId,
  );
  if ((canDecide || canContinueOnly || canResolveAttention) && decisionBrief) {
    const projectRepo = cleanText(wo.projectRepo || wo.configSnapshot?.projectRepo || parentSession?.projectRepo || '', 120);
    const projectId = cleanText(wo.projectId || parentSession?.projectId || '', 80);
    const canRecheck = Boolean(canDecide && kind === 'auth_or_credential' && recheckSessionId);
    const canContinue = Boolean(TERMINAL_STATUSES.has(woStatus) && !hasLive && !awaitingL3Merge && isRetryableKind && recheckSessionId);
    const canChatRetry = Boolean(TERMINAL_STATUSES.has(woStatus) && !hasLive && !awaitingL3Merge && isRetryableKind && recheckSessionId);
    const canApprove = Boolean(canDecide && kind === 'approval_or_choice' && wo.pendingHumanApproval === true);
    const canRework = Boolean(canDecide && ['circuit_breaker', 'manual_review', 'approval_or_choice'].includes(kind));
    return {
      readOnlyActions: false,
      options: [],
      actionTarget: {
        kind: 'work_order_decision',
        roomId: sourceSessionId,
        workOrderId: woId,
        ...(recheckSessionId ? { recheckSessionId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(projectRepo ? { projectRepo } : {}),
        title: woTitle || woId,
        expectedUpdatedAt,
        expectedDecisionVersion,
        decisionKind: kind,
        recommendedAction: decisionBrief.recommendedAction || 'reject_rework',
        canApprove,
        canRework,
        canResolve: canDecide || canResolveAttention,
        canRecheck,
        canContinue,
        canChatRetry,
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
  if (wo.autoArchivedReason === 'stale' && !hasPendingWorkOrderApproval(wo) && !hasHumanBoundary(wo)) return true;
  if (wo.supersededBy || wo.stoppedAt || wo.cancelledAt || wo.revokedAt || wo.closed || wo.closedAt || wo.humanResolvedAt) {
    return true;
  }
  const st = String(wo.status || '').trim().toLowerCase();
  return ['stopped', 'cancelled', 'canceled', 'archived', 'superseded', 'closed'].includes(st);
}

function orderedWorkOrderNodes(wo) {
  const nodes = wo?.nodes && typeof wo.nodes === 'object' ? wo.nodes : {};
  const targets = Array.isArray(wo?.targets) ? wo.targets : [];
  const targetHostIds = Array.isArray(wo?.targetHostIds) ? wo.targetHostIds : [];
  const preferredIds = [targets[0]?.hostId, wo?.targetHostId, targetHostIds[0]].filter(Boolean);
  const seen = new Set();
  const ordered = [];
  for (const id of [...preferredIds, ...Object.keys(nodes)]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (nodes[id] && typeof nodes[id] === 'object') ordered.push(nodes[id]);
  }
  return ordered;
}

function extractCriteriaOverview(wo, skipTitle = '', maxLen = 180) {
  const rawList = Array.isArray(wo?.acceptanceCriteria) ? wo.acceptanceCriteria : [];
  const functional = [];
  const fallback = [];
  for (const entry of rawList) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || /^deliveryContract\s*:/i.test(trimmed)) continue;
    const cleaned = cleanReadableSummaryText(trimmed, { skipTitle, maxLen: 140 });
    if (!cleaned) continue;
    if (/^(?:遵循\s*AGENTS\.md|follow\s+AGENTS\.md)/i.test(cleaned)) fallback.push(cleaned);
    else functional.push(cleaned);
  }
  const chosen = functional.length > 0 ? functional : fallback;
  if (chosen.length === 0) return '';
  return cleanReadableSummaryText(chosen.slice(0, 2).join('；'), { skipTitle, maxLen });
}

function extractWorkOrderNodePreview(wo, skipTitle = '', maxLen = 180) {
  const directCandidates = [
    wo?.resultSummary,
    wo?.resultPreview,
    typeof wo?.summary === 'string' ? wo.summary : wo?.summary?.text,
    ...(Array.isArray(wo?.targets) ? wo.targets.map((t) => t?.summary) : []),
  ];
  for (const raw of directCandidates) {
    if (typeof raw !== 'string' || !raw.trim() || /^\s*\[WORK_ORDER_BLOCKED\]/i.test(raw)) continue;
    const cleaned = cleanReadableSummaryText(raw, { skipTitle, maxLen });
    if (cleaned) return cleaned;
  }
  for (const node of orderedWorkOrderNodes(wo)) {
    for (const raw of [node.latestAppendPreview, node.resultPreview]) {
      if (typeof raw !== 'string' || !raw.trim() || /^\s*\[WORK_ORDER_BLOCKED\]/i.test(raw)) continue;
      const cleaned = cleanReadableSummaryText(raw, { skipTitle, maxLen });
      if (cleaned) return cleaned;
    }
  }
  return '';
}

function buildAggregatedDecisionBrief(wo, pendingDecision = null, { awaitingL3Merge = false } = {}) {
  const pendingApproval = hasPendingWorkOrderApproval(wo);
  const briefInput = pendingApproval
    ? {
      ...wo,
      pendingHumanApproval: true,
      ...(awaitingL3Merge ? { error: '', triageReason: '', nodes: {} } : {}),
      ...(awaitingL3Merge && !wo?.escalationMeta?.blockerCategory
        ? { escalationMeta: { ...(wo?.escalationMeta || {}), blockerCategory: 'l3_human_approval' } }
        : {}),
    }
    : wo;
  const raw = buildDecisionBrief(briefInput);
  const nodes = orderedWorkOrderNodes(wo);
  const blockedPreview = [wo?.resultPreview, ...nodes.flatMap((n) => [n?.latestAppendPreview, n?.resultPreview])]
    .find((entry) => typeof entry === 'string' && /^\s*\[WORK_ORDER_BLOCKED\]/i.test(entry));
  const fallbackReason = cleanReadableSummaryText(
    pendingDecision?.reason || wo?.failureReason || wo?.blockedReason || blockedPreview || '',
    { skipTitle: wo?.title || '', maxLen: 260 },
  );
  const hasExplicitOrderReason = Boolean(
    wo?.escalationMeta?.whyNotSelfHealable
    || (wo?.triageReason && !/^已达到自治分诊轮次上限/.test(String(wo.triageReason).trim()))
    || wo?.error
    || nodes.some((n) => n?.error),
  );
  const whyNeedYou = cleanReadableSummaryText(
    (!pendingApproval && !hasExplicitOrderReason && fallbackReason)
      ? fallbackReason
      : (pendingApproval && pendingDecision?.reason ? pendingDecision.reason : raw.whyNeedYou),
    { maxLen: 260 },
  );
  return {
    decisionKind: raw.decisionKind,
    badgeLabel: raw.badgeLabel,
    whatHappened: cleanReadableSummaryText(raw.whatHappened, { maxLen: 200 }),
    whyNeedYou,
    whatToDo: cleanReadableSummaryText(raw.whatToDo, { maxLen: 200 }),
    recommendedAction: raw.recommendedAction,
  };
}

function buildWorkOrderTaskOverview(wo, woTitle, pendingDecision = null, decisionBrief = null) {
  const explicitDesc = cleanReadableSummaryText(
    pendingDecision?.summary || pendingDecision?.prompt || '',
    { skipTitle: woTitle, maxLen: 200 },
  );
  const promptDesc = wo?.promptPreview
    ? cleanReadableSummaryText(wo.promptPreview, { skipTitle: woTitle, maxLen: 200 })
    : extractWorkOrderPromptPreview(wo?.prompt || '', woTitle, 200);
  const nodeDesc = extractWorkOrderNodePreview(wo, woTitle, 200);
  const criteriaDesc = extractCriteriaOverview(wo, woTitle, 200);
  const whatItDoes = explicitDesc || promptDesc || nodeDesc || criteriaDesc;
  if (whatItDoes) return whatItDoes;
  if (decisionBrief?.whatHappened) return decisionBrief.whatHappened;
  return pendingDecision ? '工单等待你拍板确认' : '工单等待你确认下一步操作。';
}

function projectWorkOrderDecisions(wo, parentSession, nowIso, accessibleSessions = [], mergedByIssue = null) {
  if (isInactiveWorkOrder(wo)) return [];
  const woId = cleanText(wo.workOrderId || wo.id || '', 80);
  if (!woId) return [];
  const sourceSessionId = cleanText(wo.roomId || parentSession?.sessionId || '', 80);
  const sourceSessionTitle = cleanText(parentSession?.title || wo.workspaceTitle || 'Chief / 工单会话', 120);
  const sourceMessageId = cleanText(wo.sourceMessageId || '', 80);
  const sourceTurnId = cleanText(wo.sourceTurnId || '', 80);
  const rawRepo = typeof wo.projectRepo === 'string'
    ? wo.projectRepo
    : (wo.projectRepo?.repo || wo.configSnapshot?.projectRepo?.repo || wo.configSnapshot?.projectRepo || parentSession?.projectRepo || '');
  const projectRepo = cleanText(rawRepo, 120);
  const repoKey = projectRepo.toLowerCase();
  const targetHostLabel = cleanText(
    wo.targetDisplayName
    || orderedWorkOrderNodes(wo).find((n) => n?.displayName)?.displayName
    || wo.targetHostId
    || wo.hostId
    || '',
    60,
  );
  const contextFields = {
    ...(sourceMessageId ? { sourceMessageId } : {}),
    ...(sourceTurnId ? { sourceTurnId } : {}),
    ...(projectRepo ? { projectRepo } : {}),
    ...(targetHostLabel ? { targetHostLabel } : {}),
  };
  const parsedWoTitle = parseWorkOrderTitlePrefixes(cleanText(wo.title || wo.workspaceTitle || woId, 120));
  const woTitle = parsedWoTitle.title || woId;
  const createdAt = safeIso(wo.updatedAt || wo.createdAt, nowIso);
  const recheckSessionId = resolveRecheckSessionId(wo, parentSession, accessibleSessions);
  const out = [];

  const pendingApproval = hasPendingWorkOrderApproval(wo);
  if (!pendingApproval && wo.triageState === 'needs_lead_triage') return [];

  const pendingEmbedded = Array.isArray(wo.humanDecisions)
    ? wo.humanDecisions.filter((d) => d && d.status === 'pending')
    : [];

  if (pendingEmbedded.length > 0) {
    for (const d of pendingEmbedded.slice(0, 3)) {
      const dId = cleanText(d.id || 'pending', 64) || 'pending';
      const hint = `${d.type || ''} ${d.category || ''} ${d.reason || ''} ${d.title || ''}`;
      const awaitingL3Merge = isAwaitingL3MergeApproval(wo, `${woTitle} ${hint}`);
      const category = (awaitingL3Merge || /l3|merge/i.test(hint)) ? 'l3_merge' : 'other';
      const parsedDTitle = parseWorkOrderTitlePrefixes(cleanText(d.title || wo.title || woTitle, 120));
      const title = parsedDTitle.title || woTitle;
      const titleTags = parsedDTitle.tags.length ? parsedDTitle.tags : parsedWoTitle.tags;
      const decisionBrief = buildAggregatedDecisionBrief(wo, d, { awaitingL3Merge });
      const summary = buildWorkOrderTaskOverview(wo, title, d, decisionBrief);
      const prMeta = extractPrMeta(wo, d);
      const evidenceLines = buildWorkOrderEvidenceLines(wo, orderedWorkOrderNodes(wo), decisionBrief);
      const relatedMergedPr = !awaitingL3Merge ? resolveRelatedMergedPr(wo, woId, repoKey, prMeta.prNumber, mergedByIssue) : null;
      out.push({
        id: `wo_dec_${woId}_${dId}`.slice(0, 120),
        status: 'pending',
        category,
        title,
        ...(titleTags.length ? { titleTags } : {}),
        summary,
        decisionBrief,
        ...(evidenceLines.length ? { evidenceLines } : {}),
        ...(relatedMergedPr ? { relatedMergedPr } : {}),
        sourceSessionId,
        sourceSessionTitle,
        ...contextFields,
        sourceKind: 'work_order',
        workOrderId: woId,
        ...buildWorkOrderActionMeta(category, prMeta, wo, woId, sourceSessionId, createdAt, {
          decisionBrief, recheckSessionId, woTitle: title, parentSession, awaitingL3Merge,
        }),
        ...prMeta,
        createdAt: safeIso(d.createdAt || wo.updatedAt, createdAt),
        updatedAt: createdAt,
      });
    }
    return out;
  }

  const hasLive = hasLiveWork(wo);
  const inDecisionBucket = classifyWorkOrder(wo) === 'needs_decision';
  const needsHuman = !hasLive && (pendingApproval || inDecisionBucket || isResolvableAttentionOrder(wo, wo));
  if (!needsHuman) return [];

  const explicitL3Signal = `${woTitle} ${wo.failureReason || ''} ${wo.blockedReason || ''}`;
  const awaitingL3Merge = isAwaitingL3MergeApproval(wo, explicitL3Signal);
  const isL3 = Boolean(awaitingL3Merge || hasExplicitL3Signal(wo, explicitL3Signal));
  const category = isL3 ? 'l3_merge' : 'other';
  const decisionBrief = buildAggregatedDecisionBrief(wo, null, { awaitingL3Merge });
  const summary = buildWorkOrderTaskOverview(wo, woTitle, null, decisionBrief);
  const prMeta = extractPrMeta(wo);
  const evidenceLines = buildWorkOrderEvidenceLines(wo, orderedWorkOrderNodes(wo), decisionBrief);
  const relatedMergedPr = !awaitingL3Merge ? resolveRelatedMergedPr(wo, woId, repoKey, prMeta.prNumber, mergedByIssue) : null;
  out.push({
    id: `wo_att_${woId}`.slice(0, 120),
    status: 'pending',
    category,
    title: woTitle,
    ...(parsedWoTitle.tags.length ? { titleTags: parsedWoTitle.tags } : {}),
    summary,
    decisionBrief,
    ...(evidenceLines.length ? { evidenceLines } : {}),
    ...(relatedMergedPr ? { relatedMergedPr } : {}),
    sourceSessionId,
    sourceSessionTitle,
    ...contextFields,
    sourceKind: 'work_order',
    workOrderId: woId,
    ...buildWorkOrderActionMeta(category, prMeta, wo, woId, sourceSessionId, createdAt, {
      decisionBrief, recheckSessionId, woTitle, parentSession, awaitingL3Merge,
    }),
    ...prMeta,
    createdAt,
    updatedAt: createdAt,
  });
  return out;
}

function resolveSessionActiveTurnId(session, isApproval) {
  const direct = cleanText(
    (isApproval ? session?.pendingApprovalTurnId : session?.pendingQuestionTurnId)
    || session?.pendingTurnId
    || session?.activeTurnId
    || '',
    80,
  );
  if (direct) return direct;
  const active = session?.queueActiveTurns;
  if (!active || typeof active !== 'object') return '';
  let bestId = '';
  let bestMs = -Infinity;
  for (const [tid, meta] of Object.entries(active)) {
    const cleanTid = cleanText(tid, 80);
    if (!cleanTid) continue;
    const ms = Date.parse(meta?.startedAt || meta?.createdAt || '') || 0;
    if (!bestId || ms >= bestMs) { bestId = cleanTid; bestMs = ms; }
  }
  return bestId;
}

function canMemberDismissSessionAttention(member, session) {
  if (!member || !session) return false;
  if (member.role === 'owner') return true;
  if (session.kind === 'room') return true;
  return Boolean(session.memberId && session.memberId === member.memberId);
}

function projectSessionPendingDecision(session, nowIso, member = null) {
  if (!session || session.archivedAt || session.hidden) return null;
  if (session.pendingApproval !== true && session.pendingQuestion !== true) return null;
  const sid = cleanText(session.sessionId, 80);
  if (!sid) return null;
  const isApproval = session.pendingApproval === true;
  const sessionTitle = cleanText(session.title || session.workspaceTitle || sid, 120);
  const sourceTurnId = resolveSessionActiveTurnId(session, isApproval);
  const createdAt = safeIso(session.updatedAt || session.createdAt, nowIso);
  const canDismiss = canMemberDismissSessionAttention(member, session);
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
    ...(sourceTurnId ? { sourceTurnId } : {}),
    sourceKind: 'session',
    readOnlyActions: !canDismiss,
    options: [],
    ...(canDismiss ? { actionTarget: { kind: 'session_attention', sessionId: sid, canDismiss: true } } : {}),
    createdAt,
    updatedAt: createdAt,
  };
}

async function resolveLedgerOwners(store, member, allSessions, nodeMap) {
  const hasProjectStore = typeof store.getProject === 'function';
  const resolved = await Promise.all(allSessions.map(async (s) => {
    if (!s || s.hidden || INTERNAL_SESSION_ROLES.has(s.sessionRole)) return null;
    if (s.sessionRole === PROJECT_COORDINATOR_ROLE) {
      if (hasProjectStore) return resolveHumanWorkOrderLedger(store, member, s, nodeMap);
      return canMemberAccessSessionRecord(member, s, nodeMap)
        ? { session: s, project: null, mockProject: true }
        : null;
    }
    return isVisibleWorkOrderOwner(member, s, nodeMap) ? { session: s, project: null } : null;
  }));
  return resolved.filter(Boolean);
}

async function loadLedgerWorkOrderLists(store, owners, signal) {
  if (!owners.length) return [];
  if (typeof store.getWorkOrderLedgerSources === 'function') {
    const roomIds = owners.map(({ session }) => session.sessionId);
    for (let attempt = 0; attempt < LEDGER_LOAD_ATTEMPTS; attempt += 1) {
      try {
        const source = await store.getWorkOrderLedgerSources(roomIds);
        const lists = await source?.load?.();
        if (Array.isArray(lists) && lists.length === owners.length) return lists;
      } catch {
        break;
      }
    }
  }
  if (typeof store.listWorkOrders !== 'function') return null;
  const out = [];
  try {
    for (let i = 0; i < owners.length; i += LEDGER_FALLBACK_BATCH_SIZE) {
      const batch = owners.slice(i, i + LEDGER_FALLBACK_BATCH_SIZE);
      const lists = await Promise.all(batch.map(({ session }) => (
        store.listWorkOrders(session.sessionId, 200, {
          includeAll: true,
          projection: 'summary',
          ...(signal ? { abortSignal: signal } : {}),
        })
      )));
      out.push(...lists);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Aggregate live pending decisions from accessible WorkOrders and Sessions so the
 * global Decision Inbox reflects real actionable items beyond standalone request_human_decision calls.
 */
async function collectDerivedPendingDecisions(store, member, { now = Date.now(), abortSignal = null } = {}) {
  if (!store || !member || typeof store.listSessionsForMember !== 'function') return [];
  const nowIso = new Date(now).toISOString();
  const includeAllForMember = member.role === 'owner';
  const signal = abortSignal
    || (typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(LEDGER_FALLBACK_TIMEOUT_MS) : undefined);

  let allSessions = [];
  let nodeMap = new Map();
  try {
    const [sessionsRes, maps] = await Promise.all([
      store.listSessionsForMember(member.memberId, includeAllForMember, signal ? { abortSignal: signal } : undefined),
      typeof loadNodeAndHostMaps === 'function' ? loadNodeAndHostMaps(store) : { nodeMap: new Map() },
    ]);
    allSessions = Array.isArray(sessionsRes) ? sessionsRes : [];
    nodeMap = maps?.nodeMap || new Map();
  } catch {
    return [];
  }

  const isOwnSession = (s) => (includeAllForMember ? (!s.memberId || s.memberId === member.memberId) : (!s.isSuperMaster || s.memberId === member.memberId));
  const ownBaseAccessible = allSessions.filter((s) => (
    s
    && !s.hidden
    && !INTERNAL_SESSION_ROLES.has(s.sessionRole)
    && isOwnSession(s)
    && canMemberAccessSession(member, s, nodeMap.get(s.hostId) || null, nodeMap)
  ));
  const ownAccessible = ownBaseAccessible.filter((s) => !s.archivedAt);

  const derived = [];
  for (const s of ownAccessible) {
    const sessItem = projectSessionPendingDecision(s, nowIso, member);
    if (sessItem) derived.push(sessItem);
  }

  if (typeof store.listWorkOrders === 'function' || typeof store.getWorkOrderLedgerSources === 'function') {
    const allLedgerOwners = await resolveLedgerOwners(store, member, allSessions, nodeMap);
    const lists = await loadLedgerWorkOrderLists(store, allLedgerOwners, signal);
    if (Array.isArray(lists) && lists.length === allLedgerOwners.length) {
      const hasLiveSuperMaster = ownAccessible.some((s) => s.isSuperMaster && isWritableCoordinatorSession(s));
      const liveProjectIds = new Set(
        ownAccessible
          .filter((s) => s.sessionRole === PROJECT_COORDINATOR_ROLE && s.projectId && isWritableCoordinatorSession(s))
          .map((s) => s.projectId),
      );
      const isReadableRolledOverPhase = (s) => Boolean(
        s.archivedAt
        && (s.nextSessionId || s.rolloverTargetId)
        && ((s.isSuperMaster && hasLiveSuperMaster)
          || (s.sessionRole === PROJECT_COORDINATOR_ROLE && s.projectId && liveProjectIds.has(s.projectId))),
      );
      const surfaceableSessionIds = new Set(
        allLedgerOwners
          .map(({ session }) => session)
          .filter((s) => (
            isOwnSession(s)
            && canMemberAccessSession(member, s, nodeMap.get(s.hostId) || null, nodeMap)
            && (!s.archivedAt || isReadableRolledOverPhase(s))
          ))
          .map((s) => s.sessionId),
      );

      const visibleRecords = [];
      const seenKeys = new Set();
      for (let i = 0; i < allLedgerOwners.length; i += 1) {
        const owner = allLedgerOwners[i];
        const parent = owner.session;
        for (const wo of (Array.isArray(lists[i]) ? lists[i] : [])) {
          if (!wo?.workOrderId) continue;
          const dedupKey = `${parent.sessionId}/${wo.workOrderId}`;
          if (seenKeys.has(dedupKey)) continue;
          if (!owner.mockProject && !humanLedgerContainsOrder(owner, wo)) continue;
          if (!canSeeWorkOrder(member, wo, nodeMap)) continue;
          seenKeys.add(dedupKey);
          visibleRecords.push({ parent, order: normalizeContextualOrder(parent, wo) });
        }
      }

      if (visibleRecords.length > 0) {
        const projected = createWorkOrderInboxProjector(
          visibleRecords.map((entry) => entry.order),
          { includeBrief: false },
        ).projectAll(now);
        const mergedByIssue = buildMergedIssueIndex(projected, extractPrMeta);
        for (let i = 0; i < visibleRecords.length; i += 1) {
          if (!surfaceableSessionIds.has(visibleRecords[i].parent.sessionId)) continue;
          derived.push(...projectWorkOrderDecisions(projected[i], visibleRecords[i].parent, nowIso, ownAccessible, mergedByIssue));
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
  INTERNAL_SESSION_ROLES,
  canMemberDismissSessionAttention,
  collectDerivedPendingDecisions,
  mergeStandaloneAndDerivedDecisions,
};
