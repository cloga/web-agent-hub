'use strict';

const { app } = require('@azure/functions');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessAgentNode,
  findMemberById,
} = require('../lib/auth');
const { sanitizeId } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { VERIFIER_ROLE } = require('../lib/superMasterVerifier');
const { LEAD_TRIAGE_ROLE } = require('../lib/leadTriage');
const {
  readPrGovernanceSnapshot,
  runPrGovernancePatrol,
  runPrGovernancePatrolTick,
} = require('../lib/prGovernancePatrol');

const respond = (status, jsonBody) => ({
  status,
  headers: { 'Cache-Control': 'no-store' },
  jsonBody,
});

async function resolveGovernanceCaller(request, store, { body = null, env = process.env } = {}) {
  const member = authenticateMemberRequest(request, env);
  if (member) return { ok: true, mode: 'member', member };

  const hostAuth = await authenticateHostRequestAsync(request, store, env);
  if (!hostAuth) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Unauthorized' };
  }

  let node = hostAuth.agentNode || null;
  if (!node && typeof store.getAgentNode === 'function') {
    node = await store.getAgentNode(hostAuth.hostId).catch(() => null);
  }
  if (!node && typeof store.listAgentNodes === 'function') {
    const nodes = await store.listAgentNodes();
    node = nodes.find((n) => n.agentId === hostAuth.hostId) || null;
  }
  if (node?.enabled === false) {
    return { ok: false, status: 403, code: 'HOST_DISABLED', error: 'Authenticated host is disabled.' };
  }

  const url = new URL(request.url || 'http://localhost/', 'http://localhost');
  const superMasterSessionId = sanitizeId(
    (body && body.superMasterSessionId)
    || url.searchParams.get('superMasterSessionId')
    || '',
  );
  if (!superMasterSessionId) {
    return { ok: false, status: 400, code: 'SUPER_MASTER_SESSION_REQUIRED', error: 'superMasterSessionId is required for host authentication.' };
  }

  const smSession = await store.getSession(superMasterSessionId);
  if (!smSession || !smSession.isSuperMaster) {
    return { ok: false, status: 403, code: 'NOT_SUPER_MASTER_SESSION', error: 'Only a Super Master session may call this endpoint.' };
  }
  if ([VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(smSession.sessionRole)) {
    return { ok: false, status: 403, code: 'FORBIDDEN', error: 'PR governance patrol is limited to the main Super Master session.' };
  }
  if (smSession.hostId !== hostAuth.hostId) {
    return { ok: false, status: 403, code: 'HOST_MISMATCH', error: 'Authenticated host does not own the Super Master session.' };
  }
  const resolvedMember = findMemberById(smSession.memberId, env);
  if (!resolvedMember) {
    return { ok: false, status: 403, code: 'FORBIDDEN', error: 'Session member could not be resolved.' };
  }
  if (!canMemberAccessAgentNode(resolvedMember, hostAuth.hostId, node)) {
    return { ok: false, status: 403, code: 'FORBIDDEN', error: 'The session member cannot access the Super Master host.' };
  }
  return { ok: true, mode: 'host', member: resolvedMember, hostAuth, superMasterSession: smSession };
}

async function parseOptionalJsonBody(request) {
  if (typeof request?.text === 'function') {
    const raw = await request.text();
    if (!raw || !raw.trim()) return { ok: true, body: {} };
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: 'Expected a JSON object body.' };
      }
      return { ok: true, body: parsed };
    } catch {
      return { ok: false, error: 'Invalid JSON body.' };
    }
  }
  if (typeof request?.json === 'function') {
    try {
      const parsed = await request.json();
      if (parsed == null) return { ok: true, body: {} };
      if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: 'Expected a JSON object body.' };
      }
      return { ok: true, body: parsed };
    } catch {
      return { ok: false, error: 'Invalid JSON body.' };
    }
  }
  return { ok: true, body: {} };
}

