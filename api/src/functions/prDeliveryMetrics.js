'use strict';

const { app } = require('@azure/functions');
const { normalizeRepo } = require('../lib/githubAuth');
const { resolveGovernanceCaller } = require('../lib/prGovernanceAuth');
const { loadPrDeliveryMetrics, DEFAULT_WINDOW_HOURS, MAX_WINDOW_HOURS } = require('../lib/prDeliveryMetrics');
const { getStore } = require('../lib/store');

const respond = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });

async function handlePrDeliveryMetrics(request, { store = null, env = process.env, nowMs = Date.now(), logger = console } = {}) {
  try {
    const activeStore = store || getStore(env);
    const auth = await resolveGovernanceCaller(request, activeStore, { env });
    if (!auth.ok) return respond(auth.status, { ok: false, code: auth.code, error: auth.error });
    const params = new URL(request.url, 'http://localhost').searchParams;
    const rawHours = params.get('windowHours') ?? String(DEFAULT_WINDOW_HOURS);
    const windowHours = Number(rawHours);
    if (params.getAll('windowHours').length > 1 || !/^\d+$/.test(rawHours)
      || !Number.isInteger(windowHours) || windowHours < 1 || windowHours > MAX_WINDOW_HOURS) {
      return respond(400, { ok: false, code: 'INVALID_WINDOW', error: `windowHours must be an integer from 1 to ${MAX_WINDOW_HOURS}.` });
    }
    const repoFilter = normalizeRepo(params.get('repo'));
    if (params.getAll('repo').length > 1 || (params.has('repo') && !repoFilter)) {
      return respond(400, { ok: false, code: 'INVALID_REPO', error: 'Expected one valid GitHub owner/repo.' });
    }
    const metrics = await loadPrDeliveryMetrics({ store: activeStore, member: auth.member, nowMs, windowHours, repoFilter });
    return respond(200, { ok: true, ...metrics });
  } catch (error) {
    if (error?.status === 403) return respond(403, { ok: false, code: error.code, error: error.message });
    logger.error('[pr-metrics] Failed to read PR delivery metrics.', error?.name);
    return respond(500, { ok: false, code: 'METRICS_UNAVAILABLE', error: 'PR delivery metrics are unavailable.' });
  }
}

app.http('superMasterPrDeliveryMetrics', {
  methods: ['GET'],
  route: 'super-master/pr-metrics',
  authLevel: 'anonymous',
  handler: (request, context) => handlePrDeliveryMetrics(request, { logger: context }),
});

module.exports = { handlePrDeliveryMetrics };
