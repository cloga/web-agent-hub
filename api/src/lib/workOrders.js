'use strict';

const crypto = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const { configuredPremergeRepos, normalizeRepo } = require('./githubAuth');
const { isActiveWorkOrder, needsHumanDecision, TERMINAL_STATUSES, normalizeReleaseStatus } = require('./workOrderInbox');
const { deliveryAppends } = require('./workOrderMergeState');
const { summarizeFollowupHook } = require('./workOrderFollowup');
const { isWithinSuperMasterToolBudget } = require('./superMasterToolBudget');
const { buildHandoverInjectionBlock, escapeHandoverTags } = require('./workOrderHandover');
const { sameOrder } = require('./workOrderContinuation');
const { gitProvider, workOrderGitProvider } = require('./workOrderGitProvider');
const {
  MAX_WORK_ORDER_PROMPT_CHARS,
  MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS,
  MAX_WORK_ORDER_APPEND_CHARS,
  MAX_ACCEPTANCE_CRITERIA,
  MAX_ACCEPTANCE_CRITERION_CHARS,
} = require('./workOrderLimits');

const DEFAULT_WORK_ORDER_OFFLINE_GRACE_MS = 5 * 60 * 1000;
const MIN_WORK_ORDER_OFFLINE_GRACE_MS = 30 * 1000;
const MAX_WORK_ORDER_OFFLINE_GRACE_MS = 24 * 60 * 60 * 1000;
const AUTO_DEDUP_WINDOW_MS = 60 * 1000;
const WORK_ORDER_DISPATCH_HEADER = '[群聊派单执行指令]';
const SUPER_MASTER_DISPATCH_HEADER = '[Super Master 直派执行指令]';

function isWorkOrderDispatchMessage(content) {
  if (typeof content !== 'string') return false;
  return content.startsWith(`${WORK_ORDER_DISPATCH_HEADER}\n`)
    || content.startsWith(`${SUPER_MASTER_DISPATCH_HEADER}\n`);
}
const VERIFICATION_STRATEGIES = Object.freeze({
  LEGACY_DUAL: 'legacy_dual',
  HUB_UNIFIED_PREMERGE: 'hub_unified_premerge',
});
const UNIFIED_PREMERGE_CONTRACT_VERSION = 1;
const PREMERGE_REPO_UNCONFIGURED = 'premerge_repo_unconfigured';

function isHostUnifiedPremergeCapable(host, { minVersion = UNIFIED_PREMERGE_CONTRACT_VERSION } = {}) {
  if (!host || typeof host !== 'object') return false;
  const cp = host.controlPlane && typeof host.controlPlane === 'object' ? host.controlPlane : null;
  const cap = host.capabilities && typeof host.capabilities === 'object' ? host.capabilities : null;
  const enabled = cp?.unifiedPremerge === true || cap?.unifiedPremerge === true;
  if (!enabled) return false;
  const version = Number(cp?.unifiedPremergeContractVersion ?? cap?.unifiedPremergeContractVersion ?? 0);
  return Number.isSafeInteger(version) && version >= minVersion;
}

function explainVerificationStrategy({
  isSuperMasterWorkOrder = false,
  taskType = '',
  executionMode = 'hitl',
  deliveryContract = null,
  projectRepo = '',
  targetHosts = [],
  parallelVerification = true,
  env = process.env,
} = {}) {
  const legacy = (verificationFallbackReason) => ({
    verificationStrategy: VERIFICATION_STRATEGIES.LEGACY_DUAL, verificationFallbackReason,
  });
  if (!isSuperMasterWorkOrder) return legacy(null);
  if (isReadOnlyWorkOrder({ taskType }, executionMode)) return legacy('readonly_order');
  if (deliveryContract) return legacy('deterministic_delivery');
  // ADO uses the JSON receipt, not the GitHub-only worker tool; review is never worker-owned.
  if (gitProvider(projectRepo).provider === 'ado') {
    return { verificationStrategy: VERIFICATION_STRATEGIES.HUB_UNIFIED_PREMERGE, verificationFallbackReason: null };
  }
  if (!parallelVerification) return legacy('parallel_verification_disabled');
  if (!Array.isArray(targetHosts) || targetHosts.length === 0) return legacy('no_target_hosts');
  if (!targetHosts.every((host) => isHostUnifiedPremergeCapable(host))) return legacy('host_legacy');
  const repo = normalizeRepo(projectRepo);
  if (!repo) return legacy('repo_out_of_scope');
  const repos = configuredPremergeRepos(env);
  if (repos.size === 0) return legacy(PREMERGE_REPO_UNCONFIGURED);
  if (!repos.has(repo)) return legacy('repo_out_of_scope');
  return { verificationStrategy: VERIFICATION_STRATEGIES.HUB_UNIFIED_PREMERGE, verificationFallbackReason: null };
}

function negotiateVerificationStrategy(options) {
  return explainVerificationStrategy(options).verificationStrategy;
}

const HIGH_RISK_ACTION_PATTERNS = [
  { id: 'force_push', regex: /\bgit\s+push\b[^\n]*(?:--force\b|--force-with-lease\b|-f\b)/i },
  { id: 'destructive_rm', regex: /\brm\s+-[a-z]*r[a-z]*f\b|\brm\s+-[a-z]*f[a-z]*r\b/i },
  { id: 'drop_table', regex: /\bdrop\s+(?:table|database)\b/i },
  { id: 'reset_hard', regex: /\bgit\s+reset\s+--hard\b/i },
];

const WORK_ORDER_NODE_STATUSES = Object.freeze({
  RUNNING: 'running',
  COMPLETED: 'completed',
  BLOCKED: 'blocked',
  OFFLINE: 'offline',
  TIMED_OUT: 'timed_out',
  FAILED: 'failed',
});

const WORK_ORDER_APPEND_STATUSES = Object.freeze({
  QUEUED: 'queued',
  RUNNING: 'running',
  COMPLETED: 'completed',
  BLOCKED: 'blocked',
  FAILED: 'failed',
});

const EXECUTION_MODE_RANK = Object.freeze({
  readonly: 0,
  hitl: 1,
  autopilot: 2,
});

function canonicalAcceptanceCriteria(criteria) {
  return (Array.isArray(criteria) ? criteria : [])
    .map((item) => String(item || '').trim().replace(/\s+/g, ' '))
    .filter(Boolean);
}

function retainsAcceptanceCriteria(original, continuation) {
  const retained = new Set(canonicalAcceptanceCriteria(continuation));
  return canonicalAcceptanceCriteria(original).every((criterion) => retained.has(criterion));
}

function isExecutionModeEscalation(requestedMode, baseMode) {
  const req = String(requestedMode || '').trim().toLowerCase();
  if (!req) return false;
  if (!(req in EXECUTION_MODE_RANK)) return false;
  const base = String(baseMode || 'hitl').trim().toLowerCase();
  const baseRank = (base in EXECUTION_MODE_RANK) ? EXECUTION_MODE_RANK[base] : EXECUTION_MODE_RANK.hitl;
  return EXECUTION_MODE_RANK[req] > baseRank;
}

