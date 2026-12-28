'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

const origLoad = Module._load;
Module._load = function (name, ...args) {
  return name === '@azure/functions' ? { app: { http() {} } } : origLoad.call(this, name, ...args);
};
const { signSessionToken } = require('../src/lib/auth');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const {
  handleCreateSession,
  handleListSessions,
  handleSessionFavorites,
} = require('../src/functions/sessions');
Module._load = origLoad;

const {
  MAX_RECENT_SESSIONS_PER_WORKSPACE,
  WORKSPACE_RETENTION_ARCHIVE_REASON,
  resolveDefaultWorkspaceSessionTitle,
  resolveDirectSessionTitle,
} = require('../src/lib/sessionRetention');

function makeReq(memberId, body = null, { method = 'POST', url = 'http://localhost/api/sessions' } = {}) {
  return {
    method,
    url,
    headers: { cookie: `hub_session=${signSessionToken(memberId)}` },
    params: {},
    json: async () => body,
  };
}

async function setupFixture(t, { hostActiveSessionIds = [] } = {}) {
  const envPatch = {
    HUB_SESSION_SECRET: 'session-retention-test-secret',
    HUB_MEMBERS_JSON: JSON.stringify([{ memberId: 'alpha', passcode: 'synthetic-alpha', allowedHosts: [] }]),
  };
  for (const [k, v] of Object.entries(envPatch)) {
    const prev = process.env[k];
    process.env[k] = v;
    t.after(() => (prev === undefined ? delete process.env[k] : (process.env[k] = prev)));
  }
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));

  const workspaceTree = [
    { workspaceId: 'ws-a', title: 'Repo A', path: '/repos/a', sessions: [] },
    { workspaceId: 'ws-b', title: 'Repo B', path: '/repos/b', sessions: [] },
  ];
  await store.saveAgentNode({
    agentId: 'host-1',
    displayName: 'Host 1',
    adapterType: 'copilot-cli',
    allowedMembers: ['alpha'],
  });
  await store.upsertHost({
    hostId: 'host-1',
    displayName: 'Host 1',
    adapterType: 'copilot-cli',
    lastSeenAt: new Date().toISOString(),
    activeSessionIds: hostActiveSessionIds,
    workspaceTree,
  });
  return store;
}

