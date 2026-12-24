'use strict';

const { createHash } = require('node:crypto');
const { normalizeFindingCategory } = require('./criticAcceptance');
const { CONTROL_PLANES, METAMONITOR_STATE_KEY, PLANE_STATES } = require('./factoryMetamonitor');
const { normalizeRepo } = require('./githubAuth');
const {
  loadPrDeliveryMetrics, loadDeliveryMetricOrders, authorizedMetricRepos,
  canAccessTelemetrySession, canAccessWorkspace, sessionBindings,
} = require('./prDeliveryMetrics');
const { discoverAuthorizedVisibleRepos, filterWorkspacesForMember, registeredWorkspaceRepo } = require('./prGovernancePatrol');
const { PROJECT_COORDINATOR_ROLE } = require('./protocol');
const { roomSweepSignal } = require('./roomSweepDeadline');
const { summarizeReasoningTelemetry } = require('./superMasterReasoning');
const { summarizeToolTelemetry } = require('./toolTelemetry');

const HOUR_MS = 3600000;
const DEFAULT_WINDOW_HOURS = 168;
const SNAPSHOT_COOLDOWN_MS = 24 * HOUR_MS;
const HISTORY_LIMIT = 12;
const STAGES = ['codingMs', 'waitVerifyMs', 'reviewReworkMs', 'releaseMs'];
const DIMENSIONS = ['performance', 'cost_efficiency_rework', 'reliability'];
const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'totalTokens', 'cachedInputTokens', 'reasoningTokens'];
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ordered = (values) => values.map((value) => JSON.stringify(value)).sort();
const repoOf = (value) => normalizeRepo(typeof value === 'string' ? value : value?.repo);
const ordinal = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const finite = (value) => Number.isFinite(value) && value >= 0 ? value : null;
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
const round = (value) => Number(value.toFixed(4));
const mean = (values) => values.length ? round(values.reduce((sum, value) => sum + value, 0) / values.length) : null;
const latestFirst = (a, b) => ordinal(b.updatedAt || '', a.updatedAt || '') || ordinal(a.sessionId, b.sessionId);

function isSessionInRepo(session, member, scope, repoFilter) {
  const declared = repoOf(session.projectRepo);
  if (declared && (!scope.repos.includes(declared) || (repoFilter && declared !== repoFilter))) return false;
  const repo = repoFilter || declared;
  if (!repo) return true;
  return sessionBindings(session).every(([hostId, workspaceId]) => {
    const workspaces = filterWorkspacesForMember(scope.hbMap.get(hostId)?.workspaceTree, member, scope.nodeMap.get(hostId));
    if (!repoFilter) return canAccessWorkspace(member, hostId, workspaceId, repo, scope);
    // Never use a session's writable projectRepo alone as evidence of its workspace.
    return workspaces.some((ws) => (workspaceId ? ws?.workspaceId === workspaceId : Boolean(declared))
      && registeredWorkspaceRepo(ws) === repo);
  });
}

function baselineScopeFor(member, scope, authorizedSessions, repoFilter, windowHours) {
  // Store under a stable key, but never return a snapshot across a visibility change.
  const hostIds = [...new Set([...scope.hbMap.keys(), ...scope.nodeMap.keys()])]
    .filter((id) => canAccessWorkspace(member, id, '', '', scope));
  const hosts = hostIds.map((id) => {
    const node = scope.nodeMap.get(id);
    const workspaces = scope.hbMap.get(id)?.workspaceTree || [];
    return [id, ordered(workspaces.filter(Boolean).map((ws) => [ws.workspaceId, repoOf(ws.git?.repo), registeredWorkspaceRepo(ws)])),
      member.role === 'owner' ? [] : [...(node?.hiddenWorkspaces?.[member.memberId] || [])].sort()];
  });
  const policy = hash([member.role, [...(member.allowedHosts || [])].sort(), scope.repos, ordered(hosts)]);
  const sessions = authorizedSessions.map((s) => ({
    created: Date.parse(s.createdAt),
    binding: JSON.stringify([s.sessionId, s.memberId, Boolean(s.isSuperMaster),
      s.kind || '', repoOf(s.projectRepo), ordered(sessionBindings(s)),
      ...(s.sessionRole === PROJECT_COORDINATOR_ROLE ? [PROJECT_COORDINATOR_ROLE] : [])]),
  })).sort((a, b) => ordinal(a.binding, b.binding));
  return {
    key: `!telemetry-flywheel:${hash([member.memberId, repoFilter, windowHours])}`,
    visibilityAt: (at) => {
      const cutoff = Date.parse(at);
      return hash([policy, sessions.filter(({ created }) => created < cutoff).map(({ binding }) => binding)]);
    },
  };
}

