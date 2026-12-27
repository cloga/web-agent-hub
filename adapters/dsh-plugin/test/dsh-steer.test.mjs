import assert from 'node:assert/strict';
import test from 'node:test';
import { createCordisRunner } from '../src/runtime.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';

test('DSH runner.steer delivers next-step UserMessage into active agent.steer without cancelling turn', async () => {
  const listeners = new Map();
  const steeredMessages = [];
  const savedImages = [];
  let releaseTurn;
  const idlePromise = new Promise((resolve) => { releaseTurn = resolve; });
  let cancelled = false;
  const session = { id: 'dsh-steer-sess-1' };
  const agent = {
    session,
    model: { current: () => ({ provider: 'github-copilot', model: 'gemini-4-neon' }) },
    followup() {},
    steer(msg) { steeredMessages.push(msg); },
    cancel() { cancelled = true; releaseTurn(); },
    whenIdle() { return idlePromise; },
  };
  const ctx = {
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => listeners.get(name)?.delete(fn);
    },
    agents: { get: () => agent, open: async () => agent },
    attachments: {
      async saveImages(items) {
        savedImages.push(...items);
        return items.map((it, idx) => ({ id: `img_${idx}`, mediaType: it.mediaType }));
      },
    },
  };

  const runner = createCordisRunner(ctx);
  assert.equal(await runner.steer('hub-steer-1', { prompt: 'too early' }), false);

  const turnPromise = runner.runTurn({
    sessionId: 'hub-steer-1',
    turnId: 't-1',
    externalSessionId: session.id,
    prompt: 'first task',
    onDelta: () => {},
    onTool: () => {},
    signal: new AbortController().signal,
  });

  // Wait a tick for agent.followup + activeByQueueKey registration
  await new Promise((r) => setTimeout(r, 20));

  // Copilot-only Super Master autopilot steer must decline on DSH
  assert.equal(await runner.steer('hub-steer-1', { prompt: 'sm', requireSuperMasterAutopilot: true }), false);

  // Normal steer with text + image delivers into agent.steer()
  const accepted = await runner.steer('hub-steer-1', {
    prompt: '跨 provider 还是不去重',
    attachments: [{ mime: 'image/png', data: 'abc', filename: 'shot.png' }],
  });
  assert.equal(accepted, true);
  assert.equal(cancelled, false);
  assert.equal(steeredMessages.length, 1);
  assert.equal(steeredMessages[0].role, 'user');
  assert.equal(steeredMessages[0].content[0].text, '跨 provider 还是不去重');
  assert.equal(steeredMessages[0].content[1].type, 'image');
  assert.equal(savedImages.length, 1);

  releaseTurn();
  await turnPromise;

  // After turn settles, steer returns false cleanly
  assert.equal(await runner.steer('hub-steer-1', { prompt: 'after done' }), false);
});

test('DSH runner.steer declines once turn/end fires even before whenIdle resolves', async () => {
  const listeners = new Map();
  const emit = (name, ...args) => { for (const fn of listeners.get(name) || []) fn(...args); };
  const steeredMessages = [];
  let releaseIdle;
  const idlePromise = new Promise((resolve) => { releaseIdle = resolve; });
  const session = { id: 'dsh-steer-race-1' };
  const agent = {
    session,
    model: { current: () => ({ provider: 'github-copilot', model: 'gemini-4-neon' }) },
    followup() {},
    steer(msg) { steeredMessages.push(msg); },
    whenIdle() { return idlePromise; },
  };
  const ctx = {
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => listeners.get(name)?.delete(fn);
    },
    agents: { get: () => agent, open: async () => agent },
  };
  const runner = createCordisRunner(ctx);
  const turnPromise = runner.runTurn({
    sessionId: 'hub-steer-race',
    turnId: 't-race-1',
    externalSessionId: session.id,
    prompt: 'first',
    onDelta: () => {},
    onTool: () => {},
    signal: new AbortController().signal,
  });
  await new Promise((r) => setTimeout(r, 20));
  emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  // Still awaiting whenIdle(), but turn/end already fired -> steer MUST decline!
  assert.equal(await runner.steer('hub-steer-race', { prompt: 'late steer' }), false);
  assert.equal(steeredMessages.length, 0);
  releaseIdle();
  await turnPromise;
});

test('WebAgentHubBridge fallback steer marks turn.error with steeredOut=true, settles superseded turn, and skips failure card', async () => {
  const events = [];
  const reportedFailures = [];
  const persisted = [];
  let callIndex = 0;

  const runner = {
    async steer() { return false; },
    async runTurn({ turnId, signal }) {
      callIndex += 1;
      if (callIndex === 1) {
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('DSH turn cancelled.')), { once: true });
        });
      }
      return { text: `done:${turnId}`, externalSessionId: 'dsh-fb-1' };
    },
  };

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'dsh-host-fb',
    hostToken: 'tok',
    displayName: 'DSH Host',
    adapterType: 'dsh',
    runner,
    logger: { log() {}, warn() {}, error() {} },
  });
  bridge.publishToSession = (sessionId, type, turnId, payload) => {
    events.push({ sessionId, type, turnId, payload });
    return true;
  };
  bridge._reportTurnFailure = async (...args) => { reportedFailures.push(args); };
  bridge._persistMessageWithRetry = async (sid, body) => { persisted.push({ sid, body }); return { ok: true }; };

  const first = bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    sessionId: 's-fb-1',
    turnId: 't-first',
    hostId: 'dsh-host-fb',
    payload: { prompt: 'first', reportFailureToHub: true, workspacePath: process.cwd(), member: { memberId: 'owner', role: 'owner' } },
  });

  await new Promise((r) => setTimeout(r, 20));

  await bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    sessionId: 's-fb-1',
    turnId: 't-steer',
    hostId: 'dsh-host-fb',
    payload: { prompt: 'steered follow-up', deliveryMode: 'steer', workspacePath: process.cwd(), member: { memberId: 'owner', role: 'owner' } },
  });

  await first;
  await new Promise((r) => setTimeout(r, 40));

  const errEv = events.find((e) => e.type === 'turn.error' && e.turnId === 't-first');
  assert.ok(errEv, 'fallback steer should emit turn.error to clear old stream');
  assert.equal(errEv.payload.steeredOut, true);
  assert.equal(reportedFailures.length, 0, 'fallback steer must not call _reportTurnFailure');
  const supersededSettlement = persisted.find((p) => p.body.turnId === 't-first' && p.body.steeredOut === true && p.body.status === 'superseded');
  assert.ok(supersededSettlement, 'fallback steer must settle the superseded turn on Hub to avoid orphan queue recovery');
  const steerDone = events.find((e) => e.type === 'turn.done' && e.turnId === 't-steer');
  assert.ok(steerDone, 'steered turn should complete cleanly');
});
