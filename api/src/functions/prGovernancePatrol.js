'use strict';

const { app } = require('@azure/functions');
const { getStore } = require('../lib/store');
const { resolveGovernanceCaller } = require('../lib/prGovernanceAuth');
const { isScheduledPatrolsEnabled } = require('../lib/scheduledPatrols');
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
    handler: (timer, context) => {
      if (!isScheduledPatrolsEnabled()) return;
      return runPrGovernancePatrolSweep(timer, context);
    },
  });
}

module.exports = {
  handlePrGovernance,
  handlePrGovernanceGet,
  handlePrGovernanceRun,
  runPrGovernancePatrolSweep,
};