function recent(value, sinceMs, nowMs) {
  const time = Date.parse(value);
  return time >= sinceMs && time <= nowMs;
}

function reviewRounds(order) {
  const recorded = count(order.reviewMetrics?.reviewRounds);
  if (recorded !== null) return recorded;
  // Legacy verificationAttempts counts rejections, not a pending or accepted round.
  const attempts = count(order.verificationAttempts);
  if (attempts === null) return 0;
  const rounds = attempts + Number(order.verificationStatus === 'verified');
  return count(rounds) ?? 0;
}

function summarizeReviewFriction(orders, messages, sinceMs, nowMs) {
  const sample = orders.filter((order) => recent(order.updatedAt || order.createdAt, sinceMs, nowMs));
  const rounds = [];
  const repeats = new Map();
  let reworked = 0;
  let escalatedCount = 0;
  let totalRepeatCategoryBlocks = 0;
  for (const order of sample) {
    const metrics = order.reviewMetrics;
    const reviewed = reviewRounds(order);
    if (reviewed) rounds.push(reviewed);
    const repeatCount = count(metrics?.repeatCategoryBlockCount) || 0;
    totalRepeatCategoryBlocks += repeatCount;
    if (reviewed > 1 || repeatCount || order.verificationReworkPending || order.status === 'reworking') reworked++;
    if (order.verificationStatus === 'escalated') escalatedCount++;
    // The ledger keeps a cumulative count but only the most recent round's category labels.
    if (repeatCount && Array.isArray(metrics.lastRoundRepeatCategories)) {
      for (const category of new Set(metrics.lastRoundRepeatCategories.map(normalizeFindingCategory).filter(Boolean))) {
        repeats.set(category, (repeats.get(category) || 0) + 1);
      }
    }
  }
  const turns = messages.filter((row) => row.role === 'assistant' && row.reasoningMeta);
  const tokenUsage = {};
  let stepSampledTurns = 0;
  let turnsWithSubagents = 0;
  const subagentStepsList = [];
  let maxSubagentSteps = 0;
  let totalLeaseRenewals = 0;
  let totalNonConvergingStreaks = 0;
  const subagentStepsByRole = {};
  for (const { reasoningMeta } of turns) {
    for (const key of TOKEN_FIELDS) {
      const value = count(reasoningMeta.tokenUsage?.[key]);
      if (value !== null) tokenUsage[key] = (tokenUsage[key] || 0) + value;
    }
    const stepStats = reasoningMeta.stepStats;
    if (stepStats && typeof stepStats === 'object') {
      stepSampledTurns++;
      const subCount = count(stepStats.subagentCount) || 0;
      const totalSubSteps = count(stepStats.totalSubagentSteps) || 0;
      if (subCount > 0 || totalSubSteps > 0) {
        turnsWithSubagents++;
        subagentStepsList.push(totalSubSteps);
      }
      maxSubagentSteps = Math.max(maxSubagentSteps, count(stepStats.maxSubagentSteps) || 0);
      totalLeaseRenewals += count(stepStats.leaseRenewals) || 0;
      totalNonConvergingStreaks += count(stepStats.nonConvergingStreaks) || 0;
      if (stepStats.subagentStepsByRole && typeof stepStats.subagentStepsByRole === 'object') {
        for (const role of ['critic', 'explore', 'implementation', 'general']) {
          const val = count(stepStats.subagentStepsByRole[role]);
          if (val) subagentStepsByRole[role] = (subagentStepsByRole[role] || 0) + val;
        }
      }
    }
  }
  return {
    workOrderCount: sample.length,
    reviewedCount: rounds.length,
    reworkRate: sample.length ? round(reworked / sample.length) : null,
    avgReviewRounds: mean(rounds),
    totalRepeatCategoryBlocks,
    topRepeatCategories: Array.from(repeats, ([category, count]) => ({ category, count }))
      .sort((a, b) => b.count - a.count || ordinal(a.category, b.category)).slice(0, 5),
    escalatedCount,
    avgToolCalls: mean(turns.map((row) => count(row.reasoningMeta.toolCalls)).filter((v) => v !== null)),
    avgTurnDurationMs: mean(turns.map((row) => finite(row.reasoningMeta.durationMs ?? row.durationMs)).filter((v) => v !== null)),
    ...(Object.keys(tokenUsage).length ? { tokenUsage } : {}),
    ...(stepSampledTurns > 0 ? {
      stepBaseline: {
        sampledTurns: stepSampledTurns,
        turnsWithSubagents,
        avgSubagentSteps: mean(subagentStepsList),
        maxSubagentSteps,
        totalLeaseRenewals,
        totalNonConvergingStreaks,
        subagentStepsByRole,
      },
    } : {}),
  };
}

