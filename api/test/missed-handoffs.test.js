'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const Module = require('node:module');
const test = require('node:test');

const load = Module._load;
let sweep, MemoryStore, reconcileMissedHandoffs;
try {
  Module._load = function (id) {
    if (id === '@azure/functions') return { app: { http() {} } };
    return load.apply(this, arguments);
  };
  ({ reconcileAllExpiredRoomBatches: sweep } = require('../src/functions/sessions'));
  ({ MemoryStore } = require('../src/lib/store'));
  ({ reconcileMissedHandoffs } = require('../src/lib/missedHandoffs'));
  require('../src/functions/sessionQueue');
} finally {
  Module._load = load;
}

const QUARTER = 15 * 60_000;
const START = Date.parse('2026-12-14T08:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const hostId = 'executor';
const memberId = 'operator';

async function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const prev = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId, role: 'member', allowedHosts: [hostId] }]);
  t.after(() => {
    if (prev === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prev;
  });
  const store = new MemoryStore();
  await store.saveAgentNode({ agentId: hostId, allowedMembers: [memberId] });
  const room = await store.createSession({ kind: 'room', memberId, participants: [hostId] });
  const workOrderId = 'work_order';
  const route = await store.createSession({
    hostId, memberId, workOrderId, workOrderRoomId: room.sessionId, workspaceId: 'ws',
  });
  const turnId = 't_execution';
  const order = await store.createWorkOrder(room.sessionId, {
    workOrderId, status: 'running', targetHostIds: [hostId], batchAttempt: 1,
    createdBy: { memberId }, configSnapshot: { nodes: { [hostId]: { workspaceId: 'ws' } } },
    nodes: { [hostId]: { hostId, execSessionId: route.sessionId, turnId, status: 'running', startedAt: iso(START), attempt: 1 } },
  });
  const pulse = (at, capacity = {}) => {
    t.mock.timers.setTime(at);
    return store.upsertHost({ hostId, busy: false, activeTurnsCount: 0, ...capacity });
  };
  const read = () => store.getWorkOrder(room.sessionId, workOrderId);
  const patch = (data) => store.mutateWorkOrder(room.sessionId, workOrderId, () => ({ patch: data }));
  const diagnostics = async () => (await store.listAnomalies()).filter((item) => item.source.startsWith('handoff_sweep:'));
  const ack = (at) => store.updateSession(route.sessionId, {
    queueActiveTurns: { [turnId]: { hostId, createdAt: iso(START), deliveredAt: iso(at) } },
  });
  return { store, room, route, order, turnId, read, patch, diagnostics, pulse, ack };
}

test('minute sweep pages to old nonterminal work and persists one non-dispatching diagnostic', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 32; i++) {
    await f.store.createWorkOrder(f.room.sessionId, {
      workOrderId: `done_${i}`, status: 'completed', createdAt: iso(START + 1),
    });
  }
  const list = t.mock.method(f.store, 'listWorkOrders');
  const send = t.mock.method(f.store, 'enqueuePendingTurn', () => assert.fail('sweep must not enqueue'));
  await f.pulse(START + 2 * QUARTER);
  await sweep(f.store);
  assert.equal((await f.diagnostics()).length, 0);
  assert.equal(list.mock.callCount(), 1);
  await f.pulse(START + 3 * QUARTER);
  await Promise.all([sweep(f.store), sweep(f.store)]);
  const [diagnostic, ...others] = await f.diagnostics();
  assert.ok(diagnostic, 'the second page must reach the nonterminal order');
  assert.equal(others.length, 0);
  assert.equal(diagnostic.workOrderId, f.order.workOrderId);
  assert.equal(diagnostic.sessionId, f.room.sessionId);
  assert.equal(diagnostic.memberId, memberId);
  assert.equal(JSON.parse(diagnostic.sample).state, 'unconfirmed');
  assert.equal(JSON.parse(diagnostic.sample).nextCheckAt, iso(START + 5 * QUARTER));
  assert.equal((await f.read()).status, 'running');
  assert.equal((await f.read()).nodes[hostId].turnId, f.turnId);
  await f.pulse(START + 4 * QUARTER);
  await sweep(f.store);
  await f.pulse(START + 5 * QUARTER);
  await sweep(f.store);
  assert.deepEqual((await f.diagnostics()).map(({ anomalyId, occurrences }) => [anomalyId, occurrences]), [
    [diagnostic.anomalyId, 1],
  ]);
  assert.equal(send.mock.callCount(), 0);
});

