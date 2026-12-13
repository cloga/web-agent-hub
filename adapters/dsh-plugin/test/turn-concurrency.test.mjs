import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';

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
  const gates = new Map();
  const promises = [];
  const warnings = [];
  const steers = [];
  const bridge = new WebAgentHubBridge({
    adapterType, hostId: 'host', hubUrl: 'https://hub.example', hostToken: 'test',
    workspacesMap: { family: root }, getToolchains: null,
    logger: { warn: (...args) => warnings.push(args.join(' ')), error: assert.fail },
    fetchImpl: async (url, init) => {
      requests.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      return { ok: true, json: async () => ({}) };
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
  const start = (turnId, participantId = '', extra = {}) => {
    const promise = bridge.handleEnvelope({
      type: 'turn.start', sessionId: 'room', turnId,
      payload: { prompt: turnId, ...(participantId ? { participantId } : {}), ...extra },
    });
    promises.push(promise);
    return promise;
  };
  t.after(async () => {
    bridge.stop();
    for (const resolve of gates.values()) resolve();
    await Promise.all(promises);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { bridge, calls, events, requests, gates, start, warnings, steers };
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

  test(`${adapterType}: heartbeat reports live and queued load while retaining busy/status`, async (t) => {
    const h = harness(t, adapterType);
    h.start('a', 'a');
    h.start('b', 'b');
    await until(() => h.calls.length === 2);
    await h.start('a-next', 'a');
    await h.start('b-next', 'b');
    await h.start('b-third', 'b');
    await h.bridge.sendHeartbeat();
    const body = h.requests.find((req) => req.url.endsWith('/heartbeat')).body;
    assert.equal(body.activeTurnsCount, 2);
    assert.equal(body.queuedTurnsCount, 3);
    assert.equal(body.busy, true);
    assert.equal(body.status, 'busy');
  });

  test(`${adapterType}: participant trace accounting keeps 80 steps and cumulative totals isolated on sync`, async (t) => {
    const h = harness(t, adapterType);
    h.start('a', 'a');
    h.start('b', 'b');
    await until(() => h.calls.length === 2);
    for (let i = 1; i <= 85; i += 1) {
      h.calls[0].onTool(`step-a-${i}`);
    }
    h.calls[1].onTool('step-b-1');
    h.events.length = 0;
    await h.bridge.handleEnvelope({ type: 'session.sync', sessionId: 'room', payload: {} });
    const states = h.events.filter((ev) => ev.type === 'turn.state');
    assert.equal(states.length, 2);
    const stateA = states.find((ev) => ev.turnId === 'a');
    const stateB = states.find((ev) => ev.turnId === 'b');
    assert.equal(stateA.payload.participantId, 'a');
    assert.equal(stateA.payload.tools.length, 80);
    assert.equal(stateA.payload.tools[0], 'step-a-6');
    assert.equal(stateA.payload.tools[79], 'step-a-85');
    assert.equal(stateA.payload.totalToolCount, 86);
    assert.equal(stateA.payload.totalCount, 86);
    assert.equal(stateB.payload.participantId, 'b');
    assert.equal(stateB.payload.totalToolCount, 2);
    assert.equal(stateB.payload.tools.at(-1), 'step-b-1');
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

test('heartbeat capacity accepts only integer environment values in 1..32, defaults to 4 and warns on invalid values', async (t) => {
  const previous = process.env.HUB_MAX_CONCURRENT_TURNS;
  t.after(() => {
    if (previous === undefined) delete process.env.HUB_MAX_CONCURRENT_TURNS;
    else process.env.HUB_MAX_CONCURRENT_TURNS = previous;
  });
  for (const value of [undefined, '1', '32', '8', '', '0', '33', '-1', '1.5', '4x', '1e1', 'Infinity']) {
    if (value === undefined) delete process.env.HUB_MAX_CONCURRENT_TURNS;
    else process.env.HUB_MAX_CONCURRENT_TURNS = value;
    const h = harness(t, 'copilot-cli');
    await h.bridge.sendHeartbeat();
    const body = h.requests.find((req) => req.url.endsWith('/heartbeat')).body;
    const valid = ['1', '32', '8'].includes(value);
    assert.equal(body.maxRecommendedConcurrency, valid ? Number(value) : 4, `value ${value}`);
    assert.equal(body.activeTurnsCount, 0);
    assert.equal(body.queuedTurnsCount, 0);
    assert.equal(body.busy, false);
    assert.equal(h.warnings.some((warning) => warning.includes('HUB_MAX_CONCURRENT_TURNS')), value !== undefined && !valid);
  }
});
