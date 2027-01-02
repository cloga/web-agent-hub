'use strict';

const { projectLiveRelease } = require('./liveE2e');
const { normalizeRepo } = require('./githubAuth');

const { hasHumanBoundary, hasPendingHumanApproval, hasBlockedHumanDecision,
  isHumanBoundaryClosed, isRetiredWorkOrder, isCurrentMergedDelivery } = require('./humanBoundaryGate');
const { LEAD_TRIAGE, LEAD_TRIAGE_INCOMPLETE, hasExhaustedLeadTriage } = require('./leadTriage');
const { ledgerEvidenceFor, ledgerExcerpt } = require('./workOrderLedgerEvidence');
const { PR_PHASES, derivePrPhase, isPrPhaseNeedsYou } = require('./prPhaseTracker');

const TERMINAL_STATUSES = new Set([
  'done', 'completed', 'partial', 'blocked', 'offline', 'timed_out', 'failed',
  'error', 'stopped', 'cancelled', 'canceled',
]);
const BUCKETS = Object.freeze(['needs_decision', 'in_flight', 'completed_digest']);
const COUNT_KEYS = { needs_decision: 'needsDecision', in_flight: 'inFlight', completed_digest: 'completedDigest' };
const FAILURE_STATUSES = new Set(['failed', 'blocked', 'timed_out', 'error']);
const ACTIVE_STATUSES = new Set(['running', 'queued', 'queued_blocked', 'preparing', 'retrying', 'reworking', 'verifying']);
const DAY_MS = 24 * 60 * 60 * 1000;
const PR_URL_RE = /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]*\/[a-z0-9._-]+)\/pull\/([1-9]\d*)\/?(?:[?#]\S*)?$/i;

function isInternalWorkOrder(order) {
  return /^(legacy_sm_verify_|sm_verify_)/.test(order.workOrderId || '')
    || order.recoveredFromSession === true;
}

function hasPendingMergeReceipt(order) {
  const merge = order.mergeState;
  return order.verificationStrategy === 'hub_unified_premerge'
    && (['merging', 'inconclusive', 'waiting_sync_ci', 'sync_ready'].includes(merge?.status)
      || (merge?.status === 'dispatch_failed' && !merge.code)
      || (merge?.status === 'failed' && merge.code === 'MERGE_UNCONFIRMED'))
    && order.status === 'completed' && !order.stoppedAt && !order.supersededBy && !order.humanResolvedAt
    && !order.pendingHumanApproval && !order.pendingApproval
    && (!merge.verificationRunId || merge.verificationRunId === order.verificationRunId)
    && (order.verificationStatus === 'verified' || (order.verificationStatus === 'escalated'
      && order.escalationMeta?.blockerCategory === 'l3_human_approval' && Boolean(order.humanApprovedAt)));
}

function hasLiveWork(order) {
  if (isRetiredWorkOrder(order) || isStopped(order)) return false;
  const active = (item) => ACTIVE_STATUSES.has(String(item?.status || '').toLowerCase());
  const settled = order.verificationStatus === 'verified' || isCurrentMergedDelivery(order);
  if ((order.appends || []).some(active) || hasPendingMergeReceipt(order)) return true;
  if (active({ status: order.status || 'queued' }) && (!settled || ['running', 'retrying'].includes(order.status))) return true;
  if (order.humanResolvedAt || settled) return false;
  return Object.values(order.nodes || {}).some(active) || (order.targets || []).some(active)
    || order.verificationReworkPending === true
    || ['pending_verification', 'preparing', 'verifying'].includes(order.verificationStatus)
    || (order.humanDecisions || []).some((decision) => decision.status === 'pending');
}

const isStopped = (order) => Boolean(order.stoppedAt || order.cancelledAt || order.revokedAt
  || ['stopped', 'canceled', 'cancelled'].includes(order.status) || order.verificationStatus === 'stopped');

function failureReferenceTime(order) {
  const validTimes = (values) => values.map((value) => Date.parse(value)).filter(Number.isFinite);
  const terminalTimes = validTimes([
    order.completedAt, order.finishedAt,
    ...Object.values(order.nodes || {}).filter((node) => FAILURE_STATUSES.has(node?.status))
      .flatMap((node) => [node.completedAt, node.finishedAt]),
    ...(order.appends || []).filter((append) => FAILURE_STATUSES.has(append.status))
      .flatMap((append) => [append.completedAt, append.finishedAt]),
  ]);
  if (terminalTimes.length) return Math.max(...terminalTimes);
  // Legacy orders may only have updatedAt. Human audit writes must not restart that clock.
  const reviewedTimes = validTimes((order.humanDecisions || [])
    .filter((decision) => decision.deliveryStatus === order.status
      && (decision.verificationRunId || '') === (order.verificationRunId || '')
      && (decision.headSha || '') === (order.headSha || ''))
    .map((decision) => decision.reviewedFailureAt || decision.reviewedUpdatedAt));
  if (reviewedTimes.length) return Math.min(...reviewedTimes);
  return validTimes([order.failureReferenceAt, order.updatedAt, order.createdAt])[0] ?? NaN;
}

function workOrderStaleAfter(order) {
  return FAILURE_STATUSES.has(order.status) && !order.escalationMeta && !hasHumanBoundary(order)
    && !isPrPhaseNeedsYou(resolveWorkOrderPrPhase(order))
    ? failureReferenceTime(order) + DAY_MS : NaN;
}

function resolveWorkOrderPrPhase(order) {
  if (!order || typeof order !== 'object') return null;
  if (isCurrentMergedDelivery(order)) return 'settled';
  const prMeta = order.prDelivery || order.pr || order.pullRequest || null;
  const ciFixState = order.ciFixState || prMeta?.ciFixState || null;
  const settledCommits = order.settledCommits === true;
  if (prMeta && typeof prMeta === 'object') {
    return derivePrPhase(prMeta, { settledCommits, ciFixState });
  }
  if (settledCommits) {
    return derivePrPhase(null, { settledCommits: true, ciFixState });
  }
  const ds = order.deliverySummary || order.ledgerEvidence?.deliverySummary || ledgerEvidenceFor(order).deliverySummary;
  const ms = order.mergeState;
  const hasPr = Boolean(
    (ds && Number.isSafeInteger(ds.prNumber) && ds.prNumber > 0)
    || (ms && Number.isSafeInteger(ms.prNumber) && ms.prNumber > 0),
  );
  if (hasPr) {
    if (ds?.checksFailed > 0 && (ciFixState?.exhausted === true || ciFixState?.haltedNoNewRun === true)) return 'ci_failed';
    if (ms?.status === 'merging' || ms?.autoMergeEnabled === true) return 'merging';
    return 'review';
  }
  if (typeof order.prPhase === 'string' && PR_PHASES.includes(order.prPhase)) {
    return order.prPhase;
  }
  return null;
}

function classifyWorkOrder(order) {
  if (isRetiredWorkOrder(order)) return 'completed_digest';
  if (hasLiveWork(order)) return 'in_flight';
  if (hasHumanBoundary(order)) return 'needs_decision';
  if (order.humanResolvedAt || isStopped(order) || isCurrentMergedDelivery(order)) return 'completed_digest';
  if (isPrPhaseNeedsYou(resolveWorkOrderPrPhase(order))) return 'needs_decision';
  if (order.verificationStatus === 'verified') return 'completed_digest';
  if (hasExhaustedLeadTriage(order)) return 'needs_decision';
  if (['escalated', LEAD_TRIAGE_INCOMPLETE].includes(order.status)
    || [order.triageState, order.verificationStatus, order.status].includes(LEAD_TRIAGE)) {
    return 'in_flight';
  }
  // Follow-ups have their own delivery/retry lifecycle; they do not reopen the work order.
  return 'completed_digest';
}

function isActiveWorkOrder(order) {
  return !isInternalWorkOrder(order) && classifyWorkOrder(order) !== 'completed_digest';
}

function needsHumanDecision(order) {
  return classifyWorkOrder(order) === 'needs_decision';
}

function repository(order) {
  const repo = order.projectRepo || order.configSnapshot?.projectRepo;
  return typeof repo === 'string' ? repo.trim().toLowerCase() : String(repo?.repo || '').trim().toLowerCase();
}

const TITLE_CJK_RE = /[\u3400-\u9fff]/u;
const TITLE_WORD_RE = /[a-z]{3,}/gi;
const TITLE_NON_ALNUM_RE = /[^\p{L}\p{N}]/gu;
const TITLE_PREFIX_ONE_RE = /^\[(自治改派|故障改派|超时续跑|接力合入|Host Ops|Readonly Audit|派单|重试|续跑)\]\s*/i;

function parseWorkOrderTitlePrefixes(value) {
  let rest = String(value || '').trim();
  const tags = [];
  for (let i = 0; i < 4; i += 1) {
    const m = TITLE_PREFIX_ONE_RE.exec(rest);
    if (!m) break;
    const tag = m[1].trim();
    if (tag && !tags.includes(tag) && tags.length < 2) tags.push(tag);
    rest = rest.slice(m[0].length).trim();
  }
  return { title: rest || String(value || '').trim(), tags };
}

function stripWorkOrderTitlePrefixes(value) {
  return parseWorkOrderTitlePrefixes(value).title;
}

function buildTitleMeta(value) {
  const text = stripWorkOrderTitlePrefixes(value);
  const substantive = TITLE_CJK_RE.test(text) || (text.match(TITLE_WORD_RE) || []).length >= 4;
  if (!substantive) return { substantive: false, norm: '', grams: null };
  const norm = text.toLowerCase().replace(TITLE_NON_ALNUM_RE, '');
  if (norm.length < 12 || new Set(norm).size < 6) return { substantive: false, norm: '', grams: null };
  return { substantive: true, norm, grams: null };
}

function titleTrigrams(meta) {
  if (!meta.grams) {
    const text = meta.norm;
    const set = new Set();
    for (let i = 0; i <= text.length - 3; i += 1) set.add(text.slice(i, i + 3));
    meta.grams = set;
  }
  return meta.grams;
}

function similarTitleMeta(mx, my) {
  if (!mx.substantive || !my.substantive) return false;
  if (mx.norm === my.norm) return true;
  const gx = titleTrigrams(mx);
  const gy = titleTrigrams(my);
  const maxSize = Math.max(gx.size, gy.size);
  if (Math.min(gx.size, gy.size) / maxSize < 0.9) return false;
  const [small, large] = gx.size <= gy.size ? [gx, gy] : [gy, gx];
  let intersection = 0;
  for (const gram of small) {
    if (large.has(gram)) intersection += 1;
  }
  return intersection / maxSize >= 0.9;
}

function similarTitle(a, b) {
  return similarTitleMeta(buildTitleMeta(a), buildTitleMeta(b));
}

function isFailedHistory(order) {
  return FAILURE_STATUSES.has(order.status) || ['failed', 'blocked', 'escalated'].includes(order.verificationStatus)
    || ['failed', 'dispatch_failed', 'inconclusive'].includes(order.mergeState?.status);
}

function hasConfirmedMerge(order) {
  return isCurrentMergedDelivery(order)
    && (order.releaseStatus?.merged?.status === 'confirmed' || order.mergeState?.status === 'merged');
}

function inboxRepo(order) {
  const snapshot = order.configSnapshot?.projectRepo;
  const boundRepo = (typeof snapshot === 'string' ? snapshot : snapshot?.repo) || repository(order);
  return normalizeRepo(typeof boundRepo === 'string' ? boundRepo.trim() : '');
}

function pullRequestKey(order) {
  const repo = inboxRepo(order);
  if (!repo) return '';
  const contract = order.configSnapshot?.deliveryContract;
  const refs = [
    order, order.mergeState, order.releaseStatus?.merged, order.releaseEvidence,
    order.verificationPrecheck?.prReady, order.acceptedDelivery, order.acceptedDelivery?.precheck?.prReady,
    order.deliveryEvidence, contract?.state === 'pr_merged' ? contract : null,
    ...(order.appends || []).filter((append) => !append?.isolatedFailure).map((append) => append?.deliveryEvidence),
  ];
  let pr = 0;
  for (const ref of refs) {
    if (!ref) continue;
    const explicitRepo = typeof ref.repo === 'string' ? ref.repo.trim() : ref.repo;
    // A bare number from another source cannot erase contradictory repository or URL evidence.
    if (explicitRepo != null && normalizeRepo(explicitRepo) !== repo) return '';
    const url = typeof ref.prUrl === 'string' ? PR_URL_RE.exec(ref.prUrl.trim()) : null;
    if (ref.prUrl != null && ref.prUrl !== '' && (!url || normalizeRepo(url[1]) !== repo)) return '';
    for (const value of [ref.prNumber, url?.[2]]) {
      if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) continue;
      const number = Number(value);
      if (!Number.isSafeInteger(number) || number < 1) continue;
      if (pr && number !== pr) return '';
      pr = number;
    }
  }
  return pr ? `${repo}#${pr}` : '';
}

function isDecisionAbandonEligible(order) {
  return order?.bucket === 'needs_decision' && TERMINAL_STATUSES.has(order.status)
    && !hasLiveWork(order) && !order.humanResolvedAt && !order.pendingHumanApproval && !order.pendingApproval;
}

function buildInboxEntry(order) {
  const createdMs = Date.parse(order.createdAt);
  const repo = repository(order);
  const dispatchKey = typeof order.dispatchKey === 'string' ? order.dispatchKey.trim() : '';
  const eligibleSuccessor = !order.continuationDispatchPending && !isStopped(order)
    && (['running', 'completed', 'done', 'verified'].includes(order.status) || order.verificationStatus === 'verified');
  return {
    order,
    createdMs,
    repo,
    dispatchKey,
    eligibleSuccessor,
    titleMeta: null,
  };
}

function isSameWorkOrder(a, b) {
  return a === b
    || (Boolean(a?.workOrderId) && a.workOrderId === b?.workOrderId && (a.roomId || '') === (b?.roomId || ''));
}

// Callers must supply only records visible to the same member; hidden continuations are not evidence.
function createWorkOrderInboxProjector(orders, { includeBrief = true } = {}) {
  const visible = orders.filter((order) => !isInternalWorkOrder(order));
  const entries = visible.map(buildInboxEntry);
  const getTitleMeta = (entry) => {
    if (!entry.titleMeta) entry.titleMeta = buildTitleMeta(entry.order.title);
    return entry.titleMeta;
  };

  // Build O(1) lookup indices ordered by createdMs descending for fast successor resolution.
  const byCreatedDesc = [...entries].sort((a, b) => (
    (Number.isFinite(b.createdMs) ? b.createdMs : -Infinity)
    - (Number.isFinite(a.createdMs) ? a.createdMs : -Infinity)
  ));
  const byLineage = new Map();
  const byRef = new Map();
  const byRepoDispatchKey = new Map();
  const byRepoNormTitle = new Map();
  const byRepoEligibleTitle = new Map();
  const mergedByPr = new Map();

  for (const entry of byCreatedDesc) {
    const order = entry.order;
    if (entry.eligibleSuccessor || (order.status === 'retrying' && !order.continuationDispatchPending && hasLiveWork(order))) {
      byRef.set(`${order.roomId}/${order.workOrderId}`, order);
    }
    if (hasConfirmedMerge(entry.order)) {
      const key = pullRequestKey(entry.order);
      if (key && !mergedByPr.has(key)) mergedByPr.set(key, entry.order);
    }
    if (!Number.isFinite(entry.createdMs)) continue;
    const lineage = entry.order.continuationOf;
    if (lineage?.roomId && lineage?.workOrderId) {
      const key = `${lineage.roomId}/${lineage.workOrderId}`;
      let list = byLineage.get(key);
      if (!list) { list = []; byLineage.set(key, list); }
      list.push(entry);
    }
    if (!entry.eligibleSuccessor || !entry.repo) continue;
    if (entry.dispatchKey) {
      const key = `${entry.repo}\0${entry.dispatchKey}`;
      let list = byRepoDispatchKey.get(key);
      if (!list) { list = []; byRepoDispatchKey.set(key, list); }
      list.push(entry);
    }
    const tm = getTitleMeta(entry);
    if (tm.substantive) {
      const exactKey = `${entry.repo}\0${tm.norm}`;
      let exactList = byRepoNormTitle.get(exactKey);
      if (!exactList) { exactList = []; byRepoNormTitle.set(exactKey, exactList); }
      exactList.push(entry);

      let repoList = byRepoEligibleTitle.get(entry.repo);
      if (!repoList) { repoList = []; byRepoEligibleTitle.set(entry.repo, repoList); }
      repoList.push(entry);
    }
  }

  const firstNewer = (list, rawEntry, excluded = null) => {
    if (!list) return null;
    for (const candidate of list) {
      if (candidate.createdMs <= rawEntry.createdMs) break;
      if (!isSameWorkOrder(candidate.order, rawEntry.order) && !isSameWorkOrder(candidate.order, excluded)) return candidate;
    }
    return null;
  };

  const findSuccessor = (rawEntry, reservedReplacement) => {
    if (!Number.isFinite(rawEntry.createdMs)) return null;
    const raw = rawEntry.order;
    // A reserved replacement must meet the stronger eligibility check above the historical lineage fallback.
    let best = firstNewer(byLineage.get(`${raw.roomId}/${raw.workOrderId}`), rawEntry, reservedReplacement);
    if (rawEntry.repo) {
      if (rawEntry.dispatchKey) {
        const hit = firstNewer(byRepoDispatchKey.get(`${rawEntry.repo}\0${rawEntry.dispatchKey}`), rawEntry);
        if (hit && (!best || hit.createdMs > best.createdMs)) best = hit;
      }
      const tm = getTitleMeta(rawEntry);
      if (tm.substantive) {
        const exactHit = firstNewer(byRepoNormTitle.get(`${rawEntry.repo}\0${tm.norm}`), rawEntry);
        if (exactHit && (!best || exactHit.createdMs > best.createdMs)) best = exactHit;
        const repoList = byRepoEligibleTitle.get(rawEntry.repo);
        if (repoList) {
          for (const candidate of repoList) {
            if (candidate.createdMs <= rawEntry.createdMs) break;
            if (best && candidate.createdMs <= best.createdMs) break;
            if (isSameWorkOrder(candidate.order, raw)) continue;
            if (similarTitleMeta(tm, getTitleMeta(candidate))) {
              best = candidate;
              break;
            }
          }
        }
      }
    }
    return best ? best.order : null;
  };

  const projectEntry = (entry, now) => {
    const order = entry.order;
    // Projection hints from an older broadcast must never outlive a new execution.
    const { bucket, autoArchivedReason, supersededByWorkOrderId, staleEligible, decisionAbandonEligible,
      decisionBrief, inboxLabel, prPhase: _stalePrPhase, ...raw } = order;
    const result = { ...raw, ...(!bucket && !autoArchivedReason && supersededByWorkOrderId ? { supersededByWorkOrderId } : {}) };
    const stopped = raw.triageState !== LEAD_TRIAGE && !hasLiveWork(raw)
      && (isStopped(raw) || TERMINAL_STATUSES.has(raw.status));
    // Supersession hints never replace approval or write back to the source.
    if (stopped && !hasPendingHumanApproval(raw)
      && !hasBlockedHumanDecision(raw.blockedAsWork)) {
      const replacement = raw.continuationReservation?.replacement;
      const reserved = replacement && byRef.get(`${replacement.roomId}/${replacement.workOrderId}`);
      const failed = TERMINAL_STATUSES.has(raw.status) && isFailedHistory(raw);
      const merged = failed && !hasConfirmedMerge(raw) && mergedByPr.get(pullRequestKey(raw));
      const successor = reserved && !isSameWorkOrder(reserved, raw)
        ? reserved : merged || (failed && findSuccessor(entry, replacement));
      if (successor) {
        result.autoArchivedReason = 'superseded';
        result.supersededByWorkOrderId = successor.workOrderId;
      } else if (failed && Number(now) > workOrderStaleAfter(raw)) result.autoArchivedReason = 'stale';
    }
    const prPhase = resolveWorkOrderPrPhase(result);
    if (prPhase) result.prPhase = prPhase;
    else delete result.prPhase;
    result.bucket = classifyWorkOrder(result, now);
    result.decisionAbandonEligible = isDecisionAbandonEligible(result);
    result.staleEligible = stopped && !isRetiredWorkOrder(raw) && !hasHumanBoundary(raw)
      && !isPrPhaseNeedsYou(prPhase)
      && !(raw.verificationStatus === 'escalated' && Number(raw.verificationAttempts) >= 2)
      && (result.autoArchivedReason === 'stale' || result.autoArchivedReason === 'superseded');
    if (result.autoArchivedReason === 'stale') result.inboxLabel = '历史记录已过期';
    if (includeBrief && result.bucket === 'needs_decision') result.decisionBrief = buildDecisionBrief(result);
    return result;
  };

  return {
    projectAll(now = Date.now()) {
      return entries.map((entry) => projectEntry(entry, now));
    },
    projectOne(order, now = Date.now()) {
      if (!order || isInternalWorkOrder(order)) return undefined;
      return projectEntry(buildInboxEntry(order), now);
    },
  };
}

function normalizeContextualOrder(session, order) {
  return {
    ...order, roomId: session.sessionId,
    ownerKind: session.isSuperMaster || order.ownerKind === 'super_master' ? 'super_master' : 'room',
    projectRepo: order.projectRepo || order.configSnapshot?.projectRepo || session.projectRepo || '',
  };
}

function projectWorkOrderInbox(orders, now = Date.now()) {
  return createWorkOrderInboxProjector(orders).projectAll(now);
}

function countProjectedWorkOrderBuckets(projected) {
  const counts = { needsDecision: 0, inFlight: 0, completedDigest: 0, total: projected.length };
  for (const order of projected) {
    const key = COUNT_KEYS[order.bucket];
    if (key) counts[key] += 1;
  }
  return counts;
}

function countWorkOrderBuckets(orders, now = Date.now()) {
  return countProjectedWorkOrderBuckets(projectWorkOrderInbox(orders, now));
}

function summarizeStaleCleanupCandidates(projectedOrders, { batchLimit = 100 } = {}) {
  const list = Array.isArray(projectedOrders) ? projectedOrders : [];
  let eligibleCount = 0;
  let needsDecision = 0;
  let inFlight = 0;
  let escalatedProtected = 0;
  let alreadyArchived = 0;
  let otherCompleted = 0;
  for (const order of list) {
    if (!order || isInternalWorkOrder(order)) continue;
    if (order.staleEligible === true && !order.humanResolvedAt) {
      eligibleCount += 1;
      continue;
    }
    if (order.humanResolvedAt) {
      alreadyArchived += 1;
    } else if (order.bucket === 'needs_decision') {
      needsDecision += 1;
      if (order.verificationStatus === 'escalated' && Number(order.verificationAttempts) >= 2) {
        escalatedProtected += 1;
      }
    } else if (order.bucket === 'in_flight') {
      inFlight += 1;
    } else {
      if (order.verificationStatus === 'escalated' && Number(order.verificationAttempts) >= 2) {
        escalatedProtected += 1;
      }
      otherCompleted += 1;
    }
  }
  const totalExcluded = needsDecision + inFlight + alreadyArchived + otherCompleted;
  return {
    batchLimit,
    eligibleCount,
    batchCount: Math.min(eligibleCount, batchLimit),
    excludedSummary: {
      total: totalExcluded,
      needsDecision,
      inFlight,
      escalatedProtected,
      alreadyArchived,
      otherCompleted,
    },
  };
}

function buildDecisionBrief(order) {
  const prPhase = resolveWorkOrderPrPhase(order);
  const category = order.escalationMeta?.blockerCategory;
  const reworkBlocked = order.verificationStatus === 'escalated'
    && (order.escalationMeta?.reworkFailed === true
      || (order.verificationAlertPending === true && Number(order.verificationAttempts) < 2));
  let decisionKind = 'manual_review';
  if (order.pendingHumanApproval || ['l3_human_approval', 'cost_or_cloud_resource', 'product_or_safety_policy'].includes(category)) decisionKind = 'approval_or_choice';
  else if (['interactive_auth', 'new_secret_or_credential'].includes(category)) decisionKind = 'auth_or_credential';
  else if (category === 'host_offline_unreachable') decisionKind = 'host_offline';
  else if (reworkBlocked) decisionKind = 'timeout_retry';
  else if (category === 'autonomy_budget_exhausted'
    || (order.verificationStatus === 'escalated' && Number(order.verificationAttempts) >= 2)
    || prPhase === 'ci_failed') decisionKind = 'circuit_breaker';
  else if (FAILURE_STATUSES.has(order.status) && category !== 'self_heal_exhausted') decisionKind = 'timeout_retry';
  const templates = {
    timeout_retry: ['执行中断', '执行在完成前中断，需要检查当前进度。', '系统无法确认本次执行是否可以安全继续，需要你决定是否重试。', '点击「一键继续」直接核对已有交付并续跑；如需拆单可去聊天重派，不再需要则关闭。', 'chat_retry'],
    auth_or_credential: ['需要认证', '执行遇到了需要人工完成的登录或凭据验证。', '登录、双重验证或新凭据只能由有权限的人提供，系统不能代为完成。', '请在可信的宿主机界面完成认证，再检查任务状态。', 'recheck'],
    approval_or_choice: ['等待批准', '任务到达了需要人工批准或选择的边界。', '这项决定超出了自动执行的授权范围，需要你明确确认。',
      order.pendingHumanApproval
        ? '请先核对交付详情、审批范围和当前提交，再决定是否批准这次交付。'
        : '请查看交付详情并确认授权范围，再填写下一步执行方向；如不再继续，可关闭这条记录。',
      order.pendingHumanApproval ? 'approve' : 'reject_rework'],
    circuit_breaker: ['自动恢复已暂停', '任务经过多次验收或返工后仍未通过，自动恢复已经暂停。', '继续重复尝试可能无效，需要你确认下一步的调整方向。', '请查看完整验收证据，再说明下一轮应该怎样修改。', 'reject_rework'],
    host_offline: ['宿主机不可达', '执行所需的宿主机当前无法连接。', '系统无法自行恢复不可达的宿主机，需要你检查设备和网络。', '确认宿主机在线后点「一键继续」自动重检续跑；不再需要则关闭。', 'chat_retry'],
    manual_review: ['需要人工复核', '任务在现有自动恢复范围内未能完成，需要人工复核。', '系统无法在当前授权和恢复限制内继续，需要你确认下一步。', '请查看完整详情，再说明继续执行所需的调整。', 'reject_rework'],
  };
  const [badgeLabel, happened, defaultReason, defaultAction, recommendedAction] = templates[decisionKind];
  const { deliverySummary, latestReview, detectedHighRiskActions } = ledgerEvidenceFor(order);
  const nodeError = order.nodes?.[order.targetHostId]?.error || Object.values(order.nodes || {}).find((node) => node?.error)?.error;
  const explicitWhy = ledgerExcerpt(order.escalationMeta?.whyNotSelfHealable);
  const triageReason = ledgerExcerpt(order.triageReason);
  const directError = ledgerExcerpt(order.error || nodeError);
  const genericTriage = /^已达到自治分诊轮次上限/.test(triageReason);
  const reason = explicitWhy
    || (triageReason && (!genericTriage || !directError) ? triageReason : directError)
    || directError;
  const blockers = ['P0', 'P1'].filter((sev) => latestReview?.findingCounts?.[sev] > 0)
    .map((sev) => `${latestReview.findingCounts[sev]} 个 ${sev}`).join('、');
  const topBlocker = latestReview?.blockingFindings[0]?.message;
  const pr = deliverySummary?.prNumber ? `PR #${deliverySummary.prNumber}` : '';
  const isL3 = category === 'l3_human_approval' || deliverySummary?.riskTier === 'L3';
  let whyNeedYou = reason || defaultReason;
  let whatToDo = defaultAction;
  let whatHappened = happened;
  if (decisionKind === 'circuit_breaker' && (blockers || topBlocker)) {
    whatHappened = blockers ? `最近一轮审校拦下 ${blockers}，自动返工已暂停。` : '审校发现阻塞项，自动返工已暂停。';
    whyNeedYou = [topBlocker ? `首要阻塞：${topBlocker}` : '', reason || defaultReason].filter(Boolean).join(' ');
    whatToDo = '决定要修哪一处并提交返工意见；若不继续，关闭记录。';
  } else if (decisionKind === 'circuit_breaker' && prPhase === 'ci_failed') {
    whatHappened = `${pr ? `${pr} ` : ''}CI 检查持续失败，自动修复已暂停。`;
    whyNeedYou = reason || '已达到自动修复上限或未产生新的 CI 检查运行，需要人工介入。';
    whatToDo = '检查失败的 CI 日志后提交修复方向，或关闭记录。';
  } else if (decisionKind === 'approval_or_choice') {
    if (pr && order.pendingHumanApproval) whatHappened = `${pr} ${isL3 ? '命中 L3 风险，' : ''}等待人工批准。`;
    if (detectedHighRiskActions.length) whyNeedYou = `${reason ? `${reason} ` : ''}需确认的高风险操作：${detectedHighRiskActions.join('、')}。`;
    if (pr && order.pendingHumanApproval) whatToDo = `核对 ${pr} 的当前提交和授权范围，再决定批准或要求调整。`;
  } else if (decisionKind === 'auth_or_credential') {
    whatToDo = '在可信的宿主机界面完成认证，再提交重检；不要在聊天中发送凭据。';
  } else if (decisionKind === 'timeout_retry') {
    whatToDo = '点击「一键继续」直接核对已有交付并续跑；如需拆单可点「去聊天重派/拆单」，不再需要则关闭。';
  }
  const timeoutMs = Number(order.timeoutMs || order.configSnapshot?.timeoutMs);
  const duration = Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= 7 * DAY_MS
    ? `本次执行的等待上限为 ${Math.ceil(timeoutMs / 1000)} 秒。` : '';
  const name = order.targetDisplayName || Object.values(order.nodes || {}).find((node) => node?.displayName)?.displayName || '';
  const safeName = typeof name === 'string' && name.length <= 40
    && /^(?:[\p{L}][\p{L}\p{N} ()（）·.-]*)$/u.test(name)
    && (/[\u3400-\u9fff]/u.test(name) || /^[a-z]+(?: [a-z]+)+$/i.test(name))
    && !/(?:[a-f0-9]{7,}|token|secret|password|credential|bearer)/i.test(name);
  const timedOut = order.status === 'timed_out' || order.timedOut === true || /timed?\s*out|timeout|超时/i.test(reason);
  if (decisionKind === 'timeout_retry') {
    if (reworkBlocked) whatHappened = '自动返工无法启动，已有交付仍需重新核对。';
    else if (timedOut) whatHappened = '执行因超时中断，已有交付仍需重新核对。';
    whatHappened += duration;
  }
  if (safeName && ['timeout_retry', 'host_offline', 'auth_or_credential'].includes(decisionKind)) {
    whatHappened += `执行节点为「${name}」。`;
  }
  return {
    decisionKind, badgeLabel: decisionKind === 'timeout_retry' ? (timedOut ? '执行超时 · 待重派' : '执行中断 · 待重派') : badgeLabel,
    whatHappened,
    whyNeedYou, whatToDo, recommendedAction,
  };
}

function workOrderInboxState(order, now = Date.now(), projection = null) {
  const pending = (order.humanDecisions || []).find((decision) => decision.status === 'pending');
  const projected = projection || (order.bucket === 'completed_digest' && order.autoArchivedReason === 'superseded'
    && order.supersededByWorkOrderId && !hasLiveWork(order)
    ? order : projectWorkOrderInbox([order], now)[0]);
  const triageReason = ledgerExcerpt(order.triageReason);
  return {
    bucket: projected?.bucket || 'completed_digest',
    autoArchivedReason: projected?.autoArchivedReason || '',
    supersededByWorkOrderId: projected?.supersededByWorkOrderId || '',
    staleEligible: projected?.staleEligible === true,
    decisionAbandonEligible: projected?.decisionAbandonEligible === true,
    failureReferenceAt: Number.isFinite(failureReferenceTime(order)) ? new Date(failureReferenceTime(order)).toISOString() : '',
    ...(projected?.prPhase ? { prPhase: projected.prPhase } : {}),
    ...(projected?.decisionBrief ? { decisionBrief: projected.decisionBrief } : {}),
    ...(projected?.bucket === 'in_flight' && [LEAD_TRIAGE, LEAD_TRIAGE_INCOMPLETE].includes(order.triageState)
      ? { triageState: order.triageState } : {}),
    ...(triageReason || order.triageState === LEAD_TRIAGE ? { triageReason } : {}),
    pendingHumanDecision: pending ? {
      requestedByMemberId: pending.memberId, action: pending.action, note: pending.note,
      roomId: order.roomId, idempotencyKey: pending.id,
      expectedUpdatedAt: pending.reviewedUpdatedAt, expectedDecisionVersion: pending.reviewedDecisionVersion,
    } : null,
  };
}

function validateHumanDecision(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || !['ack', 'resolve', 'approve', 'reject_rework'].includes(body.action)
    || typeof body.roomId !== 'string' || !/^[\w-]{1,64}$/.test(body.roomId)
    || typeof body.idempotencyKey !== 'string' || !/^[\w-]{8,80}$/.test(body.idempotencyKey)
    || typeof body.expectedUpdatedAt !== 'string' || !Number.isFinite(Date.parse(body.expectedUpdatedAt))
    || !Number.isSafeInteger(body.expectedDecisionVersion) || body.expectedDecisionVersion < 0
    || (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 2000))
    || (body.approvedHeadSha !== undefined && (typeof body.approvedHeadSha !== 'string' || !/^[a-f0-9]{7,40}$/i.test(body.approvedHeadSha)))
    || (body.action !== 'approve' && body.approvedHeadSha !== undefined)) {
    return { status: 400, code: 'INVALID_HUMAN_DECISION', error: 'Supply a supported action, roomId, idempotencyKey, expectedUpdatedAt, and a note of at most 2000 characters.' };
  }
  if (body.action === 'reject_rework' && !body.note?.trim()) {
    return { status: 400, code: 'REWORK_NOTE_REQUIRED', error: 'Rework requires a short explanation.' };
  }
  return null;
}

