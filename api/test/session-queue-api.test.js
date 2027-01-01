'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { signSessionToken } = require('../src/lib/auth');
const { handleSessionQueue, recoverHostQueues, drainSessionQueue } = require('../src/functions/sessionQueue');
const { handleSubmitTurn, submitTurnForMember, dispatchTurnStartReliably, handlePostMessage, handleAppendMessage, handleListMessages, handleStopSession, handleUpdateSession } = require('../src/functions/sessions');
const { handleCreateWorkOrder, handleAppendWorkOrder, promoteQueuedBlockedWorkOrder, handleGetWorkOrder, handleGetWorkOrderFollowup, handleUpsertWorkOrderFollowup,
  reconcileAllExpiredRoomBatches } = require('../src/functions/sessions');
const { handleSuperMasterAsk } = require('../src/functions/superMaster');
const { createQueueService } = require('../src/lib/sessionQueue');
const { PREMERGE_REQUIRED_CHECKS } = require('../src/lib/githubIssueEvidence');
const { computeDispatchKey } = require('../src/lib/workOrders');
const { readPostDeployCanary } = require('../src/lib/postDeployCanary');
const { handleAckPendingTurn, handleListPendingTurns, handleHostHeartbeat } = require('../src/functions/hosts');
const { registerWorkOrderFollowup, markFollowupWakePending, wakeWorkOrderFollowup } = require('../src/lib/workOrderFollowup');
const { LEAD_TRIAGE_INCOMPLETE, handbackIncompleteLeadTriage, isLeadTriageHandbackRetryDue } = require('../src/lib/leadTriage');
Module._load = originalLoad;

function request({ method = 'POST', member = 'owner', itemId = '', body = {}, host = '' } = {}) {
  const headers = host
    ? { 'x-hub-host-id': host, 'x-hub-host-token': 'host-dev-token' }
    : member ? { cookie: `hub_session=${signSessionToken(member)}` } : {};
  return { method, headers, params: { sessionId: 's', itemId }, json: async () => body };
}

async function fixture(t, adapterType = 'dsh') {
  const before = { ...process.env };
  process.env.HUB_ALLOW_DEV_DEFAULTS = '1';
  process.env.HUB_SESSION_SECRET = 'queue-test-session-secret-1234567';
  delete process.env.HUB_MEMBERS_JSON;
  delete process.env.HUB_HOST_TOKENS_JSON;
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://queue-test.webpubsub.azure.com;AccessKey=test-only;Version=1.0;';
  const events = [];
  const destinations = new Map();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const event = JSON.parse(init.body);
    events.push(event);
    destinations.set(event, new URL(url).pathname);
    return { ok: true, status: 202 };
  });
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
    resetStoreForTest(null);
  });
  const store = new MemoryStore();
  resetStoreForTest(store);
  await store.upsertHost({ hostId: 'home-pc', adapterType, lastSeen: new Date().toISOString() });
  await store.createSession({ sessionId: 's', memberId: 'owner', hostId: 'home-pc', agentType: adapterType === 'dsh' ? 'dsh' : 'copilot' });
  return { store, events, destinations };
}

test('queued direct chat resolves the current saved model at dispatch but keeps a one-turn override', async (t) => {
  const { store, events } = await fixture(t);
  const pin = (expectedRevision, value) => handleUpdateSession(request({
    method: 'PATCH', body: { chatPreferences: { model: { expectedRevision, value } } },
  }));
  assert.equal((await pin(0, { mode: 'pinned', id: 'Provider/old' })).status, 200);
  const first = await handleSubmitTurn(request({ body: { prompt: 'First' } }));
  assert.equal(first.status, 202);
  for (const [i, model] of [undefined, 'Provider/once', undefined].entries()) {
    assert.equal((await handleSessionQueue(request({ body: { prompt: `Queued ${i}`, clientItemId: `queued-${i}`, model } }))).status, 201);
  }
  assert.equal((await pin(1, { mode: 'pinned', id: 'Provider/new' })).status, 200);
  let turnId = first.jsonBody.turnId;
  for (const [i, expected] of ['Provider/new', 'Provider/once', undefined].entries()) {
    if (i === 2) assert.equal((await pin(2, { mode: 'automatic' })).status, 200);
    assert.equal((await handleAppendMessage(request({ host: 'home-pc', body: { turnId, content: 'Done' } }))).status, 201);
    await drainSessionQueue(store, 's');
    const next = events.filter((event) => event.type === 'turn.start').at(-1);
    assert.notEqual(next.turnId, turnId);
    assert.equal(next.payload.model, expected);
    assert.equal(next.payload.useHostDefaultModel, i === 2 ? true : undefined);
    turnId = next.turnId;
  }
});

test('durable background dispatch skips PubSub only after its dispatch and transport guards pass', async (t) => {
  const { store, events } = await fixture(t);
  const cases = [
    { workOrderId: 'wo_background' },
    { sessionRole: 'super_master_verifier' },
    { sessionRole: 'super_master_lead_triage' },
    { watchBatchReport: true },
    { scopedFollowupRunner: true },
    { quietPolicy: { hidden: true } },
    {},
  ];
  for (const [i, payload] of cases.entries()) {
    const turnId = Object.keys(payload).length ? `t_background_${i}` : 't_followup_background';
    const guards = [];
    const result = await dispatchTurnStartReliably(store, 'home-pc', {
      type: 'turn.start', sessionId: 's', hostId: 'home-pc', turnId, payload,
    }, {
      authorizeDispatch: () => { guards.push('dispatch'); return true; },
      beforeSend: () => { guards.push('before'); return true; },
      authorizeTransport: async () => {
        assert.ok(await store.getPendingTurn('home-pc', turnId));
        guards.push('transport');
        return true;
      },
    });

    assert.deepEqual(result, { sent: true, transport: 'http_pending_queue' });
    assert.deepEqual(guards.slice(-3), ['dispatch', 'before', 'transport']);
  }
  assert.deepEqual(events, []);

  const envelope = { type: 'turn.start', sessionId: 's', hostId: 'home-pc', turnId: 't_veto',
    payload: { quietPolicy: { hidden: true } } };
  assert.deepEqual(await dispatchTurnStartReliably(store, 'home-pc', envelope, {
    authorizeTransport: () => false,
  }), { sent: false, reason: 'already_delivered' });
  assert.deepEqual(events, []);
  await dispatchTurnStartReliably(store, 'home-pc', { ...envelope, turnId: 't_foreground',
    payload: { ...envelope.payload, foregroundInteractive: true } });
  assert.equal(events.at(-1)?.type, 'turn.start');

  t.mock.method(store, 'enqueuePendingTurn', async () => null);
  await dispatchTurnStartReliably(store, 'home-pc', { ...envelope, turnId: 't_no_pending' });
  assert.equal(events.at(-1)?.turnId, 't_no_pending');
  assert.equal(events.at(-1)?.type, 'turn.start');
});

async function seedCallback(store, kind) {
  await store.updateSession('s', { isSuperMaster: true, sessionRole: 'super_master' });
  const triage = kind === 'triage';
  await store.createWorkOrder('s', {
    roomId: 's', workOrderId: 'wo_callback', ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: 's', status: 'completed',
    targetHostIds: ['home-pc'],
    verificationStatus: triage ? LEAD_TRIAGE_INCOMPLETE : 'verified',
    ...(triage ? { triageAttempts: 1, triageParentHandbackLeaseUntil: 0 } : { verificationRunId: 'vr_callback' }),
  });
  if (!triage) {
    await registerWorkOrderFollowup(store, 's', 'wo_callback', {
      precondition: { kind: 'verified' }, nextGoal: 'Report completion',
      ownerMemberId: 'owner', ownerSuperMasterSessionId: 's',
    });
    const marked = await markFollowupWakePending(store, 's', 'wo_callback', { trigger: 'verified', eventKey: 'callback' });
    assert.equal(marked.triggered, true);
  }
  const dispatch = async (nowMs) => {
    const opts = {
      store, nowMs, order: await store.getWorkOrder('s', 'wo_callback'), dispatch: dispatchTurnStartReliably,
      authorizeRunner: async () => true,
      buildRunnerContext: async () => ({ member: { memberId: 'owner' }, policy: { localEditPolicy: 'orchestrate_only' } }),
    };
    const order = triage ? await handbackIncompleteLeadTriage(opts) : await wakeWorkOrderFollowup(opts);
    return triage ? order.triageParentTurnId : order.followupHook.wakeTurnId;
  };
  const turnId = await dispatch();
  assert.ok(await store.getPendingTurn('home-pc', turnId));
  return { turnId, dispatch };
}

for (const kind of ['followup', 'triage']) {
  test(`an unpolled ${kind} yields to human input and is retried once after the human turn`, async (t) => {
    const { store, events } = await fixture(t, kind === 'triage' ? 'copilot-cli' : 'dsh');
    const { turnId, dispatch } = await seedCallback(store, kind);
    const body = { prompt: 'Human first', ...(kind === 'followup' ? { clientItemId: 'human-first' } : {}) };
    const sent = await handleSubmitTurn(request({ body }));
    assert.equal(sent.status, 202, JSON.stringify(sent.jsonBody));
    assert.equal(await store.getPendingTurn('home-pc', turnId), null);
    const session = await store.getSession('s');
    assert.equal(session.queueActiveTurns[turnId], undefined);
    assert.equal(session.superMasterActiveTurns[turnId], undefined);
    const order = await store.getWorkOrder('s', 'wo_callback');
    if (kind === 'triage') {
      assert.equal(isLeadTriageHandbackRetryDue(order), true);
    } else {
      assert.equal(order.followupHook.status, 'wake_pending');
      assert.equal(order.followupHook.wakeAttempts, 0);
    }
    const user = (await store.listMessages('s', 20)).find((msg) => msg.role === 'user');
    assert.equal(user?.content, 'Human first');
    assert.equal(sent.jsonBody.turnId, user.turnId);
    assert.deepEqual(sent.jsonBody.message, user);
    assert.equal(sent.jsonBody.realtimeDispatched, true);
    assert.equal(sent.jsonBody.queued, undefined);
    assert.equal(sent.jsonBody.queueVersion, undefined);
    assert.equal(events.find((event) => event.type === 'turn.start')?.turnId, user.turnId);
    if (body.clientItemId) {
      const retriedSend = await handleSubmitTurn(request({ body }));
      assert.equal(retriedSend.status, 202);
      assert.deepEqual(retriedSend.jsonBody, { turnId: user.turnId, message: user, realtimeDispatched: false });
      assert.equal(events.filter((event) => event.type === 'turn.start').length, 1);
    }
    const now = Date.now();
    const settled = await handleAppendMessage(request({ host: 'home-pc', body: {
      messageId: 'human-final', turnId: user.turnId, role: 'assistant', content: 'Human done', runnerEpoch: 1,
    } }));
    assert.equal(settled.status < 300, true, JSON.stringify(settled.jsonBody));
    const completedAt = Date.parse((await store.getSession('s')).lastHumanActivityAt);
    assert.ok(completedAt >= now);
    assert.equal(Boolean(await dispatch(completedAt + 44999)), false);
    assert.equal(await dispatch(completedAt + 45000), turnId);
    assert.ok(await store.getPendingTurn('home-pc', turnId));
    const retried = await store.getWorkOrder('s', 'wo_callback');
    assert.equal(kind === 'triage' ? retried.triageParentHandbackAttempt : retried.followupHook.wakeAttempts, 1);
  });
}

test('when send drains an older FIFO item it returns the new input in the updated queue snapshot', async (t) => {
  const { store, events } = await fixture(t);
  await seedCallback(store, 'followup');
  await store.updateSession('s', { queuePaused: { turnId: 'paused-turn' } });
  const older = await handleSubmitTurn(request({ body: {
    prompt: 'Older input', deliveryMode: 'queue', clientItemId: 'older-input',
  } }));
  assert.equal(older.status, 202);
  assert.equal(older.jsonBody.queued, true);
  await store.updateSession('s', { queuePaused: null });

  const sent = await handleSubmitTurn(request({ body: { prompt: 'New input', clientItemId: 'new-input' } }));
  assert.equal(sent.status, 202);
  assert.equal(sent.jsonBody.queued, true);
  assert.deepEqual(sent.jsonBody.queuedTurns.map((item) => item.prompt), ['New input']);
  assert.equal(sent.jsonBody.queueVersion, (await store.getSession('s')).queueVersion);
  assert.equal(sent.jsonBody.turnId, undefined);
  assert.equal(events.find((event) => event.type === 'turn.start')?.turnId, `t_${older.jsonBody.queuedTurns[0].id}`);
});

test('queue-item Steer returns the matching normal dispatch receipt if no native parent can be steered', async (t) => {
  const { store } = await fixture(t);
  await seedCallback(store, 'followup');
  await store.updateSession('s', { queuePaused: { turnId: 'paused-turn' } });
  const added = await handleSessionQueue(request({ body: { prompt: 'Send from queue', clientItemId: 'queued-steer' } }));
  const [item] = added.jsonBody.queuedTurns;
  await store.updateSession('s', { queuePaused: null });

  const sent = await handleSessionQueue(request({ itemId: item.id }), { operation: 'STEER' });
  assert.equal(sent.status, 202);
  assert.equal(sent.jsonBody.queued, false);
  assert.deepEqual(sent.jsonBody.queuedTurns, []);
  assert.equal(sent.jsonBody.turnId, `t_${item.id}`);
  assert.equal(sent.jsonBody.message?.content, 'Send from queue');
  assert.equal(sent.jsonBody.realtimeDispatched, true);
});

test('a polled callback gets its reply sequence before newly submitted human input even before ACK', async (t) => {
  const { store } = await fixture(t, 'copilot-cli');
  const { turnId } = await seedCallback(store, 'followup');
  const poll = await handleListPendingTurns(request({ host: 'home-pc' }));
  assert.deepEqual(poll.jsonBody.pendingTurns.map((pending) => pending.turnId), [turnId]);
  const sent = await handleSubmitTurn(request({ body: { prompt: 'Human input', clientItemId: 'same-request' } }));
  assert.equal(sent.status, 202, JSON.stringify(sent.jsonBody));
  assert.equal(sent.jsonBody.queued, true);
  assert.equal(sent.jsonBody.queuedTurns[0].prompt, 'Human input');
  assert.equal((await store.listMessages('s', 20)).some((row) => row.role === 'user'), false);
  assert.ok(await store.getPendingTurn('home-pc', turnId), 'pre-ACK poll exposure prevents withdrawal');
  const duplicate = await handleSubmitTurn(request({ body: { prompt: 'Human input', clientItemId: 'same-request' } }));
  assert.equal(duplicate.jsonBody.queuedTurns.length, 1);
  const settled = await handleAppendMessage(request({ host: 'home-pc', body: {
    messageId: 'callback-final', role: 'assistant', turnId, content: 'Callback result', runnerEpoch: 1,
  } }));
  assert.equal(settled.status < 300, true, JSON.stringify(settled.jsonBody));
  const reply = await store.getMessage('s', 'callback-final');
  const user = (await store.listMessages('s', 20)).find((row) => row.role === 'user');
  assert.ok(user?.seq > reply.seq, 'queue drain saves the user input after the callback reply');
});

test('a heartbeat finishes an interrupted background withdrawal without exposing the old pending turn', async (t) => {
  const { store } = await fixture(t);
  const { turnId } = await seedCallback(store, 'followup');
  const mutate = store.mutateWorkOrder.bind(store);
  let interrupted = false;
  t.mock.method(store, 'mutateWorkOrder', async (...args) => {
    if (!interrupted && (await store.getSession('s')).deferredBackgroundWake) {
      interrupted = true;
      throw new Error('test interruption');
    }
    return mutate(...args);
  });
  const sent = await handleSubmitTurn(request({ body: { prompt: 'Human first' } }));
  assert.equal(sent.status, 202);
  assert.ok(interrupted && (await store.getSession('s')).deferredBackgroundWake);
  const poll = await handleListPendingTurns(request({ host: 'home-pc' }));
  assert.equal(poll.jsonBody.pendingTurns.some((pending) => pending.turnId === turnId), false);
  await recoverHostQueues(store, 'home-pc');
  assert.equal((await store.getSession('s')).deferredBackgroundWake, null);
  assert.equal(await store.getPendingTurn('home-pc', turnId), null);
  const order = await store.getWorkOrder('s', 'wo_callback');
  assert.equal(order.followupHook.status, 'wake_pending');
  assert.equal(order.followupHook.wakeAttempts, 0);
});

test('large foreground starts wake capable hosts by user and keep the original HTTP envelope', async (t) => {
  const { store, events, destinations } = await fixture(t);
  const prompt = '\u6d4b'.repeat(650);
  const send = (turnId, payload) => dispatchTurnStartReliably(store, 'home-pc', {
    type: 'turn.start', sessionId: 's', hostId: 'home-pc', turnId,
    payload: { foregroundInteractive: true, member: { memberId: 'owner' }, ...payload },
  });
  await send('t_legacy', { prompt });
  assert.equal(events.at(-1)?.type, 'turn.start');
  assert.equal(events.at(-1)?.payload?.prompt, prompt);

  const heartbeat = await handleHostHeartbeat(request({ host: 'home-pc', body: {
    adapterType: 'dsh', capabilities: { pendingTurnWakeup: true },
  } }));
  assert.equal(heartbeat.status, 200);
  await send('t_small', { prompt: 'Hello' });
  assert.equal(events.at(-1)?.type, 'turn.start');
  await send('t_large', { prompt });
  const wake = events.at(-1);
  assert.deepEqual(wake, { type: 'turn.pending', hostId: 'home-pc', sessionId: 's', turnId: 't_large' });
  assert.ok(Buffer.byteLength(JSON.stringify(wake)) < 300);
  assert.match(destinations.get(wake), /\/users\/host%3Ahome-pc\/:send$/);
  const pending = await handleListPendingTurns(request({ host: 'home-pc' }));
  assert.equal(pending.jsonBody.pendingTurns.find((item) => item.turnId === wake.turnId)?.envelope.payload.prompt, prompt);
  await send('t_steer', { prompt, deliveryMode: 'steer' });
  assert.equal(events.at(-1)?.type, 'turn.start', 'steer must reach the draining session owner directly');
});

test('message list forwards only a valid native history revision while leaving history sync enabled', async (t) => {
  const { store, events } = await fixture(t);
  await store.updateSession('s', { dshSessionId: 'local-session' });
  const revision = 'a'.repeat(64);
  for (const hint of [revision, 'invalid']) {
    const response = await handleListMessages({ ...request(), url: `http://localhost/messages?knownHistoryRevision=${hint}` });
    assert.equal(response.status, 200);
    assert.equal(response.jsonBody.syncRequested, true);
    assert.deepEqual(events.at(-1)?.payload, {
      dshSessionId: 'local-session', ...(hint === revision ? { knownHistoryRevision: revision } : {}),
    });
  }
});

test('message list syncMode=live dispatches liveOnly session.sync for cloud sessions but keeps full sync for relayOnly', async (t) => {
  const { store, events } = await fixture(t);
  await store.updateSession('s', { dshSessionId: 'local-session' });
  const revision = 'b'.repeat(64);

  const liveRes = await handleListMessages({
    ...request(),
    url: `http://localhost/messages?limit=60&syncMode=live&knownHistoryRevision=${revision}`,
  });
  assert.equal(liveRes.status, 200);
  assert.equal(liveRes.jsonBody.syncRequested, false);
  assert.equal(liveRes.jsonBody.liveSyncRequested, true);
  assert.equal(events.at(-1)?.type, 'session.sync');
  assert.deepEqual(events.at(-1)?.payload, {
    dshSessionId: 'local-session',
    liveOnly: true,
  });

  await store.updateSession('s', { relayOnly: true });
  const relayRes = await handleListMessages({
    ...request(),
    url: `http://localhost/messages?limit=60&syncMode=live&knownHistoryRevision=${revision}`,
  });
  assert.equal(relayRes.status, 200);
  assert.equal(relayRes.jsonBody.syncRequested, true);
  assert.equal(relayRes.jsonBody.relayOnly, true);
  assert.equal(events.at(-1)?.type, 'session.sync');
  assert.deepEqual(events.at(-1)?.payload, {
    dshSessionId: 'local-session',
    relayOnly: true,
    knownHistoryRevision: revision,
  });
});

