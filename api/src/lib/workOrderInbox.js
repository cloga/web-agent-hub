'use strict';

const { hasHumanBoundary } = require('./humanBoundaryGate');
const { LEAD_TRIAGE, LEAD_TRIAGE_INCOMPLETE } = require('./leadTriage');

const TERMINAL_STATUSES = new Set([
  'done', 'completed', 'partial', 'blocked', 'offline', 'timed_out', 'failed',
  'error', 'stopped', 'cancelled', 'canceled',
]);
const BUCKETS = Object.freeze(['needs_decision', 'in_flight', 'completed_digest']);
const COUNT_KEYS = { needs_decision: 'needsDecision', in_flight: 'inFlight', completed_digest: 'completedDigest' };
const REQUIRED_HUMAN_BLOCKERS = new Set([
  'interactive_auth', 'new_secret_or_credential', 'l3_human_approval', 'cost_or_cloud_resource', 'product_or_safety_policy',
]);
const FAILURE_STATUSES = new Set(['failed', 'blocked', 'timed_out', 'error']);
const DAY_MS = 24 * 60 * 60 * 1000;
const INBOX_DISPATCH_CONFIRMED = Symbol('inboxDispatchConfirmed');
const INBOX_SUCCESSOR = Symbol('inboxSuccessor');

function isInternalWorkOrder(order) {
  return /^(legacy_sm_verify_|sm_verify_)/.test(order.workOrderId || '')
    || order.recoveredFromSession === true;
}

function isWorkOrderActive(order) {
  const status = String(order.status || 'queued').toLowerCase();
  return ['running', 'queued', 'preparing', 'retrying', 'reworking', 'verifying'].includes(status)
    || (order.appends || []).some((append) => ['queued', 'running'].includes(append.status));
}

function hasLiveWork(order) {
  return isWorkOrderActive(order) || order.verificationReworkPending === true
    || ['pending_verification', 'preparing', 'verifying'].includes(order.verificationStatus)
    || (order.humanDecisions || []).some((decision) => decision.status === 'pending');
}

function hasPendingWorkOrderApproval(order) {
  return Boolean(order.pendingHumanApproval || order.pendingApproval);
}

function requiresHumanDecision(order) {
  return hasPendingWorkOrderApproval(order) || REQUIRED_HUMAN_BLOCKERS.has(order.escalationMeta?.blockerCategory);
}

function isStoppedUserWorkOrder(order) {
  return !isInternalWorkOrder(order) && TERMINAL_STATUSES.has(order.status) && !hasLiveWork(order)
    && order.triageState !== LEAD_TRIAGE && !['pending_delivery', 'reworking'].includes(order.verificationStatus)
    && !Object.values(order.nodes || {}).some((node) => ['queued', 'running'].includes(node?.status));
}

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

function classifyWorkOrder(order) {
  const status = String(order.status || 'queued').toLowerCase();
  const verification = order.verificationStatus;
  const terminal = TERMINAL_STATUSES.has(status);
  if ((order.stoppedAt || verification === 'stopped') && !order.pendingHumanApproval) return 'completed_digest';
  if (hasLiveWork(order)) return 'in_flight';
  if (order.humanResolvedAt) return 'completed_digest';
  if (verification === 'verified' && !order.pendingHumanApproval) return 'completed_digest';
  const humanBoundary = hasInboxHumanBoundary(order);
  if (humanBoundary && requiresHumanDecision(order)) return 'needs_decision';
  if (order.autoArchivedReason === 'superseded') return 'completed_digest';
  if (humanBoundary) return 'needs_decision';
  if (order.triageState === LEAD_TRIAGE && verification !== 'verified') return 'in_flight';
  return terminal || verification === 'verified' ? 'completed_digest' : 'in_flight';
}

function hasInboxHumanBoundary(order) {
  // Retirement overwrites the verification status used by the legacy rework gate.
  return hasHumanBoundary(order.supersededBy && order.verificationStatus === 'superseded'
    ? { ...order, verificationStatus: 'escalated' } : order);
}