test('recent ACK and a still-claimed runner are not flagged; heartbeat alone is not progress', async (t) => {
  const f = await fixture(t);
  await f.ack(START + QUARTER);
  await f.pulse(START + 2 * QUARTER);
  await sweep(f.store);
  await f.pulse(START + 4 * QUARTER, { busy: true, activeTurnsCount: 1 });
  await sweep(f.store);
  assert.equal((await f.diagnostics()).length, 0);

  await f.pulse(START + 5 * QUARTER);
  await sweep(f.store);
  const [diagnostic] = await f.diagnostics();
  assert.ok(diagnostic);
  assert.equal(JSON.parse(diagnostic.sample).state, 'claimed');
  assert.equal((await f.read()).status, 'running');
  assert.equal((await f.store.getSession(f.route.sessionId)).queueActiveTurns[f.turnId].deliveredAt, iso(START + QUARTER));
});

test('queued work is distinguished from active registration and from a mismatched pending row', async (t) => {
  const f = await fixture(t);
  const at = START + 2 * QUARTER;
  for (const [status, kind, expected] of [
    ['queued', 'pending', 'awaiting_claim'],
    ['retrying', 'registration', 'registered'],
    ['running', 'foreign', 'unconfirmed'],
  ]) {
    const turnId = `t_${kind}`;
    await f.store.createWorkOrder(f.room.sessionId, {
      ...f.order, workOrderId: kind, status, nodes: {
        [hostId]: { ...f.order.nodes[hostId], execSessionId: `${f.route.sessionId}_${kind}`, status, turnId },
      },
    });
    const sessionId = `${f.route.sessionId}_${kind}`;
    await f.store.createSession({ sessionId, hostId, memberId, workOrderId: kind, workOrderRoomId: f.room.sessionId, workspaceId: 'ws' });
    if (kind === 'registration') {
      await f.store.updateSession(sessionId, { queueActiveTurns: { [turnId]: { hostId, createdAt: iso(START) } } });
    } else {
      await f.store.enqueuePendingTurn(hostId, turnId, { turnId, hostId, sessionId: kind === 'foreign' ? f.route.sessionId : sessionId },
        { ttlMs: 3 * QUARTER });
    }
    t.mock.timers.setTime(at);
    await f.pulse(at);
    const order = await f.store.getWorkOrder(f.room.sessionId, kind);
    await f.store.updateSession(f.room.sessionId, { handoffSweep: null });
    await reconcileMissedHandoffs({ store: f.store, room: await f.store.getSession(f.room.sessionId), orders: [order], nowMs: at });
    const diagnostic = (await f.diagnostics()).find(d => d.workOrderId === kind);
    assert.ok(diagnostic, kind);
    assert.equal(JSON.parse(diagnostic.sample).state, expected, kind);
    assert.equal((await f.store.getWorkOrder(f.room.sessionId, kind)).status, status);
    t.mock.timers.setTime(START);
  }
});

