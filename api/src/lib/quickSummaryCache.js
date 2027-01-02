'use strict';

const TTL = Object.freeze({
  device_health: 10_000, disconnect_trace: 10_000, voice_e2e: 30_000,
  session_stats: 30_000, model_routing: 60_000, work_orders_prs: 20_000,
});
const all = Object.keys(TTL);
const devices = ['device_health', 'disconnect_trace', 'voice_e2e'];
const hosts = ['disconnect_trace', 'work_orders_prs'];
const writes = {
  saveDeviceRegistry: devices, upsertHost: hosts, deleteHost: hosts, recordAnomaly: ['disconnect_trace'],
  appendTelemetryTurn: ['session_stats', 'model_routing'],
  createWorkOrder: ['work_orders_prs'], mutateWorkOrder: ['work_orders_prs'],
  updateSession: ['model_routing', 'disconnect_trace', 'work_orders_prs', 'session_stats'],
  saveAgentNode: all, deleteAgentNode: all, deleteSession: all,
};
const caches = new WeakMap();

// Both store implementations commit through these methods. Other instances converge by TTL.
function summaryCache(store) {
  if (caches.has(store)) return caches.get(store);
  const entries = new Map();
  const generation = Object.fromEntries(all.map(name => [name, 0]));
  for (const [method, sections] of Object.entries(writes)) {
    const write = store[method];
    if (typeof write !== 'function') continue;
    store[method] = async function (...args) {
      const result = await write.apply(this, args);
      if (result !== false && result !== null) {
        for (const name of sections) generation[name]++;
      }
      return result;
    };
  }
  async function read(scope, name, now, load) {
    const epoch = generation[name];
    const key = JSON.stringify([scope, name]);
    const old = entries.get(key);
    entries.delete(key);
    if (old && old.epoch === epoch && now >= old.at && now - old.at < TTL[name]) {
      entries.set(key, old);
      return { ...old, hit: true };
    }
    const data = await load();
    const entry = { data, epoch, at: now, hit: false };
    // Do not repopulate from an in-flight pre-mutation read.
    if (data.sectionStatus === 'ok' && generation[name] === epoch) {
      entries.set(key, entry);
      if (entries.size > 128) entries.delete(entries.keys().next().value);
    }
    return entry;
  }
  const cache = { read };
  caches.set(store, cache);
  return cache;
}

module.exports = { TTL, summaryCache };