const RESOLVABLE_ATTENTION_STATUSES = new Set(['blocked', 'escalated', 'waiting', 'needs_human_decision']);
const RESOLVABLE_STOPPED_STATUSES = new Set([
  ...TERMINAL_STATUSES,
  ...RESOLVABLE_ATTENTION_STATUSES,
  LEAD_TRIAGE_INCOMPLETE,
  'interrupted',
]);

function isResolvableWorkOrderStatus(status) {
  return RESOLVABLE_STOPPED_STATUSES.has(String(status || '').trim().toLowerCase());
}

function isResolvableAttentionOrder(order, projected = order) {
  if (!order || isInternalWorkOrder(order) || isRetiredWorkOrder(projected)) return false;
  if (order.humanResolvedAt) return false;
  if (classifyWorkOrder(projected) === 'needs_decision') return true;
  if (isStopped(order) || isHumanBoundaryClosed(projected)) return false;
  if (hasPendingHumanApproval(order)) return true;
  if ([order.triageState, order.verificationStatus, order.status].includes(LEAD_TRIAGE)) return false;
  const st = String(order.status || '').trim().toLowerCase();
  return RESOLVABLE_ATTENTION_STATUSES.has(st) || order.escalationTier === 'needs_human_decision';
}

function humanDecisionStateError(order, body, projected = order) {
  const currentUpdatedAt = order.updatedAt || order.createdAt || '';
  if (currentUpdatedAt !== body.expectedUpdatedAt || (order.humanDecisionVersion || 0) !== body.expectedDecisionVersion) {
    return { status: 409, code: 'STALE_HUMAN_DECISION', error: 'The work order changed. Refresh and review the current delivery before deciding.' };
  }
  if (body.approvedHeadSha && body.approvedHeadSha !== order.headSha) {
    return { status: 409, code: 'APPROVAL_HEAD_MISMATCH', error: 'The approved HEAD no longer matches the delivery HEAD.' };
  }
  if ((order.humanDecisions || []).some((decision) => decision.status === 'pending')) {
    return { status: 409, code: 'HUMAN_DECISION_IN_PROGRESS', error: 'A human rework decision is still being dispatched. Retry that request first.' };
  }
  if (isInternalWorkOrder(order)) {
    return { status: 409, code: 'DECISION_NOT_REQUIRED', error: 'Internal verification records are not human work orders.' };
  }
  const orderStatus = String(order.status || '').trim().toLowerCase();
  const statusStopped = body.action === 'resolve'
    ? isResolvableWorkOrderStatus(orderStatus)
    : TERMINAL_STATUSES.has(orderStatus);
  if (body.action !== 'ack' && (!statusStopped || hasLiveWork(order))) {
    return { status: 409, code: 'WORK_ORDER_STILL_ACTIVE', error: 'Wait for execution and verification to stop before resolving, approving or reworking.' };
  }
  if (body.action === 'resolve'
    ? !isResolvableAttentionOrder(order, projected)
    : classifyWorkOrder(projected) !== 'needs_decision') {
    return { status: 409, code: 'DECISION_NOT_REQUIRED', error: 'This work order is not awaiting a human decision.' };
  }
  if (body.action === 'approve' && !order.pendingHumanApproval) {
    return { status: 409, code: 'APPROVAL_NOT_PENDING', error: 'There is no pending human approval for this delivery.' };
  }
  return null;
}