async function readToolHealth(store, sessions, sinceMs, nowMs) {
  const selected = sessions.filter((s) => Date.parse(s.updatedAt) >= sinceMs).sort(latestFirst);
  let truncated = selected.length > 20;
  const projections = [];
  const signal = roomSweepSignal() || AbortSignal.timeout(12000);
  for (let i = 0; i < Math.min(selected.length, 20); i += 4) {
    const pages = await Promise.all(selected.slice(i, Math.min(i + 4, 20)).map(async (session) => ({
      hosts: new Set(sessionBindings(session).map(([id]) => id)),
      rows: await store.listToolTelemetryMessages(session.sessionId, 41, signal),
    })));
    for (const { hosts, rows } of pages) {
      if (rows.length > 40 && Date.parse(rows[40].createdAt) >= sinceMs) truncated = true;
      projections.push(...rows.slice(0, 40).filter((row) => row.toolTelemetryJson
        && hosts.has(row.toolTelemetryHost) && recent(row.createdAt, sinceMs, nowMs)));
    }
  }
  const { totals, topFailing, topSlow, sampledTurns, partialTurns, subagent } = summarizeToolTelemetry(projections);
  return {
    totalCalls: totals.calls, failureRate: totals.failureRate, actionableFailureRate: totals.actionableFailureRate,
    actionableFailures: totals.actionableFailures, failureKinds: totals.failureKinds,
    topFailing: topFailing.slice(0, 5), topSlow: topSlow.slice(0, 5),
    sampledTurns, partialTurns, truncated,
    ...(subagent?.sampledTurns > 0 ? {
      subagent: {
        totalCalls: subagent.totals.calls,
        failureRate: subagent.totals.failureRate,
        actionableFailureRate: subagent.totals.actionableFailureRate,
        actionableFailures: subagent.totals.actionableFailures,
        topFailing: subagent.topFailing.slice(0, 5),
        topSlow: subagent.topSlow.slice(0, 5),
        sampledTurns: subagent.sampledTurns,
        partialTurns: subagent.partialTurns,
      },
    } : {}),
  };
}

