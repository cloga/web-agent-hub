'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');
const load = Module._load;
Module._load = function (name, ...args) {
  return name === '@azure/functions' ? { app: { http() {} } } : load.call(this, name, ...args);
};
const { handleListSessions, handleSessionFavorites, handleCreateSession } = require('../src/functions/sessions');
const { AzureStorageStore, MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { signSessionToken } = require('../src/lib/auth');
Module._load = load;

const hubKey = JSON.stringify(['hub-chat']);
const nativeKey = JSON.stringify(['fixture-dsh', 'same-native-id']);
const peerKey = JSON.stringify(['fixture-copilot', 'same-native-id']);
const request = (memberId = 'alpha', body = {}) => ({
  headers: memberId ? { cookie: `hub_session=${signSessionToken(memberId)}` } : {},
  json: async () => body,
});
const edit = (body, member = 'alpha') => handleSessionFavorites(request(member, { memberId: member, ...body }));
const read = async (member) => (await handleListSessions(request(member))).jsonBody.favorites;
const keys = (snapshot) => snapshot.items.map((row) => row.key);
const workspace = (included = true) => [{
  workspaceId: 'repo', title: 'Synthetic Workspace', path: '/synthetic/repo',
  sessions: included ? [{ sessionId: 'same-native-id', title: 'Shared title', busy: true }] : [],
}];

async function fixture(t) {
  const config = {
    HUB_SESSION_SECRET: 'synthetic-favorites-secret-for-local-tests',
    HUB_MEMBERS_JSON: JSON.stringify(['alpha', 'beta'].map((memberId) => ({
      memberId, passcode: `synthetic-${memberId}`, allowedHosts: [],
    }))),
  };
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => previous === undefined ? delete process.env[key] : process.env[key] = previous);
  }
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  t.mock.method(store, 'listMessagePage', () => assert.fail('Favorites must not load a conversation body'));
  t.mock.method(store, 'listMessages', () => assert.fail('Favorites must not load a conversation body'));
  for (const [hostId, adapterType] of [['fixture-dsh', 'dsh'], ['fixture-copilot', 'copilot-cli']]) {
    await store.saveAgentNode({ agentId: hostId, allowedMembers: ['alpha', 'beta'], displayName: `Agent ${adapterType}` });
    await store.upsertHost({ hostId, adapterType, machine: `Machine ${adapterType}`, lastSeenAt: new Date().toISOString(),
      workspaceTree: workspace() });
  }
  await store.createSession({ sessionId: 'hub-chat', hostId: 'fixture-dsh', memberId: 'alpha', workspaceId: 'repo', title: 'Shared title' });
  return store;
}

test('independent clients share one order without losing updates or duplicating a retried mutation', async (t) => {
  await fixture(t);
  const [desktop, phone] = await Promise.all([read(), read()]);
  assert.equal(desktop.revision, phone.revision);
  const [addHub, addNative] = await Promise.all([
    edit({ action: 'add', key: hubKey, revision: desktop.revision }),
    edit({ action: 'add', key: nativeKey, revision: phone.revision }),
  ]);
  assert.deepEqual([addHub.status, addNative.status].sort(), [200, 409]);
  const winner = addHub.status === 200 ? hubKey : nativeKey;
  const loser = winner === hubKey ? nativeKey : hubKey;
  const afterRace = await read();
  assert.deepEqual(keys(afterRace), [winner]);
  assert.equal((await edit({ action: 'add', key: loser, revision: afterRace.revision })).status, 200);
  const latest = await read();
  const move = { action: 'move', key: loser, anchor: winner, position: 'before', revision: latest.revision };
  assert.equal((await edit(move)).status, 200);
  assert.equal((await edit(move)).status, 409);
  assert.deepEqual(keys(await read()), [loser, winner]);
  assert.deepEqual(keys(await read('beta')), []);
  assert.equal((await edit({ memberId: 'beta', action: 'remove', key: loser, revision: 3 })).status, 409);
  assert.deepEqual(keys(await read()), [loser, winner]);
  assert.equal((await edit({ action: 'remove', key: loser, revision: 3 })).status, 200);
  assert.deepEqual(keys(await read()), [winner]);
});