const RELEASE_STAGE_KEYS = Object.freeze(['merged', 'deployed', 'hostUpdated']);
const RELEASE_STAGE_STATUSES = new Set(['confirmed', 'not_applicable', 'pending', 'unconfirmed', 'inconclusive', 'failed', 'partial']);

function normalizeReleaseStage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'unconfirmed' };
  }
  const status = RELEASE_STAGE_STATUSES.has(raw.status) ? raw.status : 'unconfirmed';
  const result = { status };
  if (Number.isSafeInteger(Number(raw.prNumber)) && Number(raw.prNumber) > 0) {
    result.prNumber = Number(raw.prNumber);
  }
  const sha = String(raw.sha || raw.commit || raw.manifestCommit || '').trim();
  if (/^[0-9a-f]{7,64}$/i.test(sha)) result.sha = sha.slice(0, 40);
  const version = String(raw.version || raw.manifestVersion || raw.hostVersion || '').trim();
  if (/^v?\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) result.version = version.replace(/^v/, '');
  const sha256 = String(raw.sha256 || raw.manifestSha256 || '').trim();
  if (/^[0-9a-f]{12,64}$/i.test(sha256)) result.sha256 = sha256.slice(0, 64);
  const verifiedAt = String(raw.verifiedAt || '').trim();
  if (verifiedAt && Number.isFinite(Date.parse(verifiedAt))) result.verifiedAt = verifiedAt;
  const note = String(raw.note || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  if (note) result.note = note;
  return result;
}