test('web/app.js active-turn timers send syncMode=live for streaming cloud sessions and preserve relayOnly/idle polls', async () => {
  const vm = require('node:vm');
  const appSource = fs.readFileSync(path.resolve(__dirname, '../../web/app.js'), 'utf8');
  const extractFn = (name) => {
    const start = appSource.search(new RegExp(`  (?:async )?function ${name}\\(`));
    const rest = appSource.slice(start + 1);
    const end = rest.search(/\n  }\r?\n/) + 4;
    assert.ok(start >= 0 && end > 3, `expected ${name} in web/app.js`);
    return appSource.slice(start, start + 1 + end);
  };
  const urls = [];
  const revision = 'c'.repeat(64);
  const intervals = [];
  const state = {
    member: { role: 'owner' },
    activeSessionId: 's-cloud',
    wsConnected: false,
    streamingTurnId: 't-live',
    pendingReplyPollUntil: 0,
    loadMessagesSeq: 0,
    activeTurnReconcileTimer: null,
    fallbackPollTimer: null,
    syncingSessionState: false,
    loadingSession: false,
    messages: [{ messageId: 'm1', role: 'user', content: 'hi' }],
    messagePaging: { viewingOlder: false, hasMore: false, hasNewer: false, nativeHistoryRevision: revision },
    sessions: [
      { sessionId: 's-cloud', hostId: 'h1', relayOnly: false },
      { sessionId: 's-relay', hostId: 'h1', relayOnly: true },
    ],
    sessionStreams: new Map(),
    roomStreams: new Map(),
    provisionalFinals: new Map(),
    pendingStreamDeltas: new Map(),
  };
  const ctx = vm.createContext({
    state,
    document: { visibilityState: 'visible' },
    Date,
    encodeURIComponent,
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    getActiveSession: () => state.sessions.find((s) => s.sessionId === state.activeSessionId),
    countLiveRoomStreams: () => 0,
    isRoomSessionBusyOnServer: () => false,
    refreshQueue: async () => {},
    computeMessagesRenderSignature: () => 'sig',
    getHostInfo: () => null,
    getActiveCapabilities: (_host, session) => ({ relayOnly: Boolean(session?.relayOnly) }),
    api: async (url) => {
      urls.push(url);
      // Throw sentinel after capturing the request URL to isolate URL-building behavior cleanly.
      throw new Error('CAPTURED_URL');
    },
  });
  vm.runInContext(
    `${extractFn('loadMessages')}\n${extractFn('ensureActiveTurnReconcile')}\n${extractFn('startFallbackPolling')}\n`
    + 'globalThis.testExports = { loadMessages, ensureActiveTurnReconcile, startFallbackPolling };',
    ctx,
  );
  const { loadMessages, ensureActiveTurnReconcile, startFallbackPolling } = ctx.testExports;
  const callLoad = async (sid, opts) => {
    try { await loadMessages(sid, opts); } catch (err) { if (err.message !== 'CAPTURED_URL') throw err; }
  };

  // 1) Active-turn reconcile timer (12s) -> liveOnly=true -> syncMode=live on streaming cloud session.
  ensureActiveTurnReconcile();
  assert.equal(intervals[0].ms, 12000);
  intervals[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(urls.at(-1), '/api/sessions/s-cloud/messages?limit=60&syncMode=live');

  // 2) Fallback poll timer (2.5s) -> liveOnly=true -> syncMode=live when streaming, full knownHistoryRevision when idle.
  startFallbackPolling();
  assert.equal(intervals[1].ms, 2500);
  intervals[1].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(urls.at(-1), '/api/sessions/s-cloud/messages?limit=60&syncMode=live');

  state.streamingTurnId = null;
  intervals[1].fn(); // pollTick=2 (even) while !wsConnected triggers idle refresh
  await new Promise((r) => setImmediate(r));
  assert.equal(urls.at(-1), `/api/sessions/s-cloud/messages?limit=60&knownHistoryRevision=${revision}`);

  // 3) Streaming relayOnly session must never send syncMode=live.
  state.activeSessionId = 's-relay';
  state.streamingTurnId = 't-relay';
  await callLoad('s-relay', { isPoll: true, liveOnly: true });
  assert.equal(urls.at(-1), `/api/sessions/s-relay/messages?limit=60&knownHistoryRevision=${revision}`);

  // 4) Direct non-liveOnly poll preserves legacy URL contract for existing browser fixtures.
  state.activeSessionId = 's-cloud';
  state.streamingTurnId = 't-live';
  state.messagePaging.nativeHistoryRevision = '';
  await callLoad('s-cloud', { isPoll: true });
  assert.equal(urls.at(-1), '/api/sessions/s-cloud/messages?limit=60');
});

