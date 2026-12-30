'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest } = require('../lib/auth');
const { ROLES } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { sanitizeAdapterType } = require('../lib/cloudAgentSanitizers');
const { isHostOnline } = require('../lib/hostCapacity');
const { listDevices } = require('../lib/deviceRegistry');
const { sanitizeUpgradeHealth, summarizeFleetUpgradeHealth } = require('../lib/upgradeHealth');
const { getHubRuntimeMetricsRing, formatPrometheusMetrics } = require('../lib/runtimeMetricsRing');

const NO_STORE_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' });

function readQueryParam(request, key) {
  if (request?.query && typeof request.query.get === 'function') return request.query.get(key);
  if (request?.query && typeof request.query === 'object' && Object.hasOwn(request.query, key)) return request.query[key];
  if (typeof request?.url === 'string') {
    try { return new URL(request.url, 'http://localhost').searchParams.get(key); } catch { return null; }
  }
  return null;
}

function wantsPrometheus(request) {
  const fmt = String(readQueryParam(request, 'format') || '').trim().toLowerCase();
  if (fmt === 'prometheus' || fmt === 'prom' || fmt === 'text') return true;
  if (fmt === 'json') return false;
  const accept = typeof request?.headers?.get === 'function'
    ? String(request.headers.get('accept') || '')
    : String(request?.headers?.accept || '');
  return accept.includes('text/plain') && !accept.includes('application/json');
}

async function handleFleetMetrics(request, _context, { env = process.env, store, nowMs = Date.now() } = {}) {
  const owner = authenticateMemberRequest(request, env);
  if (!owner) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  }
  if (owner.role !== ROLES.OWNER) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Forbidden' } };
  }

  const resolvedStore = store || getStore(env);
  let heartbeats = [];
  let agentNodes = [];
  let rawDevices = [];
  try {
    [heartbeats, agentNodes, rawDevices] = await Promise.all([
      resolvedStore.listHosts(),
      typeof resolvedStore.listAgentNodes === 'function' ? resolvedStore.listAgentNodes() : [],
      typeof resolvedStore.getDeviceRegistry === 'function' ? listDevices(resolvedStore, { now: nowMs }) : [],
    ]);
  } catch {
    return {
      status: 503,
      headers: NO_STORE_HEADERS,
      jsonBody: { ok: false, code: 'METRICS_STORAGE_UNAVAILABLE', error: 'Unable to read live host snapshots.' },
    };
  }

  const hbMap = new Map((Array.isArray(heartbeats) ? heartbeats : []).map((h) => [h.hostId, h]));
  const nodeMap = new Map((Array.isArray(agentNodes) ? agentNodes : []).map((n) => [n.agentId, n]));
  const allIds = [...new Set([...nodeMap.keys(), ...hbMap.keys()])];
  const liveHosts = allIds.map((id) => {
    const node = nodeMap.get(id) || null;
    const hb = hbMap.get(id) || null;
    return {
      hostId: id,
      adapterType: sanitizeAdapterType(node?.adapterType || hb?.adapterType || 'dsh', 'dsh'),
      online: isHostOnline(hb, nowMs),
      upgradeHealth: sanitizeUpgradeHealth(hb?.updateStatus?.upgradeHealth),
    };
  });

  const hostsWithUpgrade = new Set(liveHosts.filter((h) => h.upgradeHealth).map((h) => `${h.adapterType}|${h.hostId}`));
  const liveUpgradeDevices = (Array.isArray(rawDevices) ? rawDevices : [])
    .map((d) => ({
      hostId: d?.hostId || '',
      adapterType: d?.kind === 'camera' ? 'camera' : 'stackchan-gateway',
      online: Boolean(d?.online),
      upgradeHealth: sanitizeUpgradeHealth(d?.updateStatus?.upgradeHealth),
    }))
    .filter((d) => d.upgradeHealth && !hostsWithUpgrade.has(`${d.adapterType}|${d.hostId}`))
    .map(({ adapterType, online, upgradeHealth }) => ({ adapterType, online, upgradeHealth }));

  const ringSnapshot = getHubRuntimeMetricsRing().snapshot(nowMs);
  if (wantsPrometheus(request)) {
    return {
      status: 200,
      headers: {
        ...NO_STORE_HEADERS,
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
      },
      body: formatPrometheusMetrics({ ringSnapshot, hosts: liveHosts, devices: liveUpgradeDevices }),
    };
  }

  const upgradeHealth = summarizeFleetUpgradeHealth([
    ...liveHosts.map(({ adapterType, online, upgradeHealth: uh }) => ({ adapterType, online, upgradeHealth: uh })),
    ...liveUpgradeDevices,
  ]);

  return {
    status: 200,
    headers: NO_STORE_HEADERS,
    jsonBody: {
      ok: true,
      zeroPii: true,
      live: {
        hostsTotal: liveHosts.length,
        hostsOnline: liveHosts.filter((h) => h.online).length,
      },
      ...ringSnapshot,
      upgradeHealth,
    },
  };
}

app.http('fleetMetrics', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'fleet/metrics',
  handler: handleFleetMetrics,
});

module.exports = { handleFleetMetrics };