const TERMINAL_NODE_STATUSES = new Set([
  WORK_ORDER_NODE_STATUSES.COMPLETED,
  WORK_ORDER_NODE_STATUSES.BLOCKED,
  WORK_ORDER_NODE_STATUSES.OFFLINE,
  WORK_ORDER_NODE_STATUSES.TIMED_OUT,
  WORK_ORDER_NODE_STATUSES.FAILED,
]);

const RETRYABLE_NODE_STATUSES = new Set([
  WORK_ORDER_NODE_STATUSES.BLOCKED,
  WORK_ORDER_NODE_STATUSES.OFFLINE,
  WORK_ORDER_NODE_STATUSES.TIMED_OUT,
  WORK_ORDER_NODE_STATUSES.FAILED,
]);

function resolveWorkOrderOfflineGraceMs(env = process.env) {
  const raw = Number(env && env.HUB_WORK_ORDER_OFFLINE_GRACE_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_WORK_ORDER_OFFLINE_GRACE_MS;
  return Math.max(MIN_WORK_ORDER_OFFLINE_GRACE_MS, Math.min(MAX_WORK_ORDER_OFFLINE_GRACE_MS, Math.floor(raw)));
}

function formatOfflineGraceDuration(ms) {
  const safeMs = Math.max(1000, Math.floor(Number(ms) || DEFAULT_WORK_ORDER_OFFLINE_GRACE_MS));
  if (safeMs % 60000 === 0) return `${safeMs / 60000} 分钟`;
  if (safeMs >= 60000) return `${Math.round(safeMs / 60000)} 分钟`;
  return `${Math.round(safeMs / 1000)} 秒`;
}

function deriveWorkOrderStatus(nodes = {}, targetHostIds = [], appends = []) {
  const ids = Array.isArray(targetHostIds) && targetHostIds.length ? targetHostIds : Object.keys(nodes);
  const list = ids.filter((id) => nodes[id]).map((id) => {
    const node = nodes[id];
    const append = latestDeliveryAppend(appends, (a) => a.targetHostId === id && a.execSessionId === node.execSessionId);
    return append && node.status !== WORK_ORDER_NODE_STATUSES.RUNNING ? { status: append.status } : node;
  });
  if (list.length === 0) return 'failed';
  const hasActiveAppend = Array.isArray(appends) && appends.some(
    (a) => a && (a.status === WORK_ORDER_APPEND_STATUSES.QUEUED || a.status === WORK_ORDER_APPEND_STATUSES.RUNNING),
  );
  if (hasActiveAppend || list.some((n) => n.status === WORK_ORDER_NODE_STATUSES.RUNNING)) return 'running';
  const completedCount = list.filter((n) => n.status === WORK_ORDER_NODE_STATUSES.COMPLETED).length;
  if (completedCount === list.length) return 'completed';
  if (completedCount > 0) return 'partial';
  if (list.every((n) => n.status === WORK_ORDER_NODE_STATUSES.BLOCKED)) return 'blocked';
  if (list.every((n) => n.status === WORK_ORDER_NODE_STATUSES.TIMED_OUT)) return 'timed_out';
  if (list.every((n) => n.status === WORK_ORDER_NODE_STATUSES.OFFLINE)) return 'offline';
  return 'failed';
}

function latestDeliveryAppend(appends, predicate = () => true) {
  return deliveryAppends(appends).findLast(predicate);
}

function pendingAppendEvidence(order) {
  const [acceptedBatch, acceptedCount] = String(order.acceptedDelivery?.deliveryKey || '').split(':').map(Number);
  return deliveryAppends(order.appends)
    .slice(acceptedBatch === Number(order.batchAttempt || 1) ? acceptedCount : 0)
    .map((append) => ({
      appendId: append.appendId, status: append.status,
      requirement: String(append.content || '').slice(0, MAX_WORK_ORDER_APPEND_CHARS),
      evidence: String(append.resultPreview || append.error || '').slice(0, 1600),
    }));
}

function summarizeWorkOrder(workOrder) {
  if (!workOrder || typeof workOrder !== 'object') return null;
  const nodes = workOrder.nodes && typeof workOrder.nodes === 'object' ? workOrder.nodes : {};
  const targetIds = Array.isArray(workOrder.targetHostIds) ? workOrder.targetHostIds : Object.keys(nodes);
  const appends = Array.isArray(workOrder.appends) ? workOrder.appends : [];
  const counts = {
    total: targetIds.length,
    running: 0,
    completed: 0,
    blocked: 0,
    failed: 0,
    offline: 0,
    timedOut: 0,
  };
  for (const hid of targetIds) {
    const n = nodes[hid];
    if (!n) continue;
    if (n.status === WORK_ORDER_NODE_STATUSES.RUNNING) counts.running += 1;
    else if (n.status === WORK_ORDER_NODE_STATUSES.COMPLETED) counts.completed += 1;
    else if (n.status === WORK_ORDER_NODE_STATUSES.BLOCKED) counts.blocked += 1;
    else if (n.status === WORK_ORDER_NODE_STATUSES.OFFLINE) counts.offline += 1;
    else if (n.status === WORK_ORDER_NODE_STATUSES.TIMED_OUT) counts.timedOut += 1;
    else counts.failed += 1;
  }
  const activeAppendCount = appends.filter(
    (a) => a && (a.status === WORK_ORDER_APPEND_STATUSES.QUEUED || a.status === WORK_ORDER_APPEND_STATUSES.RUNNING),
  ).length;
  const latestAppend = appends.length > 0 ? appends[appends.length - 1] : null;
  // An order can be retired before any execution node exists to derive a status from.
  const lifecycleStatus = workOrder.status === 'queued_blocked'
    || (TERMINAL_STATUSES.has(workOrder.status) && Object.keys(nodes).length === 0);
  return {
    workOrderId: workOrder.workOrderId,
    roomId: workOrder.roomId,
    ...(workOrder.projectId ? { projectId: workOrder.projectId } : {}),
    title: workOrder.title || '派单任务',
    status: lifecycleStatus ? workOrder.status : deriveWorkOrderStatus(nodes, targetIds, appends),
    executionMode: (workOrder.configSnapshot && workOrder.configSnapshot.executionMode) || 'hitl',
    appendCount: appends.length,
    activeAppendCount,
    ...(latestAppend ? { latestAppendStatus: latestAppend.status } : {}),
    ...(workOrder.dispatchedBySuperMasterSessionId ? { dispatchedBySuperMasterSessionId: workOrder.dispatchedBySuperMasterSessionId } : {}),
    ...(Array.isArray(workOrder.acceptanceCriteria) && workOrder.acceptanceCriteria.length > 0 ? { acceptanceCriteria: workOrder.acceptanceCriteria } : {}),
    ...(workOrder.verificationStatus ? { verificationStatus: workOrder.verificationStatus } : {}),
    ...(Number.isFinite(Number(workOrder.verificationAttempts)) ? { verificationAttempts: Number(workOrder.verificationAttempts) } : {}),
    ...(workOrder.verificationStrategy ? { verificationStrategy: workOrder.verificationStrategy } : {}),
    ...(workOrder.verificationFallbackReason ? { verificationFallbackReason: workOrder.verificationFallbackReason } : {}),
    ...(workOrder.mergeState ? { mergeState: workOrder.mergeState } : {}),
    ...(workOrder.reviewMetrics ? { reviewMetrics: workOrder.reviewMetrics } : {}),
    ...(workOrder.releaseStatus ? { releaseStatus: normalizeReleaseStatus(workOrder) } : {}),
    ...(workOrder.followupHook ? { followup: summarizeFollowupHook(workOrder.followupHook) } : {}),
    ...(Array.isArray(workOrder.dependsOn) && workOrder.dependsOn.length > 0 ? { dependsOn: workOrder.dependsOn } : {}),
    ...(workOrder.conflictScope ? { conflictScope: workOrder.conflictScope } : {}),
    ...(Array.isArray(workOrder.conflictPaths) && workOrder.conflictPaths.length > 0 ? { conflictPaths: workOrder.conflictPaths } : {}),
    ...(workOrder.dependencyState ? { dependencyState: workOrder.dependencyState } : {}),
    ...counts,
  };
}

function appendResultOrdering(appends) {
  const turns = new Set(appends.map((append) => append.turnId).filter(Boolean));
  const completions = new Set(appends.map((append) => append.completedAt).filter(Boolean));
  return {
    turns,
    // Both append completion and append liveness reconciliation can overwrite this timestamp.
    overwroteNodeCompletion: (node) => completions.has(node.completedAt)
      || (node.status === WORK_ORDER_NODE_STATUSES.OFFLINE && turns.has(node.turnId)),
  };
}

function compactWorkOrderForStatus(wo, originalResultTimes = new Map()) {
  const { acceptanceCriteria, ...summary } = summarizeWorkOrder(wo);
  const appends = Array.isArray(wo.appends) ? wo.appends.filter(Boolean) : [];
  const nodeEntries = Object.entries(wo.nodes || {}).filter(([, node]) => node);
  const clip = (value) => String(value || '').slice(0, 240);
  const ref = ({ roomId, workOrderId }) => ({ roomId, workOrderId });
  const time = (entry) => entry.completedAt || entry.updatedAt || entry.startedAt || entry.createdAt || '';
  const { overwroteNodeCompletion } = appendResultOrdering(appends);
  const candidates = [
    ...appends.slice().reverse().map((entry) => ({ entry, resultAt: time(entry) })),
    ...nodeEntries.map(([id, entry]) => ({
      entry,
      resultAt: originalResultTimes.get(id)
        || (overwroteNodeCompletion(entry) ? (entry.startedAt || wo.createdAt || '') : time(entry)),
    })),
  ];
  const latest = (field, timestamp) => candidates.reduce((best, candidate) => (
    candidate.entry[field] && (!best || timestamp(candidate) > timestamp(best)) ? candidate : best
  ), null)?.entry[field];
  const executionMode = wo.executionMode || summary.executionMode;
  const status = wo.status || summary.status;
  const title = clip(summary.title);
  return {
    workOrderId: wo.workOrderId,
    roomId: wo.roomId,
    title,
    status,
    taskType: wo.taskType,
    executionMode,
    verificationStatus: wo.verificationStatus,
    verificationAttempts: summary.verificationAttempts,
    ...(wo.verificationStrategy ? { verificationStrategy: wo.verificationStrategy } : {}),
    ...(wo.verificationFallbackReason ? { verificationFallbackReason: wo.verificationFallbackReason } : {}),
    ...(wo.mergeState ? { mergeState: wo.mergeState } : {}),
    ...(wo.reviewMetrics ? { reviewMetrics: wo.reviewMetrics } : {}),
    ...(summary.releaseStatus ? { releaseStatus: summary.releaseStatus } : {}),
    headSha: wo.headSha,
    targetHostIds: Array.isArray(wo.targetHostIds) ? wo.targetHostIds : nodeEntries.map(([id]) => id),
    createdAt: wo.createdAt,
    updatedAt: wo.updatedAt,
    stoppedAt: wo.stoppedAt,
    pendingHumanApproval: wo.pendingHumanApproval === true,
    humanResolvedAt: wo.humanResolvedAt,
    ...(wo.continuationOf ? { continuationOf: ref(wo.continuationOf) } : {}),
    ...(wo.followupHook ? { followup: summarizeFollowupHook(wo.followupHook) } : {}),
    ...(wo.pivotRoot ? { pivotRoot: ref(wo.pivotRoot) } : {}),
    summary: { ...summary, title, status, executionMode, acceptanceCriteriaCount: acceptanceCriteria?.length || 0 },
    ...(needsHumanDecision(wo) ? { needsHumanDecision: true } : {}),
    appendCount: summary.appendCount,
    activeAppendCount: summary.activeAppendCount,
    latestAppendStatus: summary.latestAppendStatus,
    latestResultPreview: clip(latest('resultPreview', ({ resultAt }) => resultAt)),
    latestError: clip(latest('error', ({ entry }) => time(entry))),
    nodes: Object.fromEntries(nodeEntries.map(([id, node]) => [id, {
      hostId: node.hostId || id,
      displayName: clip(node.displayName),
      status: node.status,
      execSessionId: node.execSessionId,
      startedAt: node.startedAt,
      completedAt: node.completedAt,
      error: clip(node.error),
    }])),
  };
}

async function compactStoredWorkOrderForStatus(store, wo) {
  const nodes = Object.entries(wo.nodes || {}).filter(([, node]) => node?.resultPreview);
  const appends = Array.isArray(wo.appends) ? wo.appends.filter(Boolean) : [];
  if (!nodes.length || typeof store.listMessagePage !== 'function'
    || (nodes.length === 1 && !appends.some((append) => append.resultPreview))) return compactWorkOrderForStatus(wo);
  const { turns, overwroteNodeCompletion } = appendResultOrdering(appends);
  const originalResultTimes = new Map();
  for (const [id, node] of nodes) {
    if (!node.execSessionId || !overwroteNodeCompletion(node)) continue;
    const resultAt = await findOriginalNodeResultTime(store, node, turns);
    if (resultAt) originalResultTimes.set(id, resultAt);
  }
  return compactWorkOrderForStatus(wo, originalResultTimes);
}

async function compactWorkOrderStatusList(store, page, totalCount) {
  const clip = (value, limit) => Array.from(String(value || '').replace(/\s+/g, ' ').trim()).slice(0, limit).join('');
  const workOrders = await Promise.all(page.map(async (wo) => {
    const { summary, nodes, followup, mergeState, ...order } = await compactStoredWorkOrderForStatus(store, wo);
    const pr = wo.verificationPrecheck?.prReady || mergeState || wo.deliveryEvidence || wo;
    return {
      ...order,
      title: clip(order.title, 80),
      acceptanceCriteriaCount: summary.acceptanceCriteriaCount,
      headSha: order.headSha || pr.headSha,
      prNumber: pr.prNumber || wo.prNumber,
      prUrl: pr.prUrl || wo.prUrl,
      ...(mergeState ? { mergeState: {
        status: mergeState.status, riskTier: mergeState.riskTier, reviewerVerified: mergeState.reviewerVerified,
      } } : {}),
      ...(followup ? { followup: {
        followupId: followup.followupId, status: followup.status, preconditionSatisfied: followup.preconditionSatisfied,
        successorWorkOrder: followup.successorWorkOrder, disposition: followup.disposition,
      } } : {}),
      latestResultPreview: clip(order.latestResultPreview, 120),
      latestError: clip(order.latestError, 80),
      nodes: Object.fromEntries(Object.entries(nodes).map(([id, node]) => [id, {
        status: node.status, execSessionId: node.execSessionId,
      }])),
    };
  }));
  const body = { workOrders, totalCount, truncated: totalCount > workOrders.length, compact: true };
  for (const limit of [40, 0]) {
    if (isWithinSuperMasterToolBudget(body)) break;
    for (const order of workOrders) {
      order.latestResultPreview = clip(order.latestResultPreview, limit);
      order.latestError = clip(order.latestError, limit);
    }
  }
  while (!isWithinSuperMasterToolBudget(body)) {
    workOrders.pop();
    body.truncated = true;
  }
  return body;
}

async function findOriginalNodeResultTime(store, node, appendTurns) {
  const sessionId = node.execSessionId;
  const session = await store.getSession(sessionId);
  if (session === null) return '';
  const originalTurn = node.turnId && !appendTurns.has(node.turnId) ? node.turnId : '';
  const receipts = new Map();
  const seenCursors = new Set();
  let before = '';
  for (;;) {
    let page;
    try {
      page = await store.listMessagePage(sessionId, { limit: 100, before });
    } catch (error) {
      if ((error.statusCode === 404 || error.message === 'Cannot read messages for a missing session.')
        && (await store.getSession(sessionId)) === null) return '';
      throw error;
    }
    if (!page) {
      if ((await store.getSession(sessionId)) === null) return '';
      throw new Error('Work order execution history cursor is missing.');
    }
    for (let index = page.messages.length - 1; index >= 0; index--) {
      const { turnId, role, content, status, createdAt } = page.messages[index];
      if (!turnId || appendTurns.has(turnId) || (originalTurn && turnId !== originalTurn)) continue;
      if (role === 'assistant' && status !== 'failed' && createdAt
        && createdAt >= (node.startedAt || '') && createdAt <= node.completedAt) {
        if (originalTurn) return createdAt;
        if (!receipts.has(turnId)) receipts.set(turnId, createdAt);
      }
      // If an append replaced the node's turn ID, correlate the receipt with its dispatch.
      if (!originalTurn && role === 'user' && isWorkOrderDispatchMessage(content) && receipts.has(turnId)) {
        return receipts.get(turnId);
      }
    }
    if (!page.hasMore) return '';
    before = page.nextBeforeCursor;
    if (!before || seenCursors.has(before)) throw new Error('Work order execution history cursor did not advance.');
    seenCursors.add(before);
  }
}

function executionModeLabel(mode) {
  if (mode === 'readonly') return '只读分析';
  if (mode === 'autopilot') return '允许修改 · Autopilot';
  return '允许修改 · 改前确认';
}

function isReadOnlyWorkOrder(workOrder, execMode = workOrder?.configSnapshot?.executionMode || workOrder?.executionMode) {
  const taskType = String(workOrder?.taskType || workOrder?.configSnapshot?.taskType || '').trim().toLowerCase();
  return execMode === 'readonly' || ['research', 'review', 'readonly'].includes(taskType);
}

function isReviewWorkOrder(workOrder) {
  return (workOrder?.configSnapshot?.taskType || workOrder?.taskType) === 'review';
}

function isDeterministicDeliveryOrder(workOrder) {
  return (isReviewWorkOrder(workOrder) && workOrder?.configSnapshot?.executionMode === 'readonly')
    || Boolean(workOrder?.configSnapshot?.deliveryContract);
}

function isUnifiedPremergeOrder(workOrder) {
  return workOrder?.verificationStrategy === VERIFICATION_STRATEGIES.HUB_UNIFIED_PREMERGE
    && !isDeterministicDeliveryOrder(workOrder);
}

function workOrderPermissionBoundary(workOrder, execMode, isAppend = false) {
  const safety = '严禁跨项目切换到其他仓库、突破宿主机已有权限或修改全局 `.gitconfig`；Windows 查 Git 参数统一用 `git <子命令> -h`（禁止 `git <子命令> --help` 或 `git help`，避免拉起系统浏览器）。';
  if (isReadOnlyWorkOrder(workOrder, execMode)) {
    return `[权限边界] ${isAppend ? '沿用' : '当前为'}「只读分析」模式：仅可阅读、检索与分析，不得修改文件或执行写操作。${safety}`;
  }
  return `[权限边界] 以已核对的锁定工作区确认目标仓库；明确允许在同一目标仓库的隔离 git worktree 中开发与验证（可通过 git worktree add 创建），保持锁定主工作区文件与分支不变。${safety}${isAppend ? '不得突破原工单授权。' : ''}`;
}

function workOrderDeliveryBaseline(workOrder, execMode) {
  const taskType = String(workOrder?.taskType || workOrder?.configSnapshot?.taskType || '').trim().toLowerCase();
  if (isReadOnlyWorkOrder(workOrder, execMode)) {
    const baseline = '只读交付：严禁写源码或远端推送；结论区分已核实事实、第三方报告与未知项，并附文件路径或行号证据。';
    return isReviewWorkOrder(workOrder)
      ? `${baseline} 不得合入。报告首行返回 VERDICT: PASS 或 VERDICT: BLOCK，紧接 PR、完整 SHA 或文件:行号证据，然后展开说明。`
      : baseline;
  }
  const contract = workOrder?.configSnapshot?.deliveryContract;
  if (contract?.state === 'issue_created') {
    return `纯建单交付：仅在绑定仓库创建标题为 ${JSON.stringify(contract.title)} 的 Issue，不改代码。顶层 JSON 代码块返回 state: "issue_created", issueNumber, issueUrl；Hub 将独立读取 GitHub 核验。`;
  }
  if (contract?.state === 'pr_merged') {
    return `纯合入交付：仅针对 PR #${contract.prNumber} 的已审 head ${contract.headSha}，遵守既有审校、CI 与批准门禁，不改代码、不绕过保护。合入后以顶层 JSON 代码块返回 state: "pr_merged", prNumber, prUrl, headSha, mergeSha；Hub 将独立读取 GitHub 核验。`;
  }
  if (isUnifiedPremergeOrder(workOrder)) {
    if (workOrderGitProvider(workOrder).provider === 'ado') {
      return 'Azure DevOps PR delivery: work in an isolated worktree of the bound repository. Run the repository validation and wait for required branch policy / Azure Pipelines checks for the exact source SHA. Do not complete the PR, enable autocomplete, or run a duplicate Critic. Return one standalone JSON object with state="pr_ready", provider="ado", prNumber, prUrl, headSha, riskTier, requiredChecks and checkRuns. Use the actual ADO browser PR URL; the Hub routes an independent readonly Critic and normally requires a head-bound Decision Inbox approval before an authorized owner completes the PR in ADO. Do not call the GitHub submit_pr_ready tool.';
    }
    const prefix = taskType === 'refactor'
      ? '统一合前审校重构交付（hub_unified_premerge）：基于最新 origin/main 在同仓隔离 worktree 开发，不改主工作区或全局 `.gitconfig`；可在任务范围内合并重复逻辑并改善结构，但保持外部契约不变；'
      : '统一合前审校实现交付（hub_unified_premerge）：基于最新 origin/main 在同仓隔离 worktree 开发，不改主工作区或全局 `.gitconfig`；聚焦本次目标做最小清晰改动，不做无关顺手重构；';
    return `${prefix}推送前执行 git fetch origin && git rebase origin/main，运行 npm run verify:fast（仅修改 web/ 或浏览器探针时加 --browser=auto）与 node scripts/agent-risk-tier.mjs --base origin/main --json；开出 PR 并等待该精确 headSha 的云端必需 CI 全绿后，交付 pr_ready 结构化证据。不要在本会话重复启动本地 Critic，也不要自行合入 PR——由 Hub 执行单次独立只读合前审校并在通过后下发零 LLM 确定性合入。
Call submit_pr_ready before finishing. After it stages the candidate, give a short plain-text summary, not duplicate JSON. Only when the tool is unavailable, return one standalone JSON object with state="pr_ready", prNumber, prUrl, headSha, riskTier, requiredChecks and checkRuns for that SHA.`;
  }
  if (workOrder?.projectId && workOrderGitProvider(workOrder).provider === 'ado') {
    return 'Azure DevOps delivery: work in an isolated worktree and follow the bound repository validation and approval gates. Do not use GitHub PR tools or self-merge. Return the exact commit, passing tests, and any authorized ADO review evidence.';
  }
  const legacyCloseout = workOrder?.verificationStrategy === VERIFICATION_STRATEGIES.LEGACY_DUAL
    ? '\n(legacy_dual) You own PR closeout: when authorized, merge the exact reviewed head after independent review, required CI, and all repository and human approval gates. Do not wait for a Hub pre-merge or merge command.'
    : '';
  if (taskType && !['implementation', 'refactor'].includes(taskType)) return legacyCloseout.trim();
  const prefix = taskType === 'refactor'
    ? '重构交付：基于最新 origin/main 在同仓隔离 worktree 开发，不改主工作区或全局 `.gitconfig`；可在任务范围内合并重复逻辑并改善结构，但保持外部契约不变；'
    : '实现交付：基于最新 origin/main 在同仓隔离 worktree 开发，不改主工作区或全局 `.gitconfig`；聚焦本次目标做最小清晰改动，不做无关顺手重构；';
  return `${prefix}合入/推送前执行 git fetch origin && git rebase origin/main，按目标仓库 AGENTS.md 的分层本地验证策略校验（本仓默认 npm run verify:fast，仅修改 web/ 或浏览器探针时加 --browser=auto，非调试 CI 失败不跑全量重套）；交付附可核验 commit/PR、测试与部署证据（不适用项说明原因），核验云端 CI 与部署后清理临时 worktree 与分支。${legacyCloseout}`;
}

const WORK_ORDER_EXECUTION_GUIDANCE = [
  '遇阻换路：遇到普通技术障碍（命令报错、超时、锁文件、工具返回空结果）时，先诊断根因并在当前任务范围与已有权限内切换方案继续推进，不要过早停下。',
  '进度播报：开始前用 1 句话说明执行计划；长耗时操作中每完成关键阶段或约 60 秒给出 1 句简报（说明已有结果与下一步），纯等待无变化时跳过例行播报。',
  '阻塞上报：先核查事实与根因并尝试本机授权范围内的自愈；仅在真正需要人工介入（OAuth/2FA 登录、新 Secret/凭据、显式 L3 人工审批、目标机不可达）或本机可自愈路径已穷尽时，才在回复首行标注 `[WORK_ORDER_BLOCKED]`，并简明列出：① 已核查的事实与根因；② 已尝试的自愈及为何无法在本机授权范围内解决；③ 最小解除条件/可选方案。不得绕过权限或以“已完成”口吻结束。',
].join('\n');

function executionGuidance(order) {
  return isUnifiedPremergeOrder(order)
    ? WORK_ORDER_EXECUTION_GUIDANCE
    : `${WORK_ORDER_EXECUTION_GUIDANCE}\n同步等审：若本轮启动后台独立 Critic 或子代理审查，必须同步阻塞等待最终 VERDICT: PASS 并完成必要修复复审后再交付，禁止在 Critic 尚未返回时提前结束本轮交卷。`;
}

function buildWorkOrderPrompt({ workOrder, nodeSnapshot, roomTitle = '', continuationSource = null }) {
  const snap = (workOrder && workOrder.configSnapshot) || {};
  const execMode = snap.executionMode || 'hitl';
  const isSuperMasterDirect = workOrder?.ownerKind === 'super_master';
  const sourceRef = workOrder?.continuationOf;
  const isContinuation = Boolean(sourceRef);
  const lines = [
    isSuperMasterDirect ? SUPER_MASTER_DISPATCH_HEADER : WORK_ORDER_DISPATCH_HEADER,
    '<work_order_context>',
    workOrder?.projectId ? `Project Lead: ${roomTitle}`
      : isSuperMasterDirect ? `来源会话：${roomTitle || 'Super Master'}` : `来源群聊：${roomTitle || 'Group Chat'}`,
    `派单标题：${(workOrder && workOrder.title) || '派单任务'}`,
    `执行模式：${executionModeLabel(execMode)}`,
  ];

  if (snap.projectRepo && snap.projectRepo.repo) {
    const repoParts = [snap.projectRepo.repo];
    if (snap.baselineRef) repoParts.push(`ref: ${snap.baselineRef}`);
    if (snap.baselineCommit) repoParts.push(`commit: ${snap.baselineCommit}`);
    lines.push(`绑定仓库：${repoParts.join(' · ')}`);
  }

  if (nodeSnapshot && nodeSnapshot.workspacePath) {
    const git = nodeSnapshot.matchedGit;
    const gitMeta = git
      ? [git.branch ? `分支 ${git.branch}` : '', git.commit ? `@${git.commit}` : '', git.dirty ? '有未提交修改' : ''].filter(Boolean).join(' ')
      : '';
    lines.push(`锁定工作区：${nodeSnapshot.workspacePath}${gitMeta ? `（${gitMeta}）` : ''}`);
  }
  lines.push('</work_order_context>');

  if (nodeSnapshot && nodeSnapshot.rolePrompt) {
    lines.push('', '<frozen_role>', String(nodeSnapshot.rolePrompt).trim(), '</frozen_role>');
  }

  lines.push('', '<permission_boundary>', workOrderPermissionBoundary(workOrder, execMode), '</permission_boundary>');
  const baseline = workOrderDeliveryBaseline(workOrder, execMode);
  if (baseline) {
    lines.push('', '<delivery_baseline>', baseline);
    if (isContinuation) {
      lines.push('Previous delivery and merge instructions are historical. Follow the active delivery baseline for merge ownership; preserve explicit user restrictions and all approval requirements.');
    }
    lines.push('</delivery_baseline>');
  }
  lines.push('', '<execution_guidance>', executionGuidance(workOrder), '</execution_guidance>');

  const criteria = Array.isArray(workOrder && workOrder.acceptanceCriteria)
    ? workOrder.acceptanceCriteria.map((c) => String(c || '').trim()).filter(Boolean)
    : [];
  if (criteria.length > 0) {
    lines.push('', '<acceptance_criteria note="完成后请逐项给出可核验证据（文件/commit/测试结果/部署状态）">');
    criteria.forEach((c, idx) => lines.push(`${idx + 1}. ${c}`));
    lines.push('</acceptance_criteria>');
  }

  const promptText = String((workOrder && workOrder.prompt) || '').trim();
  const instruction = `<task_instruction>\n${promptText}\n</task_instruction>`;
  if (isContinuation) {
    const handoverBlock = buildHandoverInjectionBlock({
      sourceOrder: sameOrder(sourceRef, continuationSource) ? continuationSource : null,
      sourceRef,
    });
    return [escapeHandoverTags(lines.join('\n')), handoverBlock, escapeHandoverTags(instruction)].join('\n\n');
  }

  lines.push('', instruction);
  return lines.join('\n');
}

function detectBlockedWorkOrderReply(content = '', explicitStatus = '') {
  const rawStatus = String(explicitStatus || '').trim().toLowerCase();
  const text = String(content || '').trim();
  const extractSnippet = () => text.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').slice(0, 240);

  if (rawStatus === WORK_ORDER_NODE_STATUSES.BLOCKED) {
    return { blocked: true, reason: extractSnippet() || '执行节点上报前置条件或环境阻塞' };
  }
  if (!text) return { blocked: false, reason: '' };

  const markerMatch = /^\s*(?:\*{0,2})?(?:\[WORK_ORDER_BLOCKED\]|WORK_ORDER_BLOCKED|BLOCKED|状态\s*[:：]\s*阻塞)(?:\*{0,2})?\s*[:：-]?\s*(.*)$/im.exec(text);
  if (markerMatch) {
    const lineReason = String(markerMatch[1] || '').trim().slice(0, 240);
    return { blocked: true, reason: lineReason || extractSnippet() };
  }

  const noEditRe = /(?:未开始修改|尚未修改或提交|工作区未修改|未做任何修改|未对代码做任何修改|未进行任何修改|no changes (?:were )?made|have not modified)/i;
  const blockerRe = /(?:前置条件未满足|环境阻塞|当前有[^\n]{0,12}阻塞|无法(?:安全)?验证推送权限|无\s*(?:push|推送|写)\s*权限|TLS\s*证书|代理镜像|ghfast\.top|auth_required|blocked by)/i;
  if (noEditRe.test(text) && blockerRe.test(text)) {
    return { blocked: true, reason: extractSnippet() };
  }
  return { blocked: false, reason: '' };
}

function formatWorkOrderCompletionSummary(workOrder) {
  const summary = summarizeWorkOrder(workOrder);
  const nodes = (workOrder && workOrder.nodes) || {};
  const targetIds = Array.isArray(workOrder && workOrder.targetHostIds) ? workOrder.targetHostIds : Object.keys(nodes);
  const statusText = summary.status === 'completed'
    ? '全部完成'
    : (summary.status === 'blocked'
      ? '环境/前置阻塞'
      : (summary.status === 'partial' ? '部分完成' : '执行未完成'));

  const lines = [
    `**派单验收摘要 · ${workOrder.title || '派单任务'}**（${statusText}：${summary.completed}/${summary.total} 成功）`,
  ];

  for (const hid of targetIds) {
    const n = nodes[hid];
    if (!n) continue;
    const name = n.displayName || hid;
    if (n.status === WORK_ORDER_NODE_STATUSES.COMPLETED) {
      const snippet = String(n.resultPreview || '')
        .replace(/\r\n/g, '\n')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);
      lines.push(`- ✅ **${name}**${n.effectiveModel ? ` (${n.effectiveModel})` : ''}：${snippet || '已完成'}`);
    } else if (n.status === WORK_ORDER_NODE_STATUSES.BLOCKED) {
      lines.push(`- 🚧 **${name}**：环境/前置阻塞（${String(n.error || n.resultPreview || '前置条件未满足').replace(/\s+/g, ' ').slice(0, 140)}）`);
    } else if (n.status === WORK_ORDER_NODE_STATUSES.OFFLINE) {
      const offlineLabel = n.execSessionId ? '宿主机离线' : '离线未派发';
      lines.push(`- ⚪ **${name}**：${offlineLabel}（${n.error || '节点当前离线'}）`);
    } else if (n.status === WORK_ORDER_NODE_STATUSES.TIMED_OUT) {
      lines.push(`- ⏱ **${name}**：执行超时（${n.error || '超时未返回'}）`);
    } else {
      lines.push(`- ❌ **${name}**：执行失败（${String(n.error || '执行异常').slice(0, 140)}）`);
    }
  }

  if (summary.status !== 'completed') {
    lines.push(
      '',
      summary.total <= 1
        ? '可点击下方按钮进入「派单」详情进行重试。'
        : '可点击下方按钮进入「派单」详情，仅重试失败/未完成节点（已成功结果将保留）。',
    );
  }
  return lines.join('\n');
}