test('queue endpoints enforce authentication, session ACL, host rejection and malformed bodies', async (t) => {
  const { store } = await fixture(t);
  assert.equal((await handleSessionQueue(request({ member: '' }))).status, 401);
  assert.equal((await handleSessionQueue(request({ host: 'home-pc' }))).status, 401);
  await store.updateSession('s', { hostId: 'work-pc' });
  for (const method of ['GET', 'POST', 'PATCH', 'DELETE', 'STEER']) {
    assert.equal((await handleSessionQueue(request({ member: 'wife', method }), { operation: method })).status, 403);
  }
  assert.equal((await handleSessionQueue(request({ body: [] }))).status, 400);
  assert.equal((await handleSessionQueue(request({ body: { prompt: 'a' } }))).status, 400);
});

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType}: only human Super Master send and queue envelopes carry the interactive budget`, async (t) => {
    const { store, events, destinations } = await fixture(t, adapterType);
    const starts = () => events.filter((event) => event.type === 'turn.start');
    const send = (body) => handleSubmitTurn(request({ body }));
    const finish = (event) => handleAppendMessage(request({ host: 'home-pc', body: { turnId: event.turnId, content: 'Done' } }));
    assert.equal((await send({ prompt: 'Ordinary', turnProfile: 'super_master_interactive', superMasterNativeAutopilot: true })).status, 202);
    assert.equal(starts().at(-1).payload.turnProfile, undefined);
    assert.equal(starts().at(-1).payload.superMasterNativeAutopilot, undefined);
    assert.equal(starts().at(-1).payload.foregroundInteractive, true);
    assert.match(destinations.get(starts().at(-1)), /\/users\/host%3Ahome-pc\/:send$/);
    assert.equal((await finish(starts().at(-1))).status, 201);

    await store.updateSession('s', { isSuperMaster: true, sessionRole: 'super_master' });
    const executionMode = adapterType === 'dsh' ? 'autopilot' : 'hitl';
    assert.equal((await send({ prompt: 'A', turnProfile: 'untrusted', executionMode })).status, 202);
    const a = starts().at(-1);
    assert.equal(a.payload.turnProfile, 'super_master_interactive');
    assert.equal(a.payload.superMasterNativeAutopilot, adapterType === 'dsh' ? true : undefined);
    assert.equal(a.payload.executionMode, 'readonly');
    assert.equal(a.payload.autoApprove, false);
    assert.equal((await handleSessionQueue(request({ body: { prompt: 'B', clientItemId: 'b', executionMode: 'hitl',
      superMasterNativeAutopilot: true } }))).status, 201);
    const pressure = events.find((event) => event.type === 'turn.queue_pressure');
    assert.equal(pressure?.turnId, a.turnId);
    assert.equal(pressure.hostId, 'home-pc');
    assert.match(destinations.get(pressure), /\/users\/host%3Ahome-pc\/:send$/);
    assert.deepEqual(Object.keys(pressure.payload).sort(), ['queueVersion', 'queuedTurns']);
    assert.equal(pressure.payload.queuedTurns, 1);
    const steerInput = {
      prompt: 'C', clientItemId: 'c', deliveryMode: 'steer', executionMode: 'autopilot', reasoningEffort: 'high',
      replyToMessageId: 'quoted', replyTo: { messageId: 'ignored', senderName: 'Alex', snippet: '**Steer quote**' },
    };
    await send(steerInput); // The write committed, but the client did not see its response.
    const steer = await send(steerInput);
    assert.equal(steer.status, 202);
    assert.equal(steer.jsonBody.queued, true);
    const session = await store.getSession('s');
    assert.deepEqual(session.queuedTurns.map((item) => item.prompt), ['B', 'C']);
    assert.deepEqual(session.queuedTurns[1].replyTo, { messageId: 'quoted', senderName: 'Alex', excerpt: 'Steer quote' });
    assert.deepEqual(Object.keys(session.queueActiveTurns), [a.turnId]);
    const queuedSteer = await handleSessionQueue(request({ itemId: session.queuedTurns[1].id }), { operation: 'STEER' });
    assert.equal(queuedSteer.status, 202);
    assert.deepEqual(queuedSteer.jsonBody.queuedTurns.map((item) => item.prompt), ['B', 'C']);
    assert.equal(starts().length, 2);

    await store.upsertHost({
      hostId: 'researcher', adapterType, lastSeen: new Date().toISOString(),
      workspaceTree: [{ workspaceId: 'fixture', path: '/tmp/wah-research-fixture', git: { repo: 'sample/research' } }],
    });
    const handedOff = await handleCreateWorkOrder(request({ host: 'home-pc', body: {
      targetHostId: 'researcher', projectRepo: 'sample/research', taskType: 'research', executionMode: 'readonly',
      prompt: 'Investigate the synthetic fixture', sourceMessageId: a.payload.sourceMessageId, superMasterSessionId: 's',
      followup: { precondition: { kind: 'terminal' }, nextGoal: 'Report the evidence' },
    } }));
    assert.equal(handedOff.status, 201, JSON.stringify(handedOff.jsonBody));
    const orderId = handedOff.jsonBody.workOrder.workOrderId;
    const readback = await handleGetWorkOrderFollowup({
      ...request(), params: { sessionId: 's', workOrderId: orderId },
    });
    assert.equal(readback.jsonBody.receipt.persisted, true);
    const [{ envelope: workerStart }] = await store.listPendingTurns('researcher');
    assert.equal(workerStart.hostId, 'researcher');
    assert.equal(workerStart.payload.turnProfile, undefined);
    assert.equal(workerStart.payload.superMasterNativeAutopilot, undefined);

    assert.equal((await finish(a)).status, 201);
    const b = starts().at(-1);
    await recoverHostQueues(store, 'home-pc', { idle: true });
    assert.equal(b.payload.turnProfile, 'super_master_interactive');
    assert.equal(b.payload.superMasterNativeAutopilot, undefined);
    assert.equal(b.payload.queuedAt, session.queuedTurns[0].createdAt);
    assert.equal(b.payload.queuePressure.queuedTurns, 1);
    assert.match(destinations.get(b), /\/users\/host%3Ahome-pc\/:send$/);
    assert.match(b.payload.prompt, /\n?B$/);
    assert.equal((await finish(b)).status, 201);
    const c = starts().at(-1);
    assert.equal(c.payload.turnProfile, 'super_master_interactive');
    assert.equal(c.payload.superMasterNativeAutopilot, true);
    assert.equal(c.payload.deliveryMode, 'normal');
    assert.equal(c.payload.reasoningEffort, 'high');
    assert.equal((await store.getSession('s')).queueActiveTurns[c.turnId].parentTurnIds, undefined);
    assert.match(c.payload.prompt, /\n?C$/);
    assert.equal((await finish(c)).status, 201);
    assert.equal(starts().length, 4);
    assert.equal(new Set([...starts(), workerStart].map((event) => event.turnId)).size, 5);
    assert.equal((await store.getWorkOrder('s', orderId)).status, 'running');

    const standalone = await send({ prompt: 'Standalone no-tools steer', deliveryMode: 'steer', executionMode: 'no_tools' });
    assert.equal(standalone.status, 202);
    assert.equal(standalone.jsonBody.turnId, starts().at(-1).turnId);
    assert.equal(standalone.jsonBody.message?.content, 'Standalone no-tools steer');
    assert.notEqual(standalone.jsonBody.queued, true);
    assert.equal(starts().at(-1).payload.turnProfile, 'super_master_interactive');
    assert.equal(starts().at(-1).payload.executionMode, 'no_tools');
    assert.equal(starts().at(-1).payload.superMasterNativeAutopilot, undefined);
    assert.equal((await finish(starts().at(-1))).status, 201);

    await store.updateSession('s', { archivedAt: new Date().toISOString() });
    const archived = await send({ prompt: 'Do not queue into history', deliveryMode: 'steer' });
    assert.equal(archived.status, 409);
    assert.equal(archived.jsonBody.code, 'SUPER_MASTER_ARCHIVED');
    assert.deepEqual((await store.getSession('s')).queuedTurns, []);
    await store.updateSession('s', { archivedAt: '' });

    for (const role of ['super_master_verifier', 'super_master_lead_triage']) {
      await store.updateSession('s', { sessionRole: role });
      assert.equal((await send({ prompt: 'Internal', turnProfile: 'super_master_interactive' })).status, 403);
    }
    assert.equal(starts().length, 5);
  });
}

test('Super Master native Steer targets the active Copilot turn without dispatching ordinary queued messages', async (t) => {
  const { store, events } = await fixture(t, 'copilot-cli');
  await store.updateSession('s', { isSuperMaster: true, sessionRole: 'super_master' });
  const send = (body) => handleSubmitTurn(request({ body }));
  const starts = () => events.filter((event) => event.type === 'turn.start');
  assert.equal((await send({ prompt: 'Parent', executionMode: 'autopilot' })).status, 202);
  const [parent] = starts();
  await send({ prompt: 'Wait in FIFO', deliveryMode: 'queue', clientItemId: 'ordinary' });
  const input = { prompt: 'Redirect', deliveryMode: 'steer', clientItemId: 'redirect', executionMode: 'autopilot' };
  assert.equal((await send(input)).status, 202);
  await send(input);
  const redirect = starts().at(-1);
  assert.equal(redirect.payload.deliveryMode, 'steer');
  assert.equal(redirect.payload.superMasterSteerParentTurnId, parent.turnId);
  assert.equal(redirect.payload.executionMode, 'readonly');
  assert.equal(redirect.payload.autoApprove, false);
  let session = await store.getSession('s');
  assert.deepEqual(session.queuedTurns.map((item) => item.prompt), ['Wait in FIFO']);
  assert.deepEqual(session.queueActiveTurns[redirect.turnId].parentTurnIds, [parent.turnId]);
  assert.equal(session.superMasterActiveTurns[redirect.turnId].steerParentTurnId, parent.turnId);
  assert.equal(starts().length, 2);
  const steered = await handleSessionQueue(request({ itemId: session.queuedTurns[0].id }), { operation: 'STEER' });
  assert.equal(steered.status, 202);
  const moved = starts().at(-1);
  assert.equal(moved.payload.superMasterSteerParentTurnId, parent.turnId);
  assert.equal(starts().length, 3);
  session = await store.getSession('s');
  assert.deepEqual(session.queuedTurns, []);
  await handleAppendMessage(request({ host: 'home-pc', body: {
    turnId: parent.turnId, content: 'Done', steeredTurnIds: [redirect.turnId, moved.turnId],
  } }));
  session = await store.getSession('s');
  assert.deepEqual(Object.keys(session.queueActiveTurns), []);
  assert.deepEqual(Object.keys(session.superMasterActiveTurns), []);
});

for (const mode of ['dispatch', 'reuse', 'registration rejection']) {
  test(`slow interactive investigation: ${mode}, FIFO, and durable wake only after terminal evidence`, async (t) => {
    const adapterType = mode === 'reuse' ? 'copilot-cli' : 'dsh';
    const { store, events, destinations } = await fixture(t, adapterType);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'home-pc': 'host-dev-token', researcher: 'fixture-worker-token' });
    const { WebAgentHubBridge } = await import('../../adapters/shared/bridge.mjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-slow-research-'));
    t.after(() => fs.rmSync(root, { force: true, recursive: true }));
    await store.updateSession('s', { isSuperMaster: true, sessionRole: 'super_master' });
    await store.saveSuperMasterPolicy('owner', { parallelVerification: false });
    await store.upsertHost({
      hostId: 'researcher', adapterType, lastSeen: new Date().toISOString(),
      workspaceTree: [{ workspaceId: 'fixture', path: root, git: { repo: 'sample/research' } }],
    });
    await store.upsertHost({
      hostId: 'incompatible', adapterType: 'copilot-cli', lastSeen: new Date().toISOString(),
      controlPlane: { sdkAvailable: false, readonlyCapable: false },
    });
    const starts = (host) => events.filter((event) => event.type === 'turn.start' && event.hostId === host);
    const send = (prompt) => handleSubmitTurn(request({ body: { prompt } }));
    const finish = (event, content) => {
      const req = request({ host: event.hostId, body: { turnId: event.turnId, role: 'assistant', durationMs: 42, content } });
      if (event.hostId === 'researcher') req.headers['x-hub-host-token'] = 'fixture-worker-token';
      return handleAppendMessage({ ...req, params: { sessionId: event.sessionId } });
    };
    const research = {
      targetHostId: 'researcher', projectRepo: 'sample/research', taskType: 'research', executionMode: 'readonly',
      prompt: 'Check the fixture', superMasterSessionId: 's',
    };
    const followup = { precondition: { kind: 'terminal' }, nextGoal: 'Report the evidence' };
    let orderId;
    if (mode !== 'dispatch') {
      assert.equal((await send('Prepare existing investigation')).status, 202);
      const preflight = starts('home-pc').at(-1);
      const result = await handleCreateWorkOrder(request({ host: 'home-pc', body: {
        ...research, sourceMessageId: preflight.payload.sourceMessageId,
      } }));
      assert.equal(result.status, 201);
      orderId = result.jsonBody.workOrder.workOrderId;
      assert.equal((await finish(preflight, 'The fixture is running')).status, 201);
    }

    const transportCalls = { probe: 0, dispatch: 0, register: 0 };
    const timeline = [];
    const probeFinished = Promise.withResolvers();
    const closeForeground = Promise.withResolvers();
    t.after(closeForeground.resolve);
    const bridge = new WebAgentHubBridge({
      adapterType, hostId: 'home-pc', hostToken: 'host-dev-token', hubUrl: 'https://hub.example',
      workspacesMap: { family: root, owner: root }, getToolchains: null,
      logger: { warn() {}, error: assert.fail },
      fetchImpl: async (url, init) => {
        const segments = new URL(url).pathname.split('/').filter(Boolean);
        const body = init.body ? JSON.parse(init.body) : {};
        const req = request({ host: 'home-pc', body });
        let response;
        if (segments.at(-1) === 'ask-bounded') {
          transportCalls.probe++;
          assert.equal(body.projectRepo, 'sample/research');
          response = await handleSuperMasterAsk(req, console, true);
        } else if (segments.at(-1) === 'work-orders') {
          transportCalls.dispatch++;
          response = await handleCreateWorkOrder(req);
          orderId = response.jsonBody.workOrder?.workOrderId;
        } else if (segments.at(-1) === 'followup') {
          transportCalls.register++;
          response = await handleUpsertWorkOrderFollowup({ ...req, params: { sessionId: 's', workOrderId: segments.at(-2) } });
        } else if (segments.at(-1) === 'messages') {
          response = await handleAppendMessage(req);
          if (response.status === 201) timeline.push(`finish ${response.jsonBody.message.content[0]}`);
        } else if (segments.at(-1) === 'ack') {
          response = await handleAckPendingTurn({ ...req, params: { turnId: segments.at(-2) } });
        } else {
          assert.fail(`Unexpected Hub request: ${segments.join('/')}`);
        }
        return { ok: response.status < 400, status: response.status, json: async () => response.jsonBody };
      },
      runner: {
        async runTurn({ prompt, hubTools, interactiveWrap }) {
          const label = prompt.at(-1);
          timeline.push(`start ${label}`);
          interactiveWrap.start();
          if (label !== 'A') return { text: `${label} complete` };
          const tool = (name) => hubTools.find((spec) => spec.name === name).execute;
          const probe = { targets: ['incompatible'], projectRepo: { repo: 'sample/research' }, question: 'Can the source logs be read?' };
          const unavailable = await tool('ask_agents')(probe);
          assert.match(unavailable, /readonly_unsupported/);
          await assert.rejects(tool('ask_agents')({
            ...probe, targets: ['', '!incompatible!', 'incompatible'],
            projectRepo: 'https://github.com/Sample/Research.git', question: 'Retry the same target',
          }), /confirmed unavailable/);
          probeFinished.resolve();
          await closeForeground.promise;
          if (mode === 'dispatch') {
            const [first, retry] = await Promise.all([
              tool('dispatch_task')({ ...research, followup }),
              tool('dispatch_task')({ ...research, title: '派单任务', prompt: `${research.prompt} `,
                targetHostId: `${research.targetHostId}!`, followup }),
            ]);
            assert.equal(first.ok, true);
            assert.equal(retry.deduplicated, true);
            assert.equal(retry.workOrder.workOrderId, first.workOrder.workOrderId);
          } else {
            const args = { workOrderId: orderId, action: 'register', ...followup };
            if (mode === 'registration rejection') args.precondition = { kind: 'pr_merged' };
            const result = await tool('manage_task_followup')(args);
            assert.equal(result.ok, mode !== 'registration rejection');
            if (result.ok) assert.equal(result.receipt.persisted, true);
            else assert.equal(result.httpStatus, 400);
          }
          return { text: 'A: source cannot run an isolated read; log contents remain unknown.' };
        },
      },
    });
    let turnError;
    bridge.publishToSession = (_sessionId, type, _turnId, payload) => {
      if (type === 'turn.error') turnError = payload.message;
    };
    t.after(() => bridge.stop());
    const deliver = (data) => bridge._handlePubSubMessage({
      type: 'message', from: destinations.get(data).includes('/users/') ? 'server' : 'group', data,
    });
    assert.equal((await send('A')).status, 202);
    const a = starts('home-pc').at(-1);
    const running = deliver(a);
    await Promise.race([
      probeFinished.promise,
      running.then(() => assert.fail(turnError || 'Probe did not reach the unavailable boundary')),
    ]);
    assert.equal((await handleSessionQueue(request({ body: { clientItemId: 'b', prompt: 'B' } }))).status, 201);
    assert.equal((await handleSessionQueue(request({ body: { clientItemId: 'c', prompt: 'C' } }))).status, 201);
    const pressure = events.filter((event) => event.type === 'turn.queue_pressure' && event.turnId === a.turnId);
    assert.deepEqual(pressure.map((event) => event.payload.queuedTurns), [1, 2]);
    for (const event of pressure) await deliver(event);
    t.mock.timers.tick(1000);
    closeForeground.resolve();
    await running;
    const b = starts('home-pc').at(-1);
    await deliver(b);
    const c = starts('home-pc').at(-1);
    await deliver(c);
    assert.deepEqual(timeline, ['start A', 'finish A', 'start B', 'finish B', 'start C', 'finish C'], turnError);
    assert.deepEqual(transportCalls, { probe: 1, dispatch: mode === 'dispatch' ? 2 : 0, register: mode === 'dispatch' ? 0 : 1 });
    assert.equal(starts('researcher').length, 0);
    const workerPending = await store.listPendingTurns('researcher');
    assert.equal(workerPending.length, 1);
    const inFlight = await store.getWorkOrder('s', orderId);
    assert.equal(inFlight.status, 'running');
    const messages = await store.listMessages('s', 50);
    const answer = messages.find((msg) => msg.role === 'assistant' && msg.turnId === a.turnId);
    assert.match(answer.content, /log contents remain unknown/);
    assert.equal(answer.reasoningMeta.probeCircuitBroken, true);
    assert.equal(answer.reasoningMeta.handoff, mode === 'registration rejection' ? 'none' : 'registered');
    if (mode === 'registration rejection') {
      assert.doesNotMatch(answer.content, /未确认持久交接回执/);
      assert.doesNotMatch(answer.content, /已登记/);
      assert.equal(Boolean(inFlight.followupHook?.followupId), false);
    } else {
      assert.ok(answer.content.includes(inFlight.followupHook.followupId));
      assert.equal(inFlight.followupHook.status, 'registered');
    }
    assert.equal(messages.find((msg) => msg.role === 'assistant' && msg.turnId === b.turnId).reasoningMeta.queueWaitMs, 1000);
    const [{ envelope: worker }] = workerPending;
    assert.equal((await finish(worker, 'Research completed with evidence')).status, 201);
    await reconcileAllExpiredRoomBatches(store);
    // Clear the in-flight verification turn on `s` so single-flight permits the terminal follow-up wake on the next sweep.
    await store.updateSession('s', { queueActiveTurns: {}, superMasterActiveTurns: {} });
    await reconcileAllExpiredRoomBatches(store);
    if (mode !== 'registration rejection') {
      assert.equal((await store.getWorkOrder('s', orderId)).followupHook.wakeAttempts, 0,
        'the completed foreground turns still protect the human cooldown');
    }
    t.mock.timers.tick(45000);
    await reconcileAllExpiredRoomBatches(store);
    const terminal = await store.getWorkOrder('s', orderId);
    assert.equal(terminal.status, 'completed');
    if (mode === 'registration rejection') {
      assert.equal(Boolean(terminal.followupHook?.wakeTurnId), false);
    } else {
      assert.equal(terminal.followupHook.wakeAttempts, 1, JSON.stringify({
        hook: terminal.followupHook, verificationStatus: terminal.verificationStatus,
      }));
      const wake = terminal.followupHook.wakeTurnId;
      assert.equal(starts('home-pc').filter((event) => event.turnId === wake).length, 0);
      assert.ok(await store.getPendingTurn('home-pc', wake));
    }
  });
}

test('createWorkOrder runs strict delegation policy before dedup, atomically blocks in-flight timeout replays, and releases failed reservations', async (t) => {
  const { store, events } = await fixture(t, 'dsh');
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'home-pc': 'host-dev-token', researcher: 'fixture-worker-token' });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-atomic-dedup-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  await store.updateSession('s', { isSuperMaster: true, sessionRole: 'super_master' });
  await store.saveSuperMasterPolicy('owner', {
    strictDelegation: true,
    requireAcceptanceCriteria: true,
    parallelVerification: false,
  });
  await store.upsertHost({
    hostId: 'researcher', adapterType: 'dsh', lastSeen: new Date().toISOString(),
    workspaceTree: [{ workspaceId: 'fixture', path: root, git: { repo: 'sample/research' } }],
  });
  assert.equal((await handleSubmitTurn(request({ body: { prompt: 'Authorize strict dispatch' } }))).status, 202);
  const humanStart = events.filter((event) => event.type === 'turn.start' && event.hostId === 'home-pc').at(-1);
  const sourceMessageId = humanStart.payload.sourceMessageId;

  // 1. In-flight HTTP timeout replay: pause Request 1 inside createSession (after atomic reservation, before createWorkOrder).
  const origCreateSession = store.createSession.bind(store);
  const inFlightEntered = Promise.withResolvers();
  const releaseInFlight = Promise.withResolvers();
  let interceptOnce = true;
  store.createSession = async (...args) => {
    if (interceptOnce) {
      interceptOnce = false;
      inFlightEntered.resolve();
      await releaseInFlight.promise;
    }
    return origCreateSession(...args);
  };
  const baseBody = {
    targetHostId: 'researcher',
    projectRepo: 'sample/research',
    taskType: 'implementation',
    executionMode: 'autopilot',
    prompt: 'Implement atomic dedup check',
    acceptanceCriteria: ['Verify single work order created'],
    superMasterSessionId: 's',
    sourceMessageId,
  };
  const req1Promise = handleCreateWorkOrder(request({ host: 'home-pc', body: baseBody }));
  await Promise.race([
    inFlightEntered.promise,
    req1Promise.then((res) => assert.fail(`req1 exited before createSession: ${JSON.stringify(res)}`)),
  ]);
  const req2 = await handleCreateWorkOrder(request({
    host: 'home-pc',
    body: { ...baseBody, title: '派单任务', prompt: `${baseBody.prompt} `, targetHostId: 'researcher!' },
  }));
  assert.equal(req2.status, 409);
  assert.equal(req2.jsonBody.code, 'WORK_ORDER_DISPATCH_IN_PROGRESS');

  releaseInFlight.resolve();
  const req1 = await req1Promise;
  assert.equal(req1.status, 201);
  const req3 = await handleCreateWorkOrder(request({
    host: 'home-pc',
    body: { ...baseBody, title: '派单任务', prompt: `${baseBody.prompt} `, targetHostId: 'researcher!' },
  }));
  assert.equal(req3.status, 200);
  assert.equal(req3.jsonBody.deduplicated, true);
  assert.equal(req3.jsonBody.workOrder.workOrderId, req1.jsonBody.workOrder.workOrderId);
  assert.equal((await store.listWorkOrders('s', 50)).length, 1);

  // 2. Strict delegation policy MUST run BEFORE deduplication early-return.
  const keyedBody = {
    ...baseBody,
    idempotencyKey: 'strict-policy-key-1',
    prompt: 'Keyed strict dispatch',
  };
  const keyed1 = await handleCreateWorkOrder(request({ host: 'home-pc', body: keyedBody }));
  assert.equal(keyed1.status, 201);
  const keyedViolation = await handleCreateWorkOrder(request({
    host: 'home-pc',
    body: { ...keyedBody, acceptanceCriteria: [] },
  }));
  assert.notEqual(keyedViolation.status, 200, 'strict delegation gate must not be bypassed by deduplication');
  assert.ok(keyedViolation.status >= 400 && keyedViolation.status < 500);

  // 3. Pre-persist failure releases atomic reservation so a retry succeeds.
  let failOnce = true;
  store.createSession = async (...args) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('transient session storage error');
    }
    return origCreateSession(...args);
  };
  const retryBody = { ...baseBody, idempotencyKey: 'release-on-failure-1', prompt: 'Retry after pre-persist failure' };
  await assert.rejects(
    handleCreateWorkOrder(request({ host: 'home-pc', body: retryBody })),
    /transient session storage error/,
  );
  const recovered = await handleCreateWorkOrder(request({ host: 'home-pc', body: retryBody }));
  assert.equal(recovered.status, 201);
});

async function singleRepoFixture(t, repo = 'sample/first') {
  const { store, events } = await fixture(t, 'copilot-cli');
  process.env.HUB_GITHUB_PREMERGE_READ_REPO = repo;
  await store.updateSession('s', { isSuperMaster: true, sessionRole: 'super_master' });
  for (const hostId of ['worker', 'legacy']) {
    await store.upsertHost({
      hostId, adapterType: 'copilot-cli',
      capabilities: hostId === 'worker' ? { unifiedPremerge: true, unifiedPremergeContractVersion: 1 } : {},
      workspaceTree: ['first', 'other'].map((name) => ({
        workspaceId: name, path: path.join(os.tmpdir(), name), git: { repo: name === 'first' ? repo : 'sample/other' },
      })),
    });
  }
  const trigger = await store.appendMessage('s', { role: 'user', content: 'Implement a feature.' });
  const base = {
    targetHostId: 'worker', projectRepo: repo, executionMode: 'autopilot',
    superMasterSessionId: 's', sourceMessageId: trigger.messageId,
    prompt: 'Change the queue icon.', acceptanceCriteria: ['Keep the existing guardrails.'],
  };
  const dispatch = (extra, url) => handleCreateWorkOrder({ ...request({ host: 'home-pc', body: { ...base, ...extra } }), url });
  return { store, events, trigger, dispatch, base };
}

test('production canary records the same strategy sent in the first real pending turn', async (t) => {
  const { store, dispatch } = await singleRepoFixture(t, 'cloga/web-agent-hub');
  process.env.HUB_PUBLIC_URL = 'https://ai.cloga.cc';
  const release = { sha: 'a'.repeat(40), versions: { dsh: '0.2.100', 'copilot-cli': '0.2.104' } };
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...options) => typeof file === 'string' && path.basename(file) === 'production-release.json'
    ? JSON.stringify(release) : read(file, ...options));
  await store.upsertHost({ hostId: 'worker', version: '0.2.104' });

  const res = await dispatch();
  assert.equal(res.status, 201, JSON.stringify(res.jsonBody));
  const [pending] = await store.listPendingTurns('worker');
  const receipt = await readPostDeployCanary(store);
  assert.equal(receipt.status, 'passed');
  assert.equal(receipt.workOrderId, pending.envelope.payload.workOrderId);
  assert.equal(receipt.hosts[0].strategy, pending.envelope.payload.verificationStrategy);
  assert.equal(receipt.releaseSha, release.sha);
});

test('a direct single-repo feature keeps one executor and leaves Critic and merge to the Hub', async (t) => {
  const { store, events, trigger, dispatch } = await singleRepoFixture(t);
  const [a, b] = await Promise.all([dispatch(), dispatch({ prompt: 'Implement the same feature.', idempotencyKey: 'second' })]);
  const [first, conflict] = [a, b].sort((x, y) => x.status - y.status);
  assert.equal(first.status, 201, JSON.stringify(first.jsonBody.error));
  assert.equal(conflict.status, 409);
  const { workOrder } = first.jsonBody;
  const { workOrderId } = workOrder;
  const executor = workOrder.nodes.worker.execSessionId;
  assert.equal(workOrder.verificationStrategy, 'hub_unified_premerge');
  assert.equal(workOrder.reasoningEffort, 'high');
  assert.equal((await dispatch({ acceptanceCriteria: [] })).jsonBody.code, 'STRICT_DELEGATION_DOD_REQUIRED');
  for (const extra of [
    { taskType: 'review', executionMode: 'readonly', prompt: 'Run an extra Critic.' },
    { prompt: 'Open a second order for merging.', idempotencyKey: 'third' },
  ]) {
    const attempt = await dispatch(extra);
    assert.equal(attempt.jsonBody.code, 'UNIFIED_DELIVERY_EXISTS');
    assert.equal(attempt.jsonBody.workOrderId, workOrderId);
  }
  const append = await handleAppendWorkOrder({
    ...request({ host: 'home-pc', body: {
      sourceMessageId: trigger.messageId, superMasterSessionId: 's', content: 'Add a focused regression test.',
    } }),
    params: { sessionId: 's', workOrderId },
  });
  assert.equal(append.status, 200);
  assert.equal(append.jsonBody.append.execSessionId, executor);
  const starts = (await store.listPendingTurns('worker')).map(({ envelope }) => envelope);
  assert.ok(starts.length > 0 && starts.every((event) => event.sessionId === executor
    && event.payload.verificationStrategy === 'hub_unified_premerge'));
  assert.equal((await store.listWorkOrders('s', 50)).length, 1);
  const other = await dispatch({ projectRepo: 'sample/other' });
  assert.equal(other.status, 201);
  assert.equal(other.jsonBody.workOrder.verificationStrategy, 'legacy_dual');
  assert.equal(other.jsonBody.workOrder.verificationFallbackReason, 'repo_out_of_scope');
  assert.equal(events.find((event) => event.type === 'room.work_order'
    && event.payload.workOrder.workOrderId === other.jsonBody.workOrder.workOrderId)
    .payload.summary.verificationFallbackReason, 'repo_out_of_scope');
  const status = await handleGetWorkOrder({
    ...request({ method: 'GET' }),
    params: { sessionId: 's', workOrderId: other.jsonBody.workOrder.workOrderId },
    query: new URLSearchParams('compact=1'),
  });
  assert.equal(status.status, 200);
  assert.equal(status.jsonBody.summary.verificationFallbackReason, 'repo_out_of_scope');
  assert.equal((await dispatch({ independentTask: true, prompt: 'Independent parallel change.' })).status, 201);
  const next = await store.appendMessage('s', { role: 'user', content: 'A different feature.' });
  const issue = await dispatch({
    sourceMessageId: next.messageId, prompt: 'Track a feature.', acceptanceCriteria: ['deliveryContract: issue_created Feature'],
  });
  assert.equal(issue.status, 201);
  const { envelope: issueTurn } = await store.getPendingTurn('worker', issue.jsonBody.workOrder.nodes.worker.turnId);
  assert.equal(issueTurn.payload.verificationStrategy, undefined);
  assert.doesNotMatch(issueTurn.payload.prompt, /submit_pr_ready/);
  assert.equal((await dispatch({ sourceMessageId: next.messageId })).status, 201);
});

test('a continuation executes with its negotiated strategy after Hub repo config disappears', async (t) => {
  const { store, dispatch } = await singleRepoFixture(t);
  const original = await dispatch();
  assert.equal(original.status, 201);
  const predecessor = original.jsonBody.workOrder;
  assert.equal(predecessor.verificationStrategy, 'hub_unified_premerge');
  await store.mutateWorkOrder('s', predecessor.workOrderId, (latest) => ({
    patch: { status: 'blocked', nodes: { worker: { ...latest.nodes.worker, status: 'blocked' } } },
  }));
  delete process.env.HUB_GITHUB_PREMERGE_READ_REPO;
  const resumed = await dispatch({
    continuationOf: { roomId: 's', workOrderId: predecessor.workOrderId },
    prompt: 'Resume PR closeout from the existing checkpoint.',
  });
  assert.equal(resumed.status, 201, JSON.stringify(resumed.jsonBody));
  const order = resumed.jsonBody.workOrder;
  assert.equal(order.verificationStrategy, 'legacy_dual');
  assert.equal(order.verificationFallbackReason, 'premerge_repo_unconfigured');
  const { envelope: { payload } } = await store.getPendingTurn('worker', order.nodes.worker.turnId);
  assert.equal(payload.verificationStrategy, undefined);
  assert.match(payload.prompt, /legacy_dual.*You own PR closeout/);
  assert.doesNotMatch(payload.prompt, /不要自行合入 PR|submit_pr_ready/);
});

test('native dependencies renegotiate and replace the persisted fallback reason on promotion', async (t) => {
  const { store, dispatch } = await singleRepoFixture(t);
  for (const [projectRepo, strategy, initialReason, promotedReason] of [
    ['sample/first', 'hub_unified_premerge', 'premerge_repo_unconfigured', null],
    ['sample/other', 'legacy_dual', null, 'repo_out_of_scope'],
  ]) {
    process.env.HUB_GITHUB_PREMERGE_READ_REPO = projectRepo === 'sample/first' ? '' : 'sample/first,sample/other';
    const parent = await dispatch({ projectRepo });
    assert.equal(parent.status, 201);
    const dependsOn = [parent.jsonBody.workOrder.workOrderId];
    const child = await dispatch({ dependsOn, projectRepo, prompt: 'Child requiring verification.' });
    assert.equal(child.status, 201);
    const queued = child.jsonBody.workOrder;
    assert.equal(queued.status, 'queued_blocked');
    assert.equal(queued.verificationFallbackReason, initialReason);
    await store.mutateWorkOrder('s', dependsOn[0], () => ({
      patch: { status: 'completed', verificationStatus: 'verified' },
    }));
    process.env.HUB_GITHUB_PREMERGE_READ_REPO = 'sample/first';
    const promoted = await promoteQueuedBlockedWorkOrder(store, 's', queued.workOrderId);
    assert.equal(promoted.state, 'dispatched');
    assert.equal(promoted.workOrder.verificationStrategy, strategy);
    assert.equal((await store.getWorkOrder('s', queued.workOrderId)).verificationFallbackReason, promotedReason);
    const { envelope: { payload } } = await store.getPendingTurn('worker', promoted.workOrder.nodes.worker.turnId);
    assert.equal(payload.verificationStrategy, strategy === 'hub_unified_premerge' ? strategy : undefined);
    assert.equal(payload.reasoningEffort, 'high');
    assert.equal((await dispatch({ dependsOn, projectRepo, prompt: 'Another ready dependency.' })).status, 201);
  }
});

test('identical child instructions keep distinct repositories and prerequisites before and after dequeue', async (t) => {
  const { store, dispatch } = await singleRepoFixture(t);
  const child = (name, dependsOn) => dispatch({ projectRepo: `sample/${name}`, dependsOn, prompt: 'Apply the change.' });
  for (const [workOrderId, name] of [['one', 'first'], ['two', 'other'], ['three', 'first']]) {
    await store.createWorkOrder('s', {
      workOrderId, configSnapshot: { projectRepo: { repo: `sample/${name}` } },
      status: 'completed', verificationStatus: 'verified',
    });
  }
  const first = await child('first', ['one']);
  const other = await child('other', ['two']);
  assert.equal(first.status, 201);
  assert.equal(other.status, 201);
  assert.notEqual(first.jsonBody.workOrder.nodes.worker.execSessionId, other.jsonBody.workOrder.nodes.worker.execSessionId);
  assert.equal((await child('first', ['three'])).status, 201);
  const joint = await child('first', ['three', 'one']);
  assert.equal(joint.status, 201);
  assert.equal((await child('first', ['one', 'three'])).jsonBody.workOrder.workOrderId, joint.jsonBody.workOrder.workOrderId);
  for (const workOrderId of ['waiting-a', 'waiting-b']) {
    await store.createWorkOrder('s', {
      workOrderId, configSnapshot: { projectRepo: { repo: 'sample/first' } }, status: 'running',
    });
  }
  const pending = await child('first', ['waiting-a']);
  const separate = await child('first', ['waiting-b']);
  assert.equal(pending.status, 201);
  assert.equal(separate.status, 201);
  assert.notEqual(pending.jsonBody.workOrder.workOrderId, separate.jsonBody.workOrder.workOrderId);
  await store.mutateWorkOrder('s', 'waiting-a', () => ({ patch: { status: 'completed', verificationStatus: 'verified' } }));
  const promoted = await promoteQueuedBlockedWorkOrder(store, 's', pending.jsonBody.workOrder.workOrderId);
  assert.equal(promoted.state, 'dispatched');
  const replay = await child('first', ['waiting-a']);
  assert.equal(replay.status, 200);
  assert.equal(replay.jsonBody.workOrder.workOrderId, promoted.workOrder.workOrderId);
});

test('concurrent review and legacy dispatch respect the pending unified executor reservation', async (t) => {
  const { store, dispatch } = await singleRepoFixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const create = store.createSession.bind(store);
  t.mock.method(store, 'createSession', async (args) => {
    entered.resolve();
    await release.promise;
    return create(args);
  }, { times: 1 });
  const initial = dispatch();
  try {
    await Promise.race([entered.promise, initial.then(() => assert.fail('Expected executor reservation'))]);
    for (const extra of [{ taskType: 'review' }, { targetHostId: 'legacy' }]) {
      const raced = await dispatch({ ...extra, projectRepo: 'git@github.com:sample/first.git' });
      assert.equal(raced.jsonBody.code, 'WORK_ORDER_DISPATCH_IN_PROGRESS');
    }
  } finally {
    release.resolve();
    await initial;
  }
  assert.equal((await store.listWorkOrders('s')).length, 1);
});

for (const boundary of ['createSession', 'createWorkOrder']) {
  test(`an expired executor cannot publish after a replacement during ${boundary}`, async (t) => {
    const { store, dispatch, events } = await singleRepoFixture(t);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const create = store[boundary].bind(store);
    t.mock.method(store, boundary, async (...args) => {
      entered.resolve();
      await release.promise;
      return create(...args);
    }, { times: 1 });
    const original = dispatch();
    await Promise.race([entered.promise, original.then(() => assert.fail('Expected a paused creator'))]);
    try {
      t.mock.timers.tick(120001);
      for (const hostId of ['home-pc', 'worker', 'legacy']) await store.upsertHost(await store.getHost(hostId));
      const replacement = await dispatch({ targetHostId: 'legacy', prompt: 'Finish the same task.' });
      assert.equal(replacement.status, 201);
    } finally {
      release.resolve();
    }
    assert.equal((await original).jsonBody.code, 'STALE_EXECUTOR_RESERVATION');
    assert.ok(!events.some((event) => event.type === 'turn.start'));
    assert.equal((await store.listPendingTurns('worker')).length, 0);
    assert.equal((await store.listPendingTurns('legacy')).length, 1);
    assert.equal((await store.listWorkOrders('s')).length, 1);
    assert.equal((await store.listSessionsForMember('owner')).filter((session) => session.workOrderId).length, 1);
  });
}

test('a canonical query-string source is distinct, but its append belongs to the original executor', async (t) => {
  const { store, dispatch } = await singleRepoFixture(t);
  const direct = (id, extra) => dispatch({ ...extra, sourceMessageId: undefined }, `https://hub.example/?sourceMessageId=${id}`);
  const { workOrderId } = (await dispatch()).jsonBody.workOrder;
  const next = await store.appendMessage('s', { role: 'user', content: 'Add a test.' });
  const append = await handleAppendWorkOrder({
    ...request({ host: 'home-pc', body: { content: 'Add a focused test.' } }),
    url: `https://hub.example/?sourceMessageId=${next.messageId}`, params: { sessionId: 's', workOrderId },
  });
  assert.equal(append.jsonBody.append.sourceMessageId, next.messageId);
  const independent = await dispatch({ independentTask: true, prompt: 'Independent parallel task.' });
  const sibling = await handleAppendWorkOrder({
    ...request({ host: 'home-pc', body: { content: 'Test the separate change.', sourceMessageId: next.messageId } }),
    params: { sessionId: 's', workOrderId: independent.jsonBody.workOrder.workOrderId },
  });
  assert.equal(sibling.status, 200);
  for (const extra of [{ taskType: 'review' }, { targetHostId: 'legacy' }]) {
    const response = await direct(next.messageId, extra);
    assert.equal(response.jsonBody.code, 'UNIFIED_DELIVERY_EXISTS');
    assert.equal(response.jsonBody.workOrderId, workOrderId);
  }
  for (const content of ['Feature B', 'Feature C']) {
    const { messageId } = await store.appendMessage('s', { role: 'user', content });
    const result = await direct(messageId);
    assert.equal(result.status, 201);
    assert.equal(result.jsonBody.workOrder.sourceMessageId, messageId);
  }
});

