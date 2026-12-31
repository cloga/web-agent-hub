'use strict';

const { isDeepStrictEqual } = require('node:util');
const { isDurableManagedWorkOrder } = require('./durableWorkflowBridge');
const { normalizeRepo } = require('./githubAuth');
const { createGitHubIssueReader } = require('./githubIssueEvidence');
const { HOST_ONLINE_TTL_MS } = require('./hostCapacity');
const { roomSweepRemainingMs, roomSweepSignal, withRoomSweepDeadline } = require('./roomSweepDeadline');
const { authorizedMergeOwner, confirmedMergePatch, notifyMergeResult, dispatchHostPrMerge,
  reconcileTier1BranchUpdate, branchSyncFallback, isUnifiedPremergeOrder } = require('./superMasterVerifier');
const { appendTarget, executionReceiptId, isActiveAppend } = require('./workOrderAppendLifecycle');
const {
  boundWorkOrderPr, matchesExecutionReceipt, isTerminalExecutionReceipt, extractWorkOrderDeliveryEvidence,
} = require('./workOrderDeliveryEvidence');
const { workOrderGitProvider } = require('./workOrderGitProvider');
const { TERMINAL_NODE_STATUSES, deliveryAppends } = require('./workOrders');
const { isExternallyMergedDelivery, mergeReconciliationGeneration } = require('./workOrderMergeState');
const { hasPendingMergeReceipt } = require('./workOrderInbox');
const { canRetryVerificationBase, hasPendingVerificationBaseRetry, isVerificationBaseRetryDue } = require('./workOrderSerialVerification');
const {
  TERMINAL_MERGE_STATE_STATUSES,
  assertMergeStateConsistency,
  normalizeMergeStateTransition,
} = require('./workOrderStateMachine');
const { sendToUser } = require('./webPubSub');

const MAX_READS = 3;
const READ_WINDOW_MS = 15 * 60_000;
const READ_TIMEOUT_MS = 1500;
const MIN_BASE_RETRY_EXTERNAL_MERGE_BUDGET_MS = 4000;
const IMMEDIATE_STALE_BASE_REVERIFY_MS = 10_000;
const MERGED_TURN_GRACE_MS = 5 * 60_000;
const STALE_EXECUTION_MS = 30 * 60_000;

function due(order, nowMs) {
  if (!hasPendingMergeReceipt(order)) return false;
  const merge = order.mergeState;
  if (TERMINAL_MERGE_STATE_STATUSES.has(merge?.status)) return false;
  if (!(Date.parse(merge.dispatchedAt) <= nowMs) || merge.reconciliation?.exhaustedAt) return false;
  if (merge.status === 'merging' || merge.code === 'MERGE_DISPATCH_UNCONFIRMED') return Date.parse(merge.leaseUntil) <= nowMs;
  return !merge.reconciliation || Date.parse(merge.reconciliation.nextCheckAt) <= nowMs;
}

function exhausted(check, at) {
  return { ...check, exhaustedAt: at, nextCheckAt: '', nextAction: 'inspect_merge_evidence' };
}

async function reconcileTier1Sync({ store, order, nowMs, send, hosts }) {
  if (isDurableManagedWorkOrder(order)) return order;
  const { mergeState: merge } = order;
  if (!hasPendingMergeReceipt(order)) return order;
  if (merge.status === 'waiting_sync_ci') {
    const reader = createGitHubIssueReader(merge.repo, { signal: roomSweepSignal(AbortSignal.timeout(8500)) });
    order = await reconcileTier1BranchUpdate({ store, order, reader, nowMs });
    if (order.mergeState?.status !== 'sync_ready') {
      if (order.mergeState?.status === 'failed') await notifyMergeResult(order, send);
      return order;
    }
  }
  const ready = order.mergeState;
  if (!await authorizedMergeOwner(store, order)) return order;
  if (nowMs >= ready.syncReadyDeadlineAt) {
    const saved = await store.mutateWorkOrder(order.roomId, order.workOrderId, async (latest) => (
      isDeepStrictEqual(ready, latest.mergeState) && await authorizedMergeOwner(store, latest)
        ? { patch: branchSyncFallback(latest, 'REDISPATCH_EXHAUSTED', nowMs), result: { expired: true } }
        : { abort: true }
    ));
    if (saved.result?.expired) await notifyMergeResult(saved.workOrder, send);
    return saved.workOrder || order;
  }
  const result = await dispatchHostPrMerge({
    store, workOrder: order, hosts: hosts.filter((host) => host.hostId === ready.hostId), sendToUser, nowMs,
  });
  if (result.workOrder && (!result.workOrder.mergeState || result.workOrder.mergeState.status === 'failed')) {
    await notifyMergeResult(result.workOrder, send);
  }
  return result.workOrder || order;
}

