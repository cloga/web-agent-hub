import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { createCopilotRunner } from '../../copilot-worker/src/runner.mjs';
import { createCordisRunner } from '../src/runtime.mjs';

async function until(predicate) {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await setImmediate();
  }
  assert.ok(predicate(), 'expected asynchronous bridge state');
}

function harness(t, adapterType, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-concurrency-'));
  const calls = [];
  const events = [];
  const requests = [];
  const pendingTurns = [];
  const gates = new Map();
  const promises = [];
  const warnings = [];
  const steers = [];
  const bridge = new WebAgentHubBridge({
    adapterType, hostId: 'host', hubUrl: 'https://hub.example', hostToken: 'test',
    workspacesMap: { family: root }, getToolchains: null,
    logger: { info() {}, warn: (...args) => warnings.push(args.join(' ')), error: assert.fail },
    fetchImpl: async (url, init) => {
      requests.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      return { ok: true, json: async () => new URL(url).pathname.endsWith('/pending-turns') ? { pendingTurns } : {} };
    },
    runner: {
      async runTurn(ctx) {
        calls.push(ctx);
        await new Promise((resolve) => {
          gates.set(ctx.turnId, resolve);
          if (ctx.signal.aborted) resolve();
          else ctx.signal.addEventListener('abort', resolve, { once: true });
        });
        return { text: `reply ${ctx.turnId}` };
      },
      async steer(sessionId, input) { steers.push({ sessionId, ...input }); return true; },
    },
    ...options,
  });
  bridge.publishToSession = (sessionId, type, turnId, payload) => events.push({ sessionId, type, turnId, payload });
  const pubsub = (data, from = 'server') => bridge._handlePubSubMessage({ type: 'message', from, data });
  const pendingStart = (turnId, payload) => {
    const scope = { hostId: 'host', sessionId: 'room', turnId };
    const envelope = { type: 'turn.start', ...scope, payload: { prompt: turnId, ...payload } };
    pendingTurns.push({ ...scope, envelope });
    return envelope;
  };
  const start = (turnId, participantId = '', extra = {}, from) => {
    const envelope = {
      type: 'turn.start', hostId: 'host', sessionId: 'room', turnId,
      payload: { prompt: turnId, ...(participantId ? { participantId } : {}), ...extra },
    };
    const promise = from ? pubsub(envelope, from) : bridge.handleEnvelope(envelope);
    promises.push(promise);
    return promise;
  };
  t.after(async () => {
    bridge.stop();
    for (const resolve of gates.values()) resolve();
    await Promise.all(promises);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { bridge, calls, events, requests, pendingTurns, pendingStart, gates, start, pubsub, warnings, steers };
}

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType}: distinct participants run concurrently and sync/shutdown preserve room identity`, async (t) => {
    const h = harness(t, adapterType);
    h.start('a', 'host');
    await until(() => h.calls.length === 1);
    h.start('b', 'role-b');
    await until(() => h.calls.length === 2);
    assert.deepEqual(h.calls.map((ctx) => ctx.sessionId), ['room#p:host', 'room#p:role-b']);
    assert.equal(h.bridge.activeTurns.size, 2);
    assert.equal(h.bridge.sessionQueues.size, 0);
    const diag = h.bridge.getActiveTurnDiagnostics();
    assert.deepEqual(diag.sessionIds, ['room']);
    assert.deepEqual(diag.turns.map((turn) => turn.participantId), ['host', 'role-b']);
    assert.deepEqual(diag.turns.map((turn) => turn.queueKey), ['room#p:host', 'room#p:role-b']);
    for (const draining of [false, true]) {
      h.bridge.draining = draining;
      h.events.length = 0;
      await h.bridge.handleEnvelope({ type: 'session.sync', sessionId: 'room' });
      const states = h.events.filter((event) => event.type === 'turn.state');
      assert.deepEqual(states.map((event) => event.payload.participantId).sort(), ['host', 'role-b']);
      assert.ok(states.every((event) => event.sessionId === 'room' && event.payload.active));
    }
    await h.bridge.flushActiveTurnsOnShutdown('test shutdown', { timeoutMs: 200 });
    const saved = h.requests.filter((req) => req.body?.status === 'interrupted');
    assert.equal(saved.length, 2);
    assert.ok(saved.every((req) => req.url.includes('/sessions/room/')));
    assert.deepEqual(saved.map((req) => req.body.participantId).sort(), ['host', 'role-b']);
    const errors = h.events.filter((event) => event.type === 'turn.error');
    assert.deepEqual(errors.map((event) => event.payload.participantId).sort(), ['host', 'role-b']);
  });

  for (const participantId of ['', 'role-a']) {
    test(`${adapterType}: ${participantId || 'direct chat'} serializes during preparation, steers and cancels correct queue`, async (t) => {
      let releasePreparation;
      const preparation = new Promise((resolve) => { releasePreparation = resolve; });
      t.after(releasePreparation);
      const h = harness(t, adapterType, { getWorkspaceTree: () => preparation });
      const payload = { workspacePath: h.bridge.workspacesMap.family };
      h.start('a', participantId, payload);
      await h.start('b', participantId, payload);
      await h.start('c', participantId, payload);
      assert.equal(h.calls.length, 0);
      assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 2);
      await h.bridge.handleEnvelope({ type: 'turn.cancel', sessionId: 'room', turnId: 'b' });
      assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 1);
      releasePreparation([]);
      await until(() => h.calls.length === 1);
      await h.start('steer', participantId, { deliveryMode: 'steer' });
      assert.equal(h.steers[0].sessionId, participantId ? `room#p:${participantId}` : 'room');
      await h.bridge.handleEnvelope({ type: 'turn.cancel', turnId: 'a' });
      await until(() => h.calls.length === 2);
      assert.deepEqual(h.calls.map((ctx) => ctx.turnId), ['a', 'c']);
      h.gates.get('c')();
      await until(() => !h.bridge.hasActiveWork());
    });
  }

  test(`${adapterType}: Stop stores one terminal receipt for a locally removed work-order append`, async (t) => {
    const h = harness(t, adapterType);
    h.start('a');
    await until(() => h.calls.length === 1);
    await h.pubsub(h.pendingStart('b', { deliveryMode: 'queue', reportFailureToHub: true, workOrderAppendId: 'app_b' }));
    await h.start('c', '', { deliveryMode: 'queue' });
    const cancel = (turnId) => h.pubsub({
      type: 'turn.cancel', hostId: 'host', sessionId: 'room', turnId,
      payload: { reason: 'work_order_stop', workOrderId: 'wo_test' },
    });
    assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 2);
    await cancel('b');
    await cancel('b');
    await cancel('c');
    assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 0);
    const receipts = h.requests.filter(({ url, body }) => url.endsWith('/sessions/room/messages') && body?.status === 'failed');
    assert.deepEqual(receipts.map(({ body }) => ({
      turnId: body.turnId, role: body.role, failurePhase: body.failurePhase, zeroSideEffect: body.zeroSideEffect,
    })), [{ turnId: 'b', role: 'system', failurePhase: 'pre_start', zeroSideEffect: true }]);
    h.gates.get('a')();
    await until(() => !h.bridge.hasActiveWork());
    assert.deepEqual(h.calls.map(({ turnId }) => turnId), ['a']);
  });

  test(`${adapterType}: authenticated Stop fences a late append before it can queue or run`, async (t) => {
    const h = harness(t, adapterType);
    h.start('a');
    await until(() => h.calls.length === 1);
    const cancel = {
      type: 'turn.cancel', hostId: 'host', sessionId: 'room', turnId: 'late',
      payload: { reason: 'work_order_stop', workOrderId: 'wo_test' },
    };
    const start = {
      type: 'turn.start', hostId: 'host', sessionId: 'room', turnId: 'late',
      payload: { prompt: 'Late append', reportFailureToHub: true, workOrderAppendId: 'app_late' },
    };
    const receipts = () => h.requests.filter(({ url, body }) => url.endsWith('/sessions/room/messages') && body?.turnId === 'late');
    await h.pubsub(cancel);
    assert.deepEqual(receipts(), []);
    await h.pubsub(start, 'group');
    assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 0);
    assert.deepEqual(receipts(), []);
    h.pendingTurns.push({ envelope: start });
    assert.equal(await h.bridge.pullPendingTurns(), 1);
    await until(() => receipts().length === 1);
    await h.pubsub(cancel);
    await h.pubsub(start);
    assert.deepEqual(receipts().map(({ body }) => ({
      role: body.role, status: body.status, failurePhase: body.failurePhase, zeroSideEffect: body.zeroSideEffect,
    })), [{ role: 'system', status: 'failed', failurePhase: 'pre_start', zeroSideEffect: true }]);
    h.gates.get('a')();
    await until(() => !h.bridge.hasActiveWork());
    assert.deepEqual(h.calls.map(({ turnId }) => turnId), ['a']);
  });

  test(`${adapterType}: pre-start cancel must be from the hub and match host and session`, async (t) => {
    const h = harness(t, adapterType);
    const cancel = { type: 'turn.cancel', hostId: 'host', sessionId: 'room', turnId: 'allowed' };
    await h.pubsub(cancel, 'group');
    await h.pubsub({ ...cancel, hostId: 'other-host' });
    await h.pubsub({ ...cancel, sessionId: 'other-session' });
    const admitted = h.pubsub(h.pendingStart('allowed', { reportFailureToHub: true, workOrderAppendId: 'app_allowed' }));
    await until(() => h.calls.length === 1);
    assert.equal(h.calls[0].turnId, 'allowed');
    h.gates.get('allowed')();
    await admitted;
  });

  test(`${adapterType}: a replacement without the Stop memo checks the hub before accepting a delayed append`, async (t) => {
    const previous = harness(t, adapterType);
    const scope = { hostId: 'host', sessionId: 'room', turnId: 'late' };
    await previous.pubsub({ type: 'turn.cancel', ...scope });
    previous.bridge.stop();
    const replacement = harness(t, adapterType);
    replacement.start('current');
    await until(() => replacement.calls.length === 1);
    const delayed = {
      type: 'turn.start', ...scope,
      payload: { prompt: 'Late append', workOrderAppendId: 'app_late', requireAppendStartCheck: true },
    };
    await replacement.pubsub(delayed);
    assert.equal(replacement.bridge.getActiveTurnDiagnostics().queuedTurns, 0);
    assert.ok(replacement.requests.some(({ url }) => url.endsWith('/pending-turns?turnId=late')));
    const ready = { ...delayed, turnId: 'ready', payload: { ...delayed.payload, workOrderAppendId: 'app_ready' } };
    replacement.pendingTurns.push({ ...scope, turnId: ready.turnId, envelope: ready });
    await replacement.pubsub(ready);
    assert.equal(replacement.bridge.getActiveTurnDiagnostics().queuedTurns, 1);
    replacement.gates.get('current')();
    await until(() => replacement.gates.has('ready'));
    replacement.gates.get('ready')();
    await until(() => !replacement.bridge.hasActiveWork());
    assert.deepEqual(replacement.calls.map(({ turnId }) => turnId), ['current', 'ready']);
  });

  test(`${adapterType}: #122 pivot admits legacy and rework appends only with the exact authenticated row`, async (t) => {
    const h = harness(t, adapterType);
    h.start('current');
    await until(() => h.calls.length === 1);
    const start = (turnId, extra = {}) => ({
      type: 'turn.start', hostId: 'host', sessionId: 'room', turnId,
      payload: { prompt: turnId, workOrderAppendId: `app_${turnId}`, ...extra },
    });
    const denied = start('legacy');
    await h.pubsub(denied);
    const rework = start('rework', { reportFailureToHub: true, deliveryMode: 'queue' });
    const { hostId, sessionId, turnId } = rework;
    h.pendingTurns.push({ hostId, sessionId: 'another-room', turnId, envelope: rework });
    await h.pubsub(rework);
    h.pendingTurns[0].sessionId = sessionId;
    await h.pubsub(rework, 'group');
    assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 0);
    assert.equal(h.requests.filter(({ url }) => url.includes('?turnId=')).length, 2);
    assert.equal(h.requests.some(({ url }) => url.endsWith('/legacy/ack') || url.endsWith('/rework/ack')), false);
    await h.pubsub(rework);
    assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 1);
    h.gates.get('current')();
    await until(() => h.gates.has('rework'));
    h.gates.get('rework')();
    await until(() => !h.bridge.hasActiveWork());
    assert.deepEqual(h.calls.map(({ turnId: id }) => id), ['current', 'rework']);
  });

  test(`${adapterType}: #122 pivot retries a Stop receipt after consecutive unavailable responses`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const receipts = [];
    const h = harness(t, adapterType, {
      fetchImpl: async (url, init) => {
        if (url.endsWith('/sessions/room/messages')) {
          receipts.push(JSON.parse(init.body));
          if (receipts.length < 3) return { ok: false, status: 503 };
        }
        return { ok: true, json: async () => ({}) };
      },
    });
    const scope = { hostId: 'host', sessionId: 'room', turnId: 'late' };
    const start = { type: 'turn.start', ...scope, payload: {
      prompt: 'Stopped', workOrderAppendId: 'app_late', requireAppendStartCheck: true, reportFailureToHub: true,
    } };
    await h.pubsub({ type: 'turn.cancel', ...scope });
    const blocked = h.pubsub(start);
    await until(() => receipts.length === 1);
    t.mock.timers.tick(1000);
    await until(() => receipts.length === 2);
    t.mock.timers.tick(2000);
    await h.bridge.sendHeartbeat();
    await until(() => receipts.length === 3);
    await blocked;
    await h.pubsub(start);
    assert.equal(receipts.length, 3, 'a successful receipt is not replayed by a duplicate start');
    assert.deepEqual(receipts[2], receipts[0]);
    assert.equal(receipts[2].failurePhase, 'pre_start');
    assert.equal(receipts[2].zeroSideEffect, true);
    assert.deepEqual(h.calls, []);
  });

  test(`${adapterType}: #122 pivot preserves FIFO admission while Stop preempts in-flight and waiting checks`, async (t) => {
    const checked = [];
    const replies = new Map(['first', 'second', 'third', 'fourth'].map((id) => [id, Promise.withResolvers()]));
    const scope = (turnId) => ({ hostId: 'host', sessionId: 'room', turnId });
    const envelope = (turnId) => ({ type: 'turn.start', ...scope(turnId), payload: {
      prompt: turnId, workOrderAppendId: `app_${turnId}`, requireAppendStartCheck: true, reportFailureToHub: true,
    } });
    const admit = (id) => replies.get(id).resolve({ ok: true, json: async () => ({
      pendingTurns: [{ ...scope(id), envelope: envelope(id) }],
    }) });
    const h = harness(t, adapterType, {
      fetchImpl: async (url) => {
        const id = new URL(url).searchParams.get('turnId');
        if (id) {
          checked.push(id);
          return replies.get(id).promise;
        }
        return { ok: true, json: async () => ({}) };
      },
    });
    h.start('current');
    await until(() => h.calls.length === 1);
    const pending = [...replies.keys()].map((id) => h.pubsub(envelope(id)));
    try {
      await until(() => checked.includes('first'));
      admit('fourth');
      await h.pubsub({ type: 'turn.cancel', ...scope('first') }, 'group');
      assert.deepEqual(checked, ['first']);
      await h.pubsub({ type: 'turn.cancel', ...scope('second') });
      await h.pubsub({ type: 'turn.cancel', ...scope('first') });
      await until(() => checked.includes('third'));
      assert.deepEqual(checked, ['first', 'third']);
      admit('third');
      await Promise.all(pending);
      assert.deepEqual(h.bridge.sessionQueues.get('room').map(({ turnId }) => turnId), ['third', 'fourth']);
      admit('first');
      await setImmediate();
      assert.deepEqual(h.bridge.sessionQueues.get('room').map(({ turnId }) => turnId), ['third', 'fourth']);
    } finally {
      for (const id of replies.keys()) admit(id);
    }
  });

  test(`${adapterType}: cancel and native/fallback steer never affect a sibling participant`, async (t) => {
    const h = harness(t, adapterType);
    h.start('a', 'a');
    h.start('b', 'b');
    await until(() => h.calls.length === 2);
    await h.start('a-queued', 'a');
    await h.start('b-queued', 'b');
    await h.bridge.handleEnvelope({ type: 'turn.cancel', sessionId: 'room', turnId: 'b-queued' });
    assert.equal(h.bridge.sessionQueues.get('room#p:a').length, 1);
    assert.equal(h.bridge.sessionQueues.has('room#p:b'), false);
    for (const draining of [false, true]) {
      h.bridge.draining = draining;
      await h.start(`native-${draining}`, 'b', { deliveryMode: 'steer' });
      assert.equal(h.steers.at(-1).sessionId, 'room#p:b');
    }
    h.bridge.draining = false;
    h.bridge.runner.steer = async () => false;
    await h.start('fallback', 'a', { deliveryMode: 'steer' });
    await until(() => h.calls.length === 3);
    assert.equal(h.calls.at(-1).turnId, 'fallback');
    assert.equal(h.calls[1].signal.aborted, false);
    h.gates.get('fallback')();
    await until(() => h.calls.length === 4);
    assert.equal(h.calls.at(-1).turnId, 'a-queued');
  });

  test(`${adapterType}: stale reaping drains only its participant and old completion cannot clear replacement`, async (t) => {
    const h = harness(t, adapterType, { staleTurnIdleMs: 100 });
    h.start('a', 'a');
    h.start('b', 'b');
    await until(() => h.calls.length === 2);
    await h.start('a-next', 'a');
    await h.start('b-next', 'b');
    const now = Date.now();
    h.bridge.activeTurns.get('a').lastActivityAt = now - 1000;
    h.bridge.activeTurns.get('b').lastActivityAt = now;
    assert.deepEqual(h.bridge.reapStaleTurns(now), ['a']);
    await until(() => h.calls.length === 3);
    assert.equal(h.bridge.activeSessionTurns.get('room#p:a').turnId, 'a-next');
    assert.equal(h.bridge.activeSessionTurns.get('room#p:b').turnId, 'b');
    assert.equal(h.calls[1].signal.aborted, false);
    assert.deepEqual(h.bridge.getActiveTurnDiagnostics().sessionIds, ['room']);
    assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 1);
  });

  test(`${adapterType}: external drain releases all room queues and keeps diagnostic session IDs unqualified`, async (t) => {
    const h = harness(t, adapterType, { externalDrainingSessions: new Set(['room']) });
    await h.start('a', 'a');
    await h.start('b', 'b');
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.bridge.getActiveTurnDiagnostics().sessionIds, ['room']);
    h.bridge.setExternalDrainingSessions([]);
    await until(() => h.calls.length === 2);
    h.bridge.setExternalDrainingSessions(['room']);
    await h.start('c', 'c');
    h.bridge.clearExternalDrainingSession('room');
    await until(() => h.calls.length === 3);
  });

  test(`${adapterType}: heartbeat reports active, queued and draining work`, async (t) => {
    const h = harness(t, adapterType);
    h.start('a', 'a');
    h.start('b', 'b');
    await until(() => h.calls.length === 2);
    await h.start('a-next', 'a');
    await h.start('b-next', 'b');
    await h.start('b-third', 'b');
    h.bridge.setExternalDrainingSessions(['older-session']);
    await h.bridge.sendHeartbeat();
    const body = h.requests.find((req) => req.url.endsWith('/heartbeat')).body;
    assert.equal(body.activeTurnsCount, 2);
    assert.equal(body.queuedTurnsCount, 3);
    assert.deepEqual([...body.activeSessionIds].sort(), ['older-session', 'room']);
    assert.deepEqual(body.drainingSessionIds, ['older-session']);
    assert.equal(body.busy, true);
    assert.equal(body.status, 'busy');
  });

  test(`${adapterType}: participant trace accounting keeps 80 steps and cumulative totals isolated on sync`, async (t) => {
    const h = harness(t, adapterType);
    h.start('a', 'a');
    h.start('b', 'b');
    await until(() => h.calls.length === 2);
    for (let i = 1; i <= 85; i += 1) {
      h.calls[0].onTool(`step-a-${i}`, { id: `${i}`, phase: 'start', name: `step-a-${i}` });
    }
    h.calls[1].onTool('step-b-1', { id: '1', phase: 'start', name: 'step-b-1' });
    h.events.length = 0;
    await h.bridge.handleEnvelope({ type: 'session.sync', sessionId: 'room', payload: {} });
    const states = h.events.filter((ev) => ev.type === 'turn.state');
    assert.equal(states.length, 2);
    const stateA = states.find((ev) => ev.turnId === 'a');
    const stateB = states.find((ev) => ev.turnId === 'b');
    assert.equal(stateA.payload.participantId, 'a');
    assert.equal(stateA.payload.tools.length, 80);
    assert.equal(stateA.payload.tools[0].label, 'step-a-6');
    assert.equal(stateA.payload.tools[79].label, 'step-a-85');
    assert.equal(stateA.payload.totalCount, 85);
    assert.equal(stateB.payload.participantId, 'b');
    assert.equal(stateB.payload.totalCount, 1);
    assert.equal(stateB.payload.tools.at(-1).label, 'step-b-1');
  });

  test(`${adapterType}: multi-participant session lock survives out-of-order completion and releases cleanly`, async (t) => {
    const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-lock-'));
    t.after(() => fs.rmSync(lockDir, { recursive: true, force: true }));
    const h = harness(t, adapterType, { sessionLockDir: lockDir });
    const pA = h.start('a', 'a');
    const pB = h.start('b', 'b');
    await until(() => h.calls.length === 2);
    assert.equal(h.bridge._ownedSessionLocks.has('room'), true);
    h.gates.get('b')();
    await pB;
    assert.equal(h.bridge._ownedSessionLocks.has('room'), true);
    assert.equal(h.bridge.isSessionBusy('room'), true);
    h.gates.get('a')();
    await pA;
    assert.equal(h.bridge._ownedSessionLocks.has('room'), false);
    assert.equal(h.bridge.isSessionBusy('room'), false);
  });
}

