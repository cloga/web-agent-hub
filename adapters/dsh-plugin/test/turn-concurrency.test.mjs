import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
  const pubsub = (data, from = 'server') => bridge._handlePubSubMessage({ type: 'message', from, data });
  const start = (turnId, participantId = '', extra = {}, from, sessionId = 'room') => {
    const envelope = {
      type: 'turn.start', hostId: 'host', sessionId, turnId,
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
  return { bridge, calls, events, requests, gates, start, pubsub, warnings, steers, root };
}

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType}: only a trusted Project Lead start mounts cached packs and scoped orchestration tools`, async (t) => {
    const calls = [];
    const { root, start } = harness(t, adapterType, {
      runner: { async runTurn(context) { calls.push(context); return { text: 'Ready' }; } },
    });
    const pack = { id: 'toolkit', repo: 'example-owner/toolkit', ref: 'main', enabled: true };
    const base = path.join(root, '.hub-capabilities');
    const checkout = path.join(base, pack.id);
    fs.mkdirSync(checkout, { recursive: true });
    fs.writeFileSync(path.join(checkout, 'AGENTS.md'), 'Use the toolkit for this fixture.');
    const git = (...args) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8' }).trim();
    git('init', '--quiet');
    git('add', 'AGENTS.md');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '--quiet', '-m', 'Seed capability cache');
    const commit = git('rev-parse', '--verify', '--short', 'HEAD^{commit}');
    const generation = 'fixture';
    fs.mkdirSync(path.join(base, '@sync-complete'));
    fs.writeFileSync(path.join(base, '@sync-complete', pack.id), generation);
    fs.writeFileSync(path.join(base, 'toolkit.hub-sync-meta.json'),
      JSON.stringify({ ...pack, generation, commit, syncedAtMs: Date.now() }));
    const payload = {
      sessionRole: 'project_coordinator', foregroundInteractive: true, executionMode: 'autopilot',
      projectId: 'proj_platform', sourceMessageId: 'm_owner',
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'family' },
      capabilityPacks: [pack], superMasterSystemPrompt: 'Scoped Owner policy', localEditPolicy: 'orchestrate_only',
      ...(adapterType === 'copilot-cli' ? { nativeContextEligible: true, nativeContextSessionId: 'native-lead' } : {}),
    };
    await start('trusted', '', payload, 'server', 'project-lead');
    await start('allowed', '', { ...payload, localEditPolicy: 'allow_local_edit' }, 'server', 'project-lead');
    await start('default', '', { ...payload, localEditPolicy: undefined }, 'server', 'project-lead');
    await start('untrusted', '', { ...payload, localEditPolicy: 'allow_local_edit', foregroundInteractive: undefined }, undefined, 'untrusted-project-lead');
    const [trusted, allowed, defaulted, untrusted] = calls;
    assert.match(trusted.prompt, /<capability_packs_runtime_status>/);
    assert.match(trusted.prompt, /\.hub-capabilities\/toolkit/);
    assert.match(trusted.prompt, /已缓存/);
    assert.equal(trusted.nativeContextSessionId, adapterType === 'copilot-cli' ? 'native-lead' : undefined);
    assert.equal(trusted.executionMode, 'readonly');
    assert.equal(trusted.localEditPolicy, 'orchestrate_only');
    assert.equal(trusted.systemPrompt, 'Scoped Owner policy');
    const scopedTools = ['append_task', 'ask_agents', 'dispatch_task', 'get_github_auth_status', 'get_project_directory',
      'get_task_status', 'list_repo_pull_requests', 'manage_task_followup', 'manage_watch_batch',
      'read_session_reference', 'stop_task'];
    assert.deepEqual(trusted.hubTools.map((tool) => tool.name).sort(), scopedTools);
    assert.ok(!untrusted.hubTools.some((tool) => scopedTools.includes(tool.name)));
    assert.doesNotMatch(untrusted.prompt, /capability_packs_runtime_status/);
    assert.equal(untrusted.nativeContextSessionId, undefined);
    assert.equal(untrusted.systemPrompt, undefined);
    assert.equal(untrusted.localEditPolicy, 'orchestrate_only');
    assert.equal(untrusted.executionMode, 'readonly');
    assert.equal(allowed.localEditPolicy, 'allow_local_edit');
    assert.equal(allowed.executionMode, 'autopilot');
    assert.equal(defaulted.localEditPolicy, 'orchestrate_only');
    assert.equal(defaulted.executionMode, 'readonly');
  });

  test(`${adapterType}: Steer cannot reuse a Project Lead turn with local write access`, async (t) => {
    const h = harness(t, adapterType);
    const lead = { sessionRole: 'project_coordinator', foregroundInteractive: true, executionMode: 'autopilot' };
    const active = h.start('local', '', { ...lead, localEditPolicy: 'allow_local_edit' }, 'server', 'project-lead');
    await until(() => h.gates.has('local'));
    await h.start('next', '', { ...lead, deliveryMode: 'steer' }, 'server', 'project-lead');
    assert.equal(h.steers.length, 0);
    assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 1);
    assert.equal(h.calls[0].signal.aborted, false);
    h.gates.get('local')();
    await active;
    await until(() => h.gates.has('next'));
    assert.equal(h.calls[1].executionMode, 'readonly');
    h.gates.get('next')();
  });

  test(`${adapterType}: Project Lead Steer reuses matching allow_local_edit turns but isolates overrides, cross-mode, and untrusted steers`, async (t) => {
    const h = harness(t, adapterType);
    const lead = { sessionRole: 'project_coordinator', foregroundInteractive: true, executionMode: 'autopilot', localEditPolicy: 'allow_local_edit' };

    // Same policy + same executionMode + non-override + trusted interactive -> steers running turn.
    const active = h.start('local-1', '', lead, 'server', 'project-lead');
    await until(() => h.gates.has('local-1'));
    const steer = { ...lead, deliveryMode: 'steer', projectLeadSteerParentTurnId: 'local-1' };
    await h.start('steer-ok', '', steer, 'server', 'project-lead');
    assert.equal(h.steers.length, 1);
    assert.equal(h.steers[0].turnId, 'steer-ok');
    assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 0);
    assert.equal(h.calls[0].signal.aborted, false);

    // Cross-executionMode, one-time override, allowLocalEditOnce, and untrusted steers stay queued.
    await h.start('steer-hitl', '', { ...steer, executionMode: 'hitl' }, 'server', 'project-lead');
    await h.start('steer-override', '', { ...steer, localEditOverride: 'turn_once' }, 'server', 'project-lead');
    await h.start('steer-once', '', { ...steer, allowLocalEditOnce: true }, 'server', 'project-lead');
    await h.start('steer-untrusted', '', { ...lead, foregroundInteractive: undefined, deliveryMode: 'steer' }, undefined, 'project-lead');
    assert.equal(h.steers.length, 1);
    assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 4);
    assert.equal(h.calls[0].signal.aborted, false);
    h.gates.get('local-1')();
    await active;
    for (const id of ['steer-hitl', 'steer-override', 'steer-once', 'steer-untrusted']) {
      await until(() => h.gates.has(id));
      h.gates.get(id)();
    }
    await until(() => !h.bridge.hasActiveWork());

    // Running one-time override turn refuses even an identical allow_local_edit trusted steer.
    const overrideTurn = h.start('once-parent', '', { ...lead, localEditOverride: 'turn_once' }, 'server', 'project-lead');
    await until(() => h.gates.has('once-parent'));
    await h.start('after-once', '', { ...steer, projectLeadSteerParentTurnId: 'once-parent' }, 'server', 'project-lead');
    assert.equal(h.steers.length, 1);
    assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 1);
    h.gates.get('once-parent')();
    await overrideTurn;
    await until(() => h.gates.has('after-once'));
    h.gates.get('after-once')();
  });

  test(`${adapterType}: Project Lead Steer queues without cancelling parent when runner declines native delivery`, async (t) => {
    const h = harness(t, adapterType);
    h.bridge.runner.steer = async () => false;
    const lead = { sessionRole: 'project_coordinator', foregroundInteractive: true, executionMode: 'autopilot', localEditPolicy: 'allow_local_edit' };
    const active = h.start('parent', '', lead, 'server', 'project-lead');
    await until(() => h.gates.has('parent'));
    await h.start('declined-steer', '', { ...lead, deliveryMode: 'steer', projectLeadSteerParentTurnId: 'parent' }, 'server', 'project-lead');
    assert.equal(h.calls[0].signal.aborted, false, 'declined Project Lead steer must not cancel the live parent');
    assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 1);
    h.gates.get('parent')();
    await active;
    await until(() => h.gates.has('declined-steer'));
    assert.equal(h.calls[1].turnId, 'declined-steer');
    assert.equal(h.calls[1].executionMode, 'autopilot');
    h.gates.get('declined-steer')();
  });

  test(`${adapterType}: delayed Project Lead Steer cannot join a replacement turn`, async (t) => {
    const h = harness(t, adapterType);
    const lead = { sessionRole: 'project_coordinator', foregroundInteractive: true, executionMode: 'hitl', localEditPolicy: 'allow_local_edit' };
    const parent = h.start('replacement', '', lead, 'server', 'project-lead');
    await until(() => h.gates.has('replacement'));
    try {
      for (const [id, projectLeadSteerParentTurnId] of [['stale', 'finished-parent'], ['unbound', undefined]]) {
        await h.start(id, '', { ...lead, deliveryMode: 'steer', projectLeadSteerParentTurnId }, 'server', 'project-lead');
      }
      assert.equal(h.steers.length, 0);
      assert.equal(h.calls[0].signal.aborted, false);
      assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 2);
    } finally {
      h.gates.get('replacement')();
      await parent;
    }
    for (const id of ['stale', 'unbound']) {
      await until(() => h.gates.has(id));
      h.gates.get(id)();
    }
  });

  test(`${adapterType}: uncapped cross-session turns run concurrently and drain in session order`, async (t) => {
    const h = harness(t, adapterType, { maxQueuedTurns: 2 });
    const ids = Array.from({ length: 6 }, (_, index) => `session-${index + 1}`);
    const running = ids.map((id) => h.start(id, '', {}, undefined, id));
    await until(() => h.calls.length + h.bridge.getActiveTurnDiagnostics().queuedTurns === ids.length);
    assert.equal(h.calls.length, ids.length, 'all sessions reach the runner before any turn completes');
    await h.bridge.sendHeartbeat();
    const heartbeat = h.requests.find((r) => r.url.endsWith('/heartbeat')).body;
    assert.deepEqual([heartbeat.activeTurnsCount, heartbeat.queuedTurnsCount], [6, 0]);

    await h.start('followup', '', {}, undefined, ids[0]);
    await h.start('discard', '', {}, undefined, ids[0]);
    assert.equal(h.gates.has('followup'), false);
    assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 2);
    const interactive = h.start('interactive', '', {
      foregroundInteractive: true, restartReplayEligible: true,
    }, 'server', 'interactive-session');
    await until(() => h.gates.has('interactive'));
    await h.bridge.sendHeartbeat();
    const withFollowup = h.requests.filter((r) => r.url.endsWith('/heartbeat')).at(-1).body;
    assert.deepEqual([withFollowup.activeTurnsCount, withFollowup.queuedTurnsCount], [7, 0]);
    assert.ok(withFollowup.activeTurnIds.includes('followup'));
    await h.bridge.handleEnvelope({ type: 'turn.cancel', sessionId: ids[0], turnId: 'discard' });
    assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 1);

    let drained = 0;
    h.bridge.startDraining(() => drained++);
    assert.equal(drained, 0);

    for (const id of [...ids.slice(1), 'interactive']) h.gates.get(id)();
    await Promise.all([...running.slice(1), interactive]);
    assert.equal(h.gates.has('followup'), false, 'a different session finishing cannot release the queued turn');
    h.gates.get(ids[0])();
    await Promise.all(running);
    await until(() => h.gates.has('followup'));
    assert.equal(drained, 0);
    assert.ok(h.calls.every(({ signal }) => !signal.aborted));
    h.gates.get('followup')();
    await until(() => drained === 1);
    assert.equal(h.bridge.hasActiveWork(), false);
    assert.equal(h.gates.has('discard'), false);
  });

  test(`${adapterType}: interactive overflow settings apply only when the turn cap is set`, (t) => {
    const options = { adapterType, maxInteractiveOverflowSlots: 'invalid' };
    const bridge = new WebAgentHubBridge(options);
    t.after(() => bridge.stop());
    assert.throws(() => new WebAgentHubBridge({ ...options, maxConcurrentTurns: '1' }),
      /WEB_AGENT_HUB_INTERACTIVE_OVERFLOW_SLOTS/);
  });

  test(`${adapterType}: bounded cross-session admission counts preparation and recovers after cancellation and failure`, async (t) => {
    const preparation = Promise.withResolvers();
    t.after(() => preparation.resolve({ ok: true }));
    let preflights = 0;
    const h = harness(t, adapterType, {
      maxConcurrentTurns: 1, maxQueuedTurns: 2,
      runTurnPreflightImpl: () => {
        if (++preflights === 1) return preparation.promise;
        throw new Error('preparation test failure');
      },
    });
    const start = (id, extra = {}) => h.start(id, '', extra, undefined, id);
    const job = (id) => ({ taskType: 'implementation', executionMode: 'autopilot',
      workOrderId: id, workOrderRoomId: 'room', reportFailureToHub: true });
    const preparing = start('preparing', job('preparing'));
    await until(() => preflights === 1);
    await start('cancel-queued');
    await start('throws', job('throws'));
    await start('overflow', job('overflow'));
    assert.equal(h.calls.length, 0);
    assert.equal(preflights, 1);
    assert.ok(h.events.some((e) => e.turnId === 'cancel-queued' && e.payload.queued === true));
    assert.ok(!h.events.some((e) => e.turnId === 'throws' && e.type === 'turn.tool'));
    assert.ok(h.events.some((e) => e.turnId === 'overflow' && e.payload.code === 'HOST_CAPACITY_EXCEEDED'
      && e.payload.retryable === true && e.payload.zeroSideEffect === true));
    assert.ok(h.requests.some((r) => r.url.endsWith('/sessions/overflow/messages') && r.body?.failurePhase === 'pre_start'
      && r.body?.deliveryBinding?.workOrderId === 'overflow'));
    await h.bridge.sendHeartbeat();
    const heartbeat = h.requests.find((r) => r.url.endsWith('/heartbeat')).body;
    assert.deepEqual([heartbeat.activeTurnsCount, heartbeat.queuedTurnsCount], [1, 2]);

    await h.bridge.handleEnvelope({ type: 'turn.cancel', sessionId: 'cancel-queued', turnId: 'cancel-queued' });
    await start('next');
    await h.bridge.handleEnvelope({ type: 'turn.cancel', sessionId: 'preparing', turnId: 'preparing' });
    assert.equal(preflights, 1);
    preparation.resolve({ ok: true });
    await preparing;
    await until(() => h.calls.length === 1);
    assert.equal(h.calls[0].turnId, 'next');
    assert.ok(h.events.some((e) => e.turnId === 'throws' && e.payload.failurePhase === 'pre_start'));
    await start('after-success');
    assert.equal(h.calls.length, 1);
    h.gates.get('next')();
    await until(() => h.calls.length === 2);
    assert.equal(h.calls[1].turnId, 'after-success');
  });

  test(`${adapterType}: stale cancellation holds the slot until the runner actually settles`, async (t) => {
    const first = Promise.withResolvers();
    t.after(() => first.resolve({ text: '' }));
    const started = [];
    const h = harness(t, adapterType, { maxConcurrentTurns: 1, staleTurnIdleMs: 100, staleTurnCancelGraceMs: 0,
      runner: { runTurn: ({ turnId }) => {
        started.push(turnId);
        return turnId === 'a' ? first.promise : { text: 'done' };
      } } });
    const active = h.start('a');
    await until(() => started.length === 1);
    await h.start('b', '', {}, undefined, 'other');
    assert.deepEqual(h.bridge.reapStaleTurns(Date.now() + 200), ['a']);
    assert.deepEqual(started, ['a']);
    first.resolve({ text: '' });
    await active;
    await until(() => started.length === 2);
    assert.deepEqual(started, ['a', 'b']);
  });

  test(`${adapterType}: stalled workspace discovery cannot hold a slot indefinitely`, async (t) => {
    const discovery = Promise.withResolvers();
    t.after(() => discovery.resolve([]));
    let probing = false;
    const h = harness(t, adapterType, { maxConcurrentTurns: 1, heartbeatCollectTimeoutMs: 100,
      getWorkspaceTree: () => {
        probing = true;
        return discovery.promise;
      } });
    const preparing = h.start('discovery', '', { workspacePath: path.join(os.tmpdir(), 'unapproved-workspace') });
    await until(() => probing);
    await h.start('next', '', {}, undefined, 'other');
    assert.equal(h.calls.length, 0);
    await preparing;
    await until(() => h.calls.length === 1);
    assert.equal(h.calls[0].turnId, 'next');
    assert.ok(h.warnings.some((message) => message.includes('workspace discovery timed out')));
    assert.ok(h.events.some((event) => event.turnId === 'discovery' && event.type === 'turn.error'));
  });

  for (const sessionId of ['room', 'other']) {
    test(`${adapterType}: quiet wakes queued in ${sessionId} stay silent but still upload the receipt`, async (t) => {
      const h = harness(t, adapterType, { maxConcurrentTurns: 1, maxQueuedTurns: 1 });
      h.bridge.publishToSession = WebAgentHubBridge.prototype.publishToSession;
      h.bridge._sendWs = (frame) => { if (frame.data) h.events.push(frame.data); return true; };
      h.start('foreground');
      await until(() => h.calls.length === 1);
      const turnId = 't_followup_batch_quiet';
      const overflowId = 't_followup_batch_quiet_overflow';
      const quietWake = { quietPolicy: { hidden: true, redDotAllowed: false }, executionMode: 'readonly' };
      await h.start(turnId, '', quietWake, undefined, sessionId);
      await h.start(overflowId, '', { ...quietWake, reportFailureToHub: true }, undefined, sessionId);
      assert.ok(h.requests.some((request) => request.body?.turnId === overflowId && request.body.failurePhase === 'pre_start'));
      h.gates.get('foreground')();
      await until(() => h.calls.length === 2);
      await h.bridge.handleEnvelope({ type: 'session.sync', sessionId });
      h.gates.get(turnId)();
      await until(() => h.bridge.activeTurns.size === 0);
      assert.ok(h.events.some((event) => event.turnId === 'foreground' && event.type === 'turn.done'));
      assert.deepEqual(h.events.filter((event) => [turnId, overflowId].includes(event.turnId)), []);
      assert.ok(h.requests.some((request) => request.body?.turnId === turnId && request.body.role === 'assistant'));
    });
  }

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
    const h = harness(t, adapterType, { maxConcurrentTurns: 2, maxQueuedTurns: 2 });
    h.start('a', 'a');
    h.start('b', 'b');
    await until(() => h.calls.length === 2);
    await h.start('a-queued', 'a');
    await h.start('b-queued', 'b');
    const steer = h.bridge.runner.steer;
    h.bridge.runner.steer = async () => false;
    await h.start('overflow-steer', 'a', { deliveryMode: 'steer' });
    assert.equal(h.calls[0].signal.aborted, false);
    assert.ok(h.events.some((e) => e.turnId === 'overflow-steer' && e.payload.code === 'HOST_CAPACITY_EXCEEDED'));
    h.bridge.runner.steer = steer;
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

  if (adapterType === 'dsh') {
    test('dsh: a running tool uses its own silence limit before reaping', async (t) => {
      const minute = 60_000;
      const h = harness(t, adapterType, { staleTurnIdleMs: 10 * minute, staleToolIdleMs: 20 * minute });
      h.start('tool-a', 'a');
      await until(() => h.calls.length === 1);
      h.calls[0].onTool('running', { id: 'tool', phase: 'start', name: 'shell' });
      const started = h.bridge.activeTurns.get('tool-a').lastActivityAt;
      assert.deepEqual(h.bridge.reapStaleTurns(started + 10 * minute), []);
      assert.deepEqual(h.bridge.reapStaleTurns(started + 20 * minute), ['tool-a']);
      assert.equal(h.calls[0].signal.aborted, true);
    });
  }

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

  test(`${adapterType}: heartbeat reports active and draining work without counting uncapped session queues`, async (t) => {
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
    assert.equal(body.queuedTurnsCount, 0);
    assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 3);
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
        async resumeSession(sessionId, options) {
          assert.equal(sessionId, 'native');
          return this.createSession({ ...options, resumed: true });
        }
        async createSession({ hooks, tools, systemMessage, resumed = false }) {
          return {
            sessionId: 'native',
            on(listener) { this.emit = listener; return () => {}; },
            send: () => assert.fail('Budget must not send a second prompt'),
            abort: () => assert.fail('Budget must not abort the current prompt'),
            sendAndWait: ({ prompt }) => new Promise((resolve) => started({
              prompt, resumed, instructions: [systemMessage?.content, hooks?.onUserPromptSubmitted?.({ prompt })?.additionalContext]
                .filter(Boolean).join('\n\n'),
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
        hasTool: (name) => registry.has(name),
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
  test(`${adapterType}: a structured PR candidate is scoped to this executor turn, including on resume`, async (t) => {
    const turns = [];
    t.after(() => turns.forEach((turn) => turn.finish()));
    const h = harness(t, adapterType, {
      runner: interactiveRunner(adapterType, (turn) => turns.push(turn)),
      runTurnPreflightImpl: async () => ({ ok: true, githubTaskContext: null }),
    });
    const payload = {
      workOrderId: 'wo', workOrderRoomId: 'sm', verificationStrategy: 'hub_unified_premerge',
      projectRepo: { repo: 'sample/repo' }, taskType: 'implementation', executionMode: 'autopilot',
      ...(adapterType === 'dsh' ? { dshSessionId: 'native' } : {}),
      member: { role: 'owner', workspaceKey: 'family' }, reportFailureToHub: true,
    };
    const args = { prNumber: 12, headSha: 'c'.repeat(40), riskTier: 'L3', passedChecks: ['api-unit'] };
    const first = h.start('primary', '', payload);
    await until(() => turns.length === 1);
    const submit = turns[0].tool('submit_pr_ready');
    if (adapterType === 'dsh') assert.equal(JSON.parse(await submit(args)).code, 'TURN_INACTIVE');
    turns[0].admit?.();
    assert.equal(JSON.parse(await submit({ ...args, repo: 'wrong/repo' })).ok, false);
    assert.equal(JSON.parse(await submit({ ...args, headSha: 'abc' })).ok, false);
    assert.equal(JSON.parse(await submit(args)).staged, true);
    assert.equal(JSON.parse(await submit(args)).staged, true);
    assert.equal(h.requests.filter(({ url }) => url.endsWith('/messages')).length, 0);
    if (adapterType === 'dsh') {
      turns[0].finish(false);
      assert.equal(JSON.parse(await submit({ ...args, prNumber: 88 })).code, 'TURN_INACTIVE');
    }
    turns[0].finish();
    await first;
    if (adapterType === 'dsh') assert.equal(turns[0].hasTool('submit_pr_ready'), false);
    const next = h.start('followup', '', { ...payload, workOrderAppendId: 'append' });
    await until(() => turns.length === 2);
    turns[1].admit?.();
    if (adapterType === 'copilot-cli') assert.equal(turns[1].resumed, true);
    assert.equal(JSON.parse(await submit(args)).code, 'TURN_INACTIVE');
    const updated = { ...args, headSha: 'd'.repeat(40) };
    assert.equal(JSON.parse(await turns[1].tool('submit_pr_ready')(updated)).staged, true);
    turns[1].finish();
    await next;
    const receipts = h.requests.filter(({ url }) => url.endsWith('/messages')).map(({ body }) => body);
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0].deliveryEvidence.prUrl, 'https://github.com/sample/repo/pull/12');
    assert.equal(receipts[0].deliveryEvidence.requiresHumanApproval, true);
    assert.equal(receipts[1].deliveryEvidence.headSha, updated.headSha);
    assert.equal(receipts[1].deliveryBinding.workOrderAppendId, 'append');
  });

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
    let dispatchKey;
    const h = harness(t, adapterType, {
      runner,
      fetchImpl: async (url, init) => {
        if (url.endsWith('/work-orders')) {
          const body = JSON.parse(init.body);
          assert.equal(body.executionMode, 'readonly');
          if (dispatchKey && body.idempotencyKey === dispatchKey) return { ok: true, status: 200, json: async () => ({
            workOrder: { workOrderId: 'wo_background', followupHook: { followupId: 'fu_A', status: 'registered' } },
          }) };
          dispatchKey = body.idempotencyKey;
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
      idempotencyKey: 'same-investigation',
      followup: { nextGoal: 'Report the evidence', precondition: { kind: 'terminal' } },
    };
    const handoff = dispatch(args);
    await until(() => dispatches === 1 && !!receipt);
    t.mock.timers.tick(149999);
    assert.equal(wrapRequests().length, 0);
    assert.equal(a.deny('view'), undefined);
    const lastActivity = h.bridge.activeTurns.get('A').lastActivityAt;
    t.mock.timers.tick(1);
    assert.deepEqual(wrapRequests().map((e) => e.turnId), ['A']);
    assert.equal(h.bridge.activeTurns.get('A').lastActivityAt, lastActivity, '150s advisory is not activity');
    assert.equal(h.bridge.activeSessionTurns.get('room').lastActivityAt, lastActivity);
    assert.equal(a.deny('view'), undefined);
    assert.equal(await a.boundary(), undefined, 'no wrap context while an atomic tool is in flight');
    assert.equal(h.events.some((e) => /^turn\.(done|error)$/.test(e.type)), false);
    await h.start('B', '', payload);
    await h.start('C', '', { ...payload, deliveryMode: 'steer' });
    assert.equal(starts.length, 1);
    receipt({ workOrder: { workOrderId: 'wo_background', followupHook: { followupId: 'fu_A', status: 'registered' } } });
    assert.match(await handoff, /fu_A[\s\S]*150 seconds/);
    assert.equal(dispatchKey, args.idempotencyKey);
    assert.match(JSON.stringify(await dispatch(args)), /wo_background/);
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
    const staleDispatch = JSON.parse(await dispatch(args));
    assert.equal(staleDispatch.ok, false);
    assert.equal(staleDispatch.code, 'TURN_INACTIVE');
    assert.match(staleDispatch.error, /no longer active/);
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
      if (url.endsWith('/append')) return { ok: true, status: 202, json: async () => ({
        workOrder: { workOrderId: 'wo_existing' }, append: { appendId: 'app_final' },
      }) };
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
    const lastActivity = h.bridge.activeTurns.get('A').lastActivityAt;
    t.mock.timers.tick(1);
    assert.equal(await starts[0].boundary(), undefined);
    assert.deepEqual(nudges().map((event) => event.turnId), ['A']);
    assert.equal(h.bridge.activeTurns.get('A').lastActivityAt, lastActivity, '75s advisory is not activity');
    assert.equal(h.bridge.activeSessionTurns.get(`room#p:${epoch}`).lastActivityAt, lastActivity);
    releaseAtomic.resolve();
    assert.match(await atomic, /1 queued message/);
    await signal('A', 3, 5);
    assert.equal(await starts[0].boundary(), undefined);
    assert.equal(starts[0].deny('view'), undefined, 'queue pressure alone is not a tool denial');
    t.mock.timers.tick(74_999);
    assert.equal(starts[0].deny('view'), undefined);
    t.mock.timers.tick(1);
    assert.equal(starts[0].deny('get_task_status'), undefined);
    assert.match(await starts[0].boundary(), /150 seconds.*advisory/s);
    const append = { workOrderId: 'wo_existing', content: 'Add the requested coverage', idempotencyKey: 'append-once' };
    assert.equal(starts[0].deny('append_task', append), undefined);
    assert.match(JSON.stringify(await starts[0].tool('append_task')(append)), /app_final/);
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