test('empty new-chat reuse reuses idle untitled direct chat and skips non-reusable requests', async (t) => {
  const store = await setupFixture(t);

  // First default creation creates a new empty session defaulting to the repo/workspace name.
  const first = await handleCreateSession(makeReq('alpha', { hostId: 'host-1', workspaceId: 'ws-a' }));
  assert.equal(first.status, 201);
  const sid1 = first.jsonBody.session.sessionId;
  assert.equal(first.jsonBody.session.title, 'Repo A');

  // Second default creation in the same workspace (with placeholder or repo title) reuses sid1.
  const reused = await handleCreateSession(makeReq('alpha', { hostId: 'host-1', workspaceId: 'ws-a', title: '新对话' }));
  assert.equal(reused.status, 200);
  assert.equal(reused.jsonBody.reused, true);
  assert.equal(reused.jsonBody.session.sessionId, sid1);

  const reusedWithRepoTitle = await handleCreateSession(makeReq('alpha', { hostId: 'host-1', workspaceId: 'ws-a', title: 'Repo A' }));
  assert.equal(reusedWithRepoTitle.status, 200);
  assert.equal(reusedWithRepoTitle.jsonBody.reused, true);
  assert.equal(reusedWithRepoTitle.jsonBody.session.sessionId, sid1);

  // Different workspace creates a distinct session defaulting to its own repo name.
  const otherWs = await handleCreateSession(makeReq('alpha', { hostId: 'host-1', workspaceId: 'ws-b' }));
  assert.equal(otherWs.status, 201);
  assert.equal(otherWs.jsonBody.session.title, 'Repo B');
  assert.notEqual(otherWs.jsonBody.session.sessionId, sid1);

  // Custom title, explicit relayOnly mismatch, or reuseEmpty: false do NOT reuse sid1.
  const customTitle = await handleCreateSession(makeReq('alpha', {
    hostId: 'host-1', workspaceId: 'ws-a', title: 'Custom Investigation',
  }));
  assert.equal(customTitle.status, 201);
  assert.equal(customTitle.jsonBody.session.title, 'Custom Investigation');
  assert.notEqual(customTitle.jsonBody.session.sessionId, sid1);

  // An empty session with titleCustom=true matching workspaceTitle must NOT be reused.
  await store.updateSession(sid1, { titleCustom: true });
  const afterCustomFlag = await handleCreateSession(makeReq('alpha', { hostId: 'host-1', workspaceId: 'ws-a' }));
  assert.equal(afterCustomFlag.status, 201);
  assert.equal(afterCustomFlag.jsonBody.session.title, 'Repo A');
  assert.notEqual(afterCustomFlag.jsonBody.session.sessionId, sid1);
  await store.deleteSession(afterCustomFlag.jsonBody.session.sessionId);
  await store.updateSession(sid1, { titleCustom: false });

  const relayChat = await handleCreateSession(makeReq('alpha', {
    hostId: 'host-1', workspaceId: 'ws-a', relayOnly: true,
  }));
  assert.equal(relayChat.status, 201);
  assert.notEqual(relayChat.jsonBody.session.sessionId, sid1);

  const optOut = await handleCreateSession(makeReq('alpha', {
    hostId: 'host-1', workspaceId: 'ws-a', reuseEmpty: false,
  }));
  assert.equal(optOut.status, 201);
  assert.notEqual(optOut.jsonBody.session.sessionId, sid1);

  // Once sid1 has a message, subsequent default creation creates a fresh session (reusing optOut first, then creating new after optOut gets a message).
  await store.appendMessage(sid1, { role: 'user', content: 'hello' });
  await store.appendMessage(optOut.jsonBody.session.sessionId, { role: 'user', content: 'second' });
  const fresh = await handleCreateSession(makeReq('alpha', { hostId: 'host-1', workspaceId: 'ws-a' }));
  assert.equal(fresh.status, 201);
  assert.notEqual(fresh.jsonBody.session.sessionId, sid1);
  assert.notEqual(fresh.jsonBody.session.sessionId, optOut.jsonBody.session.sessionId);
});

test('resolveDirectSessionTitle uses repo/workspace name with path basename, Super Master, and unbound fallbacks', () => {
  assert.equal(resolveDefaultWorkspaceSessionTitle({ workspaceTitle: 'web-agent-hub', workspacePath: '/repos/other' }), 'web-agent-hub');
  assert.equal(resolveDefaultWorkspaceSessionTitle({ workspacePath: '/home/user/repos/trinity-alpha/' }), 'trinity-alpha');
  assert.equal(resolveDefaultWorkspaceSessionTitle({ workspacePath: ['repos', 'web-agent-hub', ''].join('\\') }), 'web-agent-hub');
  assert.equal(resolveDefaultWorkspaceSessionTitle({}), '');

  assert.deepEqual(
    resolveDirectSessionTitle({ rawTitle: '', workspaceTitle: 'web-agent-hub' }),
    { title: 'web-agent-hub', defaultTitle: 'web-agent-hub' },
  );
  assert.deepEqual(
    resolveDirectSessionTitle({ rawTitle: '新对话', workspacePath: ['repos', 'agent-practices', ''].join('\\') }),
    { title: 'agent-practices', defaultTitle: 'agent-practices' },
  );
  assert.deepEqual(
    resolveDirectSessionTitle({ rawTitle: 'Custom Title', workspaceTitle: 'web-agent-hub' }),
    { title: 'Custom Title', defaultTitle: 'web-agent-hub' },
  );
  assert.deepEqual(
    resolveDirectSessionTitle({ rawTitle: '', workspaceTitle: 'web-agent-hub', isSuperMaster: true }),
    { title: 'Super Master', defaultTitle: 'Super Master' },
  );
  assert.deepEqual(
    resolveDirectSessionTitle({ rawTitle: '', workspaceTitle: '', workspacePath: '' }),
    { title: '新对话', defaultTitle: '新对话' },
  );
});