async function readReasoning(store, member, sessions, sinceMs, nowMs) {
  const selected = sessions.filter((s) => s.memberId === member.memberId
    && (s.isSuperMaster || s.sessionRole === PROJECT_COORDINATOR_ROLE)).sort(latestFirst);
  const pages = await Promise.all(selected.slice(0, 4)
    .map((s) => store.listMessagePage(s.sessionId, { limit: 100, readOnly: true })));
  const messages = pages.flatMap((page, i) => {
    const hosts = new Set(sessionBindings(selected[i]).map(([id]) => id));
    return (page?.messages || []).filter((row) => !row.hidden && !row.workOrderWait
      && (!row.senderHostId || hosts.has(row.senderHostId)) && recent(row.createdAt, sinceMs, nowMs));
  });
  const summary = summarizeReasoningTelemetry(messages);
  return {
    messages,
    reasoning: {
      ...summary, ttftP50: summary.ttftMs.p50, durationP95: summary.durationMs.p95,
      truncated: selected.length > 4 || pages.some((page) => page?.unavailable
        || (page?.hasMore && Date.parse(page.messages[0]?.createdAt) >= sinceMs)),
    },
  };
}

async function readFactoryHealth(store, member, repoFilter) {
  // Persisted factory alerts are global and have no repo-scoped projection.
  if (member.role !== 'owner' || repoFilter) return { status: 'unavailable' };
  const { value } = await store.getProtocolProbe(METAMONITOR_STATE_KEY) || {};
  if (!Object.values(PLANE_STATES).includes(value?.overallStatus)) return { status: 'unavailable' };
  const open = (value.alerts?.active || []).filter((row) => row.status === 'open' && row.severity === 'P0'
    && CONTROL_PLANES.includes(row.plane));
  return {
    status: value.overallStatus,
    openP0Count: open.length,
    openP0Planes: CONTROL_PLANES.filter((plane) => open.some((row) => row.plane === plane)),
    degradedPlanes: CONTROL_PLANES.flatMap((plane) => {
      const state = value.planeStates?.[plane]?.state;
      return state !== PLANE_STATES.HEALTHY && Object.values(PLANE_STATES).includes(state) ? [{ plane, state }] : [];
    }),
  };
}

function baselineMetrics({ prDelivery, reviewFriction, toolHealth, reasoning, factoryHealth }) {
  const pr = prDelivery.current;
  return {
    mergedCount: pr.mergedCount,
    totalP50Ms: pr.totalMs.p50Ms,
    ...Object.fromEntries(STAGES.map((stage) => [`${stage.slice(0, -2)}P50Ms`, pr[stage].p50Ms])),
    firstPassRate: pr.firstPassRate,
    reworkRate: reviewFriction.reworkRate,
    repeatCategoryBlocks: reviewFriction.totalRepeatCategoryBlocks,
    slowToolP95Ms: toolHealth.topSlow[0]?.p95Ms ?? null,
    actionableToolFailureRate: toolHealth.totalCalls ? toolHealth.actionableFailureRate : null,
    overProvisionedRate: reasoning.sampleCount ? reasoning.overProvisionedRate : null,
    factoryOpenP0Count: factoryHealth.openP0Count ?? null,
  };
}

function visibleHistory(slot, { visibilityAt }, nowMs) {
  if (slot?.value?.version !== 1) return [];
  return slot.value.history.filter((entry) => Date.parse(entry.capturedAt) <= nowMs
    && entry.visibility === visibilityAt(entry.capturedAt)).slice(0, HISTORY_LIMIT);
}

const publicSnapshot = ({ visibility, ...snapshot }) => snapshot;

function compareBaseline(metrics, baseline) {
  if (!baseline) return null;
  const changes = {};
  for (const [metric, current] of Object.entries(metrics)) {
    const previous = finite(baseline.metrics[metric]);
    if (finite(current) !== null && previous !== null) {
      changes[metric] = { previous, current, delta: round(current - previous) };
    }
  }
  return { capturedAt: baseline.capturedAt, changes };
}

