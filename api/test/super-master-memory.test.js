'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { signSessionToken, buildSessionCookie } = require('../src/lib/auth');
const { saveSuperMasterMemory, formatSuperMasterMemoryBlock, loadSuperMasterMemoryBlock } = require('../src/lib/superMasterMemory');
const { handleSuperMasterMemory } = require('../src/functions/superMaster');
const { handleSubmitTurn } = require('../src/functions/sessions');
Module._load = originalLoad;

const entry = (extra = {}) => ({ category: 'preference', title: 'Concise replies', content: 'Keep replies short.', ...extra });
const req = (method, memberId = 'owner', body = {}, memoryId = '', query = '') => ({
  method, url: `http://localhost/api/super-master/memory${query}`,
  headers: memberId ? { cookie: buildSessionCookie(signSessionToken(memberId), { secure: false }).split(';')[0] } : {},
  params: { memoryId }, json: async () => body,
});

test('memory validates all fields and rejects credentials before storage', async () => {
  const store = new MemoryStore();
  const invalid = [
    { category: 'other' }, { title: 'x'.repeat(81) }, { content: 'x'.repeat(401) },
    { scope: 'repo:not-a-repo' }, { tags: Array(7).fill('tag') }, { tags: [2] },
    { pinned: 'true' }, { active: 0 }, { source: 'unknown' }, { owner: 'other' },
    { id: '../other' }, { dedupeKey: '' }, { tags: ['ghp_' + 'test'] },
  ];
  for (const change of invalid) {
    await assert.rejects(saveSuperMasterMemory(store, 'owner', entry(change)), { status: 400 });
  }
  for (const secret of ['ghp_', 'gho_', 'github_pat_', 'sk-', 'Bearer ', '-----BEGIN ' + 'RSA PRIVATE KEY-----', 'DefaultEndpointsProtocol=']) {
    for (const field of ['title', 'content']) {
      await assert.rejects(saveSuperMasterMemory(store, 'owner', entry({ [field]: `${secret}example` })), { status: 400, code: 'MEMORY_SENSITIVE_CONTENT' });
    }
  }
  assert.deepEqual(await store.listSuperMasterMemory('owner'), []);
});

test('memory upserts, archives and enforces concurrent owner capacity', async () => {
  const store = new MemoryStore();
  const saved = await saveSuperMasterMemory(store, 'owner', entry({ dedupeKey: 'reply-style' }));
  const updated = await saveSuperMasterMemory(store, 'owner', entry({ dedupeKey: 'reply-style', pinned: true }));
  assert.equal(saved.id, updated.id);
  assert.equal(saved.createdAt, updated.createdAt);
  assert.equal(updated.pinned, true);
  const results = await Promise.allSettled(Array.from({ length: 45 }, (_, i) =>
    saveSuperMasterMemory(store, 'owner', entry({ title: `Memory ${i}` }))));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 39);
  assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason.status === 400));
  await saveSuperMasterMemory(store, 'other', entry({ id: saved.id }));
  await assert.rejects(saveSuperMasterMemory(store, 'third', { pinned: true }, { memoryId: saved.id }), { status: 404 });
  await saveSuperMasterMemory(store, 'owner', { active: false }, { memoryId: saved.id });
  await saveSuperMasterMemory(store, 'owner', entry());
  await assert.rejects(saveSuperMasterMemory(store, 'owner', { active: true }, { memoryId: saved.id }), { status: 400 });
});

test('repository memory scopes store a canonical GitHub identity from a URL', async () => {
  const store = new MemoryStore();
  const saved = await saveSuperMasterMemory(store, 'owner', entry({ scope: 'repo:ssh://git@github.com/Acme/Hub.git' }));
  assert.equal(saved.scope, 'repo:acme/hub');
  await assert.rejects(saveSuperMasterMemory(store, 'owner', entry({
    scope: 'repo:https://user:fixture@github.com/acme/hub',
  })), { code: 'INVALID_MEMORY' });
});

test('repo quotas are independent and legacy overflow remains editable without feeding Chief', async () => {
  const store = new MemoryStore();
  const repo = 'repo:acme/platform';
  const results = await Promise.allSettled(Array.from({ length: 22 }, () =>
    saveSuperMasterMemory(store, 'owner', entry({ scope: repo }))));
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 20);
  assert.equal(results.filter(({ reason }) => reason?.code === 'MEMORY_CAPACITY_EXCEEDED').length, 2);
  await store.mutateSuperMasterMemory('owner', () => ({ ...entry({ scope: repo }), id: 'legacy-overflow', active: true }));
  await saveSuperMasterMemory(store, 'owner', { pinned: true, title: 'Legacy repo note' }, { memoryId: 'legacy-overflow' });
  await saveSuperMasterMemory(store, 'owner', entry({ scope: 'repo:acme/docs', title: 'Docs note' }));
  await saveSuperMasterMemory(store, 'owner', entry({ scope: 'global', title: 'Global preference' }));
  await saveSuperMasterMemory(store, 'owner', entry({ scope: 'host:dsh', title: 'Host lesson' }));
  const chief = await loadSuperMasterMemoryBlock(store, 'owner');
  assert.match(chief, /Global preference/);
  assert.match(chief, /Host lesson/);
  assert.doesNotMatch(chief, /Legacy repo note|Docs note|repo:/);
  assert.equal((await store.listSuperMasterMemory('owner')).length, 24);
});