test('both adapters report objective heartbeat counters without an artificial limit', async (t) => {
  for (const adapterType of ['copilot-cli', 'dsh']) {
    const h = harness(t, adapterType);
    await h.bridge.sendHeartbeat();
    const body = h.requests.find((req) => req.url.endsWith('/heartbeat')).body;
    assert.equal(Object.hasOwn(body, 'maxRecommendedConcurrency'), false);
    assert.equal(body.activeTurnsCount, 0);
    assert.equal(body.queuedTurnsCount, 0);
    assert.equal(body.busy, false);
  }
});

function interactiveRunner(adapterType, started, onCancel = () => assert.fail('Budget must not cancel the DSH agent')) {
  if (adapterType === 'copilot-cli') {
    return createCopilotRunner({
      engine: 'sdk', copilotBin: 'copilot', sessionMapPath: '', skillDirectories: [],
      logger: { warn() {}, info() {} },
      sdkLoader: async () => ({ CopilotClient: class {
        async start() {}
        async stop() {}
        async createSession({ hooks, tools, systemMessage }) {
          return {
            sessionId: 'native',
            on(listener) { this.emit = listener; return () => {}; },
            send: () => assert.fail('Budget must not send a second prompt'),
            abort: () => assert.fail('Budget must not abort the current prompt'),
            sendAndWait: ({ prompt }) => new Promise((resolve) => started({
              prompt, instructions: systemMessage.content,
              tool: (name) => tools.find((tool) => tool.name === name).handler,
              deny: (name, args) => hooks.onPreToolUse({ toolName: name, toolArgs: args })?.permissionDecisionReason,
              boundary: (name = 'view', args = {}, code) => code
                ? hooks.onPostToolUseFailure({ toolName: name, toolArgs: args, error: 'MCP error -32601: Method not found' })?.additionalContext
                : hooks.onPostToolUse({ toolName: name, toolArgs: args })?.additionalContext,
              finish: resolve,
            })),
          };
        }
      } }),
    });
  }
  const registry = new Map();
  const guards = new Set();
  const listeners = new Map();
  const emit = (event, ...args) => {
    for (const listener of listeners.get(event) || []) listener(...args);
  };
  const tools = {
    register(tool) { registry.set(tool.name, tool); return () => registry.delete(tool.name); },
    get: (name) => registry.get(name),
    schemas: () => [...registry.values(), { name: 'view' }],
    presentAs: () => () => {},
    restrict: () => () => {},
    guard(guard) { guards.add(guard); return () => guards.delete(guard); },
  };
  let idle;
  let turnNumber = 0;
  let publishing = false;
  const pending = new Set(['unrelated']);
  const agent = {
    ctx: { tools }, session: { id: 'native' },
    inbox: { remove: (id) => {
      if (publishing) throw new Error('session append cannot reenter during publication');
      return pending.delete(id);
    } },
    followup(message) {
      const { content } = message;
      const turn = ++turnNumber;
      const sessionEvent = (type, data) => {
        publishing = true;
        try { emit('session/event', agent.session, { type, data }); }
        finally { publishing = false; }
      };
      const stream = (frame) => emit('agent/assistant-stream', { agent, frame });
      let claimed = false;
      const claim = () => {
        if (claimed) return;
        claimed = true;
        sessionEvent('turn/start', { turn });
        pending.delete(message.id);
        emit('agent/inbox/claimed', { agent, message, turn });
      };
      pending.add(message.id);
      idle = new Promise((resolve) => started({
        prompt: content[0].text, instructions: content[0].text,
        tool: (name) => registry.get(name).execute,
        deny: (name, args) => [...guards].map((guard) => guard({ name, agent, arguments: args })).find(Boolean),
        async boundary(name = 'view', args = {}, code) {
          const exec = { name, agent, callId: 'native-tool', arguments: args };
          const result = code ? { isError: true, error: { info: { code } } } : { isError: false };
          const handler = [...(listeners.get('tools/post-execute') || [])][0];
          const decision = await handler(exec, result, async () => ({ kind: 'accept' }));
          emit('tools/result', exec, result);
          const context = decision.additionalContexts?.[0];
          if (context) assert.deepEqual(context.source, { kind: 'tool', callId: 'native-tool' });
          return context?.content[0].text;
        },
        claim,
        admit() {
          claim();
          sessionEvent('user/message', message);
          stream({ type: 'start', turn, attemptId: `here-${turn}` });
          stream({ type: 'chunk', attemptId: `other-${turn}`, chunk: { type: 'text-delta', text: 'STALE' } });
          stream({ type: 'chunk', attemptId: `here-${turn}`, chunk: { type: 'text-delta', text: `Answer ${turn}` } });
        },
        finish(resolveIdle = true) {
          sessionEvent('turn/end', { turn, reason: { kind: 'completed' } });
          if (resolveIdle !== false) resolve();
        },
        async failUnadmitted(kind) {
          pending.add(message.id);
          sessionEvent('turn/end', { turn, reason: { kind } });
          await Promise.resolve();
          return [...pending];
        },
        pending: () => [...pending],
      }));
    },
    whenIdle: () => idle,
    cancel: onCancel,
  };
  return createCordisRunner({
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(listener);
      return () => listeners.get(name).delete(listener);
    },
    agents: { get: () => agent },
  });
}

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType}: interactive deadline preserves the in-flight write and drains B/C before background completion`, async (t) => {
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    const starts = [];
    const timeline = [];
    let receipt;
    let completeBackground;
    const background = new Promise((resolve) => { completeBackground = resolve; })
      .then(() => timeline.push('background done'));
    const runner = interactiveRunner(adapterType, (turn) => {
      starts.push(turn);
      timeline.push(`start ${turn.prompt.at(-1)}`);
    });
    t.after(() => starts.forEach((turn) => turn.finish()));
    const saves = [];
    let dispatches = 0;
    const h = harness(t, adapterType, {
      runner,
      fetchImpl: async (url, init) => {
        if (url.endsWith('/work-orders')) {
          assert.equal(JSON.parse(init.body).executionMode, 'readonly');
          dispatches++;
          timeline.push('dispatch');
          return { ok: true, status: 201, json: () => new Promise((resolve) => { receipt = resolve; }) };
        }
        if (url.endsWith('/messages')) {
          const body = JSON.parse(init.body);
          saves.push(body);
          timeline.push(`finish ${body.turnId}`);
        }
        return { ok: true, status: 200, json: async () => ({}) };
      },
    });
    const payload = {
      isSuperMaster: true, sessionRole: 'super_master', turnProfile: 'super_master_interactive',
      sourceMessageId: 'human', superMasterSystemPrompt: 'Existing Super Master instructions.',
      member: { role: 'owner', workspaceKey: 'family' }, reportFailureToHub: true,
    };
    const start = h.start('A', '', payload);
    await until(() => starts.length === 1);
    const a = starts[0];
    const wrapRequests = () => h.events.filter((e) => e.type === 'turn.tool' && /150 秒.*收尾/.test(e.payload.label));
    if (a.admit) {
      t.mock.timers.tick(150000);
      assert.equal(wrapRequests().length, 0, 'a DSH follow-up may wait for a native turn before admission');
      a.admit();
    }
    assert.match(a.instructions, /150 seconds/);
    const dispatch = a.tool('dispatch_task');
    const args = {
      targetHostId: 'worker', prompt: 'Investigate', taskType: 'research', executionMode: 'readonly',
      followup: { nextGoal: 'Report the evidence', precondition: { kind: 'terminal' } },
    };
    const handoff = dispatch(args);
    await until(() => dispatches === 1 && !!receipt);
    t.mock.timers.tick(149999);
    assert.equal(wrapRequests().length, 0);
    assert.equal(a.deny('view'), undefined);
    t.mock.timers.tick(1);
    assert.deepEqual(wrapRequests().map((e) => e.turnId), ['A']);
    assert.match(a.deny('view'), /150 seconds/);
    assert.equal(await a.boundary(), undefined, 'no wrap context while an atomic tool is in flight');
    assert.equal(h.events.some((e) => /^turn\.(done|error)$/.test(e.type)), false);
    await h.start('B', '', payload);
    await h.start('C', '', { ...payload, deliveryMode: 'steer' });
    assert.equal(starts.length, 1);
    receipt({ workOrder: { workOrderId: 'wo_background', followupHook: { followupId: 'fu_A', status: 'registered' } } });
    assert.match(await handoff, /fu_A/);
    await assert.rejects(async () => dispatch(args), /150 seconds/);
    assert.equal(dispatches, 1);
    a.finish();
    await start;
    await until(() => starts.length === 2);
    assert.match(saves[0].content, /fu_A/);
    assert.doesNotMatch(saves[0].content, /STALE/);
    assert.match(starts[1].instructions, /150 seconds/);
    starts[1].admit?.();
    assert.equal(starts[1].deny('view'), undefined);
    assert.deepEqual(wrapRequests().map((e) => e.turnId), ['A']);
    await assert.rejects(async () => dispatch(args), /no longer active|150 seconds/);
    starts[1].finish();
    await until(() => starts.length === 3);
    starts[2].admit?.();
    t.mock.timers.tick(149999);
    assert.deepEqual(wrapRequests().map((e) => e.turnId), ['A']);
    t.mock.timers.tick(1);
    assert.deepEqual(wrapRequests().map((e) => e.turnId), ['A', 'C']);
    starts[2].finish();
    await until(() => !h.bridge.hasActiveWork());
    completeBackground();
    await background;
    assert.deepEqual(timeline, [
      'start A', 'dispatch', 'finish A', 'start B', 'finish B', 'start C', 'finish C', 'background done',
    ]);
  });
}

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType}: pressure uses the newest turn snapshot and the same-turn tool boundary`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const starts = [];
    const runner = interactiveRunner(adapterType, (turn) => starts.push(turn));
    const enteredAtomic = Promise.withResolvers();
    const releaseAtomic = Promise.withResolvers();
    const saves = [];
    t.after(releaseAtomic.resolve);
    t.after(() => starts.forEach((turn) => turn.finish()));
    const h = harness(t, adapterType, { runner, fetchImpl: async (url, init) => {
      if (url.endsWith('/followup')) {
        enteredAtomic.resolve();
        await releaseAtomic.promise;
        return { ok: true, status: 201, json: async () => ({ receipt: {
          persisted: true, registered: true, status: 'registered', followupId: 'fu_atomic',
        } }) };
      }
      if (url.endsWith('/messages')) saves.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({}) };
    } });
    const payload = {
      isSuperMaster: true, sessionRole: 'super_master', turnProfile: 'super_master_interactive',
      sourceMessageId: 'human', member: { role: 'owner', workspaceKey: 'family' },
    };
    const epoch = 'sm_epoch_3';
    await h.start('legacy', epoch, { ...payload, queuePressure: { queuedTurns: 1, queueVersion: 1 } }, 'group');
    assert.equal(starts.length, 0, 'an unverifiable pressure-bearing start is not admitted');
    const legacy = h.start('legacy', epoch, payload, 'group');
    await until(() => starts.length === 1);
    const unverified = starts[0];
    unverified.admit?.();
    t.mock.timers.tick(75_000);
    assert.equal(await unverified.boundary(), undefined, 'old Hub starts do not request pressure');
    await h.pubsub({
      type: 'turn.queue_pressure', hostId: 'host', sessionId: 'room', turnId: 'legacy',
      payload: { queuedTurns: 1, queueVersion: 2 },
    });
    assert.equal(await unverified.boundary(), undefined, 'a newer snapshot cannot bind to an unverified start');
    unverified.finish();
    await legacy;
    starts.pop();
    saves.length = 0;
    const signal = (turnId, queuedTurns, queueVersion, hostId = 'host', from = 'server') => h.pubsub({
      type: 'turn.queue_pressure', hostId, sessionId: 'room', turnId, payload: { queuedTurns, queueVersion },
    }, from);
    const nudges = () => h.events.filter((event) => /条消息排队/.test(event.payload.label || ''));
    const a = h.start('A', epoch, { ...payload, queuePressure: { queuedTurns: 1, queueVersion: 1 } }, 'server');
    await until(() => starts.length === 1);
    starts[0].admit?.();
    await signal('A', 0, 100, 'host', 'group');
    t.mock.timers.tick(74_999);
    assert.equal(await starts[0].boundary(), undefined);
    const atomic = starts[0].tool('manage_task_followup')({
      workOrderId: 'wo_existing', action: 'register', nextGoal: 'Report the evidence',
    });
    await enteredAtomic.promise;
    t.mock.timers.tick(1);
    assert.equal(await starts[0].boundary(), undefined);
    assert.deepEqual(nudges(), []);
    releaseAtomic.resolve();
    assert.match(await atomic, /1 queued message/);
    await signal('A', 3, 5);
    assert.equal(await starts[0].boundary(), undefined);
    starts[0].finish();
    await a;

    const b = h.start('B', epoch, payload, 'server');
    await until(() => starts.length === 2);
    starts[1].admit?.();
    const nativeProbe = { owner: 'demo', repo: 'sample' };
    if (adapterType === 'dsh') {
      assert.equal(await starts[1].boundary('github-list_issues', nativeProbe, 'HOST_UNSUPPORTED'), undefined,
        'a remote-only refusal without a resolved host does not confirm local unavailability');
      assert.equal(starts[1].deny('github-list_issues', nativeProbe), undefined);
    }
    const nativeFailure = await starts[1].boundary('github-list_issues', nativeProbe, 'UNKNOWN_TOOL');
    if (adapterType === 'dsh') {
      assert.match(nativeFailure, /confirmed unavailable/);
      assert.match(starts[1].deny('github-list_issues', { ...nativeProbe, owner: 'DEMO', after: 'next', page: 2 }), /Do not retry/);
      assert.equal(starts[1].deny('github-list_issues', { ...nativeProbe, repo: 'other', after: 'next' }), undefined);
    } else {
      assert.equal(nativeFailure, undefined, 'SDK failure text is not a confirmed transport error');
      assert.equal(starts[1].deny('github-list_issues', nativeProbe), undefined);
    }
    t.mock.timers.tick(75_000);
    await signal('A', 2, 99);
    await signal('B', 2, 99, 'wrong-host');
    await signal('B', 2, 100, 'host', 'group');
    assert.equal(await starts[1].boundary(), undefined);
    assert.deepEqual(nudges().map((event) => event.turnId), ['A']);
    await signal('B', 2, 6);
    await signal('B', 2, 6);
    assert.match(await starts[1].boundary('view', {}, 'TRANSIENT'), /2 queued messages/);
    assert.deepEqual(nudges().map((event) => event.turnId), ['A', 'B']);
    await h.start('C', epoch, { ...payload, queuePressure: { queuedTurns: 1, queueVersion: 10 } }, 'server');
    await signal('C', 0, 11);
    assert.equal(starts.length, 2, 'the Hub successor is buffered while the preceding local turn finishes');
    starts[1].finish();
    await b;
    await until(() => starts.length === 3);
    starts[2].admit?.();
    t.mock.timers.tick(75_000);
    assert.equal(await starts[2].boundary(), undefined, 'the buffered successor uses the newest zero-depth snapshot');
    starts[2].finish();
    await until(() => !h.bridge.hasActiveWork());
    assert.deepEqual(saves.map((body) =>
      [body.turnTelemetry.queuePressure, body.turnTelemetry.probeCircuitBroken]),
    [[1, false], [2, adapterType === 'dsh'], [0, false]]);
  });

  test(`${adapterType}: a clear arriving before pending-turn recovery supersedes the older start snapshot`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const starts = [];
    t.after(() => starts.forEach((turn) => turn.finish()));
    const requested = Promise.withResolvers();
    const response = Promise.withResolvers();
    const h = harness(t, adapterType, {
      runner: interactiveRunner(adapterType, (turn) => starts.push(turn)),
      logger: { info() {}, warn: assert.fail, error: assert.fail },
      fetchImpl: async (url) => {
        if (url.endsWith('/pending-turns')) {
          requested.resolve();
          return response.promise;
        }
        return { ok: true, json: async () => ({}) };
      },
    });
    const pending = h.bridge.pullPendingTurns();
    await requested.promise;
    const scope = { hostId: 'host', sessionId: 'room', turnId: 'recovered' };
    const signal = (partialScope, queuedTurns, queueVersion, from) => h.pubsub({
      type: 'turn.queue_pressure', ...scope, ...partialScope, payload: { queuedTurns, queueVersion },
    }, from);
    await signal({}, 0, 11);
    await signal({}, 1, 10);
    await signal({ sessionId: 'wrong-room' }, 2, 12);
    await signal({ hostId: 'wrong-host' }, 3, 13);
    await signal({}, 4, 14, 'group');
    response.resolve({ ok: true, json: async () => ({ pendingTurns: [{ envelope: {
      type: 'turn.start', ...scope, payload: {
        prompt: 'Recover', participantId: 'sm_epoch_3', sourceMessageId: 'human',
        isSuperMaster: true, sessionRole: 'super_master', turnProfile: 'super_master_interactive',
        member: { role: 'owner', workspaceKey: 'family' }, queuePressure: { queuedTurns: 1, queueVersion: 10 },
      },
    } }] }) });
    assert.equal(await pending, 1);
    await until(() => starts.length === 1);
    starts[0].admit?.();
    t.mock.timers.tick(75_000);
    assert.equal(await starts[0].boundary(), undefined);
    starts[0].finish();
    await until(() => !h.bridge.hasActiveWork());
  });
}

