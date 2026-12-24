import { SUBAGENT_ROLES, classifySubagentRole } from './runawayGuard.mjs';

export function createSubagentStepCounter() {
  const active = new Map();
  let subagentCount = 0;
  let archivedSteps = 0;
  let maxSubagentSteps = 0;
  let maxCriticSubagentSteps = 0;
  let criticRounds = 0;
  const archivedByRole = {};
  const seen = new Set();

  const finishKey = (key) => {
    const entry = active.get(key);
    if (!entry) return;
    archivedSteps += entry.steps;
    archivedByRole[entry.role] = (archivedByRole[entry.role] || 0) + entry.steps;
    active.delete(key);
  };

  return {
    observe(event) {
      if (!event || typeof event !== 'object') return;
      const key = String(event.subId || event.label || '').trim();
      if (!key) return;
      if (event.type === 'completed' || event.type === 'failed') {
        finishKey(key);
        return;
      }
      if (event.type !== 'started' && event.type !== 'step') return;
      const role = typeof event.isCritic === 'boolean' && event.isCritic
        ? 'critic'
        : classifySubagentRole(event.label, event.agentType);
      if (!active.has(key)) {
        if (active.size >= 64) finishKey(active.keys().next().value);
        active.set(key, { role, steps: 0, started: false });
      }
      const entry = active.get(key);
      if (!seen.has(key)) {
        seen.add(key);
        subagentCount += 1;
      }
      if (event.type === 'started') {
        if (!entry.started) {
          entry.started = true;
          if (role === 'critic') criticRounds += 1;
        }
        return;
      }
      const steps = Number.isSafeInteger(event.steps) && event.steps > entry.steps ? event.steps : entry.steps;
      entry.steps = steps;
      if (steps > maxSubagentSteps) maxSubagentSteps = steps;
      if (role === 'critic' && steps > maxCriticSubagentSteps) maxCriticSubagentSteps = steps;
    },
    stats(rootToolCalls = 0) {
      let totalSubagentSteps = archivedSteps;
      const byRoleAcc = { ...archivedByRole };
      for (const entry of active.values()) {
        totalSubagentSteps += entry.steps;
        byRoleAcc[entry.role] = (byRoleAcc[entry.role] || 0) + entry.steps;
      }
      const subagentStepsByRole = {};
      for (const role of SUBAGENT_ROLES) {
        if (byRoleAcc[role] > 0) subagentStepsByRole[role] = byRoleAcc[role];
      }
      return {
        rootToolCalls: Math.max(0, Number(rootToolCalls) || 0),
        subagentCount,
        totalSubagentSteps,
        maxSubagentSteps,
        maxCriticSubagentSteps,
        criticRounds,
        leaseRenewals: 0,
        budgetRenewals: 0,
        containedSubagents: 0,
        maxZeroProgressWindows: 0,
        nonConvergingStreaks: 0,
        checkpointsEmitted: 0,
        ...(Object.keys(subagentStepsByRole).length ? { subagentStepsByRole } : {}),
      };
    },
  };
}

export function recordSubagentToolTrace(subagentToolTrace, event, passiveCounter = null) {
  passiveCounter?.observe?.(event);
  if (!subagentToolTrace || !event?.callId) return;
  const id = `${event.subId || event.label || 'sub'}:${event.callId}`;
  if (event.type === 'step') {
    subagentToolTrace.record({ id, name: event.toolName, phase: 'start', at: event.at ?? Date.now() });
  } else if (event.type === 'tool_finish') {
    subagentToolTrace.record({
      id,
      name: event.toolName,
      phase: 'finish',
      success: event.success ?? (event.outcomeKind !== 'error'),
      errorKind: event.errorKind,
      at: event.at ?? Date.now(),
    });
  }
}

export function buildTurnStepTelemetry(runawayGuard, subagentToolTrace, { passiveCounter = null, rootToolCalls = 0 } = {}) {
  const snap = runawayGuard?.snapshot?.() || null;
  const runaway = snap && (snap.breach || snap.alerts.some((a) => a.stage !== 'progress_info')) ? snap : null;
  const guardStats = snap?.stats || passiveCounter?.stats?.(rootToolCalls) || null;
  const hasStepActivity = Boolean(guardStats && (
    guardStats.rootToolCalls > 0
    || guardStats.subagentCount > 0
    || guardStats.totalSubagentSteps > 0
  ));
  const stepStats = hasStepActivity ? {
    rootToolCalls: guardStats.rootToolCalls,
    subagentCount: guardStats.subagentCount,
    totalSubagentSteps: guardStats.totalSubagentSteps,
    maxSubagentSteps: guardStats.maxSubagentSteps,
    maxCriticSubagentSteps: guardStats.maxCriticSubagentSteps,
    criticRounds: guardStats.criticRounds,
    leaseRenewals: guardStats.leaseRenewals,
    budgetRenewals: guardStats.budgetRenewals,
    containedSubagents: guardStats.containedSubagents,
    maxZeroProgressWindows: guardStats.maxZeroProgressWindows,
    nonConvergingStreaks: guardStats.nonConvergingStreaks,
    checkpointsEmitted: guardStats.checkpointsEmitted,
    ...(Object.keys(guardStats.subagentStepsByRole || {}).length
      ? { subagentStepsByRole: guardStats.subagentStepsByRole }
      : {}),
  } : null;
  const subagentExecTelemetry = subagentToolTrace?.telemetry?.();
  const subagentTraceSummary = subagentToolTrace?.summary?.();
  const hasSubagentTools = Boolean(subagentExecTelemetry?.toolBreakdown?.length);
  return {
    ...(runaway ? { runaway } : {}),
    ...(stepStats ? { stepStats } : {}),
    ...(hasSubagentTools ? {
      subagentToolBreakdown: subagentExecTelemetry.toolBreakdown,
      ...(subagentExecTelemetry.toolBreakdownTruncated || subagentTraceSummary?.traceIncomplete
        ? { subagentToolBreakdownTruncated: true }
        : {}),
    } : {}),
  };
}