for (const adapterType of ['copilot-cli', 'dsh']) {
  test(`${adapterType}: authenticated Super Master wake keeps readonly policy without requiring queue pressure`, async (t) => {
    const h = harness(t, adapterType);
    h.start('wake', 'sm_epoch_1', {
      isSuperMaster: true, sourceMessageId: 'wake-source', turnProfile: 'super_master_background',
      localEditPolicy: 'orchestrate_only', executionMode: 'readonly',
    }, 'server');
    await until(() => h.calls.length === 1);
    const [ctx] = h.calls;
    assert.equal(ctx.executionMode, 'readonly');
    assert.equal(ctx.autoApprove, false);
    assert.equal(ctx.interactiveWrap, undefined);
    assert.equal(ctx.superMasterNativeAutopilot, adapterType === 'copilot-cli' ? true : undefined);
    h.gates.get('wake')();
  });
}

test('Copilot bridge injects only authenticated Super Master Steer bound to the current turn', async (t) => {
  const h = harness(t, 'copilot-cli');
  const payload = {
    isSuperMaster: true, sourceMessageId: 'human', turnProfile: 'super_master_interactive',
    localEditPolicy: 'orchestrate_only', executionMode: 'readonly', superMasterNativeAutopilot: true,
    queuePressure: { queuedTurns: 0, queueVersion: 10 },
  };
  const active = h.start('parent', 'sm_epoch_1', payload, 'server');
  await until(() => h.calls.length === 1);
  const [ctx] = h.calls;
  assert.equal(ctx.executionMode, 'readonly');
  assert.equal(ctx.autoApprove, false);
  assert.ok(ctx.interactiveWrap);
  assert.equal(ctx.superMasterNativeAutopilot, true);
  const steer = (id, parent) => h.start(id, 'sm_epoch_1', {
    ...payload, deliveryMode: 'steer', superMasterSteerParentTurnId: parent,
  }, 'server');
  await h.start('untrusted', 'sm_epoch_1', { ...payload, deliveryMode: 'steer', superMasterSteerParentTurnId: 'parent' }, 'group');
  await steer('stale-steer', 'other');
  await h.start('ordinary', 'sm_epoch_1', payload, 'server');
  assert.equal(h.steers.length, 0);
  await steer('live-steer', 'parent');
  assert.equal(h.steers.length, 1);
  assert.equal(h.steers[0].requireSuperMasterAutopilot, true);
  assert.deepEqual([...h.bridge.sessionQueues.values()][0].map((turn) => turn.turnId), ['stale-steer', 'ordinary']);
  h.gates.get('parent')();
  await active;
  for (const id of ['stale-steer', 'ordinary']) {
    await until(() => h.gates.has(id));
    h.gates.get(id)();
  }
});

