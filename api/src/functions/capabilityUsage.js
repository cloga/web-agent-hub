'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest } = require('../lib/auth');
const { ROLES } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { clampQueryDays, queryCapabilityUsage } = require('../lib/capabilityUsage');
const { evaluateCapabilityBudget } = require('../lib/capabilityGovernance');

const respond = (status, jsonBody) => ({
  status,
  headers: { 'Cache-Control': 'no-store' },
  jsonBody,
});

function readQueryParam(request, key) {
  if (request?.query && typeof request.query.get === 'function') {
    return request.query.get(key);
  }
  if (request?.query && typeof request.query === 'object' && request.query[key] !== undefined) {
    return request.query[key];
  }
  if (typeof request?.url === 'string') {
    try {
      return new URL(request.url, 'http://localhost').searchParams.get(key);
    } catch {
      return null;
    }
  }
  return null;
}

async function handleGetCapabilityUsage(request, { store = null, env = process.env, now = Date.now() } = {}) {
  const member = authenticateMemberRequest(request, env);
  if (!member) {
    return respond(401, { ok: false, error: 'Unauthorized' });
  }
  if (member.role !== ROLES.OWNER) {
    return respond(403, { ok: false, error: 'Owner role required.' });
  }

  const activeStore = store || getStore(env);
  const days = clampQueryDays(readQueryParam(request, 'days'));
  const [usage, budget] = await Promise.all([
    queryCapabilityUsage(activeStore, { days, now }),
    evaluateCapabilityBudget(activeStore, { env, now }),
  ]);

  return respond(200, {
    ...usage,
    budget,
  });
}

app.http('capabilityUsageGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'capabilities/usage',
  handler: (request) => handleGetCapabilityUsage(request),
});

module.exports = {
  handleGetCapabilityUsage,
};