test('per-workspace retention keeps 10 most recent direct sessions and auto-archives overflow while exempting favorites, busy, and special sessions', async (t) => {
  const store = await setupFixture(t);

  // Seed 13 non-empty direct sessions in ws-a with deterministic timestamps.
  const seededIds = [];
  const baseMs = Date.now() - 60 * 60 * 1000;
  for (let i = 0; i < 13; i += 1) {
    const s = await store.createSession({
      memberId: 'alpha',
      hostId: 'host-1',
      workspaceId: 'ws-a',
      title: `Chat ${i + 1}`,
      agentType: 'copilot-cli',
    });
    await store.appendMessage(s.sessionId, { role: 'user', content: `msg ${i + 1}` });
    const ts = new Date(baseMs + i * 60_000).toISOString();
    store.sessions.get(s.sessionId).updatedAt = ts;
    seededIds.push(s.sessionId);
  }

  // Favorite the oldest session (index 0) and mark index 1 as busy on the host.
  const favSid = seededIds[0];
  const busySid = seededIds[1];
  const favKey = JSON.stringify([favSid]);
  const favRes = await handleSessionFavorites(makeReq('alpha', {
    memberId: 'alpha',
    action: 'add',
    key: favKey,
    revision: 0,
  }, { method: 'PATCH', url: 'http://localhost/api/sessions/favorites' }));
  assert.equal(favRes.status, 200);

  await store.upsertHost({
    hostId: 'host-1',
    displayName: 'Host 1',
    adapterType: 'copilot-cli',
    lastSeenAt: new Date().toISOString(),
    activeSessionIds: [busySid],
    workspaceTree: [
      { workspaceId: 'ws-a', title: 'Repo A', path: '/repos/a', sessions: [] },
      { workspaceId: 'ws-b', title: 'Repo B', path: '/repos/b', sessions: [] },
    ],
  });

  // Also add a Super Master session and a ws-b session that must remain untouched.
  const sm = await store.createSession({
    memberId: 'alpha',
    hostId: 'host-1',
    workspaceId: 'ws-a',
    title: 'Super Master',
    isSuperMaster: true,
    sessionRole: 'super_master',
  });
  const wsB = await store.createSession({
    memberId: 'alpha',
    hostId: 'host-1',
    workspaceId: 'ws-b',
    title: 'Repo B Chat',
  });

  // Listing sessions triggers lazy retention sweep for the legacy backlog.
  const listRes = await handleListSessions(makeReq('alpha', null, { method: 'GET' }));
  assert.equal(listRes.status, 200);
  const byId = new Map(listRes.jsonBody.sessions.map((s) => [s.sessionId, s]));

  // Of the 11 non-exempt sessions (indices 2..12), newest 10 (indices 3..12) remain active; index 2 is auto-archived.
  assert.equal(MAX_RECENT_SESSIONS_PER_WORKSPACE, 10);
  assert.equal(Boolean(byId.get(favSid).archivedAt), false, 'favorited old session must be exempt');
  assert.equal(Boolean(byId.get(busySid).archivedAt), false, 'busy old session must be exempt');
  assert.equal(Boolean(byId.get(sm.sessionId).archivedAt), false, 'Super Master must be exempt');
  assert.equal(Boolean(byId.get(wsB.sessionId).archivedAt), false, 'other workspace must be independent');

  assert.ok(byId.get(seededIds[2]).archivedAt, '11th oldest non-exempt session must be auto-archived');
  assert.equal(byId.get(seededIds[2]).archiveReason, WORKSPACE_RETENTION_ARCHIVE_REASON);
  for (let i = 3; i < 13; i += 1) {
    assert.equal(Boolean(byId.get(seededIds[i]).archivedAt), false, `recent session ${i + 1} must stay active`);
  }

  // Archived session preserves its message history (soft archive, not deletion).
  const archivedMsgs = await store.listMessages(seededIds[2], 10);
  assert.equal(archivedMsgs.length, 1);
  assert.equal(archivedMsgs[0].content, 'msg 3');

  // Creating one more new session in ws-a immediately archives seededIds[3] to maintain the 10-session cap.
  const created = await handleCreateSession(makeReq('alpha', {
    hostId: 'host-1', workspaceId: 'ws-a', title: 'Chat 14',
  }));
  assert.equal(created.status, 201);
  const afterCreate = await store.getSession(seededIds[3]);
  assert.ok(afterCreate.archivedAt, 'creating an 11th non-exempt session should archive the oldest non-exempt session');
  assert.equal(afterCreate.archiveReason, WORKSPACE_RETENTION_ARCHIVE_REASON);
});