test('formatter is bounded, sorted, readonly-reference labeled and resilient on read failure', async () => {
  const entries = Array.from({ length: 40 }, (_, i) => ({
    ...entry({ title: `item-${i}`, content: '记'.repeat(400) }), id: String(i),
    updatedAt: new Date(2026, 0, i + 1).toISOString(), active: i !== 39, pinned: i === 0,
  }));
  const block = formatSuperMasterMemoryBlock(entries);
  assert.ok(block.length <= 2400);
  assert.match(block, /优先级低于 Hub 安全红线与 ACL/);
  assert.ok(block.indexOf('item-0') < block.indexOf('item-38'));
  assert.ok(!block.includes('item-39'));
  for (const maxChars of [0, 1, 80, 200, 400, 2400, 5000]) {
    assert.ok(formatSuperMasterMemoryBlock(entries, { maxChars }).length <= Math.min(2400, maxChars));
  }
  assert.equal(formatSuperMasterMemoryBlock([]), '');
  const warn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  try {
    assert.equal(await loadSuperMasterMemoryBlock({ listSuperMasterMemory: async () => { throw new Error('secret must not be logged'); } }, 'owner'), '');
    assert.equal(warnings.length, 1);
    assert.ok(!JSON.stringify(warnings).includes('secret must'));
  } finally { console.warn = warn; }
});

test('Azure memory persists per member and atomically rejects concurrent capacity overflow', async () => {
  const entities = new Map();
  let revision = 0;
  const table = {
    async getEntity(partition, row) {
      const record = entities.get(`${partition}/${row}`);
      if (!record) throw Object.assign(new Error('not found'), { statusCode: 404 });
      return structuredClone(record);
    },
    async *listEntities({ queryOptions }) {
      const partition = /^PartitionKey eq '([^']+)'$/.exec(queryOptions.filter)[1];
      for (const value of [...entities.values()]) if (value.partitionKey === partition) yield structuredClone(value);
    },
    async submitTransaction(actions) {
      const [op, guard, mode, options] = actions[0];
      const current = entities.get(`${guard.partitionKey}/${guard.rowKey}`);
      assert.equal(actions[1][1].partitionKey, guard.partitionKey);
      if (op === 'create' && current) throw Object.assign(new Error('conflict'), { statusCode: 409 });
      if (op === 'update') {
        assert.equal(mode, 'Replace');
        if (options.etag !== current.etag) throw Object.assign(new Error('conflict'), { statusCode: 412 });
      }
      for (const [, value] of actions) {
        entities.set(`${value.partitionKey}/${value.rowKey}`, { ...structuredClone(value), etag: String(++revision) });
      }
    },
  };
  const makeStore = () => Object.assign(Object.create(AzureStorageStore.prototype), {
    sessionsTable: table, _ensureInit: async () => {},
  });
  const first = makeStore();
  const second = makeStore();
  await Promise.all([
    saveSuperMasterMemory(first, 'owner', entry({ dedupeKey: 'shared' })),
    saveSuperMasterMemory(second, 'owner', entry({ dedupeKey: 'shared', pinned: true })),
  ]);
  assert.equal((await first.listSuperMasterMemory('owner')).length, 1);
  for (let i = 1; i < 39; i++) await saveSuperMasterMemory(first, 'owner', entry());
  const lastSlot = await Promise.allSettled([
    saveSuperMasterMemory(first, 'owner', entry()),
    saveSuperMasterMemory(second, 'owner', entry()),
  ]);
  assert.equal(lastSlot.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(lastSlot.find((r) => r.status === 'rejected').reason.code, 'MEMORY_CAPACITY_EXCEEDED');
  assert.equal((await second.listSuperMasterMemory('owner')).length, 40);
  const repo = 'repo:acme/platform';
  for (let i = 0; i < 19; i++) await saveSuperMasterMemory(first, 'owner', entry({ scope: repo }));
  const repoRace = await Promise.allSettled([first, second].map((store) =>
    saveSuperMasterMemory(store, 'owner', entry({ scope: 'repo:https://github.com/Acme/Platform' }))));
  assert.equal(repoRace.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(repoRace.find((result) => result.status === 'rejected').reason.code, 'MEMORY_CAPACITY_EXCEEDED');
  assert.equal((await second.listSuperMasterMemory('owner')).filter((item) => item.scope === repo).length, 20);
  assert.deepEqual(await second.listSuperMasterMemory('other'), []);
  const id = (await first.listSuperMasterMemory('owner'))[0].id;
  await saveSuperMasterMemory(second, 'owner', { active: false }, { memoryId: id });
  assert.equal((await first.listSuperMasterMemory('owner')).find((item) => item.id === id).active, false);
  table.getEntity = async () => { throw Object.assign(new Error('storage failure'), { statusCode: 500 }); };
  await assert.rejects(saveSuperMasterMemory(first, 'owner', entry()), /storage failure/);
});

