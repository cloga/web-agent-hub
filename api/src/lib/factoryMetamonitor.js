'use strict';

const crypto = require('node:crypto');
const { loadMembers, canMemberAccessSession } = require('./auth');
const { isPollingMonitoringEnabled } = require('./pollingMonitorConfig');
const { PROJECT_COORDINATOR_ROLE } = require('./protocol');
const { readFleetHealth } = require('./fleetHealth');
const { roomSweepSignal } = require('./roomSweepDeadline');
const { redact, recordAnomaly } = require('./anomalyInbox');
const { hasLiveWork, hasPendingMergeReceipt, isInternalWorkOrder } = require('./workOrderInbox');
const { normalizeRepo } = require('./githubAuth');
const { createGitHubIssueReader } = require('./githubIssueEvidence');
const { boundWorkOrderPr } = require('./workOrderDeliveryEvidence');
const { ledgerExcerpt } = require('./workOrderLedgerEvidence');
const { workOrderGitProvider } = require('./workOrderGitProvider');
const { isExternallyMergedDelivery } = require('./workOrderMergeState');
const { isOperationalWorkOrderOwner } = require('./workOrderOwnerSession');
const { deliveryAppends, isReadOnlyWorkOrder, PREMERGE_REPO_UNCONFIGURED, VERIFICATION_STRATEGIES } = require('./workOrders');
const { hasHumanBoundary } = require('./humanBoundaryGate');
const {
  LEAD_TRIAGE,
  LEAD_TRIAGE_ROLE,
  LEAD_TRIAGE_INCOMPLETE,
  TRIAGE_DEADLINE_MS,
  triageWakeOrdinal,
  hasExhaustedLeadTriage,
  leadTriageFailureDetails,
  resolveLeadTriageParent,
  canAccessLeadTriage,
  needsLeadTriageHandback,
  isLeadTriageHandbackRetryDue,
} = require('./leadTriage');
const { VERIFIER_ROLE } = require('./superMasterVerifier');
const {
  evaluateAuthoritativeTrigger,
  shouldDeferFollowup,
  FOLLOWUP_MISSED_CHECK_MS,
  TERMINAL_FOLLOWUP_STATUSES,
} = require('./workOrderFollowup');
const {
  FOLLOWUP_BATCH_WINDOW_MS,
  FOLLOWUP_REDELIVERY_COOLDOWN_MS,
  batchScopeKeyOf,
  isUrgentFollowupTrigger,
} = require('./workOrderFollowupBatch');
const { serialDeliveryParts } = require('./workOrderSerialVerification');
const {
  DEAD_PREREQUISITE_AGE_MS, createDependencyPrReader, createWorkOrderDependencyContext, evaluateWorkOrderDependencies, pathsOverlap,
  dependencyStallFields, isQueuedHostWait, persistQueuedDependencyEvaluation,
} = require('./workOrderDependencies');
const { matchesDependencyScope } = require('./workOrderLineage');
const { canAccessWorkOrderTargets } = require('./workOrderContinuation');
const { isInteractiveSuperMasterSession } = require('./superMaster');
const { DEPENDENCY_STALL_WAKE, hasStalledDependency, currentDependencyStallNotice,
  recordDependencyStallWake } = require('./workOrderDependencyWake');
const { buildEnvelope, EVENT_TYPES, sessionGroup } = require('./protocol');
const { isReadableProjectPhase, projectOwnsOrder } = require('./projects');
const { patrolId } = require('./projectPatrolWake');

const MAX_DEPENDENCY_RECOVERIES = 8;
const MAX_DEAD_PREREQUISITE_PR_READS = 8;

function formatLeadTriageClosureNotice(order) {
  const title = ledgerExcerpt(String(order.title || '').replace(/^(?:\s*\[(?:自治改派|故障改派)\]\s*)+/, ''), 160) || '工单';
  const pr = boundWorkOrderPr(order);
  const repo = ledgerExcerpt(pr?.repo || workOrderGitProvider(order).repo, 160);
  const anchor = [repo, pr && `PR #${pr.prNumber}`].filter(Boolean).join(' ');
  const { summary, githubAuth } = leadTriageFailureDetails(order);
  return [
    `⚠️ 自动分诊已暂停：${title}${anchor ? `（${anchor}）` : ''}`,
    summary || '自动分诊次数已用尽，未记录具体失败原因。',
    githubAuth ? '请在决策收件箱核对工单，重新授权受影响节点的 GitHub profile，或人工改派。'
      : '请在决策收件箱核对工单和节点报错，处理阻塞或人工改派。',
  ].join('\n');
}

async function recordClosureNotice(store, order, member, nowMs, { kind, eligible, formatContent }, budget) {
  if (!member || order.closureNotices?.[kind]?.deliveredAt) return;
  const parent = await resolveLeadTriageParent(store, order);
  if (!parent || parent.memberId !== member.memberId || !isInteractiveSuperMasterSession(parent)) return;
  const nodes = new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
  if (!await canAccessLeadTriage(store, member, parent, order, nodes)) return;
  const { roomId, workOrderId } = order;
  const claim = await store.mutateWorkOrder(roomId, workOrderId, (current) => {
    const prior = current.closureNotices?.[kind];
    if (!eligible(current) || prior?.deliveredAt || prior?.leaseUntil > nowMs
      || current.dispatchedBySuperMasterSessionId !== order.dispatchedBySuperMasterSessionId) return { abort: true };
    const next = { sessionId: parent.sessionId, leaseUntil: nowMs + 120_000,
      ...(prior?.sessionId !== parent.sessionId && prior?.sessionId ? { previousSessionId: prior.sessionId } : {}) };
    return { patch: { closureNotices: { ...current.closureNotices, [kind]: next } }, result: next };
  });
  if (!claim.result) return;
  budget.claimed();
  const { sessionId, previousSessionId, leaseUntil } = claim.result;
  const messageId = `m_closure_${hashId([kind, roomId, workOrderId])}`;
  const previouslyDelivered = previousSessionId && await store.getInsertedMessage(previousSessionId, messageId);
  if (!previouslyDelivered && !await store.getInsertedMessage(sessionId, messageId)) {
    const current = await store.getWorkOrder(roomId, workOrderId);
    const owner = current && await resolveLeadTriageParent(store, current);
    if (!eligible(current) || owner?.sessionId !== sessionId || current.closureNotices?.[kind]?.leaseUntil !== leaseUntil
      || !await canAccessLeadTriage(store, member, owner, current, nodes)) return;
    const message = await store.appendMessage(sessionId, { messageId, role: 'system', senderType: 'system',
      content: formatContent(current) }, { insertOnly: true });
    await require('./webPubSub').sendToGroup({
      group: sessionGroup(sessionId),
      message: buildEnvelope(EVENT_TYPES.MESSAGE_CREATED, { message }, { sessionId }),
    }).catch((error) => console.warn('[work-order.closure] Notice stored; realtime delivery unavailable.', kind, error?.message));
  }
  await store.mutateWorkOrder(roomId, workOrderId, (current) => {
    const notice = current.closureNotices?.[kind];
    return notice?.leaseUntil === leaseUntil && notice.sessionId === sessionId
      ? { patch: { closureNotices: { ...current.closureNotices, [kind]: {
        sessionId: previouslyDelivered ? previousSessionId : sessionId, deliveredAt: new Date(nowMs).toISOString(),
      } } } } : { abort: true };
  });
}

const CONTROL_PLANES = Object.freeze([
  'roomBatchSweep',
  'schedulerFollowup',
  'verification',
  'cadence',
  'fleetHealth',
]);

const PLANE_STATES = Object.freeze({
  HEALTHY: 'healthy',
  MISSED_TRIGGER: 'missed_trigger',
  FAILED: 'failed',
  UNREADABLE: 'unreadable',
  PAUSED: 'paused',
});

const STATE_SEVERITY_RANK = Object.freeze({
  healthy: 0,
  paused: 1,
  unreadable: 2,
  missed_trigger: 3,
  failed: 4,
});

// "!" cannot start a sanitized hostId, so this row key never collides with protocolLive probes.
const METAMONITOR_STATE_KEY = '!factory-metamonitor:state';
const METAMONITOR_CONTROL_KEY = '!factory-metamonitor:control';
const MAX_STATE_BYTES = 24_000;
const MAX_RESOLVED_ALERTS = 16;
const MAX_CAS_RETRIES = 6;
const MAX_EVIDENCE_ITEMS = 8;
const PATROL_EVIDENCE = Symbol('patrolEvidence');
const FACTORY_PATROL_REASONS = {
  roomBatchSweep: ['room_sweep_timeouts'],
  schedulerFollowup: ['queued_blocked', 'queued_blocked_dead_prereq', 'dependencies_ready_not_promoted',
    'queued_blocked_never_checked', 'followup_stalled', 'merge_reconciliation_stalled', 'verified_merge_stalled',
    'handback_stalled', 'scheduler_recovery_exhausted'],
  verification: ['verification_pending', 'verification_lease_expired', 'verification_rework_stalled',
    'verification_runtime_failed', 'verification_config_fallback'],
};

function buildFactoryPatrolFinding({ plane, state, ...cause }) {
  if (!['failed', 'missed_trigger', 'unreadable'].includes(state) || !Object.hasOwn(FACTORY_PATROL_REASONS, plane)
    || !FACTORY_PATROL_REASONS[plane].includes(cause.reason) || !patrolId(cause.roomId)
    || (cause.workOrderId && !patrolId(cause.workOrderId))) return null;
  return {
    plane, state, kind: 'critical_factory_health', roomId: cause.roomId,
    ...(cause.workOrderId ? { workOrderId: cause.workOrderId } : {}), reason: cause.reason,
  };
}

function projectPatrolEvidence(groups, projectForItem) {
  const causes = [];
  const globalCauses = [];
  const firstByProject = new Map();
  for (const [defaultReason, items] of groups) {
    for (const item of items) {
      const roomId = patrolId(item.roomId);
      const workOrderId = patrolId(item.workOrderId);
      const reason = defaultReason === 'queued_blocked' ? item.reason : defaultReason;
      const projectId = roomId && (!item.workOrderId || workOrderId) && projectForItem(item);
      if (!projectId) {
        globalCauses.push(`${reason}:${hashId([roomId, workOrderId, item.kind, item.stage])}`);
        continue;
      }
      item.projectId = projectId;
      item.reason ||= reason;
      const cause = { projectId, roomId, ...(workOrderId ? { workOrderId } : {}), reason };
      if (!firstByProject.has(projectId)) firstByProject.set(projectId, cause);
      else causes.push(cause);
    }
  }
  const first = [...firstByProject.values()];
  return {
    projectId: first.length === 1 ? first[0].projectId : null,
    projectCauses: [...first, ...causes],
    causes: [...first, ...causes.slice(0, Math.max(0, MAX_EVIDENCE_ITEMS - first.length))],
    globalCauses,
  };
}

function scopedPatrolEvidence(evidence, ...platformCauses) {
  const globalCauses = [...evidence.globalCauses, ...platformCauses.filter(Boolean)];
  return {
    ...(evidence.causes.length ? { causes: evidence.causes } : {}),
    ...(!globalCauses.length && evidence.projectId ? { projectId: evidence.projectId } : {}),
    ...(globalCauses.length ? { hasGlobalCause: true } : {}),
    // The full recipient evidence is in-process only; reports and storage keep their samples.
    [PATROL_EVIDENCE]: { projectCauses: evidence.projectCauses, globalCauses },
  };
}

function platformPatrolEvidence(...globalCauses) {
  return { [PATROL_EVIDENCE]: { globalCauses: globalCauses.filter(Boolean) } };
}

function anomalyCauseIds(kind, anomalies) {
  return anomalies.map(({ fingerprint, hostId, sessionId, workOrderId }) =>
    `${kind}:${hashId([fingerprint, hostId, sessionId, workOrderId])}`);
}
const MAX_VERIFIED_PR_READS = 8;
const MAX_PERSISTED_STALL_KEYS = 256;
const VERIFIED_MERGE_SCAN = Symbol('verifiedMergeScan');
const FLEET_HEALTH_REPORT = Symbol('fleetHealthReport');

const P0_DETECTION_SLA_MS = 5 * 60_000;
const P0_FIRST_ACTION_SLA_MS = 15 * 60_000;
const METAMONITOR_INTERVAL_MS = 60_000;
const METAMONITOR_STALE_MS = P0_DETECTION_SLA_MS;
const POLLING_PAUSE_REASON = 'polling_monitors_disabled';

const DAY_MS = 24 * 60 * 60_000;
const ROOM_SWEEP_INTERVAL_MS = 60_000;
const ROOM_SWEEP_LEASE_MS = 2 * ROOM_SWEEP_INTERVAL_MS;
const VERIFICATION_PREP_LEASE_MS = 2 * 60_000;
const VERIFICATION_DEADLINE_MS = 30 * 60_000;
const VERIFIED_PR_MERGE_GRACE_MS = 15 * 60_000;
const HEARTBEAT_CADENCE_INTERVAL_MS = 5 * 60_000;
const DEFAULT_THRESHOLDS = Object.freeze({
  roomSweepIntervalMs: ROOM_SWEEP_INTERVAL_MS,
  roomSweepMaxLagMs: 90_000,
  schedulerStallMs: 2 * 60_000,
  followupDispositionStallMs: FOLLOWUP_MISSED_CHECK_MS,
  verificationStallMs: 2 * 60_000,
  verificationDeadlineMs: VERIFICATION_DEADLINE_MS,
  cadenceGraceMs: HEARTBEAT_CADENCE_INTERVAL_MS,
  anomalyLookbackMs: 15 * 60_000,
  pausedReviewWindowMs: DAY_MS,
  readTimeoutMs: 8_000,
  roomReadConcurrency: 6,
});

const CADENCE_TASKS = Object.freeze([
  { taskId: 'daily_proactive', title: 'Daily proactive scan', intervalMs: DAY_MS },
  { taskId: 'weekly_dreaming', title: 'Weekly Dreaming', intervalMs: 7 * DAY_MS },
]);