test('a late receipt is reported only for its current room and execution generation', async (t) => {
  const f = await fixture(t);
  const readyAt = START + 2 * QUARTER;
  const turnId = 't_current_append';
  const append = {
    appendId: 'append_current', turnId, targetHostId: hostId, execSessionId: f.route.sessionId,
    createdAt: iso(START + 1), startedAt: iso(START + 1), status: 'running',
  };
  await f.patch({ status: 'retrying', nodes: { [hostId]: { ...f.order.nodes[hostId], status: 'completed' } }, appends: [append] });
  const messageId = `m_wa_${createHash('sha256').update(turnId).digest('hex').slice(0, 40)}`;
  const terminal = { role: 'assistant', durationMs: 1200, content: 'Finished', createdAt: iso(readyAt) };
  const reconcile = async at => {
    await f.pulse(at);
    await reconcileMissedHandoffs({
      store: f.store, room: await f.store.getSession(f.room.sessionId), orders: [await f.read()], nowMs: at,
    });
  };
  await f.store.appendMessage(f.route.sessionId, { ...terminal, messageId, turnId: 't_previous_append' });
  await reconcile(readyAt + 1);
  assert.equal((await f.read()).appends[0].status, 'running');
  assert.equal(JSON.parse((await f.diagnostics())[0].sample).state, 'unconfirmed');

  const otherRoom = await f.store.createSession({ kind: 'room', memberId });
  await f.store.updateSession(f.route.sessionId, { workOrderRoomId: otherRoom.sessionId });
  await f.store.appendMessage(f.route.sessionId, { ...terminal, messageId, turnId });
  await reconcile(readyAt + QUARTER + 1);
  assert.equal((await f.read()).appends[0].status, 'running');
  assert.equal((await f.read()).executionHandoffCheck.state, 'unconfirmed');

  await f.store.updateSession(f.route.sessionId, { workOrderRoomId: f.room.sessionId });
  await reconcile(readyAt + 2 * QUARTER + 1);
  assert.equal((await f.read()).executionHandoffCheck.state, 'terminal_receipt');
  assert.deepEqual((await f.diagnostics()).map(d => d.occurrences), [1]);

  const queued = { ...append, appendId: 'append_next', turnId: 't_next', status: 'queued' };
  await f.patch({ batchAttempt: 2 });
  const getReceipt = f.store.getInsertedMessage.bind(f.store);
  const race = t.mock.method(f.store, 'getInsertedMessage', async (...args) => {
    const receipt = await getReceipt(...args);
    await f.patch({ batchAttempt: 3, appends: [queued] });
    return receipt;
  });
  await reconcile(readyAt + 3 * QUARTER + 1);
  assert.equal((await f.diagnostics()).length, 1);
  assert.equal((await f.read()).appends[0].status, 'queued');
  assert.equal((await f.read()).appends[0].receiptMessageId, undefined);
  race.mock.restore();

  const nextReceiptId = `m_wa_${createHash('sha256').update(queued.turnId).digest('hex').slice(0, 40)}`;
  await f.store.appendMessage(f.route.sessionId, { ...terminal, messageId: nextReceiptId, turnId: queued.turnId });
  await reconcile(readyAt + 4 * QUARTER + 1);
  await reconcile(readyAt + 5 * QUARTER + 1);
  const states = (await f.diagnostics()).map(d => JSON.parse(d.sample).state).sort();
  assert.deepEqual(states, ['terminal_receipt', 'unconfirmed']);
  assert.equal((await f.read()).appends[0].status, 'queued');
  assert.equal((await f.read()).appends[0].receiptMessageId, undefined);
});

test('the original running-order receipt path still settles and posts its summary once', async (t) => {
  const f = await fixture(t);
  const turnId = 't_append';
  await f.patch({
    nodes: { [hostId]: { ...f.order.nodes[hostId], status: 'completed' } },
    appends: [{ appendId: 'append', turnId, targetHostId: hostId, execSessionId: f.route.sessionId,
      createdAt: iso(START), status: 'running' }],
  });
  await f.pulse(START + 2 * QUARTER);
  const messageId = `m_wa_${createHash('sha256').update(turnId).digest('hex').slice(0, 40)}`;
  await f.store.appendMessage(f.route.sessionId, { messageId, turnId, role: 'assistant', durationMs: 1200, content: 'Finished' },
    { insertOnly: true });
  await sweep(f.store);
  await f.pulse(START + 3 * QUARTER);
  await sweep(f.store);
  assert.equal((await f.read()).appends[0].receiptMessageId, messageId);
  assert.equal((await f.store.listMessages(f.room.sessionId)).length, 1);
  assert.equal((await f.diagnostics()).length, 0);
});

test('an unpublished diagnostic survives a failed write and a later independent room sweep', async (t) => {
  const f = await fixture(t);
  const record = f.store.recordAnomaly.bind(f.store);
  const attempt = t.mock.method(f.store, 'recordAnomaly', async () => { throw new Error('injected storage failure'); });
  await f.pulse(START + 2 * QUARTER);
  await sweep(f.store);
  assert.equal((await f.diagnostics()).length, 0);
  attempt.mock.restore();
  const retry = t.mock.method(f.store, 'recordAnomaly', record);
  const retryAt = START + 8 * 86400_000;
  await f.pulse(retryAt);
  await sweep(f.store);
  const [diagnostic] = await f.diagnostics();
  assert.ok(diagnostic, 'use the publication time, not an expired observation time');
  assert.equal(diagnostic.firstSeenAt, iso(retryAt));
  assert.equal(JSON.parse(diagnostic.sample).observedAt, iso(START + 2 * QUARTER));
  assert.equal(retry.mock.callCount(), 1);
  assert.equal((await f.read()).status, 'running');
});