for (const outcome of ['false', 'reject', 'late acceptance']) {
  test(`Copilot native Steer handles ${outcome} after the parent ends`, async (t) => {
    const h = harness(t, 'copilot-cli');
    let finishSteer;
    let steerCalls = 0;
    h.bridge.runner.steer = () => {
      steerCalls++;
      return new Promise((resolve, reject) => {
        finishSteer = outcome === 'reject' ? () => reject(new Error('SDK send failed'))
          : () => resolve(outcome === 'late acceptance');
      });
    };
    const payload = {
      isSuperMaster: true, sourceMessageId: 'human', turnProfile: 'super_master_interactive',
      localEditPolicy: 'orchestrate_only', executionMode: 'readonly', superMasterNativeAutopilot: true,
    };
    const parent = h.start('parent', 'sm_epoch_1', payload, 'server');
    await until(() => h.gates.has('parent'));
    const send = () => h.start('steer', 'sm_epoch_1', {
      ...payload, deliveryMode: 'steer', superMasterSteerParentTurnId: 'parent',
    }, 'server');
    const steering = send();
    await until(() => finishSteer);
    await send();
    if (outcome === 'reject') {
      await h.start('next', 'sm_epoch_1', payload, 'server');
      await h.start('next-in-fifo', 'sm_epoch_1', payload, 'server');
    }
    h.gates.get('parent')();
    await parent;
    await h.bridge.sendHeartbeat();
    const announced = h.requests.some(({ body }) => body?.activeTurnIds?.includes('steer'));
    finishSteer();
    await steering;
    assert.equal(steerCalls, 1);
    const remaining = outcome === 'late acceptance' ? [] : outcome === 'reject' ? ['next', 'next-in-fifo', 'steer'] : ['steer'];
    for (const id of remaining) {
      await until(() => h.gates.has(id));
      assert.equal(h.calls.find((turn) => turn.turnId === id).signal.aborted, false);
      h.gates.get(id)();
    }
    await until(() => !h.bridge.hasActiveWork());
    assert.deepEqual(h.calls.map((turn) => turn.turnId), ['parent', ...remaining]);
    assert.ok(announced);
  });
}

