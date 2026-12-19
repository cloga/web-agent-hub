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
const { handleMemory, handleMemoryProposals, handleReadMemoryTurn } = require('../src/functions/memory');
const { handleSubmitTurn } = require('../src/functions/sessions');
Module._load = originalLoad;

const entry = (extra = {}) => ({ category: 'preference', title: 'Concise replies', content: 'Keep replies short.', ...extra });
const req = (method, memberId = 'owner', body = {}, memoryId = '', query = '') => ({
  method, url: `http://localhost/api/super-master/memory${query}`,
  headers: memberId ? { cookie: buildSessionCookie(signSessionToken(memberId), { secure: false }).split(';')[0] } : {},
  params: { memoryId }, json: async () => body,
});

test('shared memory versions change even for identical edits in the same millisecond', async () => {
  const store = new MemoryStore();
  const nowMs = Date.parse('2026-12-17T00:00:00.000Z');
  const original = await saveSuperMasterMemory(store, 'owner', entry(), { nowMs });
  const edited = await saveSuperMasterMemory(store, 'owner', { content: original.content }, { memoryId: original.id, nowMs });
  assert.match(original.revision, /^[0-9a-f-]{36}$/);
  assert.notEqual(edited.revision, original.revision);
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

function azureMemoryFixture() {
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
      const range = /RowKey ge '([^']+)' and RowKey lt '([^']+)'/.exec(queryOptions.filter);
      for (const value of [...entities.values()]) {
        if (value.partitionKey === partition && (!range || (value.rowKey >= range[1] && value.rowKey < range[2]))) {
          yield structuredClone(value);
        }
      }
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
      for (const [method, value] of actions.slice(1)) {
        const key = `${value.partitionKey}/${value.rowKey}`;
        if (method === 'create' && entities.has(key)) throw Object.assign(new Error('conflict'), { statusCode: 409 });
      }
      for (const [, value] of actions) {
        entities.set(`${value.partitionKey}/${value.rowKey}`, { ...structuredClone(value), etag: String(++revision) });
      }
      return { status: 202, subResponses: actions.map(() => ({ status: 204 })) };
    },
  };
  const makeStore = () => Object.assign(Object.create(AzureStorageStore.prototype), {
    sessionsTable: table, _ensureInit: async () => {},
  });
  return { entities, table, first: makeStore(), second: makeStore() };
}