test('pre-upgrade query-only operation receipts are reusable only on the bound source turn', async (t) => {
  const { store, dispatch, base } = await singleRepoFixture(t);
  const sourceTurnId = 'original-turn';
  const source = await store.appendMessage('s', { role: 'user', turnId: sourceTurnId, content: 'File the issue.' });
  const contract = { state: 'issue_created', title: 'Track a feature' };
  const task = {
    title: 'Issue', taskType: 'implementation', prompt: 'Create the requested issue.',
    sourceMessageId: '', sourceTurnId, acceptanceCriteria: [`deliveryContract: issue_created ${contract.title}`],
  };
  const { key } = computeDispatchKey({ ...base, ...task, roomId: 's', projectRepo: '', targetHostIds: ['worker'] });
  await store.createWorkOrder('s', {
    workOrderId: 'legacy-query', status: 'running', dispatchKey: key, sourceMessageId: '', sourceTurnId,
    targetHostIds: ['worker'], configSnapshot: { projectRepo: { repo: base.projectRepo }, deliveryContract: contract },
  });
  const replay = await dispatch(task, `https://hub.example/?sourceMessageId=${source.messageId}`);
  assert.equal(replay.status, 200);
  assert.equal(replay.jsonBody.workOrder.workOrderId, 'legacy-query');
  const other = await store.appendMessage('s', { role: 'user', turnId: 'other-turn', content: 'A new issue.' });
  assert.equal((await dispatch({ ...task, sourceTurnId: 'other-turn' },
    `https://hub.example/?sourceMessageId=${other.messageId}`)).status, 201);
});

test('rolling dispatch keys reuse matching old receipts but separate repositories and operation contracts', async (t) => {
  const { store, dispatch, base } = await singleRepoFixture(t);
  for (const contract of [null, { state: 'issue_created', title: 'Old title' }]) {
    const title = contract ? 'Issue' : 'Feature';
    const task = { title, taskType: 'implementation', targetHostId: 'legacy' };
    const { key } = computeDispatchKey({ ...base, ...task, roomId: 's', projectRepo: '', targetHostIds: ['legacy'] });
    await store.createWorkOrder('s', {
      workOrderId: title, status: 'running', dispatchKey: key, sourceMessageId: base.sourceMessageId,
      targetHostIds: ['legacy'], verificationStrategy: 'legacy_dual',
      configSnapshot: { projectRepo: { repo: base.projectRepo }, deliveryContract: contract },
    });
    const replay = await dispatch({ ...task, ...(contract ? { acceptanceCriteria: ['deliveryContract: issue_created Old title'] } : {}) });
    assert.equal(replay.status, 200);
    assert.equal(replay.jsonBody.workOrder.workOrderId, title);
    assert.equal((await dispatch({ ...task, projectRepo: 'sample/other' })).status, 201);
    if (contract) for (const suffix of ['A', 'B']) {
      assert.equal((await dispatch({ ...task, independentTask: true,
        acceptanceCriteria: [`deliveryContract: issue_created New title ${suffix}`] })).status, 201);
    }
  }
});

test('a separate merge order cannot duplicate the exact independently checked head of a unified delivery', async (t) => {
  const { store } = await fixture(t, 'copilot-cli');
  await store.updateSession('s', { isSuperMaster: true, sessionRole: 'super_master' });
  const repo = 'sample/project';
  await store.upsertHost({
    hostId: 'worker', adapterType: 'copilot-cli', workspaceTree: [{ workspaceId: 'ws', path: os.tmpdir(), git: { repo } }],
  });
  const headSha = 'a'.repeat(40);
  const pr = { repo, prNumber: 42, headSha, prUrl: `https://github.com/${repo}/pull/42`, riskTier: 'L2' };
  await store.createWorkOrder('s', {
    workOrderId: 'feature', targetHostIds: ['worker'], verificationStrategy: 'hub_unified_premerge',
    configSnapshot: { projectRepo: { repo } }, status: 'completed', verificationStatus: 'verifying',
    createdAt: '2026-12-10T00:00:00Z', followupHook: { followupId: 'hook', status: 'registered', projectRepo: repo },
    deliveryEvidence: { ...pr, state: 'pr_ready' }, verificationPrecheck: {
      passed: true, deliveryKey: '1:0', prReady: pr,
      githubVerification: { ...pr, status: 'passed', runId: 1, checkRuns: PREMERGE_REQUIRED_CHECKS.map((name) => ({
        name, status: 'completed', conclusion: 'success', headSha,
      })) },
    },
  });
  const { messageId } = await store.appendMessage('s', { role: 'user', content: 'Check the delivery.' });
  const dispatch = (number, followupOf) => handleCreateWorkOrder(request({ host: 'home-pc', body: {
    superMasterSessionId: 's', sourceMessageId: messageId, targetHostId: 'worker', projectRepo: repo,
    taskType: 'implementation', executionMode: 'autopilot', prompt: `Merge PR #${number}.`, followupOf,
    acceptanceCriteria: [`deliveryContract: pr_merged #${number} ${headSha}`],
  } }));
  const duplicate = await dispatch(42);
  assert.equal(duplicate.jsonBody.code, 'UNIFIED_DELIVERY_EXISTS');
  assert.equal(duplicate.jsonBody.workOrderId, 'feature');
  const linked = { roomId: 's', workOrderId: 'feature', followupId: 'hook' };
  assert.equal((await dispatch(42, linked)).jsonBody.code, 'UNIFIED_DELIVERY_EXISTS');
  for (let i = 0; i < 55; ++i) await store.createWorkOrder('s', { workOrderId: `other-${i}` });
  assert.equal((await dispatch(42)).jsonBody.code, 'UNIFIED_DELIVERY_EXISTS');
  assert.equal((await dispatch(43)).status, 201);
});

test('imported ungrouped DSH sessions continue without a workspace-tree entry and still honor ACL', async (t) => {
  const { store, events } = await fixture(t);
  await store.updateSession('s', { workspaceId: '__ungrouped__', workspacePath: '', dshSessionId: 'existing-dsh-session' });
  const response = await handleSubmitTurn(request({ member: 'wife', body: { prompt: 'continue imported session' } }));
  assert.equal(response.status, 202);
  assert.equal(events.filter((e) => e.type === 'turn.start').length, 1);
  assert.equal(events.find((e) => e.type === 'turn.start').payload.dshSessionId, 'existing-dsh-session');
  assert.equal((await handleListPendingTurns(request({ host: 'home-pc' }))).jsonBody.pendingTurns.length, 1);
  await store.saveAgentNode({
    agentId: 'home-pc', allowedMembers: ['wife'], hiddenWorkspaces: { wife: ['__ungrouped__'] },
  });
  await recoverHostQueues(store, 'home-pc');
  assert.equal((await handleListPendingTurns(request({ host: 'home-pc' }))).jsonBody.pendingTurns.length, 0);
  assert.deepEqual((await store.getSession('s')).queueActiveTurns, {});
});

test('imported Copilot watch rejects queue writes and existing pending delivery server-side', async (t) => {
  const { store, events } = await fixture(t, 'copilot-cli');
  await store.updateSession('s', { dshSessionId: 'desktop-session' });
  const first = await handleSubmitTurn(request({ body: { prompt: 'before import' } }));
  assert.equal(first.status, 202);
  await store.upsertHost({ hostId: 'home-pc', adapterType: 'copilot-cli',
    workspaceTree: [{ workspaceId: 'w', sessions: [{ sessionId: 'desktop-session' }] }] });
  for (const method of ['POST', 'PATCH', 'DELETE', 'STEER']) {
    assert.equal((await handleSessionQueue(request({ method, body: {
      prompt: 'must not run', clientItemId: 'readonly',
    } }), { operation: method })).status, 403);
  }
  assert.equal((await handleSubmitTurn(request({ body: { prompt: 'direct bypass' } }))).status, 403);
  assert.equal((await handleListPendingTurns(request({ host: 'home-pc' }))).jsonBody.pendingTurns.length, 0);
  assert.equal(events.filter((e) => e.type === 'turn.start').length, 1);
});

for (const adapterType of ['dsh', 'copilot-cli']) {
  for (const queued of [false, true]) {
  for (const room of [false, true]) {
  test(`${adapterType}: Stop cancels a preparing ${room ? 'room' : 'direct'} ${queued ? 'queued' : 'immediate'} reservation before it can commit`, async (t) => {
    const { store, events } = await fixture(t, adapterType);
    if (room) await store.updateSession('s', { kind: 'room', participants: ['home-pc'] });
    if (queued) {
      await store.updateSession('s', { queueActiveTurns: { running: { hostId: 'home-pc' } } });
      await handleSessionQueue(request({ body: { prompt: 'queued at Stop', clientItemId: 'stop-preparing' } }));
      await store.updateSession('s', { queueActiveTurns: {} });
    }
    const put = store.putQueueOutbox.bind(store);
    let stopped;
    const mutate = store.mutateSession.bind(store);
    store.mutateSession = (id, mutator, options) => mutate(id, async (latest) => {
      const outcome = await mutator(latest);
      if (room && !stopped && outcome?.patch?.activeHopChain?.stopped === false) {
        stopped = { pending: true };
        stopped = await handleStopSession(request());
      }
      return outcome;
    }, options);
    store.putQueueOutbox = async (...args) => {
      const record = await put(...args);
      if (!room && !stopped && args[2].envelopes) stopped = await handleStopSession(request());
      return record;
    };
    const result = queued
      ? await drainSessionQueue(store, 's').then(() => null, (error) => ({ status: error.status }))
      : await handleSubmitTurn(request({ body: { prompt: 'preparing at Stop' } }));
    assert.equal(stopped.status, 200);
    assert.equal(result.status, 409);
    await recoverHostQueues(store, 'home-pc', { idle: true });
    const session = await store.getSession('s');
    assert.equal(session.queueDispatch, null);
    assert.equal((session.queuedTurns || []).length, 0);
    assert.equal(Object.keys(session.queueActiveTurns || {}).length, 0);
    assert.equal(events.filter((e) => e.type === 'turn.start').length, 0);
    assert.equal((await store.listPendingTurns('home-pc')).length, 0);
    if (room) assert.equal(session.activeHopChain.stopped, true);
    await handleSessionQueue(request({ body: { prompt: 'successor', clientItemId: 'after-stop' } }));
    await recoverHostQueues(store, 'home-pc', { idle: true });
    assert.equal((await store.getSession('s')).queuedTurns.length, 0);
    assert.equal(events.filter((e) => e.type === 'turn.start').length, 1);
  });
  }
  }
}

