'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest } = require('../lib/auth');
const { buildClusterTopology } = require('../lib/clusterModel');
const { ROLES, sanitizeId } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { scheduleWorkOrderClaim } = require('../lib/workOrderClaim');

const respond = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });

function authorizeOwner(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return respond(401, { error: 'Unauthorized' });
  if (member.role !== ROLES.OWNER) return respond(403, { error: 'Forbidden' });
  return null;
}

async function handleClusterTopology(request) {
  const denied = authorizeOwner(request);
  if (denied) return denied;
  const hosts = await getStore().listHosts();
  return respond(200, buildClusterTopology(hosts));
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