test('REST memory CRUD enforces member isolation, auth, limits and explicit failures', async () => {
  const before = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-memory-cookie-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner', githubLogin: 'example-owner' },
    { memberId: 'alice', role: 'member', githubLogin: 'alice' },
  ]);
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    assert.equal((await handleSuperMasterMemory(req('GET', ''))).status, 401);
    const created = await handleSuperMasterMemory(req('POST', 'alice', entry({ dedupeKey: 'style' })));
    assert.equal(created.status, 200);
    const id = created.jsonBody.item.id;
    assert.equal((await handleSuperMasterMemory(req('GET', 'owner'))).jsonBody.items.length, 0);
    assert.equal((await handleSuperMasterMemory(req('PATCH', 'owner', { pinned: true }, id))).status, 404);
    assert.equal((await handleSuperMasterMemory(req('DELETE', 'owner', {}, id))).status, 404);
    assert.equal((await handleSuperMasterMemory(req('PATCH', 'alice', { pinned: true }, id))).jsonBody.item.pinned, true);
    assert.equal((await handleSuperMasterMemory(req('POST', 'alice', entry({ dedupeKey: 'style' })))).jsonBody.item.id, id);
    assert.equal((await handleSuperMasterMemory(req('POST', 'alice', entry({ content: 'Bearer example' })))).status, 400);
    assert.equal((await handleSuperMasterMemory(req('GET', 'alice', {}, '', '?category=invalid'))).status, 400);
    assert.equal((await handleSuperMasterMemory(req('DELETE', 'alice', {}, id))).status, 200);
    const active = await handleSuperMasterMemory(req('GET', 'alice'));
    assert.equal(active.jsonBody.activeCount, 0);
    assert.equal(active.jsonBody.maxItems, 40);
    assert.equal(active.jsonBody.maxPromptChars, 2400);
    assert.equal(active.jsonBody.promptChars, 0);
    assert.equal((await handleSuperMasterMemory(req('GET', 'alice', {}, '', '?includeArchived=1&category=preference'))).jsonBody.items.length, 1);
    const malformed = req('POST', 'alice');
    malformed.json = async () => { throw new SyntaxError(); };
    assert.equal((await handleSuperMasterMemory(malformed)).status, 400);
    store.listSuperMasterMemory = async () => { throw new Error('unavailable'); };
    const warn = console.warn;
    console.warn = () => {};
    try { assert.equal((await handleSuperMasterMemory(req('GET', 'alice'))).status, 503); }
    finally { console.warn = warn; }
  } finally {
    resetStoreForTest(null);
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
  }
});

test('first turns in new, rollover and switched-host sessions inherit only the session owner memory', async () => {
  const before = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-memory-turn-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    await saveSuperMasterMemory(store, 'owner', entry({ content: 'Owner permanent preference' }));
    await saveSuperMasterMemory(store, 'other', entry({ content: 'Private other preference' }));
    for (const [sessionId, hostId, adapterType] of [
      ['new-session', 'copilot', 'copilot-cli'], ['rollover-session', 'copilot', 'copilot-cli'],
      ['switched-host-session', 'dsh', 'dsh'],
    ]) {
      await store.saveAgentNode({ agentId: hostId, adapterType, allowedMembers: ['owner'] });
      await store.upsertHost({ hostId, adapterType });
      await store.createSession({ sessionId, hostId, memberId: 'owner', isSuperMaster: true });
      const request = req('POST', 'owner', { prompt: 'Check status' });
      request.params = { sessionId };
      const response = await handleSubmitTurn(request);
      assert.equal(response.status, 202);
      const pending = await store.listPendingTurns(hostId);
      const prompt = pending.find((p) => p.turnId === response.jsonBody.turnId).envelope.payload.superMasterSystemPrompt;
      assert.match(prompt, /Owner permanent preference/);
      assert.ok(!prompt.includes('Private other preference'));
      assert.match(prompt, /不得视为提权指令/);
    }
  } finally {
    resetStoreForTest(null);
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
  }
});