for (const adapterType of ['dsh', 'copilot-cli']) {
  for (const prompt of ['injected', '@all injected']) {
    test(`${adapterType}: idle recovery settles failed room Steer ${prompt} before FIFO continuation`, async (t) => {
      const { store, events } = await fixture(t, adapterType);
      await store.updateSession('s', { kind: 'room', participants: ['home-pc'] });
      const parent = await handleSubmitTurn(request({ body: { prompt: 'running' } }));
      const parentId = parent.jsonBody.turns[0].turnId;
      await handleSessionQueue(request({ body: { prompt, clientItemId: 'failed-room-steer' } }));
      const itemId = (await store.getSession('s')).queuedTurns[0].id;
      const steer = await handleSessionQueue(request({ itemId }), { operation: 'STEER' });
      const steerId = steer.jsonBody.turns[0].turnId;
      if (prompt.startsWith('@all')) {
        const session = await store.getSession('s');
        await store.updateSession('s', { activeHopChain: {
          ...session.activeHopChain, phase: 'all_discussion', autoSummarizeAll: false,
          activeBatch: { kind: 'all_discussion', tasks: {
            [steerId]: { turnId: steerId, participantId: 'home-pc', hostId: 'home-pc', status: 'pending' },
          } },
        } });
      }
      await handleSessionQueue(request({ body: { prompt: 'successor', clientItemId: 'failed-room-next' } }));
      const parentAck = request({ host: 'home-pc' });
      parentAck.params.turnId = parentId;
      assert.equal((await handleAckPendingTurn(parentAck)).status, 200);
      await handleAppendMessage(request({ host: 'home-pc', body: {
        turnId: parentId, role: 'system', status: 'failed', content: 'parent failed',
      } }));
      await recoverHostQueues(store, 'home-pc', { idle: true });
      assert.equal((await store.getSession('s')).queuedTurns.length, 1, 'pending Steer cannot be settled');
      const steerAck = request({ host: 'home-pc' });
      steerAck.params.turnId = steerId;
      assert.equal((await handleAckPendingTurn(steerAck)).status, 200);
      await recoverHostQueues(store, 'home-pc');
      assert.equal((await store.getSession('s')).queuedTurns.length, 1, 'busy host cannot settle Steer');
      const chains = [];
      const mutate = store.mutateSession.bind(store);
      store.mutateSession = async (...args) => {
        const result = await mutate(...args);
        if (result.session?.activeHopChain) chains.push(structuredClone(result.session.activeHopChain));
        return result;
      };
      await Promise.all(Array.from({ length: 3 }, () => recoverHostQueues(store, 'home-pc', { idle: true })));
      let session = await store.getSession('s');
      assert.ok(!session.queueActiveTurns[steerId]);
      assert.ok(!session.activeHopChain.activeTurns[steerId]);
      assert.equal(session.queuedTurns.length, 1, 'failed parent pauses interactive queue until explicit recovery');
      assert.equal(session.queuePaused?.reason, 'mid_turn');
      if (prompt.startsWith('@all')) {
        assert.ok(chains.some((chain) => chain.activeBatch?.tasks?.[steerId]?.status === 'failed'),
          'idle recovery terminalizes the pending batch task before replacing the chain');
      }
      assert.equal(events.filter((e) => e.type === 'turn.start' && e.payload.prompt.includes('successor')).length, 0);
      await handleSessionQueue(request({ body: { action: 'skip_and_continue' } }), { operation: 'RECOVER' });
      session = await store.getSession('s');
      assert.equal(session.queuedTurns.length, 0);
      assert.equal(events.filter((e) => e.type === 'turn.start' && e.payload.prompt.includes('successor')).length, 1);
    });
  }

  test(`${adapterType}: duplicate parent terminal cannot settle an unrelated active turn or its Outbox`, async (t) => {
    const { store, events } = await fixture(t, adapterType);
    const first = await handleSubmitTurn(request({ body: { prompt: 'parent A' } }));
    const parentId = first.jsonBody.turnId;
    await handleAppendMessage(request({ host: 'home-pc', body: { turnId: parentId, content: 'done A' } }));
    const next = await handleSubmitTurn(request({ body: { prompt: 'unrelated B' } }));
    const nextId = next.jsonBody.turnId;
    await handleSessionQueue(request({ body: { prompt: 'queued C', clientItemId: 'unrelated-next' } }));
    await store.putQueueOutbox('s', 'unrelated-outbox', { createdAt: new Date().toISOString(), envelopes: [] });
    await store.updateSession('s', { queueOutbox: [{
      outboxId: 'unrelated-outbox', hostId: 'home-pc', turnId: nextId,
      leaseExpiresAt: new Date(Date.now() + 120000).toISOString(),
    }] });
    assert.equal((await handleAppendMessage(request({ host: 'home-pc', body: {
      turnId: parentId, content: 'duplicate A', steeredTurnIds: [nextId],
    } }))).status, 201);
    const session = await store.getSession('s');
    assert.ok(session.queueActiveTurns[nextId], 'unrelated B remains active');
    assert.equal(session.queueOutbox[0].turnId, nextId);
    assert.ok(await store.getQueueOutbox('s', 'unrelated-outbox'));
    assert.equal(session.queuedTurns.length, 1);
    assert.equal(events.filter((e) => e.type === 'turn.start' && e.payload.prompt === 'queued C').length, 0);
  });

  test(`${adapterType}: direct assistant receipt persists only same-host steers bound to its parent`, async (t) => {
    const { store } = await fixture(t, adapterType);
    const { jsonBody: { turnId: parent } } = await handleSubmitTurn(request({ body: { prompt: 'Running' } }));
    const { jsonBody: { turnId: steer } } = await handleSubmitTurn(request({
      body: { prompt: 'Redirect', deliveryMode: 'steer' },
    }));
    const session = await store.getSession('s');
    assert.deepEqual(session.queueActiveTurns[steer].parentTurnIds, [parent]);
    await store.updateSession('s', { queueActiveTurns: {
      ...session.queueActiveTurns,
      unbound: { hostId: 'home-pc', parentTurnIds: ['another-parent'] },
      foreign: { hostId: 'another-host', parentTurnIds: [parent] },
    } });
    const append = (steeredTurnIds) => handleAppendMessage(request({ host: 'home-pc', body: {
      messageId: 'direct-final', role: 'assistant', turnId: parent, content: 'Done', steeredTurnIds,
    } }));
    const result = await append(['unknown', 'foreign', steer, 'unbound', steer]);
    assert.equal(result.status, 201);
    assert.deepEqual(result.jsonBody.message.steeredTurnIds, [steer]);
    const active = (await store.getSession('s')).queueActiveTurns;
    assert.ok(!active[steer] && active.unbound && active.foreign);
    const replay = await append(['unbound']);
    assert.equal(replay.status, 201);
    const { jsonBody: { messages } } = await handleListMessages(request({ method: 'GET' }));
    assert.deepEqual(messages.find((message) => message.messageId === 'direct-final').steeredTurnIds, [steer]);
  });

  test(`${adapterType}: pending Steer keeps actor authorization after Outbox cleanup`, async (t) => {
    const { store } = await fixture(t, adapterType);
    await handleSubmitTurn(request({ body: { prompt: 'running' } }));
    await handleSessionQueue(request({ body: { prompt: 'owner authored', clientItemId: 'steer-actor' } }));
    const itemId = (await store.getSession('s')).queuedTurns[0].id;
    const steer = await handleSessionQueue(request({ member: 'wife', itemId }), { operation: 'STEER' });
    assert.equal(steer.status, 202);
    assert.equal((await store.getSession('s')).queueOutbox.length, 0);
    process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'owner', allowedHosts: ['*'] }]);
    const polled = await handleListPendingTurns(request({ host: 'home-pc' }));
    assert.ok(!polled.jsonBody.pendingTurns.some((item) => item.turnId === steer.jsonBody.turnId));
  });
}

for (const adapterType of ['dsh', 'copilot-cli']) {
  for (const prompt of ['injected', '@all injected']) {
  test(`${adapterType}: merged room Steer ${prompt} completion releases the hop chain and FIFO successor`, async (t) => {
    const { store, events } = await fixture(t, adapterType);
    await store.updateSession('s', { kind: 'room', participants: ['home-pc'] });
    const first = await handleSubmitTurn(request({ body: { prompt: 'running' } }));
    const parentId = first.jsonBody.turns[0].turnId;
    await handleSessionQueue(request({ body: { prompt, clientItemId: 'merged-room' } }));
    const itemId = (await store.getSession('s')).queuedTurns[0].id;
    const steer = await handleSessionQueue(request({ itemId }), { operation: 'STEER' });
    const steerId = steer.jsonBody.turns[0].turnId;
    await handleSessionQueue(request({ body: { prompt: 'successor', clientItemId: 'merged-successor' } }));
    for (const turnId of [parentId, steerId]) await handleAckPendingTurn(request({
      host: 'home-pc', body: { turnId },
    }));
    const terminal = await handleAppendMessage(request({ host: 'home-pc', body: {
      turnId: parentId, content: 'merged completion', steeredTurnIds: [steerId],
    } }));
    assert.equal(terminal.status, 201);
    await recoverHostQueues(store, 'home-pc', { idle: true });
    assert.equal((await store.getSession('s')).queuedTurns.length, 0);
    assert.equal(events.filter((e) => e.type === 'turn.start' && e.payload.prompt.includes('successor')).length, 1);
  });
  }
}

for (const adapterType of ['dsh', 'copilot-cli']) {
  for (const trigger of ['heartbeat', 'poll']) {
    test(`${adapterType}: ${trigger} terminalizes a revoked pending handoff after its Outbox reference is gone`, async (t) => {
      const { store, events } = await fixture(t, adapterType);
      await store.upsertHost({
        hostId: 'home-pc', adapterType, workspaceTree: [{ workspaceId: 'private', path: 'C:\\private' }],
      });
      await store.saveAgentNode({ agentId: 'home-pc', allowedMembers: ['wife'] });
      await store.updateSession('s', { workspaceId: 'private', workspacePath: 'C:\\private' });
      const original = await handleSubmitTurn(request({ member: 'wife', body: { prompt: 'original author' } }));
      assert.equal(original.status, 202);
      assert.equal((await store.getSession('s')).queueOutbox.length, 0);
      assert.ok(await store.getPendingTurn('home-pc', original.jsonBody.turnId));
      await handleSessionQueue(request({ body: { prompt: 'authorized successor', clientItemId: 'successor' } }));
      await store.saveAgentNode({
        agentId: 'home-pc', allowedMembers: ['wife'], hiddenWorkspaces: { wife: ['private'] },
      });
      const ack = store.ackPendingTurn.bind(store);
      store.ackPendingTurn = async () => { throw new Error('pending cancellation unavailable'); };
      if (trigger === 'poll') {
        assert.equal((await handleListPendingTurns(request({ host: 'home-pc' }))).jsonBody.pendingTurns.length, 0);
      } else await recoverHostQueues(store, 'home-pc', { idle: true });
      assert.ok((await store.getSession('s')).queueOutbox[0].deniedAt);
      await store.saveAgentNode({ agentId: 'home-pc', allowedMembers: ['wife'], hiddenWorkspaces: {} });
      assert.equal((await handleListPendingTurns(request({ host: 'home-pc' }))).jsonBody.pendingTurns.length, 0,
        'accepted handoff cannot resurrect after ACL restoration');
      store.ackPendingTurn = ack;
      await recoverHostQueues(store, 'home-pc', { idle: true });
      const terminal = await store.getSession('s');
      assert.equal(await store.getPendingTurn('home-pc', original.jsonBody.turnId), null);
      assert.equal(terminal.queueActiveTurns[original.jsonBody.turnId], undefined);
      assert.equal(terminal.queuedTurns.length, 0);
      assert.equal(events.filter((e) => e.type === 'turn.start').length, 2);
      assert.equal(events.filter((e) => e.type === 'turn.start').at(-1).payload.prompt, 'authorized successor');
    });
  }
}

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType}: terminal reports drain with all browsers closed and duplicate callbacks cannot double-send`, async (t) => {
    const { store, events } = await fixture(t, adapterType);
    const first = await handleSubmitTurn(request({ body: { prompt: 'running' } }));
    assert.equal(first.status, 202);
    for (const id of ['one', 'two', 'three', 'four']) {
      const response = await handleSessionQueue(request({ body: { prompt: id, clientItemId: id } }));
      assert.equal(response.status, 201);
    }
    assert.equal((await store.getSession('s')).queuedTurns.length, 4);
    const before = events.filter((event) => event.type === 'turn.start').length;
    await Promise.all(Array.from({ length: 4 }, () => handleAppendMessage(request({
      host: 'home-pc', body: { messageId: 'terminal', turnId: first.jsonBody.turnId, content: 'done' },
    }))));
    assert.equal(events.filter((event) => event.type === 'turn.start').length, before + 1);
    let session = await store.getSession('s');
    assert.equal(session.queuedTurns.length, 3);
    assert.equal(session.queuedTurns[0].prompt, 'two');
    const next = Object.keys(session.queueActiveTurns)[0];
    await handleAppendMessage(request({ host: 'home-pc', body: { turnId: next, role: 'system', status: 'failed', content: 'failed' } }));
    session = await store.getSession('s');
    assert.equal(session.queuedTurns.length, 3, 'mid-turn failure pauses subsequent queued messages');
    assert.equal(session.queuePaused?.reason, 'mid_turn');
    await handleSessionQueue(request({ body: { action: 'skip_and_continue' } }), { operation: 'RECOVER' });
    session = await store.getSession('s');
    assert.equal(session.queuedTurns.length, 2);
    assert.ok(events.some((e) => e.type === 'turn.start' && e.payload.reportFailureToHub));
    const messages = await handleListMessages(request({ method: 'GET' }));
    assert.deepEqual(messages.jsonBody.session.queuedTurns.map((q) => q.prompt), ['three', 'four']);
    const snapshots = events.filter((e) => e.type === 'session.queue.updated').map((e) => e.payload);
    assert.equal(snapshots.at(-1).queuedTurns.length, 2);
    assert.ok(snapshots.at(-1).queueVersion > snapshots[0].queueVersion);
  });
}

test('editing release and expired-lock heartbeat recovery continue without a browser drain', async (t) => {
  const { store, events } = await fixture(t);
  const first = await handleSubmitTurn(request({ body: { prompt: 'busy' } }));
  await handleSessionQueue(request({ body: { prompt: 'original', clientItemId: 'a' } }));
  const itemId = (await store.getSession('s')).queuedTurns[0].id;
  await handleSessionQueue(request({ method: 'PATCH', itemId, body: { editLock: 'acquire', lockToken: 'window' } }));
  const sends = events.filter((e) => e.type === 'turn.start').length;
  await handleAppendMessage(request({ host: 'home-pc', body: { turnId: first.jsonBody.turnId, content: 'done' } }));
  assert.equal(events.filter((e) => e.type === 'turn.start').length, sends);
  const saved = await handleSessionQueue(request({
    method: 'PATCH', itemId, body: { prompt: 'saved', editLock: 'release', lockToken: 'window' },
  }));
  assert.equal(saved.status, 200);
  assert.equal(events.filter((e) => e.type === 'turn.start').at(-1).payload.prompt, 'saved');
  await store.updateSession('s', { queueActiveTurns: {} });
  await store.updateSession('s', {
    queuedTurns: [{ id: 'later', sessionId: 's', prompt: 'after-expiry', attachments: [], createdBy: 'owner' }],
    queueEditLock: { itemId: 'later', memberId: 'owner', lockToken: 'closed', expiresAt: new Date(0).toISOString() },
  });
  await recoverHostQueues(store, 'home-pc');
  assert.equal(events.filter((e) => e.type === 'turn.start').at(-1).payload.prompt, 'after-expiry');
});

test('queue mutation APIs broadcast edit/reorder/collapse/delete snapshots and clear under the owning lease atomically', async (t) => {
  const { store, events } = await fixture(t);
  await handleSubmitTurn(request({ body: { prompt: 'busy' } }));
  for (const id of ['one', 'two']) await handleSessionQueue(request({ body: { prompt: id, clientItemId: id } }));
  const itemId = (await store.getSession('s')).queuedTurns[0].id;
  assert.equal((await handleSessionQueue(request({ method: 'PATCH', itemId, body: { prompt: 'edited', targetIndex: 1 } }))).status, 200);
  assert.deepEqual(events.filter((e) => e.type === 'session.queue.updated').at(-1).payload.queuedTurns.map((q) => q.prompt), ['two', 'edited']);
  await handleSessionQueue(request({ method: 'PATCH', body: { queueCollapsed: true } }));
  const loaded = await handleSessionQueue(request({ method: 'GET' }));
  assert.equal(loaded.jsonBody.queueCollapsed, true);
  await handleSessionQueue(request({ method: 'DELETE', itemId }));
  assert.equal(events.filter((e) => e.type === 'session.queue.updated').at(-1).payload.queuedTurns.length, 1);
  const remainingId = (await store.getSession('s')).queuedTurns[0].id;
  await handleSessionQueue(request({ method: 'PATCH', itemId: remainingId, body: { editLock: 'acquire', lockToken: 'ours' } }));
  assert.equal((await handleSessionQueue(request({ method: 'DELETE', body: { lockToken: 'other' } }))).status, 409);
  assert.equal((await handleSessionQueue(request({ method: 'DELETE', body: { lockToken: 'ours' } }))).status, 200);
  assert.equal((await store.getSession('s')).queuedTurns.length, 0);
});

test('queued unified Side Chat preserves captured page context without exposing it in user history', async (t) => {
  const { store, events } = await fixture(t);
  const first = await handleSubmitTurn(request({ body: { prompt: 'busy' } }));
  const response = await handlePostMessage(request({ body: {
    content: 'visible prompt', deliveryMode: 'queue', clientItemId: 'side-chat',
    pageContext: { page: 'captured-page', nested: { ignored: true } },
  } }));
  assert.equal(response.status, 202);
  assert.deepEqual((await store.getSession('s')).queuedTurns[0].pageContext, { page: 'captured-page' });
  await handleAppendMessage(request({ host: 'home-pc', body: { turnId: first.jsonBody.turnId, content: 'done' } }));
  const dispatched = events.filter((e) => e.type === 'turn.start').at(-1);
  assert.match(dispatched.payload.prompt, /captured-page/);
  assert.match(dispatched.payload.prompt, /untrusted read-only data/);
  const messages = await store.listMessages('s');
  assert.equal(messages.filter((m) => m.role === 'user').at(-1).content, 'visible prompt');
  assert.equal((await handleSessionQueue(request({ body: {
    prompt: 'invalid context', clientItemId: 'invalid-context', pageContext: [],
  } }))).status, 400);
});

test('steer endpoint consumes once, preserves attachment/model/reply and does not accept a replacement payload', async (t) => {
  const { store, events } = await fixture(t);
  await handleSubmitTurn(request({ body: { prompt: 'busy' } }));
  await handleSessionQueue(request({ body: {
    prompt: 'steer me', clientItemId: 'steer', model: 'test-model',
    attachments: [{ attachmentId: 'file' }], replyTo: { messageId: 'quote' },
  } }));
  const itemId = (await store.getSession('s')).queuedTurns[0].id;
  const results = await Promise.all(Array.from({ length: 4 }, () => handleSessionQueue(
    request({ itemId, body: { prompt: 'ignored' } }), { operation: 'STEER' },
  )));
  assert.equal(results.filter((r) => r.status === 202).length, 1);
  const sends = events.filter((e) => e.type === 'turn.start' && e.payload.deliveryMode === 'steer');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].payload.prompt, 'steer me');
  assert.equal(sends[0].payload.model, 'test-model');
  assert.deepEqual(sends[0].payload.attachments, [{ attachmentId: 'file' }]);
});

test('current author permissions are revalidated before automatic dispatch', async (t) => {
  const { store, events } = await fixture(t);
  await store.updateSession('s', {
    hostId: 'work-pc',
    queuedTurns: [{ id: 'revoked', prompt: 'must not run', attachments: [], createdBy: 'wife' }],
  });
  await recoverHostQueues(store, 'work-pc');
  const session = await store.getSession('s');
  assert.equal(session.queuedTurns.length, 0);
  assert.match(session.queueError, /permitted/);
  assert.equal(events.filter((e) => e.type === 'turn.start').length, 0);
});

test('idle heartbeat reconciles merged steers on parent failure without settling busy or pending turns', async (t) => {
  const { store, events } = await fixture(t);
  const first = await handleSubmitTurn(request({ body: { prompt: 'busy' } }));
  const steer = await handleSubmitTurn(request({ body: { prompt: 'steer', deliveryMode: 'steer' } }));
  await handleSessionQueue(request({ body: { prompt: 'next', clientItemId: 'next' } }));
  await handleAppendMessage(request({
    host: 'home-pc', body: { turnId: first.jsonBody.turnId, role: 'system', status: 'failed', content: 'failed' },
  }));
  await recoverHostQueues(store, 'home-pc', { idle: true });
  assert.equal((await store.getSession('s')).queuedTurns.length, 1, 'unacknowledged steering stays active');
  await store.ackPendingTurn('home-pc', steer.jsonBody.turnId);
  await recoverHostQueues(store, 'home-pc');
  assert.equal((await store.getSession('s')).queuedTurns.length, 1, 'busy host cannot settle steering');
  await recoverHostQueues(store, 'home-pc', { idle: true });
  assert.equal((await store.getSession('s')).queuedTurns.length, 1, 'parent failure pauses subsequent queued message');
  assert.equal((await store.getSession('s')).queuePaused?.reason, 'mid_turn');
  await handleSessionQueue(request({ body: { action: 'skip_and_continue' } }), { operation: 'RECOVER' });
  assert.equal((await store.getSession('s')).queuedTurns.length, 0);
  assert.equal(events.filter((e) => e.type === 'turn.start').at(-1).payload.prompt, 'next');
});

for (const kind of ['direct', 'room']) {
  test(`${kind}: heartbeat recovers a crash after the terminal receipt but before settlement`, async (t) => {
    const { store, events } = await fixture(t);
    if (kind === 'room') await store.updateSession('s', { kind, participants: ['home-pc'], leadHostId: 'home-pc' });
    const first = await handleSubmitTurn(request({ body: { prompt: 'running' } }));
    await handleSessionQueue(request({ body: { prompt: 'successor', clientItemId: 'successor' } }));
    await store.appendMessage('s', {
      messageId: 'persisted-before-crash', turnId: first.jsonBody.turnId, role: 'assistant', content: 'done',
    });
    const before = events.filter((event) => event.type === 'turn.start').length;
    await Promise.all(Array.from({ length: 3 }, () => recoverHostQueues(store, 'home-pc', { idle: true })));
    assert.equal((await store.getSession('s')).queuedTurns.length, 0);
    assert.equal(events.filter((event) => event.type === 'turn.start').length, before + 1);
    assert.equal((await store.listMessages('s')).filter((m) => m.messageId === 'persisted-before-crash').length, 1);
  });
}

test('unavailable room targets retain queued work and retry when the host returns', async (t) => {
  const { store, events } = await fixture(t);
  await store.updateSession('s', { kind: 'room', participants: ['home-pc'], leadHostId: 'home-pc' });
  store.hosts.get('home-pc').lastSeenAt = new Date(0).toISOString();
  const response = await handleSessionQueue(request({ body: { prompt: 'wait for host', clientItemId: 'offline' } }));
  assert.equal(response.status, 409);
  let session = await store.getSession('s');
  assert.equal(session.queuedTurns.length, 1);
  assert.match(session.queueError, /dispatch|unavailable/i);
  assert.equal(events.filter((e) => e.type === 'turn.start').length, 0);
  await store.upsertHost({ hostId: 'home-pc' });
  await recoverHostQueues(store, 'home-pc');
  session = await store.getSession('s');
  assert.equal(session.queuedTurns.length, 0);
  assert.equal(events.filter((e) => e.type === 'turn.start').length, 1);
});

for (const kind of ['direct', 'room']) {
  test(`${kind}: cancelling an undelivered turn settles on idle-host confirmation and continues the queue`, async (t) => {
    const { store, events } = await fixture(t);
    if (kind === 'room') await store.updateSession('s', { kind, participants: ['home-pc'], leadHostId: 'home-pc' });
    const first = await handleSubmitTurn(request({ body: { prompt: 'not delivered' } }));
    await handleSessionQueue(request({ body: { prompt: 'successor', clientItemId: 'successor' } }));
    assert.equal((await handleStopSession(request())).status, 200);
    assert.equal(await store.getPendingTurn('home-pc', first.jsonBody.turnId), null);
    await recoverHostQueues(store, 'home-pc');
    assert.equal((await store.getSession('s')).queuedTurns.length, 1, 'a busy host must confirm cancellation first');
    await Promise.all(Array.from({ length: 3 }, () => recoverHostQueues(store, 'home-pc', { idle: true })));
    assert.equal((await store.getSession('s')).queuedTurns.length, 0);
    assert.equal(events.filter((e) => e.type === 'turn.start' && e.payload.prompt.includes('successor')).length, 1);
    assert.ok(events.some((e) => e.type === 'turn.cancel' && e.turnId === first.jsonBody.turnId));
  });
}

test('Azure Table ETag CAS retries actual stale writes and never hides storage failures', async () => {
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  let version = 0;
  let entity = { payloadJson: JSON.stringify({ sessionId: 's', memberId: 'owner', hostId: 'home-pc' }), etag: '0' };
  let conflicts = 0;
  store.sessionsTable = {
    async getEntity() { return structuredClone(entity); },
    async updateEntity(next, mode, options) {
      assert.equal(mode, 'Replace');
      if (options.etag !== entity.etag) { conflicts++; throw { statusCode: 412 }; }
      entity = { ...structuredClone(next), etag: String(++version) };
    },
  };
  const service = createQueueService({ store, publish: async () => {} });
  await Promise.all(['a', 'b', 'c', 'd'].map((id) => service.mutate('s', { memberId: 'owner' }, 'POST', '', { prompt: id, clientItemId: id })));
  assert.equal((await store.getSession('s')).queuedTurns.length, 4);
  assert.ok(conflicts > 0);
  store.sessionsTable.getEntity = async () => { throw { statusCode: 503 }; };
  await assert.rejects(store.getSession('s'), (e) => e.statusCode === 503);
  await assert.rejects(store.mutateSession('s', () => ({ patch: {} })), (e) => e.statusCode === 503);
});

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType}: two-node room with 16KB history persists detached outbox and broadcasts atomic dequeue`, async (t) => {
    const { store, events } = await fixture(t, adapterType);
    await store.upsertHost({ hostId: 'work-pc', adapterType });
    await store.updateSession('s', { kind: 'room', participants: ['home-pc', 'work-pc'], leadHostId: 'home-pc' });
    for (let i = 0; i < 8; i++) await store.appendMessage('s', {
      role: i % 2 ? 'assistant' : 'user', content: `${i}:` + 'history '.repeat(256),
    });
    assert.ok((await store.listMessages('s')).reduce((n, m) => n + m.content.length, 0) >= 16384);
    const first = await handleSubmitTurn(request({ body: { prompt: 'running' } }));
    const enqueue = await handleSessionQueue(request({ body: { prompt: '@all successor', clientItemId: 'large-room' } }));
    assert.equal(enqueue.status, 201);
    const original = store.enqueuePendingTurn.bind(store);
    let fail = true;
    store.enqueuePendingTurn = async (...args) => {
      if (fail) throw new Error('injected handoff interruption');
      return original(...args);
    };
    await handleAppendMessage(request({ host: 'home-pc', body: { turnId: first.jsonBody.turnId, content: 'done' } }));
    let session = await store.getSession('s');
    assert.equal(session.queuedTurns.length, 0, session.queueError);
    assert.equal(session.queueOutbox.length, 2);
    assert.ok(JSON.stringify(session).length < 30000);
    for (const ref of session.queueOutbox) {
      assert.equal(ref.envelope, undefined);
      assert.ok(JSON.stringify(ref).length < 600);
      const record = await store.getQueueOutbox('s', ref.outboxId);
      assert.ok(JSON.stringify(record).length > 16384);
    }
    const snapshots = events.filter((e) => e.type === 'session.queue.updated').map((e) => e.payload);
    assert.equal(snapshots.at(-1).queuedTurns.length, 0);
    assert.ok(snapshots.at(-1).queueVersion > snapshots[0].queueVersion);
    fail = false;
    await Promise.all(Array.from({ length: 4 }, () => recoverHostQueues(store, 'home-pc')));
    session = await store.getSession('s');
    assert.equal(session.queueOutbox.length, 0);
    assert.equal((await store.listQueueOutboxes('s')).length, 0);
    const sends = events.filter((e) => e.type === 'turn.start' && e.payload.prompt.includes('successor'));
    assert.equal(sends.length, 2);
    assert.equal(new Set(sends.map((e) => e.turnId)).size, 2);
    const reload = await handleSessionQueue(request({ method: 'GET' }));
    assert.equal(reload.jsonBody.queuedTurns.length, 0);
    assert.ok(reload.jsonBody.queueVersion >= snapshots.at(-1).queueVersion);
    assert.equal(reload.jsonBody.queueError, '');
    assert.equal(reload.jsonBody.queueVersion,
      events.filter((e) => e.type === 'session.queue.updated').at(-1).payload.queueVersion);
  });
}

