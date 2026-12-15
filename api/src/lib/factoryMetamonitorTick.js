'use strict';

const { loadMembers } = require('./auth');
const { runFactoryMetamonitor } = require('./factoryMetamonitor');
const { roomSweepSignal } = require('./roomSweepDeadline');
const throughputWake = require('./superMasterThroughputWake');

const FACTORY_HEARTBEAT_INTERVAL_MS = 5 * 60_000;
const FACTORY_TICK_KEY = '!factory-metamonitor:tick';
const FACTORY_TICK_LEASE_MS = 30_000;

async function runFactoryMetamonitorTick({
  store, nowMs = Date.now(), env = process.env, intervalMs = FACTORY_HEARTBEAT_INTERVAL_MS,
} = {}) {
  const slot = await store.getProtocolProbe(FACTORY_TICK_KEY);
  if (slot && Math.max(slot.value.leaseUntil, slot.value.startedAt + intervalMs) > nowMs) return;
  if (!await store.saveProtocolProbe(FACTORY_TICK_KEY, slot?.etag, {
    startedAt: nowMs, leaseUntil: nowMs + FACTORY_TICK_LEASE_MS,
  })) return;

  const members = loadMembers(env);
  const result = await runFactoryMetamonitor({ store, nowMs, env, members, persist: true, intervalMs });
  roomSweepSignal()?.throwIfAborted();
  if (!result.persisted) throw new Error(result.persistError || 'Factory metamonitor did not persist its check.');
  const owners = members.filter((member) => member.role === 'owner');
  if (owners.length === 1 && owners[0].memberId === result.owner) {
    const findings = result.alerts.filter((alert) => alert.severity === 'P0' && alert.status === 'open'
      && alert.occurrences > 1 && nowMs - Date.parse(alert.firstSeenAt) >= FACTORY_HEARTBEAT_INTERVAL_MS)
      .map(({ plane, state }) => ({ kind: 'critical_factory_health', plane, state }));
    await throughputWake.wakeSuperMasterOnStall({ store, member: owners[0], source: 'factory_metamonitor', findings, nowMs });
  }
  return result;
}

module.exports = { FACTORY_HEARTBEAT_INTERVAL_MS, FACTORY_TICK_LEASE_MS, runFactoryMetamonitorTick };