test('work-order sessions and their native aliases cannot reappear as sidebar favorites', async (t) => {
  const store = await fixture(t);
  const executionKey = JSON.stringify(['execution']);
  await store.createSession({
    sessionId: 'execution', hostId: 'fixture-dsh', memberId: 'alpha', workspaceId: 'repo',
    workOrderId: 'order', workOrderRoomId: 'super-master', dshSessionId: 'same-native-id',
  });
  const { sessions, favorites } = (await handleListSessions(request())).jsonBody;
  assert.ok(sessions.some((session) => session.sessionId === 'execution'), 'the session record remains available for direct navigation');
  for (const key of [executionKey, nativeKey]) {
    assert.equal((await edit({ action: 'add', key, revision: favorites.revision })).status, 404);
  }
  assert.equal((await edit({ action: 'add', key: hubKey, revision: favorites.revision })).status, 200);
  assert.deepEqual(keys(await read()), [hubKey]);
});

test('provenance is authorized, keeps raw native collisions separate, and survives truncation and offline hosts', async (t) => {
  const store = await fixture(t);
  for (const [revision, key] of [nativeKey, peerKey, hubKey].entries()) {
    assert.equal((await edit({ action: 'add', key, revision })).status, 200);
  }
  let snapshot = await read();
  assert.deepEqual(keys(snapshot), [nativeKey, peerKey, hubKey]);
  assert.deepEqual(snapshot.items.slice(0, 2).map((row) => [row.machine, row.agent, row.workspaceTitle, row.title]), [
    ['Machine dsh', 'Agent dsh', 'Synthetic Workspace', 'Shared title'],
    ['Machine copilot-cli', 'Agent copilot-cli', 'Synthetic Workspace', 'Shared title'],
  ]);
  assert.equal(snapshot.items[0].workspacePath, '/synthetic/repo');
  await store.upsertHost({ hostId: 'fixture-dsh', workspaceTree: workspace(false) });
  assert.deepEqual(keys(await read()), [peerKey, hubKey]);
  await store.upsertHost({ hostId: 'fixture-dsh', workspaceTree: workspace() });
  store.hosts.get('fixture-dsh').lastSeenAt = '2020-01-01T00:00:00Z';
  snapshot = await read();
  assert.deepEqual(keys(snapshot), [nativeKey, peerKey, hubKey]);
  assert.equal(snapshot.items[0].online, false);
  assert.equal(snapshot.revision, 3);

  await store.saveAgentNode({ agentId: 'fixture-dsh', allowedMembers: ['alpha'], hiddenWorkspaces: { alpha: ['repo'] } });
  assert.deepEqual(keys(await read()), [peerKey]);
  assert.equal((await edit({ action: 'remove', key: nativeKey, revision: 3 })).status, 404);
  assert.equal((await edit({ action: 'move', key: peerKey, anchor: hubKey, position: 'before', revision: 3 })).status, 404);
  await store.saveAgentNode({ agentId: 'fixture-dsh', allowedMembers: ['alpha'], hiddenWorkspaces: {} });
  await store.updateSession('hub-chat', { archivedAt: '2026-01-01T00:00:00Z' });
  assert.deepEqual(keys(await read()), [nativeKey, peerKey]);
  await store.deleteSession('hub-chat');
  assert.deepEqual(keys(await read()), [nativeKey, peerKey]);
  await store.deleteAgentNode('fixture-dsh');
  assert.deepEqual(keys(await read()), [peerKey]);
  assert.equal((await edit({ action: 'add', key: nativeKey, revision: 3 }, 'beta')).status, 409);
});