async function reconcileMergeReceipt({ store, order, nowMs, send, hosts = [] }) {
  if (isDurableManagedWorkOrder(order)) return order;
  if (['waiting_sync_ci', 'sync_ready'].includes(order.mergeState?.status)) {
    return reconcileTier1Sync({ store, order, nowMs, send, hosts });
  }
  if (!due(order, nowMs)) return order;
  const { roomId, workOrderId } = order;
  const at = new Date(nowMs).toISOString();
  // Reserve the read before leaving storage. A cold worker inherits the same deadline and attempt count.
  const claim = await store.mutateWorkOrder(roomId, workOrderId, async (latest) => {
    const merge = latest.mergeState;
    if (!isDeepStrictEqual(merge, order.mergeState) || !due(latest, nowMs)) return { abort: true };
    const parent = await authorizedMergeOwner(store, latest);
    if (!parent) return { abort: true };
    const prior = merge.reconciliation;
    if (prior && (prior.attempts >= MAX_READS || nowMs >= Date.parse(prior.deadlineAt))) {
      return {
        patch: { mergeState: normalizeMergeStateTransition(merge, { ...merge, reconciliation: exhausted(prior, at) }) },
      };
    }
    const attempts = (prior?.attempts ?? 0) + 1;
    const deadlineAt = prior?.deadlineAt || new Date(nowMs + READ_WINDOW_MS).toISOString();
    const next = Math.min(Date.parse(deadlineAt), nowMs + 60_000 * 2 ** (attempts - 1));
    const reconciliation = {
      ownerSessionId: parent.sessionId, attempts, deadlineAt, lastCheckedAt: at,
      firstCheckedAt: prior?.firstCheckedAt || at, nextCheckAt: new Date(next).toISOString(),
      nextAction: 'read_github_merge', reason: 'read_pending',
    };
    return {
      patch: {
        mergeState: normalizeMergeStateTransition(merge, {
          ...merge, status: 'inconclusive', code: 'MERGE_UNCONFIRMED', reconciliation,
        }),
      },
      result: { memberId: parent.memberId },
    };
  });
  if (!claim.result) return claim.workOrder;

  const merge = claim.workOrder.mergeState;
  const check = merge.reconciliation;
  const signal = roomSweepSignal(AbortSignal.timeout(Math.min(READ_TIMEOUT_MS, Date.parse(check.deadlineAt) - nowMs)));
  const receipt = await createGitHubIssueReader(merge.repo, { signal }).readMergeReceipt(merge, nowMs);
  roomSweepSignal()?.throwIfAborted();
  const saved = await store.mutateWorkOrder(roomId, workOrderId, async (latest) => {
    // A host callback, a replacement claim or a changed delivery always beats this observation.
    if (!isDeepStrictEqual(latest.mergeState, merge)) return { abort: true };
    const parent = await authorizedMergeOwner(store, latest);
    if (!parent || parent.sessionId !== check.ownerSessionId || parent.memberId !== claim.result.memberId) return { abort: true };
    if (receipt.mergeCommitSha) {
      const confirmed = confirmedMergePatch(latest, { ...receipt, verifiedAt: at, source: 'github_pull_request' });
      const nextMergeState = normalizeMergeStateTransition(latest.mergeState, confirmed.mergeState);
      assertMergeStateConsistency({ ...latest, mergeState: nextMergeState });
      return {
        patch: { ...confirmed, mergeState: nextMergeState },
        result: { confirmed: true },
      };
    }
    const observed = { ...check, reason: receipt.reason };
    const reconciliation = check.attempts >= MAX_READS ? exhausted(observed, at) : observed;
    return {
      patch: { mergeState: normalizeMergeStateTransition(merge, { ...merge, reconciliation }) },
    };
  });
  if (saved.result?.confirmed) await notifyMergeResult(saved.workOrder, send);
  return saved.workOrder;
}