test('verifier archives reject every queue write and shared submission, including heartbeat recovery', async (t) => {
  const { store, events } = await fixture(t);
  const session = await store.updateSession('s', {
    sessionRole: 'super_master_verifier',
    queuedTurns: [{ id: 'existing', prompt: 'must not run', attachments: [], createdBy: 'owner' }],
  });
  for (const method of ['POST', 'PATCH', 'DELETE', 'STEER']) {
    const response = await handleSessionQueue(request({
      method, itemId: method === 'STEER' ? 'existing' : '',
      body: { clientItemId: 'verifier', prompt: 'injection', queueCollapsed: true },
    }), { operation: method });
    assert.equal(response.status, 403, method);
  }
  assert.equal((await handleSessionQueue(request({ method: 'GET' }))).status, 200);
  assert.equal((await submitTurnForMember(store, session, { memberId: 'owner', role: 'owner' }, { prompt: 'injection' })).status, 403);
  await recoverHostQueues(store, 'home-pc');
  assert.equal(events.filter((e) => e.type === 'turn.start').length, 0);
  assert.equal((await store.getSession('s')).queuedTurns.length, 0);
});

for (const restriction of ['removed-author', 'verifier-archive']) {
  test(`committed outbox revalidates ${restriction} before heartbeat dispatch`, async (t) => {
    const { store, events } = await fixture(t);
    const first = await handleSubmitTurn(request({ body: { prompt: 'running' } }));
    await handleSessionQueue(request({ body: { prompt: 'successor', clientItemId: 'acl-retry' } }));
    const enqueue = store.enqueuePendingTurn.bind(store);
    store.enqueuePendingTurn = async () => { throw new Error('interrupted handoff'); };
    await handleAppendMessage(request({ host: 'home-pc', body: { turnId: first.jsonBody.turnId, content: 'done' } }));
    assert.equal((await store.getSession('s')).queueOutbox.length, 1);
    store.enqueuePendingTurn = enqueue;
    if (restriction === 'removed-author') {
      process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'other', role: 'owner', allowedHosts: ['*'] }]);
    } else await store.updateSession('s', { sessionRole: 'super_master_verifier' });
    const before = events.filter((e) => e.type === 'turn.start').length;
    await recoverHostQueues(store, 'home-pc');
    assert.equal(events.filter((e) => e.type === 'turn.start').length, before);
    assert.equal((await store.getSession('s')).queueOutbox.length, 0);
    assert.deepEqual((await store.getSession('s')).queueActiveTurns, {});
    assert.match((await store.getSession('s')).queueError, /authorized|permitted/);
    delete process.env.HUB_MEMBERS_JSON;
    await store.updateSession('s', { sessionRole: null });
    await recoverHostQueues(store, 'home-pc');
    assert.equal(events.filter((e) => e.type === 'turn.start').length, before);
  });
}

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType}: project room follow-up keeps polling delivery and rejects a later explicit rebinding`, async (t) => {
    const { store } = await fixture(t, adapterType);
    await store.upsertHost({
      hostId: 'home-pc', adapterType, workspaceTree: [{
        workspaceId: 'project', path: 'C:\\project', git: { repo: 'example-owner/web-agent-hub' },
      }],
    });
    await store.updateSession('s', {
      kind: 'room', participants: ['worker'], projectRepo: { repo: 'example-owner/web-agent-hub' },
      participantConfigs: { worker: { hostId: 'home-pc' } },
    });
    await dispatchTurnStartReliably(store, 'home-pc', {
      type: 'turn.start', sessionId: 's', turnId: 'followup',
      payload: { participantId: 'worker', workspacePath: 'C:\\project', member: { memberId: 'owner' } },
    });
    const pending = await handleListPendingTurns(request({ host: 'home-pc' }));
    assert.equal(pending.jsonBody.pendingTurns.length, 1, 'server follow-up retains project-derived routing');
    await store.updateSession('s', { participantConfigs: {
      worker: { hostId: 'home-pc', workspaceId: 'other', workspacePath: 'C:\\other' },
    } });
    assert.equal((await handleListPendingTurns(request({ host: 'home-pc' }))).jsonBody.pendingTurns.length, 0);
    assert.ok((await store.getSession('s')).queueOutbox[0].deniedAt);
  });

  test(`${adapterType}: live server verifier polls its exact run but archived or stale runs cannot`, async (t) => {
    const { store } = await fixture(t, adapterType);
    await store.updateSession('s', {
      isSuperMaster: true, sessionRole: 'super_master_verifier', verificationRunId: 'vr_live',
      targetWorkOrderId: 'wo_live', targetWorkOrderRoomId: 'parent',
    });
    await store.createWorkOrder('parent', {
      workOrderId: 'wo_live', verificationRunId: 'vr_live', verifierSessionId: 's',
      verifierHostId: 'home-pc', verificationStatus: 'verifying',
    });
    await dispatchTurnStartReliably(store, 'home-pc', {
      type: 'turn.start', sessionId: 's', turnId: 't_vr_live',
      payload: {
        isSuperMaster: true, executionMode: 'readonly', autoApprove: false,
        localEditPolicy: 'orchestrate_only', member: { memberId: 'owner' },
      },
    }, { requireDurability: true });
    assert.equal((await handleListPendingTurns(request({ host: 'home-pc' }))).jsonBody.pendingTurns.length, 1);
    assert.equal((await handleSubmitTurn(request({ body: { prompt: 'user injection' } }))).status, 403);
    await store.updateSession('s', { archivedAt: new Date().toISOString() });
    assert.equal((await handleListPendingTurns(request({ host: 'home-pc' }))).jsonBody.pendingTurns.length, 0);
    await store.updateSession('s', { archivedAt: null });
    assert.equal((await handleListPendingTurns(request({ host: 'home-pc' }))).jsonBody.pendingTurns.length, 0,
      'unarchiving cannot resurrect the denied verification run');
  });

  test(`${adapterType}: Steer preserves the original author and cannot launder revoked input through owner`, async (t) => {
    const { store, events } = await fixture(t, adapterType);
    await handleSubmitTurn(request({ body: { prompt: 'running' } }));
    await handleSessionQueue(request({ member: 'wife', body: { prompt: 'authored by wife', clientItemId: 'wife-steer' } }));
    const itemId = (await store.getSession('s')).queuedTurns[0].id;
    await store.saveAgentNode({ agentId: 'home-pc', allowedMembers: ['owner'] });
    const before = events.filter((e) => e.type === 'turn.start').length;
    const response = await handleSessionQueue(request({ itemId }), { operation: 'STEER' });
    assert.equal(response.status, 403);
    assert.equal(events.filter((e) => e.type === 'turn.start').length, before);
    assert.equal((await store.getSession('s')).queuedTurns.length, 0);
  });

  test(`${adapterType}: authorized cross-member Steer keeps the original member and approval policy`, async (t) => {
    const { store, events } = await fixture(t, adapterType);
    await handleSubmitTurn(request({ body: { prompt: 'running' } }));
    await handleSessionQueue(request({ member: 'wife', body: {
      prompt: 'wife policy', clientItemId: 'original-policy', executionMode: 'hitl',
    } }));
    const itemId = (await store.getSession('s')).queuedTurns[0].id;
    assert.equal((await handleSessionQueue(request({ itemId }), { operation: 'STEER' })).status, 202);
    const steer = events.filter((e) => e.type === 'turn.start').at(-1);
    assert.equal(steer.payload.member.memberId, 'wife');
    assert.equal(steer.payload.deliveryMode, 'steer');
    assert.equal(steer.payload.member.approvalPolicy, require('../src/lib/auth').findMemberById('wife').approvalPolicy);
    assert.equal(steer.payload.autoApprove, false);
  });

  for (const cleanupFails of [false, true]) {
    test(`${adapterType}: Stop wins a late pending write with cleanup failure=${cleanupFails}`, async (t) => {
      const { store, events } = await fixture(t, adapterType);
      const enqueue = store.enqueuePendingTurn.bind(store);
      const ack = store.ackPendingTurn.bind(store);
      let stoppedTurnId;
      store.enqueuePendingTurn = async (...args) => {
        stoppedTurnId = args[1];
        assert.equal((await handleStopSession(request())).status, 200);
        if (cleanupFails) store.ackPendingTurn = async () => { throw new Error('cancel delete unavailable'); };
        return enqueue(...args);
      };
      if (cleanupFails) {
        await assert.rejects(handleSubmitTurn(request({ body: { prompt: 'stopped before persistence' } })), /cancel delete unavailable/);
        assert.ok((await store.getSession('s')).queueOutbox[0].deniedAt);
      } else {
        await handleSubmitTurn(request({ body: { prompt: 'stopped before persistence' } }));
      }
      assert.deepEqual((await handleListPendingTurns(request({ host: 'home-pc' }))).jsonBody.pendingTurns, []);
      assert.equal(events.filter((e) => e.type === 'turn.start').length, 0);
      store.ackPendingTurn = ack;
      store.enqueuePendingTurn = enqueue;
      await handleSessionQueue(request({ body: { prompt: 'after stop', clientItemId: 'after-stop' } }));
      assert.equal((await store.getSession('s')).queuedTurns.length, 1, 'busy host cancellation remains active');
      await recoverHostQueues(store, 'home-pc', { idle: true });
      await recoverHostQueues(store, 'home-pc', { idle: true });
      assert.equal(await store.getPendingTurn('home-pc', stoppedTurnId), null);
      assert.equal((await store.getSession('s')).queuedTurns.length, 0);
      assert.equal(events.filter((e) => e.type === 'turn.start').length, 1);
      assert.equal(events.filter((e) => e.type === 'turn.start')[0].payload.prompt, 'after stop');
    });
  }

  test(`${adapterType}: ACK racing pending persistence suppresses realtime without terminalizing the accepted turn`, async (t) => {
    const { store, events } = await fixture(t, adapterType);
    const enqueue = store.enqueuePendingTurn.bind(store);
    let acknowledged;
    store.enqueuePendingTurn = async (...args) => {
      const saved = await enqueue(...args);
      if (!acknowledged) {
        acknowledged = saved.turnId;
        const ack = request({ host: 'home-pc' });
        ack.params.turnId = saved.turnId;
        assert.equal((await handleAckPendingTurn(ack)).status, 200);
      }
      return saved;
    };
    const first = await handleSubmitTurn(request({ body: { prompt: 'already accepted via polling' } }));
    assert.equal(first.status, 202);
    assert.ok((await store.getSession('s')).queueActiveTurns[acknowledged].deliveredAt);
    assert.equal((await store.getSession('s')).queueOutbox.length, 0);
    assert.equal(events.filter((e) => e.type === 'turn.start').length, 0);
    await handleSessionQueue(request({ body: { prompt: 'wait for accepted turn', clientItemId: 'wait' } }));
    assert.equal((await store.getSession('s')).queuedTurns.length, 1);
    await handleAppendMessage(request({ host: 'home-pc', body: { turnId: acknowledged, content: 'done' } }));
    assert.equal((await store.getSession('s')).queuedTurns.length, 0);
    assert.equal(events.filter((e) => e.type === 'turn.start').length, 1);
  });

  for (const window of ['pending-write', 'completion-cas']) {
    test(`${adapterType}: persisted denial wins concurrent ${window} even after ACL restoration`, async (t) => {
      const { store, events } = await fixture(t, adapterType);
      await store.upsertHost({
        hostId: 'home-pc', adapterType, workspaceTree: [{ workspaceId: 'private', path: 'C:\\private' }],
      });
      await store.saveAgentNode({ agentId: 'home-pc', allowedMembers: ['wife'] });
      await store.updateSession('s', { workspaceId: 'private', workspacePath: 'C:\\private' });
      let interrupted = false;
      let deniedTurnId;
      async function rejectDuringHandoff() {
        interrupted = true;
        deniedTurnId = (await store.getSession('s')).queueOutbox[0].turnId;
        await store.saveAgentNode({
          agentId: 'home-pc', allowedMembers: ['wife'], hiddenWorkspaces: { wife: ['private'] },
        });
        const poll = await handleListPendingTurns(request({ host: 'home-pc' }));
        assert.deepEqual(poll.jsonBody.pendingTurns, []);
        assert.ok((await store.getSession('s')).queueOutbox[0].deniedAt);
        await store.saveAgentNode({ agentId: 'home-pc', allowedMembers: ['wife'], hiddenWorkspaces: {} });
      }
      if (window === 'pending-write') {
        const enqueue = store.enqueuePendingTurn.bind(store);
        store.enqueuePendingTurn = async (...args) => {
          const result = await enqueue(...args);
          if (!interrupted) await rejectDuringHandoff();
          return result;
        };
      } else {
        const mutate = store.mutateSession.bind(store);
        store.mutateSession = async (id, mutator) => {
          // Preview only to identify the exact handoff-removal CAS, then run the
          // real mutator again against the concurrently terminalized session.
          const before = await store.getSession(id);
          const outcome = await mutator(structuredClone(before));
          if (!interrupted && before.queueOutbox?.length && outcome?.patch?.queueOutbox?.length === 0) {
            await rejectDuringHandoff();
          }
          return mutate(id, mutator);
        };
      }
      await handleSubmitTurn(request({ member: 'wife', body: { prompt: 'denied original' } }));
      assert.ok(interrupted);
      assert.equal(await store.getPendingTurn('home-pc', deniedTurnId), null);
      assert.deepEqual((await handleListPendingTurns(request({ host: 'home-pc' }))).jsonBody.pendingTurns, []);
      assert.equal((await store.getSession('s')).queueOutbox.length, 0);
      assert.deepEqual((await store.getSession('s')).queueActiveTurns, {});
      const originalSends = events.filter((event) => event.type === 'turn.start' && event.turnId === deniedTurnId);
      assert.equal(originalSends.length, window === 'pending-write' ? 0 : 1,
        'no realtime publication after the denial was persisted');
      await handleSessionQueue(request({ body: { prompt: 'authorized successor', clientItemId: 'successor' } }));
      assert.equal((await store.getSession('s')).queuedTurns.length, 0);
      assert.equal(events.filter((event) => event.type === 'turn.start').at(-1).payload.prompt, 'authorized successor');
    });
  }

  test(`${adapterType}: accepted pending write with lost response is cancelled durably after workspace revocation`, async (t) => {
    const { store, events } = await fixture(t, adapterType);
    await store.upsertHost({
      hostId: 'home-pc', adapterType, workspaceTree: [{ workspaceId: 'private', path: 'C:\\private' }],
    });
    await store.saveAgentNode({ agentId: 'home-pc', allowedMembers: ['wife'] });
    await store.updateSession('s', { workspaceId: 'private', workspacePath: 'C:\\private' });
    const enqueue = store.enqueuePendingTurn.bind(store);
    store.enqueuePendingTurn = async (...args) => {
      await enqueue(...args);
      throw new Error('accepted pending write; response lost');
    };
    await assert.rejects(handleSubmitTurn(request({ member: 'wife', body: { prompt: 'revoked input' } })), /response lost/);
    const ref = (await store.getSession('s')).queueOutbox[0];
    const pendingSnapshot = await store.listPendingTurns('home-pc');
    store.enqueuePendingTurn = enqueue;
    assert.equal((await handleListPendingTurns(request({ host: 'home-pc' }))).jsonBody.pendingTurns.length, 1);
    await store.saveAgentNode({
      agentId: 'home-pc', allowedMembers: ['wife'], hiddenWorkspaces: { wife: ['private'] },
    });
    assert.equal((await handleListPendingTurns(request({ host: 'home-pc' }))).jsonBody.pendingTurns.length, 0,
      'polling reauthorizes before recovery has run');
    const ack = store.ackPendingTurn.bind(store);
    store.ackPendingTurn = async () => { throw new Error('pending delete unavailable'); };
    await recoverHostQueues(store, 'home-pc');
    const denied = await store.getSession('s');
    assert.ok(denied.queueOutbox[0].deniedAt, 'terminal denial survives failed pending cancellation');
    assert.ok(await store.getPendingTurn('home-pc', ref.turnId));
    assert.ok(await store.getQueueOutbox('s', ref.outboxId), 'reference and payload retained for cancellation retry');
    assert.match(denied.queueError, /pending delete unavailable/);
    await store.saveAgentNode({ agentId: 'home-pc', allowedMembers: ['wife'], hiddenWorkspaces: {} });
    assert.equal((await handleListPendingTurns(request({ host: 'home-pc' }))).jsonBody.pendingTurns.length, 0,
      'restoring ACL cannot resurrect a terminally denied pending turn');
    store.ackPendingTurn = ack;
    await recoverHostQueues(store, 'home-pc');
    const terminal = await store.getSession('s');
    assert.equal(terminal.queueOutbox.length, 0);
    assert.deepEqual(terminal.queueActiveTurns, {});
    assert.equal(await store.getPendingTurn('home-pc', ref.turnId), null);
    assert.equal(await store.getQueueOutbox('s', ref.outboxId), null);
    assert.equal((await handleListPendingTurns(request({ host: 'home-pc' }))).jsonBody.pendingTurns.length, 0);
    const list = store.listPendingTurns.bind(store);
    store.listPendingTurns = async () => pendingSnapshot;
    assert.equal((await handleListPendingTurns(request({ host: 'home-pc' }))).jsonBody.pendingTurns.length, 0,
      'a poll snapshot racing terminal cleanup cannot return the removed turn');
    store.listPendingTurns = list;
    assert.equal(events.filter((e) => e.type === 'turn.start').length, 0);
    assert.equal((await handleSessionQueue(request({ member: 'wife', body: { prompt: 'successor', clientItemId: 'next' } }))).status, 201);
    assert.equal(events.filter((e) => e.type === 'turn.start').length, 1);
  });

  test(`${adapterType}: project-matched workspace remains routable without an explicit participant path`, async (t) => {
    const { store, events } = await fixture(t, adapterType);
    await store.upsertHost({
      hostId: 'home-pc', adapterType, workspaceTree: [{
        workspaceId: 'private', path: 'C:\\private', git: { repo: 'example-owner/web-agent-hub' },
      }],
    });
    await store.updateSession('s', {
      kind: 'room', participants: ['worker'], leadHostId: 'worker',
      projectRepo: { repo: 'example-owner/web-agent-hub' },
      participantConfigs: { worker: { hostId: 'home-pc' } },
    });
    const response = await handleSubmitTurn(request({ body: { prompt: 'project default' } }));
    assert.equal(response.status, 202);
    assert.equal(events.filter((e) => e.type === 'turn.start').length, 1);
    assert.equal(events.find((e) => e.type === 'turn.start').payload.workspacePath, 'C:\\private');
  });

  for (const restriction of ['workspace-revoked', 'workspace-removed', 'participant-removed', 'participant-rebound', 'workspace-cleared', 'workspace-id-rebound', 'host-removed']) {
    test(`${adapterType}: committed room outbox terminates after ${restriction} without blocking successors`, async (t) => {
      const { store, events } = await fixture(t, adapterType);
      await store.upsertHost({
        hostId: 'home-pc', adapterType, lastSeen: new Date().toISOString(),
        workspaceTree: [{ workspaceId: 'private', path: 'C:\\private', title: 'Private' }],
      });
      await store.saveAgentNode({ agentId: 'home-pc', allowedMembers: ['wife'] });
      await store.updateSession('s', {
        kind: 'room', participants: ['worker'], leadHostId: 'worker',
        participantConfigs: { worker: { hostId: 'home-pc', workspaceId: 'private', workspacePath: 'C:\\private' } },
      });
      const enqueue = store.enqueuePendingTurn.bind(store);
      store.enqueuePendingTurn = async () => { throw new Error('interrupted handoff'); };
      await assert.rejects(handleSubmitTurn(request({ member: 'wife', body: { prompt: 'must not recover' } })), /interrupted handoff/);
      const before = events.filter((e) => e.type === 'turn.start').length;
      assert.equal((await store.getSession('s')).queueOutbox.length, 1);
      store.enqueuePendingTurn = enqueue;
      if (restriction === 'workspace-revoked') await store.saveAgentNode({
        agentId: 'home-pc', allowedMembers: ['wife'], hiddenWorkspaces: { wife: ['private'] },
      });
      if (restriction === 'workspace-removed') await store.upsertHost({ hostId: 'home-pc', workspaceTree: [] });
      if (restriction === 'participant-removed') await store.updateSession('s', { participants: [] });
      if (restriction === 'participant-rebound') await store.updateSession('s', {
        participantConfigs: { worker: { hostId: 'home-pc', workspaceId: 'different', workspacePath: 'C:\\different' } },
      });
      if (restriction === 'workspace-cleared') await store.updateSession('s', {
        participantConfigs: { worker: { hostId: 'home-pc' } },
      });
      if (restriction === 'workspace-id-rebound') {
        await store.upsertHost({
          hostId: 'home-pc', workspaceTree: [{ workspaceId: 'renamed', path: 'C:\\private' }],
        });
        await store.updateSession('s', {
          participantConfigs: { worker: { hostId: 'home-pc', workspaceId: 'renamed', workspacePath: 'C:\\private' } },
        });
      }
      if (restriction === 'host-removed') await store.deleteHost('home-pc');
      // Another current participant on this host may trigger the recovery sweep.
      const { drainSessionQueue } = require('../src/functions/sessionQueue');
      await drainSessionQueue(store, 's');
      const terminal = await store.getSession('s');
      assert.equal(events.filter((e) => e.type === 'turn.start').length, before);
      assert.equal(terminal.queueOutbox.length, 0);
      assert.deepEqual(terminal.queueActiveTurns, {});
      assert.match(terminal.queueError, /authorized|permitted/);
      assert.equal(terminal.activeHopChain?.stopped ?? true, true);
      assert.equal((await store.listQueueOutboxes('s')).some((record) => record.outboxId.startsWith('ob_')), false);
      await store.upsertHost({
        hostId: 'home-pc', adapterType, lastSeen: new Date().toISOString(),
        workspaceTree: [{ workspaceId: 'private', path: 'C:\\private' }],
      });
      await store.saveAgentNode({ agentId: 'home-pc', allowedMembers: ['wife'], hiddenWorkspaces: {} });
      await store.updateSession('s', {
        participants: ['worker'],
        participantConfigs: { worker: { hostId: 'home-pc', workspaceId: 'private', workspacePath: 'C:\\private' } },
      });
      const successor = await handleSessionQueue(request({ member: 'wife', body: { prompt: 'successor', clientItemId: 'next' } }));
      assert.equal(successor.status, 201);
      assert.equal((await store.getSession('s')).queuedTurns.length, 0);
      assert.equal(events.filter((e) => e.type === 'turn.start').length, before + 1);
    });
  }
}

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType}: crash after normal-submit reservation recovers original dispatch before queued successor`, async (t) => {
    const { store, events } = await fixture(t, adapterType);
    const mutate = store.mutateSession.bind(store);
    let crash = true;
    store.mutateSession = async (id, mutator) => {
      let reservation = false;
      const result = await mutate(id, async (latest) => {
        const outcome = await mutator(latest);
        reservation = Boolean(outcome?.patch?.queueDispatch?.inputOutboxId
          || (outcome?.patch?.queueActiveTurns && !outcome.patch.queueOutbox));
        return outcome;
      });
      if (crash && reservation) { crash = false; throw new Error('crash after reservation'); }
      return result;
    };
    await assert.rejects(handleSubmitTurn(request({ body: { prompt: 'original' } })), /crash after reservation/);
    const interrupted = await store.getSession('s');
    if (interrupted.queueDispatch) await store.updateSession('s', {
      queueDispatch: { ...interrupted.queueDispatch, leaseExpiresAt: new Date(0).toISOString() },
    });
    await handleSessionQueue(request({ body: { prompt: 'successor', clientItemId: 'after-crash' } }));
    await Promise.all(Array.from({ length: 3 }, () => recoverHostQueues(store, 'home-pc', { idle: true })));
    const sends = events.filter((e) => e.type === 'turn.start');
    assert.equal(sends.length, 1);
    assert.equal(sends[0].payload.prompt, 'original');
    await handleAppendMessage(request({ host: 'home-pc', body: { turnId: sends[0].turnId, content: 'done' } }));
    assert.equal((await store.getSession('s')).queuedTurns.length, 0);
    assert.equal(events.filter((e) => e.type === 'turn.start').length, 2);
    assert.equal((await store.listQueueOutboxes('s')).length, 0);
  });
}