function detectHighRiskActions(prompt = '', riskActions = []) {
  const found = new Set();
  if (Array.isArray(riskActions)) {
    for (const item of riskActions) {
      const clean = String(item || '').trim().slice(0, 64);
      if (clean) found.add(clean);
    }
  }
  const text = String(prompt || '');
  for (const rule of HIGH_RISK_ACTION_PATTERNS) {
    if (rule.regex.test(text)) {
      found.add(rule.id);
    }
  }
  return Array.from(found);
}

function evaluateDispatchGate({
  session,
  executionMode = 'hitl',
  taskType = '',
  prompt = '',
  riskActions = [],
  dispatchSource = '',
  requestedByHostId = '',
  delegatedBySuperMaster = false,
  explicitApproval = false,
  allowStoppedOverride = false,
} = {}) {
  const normalizedSourceRaw = String(dispatchSource || 'human').trim().toLowerCase();
  const normalizedSource = ['human', 'lead_auto', 'agent'].includes(normalizedSourceRaw)
    ? normalizedSourceRaw
    : 'human';
  const normalizedTaskType = String(taskType || (executionMode === 'readonly' ? 'readonly' : 'implementation'))
    .trim()
    .toLowerCase()
    .slice(0, 40) || 'implementation';

  const detectedHighRiskActions = detectHighRiskActions(prompt, riskActions);

  if (session && session.activeHopChain && session.activeHopChain.stopped === true && !allowStoppedOverride) {
    return {
      allowed: false,
      status: 409,
      code: 'ROOM_STOPPED',
      error: '执行门禁拦截：当前群聊已处于停止状态，禁止发起派单。',
      taskType: normalizedTaskType,
      dispatchSource: normalizedSource,
      detectedHighRiskActions,
    };
  }

  if (
    normalizedSource !== 'human'
    && !delegatedBySuperMaster
    && session
    && session.leadHostId
    && requestedByHostId
    && requestedByHostId !== session.leadHostId
  ) {
    return {
      allowed: false,
      status: 403,
      code: 'LEAD_ONLY_DISPATCH',
      error: '执行门禁拦截：仅群聊主控节点（Lead）可自动发起派单。',
      taskType: normalizedTaskType,
      dispatchSource: normalizedSource,
      detectedHighRiskActions,
    };
  }

  const hasExplicitRiskList = Array.isArray(riskActions) && riskActions.some((item) => String(item || '').trim().length > 0);
  const requiresApproval = explicitApproval !== true
    && detectedHighRiskActions.length > 0
    && (hasExplicitRiskList || normalizedSource !== 'human');
  if (requiresApproval) {
    return {
      allowed: false,
      status: 403,
      code: 'HIGH_RISK_APPROVAL_REQUIRED',
      error: `执行门禁拦截：检测到高风险操作（${detectedHighRiskActions.join(', ')}），需人工显式确认后再派单。`,
      taskType: normalizedTaskType,
      dispatchSource: normalizedSource,
      detectedHighRiskActions,
    };
  }

  return {
    allowed: true,
    taskType: normalizedTaskType,
    dispatchSource: normalizedSource,
    detectedHighRiskActions,
  };
}