const BOUNDED_NEXT_ACTIONS = Object.freeze({
  roomBatchSweep: Object.freeze({
    missed_trigger: 'inspect_room_batch_sweep_timer_and_lease',
    failed: 'inspect_room_batch_sweep_errors_and_slow_rooms',
    unreadable: 'verify_storage_connectivity_for_sweep_row',
    paused: 'confirm_intentional_pause_or_resume',
  }),
  schedulerFollowup: Object.freeze({
    missed_trigger: 'audit_stalled_queued_blocked_and_followup_hooks',
    failed: 'inspect_exhausted_followup_or_merge_reconciliation',
    unreadable: 'verify_work_order_store_read_access',
    paused: 'confirm_intentional_pause_or_resume',
  }),
  verification: Object.freeze({
    missed_trigger: 'audit_pending_and_expired_verification_leases',
    failed: 'inspect_verifier_failure_without_bypassing_critic',
    unreadable: 'verify_verification_ledger_read_access',
    paused: 'confirm_intentional_pause_or_resume',
  }),
  cadence: Object.freeze({
    missed_trigger: 'audit_cadence_timer_and_authoritative_session',
    failed: 'inspect_expired_cadence_lease_and_reservations',
    unreadable: 'verify_cadence_session_read_access',
    paused: 'confirm_intentional_pause_or_resume',
  }),
  fleetHealth: Object.freeze({
    failed: 'inspect_fleet_execution_capacity',
    unreadable: 'verify_fleet_telemetry_store_read_access',
    paused: 'confirm_intentional_pause_or_resume',
  }),
});

function parseMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : NaN;
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function isoOrNull(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

function hashId(parts) {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
}

function pickWorstState(states) {
  let worst = PLANE_STATES.HEALTHY;
  for (const state of states) {
    if ((STATE_SEVERITY_RANK[state] ?? 0) > (STATE_SEVERITY_RANK[worst] ?? 0)) {
      worst = state;
    }
  }
  return worst;
}

function parsePausedPlanes(rawPaused, env = process.env) {
  const paused = new Set();
  const add = (value) => {
    const clean = String(value || '').trim();
    if (CONTROL_PLANES.includes(clean)) paused.add(clean);
  };
  if (typeof env?.HUB_FACTORY_PAUSED_PLANES === 'string') {
    for (const part of env.HUB_FACTORY_PAUSED_PLANES.split(',')) add(part);
  }
  if (rawPaused instanceof Set || Array.isArray(rawPaused)) {
    for (const item of rawPaused) add(item);
  }
  return paused;
}

function resolveAuthoritativeSuperMasterSession(sessions, memberId) {
  return (Array.isArray(sessions) ? sessions : [])
    .filter((s) => s && s.memberId === memberId && s.isSuperMaster
      && !s.hidden && ![VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(s.sessionRole))
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
      || String(a.sessionId || '').localeCompare(String(b.sessionId || '')))[0] || null;
}

function resolveUniqueOwner(members, sessions) {
  const list = Array.isArray(members) ? members : [];
  const ownerMember = list.find((m) => m && m.role === 'owner') || list[0] || { memberId: 'owner', role: 'owner' };
  const ownerId = String(ownerMember.memberId || 'owner').trim() || 'owner';
  const sm = resolveAuthoritativeSuperMasterSession(sessions, ownerId);
  return {
    owner: ownerId,
    ownerSessionId: sm?.sessionId || null,
  };
}

function isSupersededOrClosedOrder(order) {
  return Boolean(
    !order
    || order.stoppedAt
    || order.humanResolvedAt
    || order.autoArchivedReason === 'superseded'
    || order.status === 'stopped'
    || order.status === 'archived'
    || order.verificationStatus === 'stopped'
    || order.supersededBy
    || order.supersededByWorkOrderId
    || order.supersededAt
    || order.archivedAt
    || order.cancelledAt
    || order.revokedAt
    || order.verificationStatus === 'superseded'
    || order.status === 'cancelled'
    || order.status === 'canceled',
  );
}

const hasPendingGoalApproval = (order) => order.pendingHumanApproval === true || order.pendingApproval === true
  || order.escalationMeta?.blockerCategory === 'l3_human_approval';
const hasOpenFollowup = (order) => order.followupHook && !TERMINAL_FOLLOWUP_STATUSES.has(order.followupHook.status);
const hasUnsettledGoalGate = ({ goalGate }) => goalGate
  && (goalGate.settlement?.status !== 'settled' || !goalGate.settlement.settlementId);

function isOrderGoalCompleted(order) {
  if (!order) return true;
  if (isSupersededOrClosedOrder(order)) return true;
  if (order.verificationStatus === 'merged_externally') {
    return isExternallyMergedDelivery(order) && !hasPendingGoalApproval(order) && !hasHumanBoundary(order)
      && !hasLiveWork(order) && !order.verificationAutoRestartPending && order.triageState !== LEAD_TRIAGE
      && !hasOpenFollowup(order) && !hasUnsettledGoalGate(order);
  }
  if (order.humanResolvedAt || order.autoArchivedReason === 'superseded') return true;
  if (order.pendingHumanApproval === true || order.pendingApproval === true) return false;
  if (hasPendingMergeReceipt(order)) return false;
  if (order.verificationReworkPending === true) return false;
  if (hasOpenFollowup(order)) return false;
  if (['pending_delivery', 'pending_verification', 'preparing', 'verifying', LEAD_TRIAGE, LEAD_TRIAGE_INCOMPLETE]
    .includes(order.verificationStatus)) return false;
  if (order.triageState === LEAD_TRIAGE) return false;
  if (order.verificationStatus === 'verified') return true;
  const isReadonlyReviewSettled = (order.taskType || order.configSnapshot?.taskType) === 'review'
    && (order.executionMode || order.configSnapshot?.executionMode) === 'readonly'
    && order.status === 'completed'
    && !order.verificationStatus;
  if (isReadonlyReviewSettled) return true;
  return order.status === 'completed' && !order.dispatchedBySuperMasterSessionId && !order.verificationStatus;
}

async function readControlSlot(store) {
  if (!store || typeof store.getProtocolProbe !== 'function') return null;
  try {
    const slot = await store.getProtocolProbe(METAMONITOR_CONTROL_KEY);
    return slot?.value && typeof slot.value === 'object' ? slot.value : null;
  } catch {
    return null;
  }
}

async function readPersistedStateSlot(store) {
  if (!store || typeof store.getProtocolProbe !== 'function') {
    throw new Error('Metamonitor state storage adapter is unavailable.');
  }
  const slot = await store.getProtocolProbe(METAMONITOR_STATE_KEY);
  return slot || null;
}

async function readRoomBatchSweepSnapshot(store) {
  if (!store || typeof store !== 'object') {
    throw new Error('Store instance is missing.');
  }
  if (typeof store.getRoomBatchSweepState === 'function') {
    const raw = await store.getRoomBatchSweepState();
    if (raw === null || raw === undefined) return { exists: false, notBeforeMs: 0, cursor: null, lastCompletedAtMs: NaN };
    if (typeof raw !== 'object') throw new Error('Invalid roomBatchSweep state payload.');
    return {
      exists: Boolean(raw.exists ?? (parseMs(raw.notBefore ?? raw.notBeforeMs) > 0)),
      notBeforeMs: parseMs(raw.notBefore ?? raw.notBeforeMs) || 0,
      cursor: raw.cursor ?? null,
      lastCompletedAtMs: parseMs(raw.lastCompletedAt ?? raw.lastSuccessAt),
      lastError: raw.lastError ? redact(raw.lastError, 240) : '',
    };
  }
  if (typeof store._getRoomBatchSweepEntity === 'function') {
    const entity = await store._getRoomBatchSweepEntity();
    if (!entity) return { exists: false, notBeforeMs: 0, cursor: null, lastCompletedAtMs: NaN };
    const notBeforeMs = parseMs(entity.notBefore);
    if (entity.notBefore !== undefined && !Number.isFinite(notBeforeMs)) {
      throw new Error('Corrupt roomBatchSweep notBefore timestamp.');
    }
    let cursor = null;
    if (entity.cursorJson !== undefined && entity.cursorJson !== null && entity.cursorJson !== '') {
      cursor = JSON.parse(entity.cursorJson);
    }
    return {
      exists: true,
      notBeforeMs: notBeforeMs || 0,
      cursor,
      lastCompletedAtMs: parseMs(entity.timestamp),
      lastError: '',
    };
  }
  if (Object.hasOwn(store, 'roomBatchSweepNotBefore') || typeof store.claimRoomBatchSweep === 'function') {
    const rawNotBefore = store.roomBatchSweepNotBefore;
    if (rawNotBefore !== undefined && rawNotBefore !== null && !Number.isFinite(Number(rawNotBefore))) {
      throw new Error('Corrupt in-memory roomBatchSweepNotBefore value.');
    }
    const notBeforeMs = Number(rawNotBefore || 0);
    return {
      exists: notBeforeMs > 0,
      notBeforeMs,
      cursor: store.roomBatchSweepCursor ?? null,
      lastCompletedAtMs: NaN,
      lastError: '',
    };
  }
  throw new Error('Store does not expose an independent read path for roomBatchSweep.');
}

function evaluateExplicitHeartbeat(plane, heartbeat, nowMs, expectedIntervalMs, maxLagMs) {
  if (!heartbeat || typeof heartbeat !== 'object') return null;
  if (heartbeat.unreadable === true) {
    return {
      state: PLANE_STATES.UNREADABLE,
      ...platformPatrolEvidence('heartbeat_unreadable'),
      reason: redact(heartbeat.error || `${plane} heartbeat source is unreadable`, 240),
      lastSuccessAt: isoOrNull(parseMs(heartbeat.lastSuccessAt)),
      lagMs: null,
    };
  }
  if (heartbeat.paused === true) {
    return {
      state: PLANE_STATES.PAUSED,
      reason: redact(heartbeat.reason || `${plane} explicitly paused`, 240),
      lastSuccessAt: isoOrNull(parseMs(heartbeat.lastSuccessAt)),
      lagMs: null,
    };
  }
  if (heartbeat.status === 'failed' || heartbeat.failed === true) {
    return {
      state: PLANE_STATES.FAILED,
      ...platformPatrolEvidence('heartbeat_failed'),
      reason: redact(heartbeat.error || heartbeat.reason || `${plane} reported failure`, 240),
      lastSuccessAt: isoOrNull(parseMs(heartbeat.lastSuccessAt)),
      lagMs: null,
    };
  }
  const lastSuccessMs = parseMs(heartbeat.lastSuccessAt);
  const stoppedAtMs = parseMs(heartbeat.stoppedAt);
  if (heartbeat.stopped === true) {
    const anchor = Number.isFinite(lastSuccessMs) ? lastSuccessMs : stoppedAtMs;
    const lagMs = Number.isFinite(anchor) ? Math.max(0, nowMs - anchor) : null;
    if (!Number.isFinite(anchor) || nowMs - anchor >= maxLagMs) {
      return {
        state: PLANE_STATES.MISSED_TRIGGER,
        ...platformPatrolEvidence('heartbeat_stopped'),
        reason: redact(heartbeat.reason || `${plane} heartbeat stopped`, 240),
        lastSuccessAt: isoOrNull(lastSuccessMs),
        lagMs,
      };
    }
  }
  if (Number.isFinite(lastSuccessMs)) {
    const expectedWindow = expectedIntervalMs + maxLagMs;
    const lagMs = Math.max(0, nowMs - lastSuccessMs - expectedIntervalMs);
    if (nowMs - lastSuccessMs > expectedWindow) {
      return {
        state: PLANE_STATES.MISSED_TRIGGER,
        ...platformPatrolEvidence('heartbeat_stale'),
        reason: `${plane} heartbeat stale beyond expected cadence`,
        lastSuccessAt: isoOrNull(lastSuccessMs),
        lagMs,
      };
    }
  }
  return null;
}

async function evaluateRoomBatchSweepPlane({ store, nowMs, anomalies, pausedPlanes, planeHeartbeat, thresholds, projectForItem }) {
  const expectedIntervalMs = thresholds.roomSweepIntervalMs;
  const maxLagMs = thresholds.roomSweepMaxLagMs;
  const base = {
    plane: 'roomBatchSweep',
    expectedIntervalMs,
    maxLagMs,
    lastSuccessAt: null,
    nextExpectedAt: null,
    lagMs: null,
    missedWindows: 0,
    slowRoomFailures: [],
    readError: null,
  };

  if (pausedPlanes.has('roomBatchSweep') || planeHeartbeat?.paused === true) {
    let lastSuccessAt = isoOrNull(parseMs(planeHeartbeat?.lastSuccessAt));
    try {
      const snap = await readRoomBatchSweepSnapshot(store);
      if (snap.notBeforeMs > 0) {
        lastSuccessAt ||= isoOrNull(Math.min(nowMs, snap.notBeforeMs - expectedIntervalMs));
      }
    } catch { /* Best-effort metadata while explicitly paused. */ }
    return {
      ...base,
      state: PLANE_STATES.PAUSED,
      lastSuccessAt,
      reason: redact(planeHeartbeat?.reason || 'roomBatchSweep control plane is explicitly paused.', 240),
    };
  }

  let snapshot;
  try {
    snapshot = await readRoomBatchSweepSnapshot(store);
  } catch (error) {
    return {
      ...base,
      state: PLANE_STATES.UNREADABLE,
      ...platformPatrolEvidence('sweep_state_unreadable'),
      readError: redact(error?.message || String(error), 240),
      reason: 'Unable to read roomBatchSweep state from independent path.',
    };
  }

  const slowRooms = Array.isArray(snapshot.cursor?.slowRooms) ? snapshot.cursor.slowRooms : [];
  const repeatedSlowRooms = slowRooms
    .filter((entry) => entry && Number(entry.timeouts || 0) >= 3)
    .map((entry) => ({ roomId: entry.roomId, stage: String(entry.stage || ''), timeouts: Number(entry.timeouts || 0) }));
  const patrol = projectPatrolEvidence([['room_sweep_timeouts', repeatedSlowRooms]], projectForItem);
  const hbOverride = evaluateExplicitHeartbeat('roomBatchSweep', planeHeartbeat, nowMs, expectedIntervalMs, maxLagMs);
  const recentSweepFailureAnomalies = (Array.isArray(anomalies) ? anomalies : [])
    .filter((a) => a && !String(a.source || '').startsWith('factory_metamonitor:')
      && /roomBatch(?:Timeout)?Sweep|room\.reconciler/i.test(String(a.source || ''))
      && parseMs(a.lastSeenAt) >= nowMs - thresholds.anomalyLookbackMs);
  const sweepFailures = [
    snapshot.lastError && 'sweep_failed',
    ...anomalyCauseIds('sweep_anomaly', recentSweepFailureAnomalies),
  ];
  if (hbOverride && hbOverride.state !== PLANE_STATES.HEALTHY) {
    return { ...base, ...hbOverride,
      ...scopedPatrolEvidence(patrol, ...(hbOverride[PATROL_EVIDENCE]?.globalCauses || []), ...sweepFailures) };
  }

  if (!snapshot.exists || !snapshot.notBeforeMs) {
    const hbSuccess = parseMs(planeHeartbeat?.lastSuccessAt);
    if (Number.isFinite(hbSuccess) && nowMs - hbSuccess <= expectedIntervalMs + maxLagMs) {
      return {
        ...base,
        state: PLANE_STATES.HEALTHY,
        lastSuccessAt: isoOrNull(hbSuccess),
        nextExpectedAt: isoOrNull(hbSuccess + expectedIntervalMs),
        lagMs: Math.max(0, nowMs - hbSuccess - expectedIntervalMs),
        reason: 'Healthy via explicit sweep receipt.',
      };
    }
    return {
      ...base,
      state: PLANE_STATES.MISSED_TRIGGER,
      ...platformPatrolEvidence('sweep_receipt_missing'),
      reason: 'No roomBatchSweep heartbeat receipt has been recorded.',
    };
  }

  const inActiveLease = snapshot.notBeforeMs > nowMs + expectedIntervalMs;
  const inferredSuccessMs = Number.isFinite(snapshot.lastCompletedAtMs)
    ? snapshot.lastCompletedAtMs
    : (inActiveLease
      ? snapshot.notBeforeMs - ROOM_SWEEP_LEASE_MS
      : Math.min(nowMs, snapshot.notBeforeMs - expectedIntervalMs));
  const lastSuccessAt = isoOrNull(Math.max(inferredSuccessMs, parseMs(planeHeartbeat?.lastSuccessAt) || 0));
  const nextExpectedAt = isoOrNull(snapshot.notBeforeMs);
  const lagMs = Math.max(0, nowMs - snapshot.notBeforeMs);
  const missedWindows = lagMs > 0 ? Math.floor(lagMs / expectedIntervalMs) : 0;
  const cadenceReason = lagMs >= maxLagMs
    ? `roomBatchSweep missed expected ${Math.round(expectedIntervalMs / 1000)}s cadence by ${Math.round(lagMs / 1000)}s.` : '';

  if (snapshot.lastError || recentSweepFailureAnomalies.length > 0 || repeatedSlowRooms.length > 0) {
    const failureReason = snapshot.lastError || (repeatedSlowRooms.length > 0
      ? `roomBatchSweep has ${repeatedSlowRooms.length} room(s) failing repeatedly.`
      : 'roomBatchSweep recorded recent execution failure anomalies.');
    return {
      ...base,
      state: PLANE_STATES.FAILED,
      lastSuccessAt,
      nextExpectedAt,
      lagMs,
      missedWindows,
      slowRoomFailures: repeatedSlowRooms.slice(0, MAX_EVIDENCE_ITEMS).map((item) => ({
        ...item, roomId: redact(item.roomId, 80),
      })),
      ...scopedPatrolEvidence(patrol, cadenceReason && 'sweep_overdue', ...sweepFailures),
      reason: [cadenceReason, failureReason].filter(Boolean).join(' '),
    };
  }

  if (cadenceReason) {
    return {
      ...base,
      state: PLANE_STATES.MISSED_TRIGGER,
      ...platformPatrolEvidence('sweep_overdue'),
      lastSuccessAt,
      nextExpectedAt,
      lagMs,
      missedWindows: Math.max(1, missedWindows),
      reason: cadenceReason,
    };
  }

  return {
    ...base,
    state: PLANE_STATES.HEALTHY,
    lastSuccessAt,
    nextExpectedAt,
    lagMs,
    missedWindows: 0,
    reason: 'roomBatchSweep heartbeat is within expected cadence.',
  };
}

function collectSemanticCompletionTimes(rec) {
  if (!rec || typeof rec !== 'object') return [];
  const raw = [
    rec.verifiedAt,
    rec.completedAt,
    rec.finishedAt,
    rec.stoppedAt,
    rec.supersededAt,
    rec.cancelledAt,
    rec.releaseStatus?.merged?.verifiedAt,
    rec.mergeState?.reconciliation?.confirmedAt,
    rec.mergeState?.verifiedAt,
    rec.mergeState?.mergedAt,
    ...Object.values(rec.nodes || {}).flatMap((n) => (n ? [n.completedAt, n.finishedAt] : [])),
    ...(Array.isArray(rec.appends) ? rec.appends.flatMap((a) => (a ? [a.completedAt, a.finishedAt] : [])) : []),
    ...(Array.isArray(rec.triageHistory) ? rec.triageHistory.flatMap((h) => (h ? [h.completedAt, h.at] : [])) : []),
    ...(Array.isArray(rec.verificationHistory)
      ? rec.verificationHistory.flatMap((h) => (h ? [h.at, h.reviewedAt, h.createdAt] : [])) : []),
  ];
  return raw.map(parseMs).filter(Number.isFinite);
}

function latestDependencyTransitionMs(order, { room, lineage }, lastCheckMs, evaluation) {
  let anchor = Number.isFinite(lastCheckMs) ? lastCheckMs : 0;
  const note = (value) => {
    const ms = parseMs(value);
    if (Number.isFinite(ms) && ms > anchor) anchor = ms;
  };
  const noteRecordTransition = (rec) => {
    if (!rec) return;
    const semantic = collectSemanticCompletionTimes(rec);
    if (semantic.length > 0) {
      note(Math.max(...semantic));
    } else {
      note(rec.dependencyState?.checkedAt);
      note(rec.updatedAt);
    }
  };
  const directIds = new Set();
  for (const dep of order.dependsOn || []) {
    if (!dep) continue;
    if (dep.kind === 'pr_merged') {
      const merged = room.find((o) => (
        o?.mergeState?.status === 'merged'
        && Number(o.mergeState.prNumber) === Number(dep.prNumber)
        && (!dep.repo || String(o.mergeState.repo || '').toLowerCase() === String(dep.repo).toLowerCase())
      ));
      if (merged) {
        const mergeTimes = [
          merged.releaseStatus?.merged?.verifiedAt,
          merged.mergeState?.reconciliation?.confirmedAt,
          merged.mergeState?.verifiedAt,
          merged.mergeState?.mergedAt,
        ].map(parseMs).filter(Number.isFinite);
        if (mergeTimes.length > 0) note(Math.max(...mergeTimes));
        else note(merged.updatedAt);
      }
      continue;
    }
    directIds.add(dep.workOrderId);
    const prereq = lineage.byId.get(dep.workOrderId);
    if (matchesDependencyScope(order, prereq, dep)) noteRecordTransition(prereq);
  }
  const replacements = new Set();
  for (const resolution of evaluation?.resolutions || []) {
    replacements.add(resolution.replacementWorkOrderId);
    note(resolution.mergedAt);
  }
  for (const blocker of [...(order.dependencyState?.blockers || []), ...(evaluation?.blockers || [])]) {
    if (['terminal', 'verified'].includes(blocker?.kind)) replacements.add(blocker.workOrderId);
  }
  let followedReplacement = false;
  for (const id of replacements) {
    if (directIds.has(id)) continue;
    const replacement = lineage.byId.get(id);
    if (!matchesDependencyScope(order, replacement, {})) continue;
    followedReplacement = true;
    noteRecordTransition(replacement);
  }
  const hasScope = Boolean(order.conflictScope);
  const hasPaths = Array.isArray(order.conflictPaths) && order.conflictPaths.length > 0;
  if (hasScope || hasPaths) {
    for (const other of room) {
      if (!other || other.workOrderId === order.workOrderId) continue;
      const scopeMatch = hasScope && other.conflictScope === order.conflictScope;
      const pathMatch = hasPaths && Array.isArray(other.conflictPaths) && other.conflictPaths.length > 0
        && pathsOverlap(order.conflictPaths, other.conflictPaths);
      if (scopeMatch || pathMatch) noteRecordTransition(other);
    }
  }
  return { anchor, followedReplacement };
}

function mergeOrdersByPr(orders) {
  const byPr = new Map();
  for (const order of orders) {
    if (!order || isInternalWorkOrder(order)) continue;
    const contract = order.configSnapshot?.deliveryContract;
    if (contract?.state !== 'pr_merged') continue;
    const repo = normalizeRepo(order.configSnapshot?.projectRepo?.repo);
    if (!repo) continue;
    const receipt = order.verificationPrecheck?.githubOperationVerification;
    const confirmed = order.verificationStatus === 'verified' && receipt?.status === 'passed'
      && receipt.state === 'pr_merged' && receipt.repo === repo
      && receipt.prNumber === contract.prNumber && receipt.headSha === contract.headSha;
    const active = !isSupersededOrClosedOrder(order) && order.dependencyState?.status !== 'permanently_blocked'
      && (hasLiveWork(order) || order.status === 'queued_blocked');
    if (!confirmed && !active) continue;
    const key = `${repo}#${contract.prNumber}`;
    if (!byPr.has(key)) byPr.set(key, new Set());
    byPr.get(key).add(contract.headSha);
  }
  return byPr;
}

function verifiedMergeCandidate(order, mergeOrders, nowMs) {
  const ageMs = nowMs - parseMs(order.verifiedAt);
  if (order.verificationStatus !== 'verified' || !(ageMs > VERIFIED_PR_MERGE_GRACE_MS)
    || isReadOnlyWorkOrder(order) || order.configSnapshot?.deliveryContract
    || order.pendingHumanApproval || order.pendingApproval || hasHumanBoundary(order)) return null;
  const pr = boundWorkOrderPr(order);
  if (!pr) return null;
  const append = deliveryAppends(order.appends).length > 0;
  const matchesPr = (evidence) => evidence && (evidence.prNumber ? evidence.prNumber === pr.prNumber : !append)
    && (!evidence.repo || normalizeRepo(evidence.repo) === pr.repo)
    && (!pr.headSha || (evidence.headSha ? evidence.headSha === pr.headSha : !append));
  if ((matchesPr(order.mergeState) && (order.mergeState.status === 'merged' || hasPendingMergeReceipt(order)))
    || (order.releaseStatus?.merged?.status === 'confirmed'
      && (order.releaseStatus.merged.prNumber ? order.releaseStatus.merged.prNumber === pr.prNumber : !append))) return null;
  const receipt = order.verificationPrecheck?.githubMergeReceipt;
  if (receipt?.repo === pr.repo && receipt.prNumber === pr.prNumber && receipt.headSha === pr.headSha) return null;
  const owners = mergeOrders.get(`${pr.repo}#${pr.prNumber}`);
  if (owners && (!pr.headSha || owners.has(pr.headSha))) return null;
  return { roomId: order.roomId, workOrderId: order.workOrderId, ...pr, verifiedAt: order.verifiedAt, lagMs: ageMs };
}

function verifiedMergeKey({ roomId, workOrderId, repo, prNumber, headSha, verifiedAt }) {
  return hashId([roomId, workOrderId, repo, prNumber, headSha, verifiedAt]);
}

async function checkVerifiedMergeCandidates(candidates, { signal, env, concurrency, priorScan }) {
  const byPr = new Map();
  for (const candidate of candidates) {
    byPr.set(`${candidate.repo}#${candidate.prNumber}`, candidate);
  }
  const entries = [...byPr.entries()].sort(([a], [b]) => a.localeCompare(b));
  const batchCount = Math.max(1, Math.ceil(entries.length / MAX_VERIFIED_PR_READS));
  const batch = (priorScan?.nextBatch || 0) % batchCount;
  const start = batch * MAX_VERIFIED_PR_READS;
  const results = new Map(await mapWithConcurrency(
    entries.slice(start, start + MAX_VERIFIED_PR_READS), concurrency, async ([key, { repo, prNumber }]) => [
      key, await createGitHubIssueReader(repo, { signal, env }).readPullRequestState(prNumber),
    ],
  ));
  const previouslyOpen = new Set(Array.isArray(priorScan?.keys) ? priorScan.keys : []);
  const stalledVerifiedMerges = candidates.filter((candidate) => {
    const observed = results.get(`${candidate.repo}#${candidate.prNumber}`);
    if (!observed) return previouslyOpen.has(verifiedMergeKey(candidate));
    return observed.state === 'open' && (!candidate.headSha || candidate.headSha === observed.headSha);
  });
  const unavailable = [...results.values()].filter((value) => !value).length;
  const scope = hashId(candidates.map(verifiedMergeKey).sort());
  let overflow = stalledVerifiedMerges.length > MAX_PERSISTED_STALL_KEYS
    || (priorScan?.overflow && candidates.length > 0);
  let clearBatches = 0;
  if (overflow && !stalledVerifiedMerges.length && !unavailable) {
    // Untracked stalls are cleared only after a complete conclusive rotation over the same candidates.
    clearBatches = (priorScan?.scope === scope ? priorScan.clearBatches : 0) + 1;
    if (clearBatches >= batchCount) {
      overflow = false;
      clearBatches = 0;
    }
  }
  return {
    stalledVerifiedMerges,
    scan: {
      keys: stalledVerifiedMerges.slice(0, MAX_PERSISTED_STALL_KEYS).map(verifiedMergeKey),
      nextBatch: (batch + 1) % batchCount, scope, overflow: Boolean(overflow), clearBatches,
    },
    verifiedMergeChecks: {
      unavailable,
      deferred: entries.length - results.size,
      overflow: Boolean(overflow),
    },
  };
}

async function evaluateSchedulerFollowupPlane({
  orders, ordersByRoom, readError, nowMs, pausedPlanes, planeHeartbeat, thresholds, readSignal, env, priorScan,
  store, sessionById, dependencyRepair, members, projectForItem,
}) {
  const expectedIntervalMs = thresholds.roomSweepIntervalMs;
  const stallMs = thresholds.schedulerStallMs;
  const base = {
    plane: 'schedulerFollowup',
    expectedIntervalMs,
    maxLagMs: stallMs,
    lastSuccessAt: null,
    stalledQueuedBlocked: [],
    dependencyRecoveries: [],
    stalledFollowups: [],
    stalledMergeReconciliations: [],
    stalledVerifiedMerges: [],
    verifiedMergeChecks: { unavailable: 0, deferred: 0, overflow: false },
    stalledHandbacks: [],
    failedItems: [],
    readError: null,
  };

  if (pausedPlanes.has('schedulerFollowup') || planeHeartbeat?.paused === true) {
    return {
      ...base,
      state: PLANE_STATES.PAUSED,
      lastSuccessAt: isoOrNull(parseMs(planeHeartbeat?.lastSuccessAt)),
      reason: redact(planeHeartbeat?.reason || 'schedulerFollowup control plane is explicitly paused.', 240),
    };
  }

  if (readError) {
    return {
      ...base,
      state: PLANE_STATES.UNREADABLE,
      readError: redact(readError, 240),
      reason: 'Unable to read work orders for scheduler/follow-up inspection.',
      ...platformPatrolEvidence('work_orders_unreadable'),
    };
  }

  let latestSuccessMs = parseMs(planeHeartbeat?.lastSuccessAt) || 0;
  const noteSuccess = (value) => {
    const ms = parseMs(value);
    if (Number.isFinite(ms) && ms > latestSuccessMs) latestSuccessMs = ms;
  };

  const stalledQueuedBlocked = [];
  const dependencyRecoveries = dependencyRepair?.recoveries || [];
  const dependencyContexts = new Map();
  const dependencyPrReads = dependencyRepair?.prReads || new Map();
  const readDependencyPr = createDependencyPrReader({ signal: readSignal, env });
  const readStalePr = (repo, prNumber) => {
    const key = `${repo}#${prNumber}`;
    if (!dependencyPrReads.has(key)) {
      if (dependencyPrReads.size >= MAX_DEAD_PREREQUISITE_PR_READS) return { unavailable: true };
      dependencyPrReads.set(key, readDependencyPr(repo, prNumber));
    }
    return dependencyPrReads.get(key);
  };
  const stalledFollowups = [];
  const stalledMergeReconciliations = [];
  const verifiedMergeCandidates = [];
  const stalledHandbacks = [];
  const failedItems = [];
  const noticeBudget = {
    wrote: () => { dependencyRepair.businessWrites = true; },
    claimed: () => { dependencyRepair.noticesRemaining--; dependencyRepair.businessWrites = true; },
    enqueued: () => { dependencyRepair.wakesEnqueued++; },
  };
  let nodes;
  const mayPersistDependency = async (order) => {
    const room = sessionById.get(order.roomId);
    const ownerId = order.createdBy?.memberId;
    if (!ownerId || !room) return false;
    if (ownerId === room.memberId) return true;
    const member = members.find((candidate) => candidate.memberId === ownerId);
    if (!member || room.kind !== 'room') return false;
    nodes ??= new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
    return canMemberAccessSession(member, room, nodes.get(room.hostId), nodes)
      && await canAccessWorkOrderTargets(store, member, order, nodes);
  };
  const notify = async (order, spec) => {
    const isDependencyWake = spec.kind === DEPENDENCY_STALL_WAKE;
    const prior = isDependencyWake ? currentDependencyStallNotice(order) : order.closureNotices?.[spec.kind];
    if (!(dependencyRepair?.noticesRemaining > 0) || prior?.deliveredAt) return;
    const ownerId = order.createdBy?.memberId || sessionById.get(order.roomId)?.memberId;
    const member = members.find((candidate) => candidate.memberId === ownerId);
    if (!member) return;
    try {
      roomSweepSignal()?.throwIfAborted();
      if (isDependencyWake) {
        const fallback = resolveAuthoritativeSuperMasterSession([...sessionById.values()].filter(isInteractiveSuperMasterSession), ownerId);
        await recordDependencyStallWake(store, order, member, fallback, nowMs, noticeBudget);
      } else {
        await recordClosureNotice(store, order, member, nowMs, spec, noticeBudget);
      }
    } catch (error) {
      dependencyRepair.noticeFailures.set(JSON.stringify([order.roomId, order.workOrderId, spec.kind]), {
        kind: 'work_order_closure_notice_failed', roomId: order.roomId, workOrderId: order.workOrderId,
        reason: redact(error?.message || String(error), 160) });
    }
  };
  const isExhausted = (order) => hasExhaustedLeadTriage(order) && !isSupersededOrClosedOrder(order)
    && !hasLiveWork(order) && !order.continuationReservation && !order.followupHook?.successorWorkOrder;
  const stalledDependencyNotice = { kind: DEPENDENCY_STALL_WAKE };

  // Mirror roomBatchReconciler's batchScopeKeyOf grouping so multi-order coalesced buckets use the 30m cooldown.
  const followupScopeCounts = new Map();
  const mergeOrders = mergeOrdersByPr(orders);
  for (const candidate of orders) {
    if (!candidate || isInternalWorkOrder(candidate) || isSupersededOrClosedOrder(candidate)) continue;
    if (candidate.followupHook && !TERMINAL_FOLLOWUP_STATUSES.has(candidate.followupHook.status)) {
      const key = batchScopeKeyOf(candidate, candidate.followupHook);
      followupScopeCounts.set(key, (followupScopeCounts.get(key) || 0) + 1);
    }
  }

  const offset = Math.floor(nowMs / METAMONITOR_INTERVAL_MS) % (orders.length || 1);
  for (let cursor = 0; cursor < orders.length; cursor++) {
    const order = orders[(cursor + offset) % orders.length];
    if (!order || isInternalWorkOrder(order)) continue;
    if (isSupersededOrClosedOrder(order)) {
      if (hasStalledDependency(order)) await notify(order, stalledDependencyNotice);
      continue;
    }
    if (isExhausted(order)) await notify(order, { kind: 'lead_triage_exhausted', eligible: isExhausted,
      formatContent: formatLeadTriageClosureNotice });
    const roomOrders = ordersByRoom.get(order.roomId) || [order];
    const mergeCandidate = verifiedMergeCandidate(order, mergeOrders, nowMs);
    if (mergeCandidate) verifiedMergeCandidates.push(mergeCandidate);

    // Track last observed healthy progression across scheduler & follow-up signals.
    if (order.followupHook?.disposedAt) noteSuccess(order.followupHook.disposedAt);
    if (order.followupHook?.enqueuedAt) noteSuccess(order.followupHook.enqueuedAt);
    if (order.mergeState?.status === 'merged') {
      noteSuccess(order.releaseStatus?.merged?.verifiedAt
        || order.mergeState.reconciliation?.confirmedAt
        || order.mergeState.verifiedAt
        || order.mergeState.mergedAt);
    }
    if (order.dependencyState?.checkedAt) noteSuccess(order.dependencyState.checkedAt);
    if (order.status === 'running' || order.status === 'completed') noteSuccess(order.startedAt || order.updatedAt);

    // 1. queued_blocked dependency promotion check
    if (order.status === 'queued_blocked') {
      if (!dependencyContexts.has(order.roomId)) {
        dependencyContexts.set(order.roomId, createWorkOrderDependencyContext(order.roomId, roomOrders));
      }
      const context = dependencyContexts.get(order.roomId);
      let depEval;
      let current = order;
      try {
        depEval = await evaluateWorkOrderDependencies(order, {
          context, nowMs, monitor: true, prReader: readStalePr,
        });
        const recoverable = depEval.stallEvidence.recoverable;
        if (dependencyRepair?.remaining > 0 && await mayPersistDependency(order)) {
          roomSweepSignal()?.throwIfAborted();
          const { workOrder: updated, queueChanged } = await persistQueuedDependencyEvaluation(store, order, depEval, {
            nowMs, recoverable: recoverable.length ? recoverable : null, monitorStallOnly: !recoverable.length,
          });
          if (queueChanged) current = null;
          if (updated) {
            current = updated;
            dependencyRepair.remaining--;
            dependencyRepair.businessWrites = true;
            if (recoverable.length) dependencyRecoveries.push({
              roomId: updated.roomId, workOrderId: updated.workOrderId, ...updated.dependencyRecovery,
            });
          }
        }
      } catch (error) {
        current = null;
        failedItems.push({
          kind: 'queued_dependency_reconciliation_failed', roomId: order.roomId, workOrderId: order.workOrderId,
          reason: redact(error?.message || String(error), 160),
        });
      }
      const lastCheckMs = parseMs(order.dependencyState?.checkedAt) || parseMs(order.updatedAt) || parseMs(order.createdAt);
      const ageMs = Number.isFinite(lastCheckMs) ? Math.max(0, nowMs - lastCheckMs) : Infinity;
      const { anchor, followedReplacement } = latestDependencyTransitionMs(order, context, lastCheckMs, depEval);
      const effectiveAgeMs = anchor > 0 ? Math.max(0, nowMs - anchor) : ageMs;
      const promotionStallMs = followedReplacement ? Math.max(stallMs, DEAD_PREREQUISITE_AGE_MS) : stallMs;
      const deadPrerequisites = depEval?.stallEvidence.deadPrerequisites || [];
      const recovered = dependencyRecoveries.some((item) => item.roomId === order.roomId && item.workOrderId === order.workOrderId);
      if (depEval?.stallReason && hasStalledDependency(current)
        && (current !== order || current.dependencyState.stallEpisodeId === dependencyStallFields(
          current.dependencyState, depEval, current.dependencyState.stalledAt,
        ).stallEpisodeId)) {
        await notify(current, stalledDependencyNotice);
      }
      if (deadPrerequisites.length) {
        stalledQueuedBlocked.push({
          roomId: order.roomId, workOrderId: order.workOrderId, reason: 'queued_blocked_dead_prereq',
          prerequisiteIds: deadPrerequisites,
          ageMs: nowMs - parseMs(order.createdAt),
        });
      } else if (depEval?.state === 'ready' && !isQueuedHostWait(order.dependencyState)
        && effectiveAgeMs >= promotionStallMs && !recovered) {
        stalledQueuedBlocked.push({
          roomId: order.roomId, workOrderId: order.workOrderId, reason: 'dependencies_ready_not_promoted', ageMs: effectiveAgeMs,
        });
      } else if (depEval?.state !== 'ready' && depEval?.state !== 'permanently_blocked'
        && !order.dependencyState?.checkedAt && ageMs >= stallMs && !recovered) {
        stalledQueuedBlocked.push({
          roomId: order.roomId, workOrderId: order.workOrderId, reason: 'queued_blocked_never_checked', ageMs,
        });
      }
    }

    // 2. Follow-up hook inspection
    const hook = order.followupHook;
    if (hook && typeof hook === 'object') {
      if (hook.status === 'blocked' && Number(hook.wakeAttempts || 0) >= Number(hook.maxWakeAttempts || 3)) {
        failedItems.push({
          kind: 'followup_wake_exhausted',
          roomId: order.roomId,
          workOrderId: order.workOrderId,
          reason: redact(hook.wakeReason || 'Follow-up wake attempts exhausted', 160),
        });
      } else if (!TERMINAL_FOLLOWUP_STATUSES.has(hook.status)) {
        if (hook.status === 'wake_pending') {
          const backoffUntil = Number(hook.fallbackBackoffUntil || 0);
          if (!shouldDeferFollowup(order, nowMs, hook) && !(backoffUntil > nowMs)) {
            const scopeSize = followupScopeCounts.get(batchScopeKeyOf(order, hook)) || 1;
            const wakeAnchor = Number(hook.wakeQueuedAtMs || 0)
              || parseMs(hook.updatedAt) || parseMs(hook.registeredAt);
            const isCoalescedWindow = !isUrgentFollowupTrigger(order, hook)
              && (hook.wakeOnTerminal === true || scopeSize >= 2);
            const baseDue = Number.isFinite(wakeAnchor)
              ? (isCoalescedWindow ? wakeAnchor + FOLLOWUP_BATCH_WINDOW_MS : wakeAnchor)
              : NaN;
            const dueMs = Math.max(Number.isFinite(baseDue) ? baseDue : 0, backoffUntil);
            if (dueMs > 0 && nowMs - dueMs >= stallMs) {
              stalledFollowups.push({
                roomId: order.roomId, workOrderId: order.workOrderId, hookStatus: hook.status, lagMs: nowMs - dueMs,
              });
            }
          }
        } else if (hook.status === 'enqueued' || (hook.status === 'received' && !hook.disposedAt)) {
          if (!shouldDeferFollowup(order, nowMs, hook)) {
            const scopeSize = followupScopeCounts.get(batchScopeKeyOf(order, hook)) || 1;
            const explicitCooldown = parseMs(hook.redeliveryCooldownUntil);
            const isCoalesced = hook.wakeOnTerminal === true || Number.isFinite(explicitCooldown) || scopeSize >= 2;
            let dueMs = NaN;
            if (isCoalesced) {
              // Match workOrderFollowupBatch.js: redeliveryCooldownUntil is authoritative and not extended by receivedAt.
              const baseAnchor = parseMs(hook.enqueuedAt) || parseMs(hook.receivedAt) || parseMs(hook.updatedAt);
              dueMs = Number.isFinite(explicitCooldown)
                ? explicitCooldown
                : (Number.isFinite(baseAnchor) ? baseAnchor + FOLLOWUP_REDELIVERY_COOLDOWN_MS : NaN);
            } else {
              const anchor = hook.status === 'enqueued'
                ? (parseMs(hook.enqueuedAt) || parseMs(hook.updatedAt))
                : (parseMs(hook.receivedAt) || parseMs(hook.updatedAt));
              dueMs = Number.isFinite(anchor) ? anchor + thresholds.followupDispositionStallMs : NaN;
            }
            if (Number.isFinite(dueMs) && nowMs - dueMs >= stallMs) {
              stalledFollowups.push({
                roomId: order.roomId, workOrderId: order.workOrderId, hookStatus: hook.status, lagMs: nowMs - dueMs,
              });
            }
          }
        } else if (hook.status === 'registered') {
          const triggered = evaluateAuthoritativeTrigger(order, hook, nowMs);
          if (triggered && !triggered.cancel) {
            const triggerCandidates = [
              ...collectSemanticCompletionTimes(order),
              ...[
                hook.registeredAt,
                order.humanApprovedAt,
                order.lastTriagedAt,
                order.triageParentHandbackAt,
                Number(order.triageParentHandbackLeaseUntil || 0) > 0 ? Number(order.triageParentHandbackLeaseUntil) : NaN,
                ...(['triage_incomplete_handback', 'blocked_handback'].includes(triggered.trigger) ? [order.updatedAt] : []),
              ].map(parseMs).filter(Number.isFinite),
            ];
            const anchor = triggerCandidates.length > 0
              ? Math.max(...triggerCandidates)
              : parseMs(order.updatedAt);
            if (Number.isFinite(anchor) && nowMs - anchor >= stallMs) {
              stalledFollowups.push({
                roomId: order.roomId, workOrderId: order.workOrderId, hookStatus: 'registered_missed_trigger', lagMs: nowMs - anchor,
              });
            }
          }
        }
      }
    }

    // 3. Merge receipt reconciliation inspection
    if (hasPendingMergeReceipt(order)) {
      const merge = order.mergeState;
      if (merge.reconciliation?.exhaustedAt) {
        failedItems.push({
          kind: 'merge_reconciliation_exhausted',
          roomId: order.roomId,
          workOrderId: order.workOrderId,
          reason: redact(merge.reconciliation.reason || 'Merge receipt reconciliation exhausted', 160),
        });
      } else {
        const dueMs = (merge.status === 'merging' || merge.code === 'MERGE_DISPATCH_UNCONFIRMED')
          ? parseMs(merge.leaseUntil)
          : (parseMs(merge.reconciliation?.nextCheckAt) || parseMs(merge.failedAt) || parseMs(merge.dispatchedAt));
        if (Number.isFinite(dueMs) && nowMs - dueMs >= stallMs) {
          stalledMergeReconciliations.push({
            roomId: order.roomId, workOrderId: order.workOrderId, mergeStatus: merge.status, lagMs: nowMs - dueMs,
          });
        }
      }
    }

    // 4. Triage / host-restart handback inspection
    if (order.verificationStatus === LEAD_TRIAGE_INCOMPLETE && !hasHumanBoundary(order) && order.handoffRecovery?.exhaustedAt) {
      failedItems.push({
        kind: 'handoff_recovery_exhausted',
        roomId: order.roomId,
        workOrderId: order.workOrderId,
        reason: redact(order.triageReason || 'Parent handback recovery exhausted', 160),
      });
    } else if (order.triageState === LEAD_TRIAGE && !hasHumanBoundary(order)) {
      const attempt = triageWakeOrdinal(order) || 1;
      const delivered = Number(order.triageDeliveredAttempt || 0) >= attempt;
      if (delivered) {
        // Active triage investigation runs up to TRIAGE_DEADLINE_MS (15m) after delivery.
        const triageAnchor = parseMs(order.lastTriagedAt || order.updatedAt);
        const deadlineMs = parseMs(order.triageDeadlineAt)
          || (Number.isFinite(triageAnchor) ? triageAnchor + TRIAGE_DEADLINE_MS : NaN);
        if (Number.isFinite(deadlineMs) && nowMs - deadlineMs >= stallMs) {
          stalledHandbacks.push({
            roomId: order.roomId, workOrderId: order.workOrderId, status: LEAD_TRIAGE, lagMs: nowMs - deadlineMs,
          });
        }
      } else {
        const leaseMs = Number(order.triageWakeLeaseUntil || 0);
        const anchor = leaseMs > 0 ? leaseMs : parseMs(order.lastTriagedAt || order.updatedAt);
        if (Number.isFinite(anchor) && nowMs - anchor >= stallMs) {
          stalledHandbacks.push({
            roomId: order.roomId, workOrderId: order.workOrderId, status: LEAD_TRIAGE, lagMs: nowMs - anchor,
          });
        }
      }
    } else if (order.verificationStatus === LEAD_TRIAGE_INCOMPLETE && !hasHumanBoundary(order)) {
      // Only flag incomplete handbacks that still need a parent handback and are due for retry.
      if (needsLeadTriageHandback(order) && isLeadTriageHandbackRetryDue(order, nowMs)) {
        const anchor = Math.max(
          parseMs(order.triageParentHandbackLeaseUntil) || 0,
          parseMs(order.handoffRecovery?.nextRetryAt) || 0,
          parseMs(order.handoffRecovery?.reservedAt) || 0,
          parseMs(order.handoffRecovery?.lastFailedAt) || 0,
          parseMs(order.lastTriagedAt) || 0,
          parseMs(order.updatedAt) || 0,
        );
        if (anchor > 0 && nowMs - anchor >= stallMs) {
          stalledHandbacks.push({
            roomId: order.roomId, workOrderId: order.workOrderId, status: LEAD_TRIAGE_INCOMPLETE, lagMs: nowMs - anchor,
          });
        }
      }
    }
  }

  const { stalledVerifiedMerges, verifiedMergeChecks, scan } = await checkVerifiedMergeCandidates(verifiedMergeCandidates, {
    signal: readSignal, env, concurrency: thresholds.roomReadConcurrency, priorScan,
  });
  const hbOverride = evaluateExplicitHeartbeat('schedulerFollowup', planeHeartbeat, nowMs, expectedIntervalMs, stallMs);
  const lastSuccessAt = isoOrNull(latestSuccessMs);
  const reconciliationFailures = failedItems.concat([...(dependencyRepair?.noticeFailures?.values() || [])]);
  const patrol = projectPatrolEvidence([
    ['queued_blocked', stalledQueuedBlocked], ['followup_stalled', stalledFollowups],
    ['merge_reconciliation_stalled', stalledMergeReconciliations], ['verified_merge_stalled', stalledVerifiedMerges],
    ['handback_stalled', stalledHandbacks], ['scheduler_recovery_exhausted', reconciliationFailures],
  ], projectForItem);
  const summary = {
    ...base,
    [VERIFIED_MERGE_SCAN]: scan,
    lastSuccessAt,
    stalledQueuedBlocked: stalledQueuedBlocked.slice(0, MAX_EVIDENCE_ITEMS),
    dependencyRecoveries: dependencyRecoveries.slice(0, MAX_EVIDENCE_ITEMS),
    stalledFollowups: stalledFollowups.slice(0, MAX_EVIDENCE_ITEMS),
    stalledMergeReconciliations: stalledMergeReconciliations.slice(0, MAX_EVIDENCE_ITEMS),
    stalledVerifiedMerges: stalledVerifiedMerges.slice(0, MAX_EVIDENCE_ITEMS),
    verifiedMergeChecks,
    stalledHandbacks: stalledHandbacks.slice(0, MAX_EVIDENCE_ITEMS),
    failedItems: reconciliationFailures.slice(0, MAX_EVIDENCE_ITEMS),
  };

  const patrolDetails = scopedPatrolEvidence(patrol,
    ...(hbOverride?.[PATROL_EVIDENCE]?.globalCauses || []),
    scan.overflow && 'verified_merge_scan_overflow',
    verifiedMergeChecks.unavailable && 'verified_merge_reads_unavailable');
  if (hbOverride?.state === PLANE_STATES.UNREADABLE || hbOverride?.state === PLANE_STATES.FAILED) {
    return { ...summary, ...patrolDetails, state: hbOverride.state, reason: hbOverride.reason };
  }
  if (reconciliationFailures.length > 0) {
    return {
      ...summary,
      ...patrolDetails,
      state: PLANE_STATES.FAILED,
      reason: `schedulerFollowup detected ${reconciliationFailures.length} exhausted recovery/reconciliation item(s).`,
    };
  }
  const totalStalled = stalledQueuedBlocked.length + stalledFollowups.length
    + stalledMergeReconciliations.length + stalledHandbacks.length + stalledVerifiedMerges.length;
  const deadDependencyCount = stalledQueuedBlocked.filter((item) => item.reason === 'queued_blocked_dead_prereq').length;
  if (totalStalled > 0 || scan.overflow || hbOverride?.state === PLANE_STATES.MISSED_TRIGGER) {
    return {
      ...summary,
      ...patrolDetails,
      state: PLANE_STATES.MISSED_TRIGGER,
      reason: stalledVerifiedMerges.length
        ? `schedulerFollowup has ${totalStalled} overdue item(s), including ${stalledVerifiedMerges.length} verified PR(s) last confirmed open without a merge owner after 15 minutes.`
        : scan.overflow ? 'Verified PR stall coverage exceeded the ledger budget; awaiting a complete clean GitHub check.'
          : totalStalled > 0
          ? `schedulerFollowup has ${totalStalled} overdue item(s) not advanced within SLA.`
            + (deadDependencyCount ? ` ${deadDependencyCount} have an unreachable prerequisite lineage.` : '')
          : hbOverride.reason,
      ...(stalledVerifiedMerges.length || scan.overflow ? { nextAction: 'inspect_verified_pr_merge_ownership' }
        : deadDependencyCount ? { nextAction: 'triage_queued_blocked_dead_prereq_batch' } : {}),
      lagMs: hbOverride?.lagMs ?? Math.max(
        0,
        ...stalledQueuedBlocked.map((i) => i.ageMs || 0),
        ...stalledFollowups.map((i) => i.lagMs || 0),
        ...stalledMergeReconciliations.map((i) => i.lagMs || 0),
        ...stalledVerifiedMerges.map((i) => i.lagMs),
        ...stalledHandbacks.map((i) => i.lagMs || 0),
      ),
    };
  }
  if (verifiedMergeChecks.unavailable > 0) {
    return {
      ...summary,
      ...patrolDetails,
      state: PLANE_STATES.UNREADABLE,
      reason: `GitHub PR state could not be confirmed for ${verifiedMergeChecks.unavailable} verified merge candidate(s).`,
      nextAction: 'inspect_verified_pr_read_access',
    };
  }

  return {
    ...summary,
    state: PLANE_STATES.HEALTHY,
    lagMs: 0,
    reason: 'All queued_blocked, follow-up, merge reconciliation and handback pipelines are progressing within SLA.',
  };
}

function evaluateVerificationPlane({ orders, readError, nowMs, anomalies, pausedPlanes, planeHeartbeat, thresholds, projectForItem }) {
  const expectedIntervalMs = thresholds.roomSweepIntervalMs;
  const stallMs = thresholds.verificationStallMs;
  const base = {
    plane: 'verification',
    expectedIntervalMs,
    maxLagMs: stallMs,
    lastSuccessAt: null,
    stalledPending: [],
    expiredLeases: [],
    stalledReworks: [],
    failedVerifiers: [],
    premergeConfigFallbacks: [],
    readError: null,
  };

  if (pausedPlanes.has('verification') || planeHeartbeat?.paused === true) {
    return {
      ...base,
      state: PLANE_STATES.PAUSED,
      lastSuccessAt: isoOrNull(parseMs(planeHeartbeat?.lastSuccessAt)),
      reason: redact(planeHeartbeat?.reason || 'verification control plane is explicitly paused.', 240),
    };
  }

  if (readError) {
    return {
      ...base,
      state: PLANE_STATES.UNREADABLE,
      readError: redact(readError, 240),
      reason: 'Unable to read work orders for verification plane inspection.',
      ...platformPatrolEvidence('work_orders_unreadable'),
    };
  }

  let latestSuccessMs = parseMs(planeHeartbeat?.lastSuccessAt) || 0;
  const noteSuccess = (value) => {
    const ms = parseMs(value);
    if (Number.isFinite(ms) && ms > latestSuccessMs) latestSuccessMs = ms;
  };

  const stalledPending = [];
  const expiredLeases = [];
  const stalledReworks = [];
  const failedVerifiers = [];
  const premergeConfigFallbacks = [];

  for (const order of orders) {
    if (!order || isInternalWorkOrder(order) || isSupersededOrClosedOrder(order)) continue;

    // This reason is negotiated only after every target has passed the host capability check.
    const dispatchAge = nowMs - parseMs(order.dequeuedAt || order.createdAt);
    if ((order.ownerKind === 'super_master' || order.dispatchedBySuperMasterSessionId)
      && !isReadOnlyWorkOrder(order) && order.targetHostIds?.length
      && order.verificationStrategy === VERIFICATION_STRATEGIES.LEGACY_DUAL
      && order.verificationFallbackReason === PREMERGE_REPO_UNCONFIGURED
      && dispatchAge >= 0 && dispatchAge <= thresholds.anomalyLookbackMs) {
      premergeConfigFallbacks.push({
        roomId: order.roomId, workOrderId: order.workOrderId, verificationFallbackReason: PREMERGE_REPO_UNCONFIGURED,
      });
    }

    if (order.verifiedAt) noteSuccess(order.verifiedAt);
    for (const h of order.verificationHistory || []) {
      if (h?.verdict) noteSuccess(h.at || h.reviewedAt || h.createdAt);
    }

    const activeExec = ['running', 'queued', 'queued_blocked', 'retrying'].includes(order.status)
      || (order.appends || []).some((a) => a && ['running', 'queued'].includes(a.status));

    // Pending verification not picked up on a finished order (skip queued_blocked orders waiting on dependencies).
    // Active serial verification keeps verificationStatus='pending_verification' with a 30m verificationSerial.deadlineAt.
    if (!activeExec && ['pending_delivery', 'pending_verification'].includes(order.verificationStatus)) {
      const serial = order.verificationStatus === 'pending_verification' ? order.verificationSerial : null;
      const serialDeadlineMs = serial && serial.deliveryKey === serialDeliveryParts(order).join(':')
        ? parseMs(serial.deadlineAt)
        : NaN;
      if (Number.isFinite(serialDeadlineMs)) {
        if (nowMs - serialDeadlineMs >= stallMs) {
          expiredLeases.push({
            roomId: order.roomId,
            workOrderId: order.workOrderId,
            verificationStatus: 'pending_verification_serial',
            lagMs: nowMs - serialDeadlineMs,
          });
        }
      } else {
        const anchor = parseMs(order.completedAt || order.updatedAt || order.createdAt);
        if (Number.isFinite(anchor) && nowMs - anchor >= stallMs) {
          stalledPending.push({
            roomId: order.roomId, workOrderId: order.workOrderId, verificationStatus: order.verificationStatus, lagMs: nowMs - anchor,
          });
        }
      }
    }

    // Preparing uses the 2m preparation lease (verificationLeaseUntil);
    // verifying uses the 30m verification deadline (verificationDeadlineAt), matching superMasterVerifier.js.
    if (order.verificationStatus === 'preparing') {
      const startedMs = parseMs(order.verificationStartedAt || order.verificationDispatchedAt || order.updatedAt);
      const prepLeaseMs = parseMs(order.verificationLeaseUntil)
        || (Number.isFinite(startedMs) ? startedMs + VERIFICATION_PREP_LEASE_MS : NaN);
      if (Number.isFinite(prepLeaseMs) && nowMs - prepLeaseMs >= stallMs) {
        expiredLeases.push({
          roomId: order.roomId, workOrderId: order.workOrderId, verificationStatus: 'preparing', lagMs: nowMs - prepLeaseMs,
        });
      }
    } else if (order.verificationStatus === 'verifying') {
      const startedMs = parseMs(order.verificationStartedAt || order.verificationDispatchedAt || order.updatedAt);
      const deadlineMs = parseMs(order.verificationDeadlineAt)
        || (Number.isFinite(startedMs) ? startedMs + thresholds.verificationDeadlineMs : NaN);
      if (Number.isFinite(deadlineMs) && nowMs - deadlineMs >= stallMs) {
        expiredLeases.push({
          roomId: order.roomId, workOrderId: order.workOrderId, verificationStatus: 'verifying', lagMs: nowMs - deadlineMs,
        });
      }
    }

    // Pending rework or escalation alert not flushed within SLA
    if (order.verificationReworkPending === true || (order.verificationAlertPending === true && order.verificationStatus === 'escalated')) {
      const anchor = parseMs(order.updatedAt || order.verificationCompletedAt);
      if (Number.isFinite(anchor) && nowMs - anchor >= stallMs) {
        stalledReworks.push({
          roomId: order.roomId,
          workOrderId: order.workOrderId,
          pending: order.verificationReworkPending ? 'rework_dispatch' : 'escalation_alert',
          lagMs: nowMs - anchor,
        });
      }
    }

    if (order.verificationStatus === 'failed' || order.verificationStatus === 'error') {
      failedVerifiers.push({
        roomId: order.roomId,
        workOrderId: order.workOrderId,
        reason: redact(order.verificationEvidence || order.error || 'Verification runtime failed', 160),
      });
    }
  }

  const recentVerifierAnomalies = (Array.isArray(anomalies) ? anomalies : [])
    .filter((a) => a && !String(a.source || '').startsWith('factory_metamonitor:')
      && /verifier|verification_runtime/i.test(String(a.source || ''))
      && a.severity === 'critical'
      && parseMs(a.lastSeenAt) >= nowMs - thresholds.anomalyLookbackMs);

  const hbOverride = evaluateExplicitHeartbeat('verification', planeHeartbeat, nowMs, expectedIntervalMs, stallMs);
  const patrol = projectPatrolEvidence([
    ['verification_pending', stalledPending], ['verification_lease_expired', expiredLeases],
    ['verification_rework_stalled', stalledReworks], ['verification_runtime_failed', failedVerifiers],
    ['verification_config_fallback', premergeConfigFallbacks],
  ], projectForItem);
  const summary = {
    ...base,
    lastSuccessAt: isoOrNull(latestSuccessMs),
    stalledPending: stalledPending.slice(0, MAX_EVIDENCE_ITEMS),
    expiredLeases: expiredLeases.slice(0, MAX_EVIDENCE_ITEMS),
    stalledReworks: stalledReworks.slice(0, MAX_EVIDENCE_ITEMS),
    failedVerifiers: failedVerifiers.slice(0, MAX_EVIDENCE_ITEMS),
    premergeConfigFallbacks: premergeConfigFallbacks.slice(0, MAX_EVIDENCE_ITEMS),
  };

  const patrolDetails = scopedPatrolEvidence(patrol,
    ...(hbOverride?.[PATROL_EVIDENCE]?.globalCauses || []),
    ...anomalyCauseIds('verifier_anomaly', recentVerifierAnomalies));
  if (hbOverride?.state === PLANE_STATES.UNREADABLE || hbOverride?.state === PLANE_STATES.FAILED) {
    return { ...summary, ...patrolDetails, state: hbOverride.state, reason: hbOverride.reason };
  }
  if (premergeConfigFallbacks.length || failedVerifiers.length || recentVerifierAnomalies.length) {
    const failures = failedVerifiers.length + recentVerifierAnomalies.length;
    const runtimeReason = failures ? `verification control plane recorded ${failures} verifier runtime failure(s).` : '';
    const configReason = premergeConfigFallbacks.length
      ? `${premergeConfigFallbacks.length} recent capable-host work order(s) fell back to legacy_dual: ${PREMERGE_REPO_UNCONFIGURED}.` : '';
    return {
      ...summary,
      ...patrolDetails,
      state: PLANE_STATES.FAILED,
      reason: [configReason, runtimeReason].filter(Boolean).join(' '),
      ...(configReason ? { nextAction: 'inspect_premerge_repo_configuration' } : {}),
    };
  }
  const totalStalled = stalledPending.length + expiredLeases.length + stalledReworks.length;
  if (totalStalled > 0 || hbOverride?.state === PLANE_STATES.MISSED_TRIGGER) {
    return {
      ...summary,
      ...patrolDetails,
      state: PLANE_STATES.MISSED_TRIGGER,
      reason: totalStalled > 0
        ? `verification control plane has ${totalStalled} stalled pending/verifying/rework item(s).`
        : hbOverride.reason,
      lagMs: hbOverride?.lagMs ?? Math.max(
        0,
        ...stalledPending.map((i) => i.lagMs || 0),
        ...expiredLeases.map((i) => i.lagMs || 0),
        ...stalledReworks.map((i) => i.lagMs || 0),
      ),
    };
  }

  return {
    ...summary,
    state: PLANE_STATES.HEALTHY,
    lagMs: 0,
    reason: 'Isolated verification and rework pipelines are operating within SLA.',
  };
}

function evaluateCadencePlane({
  sessions, members, readError, nowMs, pausedPlanes, planeHeartbeat, thresholds, cadencePollingPaused,
}) {
  const graceMs = thresholds.cadenceGraceMs;
  const base = {
    plane: 'cadence',
    expectedIntervalMs: DAY_MS,
    maxLagMs: graceMs,
    lastSuccessAt: null,
    tasks: [],
    readError: null,
  };

  if (cadencePollingPaused || pausedPlanes.has('cadence') || planeHeartbeat?.paused === true) {
    return {
      ...base,
      state: PLANE_STATES.PAUSED,
      lastSuccessAt: isoOrNull(parseMs(planeHeartbeat?.lastSuccessAt)),
      reason: cadencePollingPaused ? POLLING_PAUSE_REASON
        : redact(planeHeartbeat?.reason || 'cadence control plane is explicitly paused.', 240),
    };
  }

  if (readError) {
    return {
      ...base,
      state: PLANE_STATES.UNREADABLE,
      readError: redact(readError, 240),
      reason: 'Unable to read Super Master sessions for cadence inspection.',
      ...platformPatrolEvidence('cadence_sessions_unreadable'),
    };
  }

  const hbOverride = evaluateExplicitHeartbeat('cadence', planeHeartbeat, nowMs, DAY_MS, graceMs);
  if (hbOverride?.state === PLANE_STATES.UNREADABLE || hbOverride?.state === PLANE_STATES.FAILED) {
    const { state, lastSuccessAt, reason, [PATROL_EVIDENCE]: evidence } = hbOverride;
    return { ...base, state, lastSuccessAt, reason, [PATROL_EVIDENCE]: evidence };
  }

  const taskEvaluations = [];
  const cadenceCauses = hbOverride?.[PATROL_EVIDENCE]?.globalCauses.slice() || [];
  let latestSuccessMs = parseMs(planeHeartbeat?.lastSuccessAt) || 0;
  let ownerSessionCount = 0;

  for (const member of members) {
    const ownerSession = resolveAuthoritativeSuperMasterSession(sessions, member.memberId);
    if (!ownerSession) continue;
    ownerSessionCount += 1;
    const cadenceState = ownerSession.superMasterCadence || {};
    const actions = Object.values(cadenceState.actions || {});

    for (const def of CADENCE_TASKS) {
      const task = { enabled: true, ...(cadenceState.tasks?.[def.taskId] || {}) };
      const lastSuccessMs = parseMs(task.lastSuccessAt);
      if (Number.isFinite(lastSuccessMs) && lastSuccessMs > latestSuccessMs) latestSuccessMs = lastSuccessMs;
      const nextDueMs = Number.isFinite(lastSuccessMs) ? lastSuccessMs + def.intervalMs : NaN;
      const leaseUntilMs = parseMs(task.leaseUntil);
      const staleReservation = actions.some((record) => (
        record && !record.doneAt
        && (record.taskId || (record.finding?.defect === 'weekly_dreaming' ? 'weekly_dreaming' : 'daily_proactive')) === def.taskId
        && Number.isFinite(parseMs(record.leaseUntil))
        && nowMs - parseMs(record.leaseUntil) >= graceMs
      ));

      let state = PLANE_STATES.HEALTHY;
      let reason = 'Cadence task is within expected schedule.';
      let cause;
      let lagMs = 0;

      if (task.enabled === false) {
        state = PLANE_STATES.PAUSED;
        reason = `${def.taskId} switch is explicitly disabled.`;
      } else if (task.claimToken && Number.isFinite(leaseUntilMs)) {
        if (leaseUntilMs > nowMs) {
          state = PLANE_STATES.HEALTHY;
          reason = `${def.taskId} is actively executing under valid claim lease.`;
        } else if (nowMs - leaseUntilMs >= graceMs) {
          state = PLANE_STATES.FAILED;
          lagMs = nowMs - leaseUntilMs;
          reason = `${def.taskId} lease expired without completion.`;
          cause = 'claim_expired';
        } else {
          state = PLANE_STATES.HEALTHY;
          reason = `${def.taskId} claim lease recently ended within grace window.`;
        }
      } else if (staleReservation) {
        state = PLANE_STATES.FAILED;
        reason = `${def.taskId} has unresolved expired action reservation(s).`;
        cause = 'action_reservation_expired';
      } else if (Number.isFinite(nextDueMs)) {
        lagMs = Math.max(0, nowMs - nextDueMs);
        if (lagMs >= graceMs) {
          state = PLANE_STATES.MISSED_TRIGGER;
          reason = `${def.taskId} missed expected trigger window by ${Math.round(lagMs / 1000)}s.`;
          cause = 'trigger_missed';
        }
      } else {
        const createdMs = parseMs(ownerSession.createdAt);
        const ageMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : Infinity;
        if (ageMs >= graceMs) {
          state = PLANE_STATES.MISSED_TRIGGER;
          lagMs = Number.isFinite(ageMs) ? ageMs : null;
          reason = `${def.taskId} has never recorded a successful cadence receipt.`;
          cause = 'task_receipt_missing';
        }
      }

      if (cause) cadenceCauses.push(`${def.taskId}:${cause}:${hashId([member.memberId])}`);
      taskEvaluations.push({
        memberId: member.memberId,
        ownerSessionId: ownerSession.sessionId,
        taskId: def.taskId,
        intervalMs: def.intervalMs,
        enabled: task.enabled !== false,
        state,
        lastSuccessAt: isoOrNull(lastSuccessMs),
        nextDueAt: isoOrNull(nextDueMs),
        lagMs,
        reason,
      });
    }
  }

  if (ownerSessionCount === 0) {
    return {
      ...base,
      state: PLANE_STATES.MISSED_TRIGGER,
      lastSuccessAt: isoOrNull(latestSuccessMs),
      reason: 'No authoritative Super Master session exists to run cadence tasks.',
      ...platformPatrolEvidence('cadence_session_missing', ...cadenceCauses),
    };
  }

  const taskStates = taskEvaluations.map((t) => t.state);
  let planeState = pickWorstState(taskStates);
  if (hbOverride?.state === PLANE_STATES.MISSED_TRIGGER && planeState === PLANE_STATES.HEALTHY) {
    planeState = PLANE_STATES.MISSED_TRIGGER;
  }
  const worstTask = taskEvaluations.find((t) => t.state === planeState) || taskEvaluations[0];

  return {
    ...base,
    state: planeState,
    lastSuccessAt: isoOrNull(latestSuccessMs),
    lagMs: hbOverride?.lagMs ?? Math.max(0, ...taskEvaluations.map((t) => Number(t.lagMs) || 0)),
    tasks: taskEvaluations.slice(0, 12),
    ...platformPatrolEvidence(...cadenceCauses),
    reason: planeState === PLANE_STATES.HEALTHY
      ? 'All enabled daily_proactive and weekly_dreaming cadence tasks are on schedule.'
      : (worstTask?.reason || hbOverride?.reason || 'Cadence control plane is not healthy.'),
  };
}

function resolveIncompleteGoalAccountability(order, roomSession, nowMs) {
  const owner = String(
    order.ownerMemberId
    || order.followupHook?.ownerMemberId
    || roomSession?.memberId
    || order.createdBy?.memberId
    || order.dispatchedBySuperMasterSessionId
    || '',
  ).trim();

  const isL3Gated = hasPendingGoalApproval(order);
  const externalMerge = order.verificationStatus === 'merged_externally';
  const humanBoundary = hasHumanBoundary(order)
    || (externalMerge && (order.humanDecisions || []).some(({ status }) => status === 'pending'));

  let nextAction = '';
  let deadlineMs = NaN;

  if (isL3Gated) {
    nextAction = 'await_l3_human_approval';
    deadlineMs = parseMs(order.humanApprovalDeadlineAt || order.deadlineAt)
      || ((parseMs(order.updatedAt || order.createdAt) || nowMs) + DAY_MS);
  } else if (hasPendingMergeReceipt(order)) {
    nextAction = 'reconcile_merge_receipt';
    deadlineMs = parseMs(order.mergeState?.reconciliation?.deadlineAt || order.mergeState?.leaseUntil)
      || (nowMs + P0_FIRST_ACTION_SLA_MS);
  } else if (order.status === 'queued_blocked') {
    nextAction = 'promote_queued_blocked';
    deadlineMs = parseMs(order.deadlineAt) || ((parseMs(order.dependencyState?.checkedAt || order.updatedAt || order.createdAt) || nowMs) + P0_FIRST_ACTION_SLA_MS);
  } else if (order.verificationReworkPending === true) {
    nextAction = 'dispatch_bounded_rework';
    deadlineMs = parseMs(order.deadlineAt) || ((parseMs(order.updatedAt) || nowMs) + P0_FIRST_ACTION_SLA_MS);
  } else if (['pending_delivery', 'pending_verification'].includes(order.verificationStatus)) {
    const serial = order.verificationStatus === 'pending_verification' ? order.verificationSerial : null;
    const serialDeadlineMs = serial && serial.deliveryKey === serialDeliveryParts(order).join(':')
      ? parseMs(serial.deadlineAt)
      : NaN;
    nextAction = Number.isFinite(serialDeadlineMs) ? 'reconcile_verification_run' : 'dispatch_isolated_verification';
    deadlineMs = Number.isFinite(serialDeadlineMs)
      ? serialDeadlineMs
      : (parseMs(order.deadlineAt) || ((parseMs(order.updatedAt) || nowMs) + P0_FIRST_ACTION_SLA_MS));
  } else if (order.verificationStatus === 'preparing') {
    nextAction = 'reconcile_verification_run';
    deadlineMs = parseMs(order.verificationLeaseUntil || order.deadlineAt)
      || ((parseMs(order.verificationStartedAt || order.updatedAt) || nowMs) + VERIFICATION_PREP_LEASE_MS);
  } else if (order.verificationStatus === 'verifying') {
    nextAction = 'reconcile_verification_run';
    deadlineMs = parseMs(order.verificationDeadlineAt || order.deadlineAt)
      || ((parseMs(order.verificationStartedAt || order.updatedAt) || nowMs) + VERIFICATION_DEADLINE_MS);
  } else if (order.triageState === LEAD_TRIAGE || order.verificationStatus === LEAD_TRIAGE_INCOMPLETE) {
    nextAction = 'recover_triage_or_host_restart';
    deadlineMs = Number(order.triageWakeLeaseUntil || 0)
      || Number(order.triageParentHandbackLeaseUntil || 0)
      || parseMs(order.triageDeadlineAt || order.deadlineAt)
      || ((parseMs(order.lastTriagedAt || order.updatedAt) || nowMs) + TRIAGE_DEADLINE_MS);
  } else if (externalMerge && humanBoundary) {
    nextAction = 'await_human_boundary_decision';
    deadlineMs = parseMs(order.deadlineAt) || ((parseMs(order.updatedAt || order.createdAt) || nowMs) + DAY_MS);
  } else if (hasOpenFollowup(order)) {
    nextAction = 'wake_and_dispose_followup';
    deadlineMs = Number(order.followupHook.wakeLeaseUntil || 0)
      || ((Number(order.followupHook.wakeQueuedAtMs || 0) || parseMs(order.followupHook.updatedAt) || nowMs) + P0_FIRST_ACTION_SLA_MS);
  } else if (['running', 'queued', 'retrying'].includes(order.status) || (externalMerge && hasLiveWork(order))) {
    nextAction = 'reconcile_active_execution';
    deadlineMs = parseMs(order.deadlineAt) || ((parseMs(order.startedAt || order.updatedAt || order.createdAt) || nowMs) + 10 * 60_000);
  } else if (humanBoundary) {
    nextAction = 'await_human_boundary_decision';
    deadlineMs = parseMs(order.deadlineAt) || ((parseMs(order.updatedAt || order.createdAt) || nowMs) + DAY_MS);
  } else if (externalMerge) {
    nextAction = hasUnsettledGoalGate(order) ? 'inspect_goal_gate' : 'inspect_external_merge_receipt';
    deadlineMs = parseMs(order.deadlineAt) || nowMs + P0_FIRST_ACTION_SLA_MS;
  }

  // Explicitly respect missing ownership or missing bounded nextAction on malformed/orphaned blocked orders.
  const explicitlyUnowned = order.unownedBlocked === true || !owner;
  const effectiveOwner = explicitlyUnowned ? '' : owner;
  const effectiveNextAction = explicitlyUnowned ? '' : nextAction;
  const deadlineAt = (explicitlyUnowned || !effectiveNextAction) ? null : isoOrNull(deadlineMs);
  const covered = Boolean(effectiveOwner && deadlineAt && effectiveNextAction);
  const blocked = order.status === 'blocked' || order.status === 'queued_blocked'
    || order.verificationStatus === 'escalated' || isL3Gated || humanBoundary;

  return {
    roomId: order.roomId,
    workOrderId: order.workOrderId,
    status: order.status || 'unknown',
    verificationStatus: order.verificationStatus || '',
    owner: effectiveOwner || null,
    deadlineAt,
    nextAction: effectiveNextAction || null,
    isL3Gated,
    blocked,
    covered,
  };
}

function buildAlertsSnapshot(planes, existingAlerts, ownerInfo, nowMs, thresholds) {
  const nowIso = new Date(nowMs).toISOString();
  const prevActive = new Map();
  for (const item of Array.isArray(existingAlerts?.active) ? existingAlerts.active : []) {
    if (item && CONTROL_PLANES.includes(item.plane)) prevActive.set(item.plane, item);
  }
  const resolved = Array.isArray(existingAlerts?.resolved) ? [...existingAlerts.resolved] : [];
  const active = [];
  const openedAlerts = [];
  let deduplicatedCount = 0;

  for (const planeId of CONTROL_PLANES) {
    const planeReport = planes[planeId];
    const prior = prevActive.get(planeId) || null;
    if (!planeReport || planeReport.state === PLANE_STATES.HEALTHY) {
      if (prior) {
        resolved.unshift({
          ...prior,
          status: 'resolved',
          resolvedAt: nowIso,
        });
      }
      continue;
    }

    const dedupeKey = `plane:${planeId}:${planeReport.state}`;
    const isPaused = planeReport.state === PLANE_STATES.PAUSED;
    const severity = isPaused ? 'P2' : 'P0';
    const nextAction = planeReport.nextAction || BOUNDED_NEXT_ACTIONS[planeId]?.[planeReport.state] || 'inspect_control_plane_readonly';

    const { projectId, causes, hasGlobalCause, ...priorFields } = prior || {};
    const patrol = {
      ...(planeReport.projectId ? { projectId: planeReport.projectId } : {}),
      ...(planeReport.causes?.length ? { causes: planeReport.causes } : {}),
      ...(planeReport.hasGlobalCause === true ? { hasGlobalCause: true } : {}),
    };
    if (prior && prior.dedupeKey === dedupeKey && prior.status === 'open') {
      deduplicatedCount += 1;
      active.push({
        ...priorFields,
        ...patrol,
        lastSeenAt: nowIso,
        occurrences: Number(prior.occurrences || 1) + 1,
        nextAction,
        reason: redact(planeReport.reason || prior.reason, 240),
        lagMs: planeReport.lagMs ?? prior.lagMs ?? null,
      });
      continue;
    }

    if (prior) {
      resolved.unshift({
        ...prior,
        status: 'superseded',
        resolvedAt: nowIso,
      });
    }

    const deadlineAt = isPaused
      ? new Date(nowMs + thresholds.pausedReviewWindowMs).toISOString()
      : new Date(nowMs + P0_FIRST_ACTION_SLA_MS).toISOString();
    const alert = {
      ...patrol,
      alertId: `fm_${hashId([planeId, planeReport.state, nowIso])}`,
      dedupeKey,
      plane: planeId,
      state: planeReport.state,
      severity,
      status: 'open',
      owner: ownerInfo.owner,
      ownerSessionId: ownerInfo.ownerSessionId,
      deadlineAt,
      nextAction,
      autoActionSuppressed: isPaused || planeReport.state === PLANE_STATES.UNREADABLE,
      readOnly: true,
      publishTriggered: false,
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      firstActionRecordedAt: nowIso,
      occurrences: 1,
      reason: redact(planeReport.reason || `${planeId} reported ${planeReport.state}`, 240),
      lagMs: planeReport.lagMs ?? null,
    };
    active.push(alert);
    openedAlerts.push(alert);
  }

  return {
    active,
    resolved: resolved.slice(0, MAX_RESOLVED_ALERTS),
    openedAlerts,
    deduplicatedCount,
  };
}

async function mapWithConcurrency(items, concurrency, mapper) {
  if (!items.length) return [];
  const limit = Math.max(1, Math.min(Number(concurrency) || 6, items.length));
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      results[idx] = await mapper(items[idx], idx);
    }
  }));
  return results;
}

