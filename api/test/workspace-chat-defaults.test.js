'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

const load = Module._load;
Module._load = function (name, ...args) {
  return name === '@azure/functions' ? { app: { http() {} } } : load.call(this, name, ...args);
};
const { handleCreateSession, handleUpdateSession } = require('../src/functions/sessions');
require('../src/functions/sessionQueue');
const { AzureStorageStore, MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { signSessionToken } = require('../src/lib/auth');
const {
  MAX_DEFAULT_ENTRIES,
  hostDefaultKey,
  workspaceDefaultKey,
  recordDirectChatPreferenceDefaults,
  resolveInheritedChatPreferences,
} = require('../src/lib/workspaceChatDefaults');
Module._load = load;

const makeRequest = (memberId, body = {}, params = {}) => ({
  headers: memberId ? { cookie: `hub_session=${signSessionToken(memberId)}` } : {},
  params,
  json: async () => body,
});

async function createFixture(t) {
  const config = {
    HUB_SESSION_SECRET: 'synthetic-chat-defaults-secret-for-tests',
    HUB_MEMBERS_JSON: JSON.stringify(['alpha', 'beta'].map((memberId) => ({
      memberId,
      passcode: `synthetic-${memberId}`,
      allowedHosts: [],
    }))),
  };
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => (previous === undefined ? delete process.env[key] : (process.env[key] = previous)));
  }

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));

  const workspaceTree = [
    { workspaceId: 'ws-proj-a', title: 'Project A', path: '/synthetic/proj-a' },
    { workspaceId: 'ws-proj-b', title: 'Project B', path: '/synthetic/proj-b' },
  ];
  await store.saveAgentNode({ agentId: 'copilot-host', adapterType: 'copilot-cli', allowedMembers: ['alpha', 'beta'] });
  await store.upsertHost({
    hostId: 'copilot-host',
    adapterType: 'copilot-cli',
    models: ['gemini-4-neon', 'gpt-6.2-sol'],
    lastSeenAt: new Date().toISOString(),
    workspaceTree,
  });
  await store.saveAgentNode({ agentId: 'dsh-host', adapterType: 'dsh', allowedMembers: ['alpha', 'beta'] });
  await store.upsertHost({
    hostId: 'dsh-host',
    adapterType: 'dsh',
    models: ['gemini-4-neon', 'gpt-6.2-sol'],
    lastSeenAt: new Date().toISOString(),
    workspaceTree,
  });
  return store;
}

test('direct-chat sessions remember and inherit model, reasoning, and contextTier per agent+workspace with host fallback', async (t) => {
  const store = await createFixture(t);

  const createdA1 = await handleCreateSession(makeRequest('alpha', {
    hostId: 'copilot-host',
    workspaceId: 'ws-proj-a',
  }));
  assert.equal(createdA1.status, 201);
  const sidA1 = createdA1.jsonBody.session.sessionId;
  assert.equal(createdA1.jsonBody.session.chatPreferences, undefined);

  const patch1 = await handleUpdateSession(makeRequest('alpha', {
    chatPreferences: {
      model: { expectedRevision: 0, value: { mode: 'pinned', id: 'gemini-4-neon' } },
      reasoning: { expectedRevision: 0, value: { mode: 'pinned', effort: 'high' } },
      contextTier: { expectedRevision: 0, value: { mode: 'long_context' } },
    },
  }, { sessionId: sidA1 }));
  assert.equal(patch1.status, 200);

  // Even after deleting the original session, defaults persist in the member record.
  await store.deleteSession(sidA1);

  const createdA2 = await handleCreateSession(makeRequest('alpha', {
    hostId: 'copilot-host',
    workspaceId: 'ws-proj-a',
  }));
  assert.equal(createdA2.status, 201);
  assert.deepEqual(createdA2.jsonBody.session.chatPreferences, {
    model: { revision: 1, value: { mode: 'pinned', id: 'gemini-4-neon' } },
    reasoning: { revision: 1, value: { mode: 'pinned', effort: 'high' } },
    contextTier: { revision: 1, value: { mode: 'long_context' } },
  });

  // A new workspace on the same agent falls back to the host-level defaults.
  const createdB1 = await handleCreateSession(makeRequest('alpha', {
    hostId: 'copilot-host',
    workspaceId: 'ws-proj-b',
  }));
  assert.equal(createdB1.status, 201);
  assert.deepEqual(createdB1.jsonBody.session.chatPreferences, {
    model: { revision: 1, value: { mode: 'pinned', id: 'gemini-4-neon' } },
    reasoning: { revision: 1, value: { mode: 'pinned', effort: 'high' } },
    contextTier: { revision: 1, value: { mode: 'long_context' } },
  });

  // Changing Project B model back to automatic overrides only Project B, preserving Project A's pinned model.
  const patchB1 = await handleUpdateSession(makeRequest('alpha', {
    chatPreferences: {
      model: { expectedRevision: 1, value: { mode: 'automatic' } },
    },
  }, { sessionId: createdB1.jsonBody.session.sessionId }));
  assert.equal(patchB1.status, 200);

  const createdB2 = await handleCreateSession(makeRequest('alpha', {
    hostId: 'copilot-host',
    workspaceId: 'ws-proj-b',
  }));
  assert.deepEqual(createdB2.jsonBody.session.chatPreferences.model.value, { mode: 'automatic' });
  assert.deepEqual(createdB2.jsonBody.session.chatPreferences.contextTier.value, { mode: 'long_context' });

  const createdA3 = await handleCreateSession(makeRequest('alpha', {
    hostId: 'copilot-host',
    workspaceId: 'ws-proj-a',
  }));
  assert.deepEqual(createdA3.jsonBody.session.chatPreferences.model.value, { mode: 'pinned', id: 'gemini-4-neon' });

  // Explicit initial chatPreferences on POST win for that field while other fields still inherit.
  const createdExplicit = await handleCreateSession(makeRequest('alpha', {
    hostId: 'copilot-host',
    workspaceId: 'ws-proj-a',
    chatPreferences: {
      model: { expectedRevision: 0, value: { mode: 'pinned', id: 'gpt-6.2-sol' } },
    },
  }));
  assert.equal(createdExplicit.status, 201);
  assert.deepEqual(createdExplicit.jsonBody.session.chatPreferences.model.value, { mode: 'pinned', id: 'gpt-6.2-sol' });
  assert.deepEqual(createdExplicit.jsonBody.session.chatPreferences.reasoning.value, { mode: 'pinned', effort: 'high' });
  assert.deepEqual(createdExplicit.jsonBody.session.chatPreferences.contextTier.value, { mode: 'long_context' });

  // Other members are completely isolated.
  const createdBeta = await handleCreateSession(makeRequest('beta', {
    hostId: 'copilot-host',
    workspaceId: 'ws-proj-a',
  }));
  assert.equal(createdBeta.status, 201);
  assert.equal(createdBeta.jsonBody.session.chatPreferences, undefined);
});