function runningMergeScope(order, nowMs) {
  if (isDurableManagedWorkOrder(order)) return null;
  if (order.status !== 'running' || order.stoppedAt || order.supersededBy || order.humanResolvedAt || order.continuationReservation
    || order.verificationStatus === 'stopped' || hasPendingMergeReceipt(order)
    || order.configSnapshot?.executionMode === 'readonly'
    || order.configSnapshot?.deliveryContract?.state === 'issue_created') return null;
  const active = (order.appends || []).filter((append) => isActiveAppend(append) || append?.status === 'retrying');
  if (active.length > 1 || active.some(({ status, startedAt }) => status !== 'running' || !Number.isFinite(Date.parse(startedAt)))) return null;
  const append = active[0];
  const project = order.configSnapshot?.projectRepo || order.projectRepo;
  const repo = normalizeRepo(project?.repo || project) || (!append && boundWorkOrderPr(order)?.repo);
  if (!repo) return null;
  const nodes = Object.entries(order.nodes || {});
  if (!nodes.length) return null;
  const target = append && appendTarget(order, append);
  const turns = nodes.flatMap(([hostId, node]) => !append?.execSessionId && append
    && hostId === target.hostId && node.turnId === append.turnId ? [] : [{ hostId, sessionId: node.execSessionId, record: node }]);
  if (append) turns.push({ ...target, record: append, append });
  if (turns.some(({ hostId, sessionId, record }) => record.dispatchStatus === 'pending'
    || (!TERMINAL_NODE_STATUSES.has(record.status) && (record.status !== 'running' || !hostId || !sessionId || !record.turnId)))) return null;
  const latestStart = Math.max(...[
    order.createdAt, order.dequeuedAt, ...nodes.map(([, node]) => node.startedAt),
    ...(order.appends || []).map((append) => append.startedAt),
  ].map(Date.parse).filter(Number.isFinite));
  if (!Number.isFinite(latestStart) || nowMs - latestStart < MERGED_TURN_GRACE_MS) return null;
  return { repo, append, turns, dispatchedAt: new Date(latestStart).toISOString() };
}

async function executionReceipt(store, order, { record, sessionId, append, hostId }) {
  const { turnId } = record;
  const canonical = await store.getInsertedMessage(sessionId, executionReceiptId(turnId, append));
  if (canonical) return canonical;
  const session = await store.getSession(sessionId);
  if (session?.hostId !== hostId || session?.workOrderId !== order.workOrderId
    || session?.workOrderRoomId !== order.roomId) return null;
  const page = await store.listMessagePage(sessionId, { limit: 20 });
  return page?.messages.findLast((message) => message.turnId === turnId && isTerminalExecutionReceipt(message));
}

function prBinding(value, repo) {
  if (!value || (!value.prNumber && !value.prUrl && !value.headSha && !value.repo)) return undefined;
  const url = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)\/?$/i.exec(value.prUrl || '');
  const prNumber = Number(value.prNumber || url?.[2] || 0);
  const headSha = String(value.headSha || '').toLowerCase();
  if (!Number.isSafeInteger(prNumber) || prNumber < 0
    || (value.repo && normalizeRepo(value.repo) !== repo)
    || (value.prUrl && (normalizeRepo(url?.[1]) !== repo || Number(url?.[2]) !== prNumber))
    || (headSha && !/^[a-f0-9]{40}$/.test(headSha))) return null;
  return { repo, prNumber, headSha };
}

