'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const routes = new Map();
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === '@azure/functions') return { app: { http: (_, route) => routes.set(route.route, route) } };
  return originalLoad.call(this, request, ...args);
};
require('../src/functions/clusterTopology');
Module._load = originalLoad;

const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');

const topology = routes.get('cluster/topology');
const cordon = routes.get('cluster/hosts/{hostId}/cordon');

function fixture(t) {
  const env = process.env;
  process.env = { ...env, HUB_SESSION_SECRET: 'cluster-test-secret', HUB_HOST_TOKENS_JSON: '{"worker":"host-token"}',
    HUB_MEMBERS_JSON: JSON.stringify([
      { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      { memberId: 'guest', role: 'family', allowedHosts: ['*'] },
    ]) };
  delete process.env.HUB_STORAGE_CONNECTION_STRING;
  delete process.env.HUB_OWNER_GITHUB_LOGIN;
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => {
    resetStoreForTest();
    process.env = env;
  });
  const headers = (memberId) => new Headers({
    cookie: buildSessionCookie(signSessionToken(memberId)),
  });
  const request = (body, hostId = 'worker', memberId = 'owner') => ({
    headers: headers(memberId), params: { hostId }, json: async () => body,
  });
  return { store, request };
}

test('both registered cluster routes require a member owner, not merely access to all hosts', async (t) => {
  const { store, request } = fixture(t);
  assert.deepEqual(topology.methods, ['GET']);
  assert.deepEqual(cordon.methods, ['POST']);
  await store.upsertHost({ hostId: 'worker' });
  const authorizedNodeOnly = { ...request({ cordoned: true }),
    headers: new Headers({ authorization: 'Bearer host-token', 'x-hub-host-id': 'worker' }) };
  for (const { handler } of [topology, cordon]) {
    assert.equal((await handler({ headers: new Headers() })).status, 401);
    assert.equal((await handler(authorizedNodeOnly)).status, 401);
    assert.equal((await handler(request({ cordoned: true }, 'worker', 'guest'))).status, 403);
  }
  assert.equal((await store.getHost('worker')).cordoned, undefined);
});

test('cordon rejects malformed input, preserves heartbeat data, and exposes only projected topology', async (t) => {
  const { store, request } = fixture(t);
  const secret = 'DO-NOT-PROJECT';
  const lastSeenAt = '2026-12-01T00:00:00.000Z';
  await store.upsertHost({ hostId: 'worker', adapterType: secret, token: secret, machine: secret,
    githubAuth: { token: secret }, azureAuth: { profile: secret },
    workspaceTree: [{ path: secret }], controlPlane: { probes: { githubApi: { ok: false, reason: secret } } },
  });
  store.hosts.get('worker').lastSeenAt = lastSeenAt;
  assert.equal((await cordon.handler({ ...request(), json: async () => { throw new SyntaxError('invalid'); } })).status, 400);
  for (const body of [null, {}, { cordoned: 'true' }, { cordoned: false, reason: 7 },
    { cordoned: true, reason: 'a'.repeat(201) }, { cordoned: true, reason: 'one\ntwo' }]) {
    assert.equal((await cordon.handler(request(body))).status, 400);
  }
  assert.equal((await cordon.handler(request({ cordoned: true }, 'wor!ker'))).status, 400);
  assert.equal((await cordon.handler(request({ cordoned: true }, 'unregistered'))).status, 404);
  assert.equal(await store.getHost('unregistered'), null);

  const set = await cordon.handler(request({ cordoned: true, reason: ` ${secret} ` }));
  assert.equal(set.status, 200);
  assert.deepEqual(set.jsonBody, { hostId: 'worker', cordoned: true, cordonedAt: (await store.getHost('worker')).cordonedAt });
  assert.equal((await store.getHost('worker')).cordonedReason, secret);
  assert.equal((await store.getHost('worker')).lastSeenAt, lastSeenAt);
  const view = await topology.handler(request());
  assert.equal(view.status, 200);
  assert.equal(view.headers['Cache-Control'], 'no-store');
  assert.doesNotMatch(JSON.stringify(view.jsonBody), new RegExp(secret));
  assert.deepEqual(view.jsonBody.runtimes[0].taints.map(({ key }) => key), ['node.hub/cordoned', 'node.hub/offline']);
  assert.equal(view.jsonBody.runtimes[0].conditions.find(({ type }) => type === 'Cordoned').lastTransitionTime, set.jsonBody.cordonedAt);

  const cleared = await cordon.handler(request({ cordoned: false }));
  assert.equal(cleared.status, 200);
  assert.equal(cleared.jsonBody.cordoned, false);
  assert.equal((await store.getHost('worker')).cordonedReason, '');
  await store.upsertHost({ hostId: 'worker', cordoned: true }); // Heartbeat writers cannot override the owner.
  assert.equal((await store.getHost('worker')).cordoned, false);
  assert.deepEqual((await topology.handler(request())).jsonBody.runtimes[0].taints.map(({ key }) => key),
    ['auth.hub/github-degraded']);
});