/**
 * Pure read-only evaluation of the control planes from independent read paths.
 * Guarantees: zero store writes, zero model calls, zero publish/merge/dispatch side effects.
 */
async function evaluateFactoryHealth(options = {}) {
  return evaluateFactorySnapshot(options);
}

async function evaluateFactorySnapshot({
  store,
  members = null,
  nowMs = Date.now(),
  env = process.env,
  pausedPlanes = null,
  planeHeartbeats = null,
  cadencePollingPaused = false,
  thresholds: thresholdOverrides = null,
  existingState = null,
  observeFleet = false,
}, dependencyRepair = null) {
  if (!Number.isFinite(nowMs)) throw new Error('nowMs must be finite.');
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(thresholdOverrides || {}) };
  const resolvedMembers = Array.isArray(members) && members.length > 0 ? members : loadMembers(env);
  const owners = resolvedMembers.filter((member) => member.role === 'owner');
  const fleetRead = readFleetHealth({ store, nowMs, env, owner: owners.length === 1 ? owners[0] : null, observe: observeFleet });
  const readSignal = roomSweepSignal(AbortSignal.timeout(Math.max(1_000, Number(thresholds.readTimeoutMs) || 8_000)));

  const controlSlot = await readControlSlot(store);
  const pausedSet = parsePausedPlanes(
    [...(pausedPlanes || []), ...(controlSlot?.pausedPlanes || [])],
    env,
  );
  const mergedHeartbeats = {
    ...(controlSlot?.planeHeartbeats || {}),
    ...(planeHeartbeats || {}),
  };

  let persistedState = existingState;
  let stateReadError = null;
  if (!persistedState && store && typeof store.getProtocolProbe === 'function') {
    try {
      persistedState = (await readPersistedStateSlot(store))?.value || null;
    } catch (error) {
      stateReadError = redact(error?.message || String(error), 240);
    }
  }

  // Independent read-only snapshot of sessions, work orders, hosts, and anomalies.
  let sessions = [];
  let sessionsReadError = null;
  let orders = [];
  let ordersReadError = null;
  const ordersByRoom = new Map();
  const sessionById = new Map();
  const projectByRoom = new Map();
  const projectByOrder = new Map();
  let anomalies = [];

  try {
    if (!store || typeof store.listSessionsForMember !== 'function') {
      throw new Error('Store does not expose listSessionsForMember.');
    }
    sessions = await store.listSessionsForMember('', true, { abortSignal: readSignal });
    for (const s of sessions) {
      if (s?.sessionId) sessionById.set(s.sessionId, s);
    }
  } catch (error) {
    sessionsReadError = redact(error?.message || String(error), 240);
    ordersReadError = sessionsReadError;
  }

  if (!sessionsReadError) {
    try {
      if (owners.length === 1) {
        const projects = await store.listProjects(owners[0].memberId, { abortSignal: readSignal, readOnly: true });
        // Archived Projects retain attribution; only the wake router decides whether to notify a Lead.
        const projectsById = new Map(projects.map((project) => [project.projectId, project]));
        for (const session of sessions) {
          const project = projectsById.get(session.projectId);
          if (project && isReadableProjectPhase(project, session)) projectByRoom.set(session.sessionId, project);
        }
      }
    } catch (error) {
      console.warn('[factory-metamonitor] Project scopes unavailable; preserving global alert routing.', error.name);
    }
    try {
      if (typeof store.listWorkOrders !== 'function') {
        throw new Error('Store does not expose listWorkOrders.');
      }
      const ownerRooms = sessions.filter((s) => isOperationalWorkOrderOwner(s)
        && (!s.archivedAt || (projectByRoom.has(s.sessionId) && !projectByRoom.get(s.sessionId).archived))
        && (s.sessionRole !== PROJECT_COORDINATOR_ROLE || owners.some((owner) => canMemberAccessSession(owner, s))));
      const lists = await mapWithConcurrency(ownerRooms, thresholds.roomReadConcurrency, async (room) => ({
        roomId: room.sessionId,
        list: await store.listWorkOrders(room.sessionId, 200, { includeAll: true, abortSignal: readSignal }),
      }));
      for (const { roomId, list } of lists) {
        const normalized = (Array.isArray(list) ? list : []).map((wo) => ({ ...wo, roomId: wo.roomId || roomId }));
        ordersByRoom.set(roomId, normalized);
        for (const wo of normalized) {
          orders.push(wo);
          const project = projectByRoom.get(roomId);
          if (wo.roomId === roomId && projectOwnsOrder(project, wo, roomId)) {
            projectByOrder.set(`${roomId}/${wo.workOrderId}`, project.projectId);
          }
        }
      }
    } catch (error) {
      ordersReadError = redact(error?.message || String(error), 240);
    }
  }

  try {
    if (store && typeof store.listAnomalies === 'function') {
      anomalies = await store.listAnomalies();
    }
  } catch {
    anomalies = [];
  }

  const projectForItem = ({ roomId, workOrderId }) => workOrderId
    ? projectByOrder.get(`${roomId}/${workOrderId}`) : projectByRoom.get(roomId)?.projectId;
  const [roomBatchSweep, schedulerFollowup, fleetReport] = await Promise.all([
    evaluateRoomBatchSweepPlane({
      store, nowMs, anomalies, pausedPlanes: pausedSet, planeHeartbeat: mergedHeartbeats.roomBatchSweep, thresholds, projectForItem,
    }),
    evaluateSchedulerFollowupPlane({
      orders, ordersByRoom, readError: ordersReadError, nowMs, pausedPlanes: pausedSet,
      planeHeartbeat: mergedHeartbeats.schedulerFollowup, thresholds, readSignal, env,
      priorScan: persistedState?.verifiedMergeScan,
      store, sessionById, dependencyRepair, members: resolvedMembers, projectForItem,
    }),
    fleetRead,
  ]);
  const verification = evaluateVerificationPlane({
    orders, readError: ordersReadError, nowMs, anomalies, pausedPlanes: pausedSet, planeHeartbeat: mergedHeartbeats.verification, thresholds, projectForItem,
  });
  const cadence = evaluateCadencePlane({
    sessions, members: resolvedMembers, readError: sessionsReadError, nowMs, pausedPlanes: pausedSet, planeHeartbeat: mergedHeartbeats.cadence, thresholds,
    cadencePollingPaused,
  });

  const fleetState = pausedSet.has('fleetHealth') ? PLANE_STATES.PAUSED : fleetReport.state;
  const fleetHealth = {
    state: fleetState, metrics: fleetReport.metrics,
    lastSuccessAt: fleetReport.state === PLANE_STATES.UNREADABLE ? null : fleetReport.checkedAt,
    ...platformPatrolEvidence({
      failed: 'fleet_execution_capacity_unavailable',
      unreadable: 'fleet_telemetry_unreadable',
    }[fleetState]),
    reason: {
      failed: 'No enabled registered host has healthy online execution capacity for active repositories.',
      unreadable: 'Fleet telemetry could not be read from storage.',
      paused: 'Fleet Health is intentionally paused.',
    }[fleetState] || null,
  };
  const planes = { roomBatchSweep, schedulerFollowup, verification, cadence, fleetHealth };
  const overallStatus = pickWorstState([
    ...CONTROL_PLANES.map((id) => planes[id].state),
    ...(stateReadError ? [PLANE_STATES.UNREADABLE] : []),
  ]);
  const ownerInfo = resolveUniqueOwner(resolvedMembers, sessions);
  const alertsResult = buildAlertsSnapshot(planes, persistedState?.alerts, ownerInfo, nowMs, thresholds);

  // Incomplete-goal effective responsibility coverage audit.
  const incompleteItems = [];
  if (!ordersReadError) {
    for (const order of orders) {
      if (!order || isInternalWorkOrder(order) || isOrderGoalCompleted(order)) continue;
      incompleteItems.push(resolveIncompleteGoalAccountability(order, sessionById.get(order.roomId), nowMs));
    }
  }
  const coveredCount = incompleteItems.filter((item) => item.covered).length;
  const unownedBlockedCount = incompleteItems.filter((item) => item.blocked && !item.covered).length;
  const l3GatedCount = incompleteItems.filter((item) => item.isL3Gated).length;
  const coveragePct = ordersReadError
    ? null
    : (incompleteItems.length === 0 ? 100 : Math.round((coveredCount / incompleteItems.length) * 10000) / 100);

  return {
    ok: overallStatus === PLANE_STATES.HEALTHY,
    overallStatus,
    checkedAt: new Date(nowMs).toISOString(),
    readOnly: !dependencyRepair?.businessWrites,
    modelCalls: 0,
    sideEffectsDispatched: dependencyRepair?.wakesEnqueued ?? 0,
    publishTriggered: false,
    owner: ownerInfo.owner,
    ownerSessionId: ownerInfo.ownerSessionId,
    planes,
    [FLEET_HEALTH_REPORT]: fleetReport,
    alerts: alertsResult.active,
    resolvedAlerts: alertsResult.resolved,
    openedAlerts: alertsResult.openedAlerts,
    deduplicatedAlerts: alertsResult.deduplicatedCount,
    incompleteGoals: {
      readable: !ordersReadError,
      covered: coveredCount,
      total: incompleteItems.length,
      coveragePct,
      unownedBlockedCount,
      l3GatedCount,
      items: incompleteItems.slice(0, 32),
    },
    sla: {
      p0DetectionSlaMs: P0_DETECTION_SLA_MS,
      p0FirstActionSlaMs: P0_FIRST_ACTION_SLA_MS,
      metamonitorIntervalMs: persistedState?.intervalMs || METAMONITOR_INTERVAL_MS,
      activeP0Count: alertsResult.active.filter((a) => a.severity === 'P0').length,
      activePausedCount: alertsResult.active.filter((a) => a.state === PLANE_STATES.PAUSED).length,
    },
    heartbeat: persistedState ? {
      lastCheckedAt: persistedState.lastCheckedAt || null,
      checkCount: Number(persistedState.checkCount || 0),
      persistedOverallStatus: persistedState.overallStatus || null,
    } : null,
    ...(stateReadError ? { stateReadError } : {}),
  };
}

