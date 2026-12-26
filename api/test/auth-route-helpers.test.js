'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { signSessionToken } = require('../src/lib/auth');
const { MemoryStore } = require('../src/lib/store');
const {
  HOST_ONLINE_THRESHOLD_MS,
  DEFAULT_MAX_BODY_BYTES,
  response,
  validId,
  online,
  owner,
  bodyOf,
  hostForOwner,
} = require('../src/lib/authRouteHelpers');

function setupAuthEnv(t) {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_SESSION_SECRET = 'auth-route-helpers-test-secret-123456';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner-all', role: 'owner', allowedHosts: ['*'] },
    { memberId: 'owner-limited', role: 'owner', allowedHosts: ['host-a'] },
    { memberId: 'family-member', role: 'family', allowedHosts: ['*'] },
  ]);
  t.after(() => {
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
  });
}

function cookieRequest(memberId) {
  return {
    headers: new Map(memberId ? [['cookie', `hub_session=${signSessionToken(memberId, process.env)}`]] : []),
  };
}

test('response sets Cache-Control: no-store and merges extra headers', () => {
  assert.deepEqual(response(200, { ok: true }), {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { ok: true },
  });
  assert.deepEqual(response(409, { error: 'host_busy' }, { 'Retry-After': '12' }), {
    status: 409,
    headers: { 'Cache-Control': 'no-store', 'Retry-After': '12' },
    jsonBody: { error: 'host_busy' },
  });
});

test('validId accepts safe 1..64 char identifiers and rejects dots, non-strings, and bad chars', () => {
  assert.equal(validId('host-1'), true);
  assert.equal(validId('a.b_c-0'), true);
  assert.equal(validId('a'.repeat(64)), true);

  for (const bad of ['', '.', '..', 'a'.repeat(65), 'host/1', 'host 1', null, undefined, 123, {}]) {
    assert.equal(validId(bad), false, `expected validId(${JSON.stringify(bad)}) to be false`);
  }
});

test('online enforces the 90000ms heartbeat threshold and rejects invalid timestamps', () => {
  assert.equal(HOST_ONLINE_THRESHOLD_MS, 90000);
  const now = Date.now();
  assert.equal(online({ lastSeenAt: new Date(now).toISOString() }), true);
  assert.equal(online({ lastSeenAt: new Date(now - 89000).toISOString() }), true);
  assert.equal(online({ lastSeenAt: new Date(now - 91000).toISOString() }), false);
  assert.equal(online({ lastSeenAt: 'not-a-date' }), false);
  assert.equal(online({}), false);
  assert.equal(online(null), false);
});

test('owner returns 401 for unauthenticated, 403 for non-owner, and member for owner', (t) => {
  setupAuthEnv(t);

  const unauth = owner(cookieRequest(null));
  assert.equal(unauth.error.status, 401);
  assert.deepEqual(unauth.error.jsonBody, { error: 'Unauthorized' });
  assert.equal(unauth.error.headers['Cache-Control'], 'no-store');

  const forbidden = owner(cookieRequest('family-member'));
  assert.equal(forbidden.error.status, 403);
  assert.deepEqual(forbidden.error.jsonBody, { error: 'Forbidden' });
  assert.equal(forbidden.error.headers['Cache-Control'], 'no-store');

  const ok = owner(cookieRequest('owner-all'));
  assert.equal(ok.error, undefined);
  assert.equal(ok.member.memberId, 'owner-all');
  assert.equal(ok.member.role, 'owner');
});

test('bodyOf validates plain objects, enforces default and custom byte limits, and handles parse errors', async () => {
  assert.equal(DEFAULT_MAX_BODY_BYTES, 30000);

  const valid = await bodyOf({ json: async () => ({ a: 1 }) });
  assert.deepEqual(valid, { a: 1 });

  // Non-objects and JSON parse errors return null.
  for (const invalid of [[1, 2], null, 'text', 42, true]) {
    assert.equal(await bodyOf({ json: async () => invalid }), null);
  }
  assert.equal(await bodyOf({ json: async () => { throw new SyntaxError('bad json'); } }), null);

  // Respects default 30000-byte limit and custom 16000-byte limit (Copilot auth).
  const mediumPayload = { data: 'x'.repeat(20000) };
  assert.deepEqual(await bodyOf({ json: async () => mediumPayload }), mediumPayload);
  assert.equal(await bodyOf({ json: async () => mediumPayload }, 16000), null);

  const oversizedPayload = { data: 'x'.repeat(30000) };
  assert.equal(await bodyOf({ json: async () => oversizedPayload }), null);

  // Byte length counts UTF-8 bytes, not UTF-16 code units.
  const utf8Payload = { data: '中'.repeat(10) }; // 30 bytes + 11 bytes JSON wrapper = 41 bytes
  assert.deepEqual(await bodyOf({ json: async () => utf8Payload }, 41), utf8Payload);
  assert.equal(await bodyOf({ json: async () => utf8Payload }, 40), null);
});

test('hostForOwner enforces validId, existence, disabled state, and member ACL', async () => {
  const store = new MemoryStore();
  const ownerAll = { memberId: 'owner-all', role: 'owner', allowedHosts: ['*'] };
  const familyLimited = { memberId: 'family-limited', role: 'family', allowedHosts: ['host-a'] };

  // Invalid host IDs return null without querying the store.
  assert.equal(await hostForOwner(store, ownerAll, '..'), null);
  assert.equal(await hostForOwner(store, ownerAll, ''), null);

  // Unknown host returns null.
  assert.equal(await hostForOwner(store, ownerAll, 'missing-host'), null);

  // Heartbeat-only host is accessible to owner, denied to restricted non-owner via ACL.
  await store.upsertHost({ hostId: 'host-hb', displayName: 'HB Host', lastSeenAt: new Date().toISOString() });
  const hbResult = await hostForOwner(store, ownerAll, 'host-hb');
  assert.equal(hbResult.hb.hostId, 'host-hb');
  assert.equal(hbResult.node, null);
  assert.equal(await hostForOwner(store, familyLimited, 'host-hb'), null);

  // Enabled agent node is accessible when allowed by ACL and denied when excluded by allowedMembers.
  await store.saveAgentNode({ agentId: 'host-a', displayName: 'Host A', enabled: true, allowedMembers: ['family-limited'] });
  const nodeResult = await hostForOwner(store, familyLimited, 'host-a');
  assert.equal(nodeResult.node.agentId, 'host-a');
  assert.equal(nodeResult.hb, undefined);

  await store.saveAgentNode({ agentId: 'host-b', displayName: 'Host B', enabled: true, allowedMembers: ['other-member'] });
  assert.equal(await hostForOwner(store, familyLimited, 'host-b'), null);
  assert.equal((await hostForOwner(store, ownerAll, 'host-b')).node.agentId, 'host-b');

  // Disabled agent nodes (enabled: false or legacy disabled: true) are rejected even if heartbeat exists.
  await store.saveAgentNode({ agentId: 'host-disabled-1', enabled: false });
  await store.upsertHost({ hostId: 'host-disabled-1', lastSeenAt: new Date().toISOString() });
  assert.equal(await hostForOwner(store, ownerAll, 'host-disabled-1'), null);

  const legacyDisabledStore = {
    getAgentNode: async (id) => (id === 'host-disabled-2' ? { agentId: id, disabled: true } : null),
    listHosts: async () => [{ hostId: 'host-disabled-2', lastSeenAt: new Date().toISOString() }],
  };
  assert.equal(await hostForOwner(legacyDisabledStore, ownerAll, 'host-disabled-2'), null);
});
