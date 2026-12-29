'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest } = require('../lib/auth');
const { ROLES } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { ALLOWED_DAYS, DEFAULT_DAYS, loadAzureCostTelemetry } = require('../lib/azureCostTelemetry');
const { loadVolcengineCostTelemetry } = require('../lib/volcengineCostTelemetry');

const ALLOWED_PROVIDERS = new Set(['azure', 'volcengine']);

const respond = (status, jsonBody) => ({
  status,
  headers: { 'Cache-Control': 'no-store' },
  jsonBody,
});

async function handleCostTelemetry(request, {
  store = null,
  env = process.env,
  nowMs = Date.now(),
  logger = console,
  fetchImpl = globalThis.fetch,
  forceRefresh = false,
} = {}) {
  const member = authenticateMemberRequest(request, env);
  if (!member) return respond(401, { ok: false, code: 'UNAUTHORIZED', error: 'Unauthorized' });
  if (member.role !== ROLES.OWNER) {
    return respond(403, { ok: false, code: 'FORBIDDEN', error: 'Only an owner may view cost telemetry.' });
  }

  const params = request.query || new URL(request.url, 'http://localhost').searchParams;
  const rawProvider = String(params.get('provider') ?? 'azure').trim().toLowerCase();
  if (!ALLOWED_PROVIDERS.has(rawProvider)) {
    return respond(400, { ok: false, code: 'INVALID_PROVIDER', error: 'provider must be azure or volcengine.' });
  }
  const rawDays = params.get('days') ?? String(DEFAULT_DAYS);
  const days = Number(rawDays);
  if (!/^\d{1,2}$/.test(rawDays) || !ALLOWED_DAYS.has(days)) {
    return respond(400, { ok: false, code: 'INVALID_DAYS', error: 'days must be 14 or 30.' });
  }
  const refreshFlag = forceRefresh || params.get('refresh') === '1' || params.get('refresh') === 'true';
  const isVolcengine = rawProvider === 'volcengine';

  try {
    const activeStore = store || getStore(env);
    const report = isVolcengine
      ? await loadVolcengineCostTelemetry({
        store: activeStore,
        env,
        days,
        forceRefresh: refreshFlag,
        nowMs,
        fetchImpl,
      })
      : await loadAzureCostTelemetry({
        store: activeStore,
        env,
        days,
        forceRefresh: refreshFlag,
        nowMs,
        fetchImpl,
      });
    return respond(200, { ok: true, provider: rawProvider, ...report });
  } catch (error) {
    const providerName = isVolcengine ? 'Volcengine' : 'Azure';
    logger?.error?.(`[cost-telemetry] Could not load ${providerName} cost telemetry.`, error?.code || error?.name);
    const status = error?.code === 'RATE_LIMITED' ? 429 : (error?.code === 'AUTH_ERROR' ? 502 : 503);
    return respond(status, {
      ok: false,
      code: error?.code || 'COST_TELEMETRY_UNAVAILABLE',
      error: status === 429
        ? `${providerName} billing API rate limit reached; try again shortly.`
        : (status === 502
          ? `${providerName} billing credentials failed authentication or permission check.`
          : `${providerName} cost telemetry unavailable.`),
    });
  }
}

app.http('costTelemetry', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'cost-telemetry',
  handler: (request, context) => handleCostTelemetry(request, { logger: context }),
});

app.http('costTelemetryRefresh', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'cost-telemetry/refresh',
  handler: (request, context) => handleCostTelemetry(request, { logger: context, forceRefresh: true }),
});

module.exports = { handleCostTelemetry };