function dependencyKeys(dependencies = []) {
  return dependencies.map((dep) => JSON.stringify([
    dep.kind, dep.repo, dep.roomId, dep.workOrderId, dep.prNumber,
  ])).sort();
}

function computeDispatchKey({
  roomId = '',
  projectRepo = '',
  deliveryContract = null,
  dependsOn = [],
  querySourceTurn = '',
  dispatchKey = '',
  idempotencyKey = '',
  sourceMessageId = '',
  sourceTurnId = '',
  title = '',
  prompt = '',
  targetHostIds = [],
  executionMode = '',
  taskType = '',
  requiredToolchains = [],
  acceptanceCriteria = [],
} = {}) {
  const explicitRaw = String(dispatchKey || idempotencyKey || '').trim().slice(0, 120);
  if (explicitRaw) {
    return {
      key: explicitRaw,
      explicit: true,
    };
  }

  const normalizedTargets = Array.isArray(targetHostIds)
    ? Array.from(new Set(targetHostIds.map((id) => String(id || '').trim()).filter(Boolean))).sort()
    : [];
  const payload = {
    roomId: String(roomId || ''),
    sourceMessageId: String(sourceMessageId || ''),
    sourceTurnId: String(sourceTurnId || ''),
    title: String(title || '').trim(),
    prompt: String(prompt || '').trim(),
    targetHostIds: normalizedTargets,
    executionMode: String(executionMode || ''),
    taskType: String(taskType || ''),
    ...(requiredToolchains.length ? { requiredToolchains } : {}),
  };
  const hash = (fields) => `dk_${crypto.createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 24)}`;
  const prerequisites = dependencyKeys(dependsOn);
  const scoped = Boolean(projectRepo || deliveryContract || prerequisites.length);
  const identity = scoped
    ? { ...payload, projectRepo, deliveryContract, ...(prerequisites.length ? { prerequisites } : {}) }
    : payload;
  const previousKey = hash(identity);
  const key = acceptanceCriteria.length ? hash({ ...identity, acceptanceCriteria }) : previousKey;
  return {
    key, explicit: false, acceptanceCriteria,
    ...(key !== previousKey ? { previousKey } : {}),
    ...(scoped ? {
      legacyKey: hash(payload), projectRepo, deliveryContract, prerequisites,
      ...(prerequisites.length ? {
        legacyQueuedKey: hash({ ...payload, sourceMessageId: '', sourceTurnId: '', title: '', taskType: '' }),
      } : {}),
      ...(querySourceTurn ? {
        querySourceTurn, legacyQueryKey: hash({ ...payload, sourceMessageId: '', sourceTurnId: querySourceTurn }),
      } : {}),
    } : {}),
  };
}