test('incompatible retired models and unsupported contextTier are safely skipped during inheritance', async (t) => {
  const store = await createFixture(t);

  const created = await handleCreateSession(makeRequest('alpha', {
    hostId: 'copilot-host',
    workspaceId: 'ws-proj-a',
  }));
  await handleUpdateSession(makeRequest('alpha', {
    chatPreferences: {
      model: { expectedRevision: 0, value: { mode: 'pinned', id: 'retired-model' } },
      reasoning: { expectedRevision: 0, value: { mode: 'pinned', effort: 'xhigh' } },
      contextTier: { expectedRevision: 0, value: { mode: 'long_context' } },
    },
  }, { sessionId: created.jsonBody.session.sessionId }));

  // Host only advertises gemini-4-neon & gpt-6.2-sol, so retired-model is dropped.
  const next = await handleCreateSession(makeRequest('alpha', {
    hostId: 'copilot-host',
    workspaceId: 'ws-proj-a',
  }));
  assert.equal(next.status, 201);
  assert.equal(next.jsonBody.session.chatPreferences.model, undefined);
  assert.deepEqual(next.jsonBody.session.chatPreferences.reasoning.value, { mode: 'pinned', effort: 'xhigh' });
  assert.deepEqual(next.jsonBody.session.chatPreferences.contextTier.value, { mode: 'long_context' });

  // Non-copilot-cli host (dsh) ignores contextTier even if stored.
  await store.saveChatPreferenceDefaults('alpha', (await store.getChatPreferenceDefaults('alpha')).revision, {
    [hostDefaultKey('dsh-host')]: {
      model: { mode: 'pinned', id: 'gpt-6.2-sol' },
      reasoning: { mode: 'pinned', effort: 'medium' },
      contextTier: { mode: 'long_context' },
      updatedAt: new Date().toISOString(),
    },
  });
  const dshNext = await handleCreateSession(makeRequest('alpha', {
    hostId: 'dsh-host',
    workspaceId: 'ws-proj-a',
  }));
  assert.equal(dshNext.status, 201);
  assert.deepEqual(dshNext.jsonBody.session.chatPreferences.model.value, { mode: 'pinned', id: 'gpt-6.2-sol' });
  assert.deepEqual(dshNext.jsonBody.session.chatPreferences.reasoning.value, { mode: 'pinned', effort: 'medium' });
  assert.equal(dshNext.jsonBody.session.chatPreferences.contextTier, undefined);
});