for (const termination of ['runner failure', 'hard timeout', 'idle reap', 'shutdown']) {
  test(`Copilot reports accepted Steers with parent ${termination}`, async (t) => {
    const h = harness(t, 'copilot-cli');
    let fail;
    h.bridge.runner.runTurn = () => new Promise((_, reject) => { fail = reject; });
    const payload = {
      isSuperMaster: true, sourceMessageId: 'human', turnProfile: 'super_master_interactive',
      localEditPolicy: 'orchestrate_only', executionMode: 'readonly', superMasterNativeAutopilot: true,
      reportFailureToHub: true,
    };
    const parent = h.start('parent', 'sm_epoch_1', payload, 'server');
    await until(() => fail);
    await h.start('accepted', 'sm_epoch_1', {
      ...payload, deliveryMode: 'steer', superMasterSteerParentTurnId: 'parent',
    }, 'server');
    if (termination === 'idle reap') {
      h.bridge.staleTurnIdleMs = 5;
      assert.deepEqual(h.bridge.reapStaleTurns(Date.now() + 100), ['parent']);
    }
    if (termination === 'shutdown') await h.bridge.flushActiveTurnsOnShutdown();
    fail(Object.assign(new Error('Parent failed'), { timedOut: termination === 'hard timeout', zeroSideEffect: true }));
    await parent;
    const status = termination === 'shutdown' ? 'interrupted' : 'failed';
    await until(() => h.requests.some(({ body }) => body?.status === status));
    const receipt = h.requests.find(({ body }) => body?.status === status).body;
    assert.equal(receipt.turnId, 'parent');
    assert.deepEqual(receipt.steeredTurnIds, ['accepted']);
    if (status === 'failed') assert.equal(receipt.timedOut, termination !== 'runner failure');
    if (termination === 'runner failure' || termination === 'hard timeout') assert.equal(receipt.zeroSideEffect, false);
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

test('DSH production Cordis runner: Project Lead Steer uses native agent.steer only when admitted and running, and queues without cancelling otherwise', async (t) => {
  for (const supportsSteer of [true, false]) {
    const listeners = new Map();
    const emit = (event, ...args) => { for (const fn of listeners.get(event) || []) fn(...args); };
    const registry = new Map();
    const tools = {
      register(tool) { registry.set(tool.name, tool); return () => registry.delete(tool.name); },
      get: (name) => registry.get(name),
      schemas: () => [...registry.values(), { name: 'view' }],
      presentAs: () => () => {},
      restrict: () => () => {},
      guard: () => () => {},
    };
    const followups = [];
    const steered = [];
    const redirected = [];
    let cancelCalls = 0;
    let turnNumber = 0;
    const agent = {
      ctx: { tools },
      session: { id: 'native-lead' },
      status: 'idle',
      inbox: { nextStep: steered, nextTurn: redirected, remove(id) {
        const index = redirected.findIndex((message) => message.id === id);
        if (index < 0) return false;
        redirected.splice(index, 1);
        return true;
      } },
      cancel: () => { cancelCalls += 1; },
      ...(supportsSteer ? { steer(message) {
        (message.content[0].text === 'redirected-steer' ? redirected : steered).push(message);
      } } : {}),
      followup(message) {
        const turn = ++turnNumber;
        const deferred = Promise.withResolvers();
        const entry = {
          message,
          turn,
          admit() {
            agent.status = 'running';
            emit('session/event', agent.session, { type: 'turn/start', data: { turn } });
            emit('agent/inbox/claimed', { agent, message, turn });
            emit('session/event', agent.session, { type: 'user/message', data: message });
            emit('agent/assistant-stream', { agent, frame: { type: 'start', turn, attemptId: `a-${turn}` } });
            emit('agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: `a-${turn}`, chunk: { type: 'text-delta', text: `Reply ${turn}` } } });
          },
          finish() {
            agent.status = 'idle';
            emit('session/event', agent.session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
            deferred.resolve();
          },
        };
        followups.push(entry);
        agent.whenIdle = () => deferred.promise;
      },
      whenIdle: () => Promise.resolve(),
    };
    const ctx = {
      agents: { get: () => agent, create: async () => ({ agent, dispose() {} }), resume: async () => ({ agent, dispose() {} }) },
      sessions: { list: async () => [] },
      on(event, fn) {
        const set = listeners.get(event) || new Set();
        set.add(fn);
        listeners.set(event, set);
        return () => set.delete(fn);
      },
    };
    const runner = createCordisRunner(ctx);
    const h = harness(t, 'dsh', { runner });
    const lead = {
      sessionRole: 'project_coordinator', foregroundInteractive: true, projectId: 'proj_platform', sourceMessageId: 'm_owner',
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'family' },
      executionMode: 'autopilot', localEditPolicy: 'allow_local_edit',
    };
    const parent = h.start('parent', '', lead, 'server', 'project-lead');
    await until(() => followups.length === 1);
    const steer = { ...lead, deliveryMode: 'steer', projectLeadSteerParentTurnId: 'parent' };

    // Before DSH admits ownNativeTurn / enters status='running', Steer must queue without cancelling parent.
    await h.start('pre-admit', '', steer, 'server', 'project-lead');
    assert.equal(cancelCalls, 0);
    assert.equal(steered.length, 0);
    assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 1);

    followups[0].admit();
    await h.start('live-steer', '', steer, 'server', 'project-lead');
    assert.equal(cancelCalls, 0, 'DSH Project Lead steer must never cancel the live parent');
    if (supportsSteer) {
      assert.equal(steered.length, 1);
      assert.equal(steered[0].content[0].text, 'live-steer');
      assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 1);
      await h.start('redirected-steer', '', steer, 'server', 'project-lead');
    } else {
      assert.equal(steered.length, 0);
      assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 2);
    }

    const queuedCount = h.bridge.getActiveTurnDiagnostics().queuedTurns;
    followups[0].finish();
    await parent;
    await until(() => followups.length === 2);
    followups[1].admit();
    followups[1].finish();
    if (queuedCount === 2) {
      await until(() => followups.length === 3);
      assert.ok(followups[2].message.content[0].text.includes(supportsSteer ? 'redirected-steer' : 'live-steer'));
      followups[2].admit();
      followups[2].finish();
    }
    await until(() => !h.bridge.hasActiveWork());
    assert.equal(cancelCalls, 0);
    assert.equal(redirected.length, 0, 'remove input DSH redirected after a native abort');
    assert.equal(queuedCount, 2);
    const saved = h.requests.filter(({ url }) => url.endsWith('/messages')).map(({ body }) => body);
    if (supportsSteer) {
      assert.deepEqual(saved[0].steeredTurnIds, ['live-steer']);
      assert.equal(saved.length, 3);
    } else {
      assert.equal(saved[0].steeredTurnIds, undefined);
      assert.equal(saved.length, 3);
    }
  }
});

test('Copilot production SDK runner: Project Lead Steer delivers only while sendAndWait is live and queues without cancelling before/after', async (t) => {
  const sentImmediate = [];
  let abortCalls = 0;
  let createCount = 0;
  let releaseCreate = null;
  const sends = [];
  const runner = createCopilotRunner({
    engine: 'sdk', copilotBin: 'copilot', sessionMapPath: '', skillDirectories: [],
    logger: { warn() {}, info() {} },
    sdkLoader: async () => ({ CopilotClient: class {
      async start() {}
      async stop() {}
      async createSession() {
        const seq = ++createCount;
        if (seq === 1) await new Promise((resolve) => { releaseCreate = resolve; });
        return {
          sessionId: `sdk-${seq}`,
          on(listener) { this.emit = listener; return () => {}; },
          async send(payload) { sentImmediate.push(payload); },
          async abort() { abortCalls += 1; },
          sendAndWait({ prompt }) {
            const deferred = Promise.withResolvers();
            sends.push({
              prompt,
              finish: () => {
                this.emit?.({ type: 'assistant.message_delta', data: { deltaContent: `Done ${prompt}` } });
                deferred.resolve();
              },
            });
            return deferred.promise;
          },
        };
      }
    } }),
  });
  const h = harness(t, 'copilot-cli', { runner });
  const lead = {
    sessionRole: 'project_coordinator', foregroundInteractive: true, projectId: 'proj_platform', sourceMessageId: 'm_owner',
    member: { memberId: 'owner', role: 'owner', workspaceKey: 'family' },
    executionMode: 'hitl', localEditPolicy: 'allow_local_edit',
  };
  const parent = h.start('parent', '', lead, 'server', 'project-lead');
  await until(() => typeof releaseCreate === 'function');
  const steer = { ...lead, deliveryMode: 'steer', projectLeadSteerParentTurnId: 'parent' };

  // Before live SDK session is registered in activeSdkSessions, Steer must queue without aborting parent.
  await h.start('pre-sdk-steer', '', steer, 'server', 'project-lead');
  assert.equal(abortCalls, 0);
  assert.equal(sentImmediate.length, 0);
  assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 1);

  releaseCreate();
  await until(() => sends.length === 1);

  // While sendAndWait is live, matching HITL allow_local_edit Steer delivers natively via mode:'immediate'.
  await h.start('live-sdk-steer', '', steer, 'server', 'project-lead');
  assert.equal(abortCalls, 0);
  assert.deepEqual(sentImmediate, [{ prompt: 'live-sdk-steer', mode: 'immediate' }]);
  assert.equal(h.bridge.getActiveTurnDiagnostics().queuedTurns, 1);

  sends[0].finish();
  await parent;
  await until(() => sends.length === 2);
  assert.equal(sends[1].prompt, 'pre-sdk-steer');
  // Immediately after sendAndWait settles, activeSdkSessions is released so runner.steer fails closed.
  sends[1].finish();
  await until(() => !h.bridge.hasActiveWork());
  assert.equal(await runner.steer('project-lead', { prompt: 'late' }), false);
  assert.equal(abortCalls, 0);
  const saved = h.requests.filter(({ url }) => url.endsWith('/messages')).map(({ body }) => body);
  assert.deepEqual(saved[0].steeredTurnIds, ['live-sdk-steer']);
  assert.equal(saved.length, 2);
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

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType}: Hub tool wrapper returns structured { ok: false, code, error } instead of throwing`, async (t) => {
    const starts = [];
    const runner = interactiveRunner(adapterType, (turn) => starts.push(turn));
    t.after(() => starts.forEach((turn) => turn.finish()));
    const h = harness(t, adapterType, {
      runner,
      fetchImpl: async (url) => {
        if (url.endsWith('/work-orders')) {
          return { ok: true, status: 201, json: async () => ({ ok: true }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      },
    });
    const start = h.start('structured-err', '', {
      isSuperMaster: true, sessionRole: 'super_master', turnProfile: 'super_master_interactive',
      sourceMessageId: 'human', member: { role: 'owner', workspaceKey: 'family' }, reportFailureToHub: true,
    });
    await until(() => starts.length === 1);
    const turn = starts[0];
    turn.admit?.();
    const dispatch = turn.tool('dispatch_task');
    const raw = await dispatch({ targetHostId: 'worker', prompt: 'Check receipt' });
    const parsed = JSON.parse(raw);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, 'WORK_ORDER_RECEIPT_UNCONFIRMED');
    assert.match(parsed.error, /Work-order receipt was not confirmed/);
    turn.finish();
    await start;
  });

  test(`${adapterType}: foreground interactive turns use dedicated overflow slot and dequeue ahead of background work orders (#385)`, async (t) => {
    const h = harness(t, adapterType, {
      maxConcurrentTurns: 2, maxInteractiveOverflowSlots: 1, maxQueuedTurns: 8,
      runTurnPreflightImpl: async () => ({ ok: true }),
    });
    const bgJob = (id) => ({
      taskType: 'implementation', executionMode: 'autopilot', workOrderId: id, workOrderRoomId: 'room',
    });
    const smInteractive = {
      isSuperMaster: true, sessionRole: 'super_master', turnProfile: 'super_master_interactive',
      sourceMessageId: 'm_sm', localEditPolicy: 'orchestrate_only', executionMode: 'readonly',
    };
    const directInteractive = { foregroundInteractive: true };

    // Fill both background slots (2/2).
    h.start('bg-1', '', bgJob('wo-1'), 'server', 'wo-s1');
    h.start('bg-2', '', bgJob('wo-2'), 'server', 'wo-s2');
    await until(() => h.calls.length === 2);

    // 3rd background work order must queue behind maxConcurrentTurns=2.
    await h.start('bg-3', '', bgJob('wo-3'), 'server', 'wo-s3');
    assert.equal(h.calls.length, 2);

    // Untrusted group frames claiming super_master_interactive or foregroundInteractive must NOT bypass maxConcurrentTurns.
    await h.start('forged-sm', '', smInteractive, 'group', 'forged-s');
    await h.start('forged-direct', '', directInteractive, 'group', 'forged-d');
    assert.equal(h.calls.length, 2);

    // Trusted interactive Super Master turn immediately uses the dedicated overflow slot (3rd slot).
    h.start('sm-1', '', smInteractive, 'server', 'sm-main');
    await until(() => h.calls.length === 3);
    assert.equal(h.calls[2].turnId, 'sm-1');

    // Same-session interactive turn still serializes behind sm-1.
    await h.start('sm-2', '', smInteractive, 'server', 'sm-main');
    assert.equal(h.calls.length, 3);

    // Direct 1:1 interactive chat (with restartReplayEligible: true, delivered as server frame) waits while overflow slot is busy,
    // then jumps ahead of bg-3 when a slot opens.
    await h.start('direct-1', '', { ...directInteractive, restartReplayEligible: true }, 'server', 'direct-main');
    assert.equal(h.calls.length, 3);

    h.gates.get('bg-1')();
    await until(() => h.calls.length === 4);
    assert.equal(h.calls[3].turnId, 'direct-1', 'queued interactive turn must dequeue ahead of queued background work order');

    // Release bg-2, sm-1, and direct-1 -> sm-2, bg-3, and forged-sm drain cleanly (forged-direct was dropped on untrusted group frame).
    h.gates.get('bg-2')();
    h.gates.get('sm-1')();
    h.gates.get('direct-1')();
    await until(() => h.calls.length === 6);
    for (const id of ['bg-3', 'sm-2', 'forged-sm']) h.gates.get(id)?.();
    await until(() => h.calls.length === 7);
    for (const id of ['bg-3', 'sm-2', 'forged-sm']) h.gates.get(id)?.();
    await until(() => !h.bridge.hasActiveWork());
  });

  test(`${adapterType}: Azure task context authorization preserves interactive overflow headroom (#385)`, async (t) => {
    const h = harness(t, adapterType, {
      maxConcurrentTurns: 1, maxInteractiveOverflowSlots: 1, maxQueuedTurns: 4,
      runTurnPreflightImpl: async () => ({ ok: true }),
    });
    h.bridge._authorizeAzureTaskContext = async (env) => ({
      ...env,
      payload: { ...env.payload, azureContext: undefined },
    });
    h.start('bg-1', '', { taskType: 'implementation', executionMode: 'autopilot', workOrderId: 'wo-1', workOrderRoomId: 'room' }, 'server', 'wo-s1');
    await until(() => h.calls.length === 1);

    h.start('direct-az', '', {
      foregroundInteractive: true, restartReplayEligible: true, azureContext: { profileId: 'az-1' },
    }, 'server', 'direct-az-s');
    await until(() => h.calls.length === 2);
    assert.equal(h.calls[1].turnId, 'direct-az');
    h.gates.get('direct-az')();
    await until(() => h.bridge.activeTurns.size === 1);

    h.start('sm-az', '', {
      isSuperMaster: true, sessionRole: 'super_master', turnProfile: 'super_master_interactive',
      sourceMessageId: 'm_az', localEditPolicy: 'orchestrate_only', executionMode: 'readonly',
      azureContext: { profileId: 'az-1' },
    }, 'server', 'sm-az-s');
    await until(() => h.calls.length === 3);
    assert.equal(h.calls[2].turnId, 'sm-az');
    h.gates.get('sm-az')();
    h.gates.get('bg-1')();
    await until(() => !h.bridge.hasActiveWork());
  });

  test(`${adapterType}: draining steer security, late-accept dedup, cancel cleanup, and setExternalDrainingSessions wake (#385)`, async (t) => {
    const acked = [];
    let pendingPullCount = 0;
    let pendingTurns = [];
    const h = harness(t, adapterType, {
      logger: { info() {}, warn() {}, error: assert.fail },
      fetchImpl: async (url) => {
        if (String(url).includes('/pending-turns/') && String(url).endsWith('/ack')) {
          acked.push(decodeURIComponent(String(url).split('/pending-turns/')[1].replace(/\/ack$/, '')));
          return { ok: true, json: async () => ({}) };
        }
        if (String(url).endsWith('/api/hosts/pending-turns')) {
          pendingPullCount += 1;
          return { ok: true, json: async () => ({ pendingTurns }) };
        }
        return { ok: true, json: async () => ({}) };
      },
    });

    // 1) Forged/unscoped steer_accepted outside drain or without hostId/bridgeId must NOT poison _seenTurnIds.
    await h.pubsub({ type: 'host.drain.steer_accepted', payload: { turnId: 't-victim' } }, 'group');
    await h.pubsub({ type: 'host.drain.steer_accepted', hostId: 'host', sessionId: 's-victim', payload: { bridgeId: 'attacker', turnId: 't-victim' } }, 'group');
    assert.equal(h.bridge._hasSeenTurn('t-victim'), false);
    h.start('t-victim', '', { foregroundInteractive: true }, 'server', 's-victim');
    await until(() => h.calls.length === 1);
    assert.equal(h.calls[0].turnId, 't-victim');
    h.gates.get('t-victim')();
    await until(() => !h.bridge.hasActiveWork());

    // 2) Late host.drain.steer_accepted after grace takeover removes unstarted duplicate from sessionQueues.
    h.bridge.setExternalDrainingSessions(['s-race']);
    const raceEnv = {
      type: 'turn.start', hostId: 'host', sessionId: 's-race', turnId: 't-steer-race',
      payload: { prompt: 'steer race', deliveryMode: 'steer' },
    };
    await h.pubsub(raceEnv, 'server');
    assert.equal(h.bridge._deferredDrainingSteers.has('t-steer-race'), true);
    h.bridge._deferredDrainingSteers.get('t-steer-race').deferredAt = Date.now() - 10000;
    pendingTurns = [{ turnId: 't-steer-race', envelope: raceEnv }];
    await h.bridge.pullPendingTurns();
    await until(() => h.bridge.sessionQueues.get('s-race')?.some((e) => e.turnId === 't-steer-race'));
    await h.pubsub({
      type: 'host.drain.steer_accepted', hostId: 'host', sessionId: 's-race',
      payload: { bridgeId: 'old-bridge', turnId: 't-steer-race' },
    }, 'group');
    assert.equal(h.bridge.sessionQueues.has('s-race'), false, 'late steer_accepted must purge queued duplicate');
    await h.pubsub({
      type: 'host.drain.released', hostId: 'host', sessionId: 's-race',
      payload: { bridgeId: 'old-bridge' },
    }, 'group');
    assert.equal(h.calls.length, 1, 'purged duplicate must never execute after drain release');

    // 3) turn.cancel clears _deferredDrainingSteers so subsequent steer_declined cannot run the cancelled turn.
    h.bridge.setExternalDrainingSessions(['s-cancel']);
    await h.start('t-cancelled', '', { deliveryMode: 'steer' }, 'server', 's-cancel');
    assert.equal(h.bridge._deferredDrainingSteers.has('t-cancelled'), true);
    await h.bridge.handleEnvelope({ type: 'turn.cancel', sessionId: 's-cancel', turnId: 't-cancelled' });
    assert.equal(h.bridge._deferredDrainingSteers.has('t-cancelled'), false);
    await until(() => acked.includes('t-cancelled'));
    await h.pubsub({
      type: 'host.drain.steer_declined', hostId: 'host', sessionId: 's-cancel',
      payload: { bridgeId: 'old-bridge', turnId: 't-cancelled' },
    }, 'group');
    h.bridge.setExternalDrainingSessions([]);
    assert.equal(h.calls.length, 1, 'cancelled deferred steer must never execute');

    // 4) setExternalDrainingSessions([]) wakes pending recovery for a deferred steer.
    pendingTurns = [];
    h.bridge.setExternalDrainingSessions(['s-sup']);
    await h.start('t-sup', '', { deliveryMode: 'steer' }, 'server', 's-sup');
    const pullsBefore = pendingPullCount;
    h.bridge.setExternalDrainingSessions([]);
    await until(() => pendingPullCount > pullsBefore);
  });

  test(`${adapterType}: draining steer handoff avoids unacked recovery loop for ineligible, declined, accepted, and legacy bridges (#385)`, async (t) => {
    const acked = [];
    let pendingTurns = [];
    const h = harness(t, adapterType, {
      externalDrainingSessions: new Set(['sm-drain']),
      logger: { info() {}, warn() {}, error: assert.fail },
      fetchImpl: async (url) => {
        if (String(url).includes('/pending-turns/') && String(url).endsWith('/ack')) {
          acked.push(decodeURIComponent(String(url).split('/pending-turns/')[1].replace(/\/ack$/, '')));
          return { ok: true, json: async () => ({}) };
        }
        if (String(url).endsWith('/api/hosts/pending-turns')) {
          return { ok: true, json: async () => ({ pendingTurns }) };
        }
        return { ok: true, json: async () => ({}) };
      },
    });
    const smBase = {
      isSuperMaster: true, sessionRole: 'super_master', turnProfile: 'super_master_interactive',
      sourceMessageId: 'm_steer', localEditPolicy: 'orchestrate_only', executionMode: 'readonly',
      deliveryMode: 'steer',
    };

    // 1) Interactive Super Master steer WITHOUT superMasterSteerParentTurnId cannot be steered by draining bridge;
    //    new bridge takes over immediately (marks seen, ACKs, enqueues) so pullPendingTurns never loops.
    await h.start('sm-steer-no-parent', '', smBase, 'server', 'sm-drain');
    assert.equal(acked.includes('sm-steer-no-parent'), true);
    assert.equal(h.bridge.sessionQueues.get('sm-drain')?.length, 1);

    // 2) Eligible non-SM steer is deferred once; explicit host.drain.steer_declined hands it to new bridge immediately.
    await h.start('direct-steer-declined', '', { deliveryMode: 'steer' }, 'server', 'sm-drain');
    assert.equal(acked.includes('direct-steer-declined'), false);
    await h.pubsub({
      type: 'host.drain.steer_declined', hostId: 'host', sessionId: 'sm-drain',
      payload: { bridgeId: 'old-draining-bridge', turnId: 'direct-steer-declined' },
    }, 'group');
    assert.equal(acked.includes('direct-steer-declined'), true);
    assert.equal(h.bridge.sessionQueues.get('sm-drain')?.some((e) => e.turnId === 'direct-steer-declined'), true);

    // 3) Accepted steer clears deferred state and marks seen so new bridge never duplicates it.
    await h.start('direct-steer-accepted', '', { deliveryMode: 'steer' }, 'server', 'sm-drain');
    await h.pubsub({
      type: 'host.drain.steer_accepted', hostId: 'host', sessionId: 'sm-drain',
      payload: { bridgeId: 'old-draining-bridge', turnId: 'direct-steer-accepted' },
    }, 'group');
    assert.equal(h.bridge.sessionQueues.get('sm-drain')?.some((e) => e.turnId === 'direct-steer-accepted'), false);
    assert.equal(h.bridge._hasSeenTurn('direct-steer-accepted'), true);

    // 4) Legacy draining bridge (no steer_declined emitted): unacked turn is taken over cleanly after grace window
    //    on pullPendingTurns without looping indefinitely.
    const legacyEnv = {
      type: 'turn.start', hostId: 'host', sessionId: 'sm-drain', turnId: 'legacy-unacked-steer',
      payload: { prompt: 'legacy steer', deliveryMode: 'steer' },
    };
    pendingTurns = [{ turnId: 'legacy-unacked-steer', envelope: legacyEnv }];
    await h.bridge.pullPendingTurns();
    await until(() => h.bridge._deferredDrainingSteers.has('legacy-unacked-steer'));
    assert.equal(acked.includes('legacy-unacked-steer'), false, 'first recovery defers briefly for draining bridge');
    h.bridge._deferredDrainingSteers.get('legacy-unacked-steer').deferredAt = Date.now() - 10000;
    await h.bridge.pullPendingTurns();
    await until(() => acked.includes('legacy-unacked-steer'));
    assert.equal(h.bridge.sessionQueues.get('sm-drain')?.some((e) => e.turnId === 'legacy-unacked-steer'), true);
  });

  test(`${adapterType}: draining bridge emits host.drain.steer_declined when session is queued (not running) and steer_accepted when steered (#385)`, async (t) => {
    const h = harness(t, adapterType, {
      maxConcurrentTurns: 1, maxInteractiveOverflowSlots: 0,
      runTurnPreflightImpl: async () => ({ ok: true }),
    });
    const hostFrames = [];
    h.bridge._sendWs = (frame) => {
      if (frame?.group === 'host:host' && frame?.data) hostFrames.push(frame.data);
      return true;
    };
    h.start('running-bg', '', { workOrderId: 'wo-bg' }, 'server', 'bg-session');
    await until(() => h.calls.length === 1);
    // Queue another session behind bg-session, then enter draining.
    await h.start('queued-s2', '', {}, 'server', 'queued-session');
    h.bridge.startDraining();

    // Steer targeting the queued-only session cannot be steered while draining -> emits host.drain.steer_declined.
    await h.start('steer-on-queued', '', { deliveryMode: 'steer' }, 'server', 'queued-session');
    assert.ok(hostFrames.some((f) => f.type === 'host.drain.steer_declined' && f.payload?.turnId === 'steer-on-queued'));

    // Steer targeting the actively running session succeeds -> emits host.drain.steer_accepted.
    await h.start('steer-on-running', '', { deliveryMode: 'steer' }, 'server', 'bg-session');
    assert.ok(hostFrames.some((f) => f.type === 'host.drain.steer_accepted' && f.payload?.turnId === 'steer-on-running'));

    h.gates.get('running-bg')();
    await until(() => h.calls.length === 2);
    h.gates.get('queued-s2')();
    await until(() => !h.bridge.hasActiveWork());
  });
}