test('a committed anomaly is not counted again when its publication acknowledgement is lost', async (t) => {
  const f = await fixture(t);
  const record = f.store.recordAnomaly.bind(f.store);
  const write = t.mock.method(f.store, 'recordAnomaly', async (...args) => {
    await record(...args);
    throw new Error('injected post-commit storage error');
  });
  await f.pulse(START + 2 * QUARTER);
  await sweep(f.store);
  await f.pulse(START + 3 * QUARTER);
  await sweep(f.store);
  assert.equal(write.mock.callCount(), 1);
  assert.deepEqual((await f.diagnostics()).map(a => a.occurrences), [1]);
});

test('a different online route can recover an expired unpublished claim', async (t) => {
  const f = await fixture(t);
  const otherHost = 'second_executor';
  await f.store.saveAgentNode({ agentId: otherHost, allowedMembers: [memberId] });
  const other = await f.store.createSession({
    hostId: otherHost, memberId, workOrderId: f.order.workOrderId, workOrderRoomId: f.room.sessionId,
  });
  await f.patch({
    status: 'queued',
    targetHostIds: [hostId, otherHost],
    nodes: { ...f.order.nodes, [otherHost]: {
      hostId: otherHost, execSessionId: other.sessionId, turnId: 't_other', startedAt: iso(START), status: 'queued',
    } },
  });
  const write = t.mock.method(f.store, 'recordAnomaly', async () => { throw new Error('injected storage failure'); });
  await f.pulse(START + 2 * QUARTER);
  await sweep(f.store);
  write.mock.restore();
  t.mock.timers.setTime(START + 3 * QUARTER);
  await f.store.upsertHost({ hostId: otherHost, busy: false, activeTurnsCount: 0 });
  await sweep(f.store);
  assert.deepEqual((await f.diagnostics()).map(a => a.hostId), [otherHost]);
});

test('a concurrent generation change fences diagnostic publication and finalization', async (t) => {
  const f = await fixture(t);
  const getNode = f.store.getAgentNode.bind(f.store);
  const before = t.mock.method(f.store, 'getAgentNode', async (...args) => {
    const node = await getNode(...args);
    const order = await f.read();
    if (order.batchAttempt === 1 && order.executionHandoffCheck?.token) await f.patch({ batchAttempt: 2 });
    return node;
  });
  await f.pulse(START + 2 * QUARTER);
  await sweep(f.store);
  assert.equal((await f.read()).batchAttempt, 2);
  assert.equal((await f.diagnostics()).length, 0);
  before.mock.restore();

  const record = f.store.recordAnomaly.bind(f.store);
  t.mock.method(f.store, 'recordAnomaly', async (...args) => {
    const saved = await record(...args);
    await f.patch({ batchAttempt: 3 });
    return saved;
  });
  await f.pulse(START + 3 * QUARTER);
  await sweep(f.store);
  const latest = await f.read();
  assert.equal(latest.batchAttempt, 3);
  assert.notEqual(latest.executionHandoffCheck.recorded, true);
});

test('a diagnostic claim cannot displace frozen execution content at the storage budget', async (t) => {
  const f = await fixture(t);
  const requirement = 'Preserve this final requirement.';
  const length = 27_985 - JSON.stringify({ ...f.order, prompt: requirement }).length;
  const prompt = 'x'.repeat(length) + requirement;
  await f.patch({ prompt });
  const original = await f.read();
  assert.equal(JSON.stringify(original).length, 27_985);
  await f.pulse(START + 2 * QUARTER);
  await sweep(f.store);
  assert.deepEqual(await f.read(), original);
  assert.equal((await f.diagnostics()).length, 0);
});

test('rereads ACL and pause/archive state after taking the page snapshot', async (t) => {
  const f = await fixture(t);
  const original = f.store.mutateWorkOrder.bind(f.store);
  const injection = t.mock.method(f.store, 'mutateWorkOrder', async (...args) => {
    await f.store.saveAgentNode({ agentId: hostId, allowedMembers: ['other_member'] });
    return original(...args);
  });
  await f.pulse(START + 2 * QUARTER);
  await sweep(f.store);
  assert.equal(injection.mock.callCount(), 1);
  assert.equal((await f.diagnostics()).length, 0);
  injection.mock.restore();
  await f.store.saveAgentNode({ agentId: hostId, allowedMembers: [memberId] });
  await f.store.updateSession(f.route.sessionId, { queuePaused: { pausedAt: iso(START) } });
  await f.pulse(START + 3 * QUARTER);
  await sweep(f.store);
  await f.store.updateSession(f.route.sessionId, { queuePaused: null, archivedAt: iso(START) });
  await f.pulse(START + 4 * QUARTER);
  await sweep(f.store);
  assert.equal((await f.diagnostics()).length, 0);
});