for (const cancel of [false, true]) {
  test(`DSH removes a claimed prompt returned after ${cancel ? 'explicit cancellation' : 'pre-admission failure'}`, async (t) => {
    let turn;
    const cancellations = [];
    const runner = interactiveRunner('dsh', (value) => { turn = value; }, (...args) => cancellations.push(args));
    const h = harness(t, 'dsh', { runner });
    const active = h.start('unadmitted', '', {
      isSuperMaster: true, sourceMessageId: 'human', turnProfile: 'super_master_interactive', reportFailureToHub: true,
    });
    await until(() => !!turn);
    try {
      turn.claim();
      if (cancel) {
        await h.bridge.handleEnvelope({ type: 'turn.cancel', sessionId: 'room', turnId: 'unadmitted', payload: {} });
        await until(() => cancellations.length === 1);
        assert.deepEqual(cancellations, [[{ kind: 'user' }, { keepInbox: true }]]);
      }
      assert.deepEqual(await turn.failUnadmitted(cancel ? 'aborted' : 'error'), ['unrelated']);
      await until(() => !h.bridge.hasActiveWork());
    } finally {
      turn.finish();
      await active;
    }
    assert.equal(h.events.filter((e) => e.type === 'turn.done').length, 0);
    assert.equal(h.events.filter((e) => e.type === 'turn.error').length, 1);
  });
}

