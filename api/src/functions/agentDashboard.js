'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest } = require('../lib/auth');
const { getStore } = require('../lib/store');
const { buildAgentDashboard } = require('../lib/agentDashboard');
const { isHostUpdateAvailable } = require('./hosts');

const headers = { 'Cache-Control': 'no-store' };

async function handleAgentDashboard(request, context) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, headers, jsonBody: { ok: false, error: 'Unauthorized' } };
  try {
    const jsonBody = await buildAgentDashboard(getStore(), member, Date.now(), isHostUpdateAvailable);
    return { status: 200, headers, jsonBody };
  } catch (error) {
    context.error('Cannot load the agent dashboard:', error.name, error.code);
    return { status: 503, headers, jsonBody: { ok: false, error: 'Agent dashboard unavailable' } };
  }
}

app.http('agentDashboard', { route: 'agent-dashboard', methods: ['GET'], authLevel: 'anonymous', handler: handleAgentDashboard });
