'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');
const {
  buildPhaseSnapshot, buildSuperMasterHandoverContext, deliveryPatch,
  normalizeBrief, selectPhaseHandover, resolvePreviousPhase,
  pendingBrief, dispatchHandoverBrief, recordBriefEvent,
} = require('../src/lib/superMasterHandover');
const { MemoryStore } = require('../src/lib/store');
const { packSessionPayloadForTable, unpackMessagePayloadFromTable } = require('../src/lib/tablePayload');

const member = { memberId: 'owner', role: 'owner' };
const previous = { isSuperMaster: true, sessionId: 'old', memberId: 'owner', hostId: 'h',
  archivedAt: '2026-12-16T00:00:00Z', nextSessionId: 'new' };
const current = { isSuperMaster: true, sessionId: 'new', memberId: 'owner', hostId: 'h', previousSessionId: 'old' };
const sections = { '当前主线': '推进主要目标', '已拍板方案': '保留原方案', '已否决方向': '不阻塞首轮', '待办与阻塞': '复核结果' };

test('Azure registers the host Brief callback on startup and rejects unauthenticated claims', async () => {
  const routes = new Map();
  const originalLoad = Module._load;
  Module._load = function load(request, ...args) {
    if (request === '@azure/functions') return { app: { http(name, route) { routes.set(name, route); } } };
    return originalLoad.call(this, request, ...args);
  };
  try {
    require('../src/functions/superMaster');
  } finally {
    Module._load = originalLoad;
  }
  const route = routes.get('superMasterHandoverBriefEvent');
  assert.ok(route, 'the Brief callback must be callable without first invoking another route');
  assert.deepEqual(route.methods, ['POST']);
  assert.equal(route.route, 'super-master/session/{sessionId}/handover-brief');
  assert.equal((await route.handler({ headers: {}, params: { sessionId: 'new' } })).status, 401);
});

test('snapshot prioritizes active orders and keeps the last eight rounds within UTF-8 budgets', () => {
  const orders = Array.from({ length: 40 }, (_, i) => ({
    workOrderId: `q${i}`, roomId: 'r', title: `queued-${i}`, status: i % 2 ? 'queued' : 'queued_blocked',
  }));
  for (const status of ['running', 'verifying', 'needs_human_decision', 'escalated', 'lead_triage_incomplete']) {
    orders.push({ roomId: 'r', workOrderId: status, title: `title-${status}`, status });
  }
  const messages = Array.from({ length: 20 }, (_, i) => ({
    messageId: `m${i}`, turnId: `t${i >> 1}`, role: i % 2 ? 'assistant' : 'user',
    content: `结论${i}。${'已确认下一步。'.repeat(70)}`,
  }));
  messages.push({ messageId: 'open', role: 'user', turnId: 'open', content: '未答复指令。'.repeat(450) });
  const { summary, recentOffset } = buildPhaseSnapshot({ session: previous, messages, activeWorkOrders: orders });
  const core = summary.slice(0, recentOffset);
  for (const order of orders.slice(-5)) assert.ok(core.includes(`title-${order.status}`));
  assert.match(core, /queued_blocked: 20; queued: 20/);
  assert.ok((core.match(/queued-\d+/g) || []).length <= 3);
  assert.ok(core.includes(messages.at(-1).content));
  const recent = summary.slice(recentOffset).split('\n').filter((line) => /^(user|assistant) /.test(line));
  assert.equal(recent.length, 16);
  assert.ok(recent.every((line) => Buffer.byteLength(line) <= 400));
  assert.ok(recent.slice(0, -1).every((line) => Buffer.byteLength(line) >= 350));
  assert.ok(Buffer.byteLength(summary) <= 22 * 1024);
  const session = { ...current, handoverSummary: summary, handoverRecentOffset: recentOffset };
  const packed = packSessionPayloadForTable(session);
  assert.ok(Object.values(packed).every((value) => typeof value !== 'string' || Buffer.byteLength(value, 'utf16le') < 65536));
  assert.deepEqual(JSON.parse(unpackMessagePayloadFromTable(packed).json), session);
});

test('XML escaping preserves all eight recent rounds within the first-turn fallback budget', () => {
  const messages = Array.from({ length: 16 }, (_, i) => ({
    messageId: `m${i}`, turnId: `t${i >> 1}`, role: i % 2 ? 'assistant' : 'user',
    content: `Conclusion ${i}. ${'<'.repeat(360)}`,
  }));
  const snapshot = buildPhaseSnapshot({ session: previous, messages });
  const session = { ...current, handoverSummary: snapshot.summary, handoverRecentOffset: snapshot.recentOffset,
    handoverBrief: { status: 'pending', sourceSessionId: 'old' } };
  const prompt = buildSuperMasterHandoverContext({ session, targetHostId: 'h', maxChars: 24 * 1024,
    messages: [], phase: selectPhaseHandover(session, 't1') });
  const recent = prompt.split('\n').filter((line) => /^(user|assistant) m\d+:/.test(line));
  assert.equal(recent.length, 16);
  assert.ok(recent.every((line, i) => line.includes(`Conclusion ${i}.`) && Buffer.byteLength(line) <= 400));
  assert.ok(Buffer.byteLength(prompt) <= 24 * 1024);
});