test('DSH cancels only the pending Hub prompt and does not wait for unrelated native work', async (t) => {
  let turn;
  const cancellations = [];
  const runner = interactiveRunner('dsh', (value) => { turn = value; }, (...args) => cancellations.push(args));
  const h = harness(t, 'dsh', { runner });
  const active = h.start('pending', '', {
    isSuperMaster: true, sourceMessageId: 'human', turnProfile: 'super_master_interactive', reportFailureToHub: true,
  });
  await until(() => !!turn);
  try {
    await h.bridge.handleEnvelope({ type: 'turn.cancel', sessionId: 'room', turnId: 'pending', payload: {} });
    await until(() => !h.bridge.hasActiveWork());
  } finally {
    turn.finish();
    await active;
  }
  assert.deepEqual(turn.pending(), ['unrelated']);
  assert.deepEqual(cancellations, []);
});

test('DSH settles its admitted Hub turn without waiting for later native work', async (t) => {
  let turn;
  const h = harness(t, 'dsh', { runner: interactiveRunner('dsh', (value) => { turn = value; }) });
  const active = h.start('admitted', '', {
    isSuperMaster: true, sourceMessageId: 'human', turnProfile: 'super_master_interactive',
  });
  await until(() => !!turn);
  try {
    turn.admit();
    turn.finish(false);
    await until(() => !h.bridge.hasActiveWork());
  } finally {
    turn.finish();
    await active;
  }
  assert.equal(h.events.filter((e) => e.type === 'turn.done').length, 1);
});