async function observeRunningMerge(store, order, nowMs, readIssueLink) {
  const scope = runningMergeScope(order, nowMs);
  if (!scope) return null;
  const { repo, turns, append, dispatchedAt } = scope;
  const deliveryKey = `${Number(order.batchAttempt || 1)}:${deliveryAppends(order.appends).length}`;
  const precheck = !append && order.verificationPrecheck;
  const currentPrecheck = precheck && (precheck.deliveryKey === deliveryKey
    || (!precheck.deliveryKey && deliveryKey === '1:0')) ? precheck : null;
  const initial = deliveryKey === '1:0' && !order.appends?.length;
  const current = !append && (initial || currentPrecheck) ? boundWorkOrderPr(order) : null;
  const operation = order.configSnapshot?.deliveryContract;
  const sources = [current, currentPrecheck?.prReady, append?.deliveryEvidence, operation?.state === 'pr_merged' ? operation : null];
  if (initial) sources.push(order, order.deliveryEvidence, order.releaseEvidence, order.mergeState);
  let settled = true;
  for (const turn of turns) {
    const { hostId, sessionId, record } = turn;
    if (TERMINAL_NODE_STATUSES.has(record.status)) continue;
    roomSweepSignal()?.throwIfAborted();
    const host = await store.getHost(hostId);
    const seen = Date.parse(host?.lastSeenAt);
    const fresh = nowMs - seen < HOST_ONLINE_TTL_MS;
    const receipt = await executionReceipt(store, order, turn);
    const wait = record.backgroundWait?.deliveryBinding;
    if (wait && !matchesExecutionReceipt({ turnId: record.turnId, deliveryBinding: wait }, order, sessionId, record.turnId)) return null;
    if (receipt && (!matchesExecutionReceipt(receipt, order, sessionId, record.turnId)
      || !(Date.parse(receipt.createdAt) >= Date.parse(record.startedAt || order.createdAt)))) return null;
    if (!append || turn.append) {
      const evidence = receipt?.deliveryEvidenceResolved ? receipt.deliveryEvidence
        : receipt && extractWorkOrderDeliveryEvidence(receipt, order, { sessionId, turnId: record.turnId });
      if (evidence?.deliveryEvidenceError || (receipt?.deliveryEvidence && !evidence)) return null;
      sources.push(wait, record.deliveryEvidence, receipt?.deliveryBinding, evidence);
    }
    if ((fresh && host.activeTurnIds?.includes(record.turnId)) || await store.getPendingTurn(hostId, record.turnId)) {
      settled = false;
    } else if (receipt && isTerminalExecutionReceipt(receipt)) {
      if (!(nowMs - Date.parse(receipt.createdAt) >= MERGED_TURN_GRACE_MS)) settled = false;
    } else {
      const lastActivity = Date.parse(record.backgroundWait?.lastHeartbeatAt || record.startedAt || order.createdAt);
      if (!(nowMs - lastActivity >= STALE_EXECUTION_MS) || Date.parse(record.backgroundWait?.deadlineAt) > nowMs
        || (fresh ? (!Array.isArray(host.activeTurnIds) || host.draining || host.turnInventoryComplete === false || seen < lastActivity) : !(nowMs - seen >= STALE_EXECUTION_MS))) settled = false;
    }
  }
  const bindings = sources.map((source) => prBinding(source, repo)).filter((binding) => binding !== undefined);
  if (bindings.includes(null)) return null;
  const numbers = new Set(bindings.map((binding) => binding.prNumber).filter(Boolean));
  if (numbers.size > 1) return null;
  const heads = new Set(bindings.map((binding) => binding.headSha).filter(Boolean));
  if (heads.size > 1) return null;
  let binding = bindings.find(({ prNumber }) => prNumber);
  if (!binding && initial && readIssueLink) {
    const link = await store.getWorkOrderIssueLink(repo, order.roomId, order.workOrderId);
    if (link?.sourceCreatedAt === order.createdAt && link.roomId === order.roomId && link.workOrderId === order.workOrderId
      && normalizeRepo(link.issue?.repo) === repo && link.prNumbers?.length === 1) {
      binding = prBinding({ prNumber: link.prNumbers[0] }, repo);
    }
  }
  if (!binding) return null;
  const expectedBaseRef = (initial && order.mergeState?.expectedBaseRef) || currentPrecheck?.reviewBase?.ref || undefined;
  return { settled, candidate: { ...binding, headSha: [...heads][0] || '', dispatchedAt, expectedBaseRef } };
}