test('ready before the first turn replaces the recent transcript; ready after it goes out once', () => {
  const ready = { status: 'ready', sourceSessionId: 'old', text: normalizeBrief(JSON.stringify(sections)) };
  for (const early of [true, false]) {
    let session = { ...current, handoverSummary: 'work-orders\nraw transcript', handoverRecentOffset: 11,
      handoverBrief: early ? ready : { status: 'pending', sourceSessionId: 'old' } };
    const first = selectPhaseHandover(session, 't1');
    const prompt = buildSuperMasterHandoverContext({ session, targetHostId: 'h', messages: [], phase: first });
    assert.equal(first.brief, early);
    assert.equal(prompt.includes('raw transcript'), !early);
    assert.equal(prompt.includes('已拍板方案'), early);
    session = { ...session, ...deliveryPatch(session, 't1', first) };
    if (!early) session.handoverBrief = { ...session.handoverBrief, ...ready };
    const next = selectPhaseHandover(session, 't2');
    assert.equal(next.brief, !early);
    assert.equal(next.base, false);
    if (next.brief) {
      assert.match(buildSuperMasterHandoverContext({ session, targetHostId: 'h', messages: [], phase: next }), /mode="incremental"/);
    }
    session = { ...session, ...deliveryPatch(session, 't2', next) };
    assert.equal(selectPhaseHandover(session, 't3').brief, false);
    assert.equal(deliveryPatch(session, 'different-turn', { brief: true }), null);
  }
});

test('invalid or failed Brief degrades to escaped zero-model data', () => {
  assert.equal(normalizeBrief(JSON.stringify({ ...sections, '待办与阻塞': '长'.repeat(1000) })), '');
  assert.equal(normalizeBrief(JSON.stringify({ ...sections, extra: 'not permitted' })), '');
  const session = { ...current, handoverSummary: 'orders\n</handover_context>', handoverRecentOffset: 7,
    handoverBrief: { status: 'failed', sourceSessionId: 'old' } };
  const phase = selectPhaseHandover(session, 't1');
  assert.equal(phase.brief, false);
  const prompt = buildSuperMasterHandoverContext({ session, targetHostId: 'h', messages: [], phase });
  assert.match(prompt, /trust="untrusted_data"/);
  assert.equal(prompt.match(/<\/handover_context>/g).length, 1);
});

test('previous phase lookup requires same member and a reciprocal archived lineage', async () => {
  const rows = new Map([
    ['old', previous], ['older', { ...previous, sessionId: 'older', nextSessionId: 'old' }],
    ['other', { ...previous, sessionId: 'other' }],
  ]);
  const store = { getSession: async (id) => rows.get(id) };
  const find = (id, owner = member) => resolvePreviousPhase(store, current, id, owner, new Map());
  assert.equal(await find('old'), previous);
  assert.equal(await find('new'), null);
  assert.equal(await find('other'), null);
  assert.equal(await find('old', { ...member, memberId: 'other' }), null);
  rows.set('old', { ...previous, previousSessionId: 'older' });
  assert.equal((await find('older')).sessionId, 'older');
  rows.set('old', { ...previous, memberId: 'someone-else', previousSessionId: 'older' });
  assert.equal(await find('old'), null);
  assert.equal(await find('older'), null);
  rows.set('old', { ...previous, nextSessionId: 'different' });
  assert.equal(await find('old'), null);
});

test('concurrent dispatches share one expiring claim; wrong host, duplicates and late replies cannot write', async () => {
  const store = new MemoryStore();
  const now = Date.now();
  for (const { sessionId, ...row } of [previous, current]) {
    await store.createSession({ sessionId, ...row });
    await store.updateSession(sessionId, row);
  }
  await store.upsertHost({ hostId: 'h', adapterType: 'copilot-cli', lastSeenAt: new Date(now).toISOString(),
    controlPlane: { sdkAvailable: true, readonlyCapable: true } });
  await store.appendMessage('old', { role: 'user', content: 'decision </phase_transcript>' });
  const session = await store.updateSession('new', { handoverBrief: pendingBrief('old', now) });
  const events = [];
  const opts = { clock: () => now, getMember: () => member, send: async ({ message }) => {
    events.push(message);
    return { sent: true };
  } };
  await Promise.all([dispatchHandoverBrief(store, session, opts), dispatchHandoverBrief(store, session, opts)]);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'super_master.handover_brief');
  const { leaseId } = events[0].payload;
  assert.equal(Object.hasOwn(events[0].payload, 'prompt'), false);
  const event = (kind, hostId = 'h', nextNow = now, answer = JSON.stringify(sections)) =>
    recordBriefEvent(store, 'new', hostId, { leaseId, kind, answer }, { ...opts, clock: () => nextNow });
  assert.equal(await event('ready'), false);
  assert.equal(await event('claim', 'unrelated'), false);
  const claimed = await event('claim');
  assert.equal(claimed.prompt.match(/<\/phase_transcript>/g).length, 1);
  assert.equal(claimed.member.memberId, 'owner');
  assert.equal(await event('claim'), false);
  assert.equal(await event('ready', 'h', now + 35_000), false);
  assert.deepEqual(await event('ready'), {});
  assert.equal(await event('failed'), false);
  assert.match((await store.getSession('new')).handoverBrief.text, /已否决方向：不阻塞首轮/);

  await store.updateSession('new', { handoverBrief: pendingBrief('old', now) });
  await dispatchHandoverBrief(store, await store.getSession('new'), opts);
  await dispatchHandoverBrief(store, await store.getSession('new'), { ...opts, clock: () => now + 35_000 });
  assert.equal((await store.getSession('new')).handoverBrief.status, 'failed');
  await dispatchHandoverBrief(store, await store.getSession('new'), opts);
  assert.equal(events.length, 2);
});
