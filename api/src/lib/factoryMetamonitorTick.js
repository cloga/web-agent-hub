'use strict';

const { randomUUID } = require('node:crypto');
const { loadMembers } = require('./auth');
const { FLEET_HEALTH_REPORT, PATROL_EVIDENCE, runFactoryMetamonitor } = require('./factoryMetamonitor');
const { persistFleetObservations, remediateFleetDefects } = require('./fleetHealth');
const { roomSweepSignal } = require('./roomSweepDeadline');
const throughputWake = require('./superMasterThroughputWake');
const projectPatrol = require('./projectPatrolWake');

const FACTORY_HEARTBEAT_INTERVAL_MS = 5 * 60_000;
const FACTORY_TICK_KEY = '!factory-metamonitor:tick';
const FACTORY_TICK_LEASE_MS = 30_000;

async function runFactoryMetamonitorTick({
  store, nowMs = Date.now(), env = process.env, intervalMs = FACTORY_HEARTBEAT_INTERVAL_MS, dispatchFleetUpdate,
} = {}) {
  const slot = await store.getProtocolProbe(FACTORY_TICK_KEY);
  const previous = slot?.value;
  const nextAtMs = (previous?.lastSuccessAtMs ?? -Infinity) + intervalMs;
  if (nextAtMs > nowMs) return { skipped: true, reason: 'not_due', nextAtMs };
  if (previous?.leaseUntil > nowMs) {
    return { skipped: true, reason: 'lease_active', nextAtMs: previous.leaseUntil };
  }
  const lease = { token: randomUUID(), leaseUntil: nowMs + FACTORY_TICK_LEASE_MS, lastSuccessAtMs: previous?.lastSuccessAtMs };
  if (!await store.saveProtocolProbe(FACTORY_TICK_KEY, slot?.etag, lease)) {
    return { skipped: true, reason: 'lease_contended' };
  }

  let members, result;
  const signal = roomSweepSignal();
  const finish = async (lastSuccessAtMs) => {
    const current = await store.getProtocolProbe(FACTORY_TICK_KEY);
    return current?.value?.token === lease.token
      && await store.saveProtocolProbe(FACTORY_TICK_KEY, current.etag, { lastSuccessAtMs });
  };
  try {
    members = loadMembers(env);
    result = await runFactoryMetamonitor({ store, nowMs, env, members, persist: true, intervalMs, observeFleet: true });
    signal?.throwIfAborted();
    if (!result.persisted) throw new Error(result.persistError || 'Factory metamonitor did not persist its check.');
  } catch (error) {
    if (!signal?.aborted) {
      await finish(lease.lastSuccessAtMs).catch((cleanupError) => {
        console.warn('[factory-metamonitor] Failed to release tick lease.', cleanupError.name);
      });
    }
    throw error;
  }
  if (!await finish(nowMs)) return { skipped: true, reason: 'lease_lost' };
  signal?.throwIfAborted();
  const owners = members.filter((member) => member.role === 'owner');
  const projectWakes = [];
  if (owners.length === 1 && owners[0].memberId === result.owner) {
    const member = owners[0];
    const findings = [];
    const byProject = new Map();
    for (const alert of result.alerts) {
      if (alert.severity !== 'P0' || alert.status !== 'open' || alert.occurrences <= 1
        || !(nowMs - Date.parse(alert.firstSeenAt) >= FACTORY_HEARTBEAT_INTERVAL_MS)) continue;
      const { plane, state } = alert;
      const { projectCauses = [], globalCauses = [] } = result.planes[plane][PATROL_EVIDENCE] || {};
      for (const causeId of globalCauses) {
        findings.push({ kind: 'critical_factory_health', plane, state, causeId });
      }
      for (const cause of projectCauses) {
        const { projectId } = cause;
        if (!byProject.has(projectId)) byProject.set(projectId, []);
        byProject.get(projectId).push({ ...cause, plane, state });
      }
    }
    for (const [projectId, scoped] of byProject) {
      const source = 'factory_metamonitor';
      try {
        const project = await store.getProject(member.memberId, projectId, { readOnly: true });
        projectWakes.push(project?.coordinatorSessionId && !project.archived && !project.coordinatorPending
          ? await projectPatrol.wakeProjectLeadOnPatrol({ store, member, project, source, findings: scoped, nowMs, env })
          : { projectId, source, reason: 'project_inactive' });
      } catch (error) {
        signal?.throwIfAborted();
        console.warn('[factory-metamonitor] Project wake failed after health check persisted.', projectId, error.name);
        projectWakes.push({ projectId, source, reason: 'wake_failed' });
      }
    }
    if (findings.length) {
      await throughputWake.wakeSuperMasterOnStall({ store, member, source: 'factory_metamonitor', findings, nowMs, env })
        .catch((error) => console.warn('[factory-metamonitor] Throughput wake failed after health check persisted.', error.name));
    }
  }
  let fleetRemediation = { modelCalls: 0, dispatched: 0 };
  const { [FLEET_HEALTH_REPORT]: fleetReport, ...snapshot } = result;
  if (fleetReport && result.planes.fleetHealth.state !== 'paused') {
    try {
      await persistFleetObservations({ store, report: fleetReport });
      if (owners.length === 1) {
        fleetRemediation = await remediateFleetDefects({
          store, owner: owners[0], report: fleetReport, nowMs, env, dispatch: dispatchFleetUpdate,
        });
      }
    } catch (error) {
      console.warn('[fleet-health] Maintenance stopped after the health snapshot persisted.', error.name);
      fleetRemediation.reason = 'maintenance_failed';
    }
  }
  const projectDispatched = projectWakes.filter(({ reason }) => reason === 'enqueued').length;
  return { ...snapshot, fleetRemediation, projectWakes,
    sideEffectsDispatched: snapshot.sideEffectsDispatched + fleetRemediation.dispatched + projectDispatched,
    readOnly: snapshot.readOnly && fleetRemediation.dispatched + projectDispatched === 0, nextAtMs: nowMs + intervalMs };
}

module.exports = { FACTORY_HEARTBEAT_INTERVAL_MS, FACTORY_TICK_LEASE_MS, runFactoryMetamonitorTick };
