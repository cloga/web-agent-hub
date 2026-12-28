'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest } = require('../lib/auth');
const { buildClusterTopology } = require('../lib/clusterModel');
const { ROLES, sanitizeId } = require('../lib/protocol');
const { CLUSTER_TOPOLOGY_DELTA_LISTS, createDeltaWindowCache } = require('../lib/snapshotDelta');
const { getStore } = require('../lib/store');
const { scheduleWorkOrderClaim } = require('../lib/workOrderClaim');

const respond = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });
const deltaCaches = new WeakMap();

function getDeltaCache(store) {
  let cache = deltaCaches.get(store);
  if (!cache) {
    cache = createDeltaWindowCache({ listKeys: CLUSTER_TOPOLOGY_DELTA_LISTS });
    deltaCaches.set(store, cache);
  }
  return cache;
}

function readQueryParam(request, key) {
  if (request?.query && typeof request.query.get === 'function') {
    return request.query.get(key);
  }
  if (request?.query && typeof request.query === 'object' && Object.prototype.hasOwnProperty.call(request.query, key)) {
    return request.query[key];
  }
  if (typeof request?.url === 'string' && request.url.includes('?')) {
    try {
      return new URL(request.url, 'http://localhost').searchParams.get(key);
    } catch {
      return null;
    }
  }
  return null;
}

function parseSinceSeq(raw) {
  if (raw === null || raw === undefined) return undefined;
  const text = String(raw).trim();
  if (!/^[1-9]\d{0,14}$/.test(text)) return undefined;
  const num = Number(text);
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

function parseSinceEpoch(raw) {
  if (raw === null || raw === undefined) return undefined;
  const text = String(raw).trim();
  return text.length > 0 ? text : undefined;
}

function authenticateOwnerMember(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { denied: respond(401, { error: 'Unauthorized' }), member: null };
  if (member.role !== ROLES.OWNER) return { denied: respond(403, { error: 'Forbidden' }), member: null };
  return { denied: null, member };
}

function authorizeOwner(request) {
  return authenticateOwnerMember(request).denied;
}

async function handleClusterTopology(request) {
  const { denied, member } = authenticateOwnerMember(request);
  if (denied) return denied;
  const store = getStore();
  const hosts = await store.listHosts();
  const topology = buildClusterTopology(hosts);

  const deltaParam = String(readQueryParam(request, 'delta') ?? '').trim().toLowerCase();
  if (deltaParam !== '1' && deltaParam !== 'true') {
    return respond(200, topology);
  }

  const scopeKey = `${sanitizeId(member.memberId, 'owner')}:cluster/topology`;
  const sinceSeq = parseSinceSeq(readQueryParam(request, 'sinceSeq'));
  const sinceEpoch = parseSinceEpoch(readQueryParam(request, 'epoch'));
  const frame = getDeltaCache(store).produce(scopeKey, topology, { sinceSeq, sinceEpoch });
  return respond(200, frame.type === 'snapshot'
    ? { ok: true, ...frame, listKeys: CLUSTER_TOPOLOGY_DELTA_LISTS }
    : { ok: true, ...frame });
}

async function handleHostCordon(request) {
  const denied = authorizeOwner(request);
  if (denied) return denied;
  const hostId = request.params?.hostId;
  if (!hostId || sanitizeId(hostId) !== hostId) return respond(400, { error: 'Invalid hostId.' });
  let body;
  try {
    body = await request.json();
  } catch {
    return respond(400, { error: 'Invalid JSON body.' });
  }
  if (typeof body?.cordoned !== 'boolean') return respond(400, { error: 'cordoned must be a boolean.' });
  if (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 200
    || /[\x00-\x1f\x7f]/.test(body.reason))) {
    return respond(400, { error: 'reason must be a single line of at most 200 characters.' });
  }
  const store = getStore();
  let wasCordoned = false;
  const state = await store.setHostCordon(hostId, body.cordoned, body.reason?.trim() || '', {
    onCommitted: (previous) => { wasCordoned = previous; },
  });
  if (!state) return respond(404, { error: 'Host not found.' });
  if (wasCordoned && !state.cordoned) {
    void scheduleWorkOrderClaim(store, hostId, 'uncordon', `uncordon:${state.cordonedAt}`);
  }
  return respond(200, { hostId, cordoned: state.cordoned, cordonedAt: state.cordonedAt });
}

app.http('clusterTopology', {
  methods: ['GET'], authLevel: 'anonymous', route: 'cluster/topology', handler: handleClusterTopology,
});
app.http('clusterHostCordon', {
  methods: ['POST'], authLevel: 'anonymous', route: 'cluster/hosts/{hostId}/cordon', handler: handleHostCordon,
});

module.exports = { handleClusterTopology, handleHostCordon };
