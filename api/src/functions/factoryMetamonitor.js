'use strict';

const { app } = require('@azure/functions');
const { isPollingMonitoringEnabled } = require('../lib/pollingMonitorConfig');
const { authenticateMemberRequest } = require('../lib/auth');
const { redact } = require('../lib/anomalyInbox');
const { withRoomSweepDeadline } = require('../lib/roomSweepDeadline');
const { getStore } = require('../lib/store');
const { FACTORY_TICK_LEASE_MS, runFactoryMetamonitorTick } = require('../lib/factoryMetamonitorTick');
const {
  CONTROL_PLANES,
  PLANE_STATES,
  METAMONITOR_INTERVAL_MS,
  evaluateFactoryHealth,
  runFactoryMetamonitor,
  readFactoryMetamonitorHeartbeat,
} = require('../lib/factoryMetamonitor');

const NO_STORE = Object.freeze({ 'Cache-Control': 'no-store' });

function reply(status, jsonBody) {
  return { status, headers: NO_STORE, jsonBody };
}

function resolveStoreSafe(store, env) {
  if (store) return { ok: true, store };
  try {
    return { ok: true, store: getStore(env) };
  } catch (error) {
    return { ok: false, error: redact(error?.message || 'Storage unavailable', 240) };
  }
}

function authorizeOwner(request, env = process.env) {
  const member = authenticateMemberRequest(request, env);
  if (!member) return { ok: false, response: reply(401, { error: 'Unauthorized', code: 'UNAUTHORIZED' }) };
  if (member.role !== 'owner') {
    return { ok: false, response: reply(403, { error: 'Owner role is required for factory metamonitor.', code: 'FORBIDDEN' }) };
  }
  return { ok: true, member };
}

function factoryInspectionOptions(store, env, nowMs) {
  return { store, env, nowMs, cadencePollingPaused: !isPollingMonitoringEnabled(env) };
}

async function handleFactoryHealthGet(request, _context, { store, env = process.env, nowMs } = {}) {
  const auth = authorizeOwner(request, env);
  if (!auth.ok) return auth.response;

  const url = new URL(request.url || 'http://localhost/', 'http://localhost');
  const plane = url.searchParams.get('plane') || '';
  if (plane && !CONTROL_PLANES.includes(plane)) {
    return reply(400, {
      error: `Invalid plane filter. Expected one of: ${CONTROL_PLANES.join(', ')}.`,
      code: 'INVALID_PLANE',
    });
  }
  const includeResolved = url.searchParams.get('includeResolved') === '1';

  const resolved = resolveStoreSafe(store, env);
  const effectiveNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (!resolved.ok) {
    return reply(200, {
      ok: false,
      overallStatus: PLANE_STATES.UNREADABLE,
      checkedAt: new Date(effectiveNow).toISOString(),
      readOnly: true,
      modelCalls: 0,
      sideEffectsDispatched: 0,
      publishTriggered: false,
      readError: resolved.error,
    });
  }
  const report = await evaluateFactoryHealth(factoryInspectionOptions(resolved.store, env, effectiveNow));

  const body = {
    ok: plane ? report.planes[plane].state === 'healthy' : report.ok,
    overallStatus: plane ? report.planes[plane].state : report.overallStatus,
    checkedAt: report.checkedAt,
    readOnly: true,
    modelCalls: 0,
    sideEffectsDispatched: 0,
    publishTriggered: false,
    owner: report.owner,
    ownerSessionId: report.ownerSessionId,
    planes: plane ? { [plane]: report.planes[plane] } : report.planes,
    alerts: plane ? report.alerts.filter((a) => a.plane === plane) : report.alerts,
    ...(includeResolved ? {
      resolvedAlerts: plane ? report.resolvedAlerts.filter((a) => a.plane === plane) : report.resolvedAlerts,
    } : {}),
    incompleteGoals: report.incompleteGoals,
    sla: report.sla,
    heartbeat: report.heartbeat,
    ...(report.stateReadError ? { stateReadError: report.stateReadError } : {}),
  };

  return reply(200, body);
}