function findDuplicateWorkOrder(existingList = [], dispatchKeyInfo = null, nowMs = Date.now()) {
  if (!Array.isArray(existingList) || !dispatchKeyInfo || !dispatchKeyInfo.key) return null;
  const targetKey = String(dispatchKeyInfo.key);
  for (const wo of existingList) {
    if (!wo) continue;
    if (wo.dispatchKey !== targetKey && !(dispatchKeyInfo.previousKey && wo.dispatchKey === dispatchKeyInfo.previousKey)) {
      // Old automatic keys did not include the repository or the frozen operation.
      const queryReplay = dispatchKeyInfo.legacyQueryKey && !wo.sourceMessageId
        && wo.sourceTurnId === dispatchKeyInfo.querySourceTurn && wo.dispatchKey === dispatchKeyInfo.legacyQueryKey;
      const queuedReplay = dispatchKeyInfo.legacyQueuedKey && wo.dispatchKey === dispatchKeyInfo.legacyQueuedKey
        && wo.dependencyState && !wo.sourceMessageId;
      if (!dispatchKeyInfo.legacyKey || (!queryReplay && !queuedReplay && wo.dispatchKey !== dispatchKeyInfo.legacyKey)
        || String(wo.configSnapshot?.projectRepo?.repo || '').toLowerCase() !== dispatchKeyInfo.projectRepo
        || !isDeepStrictEqual(dependencyKeys(wo.dependsOn || []), dispatchKeyInfo.prerequisites)
        || !isDeepStrictEqual(wo.configSnapshot?.deliveryContract ?? null, dispatchKeyInfo.deliveryContract)) continue;
    }
    if (dispatchKeyInfo.explicit) return wo;
    if (!isDeepStrictEqual(wo.acceptanceCriteria || [], dispatchKeyInfo.acceptanceCriteria || [])) continue;
    if (wo.status === WORK_ORDER_NODE_STATUSES.RUNNING || wo.status === 'queued_blocked') return wo;
    const createdMs = Date.parse(wo.createdAt || '');
    if (Number.isFinite(createdMs) && nowMs - createdMs <= AUTO_DEDUP_WINDOW_MS) {
      return wo;
    }
  }
  return null;
}

