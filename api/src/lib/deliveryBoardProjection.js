'use strict';

const { extractWorkOrderPriority } = require('./workOrderPriority');

// This projection lives on the canonical work-order row and is written in the
// same transaction as its existing ledger revision. Never persist prompt/body text here.
const pick = (value, keys) => Object.fromEntries(keys.flatMap((key) =>
  value?.[key] == null ? [] : [[key, value[key]]]));
const text = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const pr = (value) => pick(value, ['repo', 'prNumber', 'prUrl', 'headSha', 'state', 'status', 'isDraft']);
const ref = (value) => pick(value, ['roomId', 'workOrderId']);
const repo = (value) => typeof value === 'string' ? value : value?.repo;
const ACTIVE = new Set(['queued', 'queued_blocked', 'running', 'retrying', 'preparing', 'reworking', 'verifying']);
const RUNNING = new Set(['running', 'retrying', 'reworking', 'verifying']);

function projectDeliveryBoardOrder(order) {
  const config = order.configSnapshot;
  const precheck = order.verificationPrecheck;
  const checks = precheck?.githubVerification;
  const delivery = order.deliveryEvidence;
  const latestAppend = (order.appends || []).findLast((append) => !append?.isolatedFailure);
  const release = order.releaseStatus;
  const goal = order.deliveryGoal || config?.deliveryGoal;
  const targets = new Map();
  function add(hostId, workspaceId, workspacePath) {
    if (!hostId) return;
    if (!targets.has(hostId)) targets.set(hostId, new Set());
    if (workspaceId) targets.get(hostId).add(workspaceId);
    else if (workspacePath) targets.get(hostId).add(null);
  }
  add(order.targetHostId, order.targetWorkspaceId, order.targetWorkspacePath);
  for (const hostId of order.targetHostIds || []) add(hostId);
  for (const target of order.targets || []) add(target?.hostId, target?.workspaceId, target?.workspacePath);
  for (const nodes of [order.nodes, config?.nodes]) {
    for (const [hostId, node] of Object.entries(nodes || {})) {
      add(hostId, node?.workspaceId, node?.workspacePath);
      if (node?.hostId !== hostId) add(node?.hostId, node?.workspaceId, node?.workspacePath);
    }
  }
  for (const append of order.appends || []) add(append?.targetHostId, append?.targetWorkspaceId, append?.targetWorkspacePath);
  // A path with no workspace ID is not safe to check against a member's workspace ACL.
  const steps = [...(order.appends || []), ...Object.values(order.nodes || {}), ...(order.targets || [])];
  const slaDeadline = [order.slaDueAt, order.sla?.dueAt, order.dueAt]
    .map((value) => typeof value === 'string' ? Date.parse(value) : value).find(Number.isFinite);
  return {
    ...pick(order, ['roomId', 'workOrderId', 'status', 'internal', 'recoveredFromSession', 'createdAt', 'updatedAt',
      'lastProgressAt', 'completedAt', 'verifiedAt', 'verificationStatus', 'verificationAttempts',
      'verificationRunId', 'verificationDeadlineAt', 'verificationLastProgressAt', 'verificationReworkPending',
      'verificationStrategy', 'pendingHumanApproval', 'pendingApproval', 'humanResolvedAt', 'escalationTier',
      'triageState', 'headSha', 'stoppedAt', 'cancelledAt', 'revokedAt', 'supersededAt', 'archivedAt']),
    title: text(order.title, 240),
    preview: text(order.resultPreview || order.summary, 400),
    boundRepo: repo(config?.projectRepo) || repo(order.projectRepo),
    taskType: text(config?.taskType || order.taskType, 64),
    continuationOf: ref(order.continuationOf),
    pivotRoot: ref(order.pivotRoot),
    superseded: Boolean(order.supersededBy || order.supersededByWorkOrderId || order.autoArchivedReason === 'superseded'),
    activeStep: steps.some((item) => ACTIVE.has(item?.status)),
    runningStep: steps.some((item) => RUNNING.has(item?.status)),
    targets: [...targets].map(([id, workspaces]) => [id, [...workspaces]]),
    assignee: text(order.assigneeId || order.targetHostId || targets.keys().next().value, 80),
    priority: extractWorkOrderPriority(order).label,
    slaDeadline,
    important: order.key === true || goal?.key === true || order.userVisibleProductionChange === true
      || config?.userVisibleProductionChange === true,
    userVisibleProductionChange: order.userVisibleProductionChange === true || config?.userVisibleProductionChange === true,
    goal: { id: text(goal?.id, 160), title: text(goal?.title, 240), outcome: text(goal?.outcome, 20) },
    issue: pick(order.issue || config?.issue, ['repo', 'number']),
    issueNumber: order.issueNumber || config?.issueNumber,
    profile: order.goalGate?.dod?.profile,
    escalationMeta: pick(order.escalationMeta, ['blockerCategory', 'reworkFailed']),
    breaker: order.escalatedByCircuitBreaker === true || ['escalated', 'needs_lead_triage'].includes(order.verificationStatus)
      && order.triageState === 'needs_lead_triage' && Number(order.verificationAttempts) >= 2,
    merge: {
      ...pr(order.mergeState),
      ...pick(order.mergeState, ['code', 'expectedBaseRef', 'mergeCommitSha', 'mergedAt', 'verificationRunId', 'failedAt']),
      exhaustedAt: order.mergeState?.reconciliation?.exhaustedAt,
      deadlineAt: order.mergeState?.reconciliation?.deadlineAt || order.mergeState?.branchUpdate?.deadlineAt,
      conflict: /^PR mergeStateStatus is DIRTY;/.test(order.mergeState?.error || ''),
    },
    merged: { ...pr(release?.merged), ...pick(release?.merged, ['sha', 'baseRef', 'verifiedAt', 'mergedAt']) },
    deployed: pick(release?.deployed, ['status', 'source', 'sha', 'mergeCommitSha', 'comparison', 'verifiedAt', 'deployedAt', 'note']),
    deploymentBatch: Boolean(release?.deploymentBatch?.sealedAt),
    deployStage: release?.stage,
    deployedCommit: release?.deployedCommit,
    deployCheckedAt: release?.checkedAt,
    conclusion: pick(order.deliveryConclusion, ['status', 'verifiedAt']),
    operation: {
      ...pr(precheck?.githubOperationVerification),
      ...pick(precheck?.githubOperationVerification, ['issueNumber', 'mergeSha', 'mergedAt', 'baseRef']),
    },
    refs: [order, order.mergeState, release?.merged, order.releaseEvidence, precheck?.prReady, order.acceptedDelivery,
      order.acceptedDelivery?.precheck?.prReady, delivery,
      config?.deliveryContract?.state === 'pr_merged' ? config.deliveryContract : null,
      ...(order.appends || []).filter((append) => !append?.isolatedFailure).map((append) => append?.deliveryEvidence),
    ].filter(Boolean).map(pr).filter((value) => value.prNumber != null || value.prUrl),
    // Server observations and worker receipts are separate: only exact, required checks can block.
    ci: {
      ...pr(checks),
      ...pick(checks, ['runId', 'runUrl', 'ciUrl', 'checkedAt']),
      evaluatedAt: precheck?.evaluatedAt,
      requiredFailure: checks?.requiredFailure === true,
    },
    deliveryCiUrl: delivery?.ciUrl || latestAppend?.deliveryEvidence?.ciUrl,
  };
}

module.exports = { projectDeliveryBoardOrder };