function rankBottlenecks(metrics, baseline, details) {
  const rows = [];
  const add = (metric, priority, threshold, minRegression, { lowerIsWorse = false, ...anchor } = {}) => {
    const value = metrics[metric];
    if (finite(value) === null) return;
    const change = baseline?.changes[metric] || null;
    const direction = lowerIsWorse ? -1 : 1;
    const hotspot = direction * (value - threshold) > 0;
    const regressed = change && direction * change.delta >= minRegression
      && (threshold < 1 || Math.abs(change.delta) >= change.previous * 0.1);
    if (!hotspot && !regressed) return;
    const score = Math.max(hotspot ? 1 + Math.abs(value - threshold) / (threshold || 1) : 0,
      regressed ? 1 + Math.abs(change.delta) / (threshold || 1) : 0);
    rows.push({ metric, priority, dimension: DIMENSIONS[priority - 1], value, threshold, deltaVsLastBaseline: change, ...anchor, score });
  };
  add('totalP50Ms', 1, HOUR_MS, 5 * 60000);
  for (const prefix of STAGES.map((stage) => stage.slice(0, -2))) add(`${prefix}P50Ms`, 1, 30 * 60000, 5 * 60000);
  add('slowToolP95Ms', 1, 5000, 1000, { tool: details.toolHealth.topSlow[0]?.tool });
  add('firstPassRate', 2, 0.8, 0.05, { lowerIsWorse: true });
  add('repeatCategoryBlocks', 2, 0, 1, { category: details.reviewFriction.topRepeatCategories[0]?.category });
  add('overProvisionedRate', 2, 0.2, 0.05);
  add('actionableToolFailureRate', 3, 0.05, 0.02);
  add('factoryOpenP0Count', 3, 0, 1, { planes: details.factoryHealth.openP0Planes });
  return rows.sort((a, b) => a.priority - b.priority || b.score - a.score || ordinal(a.metric, b.metric))
    .slice(0, 3).map(({ score, ...row }) => row);
}

async function loadTelemetryFlywheel({ store, member, nowMs = Date.now(), windowHours = DEFAULT_WINDOW_HOURS, repoFilter = '' }) {
  const scope = await discoverAuthorizedVisibleRepos(store, member, { nowMs });
  authorizedMetricRepos(scope, repoFilter);
  const authorized = scope.accessibleSessions
    .filter((s) => Date.parse(s.createdAt) < nowMs && canAccessTelemetrySession(member, s, scope));
  const sessions = authorized.filter((s) => isSessionInRepo(s, member, scope, repoFilter));
  const baselineScope = baselineScopeFor(member, scope, authorized, repoFilter, windowHours);
  const sinceMs = nowMs - windowHours * HOUR_MS;
  const orders = loadDeliveryMetricOrders({ store, member, scope: { ...scope, accessibleSessions: authorized }, repoFilter });
  const [prDelivery, reviewOrders, toolHealth, { reasoning, messages }, factoryHealth, slot] = await Promise.all([
    loadPrDeliveryMetrics({ store, member, nowMs, windowHours, repoFilter, scope, orders }),
    orders,
    readToolHealth(store, sessions, sinceMs, nowMs),
    readReasoning(store, member, sessions, sinceMs, nowMs),
    readFactoryHealth(store, member, repoFilter),
    store.getProtocolProbe(baselineScope.key),
  ]);
  const reviewFriction = summarizeReviewFriction(reviewOrders, messages, sinceMs, nowMs);
  const details = { prDelivery, reviewFriction, toolHealth, reasoning, factoryHealth };
  const baselineHistory = visibleHistory(slot, baselineScope, nowMs).map(publicSnapshot);
  const metrics = baselineMetrics(details);
  const deltaVsLastBaseline = compareBaseline(metrics, baselineHistory[0]);
  const report = {
    windowHours, repo: repoFilter || null, since: new Date(sinceMs).toISOString(), until: new Date(nowMs).toISOString(),
    ...details, bottlenecks: rankBottlenecks(metrics, deltaVsLastBaseline, details), deltaVsLastBaseline, baselineHistory,
  };
  const dreamingSessions = sessions.filter((s) => s.memberId === member.memberId).sort(latestFirst).slice(0, 4)
    .map((s) => ({ sessionId: s.sessionId, hostId: s.hostId || '', kind: s.kind || 'direct' }));
  return { report, baselineScope, dreamingSessions };
}