function repository(order) {
  const repo = order.projectRepo || order.configSnapshot?.projectRepo;
  return typeof repo === 'string' ? repo.trim().toLowerCase() : String(repo?.repo || '').trim().toLowerCase();
}

function similarTitle(a, b) {
  const substantive = (value) => /[\u3400-\u9fff]/u.test(String(value || ''))
    || (String(value || '').match(/[a-z]{3,}/gi) || []).length >= 4;
  if (!substantive(a) || !substantive(b)) return false;
  const normalize = (value) => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const x = normalize(a), y = normalize(b);
  if (Math.min(x.length, y.length) < 12 || Math.min(new Set(x).size, new Set(y).size) < 6) return false;
  if (x === y) return true;
  const grams = (text) => new Set(Array.from({ length: text.length - 2 }, (_, i) => text.slice(i, i + 3)));
  const gx = grams(x), gy = grams(y);
  const intersection = [...gx].filter((gram) => gy.has(gram)).length;
  return intersection / Math.max(gx.size, gy.size) >= 0.9;
}

function isFailedHistory(order) {
  return FAILURE_STATUSES.has(order.status)
    || ['failed', 'blocked', 'escalated', 'superseded', LEAD_TRIAGE_INCOMPLETE].includes(order.verificationStatus);
}

function successorDispatchState(order) {
  if (order.continuationDispatchPending === true
    || (order.automationMeta && order.automationDispatchComplete !== true)) return false;
  if (order.verificationStatus === 'verified' || ['completed', 'done', 'verified'].includes(order.status)) return true;
  if (Object.values(order.nodes || {}).some((node) => node?.execSessionId && node.turnId && node.completedAt
    && (node.status === 'completed' || node.resultPreview || node.effectiveModel))) return true;
  // Dispatch replay can finish by skipping nodes that went offline before enqueue.
  if (!TERMINAL_STATUSES.has(order.status)
    && (order.continuationDispatchPending === false || order.automationDispatchComplete === true)) return true;
  return null;
}

function canHaveInboxSuccessor(order) {
  return isStoppedUserWorkOrder(order) && !requiresHumanDecision(order) && isFailedHistory(order);
}

function matchesInboxSuccessor(source, candidate) {
  if (candidate.roomId === source.roomId && candidate.workOrderId === source.workOrderId) return false;
  const candidateTime = Date.parse(candidate.createdAt);
  const sourceTime = Date.parse(source.createdAt);
  const lineage = candidate.continuationOf;
  const replacement = source.supersededBy;
  if ((replacement?.roomId === candidate.roomId && replacement?.workOrderId === candidate.workOrderId)
    || (lineage?.roomId === source.roomId && lineage?.workOrderId === source.workOrderId)) {
    return candidateTime >= sourceTime;
  }
  if (!(candidateTime > sourceTime)) return false;
  const repo = repository(source);
  if (!repo || repo !== repository(candidate)) return false;
  if (!['queued', 'running', 'partial', 'completed', 'done', 'verified'].includes(candidate.status)
    && candidate.verificationStatus !== 'verified') return false;
  return (typeof source.dispatchKey === 'string' && source.dispatchKey.trim() && source.dispatchKey === candidate.dispatchKey)
    || similarTitle(source.title, candidate.title);
}