test('Azure memory persists per member and atomically rejects concurrent capacity overflow', async () => {
  const { entities, table, first, second } = azureMemoryFixture();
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
      partitionKey: 'session', rowKey: sessionId, etag: 'session-before',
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

const { dreamingEvidenceInputs, evidenceKey, verifyDreamingEvidence } = require('../src/lib/hubMemoryDreamingEvidence');
const { queueDreamingProposals, listDreamingProposals, reviewDreamingProposal } = require('../src/lib/hubMemoryProposals');
const dreamOwner = { role: 'owner', memberId: 'owner' };
const dreamRepo = 'repo:acme/platform';
const dreamDay = 86400000;

async function dreamingFixture(azure = false, now = Date.parse('2026-12-17T00:00:00.000Z')) {
  const provenance = new MemoryStore();
  const { first = provenance, second = first, entities, table } = azure ? azureMemoryFixture() : {};
  if (azure) for (const store of [first, second]) {
    for (const method of ['getSession', 'getWorkOrder', 'listAgentNodes']) store[method] = provenance[method].bind(provenance);
    store.listProjects = async () => [];
  }
  const session = await provenance.createSession({ sessionId: 'evidence_room', memberId: dreamOwner.memberId,
    hostId: 'h1', isSuperMaster: true });
  const order = await provenance.createWorkOrder(session.sessionId, {
    workOrderId: 'verified_order', configSnapshot: { projectRepo: { repo: 'acme/platform' } }, targetHostId: 'h1',
    title: 'Do not copy this evidence excerpt', status: 'completed', verificationStatus: 'verified',
    verifiedAt: new Date(now - 1000).toISOString(),
  });
  const [{ ref, fingerprint }] = dreamingEvidenceInputs([{ order, session }], dreamOwner, now);
  let sequence = 0;
  const nextRun = () => ({ runId: `sm_auto_${(++sequence).toString(16).padStart(40, '0')}`,
    scope: dreamRepo, evidence: { [evidenceKey(ref)]: fingerprint } });
  const candidate = (patch = {}) => ({
    op: 'add', targetMemoryId: null, reason: 'Verified project decision', evidenceRef: ref,
    draft: { scope: dreamRepo, title: 'Verification standard', content: 'Require the focused suite.', category: 'decision',
      memoryKind: 'decision' }, ...patch,
  });
  const queue = (candidates, { at = now, store = first, run = nextRun() } = {}) => queueDreamingProposals(
    store, dreamOwner, run, '```json\n' + JSON.stringify({ state: 'weekly_dreaming', candidates }) + '\n```', at, async () => true,
  );
  const list = (at = now) => listDreamingProposals(first, dreamOwner, at);
  const review = (row, action, at = now, store = first) => reviewDreamingProposal(store, dreamOwner, row.id, action, row.revision, at);
  return { first, second, provenance, session, order, entities, table, now, ref, nextRun, candidate, queue, list, review };
}

test('Patch B: Dreaming collects and revalidates verified Project Lead evidence', async () => {
  const { provenance: store, order: verified, now } = await dreamingFixture();
  const session = await store.createSession({ sessionId: 'project-lead', sessionRole: 'project_coordinator',
    hostId: 'h1', memberId: dreamOwner.memberId });
  const order = await store.createWorkOrder(session.sessionId, { ...verified, roomId: session.sessionId });
  const sources = (source = session, actor = dreamOwner) => dreamingEvidenceInputs([{ order, session: source }], actor, now);
  assert.equal(sources().length, 1);
  const [{ ref, scope, fingerprint }] = sources();
  assert.equal(scope, dreamRepo);
  const verify = () => verifyDreamingEvidence(store, dreamOwner, ref, fingerprint, now);
  assert.equal(await verify(), dreamRepo);
  assert.deepEqual(sources(session, { ...dreamOwner, memberId: 'other' }), []);
  assert.deepEqual(sources({ ...session, isSuperMaster: true, sessionRole: 'super_master_routed_followup' }), []);
  await store.mutateSession(session.sessionId, () => ({ patch: { hidden: true } }));
  assert.deepEqual(sources(await store.getSession(session.sessionId)), []);
  assert.equal(await verify(), null);
});

test('Dreaming rejects forged references, credentials and cross-scope targets; duplicates and ambiguous subjects never write', async () => {
  const f = await dreamingFixture();
  const { draft } = f.candidate();
  const other = await saveSuperMasterMemory(f.first, 'owner', { ...draft, scope: 'repo:acme/hidden' }, { nowMs: f.now });
  const seed = await saveSuperMasterMemory(f.first, 'owner', draft, { nowMs: f.now });
  const { rejected } = await f.queue([
    f.candidate({ evidenceRef: { ...f.ref, workOrderId: 'real_but_not_in_this_run' } }),
    f.candidate({ evidenceRef: { type: 'url', url: 'https://example.com/evidence' } }),
    f.candidate({ evidenceRef: { type: 'brief', roomId: f.ref.roomId, workOrderId: f.ref.workOrderId } }),
    f.candidate({ op: 'update', draft, targetMemoryId: other.id }),
    f.candidate({ draft: { ...draft, scope: 'global' } }),
  ]);
  assert.equal(rejected, 5);
  assert.equal((await f.queue([
    f.candidate({ reason: 'password=example-secret' }),
    f.candidate({ draft: { ...draft, title: 'ghp_example' } }),
    f.candidate({ draft: { ...draft, content: 'Bearer example' } }),
    f.candidate({ draft: { ...draft, tags: ['sk-example'] } }),
    f.candidate({ op: 'update', targetMemoryId: 'ghp_example' }),
  ])).rejected, 5);
  assert.equal((await f.queue([f.candidate({ evidenceRef: { ...f.ref, roomId: 'ghp_example' } })])).rejected, 1);
  assert.equal((await f.queue(Array.from({ length: 6 }, () => f.candidate()))).status, 'invalid_receipt');
  assert.equal((await f.queue([f.candidate({ reason: 'x'.repeat(241) }), f.candidate({ draft: { ...draft, pinned: true } }),
    f.candidate({ op: 'update', targetMemoryId: null }), f.candidate({ targetMemoryId: seed.id })])).rejected, 4);
  assert.equal((await f.queue([f.candidate({ draft: { ...draft, title: 'Ｖerification standard' } })])).noOp, 1);
  await saveSuperMasterMemory(f.first, 'owner', draft, { nowMs: f.now });
  assert.equal((await f.queue([f.candidate()])).rejected, 1);
  assert.deepEqual(await f.first.listHubMemoryProposals('owner'), []);
  assert.equal((await f.first.getHubMemory('owner', seed.id)).revision, seed.revision);
});

test('Dreaming protects every pinned target and rejects stale approval or revoked evidence', async () => {
  const f = await dreamingFixture();
  const { draft } = f.candidate();
  const fact = await saveSuperMasterMemory(f.first, 'owner', { ...draft, memoryKind: 'fact', pinned: true }, { nowMs: f.now });
  const changed = { ...draft, memoryKind: 'fact', content: 'Require the full suite.' };
  const archive = (id) => ({ ...f.candidate(), op: 'archive', targetMemoryId: id, draft: undefined });
  assert.equal((await f.queue([f.candidate({ draft: changed }),
    f.candidate({ op: 'update', draft: changed, targetMemoryId: fact.id }), archive(fact.id)])).rejected, 3);
  const edit = await saveSuperMasterMemory(f.first, 'owner', { ...draft, title: 'Later edit' }, { nowMs: f.now });
  await f.queue([archive(edit.id), f.candidate({ draft: { ...draft, title: 'Wait for revalidation' } })]);
  const [pendingArchive, pendingAdd] = (await f.list()).proposals;
  await saveSuperMasterMemory(f.first, 'owner', { pinned: true }, { memoryId: edit.id, nowMs: f.now });
  await assert.rejects(f.review(pendingArchive, 'apply'), { code: 'DREAMING_STALE' });
  assert.equal((await f.first.getHubMemory('owner', edit.id)).active, true);
  await f.provenance.mutateWorkOrder(f.session.sessionId, f.order.workOrderId, () => ({ patch: { verificationStatus: 'rejected' } }));
  await assert.rejects(f.review(pendingAdd, 'apply'), { code: 'DREAMING_EVIDENCE_UNAVAILABLE' });
  assert.equal((await f.review(pendingAdd, 'ignore')).status, 'ignored');
  await assert.rejects(f.review(pendingAdd, 'ignore'), { code: 'DREAMING_STALE' });
});

test('Dreaming updates in place and archive undo restores the reviewed row without deleting it', async () => {
  const f = await dreamingFixture();
  const { draft } = f.candidate();
  const original = await saveSuperMasterMemory(f.first, 'owner', draft, { nowMs: f.now });
  const changed = { ...draft, content: 'Require the updated checks.' };
  await f.queue([f.candidate({ op: 'update', targetMemoryId: original.id, draft: changed })]);
  const [update] = (await f.list()).proposals;
  await f.review(update, 'apply');
  assert.equal((await f.first.getHubMemory('owner', original.id)).content, changed.content);
  await f.queue([f.candidate({ op: 'archive', targetMemoryId: original.id, draft: undefined })]);
  const [archive] = (await f.list()).proposals;
  const applied = await f.review(archive, 'apply');
  assert.equal((await f.first.getHubMemory('owner', original.id)).active, false);
  assert.equal((await f.queue([f.candidate()])).suppressed, 1);
  await f.review(applied, 'undo');
  const restored = await f.first.getHubMemory('owner', original.id);
  assert.equal(restored.active, true);
  assert.equal(restored.content, changed.content);
  assert.equal((await f.first.listSuperMasterMemory('owner')).length, 1);
});

for (const azure of [false, true]) {
  test(`${azure ? 'Azure' : 'Memory'} archives without resurrection, including stale pending adds, until the 14-day boundary`, async () => {
    const f = await dreamingFixture(azure);
    const { draft } = f.candidate();
    const renamed = f.candidate({ draft: { ...draft, title: ' ＶERIFICATION   Standard ' } });
    await f.queue([renamed]);
    const [early] = (await f.list()).proposals;
    const original = await saveSuperMasterMemory(f.first, 'owner', draft, { nowMs: f.now });
    await saveSuperMasterMemory(f.second, 'owner', { active: false }, { memoryId: original.id, nowMs: f.now + 1 });
    const until = f.now + 1 + 14 * dreamDay;
    await assert.rejects(f.review(early, 'apply', until - 1), { code: 'DREAMING_READD_GUARDED' });
    const run = f.nextRun();
    const blocked = await f.queue([renamed], { run, at: until - 1, store: f.second });
    assert.equal(blocked.suppressed, 1);
    assert.equal(blocked.queued, 0);
    assert.equal(blocked.rejected, 0);
    assert.deepEqual(await f.queue([renamed], { run, at: until }), blocked, 'replay retains the original receipt');
    assert.equal((await f.queue([renamed], { at: until })).queued, 1);
    assert.deepEqual((await f.first.listSuperMasterMemory('owner')).map(({ id, active }) => ({ id, active })),
      [{ id: original.id, active: false }]);
  });

  test(`${azure ? 'Azure' : 'Memory'} ignores and undoes by subject; active manual writes clear only the matching guard`, async () => {
    const f = await dreamingFixture(azure);
    const { draft } = f.candidate();
    const otherKind = f.candidate({ draft: { ...draft, memoryKind: 'fact' } });
    await f.queue([f.candidate(), otherKind]);
    const [ignored, added] = (await f.list()).proposals;
    await f.review(ignored, 'ignore');
    const applied = await f.review(added, 'apply');
    await f.review(applied, 'undo', f.now + 1, f.second);
    const [archived] = await f.first.listSuperMasterMemory('owner');
    assert.equal(archived.active, false);
    assert.equal((await f.queue([f.candidate(), otherKind], { at: f.now + 2 })).suppressed, 2);
    await saveSuperMasterMemory(f.first, 'owner', { ...draft, scope: 'repo:acme/other' }, { nowMs: f.now + 2 });
    assert.equal((await f.queue([f.candidate()], { at: f.now + 2 })).suppressed, 1);
    const manual = await saveSuperMasterMemory(f.second, 'owner', draft, { nowMs: f.now + 3 });
    assert.equal((await f.queue([f.candidate(), otherKind], { at: f.now + 3 })).suppressed, 1);
    assert.equal((await f.queue([f.candidate()], { at: f.now + 3 })).noOp, 1);
    await assert.rejects(saveSuperMasterMemory(f.first, 'owner', { active: true, source: 'dreaming' },
      { memoryId: archived.id, nowMs: f.now + 4 }), { code: 'DREAMING_READD_GUARDED' });
    await saveSuperMasterMemory(f.first, 'owner', { active: true }, { memoryId: archived.id, nowMs: f.now + 4 });
    assert.equal((await f.queue([otherKind], { at: f.now + 4 })).noOp, 1);
    await saveSuperMasterMemory(f.first, 'owner', { title: 'Moved decision' }, { memoryId: manual.id, nowMs: f.now + 5 });
    assert.equal((await f.queue([f.candidate()], { at: f.now + 5 })).queued, 1, 'a later rename does not revive cleared suppression');
  });

  test(`${azure ? 'Azure' : 'Memory'} preserves superseded history and guards reintroduction by update`, async () => {
    const f = await dreamingFixture(azure);
    const { draft } = f.candidate();
    const old = await saveSuperMasterMemory(f.first, 'owner', draft, { nowMs: f.now });
    const replacement = await saveSuperMasterMemory(f.second, 'owner',
      { ...draft, title: 'Replacement decision', supersedes: old.id }, { nowMs: f.now + 1 });
    assert.equal((await f.first.getHubMemory('owner', old.id)).supersededBy, replacement.id);
    const result = await f.queue([f.candidate({ op: 'update', targetMemoryId: replacement.id })], { at: f.now + 2 });
    assert.equal(result.suppressed, 1);
    assert.equal(result.queued, 0);
    assert.equal((await f.first.listSuperMasterMemory('owner')).length, 2);
    await saveSuperMasterMemory(f.first, 'owner', { content: 'Owner-corrected historical note.' },
      { memoryId: old.id, nowMs: f.now + 3 });
    assert.equal((await f.queue([f.candidate()], { at: f.now + 3 })).queued, 1);
    assert.equal((await f.first.getHubMemory('owner', old.id)).supersededBy, replacement.id);
  });

  test(`${azure ? 'Azure' : 'Memory'} Dreaming queue atomically dedupes, caps pending rows at 20, and expires at 30 days`, async () => {
    const f = await dreamingFixture(azure);
    const candidates = (first, count) => Array.from({ length: count }, (_, index) => (
      f.candidate({ draft: { ...f.candidate().draft, title: `Subject ${first + index}` } })
    ));
    const run = f.nextRun();
    const results = await Promise.all([f.queue(candidates(0, 5), { run }), f.queue(candidates(0, 5), { run, store: f.second })]);
    assert.deepEqual(results[0], results[1]);
    assert.equal(results[0].queued, 5);
    await f.queue(candidates(5, 5));
    await f.queue(candidates(10, 5));
    await f.queue(candidates(15, 4));
    const races = await Promise.all([
      f.queue(candidates(19, 1)), f.queue(candidates(20, 1), { store: f.second }),
    ]);
    assert.deepEqual(races.map((result) => result.saturated).sort(), [0, 1]);
    assert.deepEqual(await f.first.listSuperMasterMemory('owner'), []);
    assert.equal((await f.list()).pendingCount, 20);
    assert.deepEqual(await listDreamingProposals(f.second, { ...dreamOwner, memberId: 'other' }, f.now),
      { pendingCount: 0, maxPending: 20, proposals: [] });
    if (azure) {
      assert.equal([...f.entities.values()].filter(({ rowKey }) => rowKey.startsWith('proposal:')).length, 20);
      assert.doesNotMatch(JSON.stringify([...f.entities.values()]), /Do not copy this evidence excerpt/);
    }
    const deadline = f.now + 30 * dreamDay;
    const [{ id, revision }] = (await f.list(deadline - 1)).proposals;
    for (const at of [deadline, deadline + 1]) assert.equal((await f.list(at)).pendingCount, 0);
    await assert.rejects(f.review({ id, revision }, 'apply', deadline), { status: 410, code: 'DREAMING_EXPIRED' });
    assert.equal((await f.queue(candidates(0, 5), { run, at: deadline })).queued, 5);
    assert.equal((await f.list(deadline)).pendingCount, 0, 'a replay does not revive expired proposals');
    assert.equal((await f.queue(candidates(0, 5), { at: deadline })).queued, 5);
    assert.equal((await f.list(deadline)).pendingCount, 5);
  });

  test(`${azure ? 'Azure' : 'Memory'} Dreaming applies and undoes a version-matched fact replacement atomically at quota`, async () => {
    const f = await dreamingFixture(azure);
    const { draft } = f.candidate();
    const fact = await saveSuperMasterMemory(f.first, 'owner', { ...draft, memoryKind: 'fact' }, { nowMs: f.now });
    for (let i = 0; i < 18; i++) await saveSuperMasterMemory(f.first, 'owner', { ...draft, title: `Quota ${i}` }, { nowMs: f.now });
    const changed = f.candidate({ draft: { ...draft, memoryKind: 'fact', content: 'Require the updated check.' } });
    assert.equal((await f.queue([changed, changed])).noOp, 1);
    await f.queue([f.candidate({ draft: { ...draft, title: 'Last slot A' } }), f.candidate({ draft: { ...draft, title: 'Last slot B' } })]);
    const { proposals } = await f.list();
    const [replacement, ...adds] = proposals;
    assert.equal(replacement.mode, 'replace');
    assert.equal(replacement.before.content, fact.content);
    assert.equal(replacement.after.content, changed.draft.content);
    const race = await Promise.allSettled(adds.map((row, i) => f.review(row, 'apply', f.now, i ? f.second : f.first)));
    assert.equal(race.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(race.find((result) => result.status === 'rejected').reason.code, 'MEMORY_CAPACITY_EXCEEDED');
    await assert.rejects(f.review(replacement, 'apply', f.now + 7 * dreamDay), { code: 'DREAMING_STALE' });
    const applied = await f.review(replacement, 'apply', f.now + 5 * dreamDay, f.second);
    assert.equal(applied.review.reviewer, 'owner');
    assert.deepEqual(applied.review.beforeVersions, [null, fact.revision]);
    const old = await f.first.getHubMemory('owner', fact.id);
    const newFact = await f.first.getHubMemory('owner', old.supersededBy);
    assert.deepEqual(applied.review.afterVersions, [newFact.revision, old.revision]);
    assert.equal(newFact.expiresAt, fact.expiresAt, 'approval does not refresh observation time');
    await assert.rejects(f.review(replacement, 'undo'), { code: 'DREAMING_STALE' });
    const undone = await f.review(applied, 'undo', f.now + 5 * dreamDay + 1);
    assert.equal(undone.status, 'undone');
    assert.equal((await f.second.getHubMemory('owner', fact.id)).supersededBy, undefined);
    assert.equal((await f.second.getHubMemory('owner', newFact.id)).active, false);
    const addition = race.find((result) => result.status === 'fulfilled').value;
    const added = (await f.first.listSuperMasterMemory('owner')).find((item) => item.title === addition.after.title);
    await saveSuperMasterMemory(f.first, 'owner', { content: added.content }, { memoryId: added.id, nowMs: f.now });
    await assert.rejects(f.review(addition, 'undo'), { code: 'DREAMING_STALE' });
  });
}

test('Azure Dreaming never accepts an unsuccessful subresponse as an applied proposal', async () => {
  const f = await dreamingFixture(true);
  await f.queue([f.candidate()]);
  const [row] = (await f.list()).proposals;
  f.table.submitTransaction = async () => ({ status: 202, subResponses: [{ status: 500 }] });
  await assert.rejects(f.review(row, 'apply'), /did not confirm every write/);
  assert.deepEqual(await f.first.listSuperMasterMemory('owner'), []);
  assert.equal((await f.list()).pendingCount, 1);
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
    assert.equal((await handleMemoryProposals(req('GET', ''))).status, 401);
    assert.equal((await handleMemoryProposals(req('GET', 'alice'))).status, 403);
    assert.equal((await handleMemoryProposals(req('POST', 'alice', { revision: 'x' }))).status, 403);
    assert.deepEqual((await handleMemoryProposals(req('GET', 'owner'))).jsonBody.proposals, []);
    assert.equal((await handleMemoryProposals(req('POST', 'owner', { revision: 'x' }))).status, 400);
    const dreaming = await dreamingFixture(false, Date.now());
    resetStoreForTest(dreaming.first);
    await dreaming.queue([dreaming.candidate()]);
    const [reviewed] = (await handleMemoryProposals(req('GET', 'owner'))).jsonBody.proposals;
    const proposalRequest = (row, action) => ({
      ...req('POST', 'owner', { revision: row.revision }), params: { proposalId: row.id, action },
    });
    const applied = await handleMemoryProposals(proposalRequest(reviewed, 'apply'));
    assert.equal(applied.status, 200);
    assert.equal((await handleMemoryProposals(proposalRequest(reviewed, 'apply'))).status, 409);
    const undone = await handleMemoryProposals(proposalRequest(applied.jsonBody.proposal, 'undo'));
    assert.equal(undone.jsonBody.proposal.undo.reviewer, 'owner');
    assert.deepEqual((await handleMemoryProposals(req('GET', 'owner'))).jsonBody.proposals, []);
    resetStoreForTest(store);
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
    assert.equal(active.jsonBody.maxPromptChars, 1600);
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
