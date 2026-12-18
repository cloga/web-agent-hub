'use strict';

const { canMemberAccessAgentNode } = require('./auth');
const { normalizeRepo } = require('./githubAuth');
const { LEAD_TRIAGE_ROLE } = require('./leadTriage');
const { ROUTED_FOLLOWUP_ROLE } = require('./protocol');
const { isInternalWorkOrder } = require('./workOrderInbox');
const { isOperationalWorkOrderOwner } = require('./workOrderOwnerSession');
const { discoverAuthorizedVisibleRepos, filterWorkspacesForMember, readPrGovernanceSnapshot, READBACK_STATES } = require('./prGovernancePatrol');

const HOUR_MS = 3600000;
const DEFAULT_WINDOW_HOURS = 24;
const MAX_WINDOW_HOURS = 168;
const PHASES = ['totalMs', 'codingMs', 'waitVerifyMs', 'reviewReworkMs', 'releaseMs'];
const INTERNAL_TYPES = ['verification', 'verifier', 'internal'];
const INTERNAL_ROLES = ['super_master_verifier', LEAD_TRIAGE_ROLE, 'verifier', ROUTED_FOLLOWUP_ROLE];
const time = (value) => typeof value === 'string' ? Date.parse(value) : NaN;
const positiveInt = (value) => Number.isSafeInteger(value) && value > 0;
const confirmed = (stage) => stage?.status === 'confirmed';
const repoOf = (value) => normalizeRepo(typeof value === 'string' ? value : value?.repo);
const duration = (start, end) => end >= start ? end - start : null;
const round2 = (value) => Math.round(value * 100) / 100;

function excluded(order) {
  return !order.workOrderId || isInternalWorkOrder(order) || order.internal === true
    || INTERNAL_ROLES.includes(order.sessionRole)
    || INTERNAL_TYPES.includes(order.taskType) || INTERNAL_TYPES.includes(order.configSnapshot?.taskType)
    || ['dreaming', 'proactive_repair'].includes(order.automationMeta?.kind)
    || order.supersededAt || order.supersededBy || order.supersededByWorkOrderId
    || order.status === 'superseded' || order.verificationStatus === 'superseded';
}

function projectRepo(order, session) {
  return repoOf(order.configSnapshot?.projectRepo) || repoOf(order.projectRepo) || repoOf(session?.projectRepo);
}

function mergeReceipt(order, session) {
  const { mergeState, releaseStatus, deliveryEvidence } = order;
  const release = releaseStatus?.merged;
  const releaseConfirmed = confirmed(release);
  const merged = mergeState?.status === 'merged';
  const verifiedOperation = order.verificationStatus === 'verified' && deliveryEvidence?.state === 'pr_merged';
  if (!releaseConfirmed && !merged && !verifiedOperation) return null;

  const evidence = [releaseConfirmed ? release.verifiedAt : null, merged ? mergeState.mergedAt : null, order.verifiedAt];
  const rank = evidence.findIndex((value) => Number.isFinite(time(value)));
  if (rank < 0) return null;
  const prNumber = [releaseConfirmed ? release.prNumber : null, merged ? mergeState.prNumber : null, deliveryEvidence?.prNumber, order.prNumber].find(positiveInt);
  const project = projectRepo(order, session);
  const repo = repoOf(merged && mergeState.repo)
    || (deliveryEvidence?.prNumber === prNumber ? repoOf(deliveryEvidence?.repo) : '')
    || project;
  if (!repo || !prNumber || (project && repo !== project)) return null;
  return { repo, prNumber, mergedMs: time(evidence[rank]), rank };
}

function phaseDurations(order, mergedMs, nowMs) {
  const created = time(order.createdAt);
  const started = [order.verificationStartedAt, order.verificationDispatchedAt].map(time)
    .find((at) => at <= mergedMs && !(at < created));
  const primaryHost = order.targetHostId || order.targetHostIds?.[0] || order.targets?.[0]?.hostId;
  const primaryNode = primaryHost
    ? order.nodes?.[primaryHost] || Object.values(order.nodes || {}).find((node) => node?.hostId === primaryHost)
    : null;
  const ready = Math.min(...[order.deliveryEvidence?.prReadyAt, primaryNode?.completedAt, order.completedAt].map(time)
    .filter((at) => at <= mergedMs && !(at < created)));
  const codingEnd = Math.min(ready, started ?? Infinity);
  const released = [order.releaseStatus?.deployed, order.releaseStatus?.hostUpdated]
    .filter(confirmed).map((stage) => time(stage.verifiedAt))
    .find((at) => at >= mergedMs && at <= nowMs);
  return {
    totalMs: duration(created, mergedMs),
    codingMs: Number.isFinite(codingEnd) ? duration(created, codingEnd) : null,
    waitVerifyMs: duration(ready, started),
    reviewReworkMs: duration(started, mergedMs),
    releaseMs: duration(mergedMs, released),
  };
}

