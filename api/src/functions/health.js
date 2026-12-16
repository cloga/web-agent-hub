'use strict';

const { app } = require('@azure/functions');
const { getAuthConfig } = require('../lib/auth');
const { isDeployed, allowDevDefaults } = require('../lib/deploymentEnvironment');
const { deriveWebAuthnContext } = require('../lib/webauthn');
const { hubPremergeReadiness } = require('../lib/githubAuth');
const { getProductionRelease } = require('../lib/postDeployCanary');
const pkg = require('../../package.json');

async function handleHealth(request, context) {
  const storageConfigured = Boolean(String(process.env.HUB_STORAGE_CONNECTION_STRING || '').trim());
  const pubsubConfigured = Boolean(String(process.env.WEB_PUBSUB_CONNECTION_STRING || '').trim());
  const sessionSecretConfigured = String(process.env.HUB_SESSION_SECRET || '').trim().length >= 16;
  let auth;
  let dev = false;
  const deployed = isDeployed();
  let originConfigured = !deployed;
  try {
    dev = allowDevDefaults();
    auth = getAuthConfig();
    if (deployed) {
      deriveWebAuthnContext();
      originConfigured = true;
    }
  } catch {
    context?.error('Invalid Hub authentication configuration.');
  }
  const ok = Boolean(auth && originConfigured
    && (!deployed || (storageConfigured && pubsubConfigured && sessionSecretConfigured)));
  if (!ok) context?.error('Hub readiness check failed.');
  const release = getProductionRelease();

  return {
    status: ok ? 200 : 503,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok,
      service: 'web-agent-hub-api',
      version: String(pkg.version || '0.1.0'),
      ...(release ? { deployedCommit: release.sha } : {}),
      storageConfigured,
      pubsubConfigured,
      sessionSecretConfigured: sessionSecretConfigured || dev,
      hubControlPlane: hubPremergeReadiness(),
      ...(auth ? { auth } : {}),
      timestamp: new Date().toISOString(),
    },
  };
}

app.http('health', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'health',
  handler: handleHealth,
});

module.exports = {
  handleHealth,
};
