'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest } = require('../lib/auth');
const { ROLES, sanitizeId } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { validAgentOperations } = require('../lib/agentOperations');
const { readFleetHealth, remediateFleetHost, validFleetDefectKey } = require('../lib/fleetHealth');
const { withRoomSweepDeadline } = require('../lib/roomSweepDeadline');

const reply = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });

function ownerOnly(handler) {
  return async (request, _context, { env = process.env, store, nowMs = Date.now(), dispatch } = {}) => {
    const owner = authenticateMemberRequest(request, env);
    if (!owner) return reply(401, { error: 'Unauthorized' });
    if (owner.role !== ROLES.OWNER) return reply(403, { error: 'Forbidden' });
    try {
      return await handler(request, { store: store || getStore(env), owner, nowMs, env, dispatch });
    } catch (error) {
      console.warn('[fleet-health] Owner operation failed.', error.name);
      return reply(503, { error: 'Fleet Health storage or transport unavailable', code: 'FLEET_UNAVAILABLE', modelCalls: 0 });
    }
  };
}

async function objectBody(request, allowed) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) return null;
  const body = await request.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body)
    && Object.keys(body).every((key) => allowed.includes(key)) ? body : null;
}

function strictHostId(request) {
  const hostId = request.params?.hostId;
  return typeof hostId === 'string' && hostId && !['.', '..'].includes(hostId)
    && sanitizeId(hostId) === hostId ? hostId : null;
}

const handleFleetHealth = ownerOnly(async (_request, options) => {
  const report = await readFleetHealth(options);
  return reply(report.state === 'unreadable' ? 503 : 200, report);
});

const handleFleetRemediate = ownerOnly(async (request, options) => {
  const hostId = strictHostId(request);
  const body = await objectBody(request, ['action', 'bypassCooldown']);
  if (!hostId || body?.action !== 'update'
    || (Object.hasOwn(body, 'bypassCooldown') && typeof body.bypassCooldown !== 'boolean')) {
    return reply(400, { error: 'Expected a valid hostId, action=update, and an optional boolean bypassCooldown.' });
  }
  const receipt = await withRoomSweepDeadline(Date.now() + 5_000,
    () => remediateFleetHost({ ...options, hostId, bypassCooldown: body.bypassCooldown === true }));
  const status = receipt.dispatched ? 202 : ({
    host_not_found: 404, transport_unavailable: 503, safety_recheck_failed: 503,
  }[receipt.reason] || 409);
  return reply(status, { ...receipt, modelCalls: 0, ...(!receipt.dispatched ? { error: receipt.reason } : {}) });
});

const handleFleetMutedDefects = ownerOnly(async (request, { store }) => {
  const hostId = strictHostId(request);
  const body = await objectBody(request, ['key', 'muted']);
  if (!hostId || !validFleetDefectKey(body?.key) || typeof body?.muted !== 'boolean') {
    return reply(400, { error: 'Expected a valid hostId, a canonical defect key, and a boolean muted.' });
  }
  try {
    const mutedDefects = await withRoomSweepDeadline(Date.now() + 5_000,
      () => store.mutateAgentMutedDefects(hostId, (current) => {
        if (current.includes(body.key) === body.muted) return current;
        const next = body.muted ? [...current, body.key] : current.filter((key) => key !== body.key);
        if (!validAgentOperations({ mutedDefects: next })) {
          throw Object.assign(new Error('Host mute limit reached.'), { code: 'FLEET_MUTE_LIMIT' });
        }
        return next;
      }));
    return mutedDefects ? reply(200, { hostId, mutedDefects, modelCalls: 0 })
      : reply(404, { error: 'Registered host not found.' });
  } catch (error) {
    if (!['FLEET_MUTE_LIMIT', 'FLEET_MUTE_CONFLICT'].includes(error.code)) throw error;
    return reply(409, { error: error.message, code: error.code });
  }
});

app.http('fleetHealth', {
  methods: ['GET'], authLevel: 'anonymous', route: 'fleet/health', handler: handleFleetHealth,
});
app.http('fleetRemediateHost', {
  methods: ['POST'], authLevel: 'anonymous', route: 'fleet/hosts/{hostId}/remediate', handler: handleFleetRemediate,
});
app.http('fleetMuteHostDefect', {
  methods: ['PATCH'], authLevel: 'anonymous', route: 'fleet/hosts/{hostId}/muted-defects', handler: handleFleetMutedDefects,
});

module.exports = { handleFleetHealth, handleFleetRemediate, handleFleetMutedDefects };
