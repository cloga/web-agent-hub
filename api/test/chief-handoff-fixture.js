'use strict';

const Module = require('node:module');

const origLoad = Module._load;
const routes = new Map();
Module._load = function (name, ...args) {
  return name === '@azure/functions' ? { app: { http(name, route) { routes.set(name, route); } } } : origLoad.call(this, name, ...args);
};
require('../src/functions/superMasterProjects');
const { handleChiefHandoff, handleChiefHandoffReadback } = require('../src/functions/chiefHandoff');
const { handleListHumanDecisions, handleResolveHumanDecision } = require('../src/functions/decisions');
const { handlePubsubCommand } = require('../src/functions/pubsub');
const { signSessionToken } = require('../src/lib/auth');
const { buildDeferredChiefHandoffRunId, createDeferredChiefHandoffApproval, resolveChiefHandoffApproval } = require('../src/lib/chiefHandoffApproval');
require('../src/functions/sessions');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
Module._load = origLoad;

const HOST_TOKEN = 'synthetic-host-token-handoff-test';

function makeRequest(body, token = HOST_TOKEN) {
  return {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    json: async () => body,
  };
}

async function setupFixture(t, { withChief = true } = {}) {
  const prevEnv = {
    HUB_SESSION_SECRET: process.env.HUB_SESSION_SECRET,
    HUB_MEMBERS_JSON: process.env.HUB_MEMBERS_JSON,
    HUB_HOST_TOKENS_JSON: process.env.HUB_HOST_TOKENS_JSON,
  };
  process.env.HUB_SESSION_SECRET = 'synthetic-handoff-secret-for-tests';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner-1', displayName: 'Owner', role: 'owner', passcode: 'p1', allowedHosts: [] },
  ]);
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({
    'host-a': HOST_TOKEN,
    'host-b': 'synthetic-other-host-token',
  });
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));

  const now = new Date().toISOString();
  await store.saveAgentNode({ agentId: 'host-a', allowedMembers: ['owner-1'], displayName: 'Home Copilot' });
  await store.saveAgentNode({ agentId: 'host-b', allowedMembers: ['owner-1'], displayName: 'Chief Host' });
  await store.upsertHost({ hostId: 'host-a', adapterType: 'copilot-cli', lastSeenAt: now });
  await store.upsertHost({ hostId: 'host-b', adapterType: 'copilot-cli', lastSeenAt: now });

  await store.createSession({
    sessionId: 's_ordinary',
    hostId: 'host-a',
    memberId: 'owner-1',
    title: 'agent-practices sync',
    workspaceTitle: 'agent-practices',
  });
  await store.createSession({
    sessionId: 's_workorder',
    hostId: 'host-a',
    memberId: 'owner-1',
    workOrderId: 'wo_1',
    title: 'WO child',
  });
  if (withChief) {
    await store.createSession({
      sessionId: 's_chief',
      hostId: 'host-b',
      memberId: 'owner-1',
      isSuperMaster: true,
      title: 'Chief',
    });
  }
  return store;
}

module.exports = {
  routes, handleChiefHandoff, handleChiefHandoffReadback, handleListHumanDecisions, handleResolveHumanDecision,
  handlePubsubCommand, signSessionToken, buildDeferredChiefHandoffRunId, createDeferredChiefHandoffApproval,
  resolveChiefHandoffApproval, HOST_TOKEN, makeRequest, setupFixture,
};
