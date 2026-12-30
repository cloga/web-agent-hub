'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (name, ...args) {
  return name === '@azure/functions' ? { app: { http() {} } } : originalLoad.call(this, name, ...args);
};
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { signSessionToken } = require('../src/lib/auth');
const { registerChiefHandoffCallback, publishChiefHandoffCallbacksIfNeeded } = require('../src/lib/chiefHandoffCallback');
const { publishCallbackCardIfNeeded } = require('../src/lib/hostActionHelpers');
const { handleChiefHandoffReadback } = require('../src/functions/chiefHandoff');
const { handleHostActionReadback } = require('../src/functions/hostAction');
const { handleSessionQueue, drainSessionQueue, enqueueSessionTurn } = require('../src/functions/sessionQueue');
require('../src/functions/sessions');
Module._load = originalLoad;

const sourceId = 's_source';
const result = 'Verified the result. ' + 'The complete report belongs only on the card. '.repeat(100);
const hostHeaders = { 'x-hub-host-id': 'host-a', 'x-hub-host-token': 'callback-test-token' };

async function fixture(t) {
  for (const [key, value] of Object.entries({
    HUB_SESSION_SECRET: 'callback-test-session-secret',
    HUB_MEMBERS_JSON: JSON.stringify([{ role: 'owner', memberId: 'owner', allowedHosts: ['*'] }]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({ 'host-a': 'callback-test-token' }),
    WEB_PUBSUB_CONNECTION_STRING: 'Endpoint=https://callback-test.webpubsub.azure.com;AccessKey=test-only;Version=1.0;',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => (previous === undefined ? delete process.env[key] : (process.env[key] = previous)));
  }
  const events = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    events.push(JSON.parse(body));
    return { ok: true, status: 202 };
  });
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  for (const [hostId, adapterType] of [['host-a', 'dsh'], ['host-b', 'copilot-cli']]) {
    await store.upsertHost({ hostId, adapterType, lastSeenAt: new Date().toISOString() });
  }
  await store.createSession({ sessionId: sourceId, memberId: 'owner', hostId: 'host-a', title: 'Source' });
  const chief = await store.createSession({ sessionId: 's_chief', memberId: 'owner', hostId: 'host-b', isSuperMaster: true });
  return { store, chief, events };
}

function queueRequest(body) {
  return { method: 'POST', headers: { cookie: `hub_session=${signSessionToken('owner')}` },
    params: { sessionId: sourceId }, json: async () => body };
}

async function receipt(store, chief, kind) {
  const refId = kind === 'chief' ? 't_chief' : 'ha_remote';
  const reply = { turnId: refId, role: 'assistant', content: result };
  const readRequest = { headers: hostHeaders, query: { sourceSessionId: sourceId } };
  if (kind === 'chief') {
    await store.updateSession(sourceId, {
      chiefHandoffs: [{ chiefSessionId: chief.sessionId, handoffTurnId: refId, scope: 'action' }],
    });
    const register = () => registerChiefHandoffCallback(store, chief.sessionId, {
      turnId: refId, sourceSessionId: sourceId, memberId: 'owner', summary: 'Check evidence',
    });
    await register();
    await store.appendMessage(chief.sessionId, reply);
    return {
      refId, register,
      publish: async (enqueueSessionTurnImpl) => (await publishChiefHandoffCallbacksIfNeeded(store, {
        chiefSession: chief, turnIds: [refId], message: reply, enqueueSessionTurnImpl,
      }))[0],
      read: () => handleChiefHandoffReadback({ ...readRequest, params: { turnId: refId } }),
    };
  }
  const run = {
    runId: refId, kind: 'host_action', status: 'completed', summary: 'Check evidence', memberId: 'owner',
    sourceHostId: 'host-a', sourceSessionId: sourceId, targetHostId: 'host-b', notifySessionOnComplete: true,
    results: [{ status: 'completed', answer: result }],
  };
  await store.saveSuperMasterRun(run);
  return {
    refId,
    publish: (enqueueSessionTurnImpl) => publishCallbackCardIfNeeded(store, run, { enqueueSessionTurnImpl }),
    read: () => handleHostActionReadback({ ...readRequest, params: { runId: refId } }),
  };
}