function compactStateForStorage(snapshot, priorState, intervalMs) {
  const compactAlert = (alert) => ({
    alertId: alert.alertId,
    dedupeKey: alert.dedupeKey,
    plane: alert.plane,
    state: alert.state,
    severity: alert.severity,
    status: alert.status,
    owner: alert.owner,
    ownerSessionId: alert.ownerSessionId || null,
    deadlineAt: alert.deadlineAt || null,
    nextAction: alert.nextAction,
    autoActionSuppressed: Boolean(alert.autoActionSuppressed),
    readOnly: true,
    publishTriggered: false,
    firstSeenAt: alert.firstSeenAt,
    lastSeenAt: alert.lastSeenAt,
    firstActionRecordedAt: alert.firstActionRecordedAt || alert.firstSeenAt,
    ...(alert.resolvedAt ? { resolvedAt: alert.resolvedAt } : {}),
    occurrences: Number(alert.occurrences || 1),
    reason: redact(alert.reason || '', 200),
    lagMs: alert.lagMs ?? null,
    ...(alert.status === 'open' && alert.projectId ? { projectId: alert.projectId } : {}),
    ...(alert.status === 'open' && alert.causes?.length ? { causes: alert.causes.slice(0, MAX_EVIDENCE_ITEMS) } : {}),
    ...(alert.hasGlobalCause === true ? { hasGlobalCause: true } : {}),
  });

  const payload = {
    version: 1,
    lastCheckedAt: snapshot.checkedAt,
    intervalMs: intervalMs || priorState?.intervalMs || METAMONITOR_INTERVAL_MS,
    checkCount: Number(priorState?.checkCount || 0) + 1,
    overallStatus: snapshot.overallStatus,
    ok: snapshot.ok,
    owner: snapshot.owner,
    verifiedMergeScan: snapshot.planes.schedulerFollowup[VERIFIED_MERGE_SCAN] || priorState?.verifiedMergeScan,
    planeStates: Object.fromEntries(CONTROL_PLANES.map((id) => [id, {
      state: snapshot.planes[id].state,
      lastSuccessAt: snapshot.planes[id].lastSuccessAt,
      lagMs: snapshot.planes[id].lagMs ?? null,
    }])),
    alerts: {
      active: snapshot.alerts.map(compactAlert),
      resolved: snapshot.resolvedAlerts.slice(0, MAX_RESOLVED_ALERTS).map(compactAlert),
    },
  };

  while (Buffer.byteLength(JSON.stringify(payload)) > MAX_STATE_BYTES && payload.alerts.resolved.length > 0) {
    payload.alerts.resolved.pop();
  }
  if (Buffer.byteLength(JSON.stringify(payload)) > MAX_STATE_BYTES) {
    throw new Error('Factory metamonitor state exceeds bounded 24000-byte storage budget.');
  }
  return payload;
}