test('native favorites open the original binding, and cannot materialize an absent or revoked summary', async (t) => {
  const store = await fixture(t);
  const open = () => handleCreateSession(request('alpha', { favoriteKey: nativeKey, favoriteMemberId: 'alpha' }));
  assert.equal((await open()).status, 404);
  assert.equal((await edit({ action: 'add', key: nativeKey, revision: 0 })).status, 200);
  const first = await open();
  assert.equal(first.status, 201);
  assert.equal(first.jsonBody.session.dshSessionId, 'same-native-id');
  await store.upsertHost({ hostId: 'fixture-dsh', workspaceTree: workspace(false) });
  assert.equal((await open()).jsonBody.session.sessionId, first.jsonBody.session.sessionId);
  assert.deepEqual(keys(await read()), [nativeKey]);
  await store.saveAgentNode({ agentId: 'fixture-dsh', allowedMembers: ['beta'] });
  assert.equal((await open()).status, 404);
  assert.deepEqual(keys(await read()), []);
});

test('a starred Hub conversation does not acquire a second favorite when it gains a native binding', async (t) => {
  const store = await fixture(t);
  assert.equal((await edit({ action: 'add', key: hubKey, revision: 0 })).status, 200);
  await store.updateSession('hub-chat', { dshSessionId: 'same-native-id' });
  assert.equal((await edit({ action: 'add', key: nativeKey, revision: 1 })).status, 200);
  const snapshot = await read();
  assert.deepEqual(keys(snapshot), [hubKey]);
  assert.equal(snapshot.items[0].dshSessionId, 'same-native-id');
  assert.equal(snapshot.revision, 1);
});

test('a recreated native binding does not inherit a deleted Hub favorite', async (t) => {
  const store = await fixture(t);
  const open = () => handleCreateSession(request('alpha', {
    hostId: 'fixture-dsh', workspaceId: 'repo', dshSessionId: 'same-native-id',
  }));
  const { jsonBody: { session: original } } = await open();
  const key = JSON.stringify([original.sessionId]);
  assert.equal((await edit({ action: 'add', key, revision: 0 })).status, 200);
  await store.deleteSession(original.sessionId);
  assert.deepEqual(keys(await read()), []);
  await open();
  assert.deepEqual(keys(await read()), []);
  assert.equal((await edit({ action: 'add', key, revision: 1 })).status, 200);
  assert.deepEqual(keys(await read()), [key]);
});

test('favoriting a specific Hub binding does not substitute a newer restricted legacy alias', async (t) => {
  const store = await fixture(t);
  await store.updateSession('hub-chat', { dshSessionId: 'same-native-id' });
  store.sessions.get('hub-chat').updatedAt = '2026-01-01T00:00:00Z';
  await store.createSession({ sessionId: 'other-alias', hostId: 'fixture-dsh', memberId: 'beta',
    workspaceId: 'restricted', dshSessionId: 'same-native-id', title: 'Private fixture' });
  await store.saveAgentNode({ agentId: 'fixture-dsh', allowedMembers: ['alpha', 'beta'],
    hiddenWorkspaces: { alpha: ['restricted'] } });
  assert.equal((await edit({ action: 'add', key: hubKey, revision: 0 })).status, 200);
  assert.equal((await read()).items[0].sessionId, 'hub-chat');
  const opened = await handleCreateSession(request('alpha', { favoriteKey: hubKey, favoriteMemberId: 'alpha' }));
  assert.equal(opened.jsonBody.session.sessionId, 'hub-chat');
});