async function handleFactoryHeartbeatGet(request, _context, { store, env = process.env, nowMs } = {}) {
  const auth = authorizeOwner(request, env);
  if (!auth.ok) return auth.response;
  const resolved = resolveStoreSafe(store, env);
  const effectiveNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (!resolved.ok) {
    return reply(200, {
      ok: false,
      metamonitorStatus: PLANE_STATES.UNREADABLE,
      stale: true,
      overallStatus: PLANE_STATES.UNREADABLE,
      readOnly: true,
      modelCalls: 0,
      sideEffectsDispatched: 0,
      publishTriggered: false,
      readError: resolved.error,
    });
  }
  const heartbeat = await readFactoryMetamonitorHeartbeat({ store: resolved.store, nowMs: effectiveNow, env });
  return reply(200, {
    ...heartbeat,
    readOnly: true,
    modelCalls: 0,
    sideEffectsDispatched: 0,
    publishTriggered: false,
  });
}

async function handleFactoryHealthCheckPost(request, _context, { store, env = process.env, nowMs } = {}) {
  const auth = authorizeOwner(request, env);
  if (!auth.ok) return auth.response;
  const resolved = resolveStoreSafe(store, env);
  const effectiveNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (!resolved.ok) {
    return reply(200, {
      ok: false,
      overallStatus: PLANE_STATES.UNREADABLE,
      checkedAt: new Date(effectiveNow).toISOString(),
      persisted: false,
      readOnly: true,
      modelCalls: 0,
      sideEffectsDispatched: 0,
      publishTriggered: false,
      readError: resolved.error,
    });
  }
  const result = await runFactoryMetamonitor({
    ...factoryInspectionOptions(resolved.store, env, effectiveNow),
    persist: true,
  });
  return reply(200, {
    ok: result.ok,
    overallStatus: result.overallStatus,
    checkedAt: result.checkedAt,
    persisted: result.persisted,
    readOnly: result.readOnly,
    modelCalls: 0,
    sideEffectsDispatched: 0,
    publishTriggered: false,
    owner: result.owner,
    ownerSessionId: result.ownerSessionId,
    planes: result.planes,
    alerts: result.alerts,
    openedAlerts: result.openedAlerts,
    deduplicatedAlerts: result.deduplicatedAlerts,
    incompleteGoals: result.incompleteGoals,
    sla: result.sla,
    heartbeat: result.heartbeat,
    ...(result.persistError ? { persistError: result.persistError } : {}),
  });
}

function runFactoryMetamonitorTimerTick({ store = getStore(), nowMs, env } = {}) {
  return withRoomSweepDeadline(Date.now() + FACTORY_TICK_LEASE_MS - 5_000,
    () => runFactoryMetamonitorTick({ store, nowMs, env, intervalMs: METAMONITOR_INTERVAL_MS }));
}

for (const [name, route, methods, handler] of [
  ['factoryMetamonitorHealth', 'super-master/factory-health', ['GET'], handleFactoryHealthGet],
  ['factoryMetamonitorHeartbeat', 'super-master/factory-health/heartbeat', ['GET'], handleFactoryHeartbeatGet],
  ['factoryMetamonitorCheck', 'super-master/factory-health/check', ['POST'], handleFactoryHealthCheckPost],
]) {
  app.http(name, { route, methods, authLevel: 'anonymous', handler });
}

if (typeof app.timer === 'function' && isPollingMonitoringEnabled()) {
  // Independent 1-minute timer offset 30s from roomBatchTimeoutSweep (:00 every 1m) so a silent
  // sweep process cannot vouch for its own health and worst-case detection stays <= 5m P0 SLA.
  // Managed SWA does not execute this timer; host heartbeats drive the same leased check.
  app.timer('factoryMetamonitorSweep', {
    schedule: '30 */1 * * * *',
    handler: async () => {
      await runFactoryMetamonitorTimerTick();
    },
  });
}

module.exports = {
  handleFactoryHealthGet,
  handleFactoryHeartbeatGet,
  handleFactoryHealthCheckPost,
  runFactoryMetamonitorTimerTick,
};