for (const kind of ['chief', 'host']) {
  test(`${kind} completion replay leaves one visible card and one compact hidden wake`, async (t) => {
    const { store, chief, events } = await fixture(t);
    const callback = await receipt(store, chief, kind);
    await Promise.all([callback.publish(), callback.publish()]);
    await callback.register?.();
    await callback.publish();
    const messages = await store.listMessages(sourceId);
    const visible = messages.filter((message) => !message.hidden);
    assert.equal(visible.length, 1);
    assert.equal(visible[0].role, 'assistant');
    const [wake] = messages.filter((message) => message.hidden);
    assert.equal(messages.length, 2);
    assert.equal(wake.role, 'user');
    assert.equal(wake.callbackMeta.refId, callback.refId);
    assert.equal(wake.callbackMeta.callbackMessageId, visible[0].messageId);
    assert.match(wake.content, new RegExp(visible[0].messageId));
    assert.ok(wake.content.length < 650);
    assert.equal(events.filter((event) => event.type === 'turn.start').length, 1);
  });

  test(`${kind} terminal readback removes the waiting wake and wins against enqueue`, async (t) => {
    const { store, chief, events } = await fixture(t);
    await store.updateSession(sourceId, { queueActiveTurns: { t_busy: { hostId: 'host-a' } } });
    const callback = await receipt(store, chief, kind);
    const legacy = { id: 'q_legacy', clientItemId: `${kind === 'chief' ? 'chh' : 'hac'}_cb_${callback.refId}`,
      createdBy: 'owner', createdAt: new Date().toISOString(), prompt: result };
    await store.updateSession(sourceId, { queuedTurns: [legacy] });
    await callback.publish(async (request, body, options) => {
      const read = await callback.read();
      assert.equal(read.jsonBody.status, 'completed');
      return enqueueSessionTurn(request, body, options);
    });
    const state = await store.getSession(sourceId);
    assert.deepEqual(state.queuedTurns, []);
    if (kind === 'chief') {
      assert.ok(state.chiefHandoffs[0].consumedAt);
      assert.equal((await store.getSession(chief.sessionId)).chiefHandoffCallbacks[callback.refId], undefined);
    } else {
      const run = await store.getSuperMasterRun(callback.refId);
      assert.equal(run.consumedInline, true);
      assert.ok(run.callbackMessageId);
    }
    assert.ok(events.some((event) => event.type === 'session.queue.updated' && event.payload.queuedTurns.length === 0));
    await store.updateSession(sourceId, { queueActiveTurns: {} });
    await drainSessionQueue(store, sourceId);
    assert.equal(events.filter((event) => event.type === 'turn.start').length, 0);
    assert.equal((await store.listMessages(sourceId)).length, 1);
  });

  test(`${kind} readback removes a stored internal wake before it can start`, async (t) => {
    const { store, chief, events } = await fixture(t);
    await store.updateSession(sourceId, { queueActiveTurns: { t_busy: { hostId: 'host-a' } } });
    const callback = await receipt(store, chief, kind);
    await callback.publish();
    const waiting = await store.getSession(sourceId);
    assert.equal(waiting.queuedTurns[0].internalCallback.refId, callback.refId);
    const snapshot = await handleSessionQueue({ ...queueRequest({}), method: 'GET' });
    assert.deepEqual(snapshot.jsonBody.queuedTurns, []);
    assert.equal((await callback.read()).jsonBody.status, 'completed');
    const read = await store.getSession(sourceId);
    assert.deepEqual(read.queuedTurns, []);
    assert.equal(read.queueVersion, waiting.queueVersion + 1);
    await store.updateSession(sourceId, { queueActiveTurns: {} });
    await drainSessionQueue(store, sourceId);
    assert.equal(events.filter((event) => event.type === 'turn.start').length, 0);
  });

  test(`${kind} wake becomes obsolete after a newer human turn, even in the same millisecond`, async (t) => {
    const { store, chief, events } = await fixture(t);
    await store.updateSession(sourceId, { queueActiveTurns: { t_busy: { hostId: 'host-a' } } });
    const callback = await receipt(store, chief, kind);
    await callback.publish();
    const [waiting] = (await store.getSession(sourceId)).queuedTurns;
    await store.appendMessage(sourceId, { role: 'user', content: 'New topic', createdAt: waiting.createdAt });
    await store.updateSession(sourceId, { queueActiveTurns: {} });
    await drainSessionQueue(store, sourceId);
    assert.deepEqual((await store.getSession(sourceId)).queuedTurns, []);
    assert.deepEqual((await store.listMessages(sourceId)).map((message) => message.role), ['assistant', 'user']);
    assert.equal(events.filter((event) => event.type === 'turn.start').length, 0);
  });

  test(`${kind} only publishes a card to a device-bound voice session`, async (t) => {
    const { store, chief, events } = await fixture(t);
    await store.saveDeviceRegistry(undefined, {
      devices: { voice: { kind: 'stackchan', activeSession: { sessionId: sourceId } } },
    });
    const callback = await receipt(store, chief, kind);
    await callback.publish();
    assert.deepEqual((await store.listMessages(sourceId)).map((message) => message.role), ['assistant']);
    assert.equal(events.filter((event) => event.type === 'turn.start').length, 0);
    if (kind === 'host') assert.equal((await store.getSuperMasterRun(callback.refId)).callbackWakeStatus, 'skipped_voice_session');
  });
}