function prepareTelemetryBaseline({ report, baselineScope }, source) {
  const capturedAt = report.until;
  const snapshot = { capturedAt, source, metrics: baselineMetrics(report), visibility: baselineScope.visibilityAt(capturedAt) };
  // Also keep twelve snapshots well below one Azure Table string property's UTF-16 limit.
  if (Buffer.byteLength(JSON.stringify(snapshot)) >= 2400) throw new RangeError('Flywheel snapshot exceeds its byte budget.');
  return snapshot;
}

async function persistTelemetryBaseline(store, baselineScope, snapshot) {
  const { capturedAt, source } = snapshot;
  if (snapshot.visibility !== baselineScope.visibilityAt(capturedAt)) return { created: false, snapshot: null };
  const capturedMs = Date.parse(capturedAt);
  for (let attempt = 0; attempt < 6; attempt++) {
    roomSweepSignal()?.throwIfAborted();
    const slot = await store.getProtocolProbe(baselineScope.key);
    const history = visibleHistory(slot, baselineScope, Infinity);
    const latest = slot?.value?.history?.[0];
    if (Date.parse(latest?.capturedAt) > capturedMs && (source === 'manual' || history[0] !== latest)) {
      return { created: false, snapshot: null };
    }
    const prior = history.find((row) => (source !== 'weekly_dreaming' || row.source === source)
      && Math.abs(capturedMs - Date.parse(row.capturedAt)) < SNAPSHOT_COOLDOWN_MS);
    if (prior) return { created: false, snapshot: publicSnapshot(prior) };
    // A confirmed weekly dispatch may finish after a newer manual capture. Keep both in sample-time order.
    const entries = [snapshot, ...history].sort((a, b) => ordinal(b.capturedAt, a.capturedAt)).slice(0, HISTORY_LIMIT);
    if (!entries.includes(snapshot)) return { created: false, snapshot: null };
    const value = { version: 1, history: entries };
    if (await store.saveProtocolProbe(baselineScope.key, slot?.etag, value)) return { created: true, snapshot: publicSnapshot(snapshot) };
  }
  throw new Error('Concurrent flywheel baseline capture exceeded storage retries.');
}

function captureTelemetryBaseline(store, flywheel, source) {
  return persistTelemetryBaseline(store, flywheel.baselineScope, prepareTelemetryBaseline(flywheel, source));
}

function compactFlywheelForDreaming(report) {
  const pr = report.prDelivery.current;
  const baseline = report.deltaVsLastBaseline;
  return {
    prStageP50Ms: Object.fromEntries(STAGES.map((stage) => [stage, pr[stage].p50Ms])),
    firstPassRate: pr.firstPassRate,
    slowTools: report.toolHealth.topSlow.map((row) => [row.tool, row.p95Ms]),
    failingTools: report.toolHealth.topFailing.map((row) => [row.tool, row.actionableFailures]),
    repeatCategories: report.reviewFriction.topRepeatCategories.map((row) => [row.category, row.count]),
    openP0Planes: report.factoryHealth.openP0Planes || [],
    bottlenecks: report.bottlenecks.map((row) => [row.metric, row.value]),
    deltaVsLastBaseline: baseline && {
      capturedAt: baseline.capturedAt,
      changes: Object.fromEntries(Object.entries(baseline.changes).map(([metric, change]) => [metric, change.delta])),
    },
  };
}

module.exports = {
  DEFAULT_WINDOW_HOURS, SNAPSHOT_COOLDOWN_MS, loadTelemetryFlywheel, compactFlywheelForDreaming,
  captureTelemetryBaseline, prepareTelemetryBaseline, persistTelemetryBaseline,
};