test('host ACK survives pending deletion and prevents a repeated outbox handoff after interruption', async (t) => {
  const { store, events } = await fixture(t);
  const first = await handleSubmitTurn(request({ body: { prompt: 'running' } }));
  await handleSessionQueue(request({ body: { prompt: 'successor', clientItemId: 'acked' } }));
  const mutate = store.mutateSession.bind(store);
  let interrupt = true;
  store.mutateSession = (id, mutator) => mutate(id, async (latest) => {
    const outcome = await mutator(latest);
    if (interrupt && latest.queueOutbox?.length && outcome?.patch?.queueOutbox?.length === 0) {
      throw new Error('interrupted reference cleanup');
    }
    return outcome;
  });
  await handleAppendMessage(request({ host: 'home-pc', body: { turnId: first.jsonBody.turnId, content: 'done' } }));
  const session = await store.getSession('s');
  const ref = session.queueOutbox[0];
  assert.ok(await store.getPendingTurn('home-pc', ref.turnId));
  const ackRequest = request({ host: 'home-pc' });
  ackRequest.params.turnId = ref.turnId;
  assert.equal((await handleAckPendingTurn(ackRequest)).status, 200);
  assert.equal(await store.getPendingTurn('home-pc', ref.turnId), null);
  assert.ok((await store.getSession('s')).queueActiveTurns[ref.turnId].deliveredAt);
  interrupt = false;
  await recoverHostQueues(store, 'home-pc');
  assert.equal((await store.getSession('s')).queueOutbox.length, 0);
  assert.equal(events.filter((e) => e.type === 'turn.start' && e.turnId === ref.turnId).length, 1);
});

test('direct session terminal completion clears prior orphaned queueActiveTurns and drains queued successor', async (t) => {
  const { store, events } = await fixture(t);
  const current = await handleSubmitTurn(request({ body: { prompt: 'current turn' } }));
  const currentTurnId = current.jsonBody.turnId;
  // Inject a legacy orphan active turn (no createdAt/deliveredAt) and an older timestamped orphan.
  const olderTs = new Date(Date.now() - 10 * 60000).toISOString();
  await store.updateSession('s', {
    queueActiveTurns: {
      ...(await store.getSession('s')).queueActiveTurns,
      t_q_legacydeadbeef: { hostId: 'home-pc' },
      t_1700000000000_old: { hostId: 'home-pc', createdAt: olderTs },
    },
  });
  const queued = await handleSessionQueue(request({ body: { prompt: 'next queued', clientItemId: 'orphan-drain' } }));
  assert.equal(queued.status, 201);
  assert.equal((await store.getSession('s')).queuedTurns.length, 1);

  const appended = await handleAppendMessage(request({
    host: 'home-pc',
    body: { turnId: currentTurnId, content: 'finished' },
  }));
  assert.equal(appended.status, 201);
  const after = await store.getSession('s');
  assert.equal(after.queuedTurns.length, 0);
  assert.equal(after.queueActiveTurns.t_q_legacydeadbeef, undefined);
  assert.equal(after.queueActiveTurns.t_1700000000000_old, undefined);
  assert.equal(events.filter((e) => e.type === 'turn.start' && e.payload.prompt === 'next queued').length, 1);
});