function computeAppendKey({
  workOrderId = '',
  idempotencyKey = '',
  sourceMessageId = '',
  content = '',
} = {}) {
  const explicitRaw = String(idempotencyKey || '').trim().slice(0, 120);
  if (explicitRaw) {
    return { key: explicitRaw, explicit: true };
  }
  const payload = JSON.stringify({
    workOrderId: String(workOrderId || ''),
    sourceMessageId: String(sourceMessageId || ''),
    content: String(content || '').trim(),
  });
  const hash = crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
  return { key: `ak_${hash}`, explicit: false };
}

function findDuplicateAppend(appends = [], appendKeyInfo = null, nowMs = Date.now()) {
  if (!Array.isArray(appends) || !appendKeyInfo || !appendKeyInfo.key) return null;
  const targetKey = String(appendKeyInfo.key);
  for (const item of appends) {
    if (!item || item.idempotencyKey !== targetKey) continue;
    if (appendKeyInfo.explicit) return item;
    if (
      item.status === WORK_ORDER_APPEND_STATUSES.QUEUED
      || item.status === WORK_ORDER_APPEND_STATUSES.RUNNING
    ) {
      return item;
    }
    const createdMs = Date.parse(item.createdAt || '');
    if (Number.isFinite(createdMs) && nowMs - createdMs <= AUTO_DEDUP_WINDOW_MS) {
      return item;
    }
  }
  return null;
}