test('dsh: readonly policy denial on a Hub tool returns structured JSON instead of throwing', async (t) => {
  const starts = [];
  const runner = interactiveRunner('dsh', (turn) => starts.push(turn));
  t.after(() => starts.forEach((turn) => turn.finish()));
  const customTool = { name: 'write', execute: async () => ({ ok: true }) };
  const turn1 = runner.runTurn({
    sessionId: 'room-ro', hubSessionId: 'room-ro', externalSessionId: 'native', turnId: 't1', executionMode: 'autopilot',
    prompt: 'register', hubTools: [customTool], signal: new AbortController().signal,
    onDelta() {}, onTool() {},
  });
  await until(() => starts.length === 1);
  starts[0].admit?.();
  const registeredTool = starts[0].tool('write');
  starts[0].finish();
  await turn1;

  const turn2 = runner.runTurn({
    sessionId: 'room-ro', hubSessionId: 'room-ro', externalSessionId: 'native', turnId: 't2', executionMode: 'autopilot', localEditPolicy: 'readonly',
    prompt: 'blocked', hubTools: [], signal: new AbortController().signal,
    onDelta() {}, onTool() {},
  });
  await until(() => starts.length === 2);
  starts[1].admit?.();
  const denied = JSON.parse(await registeredTool({}));
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'READONLY_POLICY_DENIED');
  assert.match(denied.error, /Read-only policy denied/);
  starts[1].finish();
  await turn2;
});