test('sidebar retainRecentWorkspaceSessions caps at 10 while preserving exempt active, busy, and favorite items', () => {
  const code = fs.readFileSync(path.join(__dirname, '../../web/sidebar-collapse.js'), 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(code, sandbox);
  const { MAX_RECENT_WORKSPACE_SESSIONS, retainRecentWorkspaceSessions } = sandbox.window.HubSidebarCollapse;
  assert.equal(MAX_RECENT_WORKSPACE_SESSIONS, 10);

  const items = Array.from({ length: 15 }, (_, idx) => ({
    id: `s-${idx + 1}`,
    busy: idx === 12,
    favorite: idx === 13,
    active: idx === 14,
  }));
  const retained = retainRecentWorkspaceSessions(items, {
    isExempt: (item) => item.busy || item.favorite || item.active,
  });
  assert.deepEqual(
    Array.from(retained, (x) => x.id),
    ['s-1', 's-2', 's-3', 's-4', 's-5', 's-6', 's-7', 's-8', 's-9', 's-10', 's-13', 's-14', 's-15'],
  );

  // Verify real HubFavorites.createFavoritesController().isFavorited integrates with >10 workspace items.
  const favCode = fs.readFileSync(path.join(__dirname, '../../web/favorites.js'), 'utf8');
  const favSandbox = { window: {}, document: {}, navigator: { onLine: true } };
  vm.runInNewContext(favCode, favSandbox);
  const favController = favSandbox.window.HubFavorites.createFavoritesController({
    state: { member: { memberId: 'alpha' }, sessions: [], hosts: [], activeSessionId: null },
    els: {},
    embedMode: false,
    loadFavoritesCollapsed: () => false,
    saveFavoritesCollapsed: () => {},
    renderSessions: () => {},
    selectSession: () => {},
    toggleSidebar: () => {},
    refreshSessionsStatus: async () => {},
    api: async () => ({}),
    t: (k) => k,
    formatRelativeTime: () => '',
    createDragHandleIcon: () => ({}),
    bindSidebarReorder: () => {},
    getPendingModelPreference: () => null,
  });
  favController.currentFavorites().snapshot = {
    memberId: 'alpha',
    revision: 1,
    items: [
      { key: JSON.stringify(['s-14']), sessionId: 's-14' },
      { key: JSON.stringify(['host-1', 'dsh-15']), hostId: 'host-1', dshSessionId: 'dsh-15' },
    ],
  };
  const wsItems = Array.from({ length: 15 }, (_, idx) => ({
    hubSessionId: idx === 14 ? '' : `s-${idx + 1}`,
    dshSessionId: idx === 14 ? 'dsh-15' : '',
    busy: idx === 12,
  }));
  const kept = retainRecentWorkspaceSessions(wsItems, {
    isExempt: (item) => item.busy || favController.isFavorited('host-1', item.dshSessionId, item.hubSessionId),
  });
  assert.deepEqual(
    Array.from(kept, (x) => x.hubSessionId || x.dshSessionId),
    ['s-1', 's-2', 's-3', 's-4', 's-5', 's-6', 's-7', 's-8', 's-9', 's-10', 's-13', 's-14', 'dsh-15'],
  );
});

test('retention and empty-chat reuse fail closed when favorites fail to load and honor mutateSession aborts', async (t) => {
  const store = await setupFixture(t);
  const {
    tryReuseEmptyDirectSession,
    enforceWorkspaceSessionRetention,
  } = require('../src/lib/sessionRetention');

  const seededIds = [];
  const baseMs = Date.now() - 60 * 60 * 1000;
  for (let i = 0; i < 12; i += 1) {
    const s = await store.createSession({
      memberId: 'alpha',
      hostId: 'host-1',
      workspaceId: 'ws-fail-closed',
      title: i === 11 ? '新对话' : `Chat ${i + 1}`,
      agentType: 'copilot-cli',
    });
    if (i < 11) {
      await store.appendMessage(s.sessionId, { role: 'user', content: `msg ${i + 1}` });
    }
    const ts = new Date(baseMs + i * 60_000).toISOString();
    store.sessions.get(s.sessionId).updatedAt = ts;
    seededIds.push(s.sessionId);
  }

  // 1) Transient favorites error must fail closed: skip archiving and skip reuse.
  const failingFavStore = Object.create(store);
  failingFavStore.getSessionFavorites = async () => { throw new Error('transient table timeout'); };
  const archiveWhenFavFails = await enforceWorkspaceSessionRetention({
    store: failingFavStore,
    memberId: 'alpha',
    hostId: 'host-1',
    workspaceId: 'ws-fail-closed',
  });
  assert.deepEqual(archiveWhenFavFails.archivedIds, []);
  const archiveWhenNullRecord = await enforceWorkspaceSessionRetention({
    store,
    memberId: 'alpha',
    hostId: 'host-1',
    workspaceId: 'ws-fail-closed',
    favoriteRecord: null,
  });
  assert.deepEqual(archiveWhenNullRecord.archivedIds, []);
  const reuseWhenFavFails = await tryReuseEmptyDirectSession({
    store: failingFavStore,
    memberId: 'alpha',
    hostId: 'host-1',
    workspaceId: 'ws-fail-closed',
    body: {},
  });
  assert.equal(reuseWhenFavFails, null);

  // 2) Aborted mutateSession (e.g. candidate concurrently became busy) must not report reused or archived.
  const abortingStore = Object.create(store);
  abortingStore.mutateSession = async (sessionId, mutator) => {
    const existing = await store.getSession(sessionId);
    const busyCopy = { ...existing, queueActiveTurns: { 'turn-concurrent': {} } };
    const outcome = mutator(busyCopy);
    if (!outcome || outcome.abort) {
      return { session: busyCopy, result: outcome ? outcome.result : null };
    }
    return store.mutateSession(sessionId, mutator);
  };
  const abortedReuse = await tryReuseEmptyDirectSession({
    store: abortingStore,
    memberId: 'alpha',
    hostId: 'host-1',
    workspaceId: 'ws-fail-closed',
    body: {},
  });
  assert.equal(abortedReuse, null, 'aborted mutateSession must not return busy candidate as reused');

  const abortedArchive = await enforceWorkspaceSessionRetention({
    store: abortingStore,
    memberId: 'alpha',
    hostId: 'host-1',
    workspaceId: 'ws-fail-closed',
  });
  assert.deepEqual(abortedArchive.archivedIds, [], 'aborted archive must not populate archivedIds');
  assert.equal(abortedArchive.updatedById.size, 0, 'aborted archive must not populate updatedById');
});