function buildWorkOrderAppendPrompt({ workOrder, append, appendIndex = 1, nodeSnapshot, roomTitle = '' }) {
  const snap = (workOrder && workOrder.configSnapshot) || {};
  const execMode = snap.executionMode || 'hitl';
  const isSuperMasterDirect = workOrder?.ownerKind === 'super_master';
  const lines = [
    isSuperMasterDirect ? `[Super Master 工单追加指令 #${appendIndex}]` : `[群聊工单追加指令 #${appendIndex}]`,
    '<work_order_context>',
    isSuperMasterDirect ? `来源会话：${roomTitle || 'Super Master'}` : `来源群聊：${roomTitle || 'Group Chat'}`,
    `原派单标题：${(workOrder && workOrder.title) || '派单任务'}`,
    `工单 ID：${(workOrder && workOrder.workOrderId) || ''}`,
    `沿用执行模式：${executionModeLabel(execMode)}（不可提权）`,
  ];
  if (nodeSnapshot && nodeSnapshot.workspacePath) {
    lines.push(`锁定工作区：${nodeSnapshot.workspacePath}`);
  }
  lines.push('</work_order_context>');
  lines.push('', '<permission_boundary>', workOrderPermissionBoundary(workOrder, execMode, true), '</permission_boundary>');
  const baseline = workOrderDeliveryBaseline(workOrder, execMode);
  if (baseline) lines.push('', '<delivery_baseline>', baseline, '</delivery_baseline>');
  lines.push('', '<execution_guidance>', executionGuidance(workOrder), '</execution_guidance>');
  if (append?.orphanRecoveryAttempts) {
    lines.push('上一回合未返回完成回执。继续前先只读检查原工作区、分支、提交、PR 与测试结果；已有成果直接报告，只补齐本次追加尚未完成的部分。');
  }
  if (append?.hostRestartResume === true) {
    lines.push('', buildHandoverInjectionBlock({ sourceOrder: workOrder }));
  }
  lines.push('', '<append_instruction>', String((append && append.content) || '').trim(), '</append_instruction>');
  return lines.join('\n');
}