function normalizeReleaseStatus(order = {}) {
  const source = (order && typeof order === 'object'
    && (order.releaseStatus || order.releaseEvidence || order.deliveryEvidence)) || {};
  const out = {};
  for (const key of RELEASE_STAGE_KEYS) {
    out[key] = normalizeReleaseStage(source[key]);
  }
  const batch = order.releaseStatus?.deploymentBatch;
  if (/^deploy-[a-f0-9]{32}$/.test(batch?.batchId) && /^[a-f0-9]{40}$/.test(batch?.targetSha)) {
    out.deploymentBatch = { batchId: batch.batchId, targetSha: batch.targetSha, sealedAt: batch.sealedAt, channel: batch.channel };
  }
  return { ...out, ...projectLiveRelease(order?.releaseStatus) };
}

module.exports = {
  BUCKETS, classifyWorkOrder, countProjectedWorkOrderBuckets, countWorkOrderBuckets,
  summarizeStaleCleanupCandidates, workOrderInboxState, validateHumanDecision,
  humanDecisionStateError, isInternalWorkOrder, createWorkOrderInboxProjector, projectWorkOrderInbox, buildDecisionBrief,
  isFailedHistory, hasConfirmedMerge, normalizeContextualOrder, parseWorkOrderTitlePrefixes, stripWorkOrderTitlePrefixes,
  hasLiveWork, hasPendingMergeReceipt, hasHumanBoundary, isActiveWorkOrder, needsHumanDecision, isStopped,
  isResolvableAttentionOrder, isResolvableWorkOrderStatus, TERMINAL_STATUSES,
  failureReferenceTime, workOrderStaleAfter, normalizeReleaseStatus, resolveWorkOrderPrPhase,
};