/**
 * Persists alerts and bounded dependency repairs, including owner wakes but not execution work.
 */
async function runFactoryMetamonitor({
  store,
  members = null,
  nowMs = Date.now(),
  env = process.env,
  pausedPlanes = null,
  planeHeartbeats = null,
  cadencePollingPaused = false,
  thresholds = null,
  persist = true,
  recordAnomalies = true,
  intervalMs,
  observeFleet = false,
} = {}) {
  const options = { store, members, nowMs, env, pausedPlanes, planeHeartbeats, thresholds, cadencePollingPaused };
  if (!persist) return evaluateFactoryHealth(options);

  let savedSnapshot = null;
  let persisted = false;
  let persistError = null;
  const dependencyRepair = { remaining: MAX_DEPENDENCY_RECOVERIES, noticesRemaining: MAX_DEPENDENCY_RECOVERIES,
    businessWrites: false, wakesEnqueued: 0, noticeFailures: new Map(),
    recoveries: [], prReads: new Map() };

  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
    let slot = null;
    try {
      slot = await readPersistedStateSlot(store);
    } catch (error) {
      persistError = redact(error?.message || String(error), 240);
      savedSnapshot = await evaluateFactorySnapshot(options, { ...dependencyRepair, remaining: 0, noticesRemaining: 0 });
      break;
    }

    const snapshot = await evaluateFactorySnapshot({
      ...options, existingState: slot?.value || null, observeFleet,
    }, dependencyRepair);
    roomSweepSignal()?.throwIfAborted();
    const nextState = compactStateForStorage(snapshot, slot?.value || null, intervalMs);
    try {
      const ok = await store.saveProtocolProbe(METAMONITOR_STATE_KEY, slot?.etag, nextState);
      if (ok) {
        persisted = true;
        savedSnapshot = {
          ...snapshot,
          sla: { ...snapshot.sla, metamonitorIntervalMs: nextState.intervalMs },
          heartbeat: {
            lastCheckedAt: nextState.lastCheckedAt,
            checkCount: nextState.checkCount,
            persistedOverallStatus: nextState.overallStatus,
          },
        };
        break;
      }
    } catch (error) {
      persistError = redact(error?.message || String(error), 240);
      savedSnapshot = snapshot;
      break;
    }
  }

  if (!savedSnapshot) {
    savedSnapshot = await evaluateFactorySnapshot(options, { ...dependencyRepair, remaining: 0, noticesRemaining: 0 });
    persistError ||= 'Concurrent metamonitor state update exceeded CAS retries.';
  }

  // Emit deduplicated silent_degradation telemetry ONLY when a P0 alert first opens.
  if (persisted && recordAnomalies && typeof store?.recordAnomaly === 'function') {
    for (const alert of savedSnapshot.openedAlerts || []) {
      if (alert.severity !== 'P0') continue;
      await recordAnomaly(store, {
        category: 'silent_degradation',
        severity: 'critical',
        source: `factory_metamonitor:${alert.plane}`,
        memberId: alert.owner,
        message: `Factory control plane ${alert.plane} reported ${alert.state}`,
        sample: {
          alertId: alert.alertId,
          plane: alert.plane,
          state: alert.state,
          owner: alert.owner,
          ownerSessionId: alert.ownerSessionId || null,
          deadlineAt: alert.deadlineAt,
          nextAction: alert.nextAction,
          reason: alert.reason,
        },
      });
    }
  }

  return {
    ...savedSnapshot,
    persisted,
    ...(persistError ? { persistError } : {}),
  };
}