for (const pending of [false, true]) {
  test(`a runtime failure after soft wrap reports a ${pending ? 'pending' : 'failed'} handoff as unconfirmed`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let context;
    let finish;
    let failReceipt;
    const saves = [];
    const h = harness(t, 'dsh', {
      runner: {
        async runTurn(ctx) {
          context = ctx;
          ctx.interactiveWrap.start();
          await new Promise((resolve) => { finish = resolve; });
          throw new Error('Synthetic runtime failure');
        },
      },
      fetchImpl: async (url, init) => {
        if (url.endsWith('/followup')) {
          const failure = { ok: false, status: 503, json: async () => ({ error: 'Unavailable' }) };
          if (!pending) return failure;
          return new Promise((resolve) => { failReceipt = () => resolve(failure); });
        }
        if (url.endsWith('/messages')) saves.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({}) };
      },
    });
    const active = h.start('failure', '', {
      isSuperMaster: true, sourceMessageId: 'human', turnProfile: 'super_master_interactive', reportFailureToHub: true,
    });
    await until(() => !!finish);
    t.mock.timers.tick(150000);
    const handoff = context.hubTools.find((tool) => tool.name === 'manage_task_followup').execute({
      action: 'register', workOrderId: 'existing', nextGoal: 'Report the evidence',
    });
    try {
      if (pending) await until(() => !!failReceipt);
      else await handoff;
    } finally {
      finish();
      await active;
      failReceipt?.();
    }
    await handoff;
    assert.equal(saves.length, 1);
    assert.equal(saves[0].status, 'failed');
    assert.match(saves[0].content, /未确认持久交接回执/);
  });
}