// Callers must supply only records visible to the same member; hidden continuations are not evidence.
function projectWorkOrderInbox(orders, now = Date.now()) {
  const visible = orders.filter((order) => !isInternalWorkOrder(order));
  return visible.map((order) => {
    // Projection hints from an older broadcast must never outlive a new execution.
    const { bucket, autoArchivedReason, supersededByWorkOrderId, staleEligible, decisionBrief, inboxLabel, ...raw } = order;
    const result = { ...raw };
    if (canHaveInboxSuccessor(raw)) {
      const successor = visible.filter((candidate) => (successorDispatchState(candidate) ?? candidate[INBOX_DISPATCH_CONFIRMED])
        && matchesInboxSuccessor(raw, candidate)).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
      if (successor) {
        result.autoArchivedReason = 'superseded';
        result.supersededByWorkOrderId = successor.workOrderId;
        result[INBOX_SUCCESSOR] = { roomId: successor.roomId, workOrderId: successor.workOrderId };
      } else if (FAILURE_STATUSES.has(raw.status) && !raw.escalationMeta
        && !hasInboxHumanBoundary(raw)
        && !(raw.verificationStatus === 'escalated' && (Number(raw.verificationAttempts) >= 2 || raw.verificationAlertPending))
        && Number(now) - failureReferenceTime(raw) > DAY_MS) result.autoArchivedReason = 'stale';
    }
    result.bucket = classifyWorkOrder(result, now);
    result.staleEligible = result.autoArchivedReason === 'stale' || result.autoArchivedReason === 'superseded';
    if (result.autoArchivedReason === 'stale') result.inboxLabel = '历史记录已过期';
    if (result.bucket === 'needs_decision') result.decisionBrief = buildDecisionBrief(result);
    return result;
  });
}

function countWorkOrderBuckets(orders, now = Date.now()) {
  const projected = projectWorkOrderInbox(orders, now);
  const counts = { needsDecision: 0, inFlight: 0, completedDigest: 0, total: projected.length };
  for (const order of projected) counts[COUNT_KEYS[order.bucket]]++;
  return counts;
}

function buildDecisionBrief(order) {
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
    || (order.verificationStatus === 'escalated' && Number(order.verificationAttempts) >= 2)) decisionKind = 'circuit_breaker';
  else if (FAILURE_STATUSES.has(order.status) && category !== 'self_heal_exhausted') decisionKind = 'timeout_retry';
  const templates = {
    timeout_retry: ['执行中断', '执行在完成前中断，需要检查当前进度。', '系统无法确认本次执行是否可以安全继续，需要你决定是否重试。', '请先查看执行详情，再到会话中说明是否继续或重试。', 'chat_retry'],
    auth_or_credential: ['需要认证', '执行遇到了需要人工完成的登录或凭据验证。', '登录、双重验证或新凭据只能由有权限的人提供，系统不能代为完成。', '请在可信的宿主机界面完成认证，再检查任务状态。', 'recheck'],
    approval_or_choice: ['等待批准', '任务到达了需要人工批准或选择的边界。', '这项决定超出了自动执行的授权范围，需要你明确确认。',
      order.pendingHumanApproval
        ? '请先核对交付详情、审批范围和当前提交，再决定是否批准这次交付。'
        : '请查看交付详情并确认授权范围，再填写下一步执行方向；如不再继续，可关闭这条记录。',
      order.pendingHumanApproval ? 'approve' : 'reject_rework'],
    circuit_breaker: ['自动恢复已暂停', '任务经过多次验收或返工后仍未通过，自动恢复已经暂停。', '继续重复尝试可能无效，需要你确认下一步的调整方向。', '请查看完整验收证据，再说明下一轮应该怎样修改。', 'reject_rework'],
    host_offline: ['宿主机不可达', '执行所需的宿主机当前无法连接。', '系统无法自行恢复不可达的宿主机，需要你检查设备和网络。', '请确认宿主机已启动并联网，再回到会话中重试。', 'chat_retry'],
    manual_review: ['需要人工复核', '任务在现有自动恢复范围内未能完成，需要人工复核。', '系统无法在当前授权和恢复限制内继续，需要你确认下一步。', '请查看完整详情，再说明继续执行所需的调整。', 'reject_rework'],
  };
  const [badgeLabel, happened, whyNeedYou, whatToDo, recommendedAction] = templates[decisionKind];
  const timeoutMs = Number(order.timeoutMs || order.configSnapshot?.timeoutMs);
  const duration = Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= 7 * DAY_MS
    ? `本次执行的等待上限为 ${Math.ceil(timeoutMs / 1000)} 秒。` : '';
  const name = order.targetDisplayName || Object.values(order.nodes || {}).find((node) => node?.displayName)?.displayName || '';
  const safeName = typeof name === 'string' && name.length <= 40
    && /^(?:[\p{L}][\p{L}\p{N} ()（）·.-]*)$/u.test(name)
    && (/[\u3400-\u9fff]/u.test(name) || /^[a-z]+(?: [a-z]+)+$/i.test(name))
    && !/(?:[a-f0-9]{7,}|token|secret|password|credential|bearer)/i.test(name);
  return {
    decisionKind, badgeLabel: reworkBlocked && decisionKind === 'timeout_retry' ? '执行中断 · 待重派' : badgeLabel,
    whatHappened: (reworkBlocked && decisionKind === 'timeout_retry'
      ? '自动返工无法启动，执行已中断，已有交付仍需重新核对。' : happened)
      + (decisionKind === 'timeout_retry' ? duration : '') + (safeName ? `执行节点为「${name}」。` : ''),
    whyNeedYou, whatToDo, recommendedAction,
  };
}

