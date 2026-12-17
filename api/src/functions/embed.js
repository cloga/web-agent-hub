'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest, toPublicMember } = require('../lib/auth');
const { buildEmbedSitePayload, loadEmbedSites } = require('../lib/embed');
const { ROLES, resolveDefaultExecutionMode, sanitizeId } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { loadBootstrapBranding } = require('../lib/branding');
const { mergeAgentWithHeartbeat, loadGithubReadinessBindings } = require('./hosts');
const { handleListSessions } = require('./sessions');

function extractSiteQueryParam(request) {
  if (!request) return '';
  if (request.query) {
    if (typeof request.query.get === 'function') {
      const val = request.query.get('site');
      if (val !== null && val !== undefined) return String(val);
    } else if (typeof request.query === 'object' && request.query.site !== undefined) {
      return String(request.query.site);
    }
  }
  if (request.url) {
    try {
      const parsed = new URL(request.url, 'https://hub.local');
      return String(parsed.searchParams.get('site') || '');
    } catch {
      return '';
    }
  }
  return '';
}

async function handleGetEmbedConfig(request, context) {
  const member = authenticateMemberRequest(request);
  if (!member) {
    return {
      status: 401,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { error: 'Unauthorized', code: 'auth_required' },
    };
  }
  if (member.role !== ROLES.OWNER) {
    return {
      status: 403,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { error: 'Forbidden: Embed Side Chat is restricted to Owner.', code: 'owner_only' },
    };
  }

  const rawSiteId = extractSiteQueryParam(request).trim();
  const siteId = sanitizeId(rawSiteId).toLowerCase();
  if (!siteId || siteId !== rawSiteId.toLowerCase()) {
    return {
      status: 400,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { error: 'Missing or invalid site parameter.', code: 'invalid_site' },
    };
  }

  let sites;
  try {
    sites = loadEmbedSites(process.env);
  } catch (err) {
    return {
      status: 500,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { error: err.message || 'Embed sites configuration is invalid.', code: 'invalid_config' },
    };
  }

  const site = sites[siteId];
  if (!site) {
    return {
      status: 404,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { error: `Unknown embed site: ${siteId}`, code: 'unknown_site' },
    };
  }

  const store = getStore();
  const now = Date.now();
  const [heartbeats, agentNodes, sessionResponse, githubConfig, branding] = await Promise.all([
    store.listHosts(),
    typeof store.listAgentNodes === 'function' ? store.listAgentNodes() : [],
    handleListSessions(request),
    loadGithubReadinessBindings(store, member),
    loadBootstrapBranding(() => store, true, context),
  ]);
  if (sessionResponse.status !== 200) return sessionResponse;

  const hbMap = new Map((heartbeats || []).map((h) => [h.hostId, h]));
  const nodeMap = new Map((agentNodes || []).map((n) => [n.agentId, n]));
  const allIds = Array.from(new Set([...nodeMap.keys(), ...hbMap.keys()]));
  const mergedHosts = allIds.map((id) =>
    mergeAgentWithHeartbeat(nodeMap.get(id) || null, hbMap.get(id) || null, now, member, githubConfig),
  );

  const payload = buildEmbedSitePayload({
    site,
    mergedHosts,
    sessions: sessionResponse.jsonBody.sessions,
  });

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ...payload,
      member: toPublicMember(member),
      defaultExecutionMode: resolveDefaultExecutionMode(),
      branding,
    },
  };
}

app.http('embedConfigGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'embed/config',
  handler: handleGetEmbedConfig,
});

module.exports = {
  handleGetEmbedConfig,
  extractSiteQueryParam,
};