test('opening the same unsynced native chat concurrently from Favorites and Machines uses one binding', async (t) => {
  const store = await fixture(t);
  assert.equal((await edit({ action: 'add', key: nativeKey, revision: 0 })).status, 200);
  const originalList = store.listSessionsForMember.bind(store);
  const barrier = Promise.withResolvers();
  let arrived = 0;
  t.mock.method(store, 'listSessionsForMember', async (...args) => {
    const snapshot = await originalList(...args);
    if (++arrived === 2) barrier.resolve();
    await barrier.promise;
    return snapshot;
  });
  const [favorite, tree] = await Promise.all([
    handleCreateSession(request('alpha', { favoriteKey: nativeKey, favoriteMemberId: 'alpha' })),
    handleCreateSession(request('alpha', { hostId: 'fixture-dsh', workspaceId: 'repo', dshSessionId: 'same-native-id' })),
  ]);
  assert.equal(favorite.jsonBody.session.sessionId, tree.jsonBody.session.sessionId);
  assert.equal((await originalList('alpha', true)).filter((session) => session.dshSessionId === 'same-native-id').length, 1);
});

test('unavailable slots can be reclaimed explicitly without exposing references or clearing them on refresh', async (t) => {
  const store = await fixture(t);
  const refs = Array.from({ length: 49 }, (_, index) => ({ key: JSON.stringify([`deleted-fixture-${index}`]) }));
  refs.push({ key: nativeKey });
  await store.saveSessionFavorites('alpha', 0, refs);
  await store.upsertHost({ hostId: 'fixture-dsh', workspaceTree: workspace(false) });
  const full = await edit({ action: 'add', key: hubKey, revision: 1 });
  assert.equal(full.status, 409);
  assert.equal(full.jsonBody.code, 'FAVORITES_LIMIT_UNAVAILABLE');
  assert.deepEqual(full.jsonBody.favorites.items, []);
  assert.equal((await store.getSessionFavorites('alpha')).refs.length, 50);
  assert.equal((await edit({ action: 'clear-unavailable', revision: 0 })).status, 409);
  assert.equal((await edit({ action: 'clear-unavailable', revision: 1 })).status, 200);
  assert.equal((await edit({ action: 'add', key: hubKey, revision: 2 })).status, 200);
  assert.deepEqual(keys(await read()), [hubKey]);
});

test('Azure storage conditionally updates only the member row and propagates a write failure', async () => {
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  const data = new Map();
  store.sessionsTable = {
    async getEntity(partition, row) {
      assert.equal(partition, 'session-favorites');
      if (!data.has(row)) throw Object.assign(new Error('missing'), { statusCode: 404 });
      return { ...data.get(row) };
    },
    async createEntity(entity) {
      if (data.has(entity.rowKey)) throw Object.assign(new Error('exists'), { statusCode: 409 });
      data.set(entity.rowKey, { ...entity, etag: 'initial' });
    },
    async updateEntity(entity, mode, { etag }) {
      assert.equal(mode, 'Replace');
      assert.equal(etag, 'initial');
      if (entity.rowKey === 'alpha') throw new Error('injected storage write failure');
    },
  };
  assert.equal(await store.saveSessionFavorites('alpha', 0, [{ key: hubKey }]), true);
  assert.equal(await store.saveSessionFavorites('alpha', 0, [{ key: peerKey }]), false);
  assert.deepEqual(await store.getSessionFavorites('beta'), { revision: 0, refs: [] });
  await assert.rejects(store.saveSessionFavorites('alpha', 1, []), /injected storage write failure/);
  assert.deepEqual(await store.getSessionFavorites('alpha'), { revision: 1, refs: [{ key: hubKey }] });
});

test('online host activeSessionIds marks single-chat sessions and favorites busy without native lockfiles', async (t) => {
  const store = await fixture(t);
  await store.upsertHost({
    hostId: 'fixture-dsh',
    adapterType: 'dsh',
    machine: 'Machine dsh',
    lastSeenAt: new Date().toISOString(),
    activeSessionIds: ['hub-chat'],
    workspaceTree: [{
      workspaceId: 'repo',
      title: 'Synthetic Workspace',
      path: '/synthetic/repo',
      sessions: [{ sessionId: 'same-native-id', title: 'Shared title', busy: false }],
    }],
  });
  assert.equal((await edit({ action: 'add', key: hubKey, revision: 0 })).status, 200);
  const res = await handleListSessions(request());
  const session = res.jsonBody.sessions.find((s) => s.sessionId === 'hub-chat');
  const favorite = res.jsonBody.favorites.items.find((item) => item.key === hubKey);
  assert.equal(session?.busy, true);
  assert.equal(favorite?.busy, true);

  store.hosts.get('fixture-dsh').lastSeenAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const offlineRes = await handleListSessions(request());
  const offlineSession = offlineRes.jsonBody.sessions.find((s) => s.sessionId === 'hub-chat');
  const offlineFavorite = offlineRes.jsonBody.favorites.items.find((item) => item.key === hubKey);
  assert.notEqual(offlineSession?.busy, true);
  assert.equal(offlineFavorite?.busy, false);
});