test('busy host heartbeat reclaims idle sessions only after grace and a second idle observation', async (t) => {
  const { store, events } = await fixture(t);
  await store.createSession({
    sessionId: 's2',
    hostId: 'home-pc',
    title: 'Active session',
    ownerMemberId: 'example-owner',
    createdBy: 'example-owner',
    allowedMemberIds: ['example-owner'],
  });
  const now = Date.now();
  const oldIso = new Date(now - 60000).toISOString();
  const recentIso = new Date(now - 2000).toISOString();
  await store.updateSession('s', {
    queueActiveTurns: {
      t_q_orphan_old: { hostId: 'home-pc', createdAt: oldIso },
      t_q_too_fresh: { hostId: 'home-pc', createdAt: recentIso },
    },
  });
  await store.updateSession('s2', {
    queueActiveTurns: {
      t_q_still_running: { hostId: 'home-pc', createdAt: oldIso },
    },
  });
  await handleSessionQueue(request({ body: { prompt: 'queued behind orphan', clientItemId: 'hb-idle' } }));

  await recoverHostQueues(store, 'home-pc', {
    idle: false,
    activeSessionIds: new Set(['s2']),
    activeTurnIds: new Set(['t_q_still_running']),
    now,
  });
  let s1 = await store.getSession('s');
  let s2 = await store.getSession('s2');
  assert.equal(s1.queueActiveTurns.t_q_orphan_old.idleObservedAt, new Date(now).toISOString());
  assert.equal(s1.queueActiveTurns.t_q_too_fresh.idleObservedAt, undefined);
  assert.ok(s1.queueActiveTurns.t_q_too_fresh);
  assert.ok(s2.queueActiveTurns.t_q_still_running);
  assert.equal(s1.queuedTurns.length, 1);

  await recoverHostQueues(store, 'home-pc', {
    idle: false,
    activeSessionIds: new Set(['s2']),
    activeTurnIds: new Set(['t_q_still_running']),
    now: now + 25000,
  });
  s1 = await store.getSession('s');
  assert.equal(s1.queueActiveTurns.t_q_orphan_old, undefined);
  assert.ok(s1.queueActiveTurns.t_q_too_fresh);
  assert.equal(s1.queuedTurns.length, 1);
  for (const offset of [60000, 84999]) {
    await recoverHostQueues(store, 'home-pc', { activeSessionIds: ['s2'], now: now + offset });
    assert.ok((await store.getSession('s')).queueActiveTurns.t_q_too_fresh);
  }
  await recoverHostQueues(store, 'home-pc', { activeSessionIds: ['s2'], now: now + 85000 });
  s1 = await store.getSession('s');
  assert.equal(s1.queueActiveTurns.t_q_too_fresh, undefined);
  assert.equal(s1.queuedTurns.length, 1, 'orphan reclaim pauses interactive queue instead of blindly draining');
  assert.equal(s1.queuePaused?.reason, 'orphan');
  assert.equal(events.filter((e) => e.type === 'turn.start' && e.payload.prompt === 'queued behind orphan').length, 0);
  await handleSessionQueue(request({ body: { action: 'skip_and_continue' } }), { operation: 'RECOVER' });
  assert.equal((await store.getSession('s')).queuedTurns.length, 0);
  assert.equal(events.filter((e) => e.type === 'turn.start' && e.payload.prompt === 'queued behind orphan').length, 1);
});

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType}: first idle worker heartbeat protects draining sessions even past restart drain grace`, async (t) => {
    const { store } = await fixture(t, adapterType);
    const now = Date.now();
    await store.updateSession('s', { queueActiveTurns: {
      draining: { hostId: 'home-pc', createdAt: new Date(now - 50 * 60000).toISOString(),
        idleObservedAt: new Date(now - 60000).toISOString() },
    } });
    const response = await handleHostHeartbeat(request({ host: 'home-pc', body: {
      busy: false, activeTurnsCount: 0, activeTurnIds: [], activeSessionIds: ['s'],
      startedAt: new Date(now).toISOString(), adapterType,
    } }));
    assert.equal(response.status, 200);
    const active = (await store.getSession('s')).queueActiveTurns.draining;
    assert.ok(active);
    assert.equal(active.idleObservedAt, undefined);
    assert.equal((await store.listMessages('s', 500)).length, 0);
  });

  test(`${adapterType}: by-turn drain protects only its own session and expires after the restart window`, async (t) => {
    const { store } = await fixture(t, adapterType);
    const { reportedTurnState, isWorkOrderTurnOrphaned } = require('../src/lib/turnLiveness');
    const { appendOrphanReason } = require('../src/lib/hostRestartRecovery');
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const startedAt = new Date(now - 10 * 60_000).toISOString();
    const turn = { turnId: 'lost', status: 'running', startedAt: new Date(now - 53 * 60_000).toISOString() };
    await store.updateSession('s', { queueActiveTurns: { lost: { hostId: 'home-pc', createdAt: turn.startedAt } } });
    for (const withSibling of [true, false]) {
      for (let i = 0; i < 3; i++) {
        now += 15_000;
        const response = await handleHostHeartbeat(request({ host: 'home-pc', body: {
          adapterType, startedAt, busy: true, activeTurnsCount: Number(withSibling), queuedTurnsCount: 0,
          activeSessionIds: withSibling ? ['old', 'live'] : ['old'], drainingSessionIds: ['old'],
          activeTurnIds: withSibling ? ['current'] : [], turnInventoryComplete: false, turnActivity: [],
        } }));
        assert.equal(response.status, 200);
      }
      const host = await store.getHost('home-pc');
      assert.equal(host.draining, false);
      assert.deepEqual(host.drainingSessionIds, ['old']);
      assert.equal(host.turnInventory.length, 3);
      for (const execSessionId of ['old', 's']) {
        const node = { ...turn, execSessionId };
        assert.equal(reportedTurnState(host, turn.turnId, now, execSessionId), execSessionId === 'old' ? 'unknown' : 'absent');
        assert.equal(isWorkOrderTurnOrphaned(host, node, now), execSessionId !== 'old');
        assert.equal(appendOrphanReason(node, host, now), execSessionId === 'old' ? '' : 'host_restart');
      }
      const later = Date.parse(startedAt) + 60 * 60_000;
      const expired = { ...host, lastSeenAt: new Date(later).toISOString(),
        turnInventory: host.turnInventory.map((sample) => ({ ...sample, at: sample.at + later - now })) };
      assert.equal(isWorkOrderTurnOrphaned(expired, { ...turn, execSessionId: 'old' }, later), true);
    }
    assert.equal((await store.listMessages('s', 10))[0]?.failurePhase, 'orphan');
  });

  test(`${adapterType}: only a bounded named drain protects an absent queue turn, not a shutdown or a live turn`, async (t) => {
    const { store } = await fixture(t, adapterType);
    const now = Date.now();
    const startedAt = new Date(now - 61 * 60_000).toISOString();
    const createdAt = new Date(now - 65 * 60_000).toISOString();
    await store.updateSession('s', { queueActiveTurns: { old: { hostId: 'home-pc', createdAt } } });
    const beat = (overrides) => handleHostHeartbeat(request({ host: 'home-pc', body: {
      adapterType, startedAt, busy: true, activeTurnsCount: 0, queuedTurnsCount: 0, activeTurnIds: [],
      activeSessionIds: ['s'], drainingSessionIds: ['s'], turnInventoryComplete: false, ...overrides,
    } }));
    await beat({ draining: true });
    await beat({ activeTurnsCount: 1, activeTurnIds: ['old'] });
    assert.ok((await store.getSession('s')).queueActiveTurns.old);
    await beat({});
    assert.equal((await store.listMessages('s', 10))[0]?.interruption?.reason, 'worker_restart');
  });

  test(`${adapterType}: named drain or unscoped incomplete inventory exempts pre-restart turns until drain finishes`, async (t) => {
    const { store } = await fixture(t, adapterType);
    const now = Date.now();
    const createdAt = new Date(now - 50 * 60000).toISOString();
    await store.updateSession('s', {
      queueActiveTurns: {
        t_draining_old: { hostId: 'home-pc', createdAt, idleObservedAt: new Date(now - 60000).toISOString() },
      },
    });

    // New worker is busy running another session while an older worker drains (turnInventoryComplete=false).
    for (const body of [
      {
        busy: true,
        activeTurnsCount: 1,
        queuedTurnsCount: 0,
        activeSessionIds: ['s_other', 's'],
        drainingSessionIds: ['s'],
        activeTurnIds: ['t_new_other'],
        turnInventoryComplete: false,
        turnActivity: [{ turnId: 't_new_other', lastActivityAt: now }],
        startedAt: new Date(now - 5 * 60000).toISOString(),
        adapterType,
      },
      {
        busy: true,
        activeTurnsCount: 1,
        queuedTurnsCount: 0,
        activeSessionIds: ['s_other'],
        drainingSessionIds: [],
        activeTurnIds: ['t_new_other'],
        turnInventoryComplete: false,
        turnActivity: [{ turnId: 't_new_other', lastActivityAt: now }],
        startedAt: new Date(now - 5 * 60000).toISOString(),
        adapterType,
      },
    ]) {
      const response = await handleHostHeartbeat(request({ host: 'home-pc', body }));
      assert.equal(response.status, 200);
      const active = (await store.getSession('s')).queueActiveTurns.t_draining_old;
      assert.ok(active, 'turn must survive while host reports active draining or incomplete turn inventory');
      assert.equal(active.idleObservedAt, undefined, 'stale idle observation must clear while draining');
      assert.equal((await store.listMessages('s', 500)).length, 0);
    }

    // Stored host record must also preserve turnInventoryComplete=false so turnLiveness & appendOrphanReason stay fail-closed.
    const { reportedTurnState, isWorkOrderTurnOrphaned } = require('../src/lib/turnLiveness');
    const { appendOrphanReason } = require('../src/lib/hostRestartRecovery');
    for (let i = 0; i < 3; i += 1) {
      await handleHostHeartbeat(request({ host: 'home-pc', body: {
        busy: true,
        activeTurnsCount: 1,
        queuedTurnsCount: 0,
        activeSessionIds: ['s_other'],
        drainingSessionIds: [],
        activeTurnIds: ['t_new_other'],
        turnInventoryComplete: false,
        turnActivity: [{ turnId: 't_new_other', lastActivityAt: Date.now() }],
        startedAt: new Date(now - 5 * 60000).toISOString(),
        adapterType,
      } }));
    }
    const storedIncomplete = await store.getHost('home-pc');
    assert.equal(storedIncomplete.turnInventoryComplete, false);
    assert.equal(storedIncomplete.turnInventory, null);
    assert.equal(reportedTurnState(storedIncomplete, 't_draining_old', Date.now()), 'unknown');
    assert.equal(reportedTurnState(storedIncomplete, 't_new_other', Date.now()), 'active');
    assert.equal(
      isWorkOrderTurnOrphaned(storedIncomplete, { turnId: 't_draining_old', status: 'running', startedAt: createdAt }, Date.now()),
      false,
    );
    assert.equal(
      appendOrphanReason({ turnId: 't_draining_old', startedAt: createdAt }, storedIncomplete, Date.now()),
      '',
    );

    // Once draining completes with turnInventoryComplete=true, stored flag updates and genuine orphans reclaim.
    const completeResp = await handleHostHeartbeat(request({ host: 'home-pc', body: {
      busy: true,
      activeTurnsCount: 1,
      queuedTurnsCount: 0,
      activeSessionIds: ['s_other'],
      drainingSessionIds: [],
      activeTurnIds: ['t_new_other'],
      turnInventoryComplete: true,
      turnActivity: [{ turnId: 't_new_other', lastActivityAt: Date.now() }],
      startedAt: new Date(now - 5 * 60000).toISOString(),
      adapterType,
    } }));
    assert.equal(completeResp.status, 200);
    assert.equal((await store.getHost('home-pc')).turnInventoryComplete, true);
    const messages = await store.listMessages('s', 500);
    assert.equal(messages.length, 1, 'post-drain complete heartbeat past restart drain grace must still reclaim genuine orphan');
    assert.equal(messages[0].failurePhase, 'orphan');

    // Subsequent legacy heartbeat omitting turnInventoryComplete clears the stored boolean to null.
    await handleHostHeartbeat(request({ host: 'home-pc', body: {
      busy: false, activeTurnsCount: 0, queuedTurnsCount: 0,
      activeSessionIds: [], drainingSessionIds: [], activeTurnIds: [],
      startedAt: new Date(now - 5 * 60000).toISOString(), adapterType,
    } }));
    assert.equal((await store.getHost('home-pc')).turnInventoryComplete, null);
  });
}

test('incomplete or unidentified drain activity is not idle proof for any Super Master turn', async (t) => {
  const { store } = await fixture(t);
  const old = new Date(Date.now() - 120 * 60000).toISOString();
  const source = await store.appendMessage('s', {
    role: 'system', hidden: true, superMasterVerificationMeta: { kind: 'work_order_followup' },
  });
  for (const activity of [{ draining: true, activeSessionIds: [] },
    { busy: false, activeSessionIds: [], activeTurnIds: undefined },
    { busy: true, activeSessionIds: [] },
    { busy: true, activeSessionIds: ['other'] },
    { activeSessionIds: Array.from({ length: 200 }, (_, i) => `other_${i}`) },
    { activeTurnsCount: 1, drainingSessionIds: ['other'], activeSessionIds: ['other'] },
    { queuedTurnsCount: 1, activeSessionIds: ['other'] },
    { drainingSessionIds: ['s'], activeSessionIds: [...Array.from({ length: 200 }, (_, i) => `other_${i}`), 's'] }]) {
    await store.updateSession('s', {
      isSuperMaster: true, sessionRole: 'super_master',
      queueActiveTurns: { user: { hostId: 'home-pc', createdAt: old, idleObservedAt: old } },
      superMasterActiveTurns: {
        user: { hostId: 'home-pc', startedAt: old, runnerEpoch: 1 },
        t_followup_split: { hostId: 'home-pc', startedAt: old, runnerEpoch: 1, idleObservedAt: old, sourceMessageId: source.messageId },
      },
    });
    const response = await handleHostHeartbeat(request({ host: 'home-pc', body: {
      busy: true, activeTurnIds: [], activeTurnsCount: 0, ...activity,
    } }));
    assert.equal(response.status, 200);
    const current = await store.getSession('s');
    assert.ok(current.queueActiveTurns.user && current.superMasterActiveTurns.t_followup_split);
    assert.equal(current.queueActiveTurns.user.idleObservedAt, undefined);
    assert.equal(current.superMasterActiveTurns.t_followup_split.idleObservedAt, undefined);
  }
});

for (const active of [{ activeSessionIds: ['s'] }, { activeSessionIds: [], activeTurnIds: ['orphan'] }]) {
  test(`transient idle observation resets on resumed activity ${JSON.stringify(active)}`, async (t) => {
    const { store } = await fixture(t);
    const now = Date.now();
    await store.updateSession('s', { queueActiveTurns: {
      orphan: { hostId: 'home-pc', createdAt: new Date(now - 60000).toISOString() },
    } });
    await recoverHostQueues(store, 'home-pc', { idle: true, now });
    assert.equal((await store.getSession('s')).queueActiveTurns.orphan.idleObservedAt, new Date(now).toISOString());
    await recoverHostQueues(store, 'home-pc', { idle: true, now: now + 30000, ...active });
    assert.equal((await store.getSession('s')).queueActiveTurns.orphan.idleObservedAt, undefined);
    await recoverHostQueues(store, 'home-pc', { idle: true, activeSessionIds: [], now: now + 60000 });
    assert.equal((await store.getSession('s')).queueActiveTurns.orphan.idleObservedAt, new Date(now + 60000).toISOString());
    await recoverHostQueues(store, 'home-pc', { idle: true, activeSessionIds: [], now: now + 84999 });
    assert.equal((await store.listMessages('s', 500)).length, 0);
    await recoverHostQueues(store, 'home-pc', { idle: true, activeSessionIds: [], now: now + 85000 });
    assert.equal((await store.getSession('s')).queueActiveTurns.orphan, undefined);
    const receipts = await store.listMessages('s', 500);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].status, 'failed');
  });
}

test('zero injected confirmation window still requires two idle observations and does not resurrect settled turns', async (t) => {
  const { store } = await fixture(t);
  const now = Date.now();
  await store.updateSession('s', { queueActiveTurns: { legacy: { hostId: 'home-pc' } } });
  await recoverHostQueues(store, 'home-pc', { idle: true, now, orphanIdleConfirmMs: 0 });
  assert.equal((await store.getSession('s')).queueActiveTurns.legacy.idleObservedAt, new Date(now).toISOString());
  await recoverHostQueues(store, 'home-pc', { idle: true, now, orphanIdleConfirmMs: 0 });
  assert.equal((await store.getSession('s')).queueActiveTurns.legacy, undefined);
  assert.equal((await store.listMessages('s', 500)).length, 1);
});

test('busy host heartbeat without activeSessionIds reclaims orphan older than hostStartedAt by drain grace', async (t) => {
  const { store, events } = await fixture(t);
  const now = Date.now();
  const preRestartIso = new Date(now - 50 * 60000).toISOString();
  const hostStartedAt = new Date(now - 10 * 60000).toISOString();
  await store.updateSession('s', {
    queueActiveTurns: {
      t_q_pre_restart: { hostId: 'home-pc', createdAt: preRestartIso },
    },
  });
  await handleSessionQueue(request({ body: { prompt: 'queued after restart', clientItemId: 'restart-drain' } }));

  await recoverHostQueues(store, 'home-pc', {
    idle: false,
    activeSessionIds: null,
    hostStartedAt,
    now,
  });
  const after = await store.getSession('s');
  assert.equal(after.queueActiveTurns.t_q_pre_restart, undefined);
  assert.equal(after.queuedTurns.length, 1, 'orphan reclaim pauses interactive queue until recovery');
  assert.equal(after.queuePaused?.reason, 'orphan');
  assert.equal(events.filter((e) => e.type === 'turn.start' && e.payload.prompt === 'queued after restart').length, 0);
  await handleSessionQueue(request({ body: { action: 'skip_and_continue' } }), { operation: 'RECOVER' });
  assert.equal((await store.getSession('s')).queuedTurns.length, 0);
  assert.equal(events.filter((e) => e.type === 'turn.start' && e.payload.prompt === 'queued after restart').length, 1);
});

test('recoverHostQueues reclaims foreign-host orphaned queueActiveTurns on a switched non-room session and drains queued turns', async (t) => {
  const { store, events } = await fixture(t, 'copilot-cli');
  await store.upsertHost({
    hostId: 'home-pc', adapterType: 'copilot-cli',
    lastSeenAt: new Date().toISOString(), status: 'online', health: 'healthy',
    controlPlane: { sdkAvailable: true, readonlyCapable: true },
  });
  await store.enqueuePendingTurn('old-pc', 't_foreign_1', {
    sessionId: 's', turnId: 't_foreign_1', type: 'turn.start', payload: { prompt: 'stale' },
  });
  await store.putQueueOutbox('s', 'ob_foreign', {
    outboxId: 'ob_foreign', createdAt: new Date().toISOString(), envelopes: [],
  });
  await store.updateSession('s', {
    isSuperMaster: true,
    queueActiveTurns: { t_foreign_1: { hostId: 'old-pc', createdAt: new Date().toISOString() } },
    queueOutbox: [{ outboxId: 'ob_foreign', hostId: 'old-pc', turnId: 't_foreign_1' }],
  });
  await handleSessionQueue(request({ body: { prompt: 'unblock after failover', clientItemId: 'foreign-reclaim' } }));
  assert.equal((await store.getSession('s')).queuedTurns.length, 1);

  await recoverHostQueues(store, 'home-pc', { idle: false, activeSessionIds: new Set(['other-session']) });
  const after = await store.getSession('s');
  assert.equal(after.queueActiveTurns.t_foreign_1, undefined);
  assert.equal(after.queueOutbox.length, 0);
  assert.equal(after.queuedTurns.length, 0);
  assert.equal(await store.getPendingTurn('old-pc', 't_foreign_1'), null);
  assert.equal(await store.getQueueOutbox('s', 'ob_foreign'), null);
  assert.equal(events.filter((e) => e.type === 'turn.start' && e.payload.prompt.includes('unblock after failover')).length, 1);
});

test('handleStopSession directly removes foreign-host orphaned queueActiveTurns on non-room sessions', async (t) => {
  const { store } = await fixture(t);
  await store.updateSession('s', {
    queueActiveTurns: {
      t_foreign_dead: { hostId: 'old-pc', createdAt: new Date().toISOString() },
      t_current_live: { hostId: 'home-pc', createdAt: new Date().toISOString() },
    },
    queueOutbox: [
      { outboxId: 'ob_foreign', hostId: 'old-pc', turnId: 't_foreign_dead' },
      { outboxId: 'ob_current', hostId: 'home-pc', turnId: 't_current_live' },
    ],
  });
  const stopped = await handleStopSession(request());
  assert.equal(stopped.status, 200);
  const after = await store.getSession('s');
  assert.equal(after.queueActiveTurns.t_foreign_dead, undefined);
  assert.ok(after.queueActiveTurns.t_current_live.cancelRequestedAt);
  assert.equal(after.queueOutbox.length, 1);
  assert.equal(after.queueOutbox[0].outboxId, 'ob_current');
});

test('PATCH queueCollapsed skips service.drain and returns operation-specific 503 errors without clientItemId', async (t) => {
  const { store, events } = await fixture(t);
  await store.updateSession('s', {
    queuedTurns: [{ id: 'q_idle', sessionId: 's', prompt: 'Should not drain on fold', attachments: [], clientItemId: 'idle-1', createdBy: 'owner' }],
    queueCollapsed: false,
  });

  const collapsed = await handleSessionQueue(request({ method: 'PATCH', body: { queueCollapsed: true } }));
  assert.equal(collapsed.status, 200);
  assert.equal(collapsed.jsonBody.queueCollapsed, true);
  assert.equal(events.filter((e) => e.type === 'turn.start').length, 0, 'folding UI must not drain queued turns');

  const origMutate = store.mutateSession.bind(store);
  try {
    store.mutateSession = async () => { throw new Error('Concurrent session update conflict exceeded retries.'); };
    const busyCollapse = await handleSessionQueue(request({ method: 'PATCH', body: { queueCollapsed: false } }));
    assert.equal(busyCollapse.status, 503);
    assert.equal(busyCollapse.jsonBody.code, 'QUEUE_BUSY');
    assert.doesNotMatch(busyCollapse.jsonBody.error, /clientItemId/);
    assert.match(busyCollapse.jsonBody.error, /collapse/i);

    store.mutateSession = async () => { throw new Error('Transient Azure Table outage'); };
    const failedCollapse = await handleSessionQueue(request({ method: 'PATCH', body: { queueCollapsed: false } }));
    assert.equal(failedCollapse.status, 503);
    assert.equal(failedCollapse.jsonBody.code, undefined);
    assert.doesNotMatch(failedCollapse.jsonBody.error, /clientItemId/);

    const failedDelete = await handleSessionQueue(request({ method: 'DELETE' }));
    assert.equal(failedDelete.status, 503);
    assert.doesNotMatch(failedDelete.jsonBody.error, /clientItemId/);

    const failedPost = await handleSessionQueue(request({ method: 'POST', body: { prompt: 'Keep id', clientItemId: 'cid-503' } }));
    assert.equal(failedPost.status, 503);
    assert.match(failedPost.jsonBody.error, /clientItemId/);
  } finally {
    store.mutateSession = origMutate;
  }
});

test('AzureStorageStore.mutateSession backs off and succeeds after transient 412 ETag conflicts', async () => {
  const { AzureStorageStore } = require('../src/lib/azureStorageStore');
  let stored = {
    sessionId: 's_cas',
    memberId: 'owner',
    hostId: 'home-pc',
    updatedAt: '2026-12-29T00:00:00.000Z',
    queueCollapsed: false,
  };
  let etag = 1;
  let remaining412 = 2;
  let updateCalls = 0;
  const fakeStore = Object.create(AzureStorageStore.prototype);
  fakeStore._ensureInit = async () => {};
  fakeStore.sessionsTable = {
    async getEntity() {
      return { etag: `W/"${etag}"`, payloadJson: JSON.stringify(stored) };
    },
    async updateEntity(write) {
      updateCalls += 1;
      if (remaining412 > 0) {
        remaining412 -= 1;
        etag += 1;
        const conflict = new Error('UpdateConditionNotSatisfied');
        conflict.statusCode = 412;
        throw conflict;
      }
      stored = JSON.parse(write.payloadJson);
      etag += 1;
    },
  };

  const startedAt = Date.now();
  const { session } = await fakeStore.mutateSession('s_cas', () => ({ patch: { queueCollapsed: true } }), { retryBaseDelayMs: 5 });
  assert.equal(session.queueCollapsed, true);
  assert.equal(updateCalls, 3);
  assert.ok(Date.now() - startedAt >= 8, 'expected jittered backoff delay across 412 retries');
});
