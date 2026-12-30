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

test('WebAgentHubBridge treats trusted continuation_merge turn.cancel as steeredOut/superseded on both DSH and Copilot (running + queued) and ignores untrusted reason', async () => {
  for (const adapterType of ['dsh', 'copilot-cli']) {
    const events = [];
    const reportedFailures = [];
    const persisted = [];

    const runner = {
      async runTurn({ turnId, signal }) {
        await new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new Error(adapterType === 'dsh' ? 'DSH turn cancelled.' : 'Copilot turn cancelled.')),
            { once: true },
          );
        });
        return { text: `unreachable:${turnId}` };
      },
    };

    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test',
      hostId: `${adapterType}-host-cont`,
      hostToken: 'tok',
      displayName: `${adapterType} Host`,
      adapterType,
      runner,
      logger: { log() {}, warn() {}, error() {} },
    });
    bridge.publishToSession = (sessionId, type, turnId, payload) => {
      events.push({ sessionId, type, turnId, payload });
      return true;
    };
    bridge._reportTurnFailure = async (...args) => { reportedFailures.push(args); };
    bridge._persistMessageWithRetry = async (sid, body) => { persisted.push({ sid, body }); return { ok: true }; };

    // 1. Running turn cancelled with trusted continuation_merge -> steeredOut=true, status=superseded, no _reportTurnFailure
    const runningTurn = bridge.handleEnvelope({
      v: '1.0',
      type: 'turn.start',
      sessionId: 's-cont-1',
      turnId: 't-run-1',
      hostId: `${adapterType}-host-cont`,
      payload: { prompt: '半句话', reportFailureToHub: true, workspacePath: process.cwd(), member: { memberId: 'owner', role: 'owner' } },
    }, { fromHub: true });
    await new Promise((r) => setTimeout(r, 20));

    // Also enqueue a queued turn on the same session and cancel it with continuation_merge
    await bridge.handleEnvelope({
      v: '1.0',
      type: 'turn.start',
      sessionId: 's-cont-1',
      turnId: 't-queued-2',
      hostId: `${adapterType}-host-cont`,
      payload: { prompt: '排队半句', reportFailureToHub: true, workspacePath: process.cwd(), member: { memberId: 'owner', role: 'owner' } },
    }, { fromHub: true });

    const active = bridge.activeTurns.get('t-run-1');
    assert.ok(active, `${adapterType}: the running fixture must be live`);
    const originalCancel = active.cancel;
    let cancelCalls = 0;
    active.cancel = () => { cancelCalls += 1; return originalCancel(); };
    await bridge.handleEnvelope({
      v: '1.0',
      type: 'turn.cancel',
      sessionId: 's-unrelated',
      turnId: 't-run-1',
      hostId: `${adapterType}-host-cont`,
      payload: { reason: 'voice_barge_in' },
    }, { fromHub: true });
    assert.equal(cancelCalls, 0, `${adapterType}: a voice stop cannot cancel a turn in another session`);

    const scopedCancel = {
      v: '1.0',
      type: 'turn.cancel.scoped',
      sessionId: 's-cont-1',
      turnId: 't-run-1',
      hostId: `${adapterType}-host-cont`,
      payload: { reason: 'continuation_merge' },
    };
    const receiveRelayCancel = (data, from = 'server') => bridge._handlePubSubMessage({ type: 'message', from, dataType: 'json', data });
    await receiveRelayCancel(scopedCancel, 'group');
    await receiveRelayCancel({ ...scopedCancel, sessionId: '' });
    assert.equal(cancelCalls, 0, `${adapterType}: relay cancel requires trusted routing and a session binding`);

    await receiveRelayCancel({
      v: '1.0',
      type: 'turn.cancel.scoped',
      sessionId: 's-cont-1',
      turnId: 't-queued-2',
      hostId: `${adapterType}-host-cont`,
      payload: { reason: 'continuation_merge' },
    });

    await receiveRelayCancel(scopedCancel);
    assert.equal(cancelCalls, 1, `${adapterType}: trusted relay cancellation must stop the bound active turn`);

    await runningTurn;
    await new Promise((r) => setTimeout(r, 20));

    const runErr = events.find((e) => e.type === 'turn.error' && e.turnId === 't-run-1');
    assert.ok(runErr, `${adapterType}: running continuation_merge should emit turn.error`);
    assert.equal(runErr.payload.steeredOut, true, `${adapterType}: running continuation_merge must set steeredOut=true`);
    assert.equal(reportedFailures.length, 0, `${adapterType}: continuation_merge must not call _reportTurnFailure`);
    assert.ok(
      persisted.some((p) => p.body.turnId === 't-run-1' && p.body.steeredOut === true && p.body.status === 'superseded'),
      `${adapterType}: running continuation_merge must settle via status=superseded`,
    );

    const qErr = events.find((e) => e.type === 'turn.error' && e.turnId === 't-queued-2');
    assert.ok(qErr, `${adapterType}: queued continuation_merge should emit turn.error`);
    assert.equal(qErr.payload.steeredOut, true, `${adapterType}: queued continuation_merge must set steeredOut=true`);
    assert.ok(
      persisted.some((p) => p.body.turnId === 't-queued-2' && p.body.steeredOut === true && p.body.status === 'superseded'),
      `${adapterType}: queued continuation_merge must settle via status=superseded`,
    );

    // 2. Untrusted (fromHub: false) continuation_merge must NOT suppress failure reporting
    const untrustedTurn = bridge.handleEnvelope({
      v: '1.0',
      type: 'turn.start',
      sessionId: 's-cont-2',
      turnId: 't-untrusted-3',
      hostId: `${adapterType}-host-cont`,
      payload: { prompt: '普通打断', reportFailureToHub: true, workspacePath: process.cwd(), member: { memberId: 'owner', role: 'owner' } },
    }, { fromHub: true });
    await new Promise((r) => setTimeout(r, 20));
    await bridge.handleEnvelope({
      v: '1.0',
      type: 'turn.cancel',
      sessionId: 's-cont-2',
      turnId: 't-untrusted-3',
      hostId: `${adapterType}-host-cont`,
      payload: { reason: 'continuation_merge' },
    }, { fromHub: false });
    await untrustedTurn;

    const untrustedErr = events.find((e) => e.type === 'turn.error' && e.turnId === 't-untrusted-3');
    assert.equal(untrustedErr?.payload?.steeredOut, undefined, `${adapterType}: untrusted cancel must not set steeredOut`);
    assert.equal(reportedFailures.length, 1, `${adapterType}: untrusted cancel must preserve normal failure reporting`);

    // 3. Turn paused in _preparingTurns (during async getWorkspaceTree) cancelled with trusted continuation_merge -> steeredOut=true, status=superseded, no _reportTurnFailure
    let releasePrep;
    const prepEntered = new Promise((resolve) => {
      bridge.getWorkspaceTree = async () => {
        resolve();
        await new Promise((res) => { releasePrep = res; });
        return [{ path: process.cwd() }];
      };
    });
    const prepTurn = bridge.handleEnvelope({
      v: '1.0',
      type: 'turn.start',
      sessionId: 's-cont-prep',
      turnId: 't-prep-4',
      hostId: `${adapterType}-host-cont`,
      payload: { prompt: '准备期半句', reportFailureToHub: true, workspacePath: process.cwd(), member: { memberId: 'kid', role: 'family' } },
    }, { fromHub: true });
    await prepEntered;
    assert.equal(bridge._preparingTurns.has('t-prep-4'), true, `${adapterType}: turn must be inside _preparingTurns`);
    await bridge.handleEnvelope({
      v: '1.0',
      type: 'turn.cancel',
      sessionId: 's-cont-prep',
      turnId: 't-prep-4',
      hostId: `${adapterType}-host-cont`,
      payload: { reason: 'continuation_merge' },
    }, { fromHub: true });
    if (releasePrep) releasePrep();
    await prepTurn;

    const prepErr = events.find((e) => e.type === 'turn.error' && e.turnId === 't-prep-4');
    assert.ok(prepErr, `${adapterType}: preparing continuation_merge should emit turn.error`);
    assert.equal(prepErr.payload.steeredOut, true, `${adapterType}: preparing continuation_merge must set steeredOut=true`);
    assert.equal(reportedFailures.length, 1, `${adapterType}: preparing continuation_merge must not call _reportTurnFailure`);
    assert.ok(
      persisted.some((p) => p.body.turnId === 't-prep-4' && p.body.steeredOut === true && p.body.status === 'superseded'),
      `${adapterType}: preparing continuation_merge must settle via status=superseded`,
    );
  }
});