test('favorites project source modelPreference and session creation accepts initial chatPreferences', async (t) => {
  const store = await fixture(t);
  await store.updateSession('hub-chat', {
    chatPreferences: { model: { revision: 2, value: { mode: 'pinned', id: 'claude-opus-4.6' } } },
  });
  assert.equal((await edit({ action: 'add', key: hubKey, revision: 0 })).status, 200);
  let snapshot = await read();
  assert.deepEqual(snapshot.items[0].modelPreference, { mode: 'pinned', id: 'claude-opus-4.6' });

  const created = await handleCreateSession(request('alpha', {
    hostId: 'fixture-dsh',
    workspaceId: 'repo',
    title: '新对话',
    chatPreferences: { model: { expectedRevision: 0, value: snapshot.items[0].modelPreference } },
  }));
  assert.equal(created.status, 201);
  assert.deepEqual(created.jsonBody.session.chatPreferences, {
    model: { revision: 1, value: { mode: 'pinned', id: 'claude-opus-4.6' } },
  });
  const stored = await store.getSession(created.jsonBody.session.sessionId);
  assert.deepEqual(stored.chatPreferences, {
    model: { revision: 1, value: { mode: 'pinned', id: 'claude-opus-4.6' } },
  });

  // Explicit automatic preference is also preserved on projection and creation.
  await store.updateSession('hub-chat', {
    chatPreferences: { model: { revision: 3, value: { mode: 'automatic' } } },
  });
  snapshot = await read();
  assert.deepEqual(snapshot.items[0].modelPreference, { mode: 'automatic' });

  // Invalid initial chatPreferences (non-zero expectedRevision or imported native binding) are rejected.
  const badRevision = await handleCreateSession(request('alpha', {
    hostId: 'fixture-dsh',
    workspaceId: 'repo',
    chatPreferences: { model: { expectedRevision: 1, value: { mode: 'pinned', id: 'claude-opus-4.6' } } },
  }));
  assert.equal(badRevision.status, 400);

  const importedWithPrefs = await handleCreateSession(request('alpha', {
    hostId: 'fixture-dsh',
    workspaceId: 'repo',
    dshSessionId: 'native-extra',
    chatPreferences: { model: { expectedRevision: 0, value: { mode: 'pinned', id: 'claude-opus-4.6' } } },
  }));
  assert.equal(importedWithPrefs.status, 400);
});

test('favorites project relayOnly flag for Pure Relay sessions only', async (t) => {
  const store = await fixture(t);
  await store.createSession({
    sessionId: 'relay-chat',
    hostId: 'fixture-dsh',
    memberId: 'alpha',
    workspaceId: 'repo',
    title: 'Relay session',
    relayOnly: true,
  });
  const relayKey = JSON.stringify(['relay-chat']);
  assert.equal((await edit({ action: 'add', key: hubKey, revision: 0 })).status, 200);
  assert.equal((await edit({ action: 'add', key: relayKey, revision: 1 })).status, 200);
  const snapshot = await read();
  const regularItem = snapshot.items.find((item) => item.key === hubKey);
  const relayItem = snapshot.items.find((item) => item.key === relayKey);
  assert.equal(regularItem?.relayOnly, undefined);
  assert.equal(relayItem?.relayOnly, true);
});