/**
 * Independent liveness check of the metamonitor itself from persisted heartbeat.
 */
async function readFactoryMetamonitorHeartbeat({ store, nowMs = Date.now(), env = process.env } = {}) {
  try {
    const slot = await readPersistedStateSlot(store);
    const state = slot?.value?.lastCheckedAt ? slot.value : null;
    const lastMs = parseMs(state?.lastCheckedAt);
    const ageMs = Number.isFinite(lastMs) ? Math.max(0, nowMs - lastMs) : Infinity;
    const expectedIntervalMs = state?.intervalMs || METAMONITOR_INTERVAL_MS;
    const staleThresholdMs = Math.max(METAMONITOR_STALE_MS, expectedIntervalMs + METAMONITOR_INTERVAL_MS);
    const stale = !Number.isFinite(lastMs) || ageMs > staleThresholdMs;
    const paused = !isPollingMonitoringEnabled(env);
    const metamonitorStatus = paused ? PLANE_STATES.PAUSED : stale ? PLANE_STATES.MISSED_TRIGGER : PLANE_STATES.HEALTHY;
    let planeStates = state?.planeStates || null;
    let alerts = Array.isArray(state?.alerts?.active) ? state.alerts.active : [];
    let overallStatus = stale ? PLANE_STATES.MISSED_TRIGGER : (state?.overallStatus || PLANE_STATES.UNREADABLE);
    if (paused) {
      const historicalCadenceState = planeStates?.cadence?.state ?? alerts.find((alert) => alert?.plane === 'cadence')?.state;
      if (planeStates) {
        planeStates = {
          ...planeStates,
          cadence: { ...planeStates.cadence, state: PLANE_STATES.PAUSED, lagMs: null, reason: POLLING_PAUSE_REASON },
        };
      }
      alerts = alerts.filter((alert) => alert?.plane !== 'cadence' || alert.state === PLANE_STATES.PAUSED);
      // Staleness describes the snapshot, not an outage in a disabled scheduler.
      overallStatus = pickWorstState([
        PLANE_STATES.PAUSED,
        state?.overallStatus === historicalCadenceState ? null : state?.overallStatus,
        ...CONTROL_PLANES.map((id) => planeStates?.[id]?.state),
        ...alerts.map((alert) => alert?.state),
      ]);
    }
    return {
      ok: metamonitorStatus === PLANE_STATES.HEALTHY && overallStatus === PLANE_STATES.HEALTHY,
      metamonitorStatus,
      ...(paused ? { reason: POLLING_PAUSE_REASON } : {}),
      stale,
      lastCheckedAt: state?.lastCheckedAt || null,
      ageMs: Number.isFinite(ageMs) ? ageMs : null,
      expectedIntervalMs,
      staleThresholdMs,
      checkCount: Number(state?.checkCount || 0),
      overallStatus,
      planeStates,
      activeAlertCount: alerts.length,
      alerts,
    };
  } catch (error) {
    return {
      ok: false,
      metamonitorStatus: PLANE_STATES.UNREADABLE,
      stale: true,
      lastCheckedAt: null,
      ageMs: null,
      expectedIntervalMs: METAMONITOR_INTERVAL_MS,
      staleThresholdMs: METAMONITOR_STALE_MS,
      checkCount: 0,
      overallStatus: PLANE_STATES.UNREADABLE,
      planeStates: null,
      activeAlertCount: 0,
      alerts: [],
      readError: redact(error?.message || String(error), 240),
    };
  }
}

module.exports = {
  buildFactoryPatrolFinding,
  FLEET_HEALTH_REPORT,
  PATROL_EVIDENCE,
  CONTROL_PLANES,
  PLANE_STATES,
  METAMONITOR_STATE_KEY,
  METAMONITOR_CONTROL_KEY,
  P0_DETECTION_SLA_MS,
  P0_FIRST_ACTION_SLA_MS,
  METAMONITOR_INTERVAL_MS,
  METAMONITOR_STALE_MS,
  DEFAULT_THRESHOLDS,
  BOUNDED_NEXT_ACTIONS,
  evaluateFactoryHealth,
  runFactoryMetamonitor,
  readFactoryMetamonitorHeartbeat,
  readRoomBatchSweepSnapshot,
};