test('terminal host readback during preparation prevents transport of the reserved wake', async (t) => {
  const { store, chief, events } = await fixture(t);
  const callback = await receipt(store, chief, 'host');
  const save = store.putQueueOutbox.bind(store);
  let readDuringPreparation = false;
  t.mock.method(store, 'putQueueOutbox', async (...args) => {
    if (!readDuringPreparation) {
      readDuringPreparation = true;
      assert.ok((await store.getSession(sourceId)).queueDispatch);
      assert.equal((await callback.read()).jsonBody.status, 'completed');
    }
    return save(...args);
  });
  await callback.publish();
  assert.ok(readDuringPreparation);
  const source = await store.getSession(sourceId);
  assert.equal(source.queueDispatch, null);
  assert.deepEqual(source.queuedTurns, []);
  assert.equal(events.filter((event) => event.type === 'turn.start').length, 0);
  assert.deepEqual((await store.listMessages(sourceId)).filter((message) => !message.hidden).map((message) => message.role), ['assistant']);
});

test('newer human input supersedes legacy wakes but HTTP cannot create a hidden wake', async (t) => {
  const { store, events } = await fixture(t);
  const old = '2026-01-01T00:00:00.000Z';
  await store.updateSession(sourceId, {
    queuedTurns: ['chh_cb_t_old', 'hac_cb_ha_old'].map((clientItemId, i) => ({
      id: `q_old_${i}`, clientItemId, createdAt: old, prompt: result, createdBy: 'owner',
    })),
  });
  await store.appendMessage(sourceId, { role: 'user', content: 'A new human topic' });
  const reserved = await handleSessionQueue(queueRequest({ clientItemId: 'chh_cb_forged', prompt: 'Fake wake' }));
  assert.equal(reserved.status, 400);
  const response = await handleSessionQueue(queueRequest({
    prompt: 'Keep this public', clientItemId: 'human',
    hidden: true, internalCallback: { kind: 'chief', refId: 'forged' }, callbackMeta: { refId: 'forged' },
  }));
  assert.equal(response.status, 201);
  const messages = await store.listMessages(sourceId);
  assert.deepEqual(messages.map((message) => message.content), ['A new human topic', 'Keep this public']);
  assert.ok(!messages[1].hidden);
  assert.equal(messages[1].callbackMeta, undefined);
  assert.deepEqual(events.filter((event) => event.type === 'turn.start').map((event) => event.payload.prompt), ['Keep this public']);
});

test('queue promotion keeps enqueue time separate and advances both seq and createdAt', async (t) => {
  const { store } = await fixture(t);
  const old = '2026-01-01T00:00:00.000Z';
  await store.updateSession(sourceId, {
    queuedTurns: [{ id: 'q_human', clientItemId: 'human', createdAt: old, prompt: 'Waiting', createdBy: 'owner' }],
  });
  const preceding = await store.appendMessage(sourceId, {
    role: 'assistant', content: 'Previous turn', createdAt: new Date(Date.now() + 10_000).toISOString(),
  });
  await drainSessionQueue(store, sourceId);
  const message = await store.getMessage(sourceId, 'm_t_q_human');
  assert.equal(message.enqueuedAt, old);
  assert.ok(message.seq > preceding.seq);
  assert.ok(message.createdAt > preceding.createdAt);
});