test('Super Master and special role sessions neither pollute nor inherit direct-chat defaults', async (t) => {
  await createFixture(t);

  const sm = await handleCreateSession(makeRequest('alpha', {
    hostId: 'copilot-host',
    isSuperMaster: true,
    sessionRole: 'super_master',
  }));
  assert.equal(sm.status, 201);
  const smPatch = await handleUpdateSession(makeRequest('alpha', {
    chatPreferences: {
      model: { expectedRevision: 0, value: { mode: 'pinned', id: 'gpt-6.2-sol' } },
      reasoning: { expectedRevision: 0, value: { mode: 'adaptive' } },
      contextTier: { expectedRevision: 0, value: { mode: 'long_context' } },
    },
  }, { sessionId: sm.jsonBody.session.sessionId }));
  assert.equal(smPatch.status, 200);

  // Ordinary direct-chat session must not inherit Super Master's preferences.
  const direct = await handleCreateSession(makeRequest('alpha', {
    hostId: 'copilot-host',
    workspaceId: 'ws-proj-a',
  }));
  assert.equal(direct.status, 201);
  assert.equal(direct.jsonBody.session.chatPreferences, undefined);

  // Now set direct-chat defaults and verify imported native sessions do not inherit them.
  await handleUpdateSession(makeRequest('alpha', {
    chatPreferences: {
      model: { expectedRevision: 0, value: { mode: 'pinned', id: 'gemini-4-neon' } },
    },
  }, { sessionId: direct.jsonBody.session.sessionId }));

  const imported = await handleCreateSession(makeRequest('alpha', {
    hostId: 'copilot-host',
    workspaceId: 'ws-proj-a',
    dshSessionId: 'native-session-1',
  }));
  assert.equal(imported.status, 201);
  assert.equal(imported.jsonBody.session.chatPreferences, undefined);
});

test('store optimistic concurrency, LRU pruning, and AzureStorageStore parity work cleanly', async () => {
  const store = new MemoryStore();
  assert.equal(await store.saveChatPreferenceDefaults('alpha', 99, {}), false);

  const manyEntries = {};
  for (let i = 0; i < MAX_DEFAULT_ENTRIES + 10; i++) {
    manyEntries[workspaceDefaultKey('copilot-host', `ws-${i}`)] = {
      model: { mode: 'pinned', id: 'gemini-4-neon' },
      updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    };
  }
  assert.equal(await store.saveChatPreferenceDefaults('alpha', 0, manyEntries), true);
  await recordDirectChatPreferenceDefaults(store, {
    memberId: 'alpha',
    hostId: 'copilot-host',
    workspaceId: 'ws-latest',
    kind: 'direct',
  }, [['contextTier', { expectedRevision: 0, value: { mode: 'long_context' } }]]);
  const saved = await store.getChatPreferenceDefaults('alpha');
  assert.ok(Object.keys(saved.entries).length <= MAX_DEFAULT_ENTRIES);
  assert.deepEqual(saved.entries[workspaceDefaultKey('copilot-host', 'ws-latest')].contextTier, { mode: 'long_context' });

  // AzureStorageStore delegates cleanly to sessionsTable with partitionKey 'chat-preference-defaults'.
  const tableRows = new Map();
  const azure = Object.create(AzureStorageStore.prototype);
  azure._ensureInit = async () => {};
  azure.sessionsTable = {
    async getEntity(pk, rk) {
      const row = tableRows.get(`${pk}:${rk}`);
      if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 });
      return { ...row };
    },
    async createEntity(entity) {
      const k = `${entity.partitionKey}:${entity.rowKey}`;
      if (tableRows.has(k)) throw Object.assign(new Error('exists'), { statusCode: 409 });
      tableRows.set(k, { ...entity, etag: 'e1' });
    },
    async updateEntity(entity, _mode, opts) {
      const k = `${entity.partitionKey}:${entity.rowKey}`;
      const cur = tableRows.get(k);
      if (!cur || cur.etag !== opts.etag) throw Object.assign(new Error('mismatch'), { statusCode: 412 });
      tableRows.set(k, { ...entity, etag: `e${entity.revision}` });
    },
  };
  assert.deepEqual(await azure.getChatPreferenceDefaults('alpha'), { revision: 0, entries: {} });
  assert.equal(await azure.saveChatPreferenceDefaults('alpha', 0, { [hostDefaultKey('h1')]: { contextTier: { mode: 'long_context' }, updatedAt: '2026-12-25T00:00:00Z' } }), true);
  assert.equal(await azure.saveChatPreferenceDefaults('alpha', 0, {}), false);
  const inherited = await resolveInheritedChatPreferences(azure, {
    memberId: 'alpha',
    hostId: 'h1',
    resolvedAdapterType: 'copilot-cli',
  });
  assert.deepEqual(inherited, { contextTier: { revision: 1, value: { mode: 'long_context' } } });
});