function workOrderInboxState(order, now = Date.now(), projection = null) {
  const pending = (order.humanDecisions || []).find((decision) => decision.status === 'pending');
  const projected = projection || (order.bucket === 'completed_digest' && order.autoArchivedReason === 'superseded'
    && order.supersededByWorkOrderId && isStoppedUserWorkOrder(order) && !requiresHumanDecision(order)
    ? order : projectWorkOrderInbox([order], now)[0]);
  const triaging = projected?.bucket === 'in_flight' && order.triageState === LEAD_TRIAGE;
  return {
    bucket: projected?.bucket || 'completed_digest',
    inboxStateUpdatedAt: order.updatedAt || order.createdAt || '',
    autoArchivedReason: projected?.autoArchivedReason || '',
    supersededByWorkOrderId: projected?.supersededByWorkOrderId || '',
    staleEligible: projected?.staleEligible === true,
    bulkArchiveEligible: isStoppedUserWorkOrder(order) && !hasPendingWorkOrderApproval(order) && !order.humanResolvedAt,
    failureReferenceAt: Number.isFinite(failureReferenceTime(order)) ? new Date(failureReferenceTime(order)).toISOString() : '',
    ...(projected?.decisionBrief ? { decisionBrief: projected.decisionBrief } : {}),
    triageState: triaging ? LEAD_TRIAGE : '',
    triageReason: triaging ? order.triageReason || '' : '',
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

function humanDecisionStateError(order, body, projected = order) {
  if (order.updatedAt !== body.expectedUpdatedAt || (order.humanDecisionVersion || 0) !== body.expectedDecisionVersion) {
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
  if (body.action !== 'ack' && (!TERMINAL_STATUSES.has(order.status) || hasLiveWork(order))) {
    return { status: 409, code: 'WORK_ORDER_STILL_ACTIVE', error: 'Wait for execution and verification to stop before resolving, approving or reworking.' };
  }
  if (classifyWorkOrder(projected) !== 'needs_decision') {
    return { status: 409, code: 'DECISION_NOT_REQUIRED', error: 'This work order is not awaiting a human decision.' };
  }
  if (body.action === 'approve' && !order.pendingHumanApproval) {
    return { status: 409, code: 'APPROVAL_NOT_PENDING', error: 'There is no pending human approval for this delivery.' };
  }
  return null;
}

module.exports = {
  BUCKETS, classifyWorkOrder, countWorkOrderBuckets, workOrderInboxState, validateHumanDecision,
  humanDecisionStateError, isInternalWorkOrder, projectWorkOrderInbox, buildDecisionBrief,
  hasLiveWork, hasHumanBoundary, hasPendingWorkOrderApproval, isStoppedUserWorkOrder, successorDispatchState, TERMINAL_STATUSES,
  failureReferenceTime, INBOX_DISPATCH_CONFIRMED, INBOX_SUCCESSOR, canHaveInboxSuccessor, matchesInboxSuccessor,
};
