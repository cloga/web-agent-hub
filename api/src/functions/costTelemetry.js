'use strict';

const { app } = require('@azure/functions');
const { authenticateHostRequestAsync, authenticateMemberRequest, COOKIE_NAME, findMemberById } = require('../lib/auth');
const { getRoomHostIds } = require('../lib/groupChat');
const { ROLES, sanitizeId } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { ALLOWED_DAYS, DEFAULT_DAYS, loadAzureCostTelemetry } = require('../lib/azureCostTelemetry');
const { loadVolcengineCostTelemetry } = require('../lib/volcengineCostTelemetry');

const ALLOWED_PROVIDERS = new Set(['azure', 'volcengine', 'all']);

const respond = (status, jsonBody) => ({
  status,
  headers: { 'Cache-Control': 'no-store' },
  jsonBody,
});

const forbidden = () => respond(403, { ok: false, code: 'FORBIDDEN', error: 'Only an owner may view cost telemetry.' });
const unauthorized = () => respond(401, { ok: false, code: 'UNAUTHORIZED', error: 'Unauthorized' });

async function resolveTelemetryMember(request, params, store, env) {
  const member = authenticateMemberRequest(request, env);
  if (member) return { member };

  // Never upgrade an expired browser session to a host-authenticated read.
  const headers = request.headers?.get ? request.headers : new Headers(request.headers);
  const cookies = headers.get('cookie') || '';
  if (cookies.split(';').some((part) => part.split('=')[0].trim() === COOKIE_NAME)
    || headers.get('x-ms-client-principal')) return { error: unauthorized() };
  const host = await authenticateHostRequestAsync(request, store, env);
  if (!host?.hostId) return { error: unauthorized() };

  const sessionId = params.get('sessionId');
  if (!sessionId || sessionId === '.' || sessionId === '..' || sanitizeId(sessionId) !== sessionId
    || params.getAll?.('sessionId').length > 1) {
    return { error: respond(400, { ok: false, code: 'INVALID_SESSION_ID', error: 'One valid sessionId is required.' }) };
  }
  const session = await store.getSession(sessionId);
  if (!session) return { error: respond(400, { ok: false, code: 'INVALID_SESSION_ID', error: 'Invalid sessionId.' }) };
  if (session.hostId !== host.hostId
    && !(session.isSuperMaster && session.superMasterHostId === host.hostId)
    && !(session.kind === 'room' && getRoomHostIds(session).includes(host.hostId))) {
    return { error: forbidden() };
  }
  return { member: findMemberById(session.memberId, env), viaHost: true };
}

async function loadProvider(provider, options, logger, includeScope) {
  const isVolcengine = provider === 'volcengine';
  const load = isVolcengine ? loadVolcengineCostTelemetry : loadAzureCostTelemetry;
  try {
    const report = await load(options);
    const body = { ok: true, provider, ...report };
    // The legacy Web scope label can contain a partial billing identifier.
    if (!includeScope) delete body.scopeLabel;
    return respond(200, body);
  } catch (error) {
    const providerName = isVolcengine ? 'Volcengine' : 'Azure';
    const code = ['RATE_LIMITED', 'AUTH_ERROR', 'TOKEN_ERROR', 'UPSTREAM_ERROR'].includes(error?.code)
      ? error.code : 'COST_TELEMETRY_UNAVAILABLE';
    logger?.error?.(`[cost-telemetry] Could not load ${providerName} cost telemetry.`, code);
    const status = code === 'RATE_LIMITED' ? 429 : (code === 'AUTH_ERROR' ? 502 : 503);
    return respond(status, {
      ok: false,
      code,
      error: status === 429
        ? `${providerName} billing API rate limit reached; try again shortly.`
        : (status === 502
          ? `${providerName} billing credentials failed authentication or permission check.`
          : `${providerName} cost telemetry unavailable.`),
    });
  }
}

async function handleCostTelemetry(request, {
  store = null,
  env = process.env,
  nowMs = Date.now(),
  logger = console,
  fetchImpl = globalThis.fetch,
  forceRefresh = false,
} = {}) {
  const params = request.query || new URL(request.url, 'http://localhost').searchParams;
  let activeStore;
  let auth;
  try {
    activeStore = store || getStore(env);
    auth = await resolveTelemetryMember(request, params, activeStore, env);
  } catch {
    logger?.error?.('[cost-telemetry] Could not resolve the requesting session.');
    return respond(503, { ok: false, code: 'COST_TELEMETRY_UNAVAILABLE', error: 'Cost telemetry unavailable.' });
  }
  if (auth.error) return auth.error;
  if (auth.member?.role !== ROLES.OWNER) return forbidden();

  const provider = String(params.get('provider') ?? 'azure').trim().toLowerCase();
  if (!ALLOWED_PROVIDERS.has(provider)) {
    return respond(400, { ok: false, code: 'INVALID_PROVIDER', error: 'provider must be azure, volcengine or all.' });
  }
  const rawDays = params.get('days') ?? String(DEFAULT_DAYS);
  const days = Number(rawDays);
  if (!/^\d{1,2}$/.test(rawDays) || !ALLOWED_DAYS.has(days)) {
    return respond(400, { ok: false, code: 'INVALID_DAYS', error: 'days must be 14 or 30.' });
  }
  const options = {
    store: activeStore, env, days, nowMs, fetchImpl,
    forceRefresh: forceRefresh || params.get('refresh') === '1' || params.get('refresh') === 'true',
  };
  if (provider !== 'all') return loadProvider(provider, options, logger, !auth.viaHost);
  const [azure, volcengine] = await Promise.all([
    loadProvider('azure', options, logger, false),
    loadProvider('volcengine', options, logger, false),
  ]);
  return respond(200, {
    ok: true, provider, days,
    providers: { azure: azure.jsonBody, volcengine: volcengine.jsonBody },
  });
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