function latency(samples) {
  if (!samples.length) return { count: 0, p50Ms: null, p90Ms: null };
  samples.sort((a, b) => a - b);
  const percentile = (q) => {
    const index = (samples.length - 1) * q;
    const low = Math.floor(index);
    return Math.round(samples[low] + (index - low) * (samples[Math.ceil(index)] - samples[low]));
  };
  return { count: samples.length, p50Ms: percentile(0.5), p90Ms: percentile(0.9) };
}

function summarize(records, nowMs) {
  const samples = Object.fromEntries(PHASES.map((phase) => [phase, []]));
  const rounds = [];
  for (const { order, mergedMs } of records) {
    for (const [phase, ms] of Object.entries(phaseDurations(order, mergedMs, nowMs))) {
      if (ms !== null) samples[phase].push(ms);
    }
    const recordedRounds = order.reviewMetrics?.reviewRounds;
    const retries = order.verificationAttempts;
    if (positiveInt(recordedRounds)) {
      rounds.push(recordedRounds);
    } else if (Number.isSafeInteger(retries) && retries >= 0 && retries < Number.MAX_SAFE_INTEGER) {
      rounds.push(retries + 1);
    }
  }
  return {
    mergedCount: records.length,
    ...Object.fromEntries(PHASES.map((phase) => [phase, latency(samples[phase])])),
    firstPassRate: rounds.length ? rounds.filter((count) => count === 1).length / rounds.length : null,
    avgReviewRounds: rounds.length ? round2(rounds.reduce((sum, count) => sum + count, 0) / rounds.length) : null,
  };
}

function compare(current, previous, rate = false) {
  const key = rate ? 'deltaRate' : 'deltaMs';
  if (current === null || previous === null) return { [key]: null, deltaPct: null, trend: 'insufficient_data' };
  const delta = current - previous;
  const relative = previous === 0 ? (current === 0 ? 0 : null) : delta / previous;
  const change = rate ? delta : (relative ?? Infinity);
  const trend = Math.abs(change) + Number.EPSILON < 0.05 ? 'flat'
    : (rate ? change > 0 : change < 0) ? 'improved' : 'regressed';
  return { [key]: delta, deltaPct: relative === null ? null : round2(relative * 100), trend };
}

function aggregatePrDeliveryMetrics(orders, { nowMs = Date.now(), windowHours = DEFAULT_WINDOW_HOURS } = {}) {
  const unique = new Map();
  for (const order of orders) {
    if (!order || excluded(order)) continue;
    const receipt = mergeReceipt(order);
    if (!receipt || receipt.mergedMs > nowMs) continue;
    const key = `${receipt.repo}#${receipt.prNumber}`;
    const prior = unique.get(key);
    if (!prior || receipt.rank < prior.rank || (receipt.rank === prior.rank && (
      receipt.mergedMs > prior.mergedMs
      || (receipt.mergedMs === prior.mergedMs && time(order.createdAt) < time(prior.order.createdAt))
    ))) unique.set(key, { ...receipt, order });
  }
  const currentOrders = [];
  const previousOrders = [];
  const windowMs = windowHours * HOUR_MS;
  for (const record of unique.values()) {
    if (record.mergedMs >= nowMs - windowMs) currentOrders.push(record);
    else if (record.mergedMs >= nowMs - 2 * windowMs) previousOrders.push(record);
  }
  const current = summarize(currentOrders, nowMs);
  const previous = summarize(previousOrders, nowMs);
  return {
    windowHours,
    current,
    previous,
    comparison: {
      totalP50: compare(current.totalMs.p50Ms, previous.totalMs.p50Ms),
      totalP90: compare(current.totalMs.p90Ms, previous.totalMs.p90Ms),
      reviewReworkP50: compare(current.reviewReworkMs.p50Ms, previous.reviewReworkMs.p50Ms),
      firstPassRate: compare(current.firstPassRate, previous.firstPassRate, true),
    },
  };
}

function canAccessWorkspace(member, hostId, workspaceId, repo, { nodeMap, hbMap }) {
  const node = nodeMap.get(hostId);
  if (node?.enabled === false || !canMemberAccessAgentNode(member, hostId, node)) return false;
  const workspaces = hbMap.get(hostId)?.workspaceTree || [];
  const visible = filterWorkspacesForMember(workspaces, member, node);
  if (workspaceId) {
    const hidden = node?.hiddenWorkspaces?.[member.memberId];
    if (member.role !== 'owner' && Array.isArray(hidden) && hidden.map(String).includes(String(workspaceId))) return false;
  }
  const matches = (ws) => repoOf(ws?.git?.repo) === repo;
  return !repo || !workspaces.some(matches) || visible.some(matches);
}

function sessionBindings(session) {
  if (session.kind !== 'room') return [[session.hostId, session.workspaceId]];
  return (session.participants || []).map((id) => {
    const config = session.participantConfigs?.[id];
    return [config?.hostId || id, config?.workspaceId];
  });
}

function canAccessTelemetrySession(member, session, scope) {
  const bindings = sessionBindings(session);
  return !session.hidden && !INTERNAL_ROLES.includes(session.sessionRole) && bindings.length > 0
    && bindings.every(([id, workspace]) => canAccessWorkspace(member, id, workspace, '', scope));
}