function formatWorkOrderAppendSummary(workOrder, append, appendIndex = 1) {
  const ok = append && append.status === WORK_ORDER_APPEND_STATUSES.COMPLETED;
  const blocked = append && append.status === WORK_ORDER_APPEND_STATUSES.BLOCKED;
  const icon = ok ? '✅' : (blocked ? '🚧' : '❌');
  const statusLabel = ok ? '追加已完成' : (blocked ? '追加环境阻塞' : '追加执行失败');
  const snippet = String((ok ? append.resultPreview : (append && (append.error || append.resultPreview))) || '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  const reqSnippet = String((append && append.content) || '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  const lines = [
    `**派单追加更新摘要 · ${(workOrder && workOrder.title) || '派单任务'}（追加 #${appendIndex} · ${statusLabel}）**`,
    `- 追加需求：${reqSnippet || '（无内容）'}`,
    `- ${icon} 结果：${snippet || (ok ? '已完成' : '执行异常')}`,
  ];
  return lines.join('\n');
}

module.exports = {
  MAX_WORK_ORDER_PROMPT_CHARS,
  MAX_WORK_ORDER_CONTINUATION_PROMPT_CHARS,
  MAX_WORK_ORDER_APPEND_CHARS,
  MAX_ACCEPTANCE_CRITERIA,
  MAX_ACCEPTANCE_CRITERION_CHARS,
  canonicalAcceptanceCriteria,
  retainsAcceptanceCriteria,
  DEFAULT_WORK_ORDER_OFFLINE_GRACE_MS,
  VERIFICATION_STRATEGIES,
  UNIFIED_PREMERGE_CONTRACT_VERSION,
  PREMERGE_REPO_UNCONFIGURED,
  isHostUnifiedPremergeCapable,
  explainVerificationStrategy,
  negotiateVerificationStrategy,
  isReviewWorkOrder,
  isUnifiedPremergeOrder,
  isDeterministicDeliveryOrder,
  isReadOnlyWorkOrder,
  WORK_ORDER_NODE_STATUSES,
  WORK_ORDER_APPEND_STATUSES,
  TERMINAL_NODE_STATUSES,
  RETRYABLE_NODE_STATUSES,
  isExecutionModeEscalation,
  computeDispatchKey,
  computeAppendKey,
  evaluateDispatchGate,
  findDuplicateWorkOrder,
  findDuplicateAppend,
  resolveWorkOrderOfflineGraceMs,
  formatOfflineGraceDuration,
  deriveWorkOrderStatus,
  deliveryAppends,
  latestDeliveryAppend,
  pendingAppendEvidence,
  summarizeWorkOrder,
  compactWorkOrderForStatus,
  compactStoredWorkOrderForStatus,
  compactWorkOrderStatusList,
  isActiveWorkOrderForStatus: isActiveWorkOrder,
  executionModeLabel,
  isWorkOrderDispatchMessage,
  buildWorkOrderPrompt,
  buildWorkOrderAppendPrompt,
  detectBlockedWorkOrderReply,
  formatWorkOrderCompletionSummary,
  formatWorkOrderAppendSummary,
};
