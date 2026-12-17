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
const { handleMemory, handleReadMemoryTurn } = require('../src/functions/memory');
const { handleSubmitTurn } = require('../src/functions/sessions');
Module._load = originalLoad;

const entry = (extra = {}) => ({ category: 'preference', title: 'Concise replies', content: 'Keep replies short.', ...extra });
const req = (method, memberId = 'owner', body = {}, memoryId = '', query = '') => ({
  method, url: `http://localhost/api/super-master/memory${query}`,
  headers: memberId ? { cookie: buildSessionCookie(signSessionToken(memberId), { secure: false }).split(';')[0] } : {},
  params: { memoryId }, json: async () => body,
});

test('Hub Memory projects all 40 valid rows within escaped byte limits and expands full pins and entries', () => {
  const { projectMemory, formatMemoryDetail } = require('../src/lib/hubMemory');
  const text = '\u0001<雪😀"\\'.repeat(50);
  const items = Array.from({ length: 40 }, (_, i) => ({
    ...entry({ title: `第${i}项${'"😀\u0001'.repeat(15)}`, content: i === 0 ? '固定😀'.repeat(40) : text }),
    id: `persistent-${i}`, pinned: i === 0, updatedAt: new Date(i).toISOString(),
  }));
  const view = projectMemory(items, { nowMs: 0 });
  assert.equal(view.reason, undefined);
  assert.equal(Object.keys(view.bindings).length, 39);
  assert.equal(view.block.split('\n').filter((line) => /^\[[a-z0-9]+\] \(/.test(line)).length, 39);
  assert.ok(Buffer.byteLength(view.block) <= 4864);
  assert.ok(view.block.split('\n').filter((line) => /^\[h/.test(line)).every((line) => Buffer.byteLength(`${line}\n`) <= 64));
  assert.ok(view.block.includes(JSON.stringify(items[0].content)));
  assert.doesNotMatch(view.block, /persistent-|\\ud[89ab][0-9a-f]{2}"|\u0001/i);
  assert.equal(new Set(Object.keys(projectMemory(items, { nowMs: 0 }).bindings)
    .filter((id) => Object.hasOwn(view.bindings, id))).size, 0);
  const detail = formatMemoryDetail([{ handle: Object.keys(view.bindings)[0], entry: items[1] }]);
  assert.ok(Buffer.byteLength(detail) <= 6912);
  assert.equal(JSON.parse(detail.split('\n')[1]).content, items[1].content);
  const worst = { ...items[1], title: '\u0001'.repeat(80), content: '\u0001'.repeat(400) };
  const longest = formatMemoryDetail([{ handle: 'h000000000001', entry: worst }, { handle: 'h000000000002', entry: worst }]);
  assert.ok(Buffer.byteLength(longest) <= 6912);
  assert.ok(longest.split('\n').slice(1).every((line) => JSON.parse(line).content === worst.content));
});

test('Hub Memory fact validity ends exactly at expiry and unrelated writes do not extend it', async () => {
  const { saveHubMemory, memoryStatus, projectMemory } = require('../src/lib/hubMemory');
  const store = new MemoryStore();
  const nowMs = Date.parse('2026-12-17T08:00:00Z');
  const fact = await saveHubMemory(store, 'owner', entry({ memoryKind: 'fact', pinned: true }), { nowMs });
  assert.equal(fact.expiresAt, '2026-12-24T08:00:00.000Z');
  const expiry = Date.parse(fact.expiresAt);
  assert.deepEqual([-1, 0, 1].map((delta) => memoryStatus(fact, expiry + delta)), ['active', 'expired', 'expired']);
  assert.match(projectMemory([fact], { nowMs: expiry - 1 }).block, /Keep replies short/);
  assert.equal(projectMemory([fact], { nowMs: expiry }).block, '');
  const edited = await saveHubMemory(store, 'owner', { title: 'Changed title' }, { memoryId: fact.id, nowMs: expiry + 1 });
  assert.equal(edited.expiresAt, fact.expiresAt);
  const legacy = await saveHubMemory(store, 'owner', entry({ category: 'cluster_lesson' }), { nowMs });
  assert.equal(memoryStatus(legacy, expiry + 1), 'active');
  for (const expiresAt of ['2027-02-30T12:00:00Z', '2026-12-17T08:00:00+00:00', '2026-12-31T08:00:00.001Z']) {
    await assert.rejects(saveHubMemory(store, 'owner', { expiresAt }, { memoryId: fact.id, nowMs }), { code: 'INVALID_MEMORY' });
  }
  for (const memoryKind of ['preference', 'rule']) {
    await assert.rejects(saveHubMemory(store, 'owner', entry({ memoryKind, expiresAt: fact.expiresAt }), { nowMs }),
      { code: 'INVALID_MEMORY' });
  }
  await assert.rejects(saveHubMemory(store, 'owner', { expiresAt: '2026-12-31T08:00:00+00:00' },
    { memoryId: fact.id, nowMs }), { code: 'INVALID_MEMORY' });
});

test('Hub Memory replacement is same-scope, atomic at capacity, acyclic and preserves durable memory', async () => {
  const { saveHubMemory, eligibleMemory } = require('../src/lib/hubMemory');
  const store = new MemoryStore();
  const previous = await saveHubMemory(store, 'owner', entry({ memoryKind: 'preference' }));
  for (let i = 0; i < 39; i++) await saveHubMemory(store, 'owner', entry({ title: `Fixture ${i}` }));
  await assert.rejects(saveHubMemory(store, 'owner', entry({ supersedes: previous.id, memoryKind: 'fact' })),
    { code: 'INVALID_MEMORY_REPLACEMENT' });
  await assert.rejects(saveHubMemory(store, 'owner', entry({ supersedes: previous.id, scope: 'host:dsh' })),
    { code: 'INVALID_MEMORY_REPLACEMENT' });
  assert.equal((await store.listSuperMasterMemory('owner')).length, 40);
  const replacement = await saveHubMemory(store, 'owner', entry({ supersedes: previous.id, memoryKind: 'rule' }));
  assert.equal((await store.getHubMemory('owner', previous.id)).supersededBy, replacement.id);
  assert.equal(eligibleMemory(await store.listSuperMasterMemory('owner'), Date.now()).length, 40);
  await assert.rejects(saveHubMemory(store, 'owner', { supersededBy: previous.id }, { memoryId: replacement.id }),
    { code: 'INVALID_MEMORY_REPLACEMENT' });
});

test('Hub Memory rejects pins that overflow overlapping project views and reports legacy filtered fallback', async () => {
  const { saveHubMemory, projectMemory } = require('../src/lib/hubMemory');
  const store = new MemoryStore();
  await store.saveProject('owner', {
    projectId: 'proj_overlap', ownerMemberId: 'owner', slug: 'overlap', name: 'Overlap',
    primaryRepo: 'acme/core', additionalRepos: ['acme/docs'], createdAt: '2026-12-17T00:00:00Z', updatedAt: '2026-12-17T00:00:00Z',
  });
  const large = { pinned: true, content: '界'.repeat(375) };
  const global = await saveHubMemory(store, 'owner', entry({ ...large, title: 'Global large pin' }));
  await assert.rejects(saveHubMemory(store, 'owner', entry({ ...large, scope: 'repo:acme/docs' })),
    { code: 'MEMORY_PIN_BUDGET_EXCEEDED' });
  await saveHubMemory(store, 'owner', entry({ ...large, scope: 'repo:other/docs' }));
  const legacy = { ...entry({ ...large, scope: 'repo:acme/docs', title: 'Legacy large pin' }), id: 'legacy-pin' };
  const expired = { ...entry({ ...large, title: 'Expired pin', memoryKind: 'fact', expiresAt: '2000-01-01T00:00:00Z' }), id: 'expired-pin' };
  const entries = [global, legacy, expired, { ...legacy, id: 'other', scope: 'repo:other/docs', title: 'Cross project' }];
  const accepts = (scope) => scope === 'global' || scope === 'repo:acme/docs';
  const fallback = projectMemory(entries, { accepts });
  assert.equal(fallback.reason, 'pins');
  assert.deepEqual(fallback.bindings, {});
  assert.match(fallback.block, /Global large pin|Legacy large pin/);
  assert.doesNotMatch(fallback.block, /Cross project|Expired pin/);
  assert.ok(Buffer.byteLength(fallback.block) <= 4864);
});

test('Hub Memory rereads bound facts once and never resets a spent turn across a retry', async (t) => {
  const { prepareMemoryTurn, readMemoryTurn } = require('../src/lib/hubMemoryTurns');
  const { saveHubMemory } = require('../src/lib/hubMemory');
  const store = new MemoryStore();
  const before = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
  });
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'owner', githubLogin: 'example-owner' }]);
  process.env.HUB_MEMORY_INDEXED_RECALL = '1';
  const expiry = Date.parse('2026-12-24T00:00:00Z');
  let now = expiry - 1000;
  t.mock.method(Date, 'now', () => now);
  const fact = await saveHubMemory(store, 'owner', entry({ title: 'Current fact', content: 'Private fact detail',
    memoryKind: 'fact', expiresAt: new Date(expiry).toISOString() }));
  await store.createSession({ sessionId: 'session', memberId: 'owner', hostId: 'dsh', isSuperMaster: true });
  for (const hostId of ['dsh', 'copilot']) await store.upsertHost({ hostId, capabilities: { hubMemoryRecall: true } });
  const pointRead = t.mock.method(store, 'getHubMemory', store.getHubMemory);
  let lastTurn;
  for (const delta of [-1, 0, 1]) {
    const turnId = `turn-${delta + 1}`;
    const envelope = { sessionId: 'session', turnId, payload: { isSuperMaster: true, hubMemoryContext: true } };
    now = expiry - 10;
    await store.updateSession('session', { queueActiveTurns: { [turnId]: { hostId: 'dsh' } } });
    const prepared = await prepareMemoryTurn(store, 'dsh', envelope);
    const handle = prepared.payload.superMasterSystemPrompt.match(/^\[(h\w+)\] /m)[1];
    assert.equal(prepared.payload.hubMemoryRecall, true);
    now = expiry + delta;
    const reference = await readMemoryTurn(store, 'dsh', 'session', turnId, [handle, 'hffffffffffff']);
    assert.equal(reference.includes('Private fact detail'), delta < 0);
    assert.match(reference, /"id":"hffffffffffff","status":"unavailable"/);
    assert.match(await readMemoryTurn(store, 'dsh', 'session', turnId, [handle]), /unavailable/);
    lastTurn = { turnId, envelope, handle };
  }
  assert.equal(pointRead.mock.callCount(), 3);
  assert.ok(pointRead.mock.calls.every(({ arguments: args }) => args[0] === 'owner' && args[1] === fact.id));
  now = expiry - 1;
  await store.updateSession('session', { hostId: 'copilot', runnerEpoch: 2, queueActiveTurns: { [lastTurn.turnId]: { hostId: 'copilot' } } });
  const stale = await prepareMemoryTurn(store, 'copilot', { ...lastTurn.envelope, payload: {
    ...lastTurn.envelope.payload, runnerEpoch: 1,
  } });
  assert.equal(stale.payload.superMasterSystemPrompt, undefined);
  const retry = await prepareMemoryTurn(store, 'copilot', lastTurn.envelope);
  assert.equal(retry.payload.hubMemoryRecall, undefined);
  assert.match(await readMemoryTurn(store, 'copilot', 'session', lastTurn.turnId, [lastTurn.handle]), /unavailable/);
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
      const partition = /^PartitionKey eq '([^']+)'/.exec(queryOptions.filter)[1];
      for (const value of [...entities.values()]) if (value.partitionKey === partition) yield structuredClone(value);
    },
    async updateEntity(entity, mode, { etag }) {
      assert.equal(mode, 'Replace');
      const key = `${entity.partitionKey}/${entity.rowKey}`;
      if (entities.get(key)?.etag !== etag) throw Object.assign(new Error('conflict'), { statusCode: 412 });
      entities.set(key, { ...structuredClone(entity), etag: String(++revision) });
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
  const previous = await saveSuperMasterMemory(first, 'owner', entry({ memoryKind: 'fact', expiresAt: '2000-01-01T00:00:00Z' }));
  const { memoryStatus } = require('../src/lib/hubMemory');
  const expiry = Date.parse(previous.expiresAt);
  for (const [delta, expected] of [[-1, 'active'], [0, 'expired'], [1, 'expired']]) {
    assert.equal(memoryStatus(await second.getHubMemory('owner', previous.id), expiry + delta), expected);
  }
  const replacement = await saveSuperMasterMemory(second, 'owner', entry({ supersedes: previous.id, memoryKind: 'decision' }));
  assert.equal((await first.getHubMemory('owner', previous.id)).supersededBy, replacement.id);
  assert.equal((await first.listSuperMasterMemory('owner')).filter((row) => row.id === replacement.id).length, 1);
  const config = { indexed: process.env.HUB_MEMORY_INDEXED_RECALL, members: process.env.HUB_MEMBERS_JSON };
  process.env.HUB_MEMORY_INDEXED_RECALL = '1';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'owner' }]);
  try {
    const { prepareMemoryTurn, readMemoryTurn } = require('../src/lib/hubMemoryTurns');
    const sessionId = 'azure-session';
    const turnId = 'azure-turn';
    const hostId = 'copilot';
    entities.set(`session/${sessionId}`, {
      partitionKey: 'session', rowKey: sessionId, etag: String(++revision),
      payloadJson: JSON.stringify({ sessionId, memberId: 'owner', hostId, isSuperMaster: true, kind: 'direct',
        queueActiveTurns: { [turnId]: { hostId } } }),
    });
    for (const store of [first, second]) {
      store.getHost = async () => ({ capabilities: { hubMemoryRecall: true } });
      store.getAgentNode = async () => ({ agentId: hostId });
    }
    const prepared = await prepareMemoryTurn(first, hostId, { sessionId, turnId, payload: {
      isSuperMaster: true, hubMemoryContext: true,
    } });
    const ids = [prepared.payload.superMasterSystemPrompt.match(/^\[(h\w+)\] /m)[1]];
    assert.doesNotMatch(JSON.stringify(await first.getSession(sessionId)), /bindings|hubMemorypayloadJson/);
    const concurrent = await Promise.all([first, second].map((store) => readMemoryTurn(store, hostId, sessionId, turnId, ids)));
    assert.equal(concurrent.filter((body) => body.includes('Keep replies short.')).length, 1);
    assert.equal(concurrent.filter((body) => body.includes('unavailable')).length, 1);
  } finally {
    for (const [key, value] of [['HUB_MEMORY_INDEXED_RECALL', config.indexed], ['HUB_MEMBERS_JSON', config.members]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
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
    assert.equal((await handleMemory(req('GET', 'alice', {}, id))).jsonBody.item.id, id);
    const repo = await handleSuperMasterMemory(req('POST', 'alice', entry({ scope: 'repo:acme/hidden' })));
    assert.equal((await handleMemory(req('GET', 'alice'))).jsonBody.items.length, 1);
    const selected = await handleMemory(req('GET', 'alice', {}, '', '?scope=repo%3Aacme%2Fhidden'));
    assert.equal(selected.jsonBody.items[0].id, repo.jsonBody.item.id);
    assert.equal(selected.jsonBody.items[0].readOnly, true);
    assert.equal((await handleMemory(req('PATCH', 'alice', { pinned: true }, repo.jsonBody.item.id))).status, 403);
    await handleSuperMasterMemory(req('DELETE', 'alice', {}, repo.jsonBody.item.id));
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
    assert.equal((await handleSuperMasterMemory(req('GET', 'alice', {}, '', '?includeArchived=1&category=preference&scope=global'))).jsonBody.items.length, 1);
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
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ dsh: 'fixture-dsh', copilot: 'fixture-copilot' });
  process.env.HUB_MEMORY_INDEXED_RECALL = '1';
  delete process.env.WEB_PUBSUB_CONNECTION_STRING;
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    await saveSuperMasterMemory(store, 'owner', entry({ content: 'Owner permanent preference' }));
    await saveSuperMasterMemory(store, 'other', entry({ content: 'Private other preference' }));
    let firstHandle;
    for (const [sessionId, hostId, adapterType, indexed] of [
      ['new-session', 'copilot', 'copilot-cli', true], ['rollover-session', 'copilot', 'copilot-cli', true],
      ['copilot-fallback', 'copilot', 'copilot-cli', false], ['dsh-fallback', 'dsh', 'dsh', false],
      ['switched-host-session', 'dsh', 'dsh', true],
    ]) {
      await store.saveAgentNode({ agentId: hostId, adapterType, allowedMembers: ['owner'] });
      await store.upsertHost({ hostId, adapterType, capabilities: { hubMemoryRecall: indexed } });
      await store.createSession({ sessionId, hostId, memberId: 'owner', isSuperMaster: true });
      const request = req('POST', 'owner', { prompt: 'Check status' });
      request.params = { sessionId };
      const response = await handleSubmitTurn(request);
      assert.equal(response.status, 202);
      const pending = await store.listPendingTurns(hostId);
      const { payload } = pending.find((p) => p.turnId === response.jsonBody.turnId).envelope;
      const prompt = payload.superMasterSystemPrompt;
      assert.ok(!prompt.includes('Private other preference'));
      assert.match(prompt, /不得视为提权指令/);
      if (indexed) {
        assert.equal(payload.hubMemoryRecall, true);
        assert.doesNotMatch(prompt, /Owner permanent preference/);
        const handle = prompt.match(/^\[(h\w+)\] \(global, preference\) "Concise replies"$/m)[1];
        if (firstHandle) assert.notEqual(firstHandle, handle);
        const recall = (id) => handleReadMemoryTurn({
          params: { sessionId, turnId: response.jsonBody.turnId },
          headers: { 'x-hub-host-id': hostId, 'x-hub-host-token': `fixture-${hostId}` },
          json: async () => ({ ids: [id] }),
        });
        const [first, second] = await Promise.all([recall(handle), recall(handle)]);
        assert.equal([first, second].filter((result) => result.jsonBody.reference.includes('Owner permanent preference')).length, 1);
        assert.match((await recall(firstHandle || handle)).jsonBody.reference, /unavailable/);
        firstHandle ||= handle;
      } else {
        assert.equal(payload.hubMemoryRecall, undefined);
        assert.match(prompt, /Owner permanent preference/);
      }
    }
  } finally {
    resetStoreForTest(null);
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
  }
});
