'use strict';

const crypto = require('node:crypto');
const {
  canMemberAccessAgentNode,
  loadMembers,
} = require('./auth');
const {
  EVENT_TYPES,
  buildEnvelope,
  sessionGroup,
  memberGroup,
} = require('./protocol');
const {
  isProjectCoordinator,
  isProjectWorkOrder,
  matchesProjectPhase,
  normalizeRepo: normalizeProjectRepo,
  projectLedgerContainsOrder,
} = require('./projects');
const { sendToGroup } = require('./webPubSub');
const {
  VERIFIER_ROLE,
  normalizeFullSha,
  isUnifiedPremergeOrder,
} = require('./superMasterVerifier');
const { workOrderGitProvider } = require('./workOrderGitProvider');
const { ledgerEvidenceFor, redactLedgerText, ledgerExcerpt } = require('./workOrderLedgerEvidence');
const { LEAD_TRIAGE_ROLE } = require('./leadTriage');
const {
  countProjectedWorkOrderBuckets,
  workOrderInboxState,
  isInternalWorkOrder,
  createWorkOrderInboxProjector,
  projectWorkOrderInbox,
  hasLiveWork,
  hasHumanBoundary,
  isActiveWorkOrder,
  TERMINAL_STATUSES,
  normalizeContextualOrder,
  workOrderStaleAfter,
  normalizeReleaseStatus,
} = require('./workOrderInbox');
const {
  canMemberAccessSessionRecord,
  canAccessWorkOrder,
  isVisibleWorkOrderOwner,
  resolveHumanWorkOrderLedger,
  humanLedgerContainsOrder,
} = require('./workOrderVisibility');
const { LedgerSnapshotCache } = require('./ledgerSnapshotCache');

const ledgerSnapshotCache = new LedgerSnapshotCache();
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

async function loadHumanWorkOrderLedgers(store, member, nodeMap, sessions, scopedProject) {
  sessions ??= await store.listSessionsForMember(member.memberId, member.role === 'owner');
  const hasProjectStore = typeof store.getProject === 'function';
  const projectMemo = new Map();
  const cachedStore = hasProjectStore
    ? Object.create(store, {
      getProject: {
        value(memberId, projectId) {
          const key = `${String(memberId || '')}\0${String(projectId || '')}`;
          if (!projectMemo.has(key)) {
            const req = Promise.resolve()
              .then(() => store.getProject(memberId, projectId))
              .catch((err) => {
                if (err?.code === 'INVALID_PROJECT' || err?.status === 400) return null;
                throw err;
              });
            projectMemo.set(key, req);
          }
          return projectMemo.get(key);
        },
      },
    })
    : store;
  return (await Promise.all(sessions.map((session) => {
    if (scopedProject && session.archivedAt && !session.hidden && matchesProjectPhase(scopedProject, session)
      && canMemberAccessSessionRecord(member, session, nodeMap)) return { session, project: scopedProject };
    return resolveHumanWorkOrderLedger(cachedStore, member, session, nodeMap);
  })))
    .filter(Boolean);
}

async function loadLedgerOwnerWorkOrders(store, owners, { projection = 'summary' } = {}) {
  if (!owners.length) return [];
  if (projection === 'summary' && typeof store.getWorkOrderLedgerSources === 'function') {
    const roomIds = owners.map(({ session }) => session.sessionId);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const source = await store.getWorkOrderLedgerSources(roomIds);
        const lists = await source?.load?.();
        if (Array.isArray(lists) && lists.length === owners.length) {
          return owners.map(({ session: ownerSession, project }, i) => ({
            ownerSession, project, list: Array.isArray(lists[i]) ? lists[i] : [],
          }));
        }
      } catch {
        break;
      }
    }
  }
  const out = [];
  for (let i = 0; i < owners.length; i += 8) {
    const batch = owners.slice(i, i + 8);
    const lists = await Promise.all(batch.map(({ session: ownerSession }) => (
      store.listWorkOrders(ownerSession.sessionId, 200, { includeAll: true, projection })
    )));
    for (let j = 0; j < batch.length; j += 1) {
      out.push({ ownerSession: batch[j].session, project: batch[j].project, list: lists[j] });
    }
  }
  return out;
}

async function loadInboxRecords(store, member, nodeMap, { unavailableIds, sources, scopedProject, projection = 'summary' } = {}) {
  const workOrdersByOwner = sources || await loadLedgerOwnerWorkOrders(
    store,
    await loadHumanWorkOrderLedgers(store, member, nodeMap),
    { projection },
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
    const sources = owners.map(({ session: ownerSession, project: ledgerProject }, i) => ({ ownerSession, project: ledgerProject, list: lists[i] }));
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

async function contextualInboxOrderWithContext(store, member, nodeMap, session, latest, { others } = {}) {
  const order = normalizeContextualOrder(session, latest);
  const peerOrders = Array.isArray(others)
    ? others
    : (await loadInboxRecords(store, member, nodeMap))
      .filter((record) => record.order.roomId !== order.roomId || record.order.workOrderId !== order.workOrderId)
      .map((record) => record.order);
  const projection = createWorkOrderInboxProjector([...peerOrders, order]).projectOne(order);
  return { projection, others: peerOrders };
}

async function contextualInboxOrder(store, member, nodeMap, session, latest, options) {
  const { projection } = await contextualInboxOrderWithContext(store, member, nodeMap, session, latest, options);
  return projection;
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

async function hydrateSelectedWorkOrders(store, selected) {
  if (typeof store.getWorkOrder !== 'function') return selected.map(({ order }) => order);
  const full = [];
  for (let i = 0; i < selected.length; i += 8) {
    const batch = await Promise.all(
      selected.slice(i, i + 8).map(({ order }) => store.getWorkOrder(order.roomId, order.workOrderId)),
    );
    full.push(...batch);
  }
  return full;
}

function bulkReviewedState(order) {
  return crypto.createHash('sha256').update(JSON.stringify([
    order.updatedAt, order.status, order.verificationStatus, order.verificationRunId, order.headSha,
    order.verificationAttempts, order.humanDecisionVersion, order.nodes, order.targets, order.appends,
    order.escalationMeta, order.pendingHumanApproval, order.continuationOf, order.humanResolvedAt,
  ])).digest('hex');
}

module.exports = {
  PENDING_WORK_ORDER_VERIFICATIONS,
  loadAccessibleWorkOrders,
  loadHumanWorkOrderLedgers,
  loadInboxRecords,
  projectInboxRecords,
  summarizeWorkOrder,
  sortWorkOrderSummaries,
  readLedgerSnapshot,
  broadcastHumanDecision,
  decisionRecipients,
  broadcastBulkResolutions,
  sendBulkResolutionNotifications,
  contextualInboxOrder,
  contextualInboxOrderWithContext,
  hydrateSelectedWorkOrders,
  bulkStateError,
  bulkReviewedState,
};