async function reconcileRunningMergedOrder({ store, order, reader, nowMs, send, openNumbers, ownsLease, readIssueLink }) {
  if (isDurableManagedWorkOrder(order)) return null;
  const observed = await observeRunningMerge(store, order, nowMs, readIssueLink);
  if (!observed || openNumbers.has(observed.candidate.prNumber)) return null;
  const { candidate } = observed;
  const receipt = await reader.readMergeReceipt(candidate, nowMs, { allowLegacyBinding: true });
  roomSweepSignal()?.throwIfAborted();
  const age = nowMs - Date.parse(receipt.mergedAt);
  if (!receipt.mergeCommitSha || age < MERGED_TURN_GRACE_MS) return null;
  const stall = age >= STALE_EXECUTION_MS
    ? { kind: 'merged_execution_unsettled', repo: candidate.repo, prNumber: candidate.prNumber } : null;
  if (!observed.settled) return stall;
  const at = new Date(nowMs).toISOString();
  const saved = await store.mutateWorkOrder(order.roomId, order.workOrderId, async (latest) => {
    if (!isDeepStrictEqual(latest, order)) return { abort: true };
    const current = await observeRunningMerge(store, latest, nowMs, readIssueLink);
    if (!isDeepStrictEqual(current?.candidate, candidate)) return { abort: true };
    if (!current.settled) return { abort: true, result: 'execution_unsettled' };
    if (!await ownsLease()) return { abort: true };
    roomSweepSignal()?.throwIfAborted();
    const { repo, prNumber } = candidate;
    const mergeState = {
      repo, prNumber, headSha: receipt.headSha, ...(candidate.expectedBaseRef ? { expectedBaseRef: candidate.expectedBaseRef } : {}),
      prUrl: `https://github.com/${repo}/pull/${prNumber}`,
      reconciliation: { externalGeneration: mergeReconciliationGeneration(latest) },
    };
    // A GitHub receipt confirms the merge, not a Hub review or human approval.
    const confirmed = confirmedMergePatch({ ...latest, mergeState, verificationPrecheck: null }, {
      ...receipt, verifiedAt: at, source: 'github_pull_request',
    });
    const nextMergeState = normalizeMergeStateTransition(latest.mergeState, confirmed.mergeState);
    const nextVerificationStatus = latest.verificationStatus === 'escalated' ? 'escalated' : 'merged_externally';
    assertMergeStateConsistency({
      ...latest, status: 'completed', verificationStatus: nextVerificationStatus, mergeState: nextMergeState,
    });
    const settle = (record) => record.status === 'running'
      ? { ...record, status: 'completed', completedAt: at, backgroundWait: null, mergeReconciledAt: at } : record;
    const nodes = Object.fromEntries(Object.entries(latest.nodes).map(([id, node]) => [id, settle(node)]));
    return {
      patch: {
        status: 'completed', completedAt: at, nodes,
        ...(latest.appends?.length ? { appends: latest.appends.map(settle) } : {}),
        verificationStatus: nextVerificationStatus,
        verificationReworkPending: false, verificationAutoRestartPending: false, verificationAlertPending: false,
        verificationSerial: null, verificationSerialRework: null, verificationBaseRetry: null, triageState: '',
        mergeState: nextMergeState, releaseStatus: confirmed.releaseStatus,
      },
      result: 'reconciled',
    };
  });
  if (saved.result === 'reconciled') await notifyMergeResult(saved.workOrder, send);
  return saved.result === 'execution_unsettled' ? stall : null;
}