async function handlePrGovernanceGet(request, { store, env = process.env, nowMs } = {}) {
  const activeStore = store || getStore(env);
  const auth = await resolveGovernanceCaller(request, activeStore, { env });
  if (!auth.ok) return respond(auth.status, { ok: false, code: auth.code, error: auth.error });

  const params = new URL(request.url || 'http://localhost/', 'http://localhost').searchParams;
  const repoFilter = params.get('repo') || '';
  try {
    const snapshot = await readPrGovernanceSnapshot({
      store: activeStore,
      member: auth.member,
      nowMs: nowMs ?? Date.now(),
      repoFilter,
    });
    return respond(200, snapshot);
  } catch (error) {
    if (error?.status === 400 || error?.status === 403) {
      return respond(error.status, { ok: false, code: error.code || 'ERROR', error: error.message });
    }
    throw error;
  }
}

async function handlePrGovernanceRun(request, {
  store,
  env = process.env,
  nowMs,
  fetchImpl = globalThis.fetch,
  resolveToken,
} = {}) {
  const parsed = await parseOptionalJsonBody(request);
  if (!parsed.ok) {
    return respond(400, { ok: false, code: 'INVALID_JSON', error: parsed.error });
  }
  const body = parsed.body;
  const activeStore = store || getStore(env);
  const auth = await resolveGovernanceCaller(request, activeStore, { body, env });
  if (!auth.ok) return respond(auth.status, { ok: false, code: auth.code, error: auth.error });

  const params = new URL(request.url || 'http://localhost/', 'http://localhost').searchParams;
  const repoFilter = typeof body.repo === 'string' && body.repo.trim()
    ? body.repo.trim() : (params.get('repo') || '');
  const respectSchedule = body.respectSchedule === true;

  try {
    const result = await runPrGovernancePatrol({
      store: activeStore,
      member: auth.member,
      nowMs: nowMs ?? Date.now(),
      env,
      fetchImpl,
      resolveToken,
      repoFilter,
      respectSchedule,
    });
    if (result.skipped && (result.reason === 'lease_active' || result.reason === 'lease_lost')) {
      return respond(409, {
        ok: false,
        code: result.reason === 'lease_lost' ? 'PATROL_LEASE_LOST' : 'PATROL_IN_PROGRESS',
        error: result.reason === 'lease_lost'
          ? 'The PR governance patrol lease was taken over by another worker.'
          : 'A PR governance patrol run is already in progress for this member.',
        cursor: result.snapshot.cursor,
      });
    }
    return respond(200, {
      ...result.snapshot,
      runId: result.runId,
      skipped: result.skipped,
      skipReason: result.reason,
      newAlerts: result.newAlerts,
      newTriageActionCount: result.newTriageActionCount,
    });
  } catch (error) {
    if (error?.status === 400 || error?.status === 403) {
      return respond(error.status, { ok: false, code: error.code || 'ERROR', error: error.message });
    }
    throw error;
  }
}

async function handlePrGovernance(request, opts = {}) {
  const method = String(request?.method || 'GET').toUpperCase();
  if (method === 'POST') return handlePrGovernanceRun(request, opts);
  return handlePrGovernanceGet(request, opts);
}

async function runPrGovernancePatrolSweep(_timer, context, {
  store,
  env = process.env,
  nowMs,
  fetchImpl = globalThis.fetch,
  resolveToken,
} = {}) {
  return runPrGovernancePatrolTick({
    store: store || getStore(env),
    env,
    nowMs: nowMs ?? Date.now(),
    fetchImpl,
    resolveToken,
    context,
  });
}

app.http('superMasterPrGovernance', {
  methods: ['GET', 'POST'],
  route: 'super-master/pr-governance',
  authLevel: 'anonymous',
  handler: (request) => handlePrGovernance(request),
});

if (typeof app.timer === 'function') {
  app.timer('prGovernancePatrolSweep', {
    schedule: '0 */15 * * * *',
    handler: (timer, context) => runPrGovernancePatrolSweep(timer, context),
  });
}

module.exports = {
  handlePrGovernance,
  handlePrGovernanceGet,
  handlePrGovernanceRun,
  runPrGovernancePatrolSweep,
};