function orderBindings(order) {
  const nodeBindings = (nodes) => Object.entries(nodes || {}).map(([id, value]) => [value?.hostId || id, value?.workspaceId]);
  return [
    [order.targetHostId, order.targetWorkspaceId], [order.verifierHostId],
    ...(order.targetHostIds || []).map((id) => [id]),
    ...(order.targets || []).map((target) => [target?.hostId, target?.workspaceId]),
    ...nodeBindings(order.nodes), ...nodeBindings(order.configSnapshot?.nodes),
  ].filter(([id]) => id);
}

function stalledFromSnapshot({ repos, pullRequests }, nowMs) {
  const unavailable = { stalledOpenPrCount: null, stalledOpenPrReason: 'patrol_incomplete' };
  if (!repos.length) return { ...unavailable, stalledOpenPrReason: 'no_visible_repos' };
  let count = 0;
  let oldestSnapshot = Infinity;
  const byRepo = new Map();
  for (const pr of pullRequests) {
    if (!byRepo.has(pr.repo)) byRepo.set(pr.repo, []);
    byRepo.get(pr.repo).push(pr);
  }
  for (const repo of repos) {
    const checkedAt = time(repo.lastCompleteAt);
    const prs = byRepo.get(repo.repo) || [];
    if (repo.readbackState !== READBACK_STATES.COMPLETE || repo.truncated || !(checkedAt <= nowMs)
      || repo.openPrCount !== prs.length || new Set(prs.map((pr) => pr.prNumber)).size !== prs.length) return unavailable;
    for (const pr of prs) {
      const created = time(pr.prCreatedAt);
      if (!positiveInt(pr.prNumber) || !(created <= checkedAt) || pr.lastObservedAt !== repo.lastCompleteAt) return unavailable;
      if (nowMs - created > 2 * HOUR_MS) count++;
    }
    oldestSnapshot = Math.min(oldestSnapshot, checkedAt);
  }
  return { stalledOpenPrCount: count, stalledOpenPrReason: null, stalledOpenPrAsOf: new Date(oldestSnapshot).toISOString() };
}

function authorizedMetricRepos(scope, repoFilter) {
  if (repoFilter && !scope.repos.includes(repoFilter)) {
    throw Object.assign(new Error('This repository is not registered in an accessible GitHub workspace.'), { status: 403, code: 'FORBIDDEN' });
  }
  return new Set(repoFilter ? [repoFilter] : scope.repos);
}

async function loadDeliveryMetricOrders({ store, member, scope, repoFilter }) {
  const repos = authorizedMetricRepos(scope, repoFilter);
  const owners = scope.accessibleSessions.filter((session) => isOperationalWorkOrderOwner(session)
    && canAccessTelemetrySession(member, session, scope));
  const summaries = await Promise.all(owners.map(async (session) => {
    const orders = await store.listWorkOrders(session.sessionId, 200, { includeAll: true, projection: 'summary', allowBlobRead: false });
    return orders.flatMap((order) => {
      if (!order || excluded(order)) return [];
      const repo = projectRepo(order, session) || mergeReceipt(order, session)?.repo || '';
      if (repo ? !repos.has(repo) : repoFilter) return [];
      const allowed = ([id, workspace]) => canAccessWorkspace(member, id, workspace, repo, scope);
      const bindings = orderBindings(order);
      if (!bindings.length || !bindings.every(allowed) || !sessionBindings(session).every(allowed)) return [];
      return [{ ...order, projectRepo: repo }];
    });
  }));
  return summaries.flat();
}

async function loadPrDeliveryMetrics({
  store, member, nowMs = Date.now(), windowHours = DEFAULT_WINDOW_HOURS, repoFilter = '', scope, orders,
}) {
  scope ||= await discoverAuthorizedVisibleRepos(store, member, { nowMs });
  if (!authorizedMetricRepos(scope, repoFilter).size) {
    return {
      ...aggregatePrDeliveryMetrics([], { nowMs, windowHours }),
      stalledOpenPrCount: null, stalledOpenPrReason: 'no_visible_repos',
    };
  }
  const summaries = orders || loadDeliveryMetricOrders({ store, member, scope, repoFilter });
  const patrol = readPrGovernanceSnapshot({ store, member, nowMs, repoFilter, openPrAgesOnly: true, scope })
    .then((snapshot) => stalledFromSnapshot(snapshot, nowMs), (error) => {
      if (error?.status === 403) throw error;
      console.warn('[pr-metrics] Patrol cache unavailable.', error?.name);
      return { stalledOpenPrCount: null, stalledOpenPrReason: 'patrol_unavailable' };
    });
  const [rows, stalled] = await Promise.all([summaries, patrol]);
  return { ...aggregatePrDeliveryMetrics(rows.filter((order) => order.projectRepo), { nowMs, windowHours }), ...stalled };
}

module.exports = {
  aggregatePrDeliveryMetrics, loadPrDeliveryMetrics, loadDeliveryMetricOrders, authorizedMetricRepos,
  canAccessTelemetrySession, canAccessWorkspace, sessionBindings, DEFAULT_WINDOW_HOURS, MAX_WINDOW_HOURS,
};