function resolveExpectedBaseBranch(order, prevBase, project) {
  const candidates = [prevBase?.ref, order?.configSnapshot?.baselineRef, project?.ref, project?.baseBranch];
  for (const raw of candidates) {
    const cleaned = String(raw || '').trim()
      .replace(/^refs\/heads\//, '')
      .replace(/^(?:refs\/remotes\/)?origin\//, '');
    if (cleaned && !/^[0-9a-f]{7,40}$/i.test(cleaned)) return cleaned;
  }
  return '';
}

async function reconcilePendingBaseRetryExternalMerge({ store, order, nowMs = Date.now(), send, preparationGuard }) {
  if (!order || order.status !== 'completed' || order.stoppedAt || order.supersededBy
    || isExternallyMergedDelivery(order) || !hasPendingVerificationBaseRetry(order)
    || !canRetryVerificationBase(order) || (preparationGuard && !preparationGuard(order))
    || !isUnifiedPremergeOrder(order)
    || order.configSnapshot?.executionMode === 'readonly'
    || order.configSnapshot?.deliveryContract?.state === 'issue_created'
    || workOrderGitProvider(order).provider === 'ado') {
    return { reconciled: false, workOrder: order };
  }
  const remaining = roomSweepRemainingMs();
  if (Number.isFinite(remaining) && Math.floor(remaining / 2) < MIN_BASE_RETRY_EXTERNAL_MERGE_BUDGET_MS) {
    return { reconciled: false, workOrder: order };
  }
  const project = order.configSnapshot?.projectRepo || order.projectRepo;
  const boundRepo = normalizeRepo(project?.repo || project);
  const candidate = boundWorkOrderPr(order);
  const prevBase = order.verificationBaseRetry?.previousBase;
  const prevRepo = normalizeRepo(prevBase?.repo);
  const prevPr = Number(prevBase?.prNumber);
  const hasPrev = Boolean(prevRepo && Number.isSafeInteger(prevPr) && prevPr > 0);
  if (candidate && hasPrev && (candidate.repo !== prevRepo || candidate.prNumber !== prevPr)) {
    return { reconciled: false, workOrder: order };
  }
  const repo = candidate?.repo || prevRepo;
  const prNumber = candidate?.prNumber || prevPr;
  if (!repo || (boundRepo && repo !== boundRepo) || !Number.isSafeInteger(prNumber) || prNumber < 1) {
    return { reconciled: false, workOrder: order };
  }
  const expectedBaseRef = resolveExpectedBaseBranch(order, prevBase, project);
  const dispatchedAt = order.createdAt || order.startedAt || '';
  if (!dispatchedAt) return { reconciled: false, workOrder: order };

  const readTimeoutMs = Number.isFinite(remaining)
    ? Math.min(READ_TIMEOUT_MS, Math.max(400, Math.floor(remaining / 6)))
    : READ_TIMEOUT_MS;
  const signal = roomSweepSignal(AbortSignal.timeout(readTimeoutMs));
  let receipt;
  try {
    receipt = await createGitHubIssueReader(repo, { signal })
      .readMergeReceipt({ prNumber, headSha: '', dispatchedAt, expectedBaseRef }, nowMs, { allowLegacyBinding: true });
  } catch (error) {
    if (roomSweepSignal()?.aborted) throw error;
    return { reconciled: false, workOrder: order };
  }
  roomSweepSignal()?.throwIfAborted();
  if (!receipt?.mergeCommitSha) return { reconciled: false, workOrder: order };

  const at = new Date(nowMs).toISOString();
  const expectedGen = mergeReconciliationGeneration(order);
  const saved = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => {
    if (!latest || latest.status !== 'completed' || latest.stoppedAt || latest.supersededBy
      || isExternallyMergedDelivery(latest) || !hasPendingVerificationBaseRetry(latest)
      || !canRetryVerificationBase(latest) || (preparationGuard && !preparationGuard(latest))
      || !isDeepStrictEqual(latest.verificationBaseRetry, order.verificationBaseRetry)
      || mergeReconciliationGeneration(latest) !== expectedGen) {
      return { abort: true };
    }
    const mergeState = {
      repo, prNumber, headSha: receipt.headSha,
      ...(expectedBaseRef ? { expectedBaseRef } : {}),
      prUrl: `https://github.com/${repo}/pull/${prNumber}`,
      reconciliation: { externalGeneration: expectedGen },
    };
    // A GitHub receipt confirms the merge, not a Hub review or human approval.
    const confirmed = confirmedMergePatch({ ...latest, mergeState, verificationPrecheck: null }, {
      ...receipt, verifiedAt: at, source: 'github_pull_request',
    });
    const nextMergeState = normalizeMergeStateTransition(latest.mergeState, confirmed.mergeState);
    assertMergeStateConsistency({
      ...latest, verificationStatus: 'merged_externally', mergeState: nextMergeState,
    });
    return {
      patch: {
        verificationStatus: 'merged_externally',
        verificationReworkPending: false, verificationAutoRestartPending: false, verificationAlertPending: false,
        verificationSerial: null, verificationSerialRework: null, verificationBaseRetry: null, triageState: '',
        ...(latest.escalationMeta?.blockerCategory === 'l3_human_approval' ? { escalationMeta: null } : {}),
        mergeState: nextMergeState, releaseStatus: confirmed.releaseStatus,
      },
      result: 'reconciled',
    };
  });
  if (saved?.result === 'reconciled') {
    if (typeof send === 'function') await notifyMergeResult(saved.workOrder, send);
    return { reconciled: true, workOrder: saved.workOrder };
  }
  return { reconciled: false, workOrder: saved?.workOrder || order };
}

async function triggerImmediateStaleBaseReverification({
  store, roomId, workOrder, mergeDispatch, triggerVerification, nowMs = Date.now(), logger,
}) {
  if (!mergeDispatch || mergeDispatch.dispatched !== false
    || !['stale_review_base', 'missing_independent_review_for_base'].includes(mergeDispatch.reason)
    || !isVerificationBaseRetryDue(workOrder, nowMs) || typeof triggerVerification !== 'function') {
    return { workOrder, mergeDispatch };
  }
  try {
    const reverify = await withRoomSweepDeadline(Date.now() + IMMEDIATE_STALE_BASE_REVERIFY_MS, () =>
      triggerVerification(store, roomId, workOrder, { nowMs }));
    if (reverify?.reconciledExternalMerge && reverify.workOrder) {
      return {
        workOrder: reverify.workOrder,
        mergeDispatch: {
          ...mergeDispatch,
          dispatched: false,
          reason: 'already_merged',
          reconciledExternalMerge: true,
          verificationStatus: reverify.workOrder.verificationStatus || 'merged_externally',
        },
      };
    }
    const nextStatus = String(reverify?.workOrder?.verificationStatus || '').trim();
    const isTriageOrEscalated = ['needs_lead_triage', 'needs_lead_triage_incomplete', 'escalated'].includes(nextStatus);
    const startedVerification = nextStatus === 'preparing' || nextStatus === 'verifying';
    const reworkTriggered = !isTriageOrEscalated && !startedVerification
      && (nextStatus === 'rejected' || nextStatus === 'pending_delivery' || reverify?.stage1ShortCircuited === true);
    if (startedVerification || reworkTriggered || isTriageOrEscalated || (nextStatus && nextStatus !== 'pending_verification')) {
      return {
        workOrder: reverify.workOrder,
        mergeDispatch: {
          ...mergeDispatch,
          ...(startedVerification ? { reverificationTriggered: true } : {}),
          ...(reworkTriggered ? { reworkTriggered: true } : {}),
          verificationStatus: nextStatus || (reworkTriggered ? 'rejected' : ''),
        },
      };
    }
    return { workOrder: reverify?.workOrder || workOrder, mergeDispatch };
  } catch (error) {
    (logger?.warn || console.warn)('[work-orders] Immediate stale_review_base reverification deferred to sweep:', error?.message || error);
    return { workOrder, mergeDispatch };
  }
}

function serializeMergeDispatch(mergeDispatch) {
  if (!mergeDispatch) return undefined;
  return {
    dispatched: mergeDispatch.dispatched === true,
    reason: mergeDispatch.reason || '',
    requestId: mergeDispatch.requestId || '',
    hostId: mergeDispatch.hostId || '',
    ...(mergeDispatch.reverificationTriggered ? { reverificationTriggered: true } : {}),
    ...(mergeDispatch.reworkTriggered ? { reworkTriggered: true } : {}),
    ...(mergeDispatch.reconciledExternalMerge ? { reconciledExternalMerge: true } : {}),
    ...(mergeDispatch.verificationStatus ? { verificationStatus: mergeDispatch.verificationStatus } : {}),
  };
}

module.exports = {
  reconcileMergeReceipt,
  runningMergeScope,
  reconcileRunningMergedOrder,
  reconcilePendingBaseRetryExternalMerge,
  triggerImmediateStaleBaseReverification,
  serializeMergeDispatch,
};
