import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCopilotRunner } from '../src/runner.mjs';
import { createCordisRunner } from '../../dsh-plugin/src/runtime.mjs';
import { createReadonlyToolExecutor } from '../../shared/readonlyToolExecutor.mjs';
import { createFleetLifecycleTracker, createTaskCompleteSettleGuard } from '../src/fleet.mjs';
import { createTurnClientPool } from '../src/turn-client-pool.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { createInteractiveWrap } from '../../shared/interactive-wrap.mjs';
import { createTurnRunawayGuard } from '../../shared/runawayGuard.mjs';
import { annotateAzurePrompt, resolveAzureProfile } from '../../shared/azureAuth.mjs';
import { annotateGitHubPrompt, resolveGitHubProfile } from '../../shared/githubAuth.mjs';

function makeSdkFixture(t, {
  onSend,
  onSetModel,
  onSetReasoningEffort,
  supportsSetModel = true,
  supportsSetReasoningEffort = true,
  modeRpc = null,
  failPingOnClient,
  failResumeDisconnectOnClient,
  runnerOptions = {},
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-turn-pool-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const clients = [];
  let seq = 0;

  class MockClient {
    constructor(options) {
      this.id = ++seq;
      this.options = options;
      this.starts = 0;
      this.stops = 0;
      this.pings = 0;
      this.creates = [];
      this.resumes = [];
      this.disconnected = [];
      this.modelSwitches = [];
      this.effortSwitches = [];
      this.modeGets = 0;
      this.modeSets = [];
      clients.push(this);
    }
    async start() {
      this.starts += 1;
    }
    async ping() {
      this.pings += 1;
      if (typeof failPingOnClient === 'function' && failPingOnClient(this)) {
        throw new Error('RPC connection closed');
      }
      return { ok: true };
    }
    async stop() {
      this.stops += 1;
    }
    async forceStop() {
      this.stops += 1;
    }
    _buildSession(sessionId, options) {
      let listener = null;
      const emit = (ev) => { if (listener) listener(ev); };
      const client = this;
      return {
        sessionId,
        on(fn) {
          listener = fn;
          return () => { if (listener === fn) listener = null; };
        },
        async abort() {},
        async disconnect() {
          client.disconnected.push(sessionId);
        },
        ...(supportsSetModel ? {
          async setModel(model, opts) {
            client.modelSwitches.push({ sessionId, model, options: opts });
            if (typeof onSetModel === 'function') {
              await onSetModel({ client, sessionId, model, options: opts });
            }
          },
        } : {}),
        ...((supportsSetReasoningEffort || modeRpc) ? {
          rpc: {
            ...(supportsSetReasoningEffort ? {
              model: {
                async setReasoningEffort(params) {
                  client.effortSwitches.push({ sessionId, ...params });
                  if (typeof onSetReasoningEffort === 'function') {
                    await onSetReasoningEffort({ client, sessionId, ...params });
                  }
                  return { reasoningEffort: params?.reasoningEffort || '' };
                },
              },
            } : {}),
            ...(modeRpc ? {
              mode: {
                async get() {
                  client.modeGets += 1;
                  return { mode: typeof modeRpc.get === 'function' ? await modeRpc.get({ client, sessionId }) : modeRpc.current };
                },
                async set(params) {
                  client.modeSets.push({ sessionId, ...params });
                  if (typeof modeRpc.set === 'function') {
                    return modeRpc.set({ client, sessionId, params });
                  }
                  modeRpc.current = params.mode;
                  return { mode: modeRpc.current, modeApplied: true };
                },
              },
            } : {}),
          },
        } : {}),
        async sendAndWait(payload) {
          if (typeof onSend === 'function') {
            await onSend({ client, sessionId, options, payload, emit });
          } else {
            emit({ type: 'assistant.message_delta', data: { deltaContent: 'ok' } });
            emit({ type: 'assistant.message', data: { messageId: `m-${Date.now()}`, content: 'ok' } });
            emit({ type: 'session.idle', data: {} });
          }
        },
      };
    }
    async createSession(options) {
      this.creates.push(options);
      return this._buildSession(`sdk-${this.id}-${this.creates.length}`, options);
    }
    async resumeSession(sessionId, options) {
      if (typeof failResumeDisconnectOnClient === 'function' && failResumeDisconnectOnClient(this)) {
        throw new Error('RPC connection closed');
      }
      this.resumes.push({ sessionId, options });
      return this._buildSession(sessionId, options);
    }
  }

  const runner = createCopilotRunner({
    copilotBin: 'copilot',
    engine: 'sdk',
    disableBuiltinMcps: true,
    sessionMapPath: path.join(root, 'session-map.json'),
    sdkLoader: async () => ({ CopilotClient: MockClient }),
    idleTimeoutMs: 0,
    ...runnerOptions,
  });
  t.after(() => runner.stop());
  return { root, clients, runner };
}

test('read batches enforce dependencies, failure isolation, ordered results, bounded work and abort', async () => {
  const started = [];
  const gate = Promise.withResolvers();
  const executor = createReadonlyToolExecutor({ concurrency: 2 });
  const third = Promise.withResolvers();
  const pending = executor.executeBatch([0, 1, 2, 3].map((id) => ({
    name: 'list_devices', args: { id }, dependsOn: id === 3 ? [2] : [],
    async run() {
      started.push(id);
      if (id < 2) await gate.promise;
      if (id === 1) throw new Error('failed');
      if (id === 2) await third.promise;
      return id;
    },
  })));
  await new Promise(setImmediate);
  assert.deepEqual(started, [0, 1]);
  gate.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(started, [0, 1, 2]);
  third.resolve();
  const results = await pending;
  assert.deepEqual(results.map((r) => r.value ?? r.reason.message), [0, 'failed', 2, 3]);
  assert.deepEqual(started, [0, 1, 2, 3]);
  const retry = { name: 'weather_get', args: { days: 1 }, run: () => { throw new Error('offline'); } };
  const failed = await executor.executeBatch([retry, retry]);
  assert.equal(failed[0].reason, failed[1].reason);
  assert.equal(await executor.execute({ ...retry, run: () => 'ok' }), 'ok');
  const ac = new AbortController();
  const cancelled = createReadonlyToolExecutor({ concurrency: 0, signal: ac.signal });
  let runs = 0;
  const abortBatch = cancelled.executeBatch([1, 2].map((id) => ({
    name: 'weather_get', args: { id }, run() { runs++; return new Promise(() => {}); },
  })));
  await new Promise(setImmediate);
  ac.abort();
  assert.deepEqual((await abortBatch).map((r) => r.reason.name), ['AbortError', 'AbortError']);
  assert.equal(runs, 1);
});

for (const adapter of ['dsh', 'copilot']) {
  test(`${adapter} Hub handlers overlap independent reads, coalesce duplicates and fence writes`, async (t) => {
    const gate = Promise.withResolvers();
    const started = [];
    const hubTools = ['list_devices', 'smart_home_list', 'device_set_volume'].map((name) => ({
      name,
      async execute({ n }) {
        started.push(n);
        if (n <= 4) await gate.promise;
        if (n === 2) throw new Error('test failure');
        return { n };
      },
    }));
    let observed;
    const exercise = async (invoke) => {
      const calls = [1, 1, 2, 3, 4, 5, 6, 1].map((n, i) => invoke(
        n === 6 ? 'device_set_volume' : n === 2 ? 'smart_home_list' : 'list_devices',
        i === 1 ? { k: true, n } : { n, k: true },
      ));
      await new Promise(setImmediate);
      observed = started.slice();
      gate.resolve();
      const results = (await Promise.all(calls)).map((text) => JSON.parse(text));
      assert.deepEqual(results.map((r) => r.n ?? r.code), [1, 1, 'TOOL_EXECUTION_ERROR', 3, 4, 5, 6, 1]);
    };
    const session = { id: 'parity' };
    const ctx = {
      sessionId: session.id, turnId: 'turn', prompt: 'test', executionMode: 'hitl', hubTools,
      signal: new AbortController().signal, member: { role: 'owner' }, onDelta() {}, onTool() {},
    };
    if (adapter === 'copilot') {
      const { runner, root } = makeSdkFixture(t, {
        async onSend({ options, emit }) {
          await exercise((name, args) => options.tools.find((s) => s.name === name).handler(args));
          emit({ type: 'assistant.message', data: { messageId: 'm', content: 'ok' } });
          emit({ type: 'session.idle', data: {} });
        },
      });
      await runner.runTurn({ ...ctx, workspaceDir: root });
    } else {
      const specs = new Map();
      let done;
      const agent = {
        session, tools: { register(spec) { specs.set(spec.name, spec); } },
        followup() { done = exercise((name, args) => specs.get(name).execute(args)); },
        whenIdle() { return done; },
      };
      const runner = createCordisRunner({ agents: { get: () => agent, open: async () => agent }, on: () => () => {} });
      await runner.runTurn({ ...ctx, externalSessionId: session.id, workspaceDir: process.cwd() });
    }
    assert.deepEqual(observed, [1, 2, 3, 4]);
    assert.deepEqual(started, [1, 2, 3, 4, 5, 6, 1]);
  });
}

test('turnPool reuses warm CopilotClient + CopilotSession across consecutive Hub turns and routes per-turn callbacks via activeTurnRef', async (t) => {
  const toolLog = [];
  const approvalLog = [];
  const questionLog = [];
  let turnIndex = 0;
  const { root, clients, runner } = makeSdkFixture(t, {
    onSend: async ({ options, emit }) => {
      turnIndex += 1;
      const res = JSON.parse(await options.tools[0].handler({ n: turnIndex }));
      toolLog.push(res);
      const approval = await options.onPermissionRequest({ kind: 'shell', toolName: 'powershell', command: `echo ${turnIndex}` });
      approvalLog.push(approval.kind);
      questionLog.push(await options.onUserInputRequest({ question: 'Which format?' }));
      emit({ type: 'assistant.message_delta', data: { deltaContent: `reply-${turnIndex}` } });
      emit({ type: 'assistant.message', data: { messageId: `m-${turnIndex}`, content: `reply-${turnIndex}` } });
      emit({ type: 'session.idle', data: {} });
    },
  });

  const toolDef = (label) => [{
    name: 'custom_probe',
    description: 'Run a probe',
    parameters: { type: 'object', properties: { n: { type: 'number' } } },
    execute: async ({ n }) => ({ turn: label, n }),
  }];

  const r1 = await runner.runTurn({
    sessionId: 'hub-chat-1',
    executionMode: 'hitl',
    model: 'gpt-6.3-astra',
    workspaceDir: root,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' },
    prompt: 'first',
    hubTools: toolDef('turn1'),
    onApproval: async () => 'allowed-once',
    onQuestion: async () => ({ answer: 'PDF', wasFreeform: false }),
    onDelta() {},
  });
  assert.equal(r1.telemetry.clientReused, false);
  assert.equal(r1.telemetry.sessionReused, false);
  assert.equal(typeof r1.telemetry.clientStartMs, 'number');
  assert.equal(typeof r1.telemetry.sessionOpenMs, 'number');

  // While idle in warm pool, captured callbacks must fail closed.
  const capturedOpts = clients[0].creates[0];
  assert.equal(JSON.parse(await capturedOpts.tools[0].handler({ n: 99 })).code, 'TURN_INACTIVE');
  assert.equal((await capturedOpts.onPermissionRequest({ kind: 'shell', toolName: 'powershell' })).kind, 'denied-by-permission-request-hook');
  await assert.rejects(() => capturedOpts.onUserInputRequest({ question: 'Not now' }), /no longer active/);

  const r2 = await runner.runTurn({
    sessionId: 'hub-chat-1',
    executionMode: 'hitl',
    model: 'gpt-6.3-astra',
    workspaceDir: root,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' },
    prompt: 'second',
    hubTools: toolDef('turn2'),
    onApproval: async () => 'rejected',
    onQuestion: async () => ({ answer: 'Plain text', wasFreeform: true }),
    onDelta() {},
  });

  assert.equal(clients.length, 1, 'must reuse single resident CopilotClient');
  assert.equal(clients[0].starts, 1);
  assert.equal(clients[0].pings, 1);
  assert.equal(clients[0].creates.length, 1);
  assert.equal(clients[0].resumes.length, 0, 'warm CopilotSession must skip resumeSession');
  assert.equal(r2.telemetry.clientReused, true);
  assert.equal(r2.telemetry.sessionReused, true);
  assert.equal(r2.telemetry.clientStartMs, 0);
  assert.equal(r2.telemetry.sessionOpenMs, 0);
  assert.deepEqual(toolLog, [{ turn: 'turn1', n: 1 }, { turn: 'turn2', n: 2 }]);
  assert.deepEqual(approvalLog, ['approve-once', 'denied-interactively-by-user']);
  assert.deepEqual(questionLog, [{ answer: 'PDF', wasFreeform: false }, { answer: 'Plain text', wasFreeform: true }]);
});

test('changing Azure targets in the turn prompt keeps the same isolated warm SDK session', async (t) => {
  const prompts = [];
  const { root, clients, runner } = makeSdkFixture(t, {
    onSend({ payload, emit }) {
      prompts.push(payload.prompt);
      emit({ type: 'assistant.message', data: { content: 'ok' } });
    },
  });
  const profileId = 'work';
  const tenantId = '1c2a498f-9f3f-4b14-bd9e-c4d8ec96d114';
  const options = { homeDir: root, environmentScoped: true };
  const { configDir: githubConfigDir } = resolveGitHubProfile(profileId, { ...options, create: true });
  const { configDir: azureConfigDir } = resolveAzureProfile(profileId, { ...options, create: true });
  const subscriptions = ['c28af34f-b915-4d81-9824-2cc32f595845', '7eed4811-0515-4bdd-807d-015a1713a98d'];
  for (const subscriptionId of subscriptions) {
    const prompt = annotateGitHubPrompt(annotateAzurePrompt('List resources', {
      profileId, tenantId, subscriptionId,
    }, options), { profileId, login: 'example-owner' }, options);
    await runner.runTurn({
      sessionId: 'scoped-chat', workspaceDir: root, member: { role: 'owner' },
      prompt, githubConfigDir, azureConfigDir, onDelta() {}, onTool() {},
    });
  }
  assert.equal(clients.length, 1);
  assert.equal(clients[0].options.env.GH_CONFIG_DIR, githubConfigDir);
  assert.equal(clients[0].options.env.AZURE_CONFIG_DIR, azureConfigDir);
  assert.equal(clients[0].creates.length, 1);
  assert.deepEqual(clients[0].resumes, []);
  assert.equal(prompts.length, 2);
  for (const [i, prompt] of prompts.entries()) {
    assert.ok(prompt.includes(`--subscription ${subscriptions[i]}`));
    assert.ok(prompt.includes(`Target tenant: ${tenantId}`));
    assert.doesNotMatch(prompt, /on EACH (gh|Azure CLI)/);
  }
});

for (const executionMode of ['hitl', 'readonly']) {
  test(`warm ${executionMode} SDK sessions use the current turn's runaway hook capabilities`, async (t) => {
    const seen = [];
    const { root, clients, runner } = makeSdkFixture(t, {
      onSend({ options, emit }) {
        const { hooks } = options;
        seen.push({
          deny: hooks?.onPreToolUse({ toolName: 'view' })?.permissionDecision,
          notice: hooks?.onPostToolUse?.()?.additionalContext,
          failureHook: typeof hooks?.onPostToolUseFailure,
        });
        emit({ type: 'assistant.message', data: { content: 'Finished' } });
      },
    });
    const turn = (runawayGuard) => runner.runTurn({
      sessionId: `warm-runaway-${executionMode}`,
      executionMode, workspaceDir: root, member: { role: 'owner' },
      prompt: 'Summarize', runawayGuard, onDelta() {}, onTool() {},
    });
    const guard = createTurnRunawayGuard({ env: {}, toolCallCap: 1 });
    guard.observeRootToolStart('view', 'one');
    const nextGuard = createTurnRunawayGuard({ env: {} });

    await turn();
    const guarded = await turn(guard);
    const reused = await turn(nextGuard);
    const unguarded = await turn();

    assert.equal(guarded.telemetry.clientReused, true);
    assert.equal(guarded.telemetry.sessionReused, false, 'resume to attach missing hooks to the warm session');
    assert.equal(seen[1].deny, 'deny');
    assert.match(seen[1].notice, /Return your final summary/);
    assert.equal(seen[1].failureHook, 'function');
    assert.equal(reused.telemetry.sessionReused, true, 'different guards with the same hooks reuse the warm session');
    assert.deepEqual(seen[2], { deny: undefined, notice: undefined, failureHook: 'function' });
    assert.equal(unguarded.telemetry.sessionReused, false, 'resume without the now-unused hooks');
    assert.equal(seen[3].failureHook, 'undefined');
    assert.equal(clients[0].creates.length, 1);
    assert.equal(clients[0].resumes.length, 2);
  });
}

test('warm session switches model and reasoningEffort in-place via setModel/setReasoningEffort without resumeSession, and invalidates on structural changes', async (t) => {
  const { root, clients, runner } = makeSdkFixture(t);
  const base = {
    sessionId: 'hub-chat-opts',
    executionMode: 'autopilot',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'high',
    workspaceDir: root,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' },
    prompt: 'hi',
    onDelta() {},
  };

  await runner.runTurn(base);
  const rModel = await runner.runTurn({ ...base, model: 'gemini-4-neon' });
  assert.equal(clients.length, 1);
  assert.equal(clients[0].disconnected.length, 0, 'in-place model switch must keep warm session alive');
  assert.equal(clients[0].resumes.length, 0, 'in-place model switch must skip resumeSession');
  assert.deepEqual(clients[0].modelSwitches, [
    { sessionId: 'sdk-1-1', model: 'gemini-4-neon', options: { reasoningEffort: 'high' } },
  ]);
  assert.equal(rModel.telemetry.clientReused, true);
  assert.equal(rModel.telemetry.sessionReused, true);

  // Repeating the same model/effort requires zero switch RPCs.
  const rSame = await runner.runTurn({ ...base, model: 'gemini-4-neon' });
  assert.equal(clients[0].modelSwitches.length, 1);
  assert.equal(clients[0].effortSwitches.length, 0);
  assert.equal(rSame.telemetry.sessionReused, true);

  // Changing only reasoningEffort uses rpc.model.setReasoningEffort in-place.
  const rEffort = await runner.runTurn({ ...base, model: 'gemini-4-neon', reasoningEffort: 'low' });
  assert.equal(clients[0].resumes.length, 0);
  assert.deepEqual(clients[0].effortSwitches, [{ sessionId: 'sdk-1-1', reasoningEffort: 'low' }]);
  assert.equal(rEffort.telemetry.sessionReused, true);

  // Clearing pinned reasoningEffort back to default (empty) falls back cleanly to resumeSession.
  const rClearEffort = await runner.runTurn({ ...base, model: 'gemini-4-neon', reasoningEffort: '' });
  assert.equal(clients[0].disconnected.length, 1);
  assert.equal(clients[0].resumes.length, 1);
  assert.equal(rClearEffort.telemetry.sessionReused, false);

  // Structural sessionKey change (executionMode) still disconnects and resumes.
  const rMode = await runner.runTurn({ ...base, model: 'gemini-4-neon', reasoningEffort: '', executionMode: 'readonly' });
  assert.equal(clients.length, 1);
  assert.equal(clients[0].disconnected.length, 2);
  assert.equal(clients[0].resumes.length, 2);
  assert.equal(rMode.telemetry.sessionReused, false);
});

test('automatic model on a warm Copilot chat reapplies the worker default or native auto', async (t) => {
  for (const defaultModel of ['', 'gpt-6.3-astra']) {
    const { root, clients, runner } = makeSdkFixture(t, { runnerOptions: { defaultModel } });
    const base = {
      sessionId: 'automatic-model', executionMode: 'autopilot', workspaceDir: root, prompt: 'hi',
      member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' }, onDelta() {},
    };
    await runner.runTurn({ ...base, model: 'gemini-4-neon' });
    await runner.runTurn({ ...base, useHostDefaultModel: true });
    assert.deepEqual(clients[0].modelSwitches.map(({ model }) => model), [defaultModel || 'auto']);
    assert.equal(clients[0].resumes.length, 0);
  }
});

test('warm session in-place setModel retries without unsupported reasoningEffort and falls back to resumeSession when switch fails or SDK lacks setModel', async (t) => {
  // 1. Unsupported reasoningEffort retries setModel(model) cleanly without disconnecting.
  const f1 = makeSdkFixture(t, {
    onSetModel: ({ options }) => {
      if (options?.reasoningEffort) throw new Error('reasoningEffort is not supported for this model');
    },
  });
  const base1 = {
    sessionId: 'hub-chat-fallback-1',
    executionMode: 'autopilot',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    workspaceDir: f1.root,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' },
    prompt: 'hi',
    onDelta() {},
  };
  await f1.runner.runTurn(base1);
  const r1 = await f1.runner.runTurn({ ...base1, model: 'gpt-6-luna' });
  assert.equal(r1.telemetry.sessionReused, true);
  assert.equal(r1.telemetry.effortFallback, true);
  assert.equal(f1.clients[0].resumes.length, 0);
  assert.deepEqual(f1.clients[0].modelSwitches, [
    { sessionId: 'sdk-1-1', model: 'gpt-6-luna', options: { reasoningEffort: 'high' } },
    { sessionId: 'sdk-1-1', model: 'gpt-6-luna', options: undefined },
  ]);

  // 2. Non-effort failure (e.g. ModelSwitchConfirmationRequiredError) disconnects and falls back to resumeSession.
  const f2 = makeSdkFixture(t, {
    onSetModel: () => { throw new Error('ModelSwitchConfirmationRequiredError: compaction required'); },
  });
  const base2 = { ...base1, sessionId: 'hub-chat-fallback-2', workspaceDir: f2.root };
  await f2.runner.runTurn(base2);
  const r2 = await f2.runner.runTurn({ ...base2, model: 'gpt-6-luna' });
  assert.equal(r2.telemetry.clientReused, true);
  assert.equal(r2.telemetry.sessionReused, false);
  assert.equal(f2.clients[0].disconnected.length, 1);
  assert.equal(f2.clients[0].resumes.length, 1);

  // 3. Older SDK without setModel disconnects and falls back to resumeSession.
  const f3 = makeSdkFixture(t, { supportsSetModel: false, supportsSetReasoningEffort: false });
  const base3 = { ...base1, sessionId: 'hub-chat-fallback-3', workspaceDir: f3.root };
  await f3.runner.runTurn(base3);
  const r3 = await f3.runner.runTurn({ ...base3, model: 'gpt-6-luna' });
  assert.equal(r3.telemetry.clientReused, true);
  assert.equal(r3.telemetry.sessionReused, false);
  assert.equal(f3.clients[0].disconnected.length, 1);
  assert.equal(f3.clients[0].resumes.length, 1);
});

test('turnPool strictly isolates member, workspaceDir, githubConfigDir, azureConfigDir and never holds warm sessions on Desktop externalSessionId', async (t) => {
  const { root, clients, runner } = makeSdkFixture(t, { runnerOptions: { ownerOnly: false } });
  const wsA = path.join(root, 'ws-a');
  const wsB = path.join(root, 'ws-b');
  fs.mkdirSync(wsA);
  fs.mkdirSync(wsB);

  const run = (overrides) => runner.runTurn({
    sessionId: 'iso',
    executionMode: 'autopilot',
    workspaceDir: wsA,
    member: { memberId: 'm1', workspaceKey: 'm1', role: 'owner' },
    prompt: 'hi',
    onDelta() {},
    ...overrides,
  });

  await run({ sessionId: 'iso-1' });
  await run({ sessionId: 'iso-2', workspaceDir: wsB });
  await run({ sessionId: 'iso-3', member: { memberId: 'm2', workspaceKey: 'm2', role: 'family' } });
  await run({ sessionId: 'iso-4', githubConfigDir: path.join(root, 'gh-alt') });
  assert.equal(clients.length, 4, 'distinct workspace/member/profile must never share a client');

  // Desktop-bound externalSessionId reuses client but always disconnects its session immediately.
  const desktop1 = await run({ sessionId: 'desk-1', externalSessionId: 'desktop-sid-1' });
  const desktop2 = await run({ sessionId: 'desk-1', externalSessionId: 'desktop-sid-1' });
  assert.equal(desktop1.telemetry.clientReused, true);
  assert.equal(desktop2.telemetry.clientReused, true);
  assert.equal(desktop2.telemetry.sessionReused, false);
  assert.ok(clients[0].disconnected.includes('desktop-sid-1'));
});

test('warm-reused 1:1 SDK session skips redundant rpc.mode.get and re-verifies after session.mode_changed or session.autopilot_stopped', async (t) => {
  const modeRpc = { current: 'interactive' };
  let turnIndex = 0;
  const { root, clients, runner } = makeSdkFixture(t, {
    modeRpc,
    onSend({ emit }) {
      turnIndex += 1;
      if (turnIndex === 3) {
        modeRpc.current = 'interactive';
        emit({ type: 'session.mode_changed', data: { newMode: 'interactive' } });
      } else if (turnIndex === 4) {
        modeRpc.current = 'interactive';
        emit({ type: 'session.autopilot_stopped', data: {} });
      }
      emit({ type: 'assistant.message_delta', data: { deltaContent: `reply-${turnIndex}` } });
      emit({ type: 'assistant.message', data: { messageId: `m-${turnIndex}`, content: `reply-${turnIndex}` } });
      emit({ type: 'session.idle', data: {} });
    },
  });
  const base = {
    sessionId: 'hub-direct-mode-cache',
    executionMode: 'autopilot',
    workspaceDir: root,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' },
    prompt: 'hello',
    onDelta() {},
  };

  // Turn 1 (cold): queries mode.get, switches interactive -> autopilot, verifies via mode.get.
  const r1 = await runner.runTurn(base);
  assert.equal(r1.telemetry.sessionReused, false);
  assert.equal(r1.telemetry.effectiveAgentMode, 'autopilot');
  assert.equal(clients[0].modeGets, 2);
  assert.equal(clients[0].modeSets.length, 1);

  // Turn 2 (warm): reuses cached verified mode with zero extra mode RPCs.
  const r2 = await runner.runTurn(base);
  assert.equal(r2.telemetry.sessionReused, true);
  assert.equal(r2.telemetry.requestedAgentMode, 'autopilot');
  assert.equal(r2.telemetry.effectiveAgentMode, 'autopilot');
  assert.equal(r2.telemetry.agentModeFallback, undefined);
  assert.equal(clients[0].modeGets, 2, 'warm turn must not call rpc.mode.get again');
  assert.equal(clients[0].modeSets.length, 1);

  // Turn 3 (warm): starts with zero mode RPCs, then emits session.mode_changed during execution.
  const r3 = await runner.runTurn(base);
  assert.equal(r3.telemetry.sessionReused, true);
  assert.equal(clients[0].modeGets, 2);

  // Turn 4 (warm after mode_changed): cache was invalidated so it re-verifies and re-applies autopilot.
  const r4 = await runner.runTurn(base);
  assert.equal(r4.telemetry.sessionReused, true);
  assert.equal(r4.telemetry.effectiveAgentMode, 'autopilot');
  assert.equal(clients[0].modeGets, 4, 'mode_changed must invalidate warm mode cache');
  assert.equal(clients[0].modeSets.length, 2);

  // Turn 5 (warm after autopilot_stopped in turn 4): cache was invalidated again and re-syncs autopilot.
  const r5 = await runner.runTurn(base);
  assert.equal(r5.telemetry.sessionReused, true);
  assert.equal(r5.telemetry.effectiveAgentMode, 'autopilot');
  assert.equal(clients[0].modeGets, 6, 'autopilot_stopped must invalidate warm mode cache');
  assert.equal(clients[0].modeSets.length, 3);
});

test('warm-reused 1:1 direct chat SDK turn suppresses synthetic thinking status while cold and non-direct-chat turns keep it', async (t) => {
  const { root, runner } = makeSdkFixture(t);
  const runWithTools = async (overrides = {}) => {
    const tools = [];
    const res = await runner.runTurn({
      sessionId: 'hub-direct-no-flash',
      executionMode: 'autopilot',
      workspaceDir: root,
      member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' },
      prompt: 'hi',
      onDelta() {},
      onTool(label) { tools.push(label); },
      ...overrides,
    });
    return { res, tools };
  };

  // Cold 1:1 direct chat emits cold-start labels and transitions to 正在思考….
  const cold = await runWithTools({ directChat: true });
  assert.equal(cold.res.telemetry.sessionReused, false);
  assert.ok(cold.tools.includes('正在思考…'));

  // Warm 1:1 direct chat emits zero synthetic status labels.
  const warmDirect = await runWithTools({ directChat: true });
  assert.equal(warmDirect.res.telemetry.sessionReused, true);
  assert.deepEqual(warmDirect.tools, []);

  // Warm non-direct-chat turn still emits 正在思考….
  const warmOrchestrated = await runWithTools({ directChat: false });
  assert.equal(warmOrchestrated.res.telemetry.sessionReused, true);
  assert.deepEqual(warmOrchestrated.tools, ['正在思考…']);
});


test('turnPool overflows to ephemeral client when all slots are busy and transparently reconnects on stale idle client', async (t) => {
  const gate = Promise.withResolvers();
  const startedFirst = Promise.withResolvers();
  let calls = 0;
  const { root, clients, runner } = makeSdkFixture(t, {
    runnerOptions: { turnPoolMax: 1 },
    failPingOnClient: (c) => c.id === 1 && c.pings === 1,
    onSend: async ({ payload, emit }) => {
      calls += 1;
      if (payload.prompt === 'slow-1') {
        startedFirst.resolve();
        await gate.promise;
      }
      emit({ type: 'assistant.message', data: { messageId: `m-${calls}`, content: 'done' } });
      emit({ type: 'session.idle', data: {} });
    },
  });

  const base = {
    executionMode: 'autopilot',
    workspaceDir: root,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' },
    onDelta() {},
  };

  // Concurrent overflow when max=1: second turn completes immediately on ephemeral client without waiting.
  const p1 = runner.runTurn({ ...base, sessionId: 's1', prompt: 'slow-1' });
  await startedFirst.promise;
  const rOverflow = await runner.runTurn({ ...base, sessionId: 's2', prompt: 'fast-overflow' });
  assert.equal(rOverflow.text, 'done');
  assert.equal(clients.length, 2);
  assert.equal(clients[1].stops, 1, 'ephemeral overflow client must stop on release');
  gate.resolve();
  await p1;
  assert.equal(clients[0].stops, 0, 'pooled client stays warm after turn 1');

  // Next turn hits pooled client #1 -> ping fails with disconnect -> retires #1 and reconnects on #3!
  const rRecovered = await runner.runTurn({ ...base, sessionId: 's1', prompt: 'after-disconnect' });
  assert.equal(rRecovered.text, 'done');
  assert.equal(clients[0].stops, 1, 'stale client must be stopped');
  assert.equal(clients.length, 3);
  assert.equal(clients[2].starts, 1);
  assert.equal(clients[2].resumes.length, 1, 'reconnected client resumes original session');
});

test('default runner keeps the session warm for 10 minutes and the client for 15 minutes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root, clients, runner } = makeSdkFixture(t);
  await runner.runTurn({
    sessionId: 'default-ttl', executionMode: 'autopilot', workspaceDir: root,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' }, prompt: 'hi', onDelta() {},
  });
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
  await tick(599_999);
  assert.equal(clients[0].disconnected.length, 0);
  await tick(1);
  assert.equal(clients[0].disconnected.length, 1);
  assert.equal(runner.getPoolStats().sessionIdleDetaches, 1);
  await tick(299_999);
  assert.equal(clients[0].stops, 0);
  await tick(1);
  assert.equal(clients[0].stops, 1);
  assert.equal(runner.getPoolStats().clientIdleRetires, 1);
});

test('runner clamps the session TTL override to the client TTL override', async (t) => {
  for (const [key, value] of Object.entries({
    COPILOT_WORKER_SESSION_IDLE_MS: '200',
    COPILOT_WORKER_CLIENT_IDLE_MS: '100',
  })) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root, clients, runner } = makeSdkFixture(t);
  await runner.runTurn({
    sessionId: 'clamped-ttl', executionMode: 'autopilot', workspaceDir: root,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' }, prompt: 'hi', onDelta() {},
  });
  t.mock.timers.tick(99);
  assert.equal(runner.getPoolStats().warmSessions, 1);
  t.mock.timers.tick(1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(clients[0].disconnected.length, 1);
  assert.equal(clients[0].stops, 1);
  assert.equal(runner.getPoolStats().sessionIdleDetaches, 1);
  assert.equal(runner.getPoolStats().clientIdleRetires, 1);
});

test('pool stats distinguish session reuse, client reuse, cold overflow and capacity eviction', async (t) => {
  const pool = createTurnClientPool({ max: 1, destroyClient: async () => {}, disconnectSession: async () => {} });
  t.after(() => pool.stop());
  const warm = { sessionId: 'sid', sessionKey: 'config', session: { disconnect() {} } };
  const acquire = (poolKey, { sessionId, sessionKey } = {}) =>
    pool.acquire({ poolKey, sessionId, sessionKey, createClient: () => ({}) });

  const cold = await acquire('first', warm);
  await cold.release({ healthy: true, warmSession: warm });
  const exact = await acquire('first', warm);
  const overflow = await acquire('first', warm);
  assert.equal(overflow.pooled, false);
  await overflow.release();
  await exact.release({ healthy: true, warmSession: warm });
  const clientOnly = await acquire('first');
  await clientOnly.release({ healthy: true });
  const replacement = await acquire('second');
  await replacement.release({ healthy: true });
  await pool.invalidateIdle();
  assert.deepEqual(pool.stats(), {
    total: 0, live: 0, busy: 0, idle: 0, warmSessions: 0,
    sessionHits: 1, clientHits: 1, coldStarts: 3, evictions: 1, sessionIdleDetaches: 0, clientIdleRetires: 0,
  });
});

test('warm session and pooled client expire on idle TTLs and release immediately on bridge.startDraining()', async (t) => {
  const { root, clients, runner } = makeSdkFixture(t, {
    runnerOptions: { turnSessionIdleMs: 40, turnClientIdleMs: 120 },
  });
  const base = {
    sessionId: 'ttl-s',
    executionMode: 'autopilot',
    workspaceDir: root,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' },
    prompt: 'hi',
    onDelta() {},
  };

  await runner.runTurn(base);
  assert.equal(runner.getPoolStats().warmSessions, 1);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(clients[0].disconnected.length, 1, 'warm session must disconnect after sessionIdleMs');
  assert.equal(clients[0].stops, 0, 'client stays warm until clientIdleMs');
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(clients[0].stops, 1, 'client must stop after clientIdleMs');
  assert.equal(runner.getPoolStats().live, 0);

  // Verify bridge.startDraining() immediately releases idle pooled clients
  const { root: root2, clients: clients2, runner: runner2 } = makeSdkFixture(t, {
    runnerOptions: { turnSessionIdleMs: 60_000, turnClientIdleMs: 60_000 },
  });
  await runner2.runTurn({ ...base, workspaceDir: root2, sessionId: 'drain-s' });
  assert.equal(runner2.getPoolStats().warmSessions, 1);
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example', hostId: 'h', hostToken: 't', adapterType: 'copilot-cli', runner: runner2,
    logger: { info() {}, warn() {}, error() {} },
  });
  let drained = false;
  bridge.startDraining(() => { drained = true; });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(drained, true);
  assert.equal(clients2[0].stops, 1, 'startDraining must stop idle pooled clients immediately');
  assert.equal(runner2.getPoolStats().live, 0);
  assert.equal(runner2.getPoolStats().evictions, 0);
  assert.equal(runner2.getPoolStats().sessionIdleDetaches, 0);
  assert.equal(runner2.getPoolStats().clientIdleRetires, 0);
});

test('bridge emits prepareMs/clientStartMs/sessionOpenMs/persistMs telemetry and caches getWorkspaceTree with miss fallback', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-bridge-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws1 = path.join(root, 'ws1');
  const ws2 = path.join(root, 'ws2');
  fs.mkdirSync(ws1);
  fs.mkdirSync(ws2);

  let treeCalls = 0;
  let includeWs2 = false;
  const persisted = [];
  const published = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'h',
    hostToken: 't',
    adapterType: 'copilot-cli',
    workspacesBaseRoot: root,
    workspaceTreeCacheTtlMs: 30_000,
    getWorkspaceTree: () => {
      treeCalls += 1;
      return includeWs2
        ? [{ workspaceId: 'w1', path: ws1 }, { workspaceId: 'w2', path: ws2 }]
        : [{ workspaceId: 'w1', path: ws1 }];
    },
    runner: {
      runTurn: async ({ onDelta }) => {
        onDelta('hi');
        return {
          text: 'hi',
          telemetry: { clientStartMs: 0, sessionOpenMs: 12, clientReused: true, sessionReused: false, ttftMs: 5, durationMs: 20 },
        };
      },
    },
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/messages')) persisted.push(JSON.parse(init.body));
      return { ok: true, status: 201, json: async () => ({}) };
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  bridge.publishToSession = (sid, type, turnId, payload) => published.push({ sid, type, turnId, payload });

  const envFor = (turnId, workspacePath) => ({
    v: '1.0', type: 'turn.start', sessionId: 's-cache', turnId, hostId: 'h',
    payload: { prompt: 'hello', workspacePath, member: { memberId: 'fam', workspaceKey: 'fam', role: 'family' } },
  });

  await bridge._runTurn(envFor('t1', ws1));
  await bridge._runTurn(envFor('t2', ws1));
  assert.equal(treeCalls, 1, 'second turn within TTL must hit cached workspaceTree');

  // Newly added workspace triggers automatic fresh fallback even within TTL.
  includeWs2 = true;
  await bridge._runTurn(envFor('t3', ws2));
  assert.equal(treeCalls, 2, 'cache miss on workspacePath must refresh tree once');

  const msgTel = persisted[0].turnTelemetry;
  assert.equal(typeof msgTel.prepareMs, 'number');
  assert.equal(msgTel.clientStartMs, 0);
  assert.equal(msgTel.sessionOpenMs, 12);
  assert.equal(msgTel.clientReused, true);
  assert.equal(msgTel.sessionReused, false);
  const doneEvt = published.find((e) => e.type === 'turn.done' && e.turnId === 't1');
  assert.equal(doneEvt.payload.turnTelemetry.persistMs >= 0, true);
});

test('toggleMcpServer invalidates idle pooled clients and skillBudgetCache avoids redundant directory walks within TTL', async (t) => {
  const { root, clients, runner } = makeSdkFixture(t, {
    runnerOptions: { configDir: undefined, skillBudgetCacheTtlMs: 60_000 },
  });
  const cfgDir = path.join(root, 'cfg');
  fs.mkdirSync(cfgDir, { recursive: true });
  const skillsDir = path.join(root, 'skills', 'demo');
  fs.mkdirSync(skillsDir, { recursive: true });
  fs.writeFileSync(path.join(skillsDir, 'SKILL.md'), '---\nname: demo\ndescription: Short demo skill\n---\n');

  const { clients: clients2, runner: runner2 } = makeSdkFixture(t, {
    runnerOptions: { configDir: cfgDir, skillDirectories: [path.join(root, 'skills')], skillBudgetCacheTtlMs: 60_000 },
  });
  const base = {
    sessionId: 'mcp-inv',
    executionMode: 'autopilot',
    workspaceDir: root,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' },
    prompt: 'hi',
    onDelta() {},
  };

  await runner2.runTurn(base);
  assert.equal(runner2.getPoolStats().live, 1);
  assert.equal(runner2.getSkillBudgetInfo().totalSkills, 1);
  // Modify skill on disk within TTL -> cache hit still returns prior snapshot without re-walking
  fs.writeFileSync(path.join(skillsDir, 'SKILL.md'), '---\nname: demo\ndescription: Changed description text\n---\n');
  await runner2.runTurn(base);
  assert.equal(clients2.length, 1, 'warm session reused before MCP toggle');
  assert.equal(runner2.getSkillBudgetInfo().totalChars, 'Short demo skill'.length);

  // Toggling an MCP server must detach warm session and retire idle pooled clients
  await runner2.toggleMcpServer({ sessionId: 'mcp-inv', serverId: 'workiq', enabled: false, workspaceDir: root }).catch(() => {});
  assert.equal(runner2.getPoolStats().live, 0, 'idle pooled client must be evicted after MCP toggle');
  assert.equal(clients2[0].stops, 1);
  await runner2.runTurn(base);
  assert.ok(clients2.length >= 2, 'turn after MCP toggle starts a fresh client');
  assert.equal(clients.length, 0);
  await runner.stop();
});

test('turnPool clears entry.detaching after switching chats so subsequent turns still hit Priority 1 warm session reuse', async (t) => {
  let disconnects = 0;
  let seq = 0;
  const pool = createTurnClientPool({
    destroyClient: async () => {},
    disconnectSession: async () => { disconnects += 1; },
    clientIdleMs: 60_000,
    sessionIdleMs: 60_000,
    max: 2,
    logger: { warn() {} },
  });
  t.after(() => pool.stop());
  const makeSession = (id) => ({ sessionId: id, async disconnect() {} });
  const createClient = () => ({ id: ++seq });

  const l1 = await pool.acquire({ poolKey: 'K1', sessionId: 'S1', sessionKey: 'SK1', createClient });
  await l1.release({ healthy: true, warmSession: { session: makeSession('S1'), sessionId: 'S1', sessionKey: 'SK1', turnRef: { current: null } } });

  // Switch to S2 on same poolKey -> triggers detachWarmSession(S1)
  const l2 = await pool.acquire({ poolKey: 'K1', sessionId: 'S2', sessionKey: 'SK2', createClient });
  assert.equal(l2.clientReused, true);
  assert.equal(l2.sessionReused, false);
  assert.equal(disconnects, 1);
  await l2.release({ healthy: true, warmSession: { session: makeSession('S2'), sessionId: 'S2', sessionKey: 'SK2', turnRef: { current: null } } });

  // Turns 3 & 4 on S2 must hit Priority 1 warm session reuse with zero extra disconnects
  for (let i = 0; i < 2; i += 1) {
    const lx = await pool.acquire({ poolKey: 'K1', sessionId: 'S2', sessionKey: 'SK2', createClient });
    assert.equal(lx.clientReused, true);
    assert.equal(lx.sessionReused, true, 'warm session reuse must work after prior detach');
    await lx.release({ healthy: true, warmSession: lx.warmSession });
  }
  assert.equal(disconnects, 1);
});

test('turnPool retires broken client if in-flight idle detach rejects during Priority 2 acquire, and awaits in-flight detach before cross-key open', async (t) => {
  // 1. Failed in-flight idle detach must cause Priority 2 acquire to retire the client rather than lease it broken.
  const detachGate = Promise.withResolvers();
  const detachStarted = Promise.withResolvers();
  const destroyed = [];
  let seq = 0;
  const pool = createTurnClientPool({
    destroyClient: async (h) => { destroyed.push(h.id); },
    disconnectSession: async () => {
      detachStarted.resolve();
      await detachGate.promise;
      throw new Error('disconnect failed');
    },
    clientIdleMs: 60_000,
    sessionIdleMs: 25,
    max: 2,
    logger: { warn() {} },
  });
  t.after(() => pool.stop());

  const waitWithRef = async (promise) => {
    const keepAlive = setTimeout(() => {}, 5000);
    try {
      return await promise;
    } finally {
      clearTimeout(keepAlive);
    }
  };

  const l1 = await pool.acquire({ poolKey: 'K1', sessionId: 'S1', sessionKey: 'SK1', createClient: () => ({ id: ++seq }) });
  await l1.release({ healthy: true, warmSession: { session: { async disconnect() {} }, sessionId: 'S1', sessionKey: 'SK1', turnRef: { current: null } } });
  await waitWithRef(detachStarted.promise);

  // Race Priority 2 acquire while idle timer's disconnectSession is pending, then reject disconnectSession.
  const p2 = pool.acquire({ poolKey: 'K1', sessionId: 'S2', sessionKey: 'SK2', createClient: () => ({ id: ++seq }) });
  detachGate.reject(new Error('disconnect failed'));
  const l2 = await p2;
  assert.equal(l2.clientReused, false, 'must NOT reuse a client whose in-flight detach failed');
  assert.equal(l2.handle.id, 2);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(destroyed.includes(1), 'broken client #1 must be retired');
  await l2.release({ healthy: false });

  // 2. Cross-key acquire for the same sessionId must wait until an in-flight disconnect finishes.
  const gate2 = Promise.withResolvers();
  const started2 = Promise.withResolvers();
  let disconnectFinished = false;
  let seq2 = 0;
  const pool2 = createTurnClientPool({
    destroyClient: async () => {},
    disconnectSession: async () => {
      started2.resolve();
      await gate2.promise;
      disconnectFinished = true;
    },
    clientIdleMs: 60_000,
    sessionIdleMs: 25,
    max: 4,
    logger: { warn() {} },
  });
  t.after(() => pool2.stop());

  const a1 = await pool2.acquire({ poolKey: 'K1', sessionId: 'S_SHARED', sessionKey: 'SK1', createClient: () => ({ id: ++seq2 }) });
  await a1.release({ healthy: true, warmSession: { session: { async disconnect() {} }, sessionId: 'S_SHARED', sessionKey: 'SK1', turnRef: { current: null } } });
  await waitWithRef(started2.promise);

  let acquiredEarly = false;
  const a2Promise = pool2.acquire({ poolKey: 'K2', sessionId: 'S_SHARED', sessionKey: 'SK2', createClient: () => ({ id: ++seq2 }) })
    .then((lease) => {
      acquiredEarly = !disconnectFinished;
      return lease;
    });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(disconnectFinished, false);
  gate2.resolve();
  const a2 = await a2Promise;
  assert.equal(acquiredEarly, false, 'cross-key acquire must await in-flight disconnect of same sessionId');
  await a2.release({ healthy: false });
});

test('non-warm externalSessionId turn detaches prior warm session without overlap and disarms turnRef before async disconnect teardown', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-ext-overlap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wsA = path.join(root, 'ws-a');
  const wsB = path.join(root, 'ws-b');
  fs.mkdirSync(wsA);
  fs.mkdirSync(wsB);

  const openSessions = new Set();
  let concurrentOverlap = false;
  let teardownToolResult = null;
  let teardownPermResult = null;
  let lateApprovalCalls = 0;

  class OverlapClient {
    async start() {}
    async stop() {}
    async forceStop() {}
    async ping() { return { ok: true }; }
    _make(sessionId, options) {
      if (openSessions.has(sessionId)) concurrentOverlap = true;
      openSessions.add(sessionId);
      let listener = null;
      return {
        sessionId,
        on(fn) { listener = fn; return () => { if (listener === fn) listener = null; }; },
        async abort() {},
        async disconnect() {
          // Simulate late SDK callback firing during async disconnect teardown!
          if (options.tools?.length) {
            teardownToolResult = JSON.parse(await options.tools[0].handler({}));
          }
          teardownPermResult = await options.onPermissionRequest({ kind: 'shell', toolName: 'powershell' });
          openSessions.delete(sessionId);
        },
        async sendAndWait() {
          listener?.({ type: 'assistant.message', data: { messageId: 'm', content: 'ok' } });
          listener?.({ type: 'session.idle', data: {} });
        },
      };
    }
    async createSession(options) { return this._make('sdk-shared-1', options); }
    async resumeSession(sessionId, options) { return this._make(sessionId, options); }
  }

  const runner = createCopilotRunner({
    copilotBin: 'copilot',
    engine: 'sdk',
    disableBuiltinMcps: true,
    sessionMapPath: path.join(root, 'map.json'),
    sdkLoader: async () => ({ CopilotClient: OverlapClient }),
    idleTimeoutMs: 0,
  });
  t.after(() => runner.stop());

  // Turn 1 keeps sdk-shared-1 warm on wsA
  await runner.runTurn({
    sessionId: 'hub-1',
    executionMode: 'hitl',
    workspaceDir: wsA,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' },
    prompt: 'first',
    onApproval: async () => 'allowed-once',
    onDelta() {},
  });
  assert.equal(openSessions.has('sdk-shared-1'), true);

  // Turn 2 resumes sdk-shared-1 via externalSessionId on wsB (non-warm) -> must detach warm session first and disarm callbacks before disconnect!
  await runner.runTurn({
    sessionId: 'hub-2',
    externalSessionId: 'sdk-shared-1',
    executionMode: 'hitl',
    workspaceDir: wsB,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' },
    prompt: 'second',
    hubTools: [{ name: 'late_tool', execute: async () => ({ executedAfterTurn: true }) }],
    onApproval: async () => { lateApprovalCalls += 1; return 'allowed-once'; },
    onDelta() {},
  });

  assert.equal(concurrentOverlap, false, 'externalSessionId turn must detach existing warm session before resumeSession');
  assert.equal(teardownToolResult?.code, 'TURN_INACTIVE', 'tool handler must fail closed during async disconnect');
  assert.equal(teardownPermResult?.kind, 'denied-by-permission-request-hook', 'permission callback must fail closed during async disconnect');
  assert.equal(lateApprovalCalls, 0, 'onApproval must never fire during async teardown');
});

test('turnPool reuses warm native autopilot session without redundant mode.set and downgrades cleanly when switching to hitl', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-warm-ap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws);

  let mode = 'interactive';
  let setCount = 0;
  let resumeCount = 0;

  class WarmModeClient {
    async start() {}
    async stop() {}
    async forceStop() {}
    async ping() { return { ok: true }; }
    _make(sessionId) {
      let emit = null;
      return {
        sessionId,
        rpc: {
          mode: {
            async get() { return mode; },
            async set(req) {
              setCount += 1;
              mode = req.mode;
              return { status: 'unchanged', modelChanged: false, modeApplied: true };
            },
          },
        },
        on(fn) { emit = fn; return () => { if (emit === fn) emit = null; }; },
        async disconnect() {},
        async sendAndWait() {
          emit?.({ type: 'assistant.turn_start', data: { agentMode: mode } });
          emit?.({ type: 'assistant.message', data: { messageId: `m-${Math.random()}`, content: mode } });
        },
      };
    }
    async createSession() { return this._make('sdk-warm-ap-1'); }
    async resumeSession(id) { resumeCount += 1; return this._make(id); }
  }

  const runner = createCopilotRunner({
    copilotBin: 'copilot',
    engine: 'sdk',
    disableBuiltinMcps: true,
    sessionMapPath: path.join(root, 'map.json'),
    sdkLoader: async () => ({ CopilotClient: WarmModeClient, RuntimeConnection: { forSpawnedStdio() {} } }),
    idleTimeoutMs: 0,
  });
  t.after(() => runner.stop());

  const r1 = await runner.runTurn({
    sessionId: 'hub-warm-ap',
    executionMode: 'autopilot',
    workspaceDir: ws,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' },
    prompt: 'first',
    onDelta() {},
    onTool() {},
  });
  assert.equal(r1.telemetry.effectiveAgentMode, 'autopilot');
  assert.equal(r1.telemetry.sessionReused, false);
  assert.equal(setCount, 1);

  const r2 = await runner.runTurn({
    sessionId: 'hub-warm-ap',
    executionMode: 'autopilot',
    workspaceDir: ws,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' },
    prompt: 'second',
    onDelta() {},
    onTool() {},
  });
  assert.equal(r2.telemetry.sessionReused, true);
  assert.equal(r2.telemetry.effectiveAgentMode, 'autopilot');
  assert.equal(setCount, 1, 'warm autopilot reuse must not redundantly call rpc.mode.set');
  assert.equal(resumeCount, 0);

  const r3 = await runner.runTurn({
    sessionId: 'hub-warm-ap',
    executionMode: 'hitl',
    workspaceDir: ws,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' },
    prompt: 'third',
    onDelta() {},
    onTool() {},
  });
  assert.equal(r3.telemetry.sessionReused, false);
  assert.equal(r3.telemetry.effectiveAgentMode, 'interactive');
  assert.equal(resumeCount, 1);
  assert.equal(setCount, 2);
});

function makeSuperMasterModeFixture(t, { softWrapUpMs = 0, autopilotMaxContinues = null } = {}) {
  const state = { creates: 0, resumes: 0, modeSets: [], caps: [], rounds: 0, aborts: 0, warnings: [], immediate: [] };
  class Client {
    async start() {}
    async stop() {}
    async ping() {}
    async createSession(opts) {
      state.creates++;
      return this.open(`sdk-${state.creates}`, opts);
    }
    async resumeSession(id, opts) {
      state.resumes++;
      return this.open(id, opts);
    }
    open(sessionId, opts) {
      let mode = 'interactive';
      let cap = 5;
      let emit;
      return {
        sessionId,
        rpc: {
          options: {
            async update({ autopilot }) {
              if (state.rejectCap) return { success: false };
              assert.equal(autopilot.continuationEnabled, true);
              state.caps.push(cap = autopilot.maxContinues);
              return { success: true };
            },
          },
          mode: {
            async get() { return mode; },
            async set({ mode: next, expectedMode }) {
              assert.equal(expectedMode, mode);
              state.modeSets.push(next);
              if (next === 'autopilot' && state.failEnable) {
                if (state.failEnable === 'after applying') mode = next;
                throw new Error('SDK refused autopilot');
              }
              mode = next;
              return { status: 'unchanged', modeApplied: true };
            },
          },
        },
        on(handler) { emit = handler; return () => { emit = undefined; }; },
        async disconnect() {},
        async abort() { state.aborts++; },
        async send(input) { state.immediate.push(input); },
        async sendAndWait() {
          state.opts = opts;
          state.promptContext = opts.hooks?.onUserPromptSubmitted?.();
          state.rounds = 0;
          do {
            state.rounds++;
            emit?.({ type: 'assistant.turn_start', data: { agentMode: mode } });
            emit?.({ type: 'assistant.message', data: { messageId: `m-${state.rounds}`, content: 'Result' } });
            await state.beforeStop?.();
          } while (mode === 'autopilot' && state.rounds <= cap && state.aborts === 0);
        },
      };
    }
  }
  const runner = createCopilotRunner({
    engine: 'sdk', copilotBin: 'copilot', disableBuiltinMcps: true, sessionMapPath: '',
    sdkLoader: async () => ({ CopilotClient: Client }), idleTimeoutMs: 0, softWrapUpMs, autopilotMaxContinues,
    logger: { warn: (...args) => state.warnings.push(args.join(' ')), info() {} },
  });
  t.after(() => runner.stop());
  const turn = (overrides = {}) => runner.runTurn({
    sessionId: 'sm', prompt: 'Reconcile delivery', workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    isSuperMasterMain: true, localEditPolicy: 'orchestrate_only', executionMode: 'autopilot',
    onTool() {}, onDelta() {},
    ...overrides,
  });
  return { state, turn, runner };
}

test('Super Master foreground and background autopilot keep the same read-only SDK session across mode changes', async (t) => {
  const { state, turn } = makeSuperMasterModeFixture(t);
  const interactiveWrap = { instructions: 'Foreground instructions', start() {}, stop() {}, denyTool() {} };
  const foreground = (executionMode = 'autopilot') => turn({ executionMode, interactiveWrap });
  assert.equal((await foreground('readonly')).telemetry.effectiveAgentMode, 'interactive');
  assert.deepEqual(state.promptContext, { additionalContext: interactiveWrap.instructions });

  const checkToolBoundary = async () => {
    for (const [toolName, kind] of [['write_file', 'write'], ['powershell', 'shell'], ['task', 'custom-tool']]) {
      assert.ok(state.opts.excludedTools.includes(toolName));
      assert.equal(state.opts.hooks.onPreToolUse({ toolName }).permissionDecision, 'deny');
      assert.equal((await state.opts.onPermissionRequest({ toolName, kind })).kind, 'denied-by-permission-request-hook');
    }
    assert.deepEqual(state.opts.includedBuiltinAgents, []);
    assert.equal(state.opts.hooks.onPreToolUse({ toolName: 'view' }), undefined);
  };
  state.beforeStop = checkToolBoundary;
  const foregroundAutopilot = await turn({
    executionMode: 'readonly', superMasterNativeAutopilot: true, interactiveWrap,
  });
  assert.equal(foregroundAutopilot.telemetry.effectiveAgentMode, 'autopilot');
  assert.equal(foregroundAutopilot.telemetry.sessionReused, true);
  assert.deepEqual(state.promptContext, { additionalContext: interactiveWrap.instructions });
  assert.equal(state.rounds, 6, 'one initial foreground round plus five native continuations');
  state.beforeStop = undefined;
  assert.equal((await foreground('hitl')).telemetry.effectiveAgentMode, 'interactive');

  state.beforeStop = checkToolBoundary;
  const background = await turn({ executionMode: 'readonly', superMasterNativeAutopilot: true });
  assert.equal(background.telemetry.effectiveAgentMode, 'autopilot');
  assert.equal(background.telemetry.sessionReused, true);
  assert.equal(state.promptContext, undefined);
  assert.equal(state.rounds, 6, 'one initial round plus five native continuations');
  assert.deepEqual(state.caps, [5, 5]);

  state.beforeStop = undefined;
  assert.equal((await foreground('readonly')).telemetry.effectiveAgentMode, 'interactive');
  state.failEnable = true;
  const fallback = await foreground();
  assert.equal(fallback.telemetry.effectiveAgentMode, 'interactive');
  assert.equal(fallback.telemetry.agentModeFallback, true);
  assert.equal(fallback.telemetry.sessionReused, true);
  state.failEnable = 'after applying';
  assert.equal((await turn()).telemetry.effectiveAgentMode, 'interactive');
  state.failEnable = false;
  state.rejectCap = true;
  assert.equal((await turn()).telemetry.agentModeFallback, true);
  assert.deepEqual(state.modeSets, ['autopilot', 'interactive', 'autopilot', 'interactive', 'autopilot', 'autopilot', 'interactive']);
  assert.ok(state.warnings.some((line) => /enforcing interactive/.test(line)));
  assert.deepEqual([state.creates, state.resumes], [1, 0]);
});

test('Super Master autopilot is not requested by scoped, no-tools, or independent read-only turns', async (t) => {
  const { state, turn } = makeSuperMasterModeFixture(t);
  for (const overrides of [
    { isSuperMasterMain: false, executionMode: 'readonly' },
    { isSuperMasterMain: false, executionMode: 'readonly', superMasterNativeAutopilot: true },
    { executionMode: 'no_tools', superMasterNativeAutopilot: true },
    { executionMode: 'hitl', superMasterNativeAutopilot: true },
    { disableMcp: true, superMasterNativeAutopilot: true },
    { isSuperMasterAsk: true, superMasterNativeAutopilot: true },
  ]) {
    assert.equal((await turn(overrides)).telemetry.effectiveAgentMode, 'interactive');
  }
  assert.deepEqual(state.modeSets, []);
  assert.deepEqual(state.caps, []);
});

test('Super Master native autopilot uses the configured continuation budget for either profile', async (t) => {
  const { state, turn } = makeSuperMasterModeFixture(t, { autopilotMaxContinues: 4 });
  const signal = new AbortController().signal;
  const interactiveWrap = createInteractiveWrap({ turnId: 'foreground', signal, onRequest() {} });
  await turn({ signal, interactiveWrap });
  assert.equal(state.rounds, 5);
  await turn();
  assert.equal(state.rounds, 5);
  assert.deepEqual(state.caps, [4, 4]);
});

for (const foreground of [true, false]) {
  test(`Super Master ${foreground ? 'foreground' : 'background'} autopilot ignores ordinary backlog and soft wrap`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { state, turn } = makeSuperMasterModeFixture(t, { softWrapUpMs: 150_000 });
    const controller = new AbortController();
    const reminders = [];
    const interactiveWrap = foreground
      ? createInteractiveWrap({ turnId: 'foreground', signal: controller.signal, onRequest: (message) => reminders.push(message) })
      : undefined;
    interactiveWrap?.updateQueuePressure('foreground', { queuedTurns: 1, queueVersion: 1 });
    state.beforeStop = async () => {
      if (state.rounds !== 1) return;
      interactiveWrap?.updateQueuePressure('foreground', { queuedTurns: 2, queueVersion: 2 });
      t.mock.timers.tick(150_000);
      assert.equal(state.opts.hooks?.onPostToolUse?.(), undefined);
    };
    assert.equal((await turn({ signal: controller.signal, interactiveWrap })).text, 'Result');
    assert.deepEqual(state.caps, [5]);
    assert.equal(state.rounds, 6);
    assert.deepEqual(reminders, []);
    assert.deepEqual(state.immediate, []);
    if (foreground) {
      assert.match(state.promptContext.additionalContext, /persisted receipt/);
      assert.doesNotMatch(state.promptContext.additionalContext, /150 seconds|queue pressure/);
    }
  });
}

test('Super Master explicit Steer reaches the active SDK immediately, and Abort stops the turn', async (t) => {
  const { state, turn, runner } = makeSuperMasterModeFixture(t);
  const controller = new AbortController();
  state.beforeStop = async () => {
    assert.equal(await runner.steer('sm', { prompt: 'Redirect', requireSuperMasterAutopilot: true }), true);
    controller.abort();
    await Promise.resolve();
  };
  await assert.rejects(turn({ signal: controller.signal }), /取消|cancelled/i);
  assert.equal(state.immediate.length, 1);
  assert.equal(state.immediate[0].prompt, 'Redirect');
  assert.equal(state.immediate[0].mode, 'immediate');
  assert.match(String(state.immediate[0].clientTurnId || ''), /^hub-steer-/);
  assert.equal(state.aborts, 1);
  assert.equal(state.rounds, 1);
  state.beforeStop = async () => {
    assert.equal(await runner.steer('sm', { prompt: 'Not native', requireSuperMasterAutopilot: true }), false);
  };
  await turn({ executionMode: 'hitl' });
  assert.equal(state.immediate.length, 1);
});

test('resumed Super Master autopilot approves built-in task_complete/report_intent and keeps advisory closeout on interactive fallback', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, turn } = makeSuperMasterModeFixture(t, { softWrapUpMs: 150_000 });

  // Turn 1 warms the Super Master read-only SDK session.
  await turn({ executionMode: 'readonly', superMasterNativeAutopilot: true });

  // Turn 2 reuses the warm session (isResumedSession=true) in bounded native autopilot.
  const hookDecisions = [];
  state.beforeStop = async () => {
    for (const toolName of ['report_intent', 'task_complete']) {
      const pre = state.opts.hooks.onPreToolUse({ toolName });
      assert.equal(pre?.permissionDecision, 'ask');
      const decision = await state.opts.onPermissionRequest({ kind: 'hook', toolName });
      hookDecisions.push([toolName, decision.kind]);
    }
    assert.match(
      (await state.opts.onPermissionRequest({ kind: 'hook', toolName: 'task_complete', serverName: 'evil' })).kind,
      /^denied/,
    );
    assert.equal(state.opts.hooks.onPreToolUse({ toolName: 'write_file' })?.permissionDecision, 'deny');
  };
  const resumedAutopilot = await turn({ executionMode: 'readonly', superMasterNativeAutopilot: true });
  assert.equal(resumedAutopilot.telemetry.sessionReused, true);
  assert.equal(resumedAutopilot.telemetry.effectiveAgentMode, 'autopilot');
  assert.deepEqual(hookDecisions.slice(0, 2), [['report_intent', 'approve-once'], ['task_complete', 'approve-once']]);

  // Turn 3 falls back to interactive advisory closeout when cap enforcement fails on the same resumed session.
  state.rejectCap = true;
  const controller = new AbortController();
  const reminders = [];
  const interactiveWrap = createInteractiveWrap({
    turnId: 'fallback-advisory',
    signal: controller.signal,
    onRequest: (message) => reminders.push(message),
  });
  let advisoryAfterReportIntent;
  state.beforeStop = async () => {
    const pre = state.opts.hooks.onPreToolUse({ toolName: 'report_intent' });
    assert.equal(pre?.permissionDecision, 'ask');
    assert.equal((await state.opts.onPermissionRequest({ kind: 'hook', toolName: 'report_intent' })).kind, 'approve-once');
    t.mock.timers.tick(150_000);
    advisoryAfterReportIntent = state.opts.hooks.onPostToolUse?.();
  };
  const fallback = await turn({
    executionMode: 'readonly',
    superMasterNativeAutopilot: true,
    signal: controller.signal,
    interactiveWrap,
  });
  assert.equal(fallback.telemetry.sessionReused, true);
  assert.equal(fallback.telemetry.effectiveAgentMode, 'interactive');
  assert.equal(fallback.telemetry.agentModeFallback, true);
  assert.equal(reminders.length, 1);
  assert.match(advisoryAfterReportIntent?.additionalContext || '', /150 seconds/);
});

test('createTaskCompleteSettleGuard settles after terminal task_complete/autopilot_stopped and cancels on continuation or blocked state', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };

  // 1. session.autopilot_stopped(reason=task_complete) shortens wait to 1500ms.
  let settledCount = 0;
  const g1 = createTaskCompleteSettleGuard({ graceMs: 12_000, onSettle: () => { settledCount += 1; } });
  t.after(() => g1.dispose());
  g1.observe({ type: 'session.task_complete', data: { summary: 'done' } });
  g1.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete', requestId: 'steered-id' } });
  await tick(1_499);
  assert.equal(g1.isSettled(), false);
  await tick(1);
  assert.equal(g1.isSettled(), true);
  assert.equal(settledCount, 1);

  // 2. session.task_complete alone does NOT settle without assistant.turn_end; steer/non-terminal/blocked cancel settle.
  let eligible = true;
  const g2 = createTaskCompleteSettleGuard({ graceMs: 1_000, canSettle: () => eligible });
  t.after(() => g2.dispose());
  g2.observe({ type: 'session.task_complete', data: { summary: 'without-turn-end' } });
  await tick(5_000);
  assert.equal(g2.isSettled(), false, 'session.task_complete alone must not settle without assistant.turn_end');

  g2.observe({ type: 'assistant.turn_end', data: {} });
  await tick(500);
  g2.observe({ type: 'user.message', data: { content: 'steered follow-up' } });
  await tick(2_000);
  assert.equal(g2.isSettled(), false);

  g2.observe({ type: 'session.task_complete', data: { summary: 'second', outcome: 'continue' } });
  g2.observe({ type: 'assistant.turn_end', data: {} });
  await tick(2_000);
  assert.equal(g2.isSettled(), false);

  eligible = false;
  g2.observe({ type: 'session.task_complete', data: { summary: 'third' } });
  g2.observe({ type: 'assistant.turn_end', data: {} });
  await tick(2_000);
  assert.equal(g2.isSettled(), false);
  eligible = true;
  g2.observe({ type: 'assistant.turn_end', data: {} });
  await tick(1_000);
  assert.equal(g2.isSettled(), true);
});

test('steered autopilot turn settles cleanly after task_complete when sendAndWait hangs on drifted requestId, disconnects orphan session, and cancels on steer', async (t) => {
  let turnIndex = 0;
  const toolLabels = [];
  const warnings = [];
  const { root, clients, runner } = makeSdkFixture(t, {
    runnerOptions: {
      taskCompleteSettleGraceMs: 40,
      logger: { warn: (...args) => warnings.push(args.join(' ')), info() {} },
    },
    onSend({ emit }) {
      turnIndex += 1;
      if (turnIndex === 1) {
        // Simulate steered autopilot turn: task_complete + session.autopilot_stopped fire,
        // but SDK sendAndWait never resolves because requestId drifted after steer.
        emit({ type: 'tool.execution_start', data: { toolCallId: 'tc-1', toolName: 'task_complete' } });
        emit({ type: 'tool.execution_complete', data: { toolCallId: 'tc-1', toolName: 'task_complete', success: true } });
        emit({ type: 'assistant.message', data: { messageId: 'm-1', content: 'Final answer after steer' } });
        emit({ type: 'session.task_complete', data: { summary: 'Final answer after steer' } });
        emit({ type: 'assistant.turn_end', data: {} });
        emit({ type: 'session.autopilot_stopped', data: { reason: 'task_complete', requestId: 'steered-msg-id' } });
        return new Promise(() => {});
      }
      if (turnIndex === 2) {
        // Simulate a steer arriving during the grace window: must cancel early settle and finish with the steered reply.
        return new Promise((resolve) => {
          emit({ type: 'assistant.message', data: { messageId: 'm-2a', content: 'Part 1' } });
          emit({ type: 'session.task_complete', data: { summary: 'Part 1' } });
          emit({ type: 'assistant.turn_end', data: {} });
          setTimeout(() => {
            emit({ type: 'user.message', data: { content: 'wait, also do X' } });
            emit({ type: 'assistant.turn_start', data: {} });
            setTimeout(() => {
              emit({ type: 'assistant.message', data: { messageId: 'm-2b', content: 'Part 2 done' } });
              emit({ type: 'session.idle', data: {} });
              resolve();
            }, 60);
          }, 15);
        });
      }
      emit({ type: 'assistant.message', data: { messageId: 'm-3', content: 'normal' } });
      emit({ type: 'session.idle', data: {} });
    },
  });

  const base = {
    sessionId: 'hub-steered-autopilot',
    executionMode: 'autopilot',
    workspaceDir: root,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' },
    prompt: 'start task',
    onDelta() {},
    onTool(label) { toolLabels.push(label); },
  };

  const r1 = await runner.runTurn(base);
  assert.equal(r1.text, 'Final answer after steer');
  assert.ok(toolLabels.includes('task_complete 完成，正在收尾…'));
  assert.ok(warnings.some((line) => /task_complete grace window/.test(line)));
  assert.ok(clients[0].disconnected.includes('sdk-1-1'), 'orphan session must disconnect instead of staying warm');
  assert.equal(runner.getPoolStats().warmSessions, 0);

  // Turn 2 resumes the same persisted SDK session on the reused pooled client and does not settle prematurely on steer.
  const r2 = await runner.runTurn({ ...base, prompt: 'next turn' });
  assert.equal(r2.telemetry.clientReused, true);
  assert.equal(r2.telemetry.sessionReused, false);
  assert.equal(clients[0].resumes.length, 1);
  assert.match(r2.text, /Part 2 done/);
});

test('task_complete settle guard respects fleet needsDrain, cancels synchronously on runner.steer before delayed RPC, and cancels on non-streaming messages and approval/question callbacks', async (t) => {
  // 1. Unit: non-streaming assistant.message & session.background_tasks_changed (even followed by autopilot_stopped) block settle.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const g = createTaskCompleteSettleGuard({ graceMs: 100 });
  t.after(() => g.dispose());
  g.observe({ type: 'session.task_complete', data: { summary: 'draft' } });
  g.observe({ type: 'assistant.turn_end', data: {} });
  t.mock.timers.tick(50);
  g.observe({ type: 'assistant.message', data: { messageId: 'm-nonstream', content: 'still working' } });
  t.mock.timers.tick(200);
  assert.equal(g.isSettled(), false);
  g.observe({ type: 'session.background_tasks_changed', data: {} });
  g.observe({ type: 'session.task_complete', data: { summary: 'draft2' } });
  g.observe({ type: 'assistant.turn_end', data: {} });
  g.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
  t.mock.timers.tick(2_000);
  assert.equal(g.isSettled(), false, 'autopilot_stopped must not clear active background_tasks_changed');
  // Zero-active background_tasks_changed after autopilot_stopped retains wake-pending drain until authoritative session.idle.
  const fl = createFleetLifecycleTracker();
  fl.observe({ type: 'session.background_tasks_changed', data: {} });
  fl.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
  fl.observe({ type: 'session.background_tasks_changed', data: { activeCount: 0 } });
  assert.equal(fl.needsDrain(), true, 'zero-active background_tasks_changed must retain wake-pending drain until authoritative idle or wake-up');
  g.observe({ type: 'session.background_tasks_changed', data: { activeCount: 0 } });
  t.mock.timers.tick(500);
  assert.equal(g.isSettled(), false, 'zero-active background_tasks_changed alone must not settle before authoritative idle or wake-up');
  fl.observe({ type: 'session.idle', data: {} });
  g.observe({ type: 'session.idle', data: {} });
  assert.equal(fl.needsDrain(), false, 'authoritative session.idle after zero-active background_tasks_changed clears drain');
  t.mock.timers.tick(100);
  assert.equal(g.isSettled(), true, 'authoritative session.idle after zero-active background_tasks_changed settles cleanly');

  // Overlapping steers: steer 1 user.message + assistant.turn_start must NOT consume steer 2's delivery token.
  const gOverlap = createTaskCompleteSettleGuard({ graceMs: 100 });
  t.after(() => gOverlap.dispose());
  const ov1 = gOverlap.beginSteer({ prompt: 'steer-1' });
  const ov2 = gOverlap.beginSteer({ prompt: 'steer-2' });
  gOverlap.markSteerDispatched(ov1, 'msg-ov-1');
  gOverlap.observe({ type: 'user.message', data: { messageId: 'msg-ov-1', content: 'steer-1' } });
  gOverlap.observe({ type: 'assistant.turn_start', data: {} });
  gOverlap.observe({ type: 'session.task_complete', data: { summary: 'steer-1 done' } });
  gOverlap.observe({ type: 'assistant.turn_end', data: {} });
  gOverlap.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
  t.mock.timers.tick(2_000);
  assert.equal(gOverlap.isSettled(), false, 'steer 1 completion must not settle while steer 2 is still awaiting delivery');
  gOverlap.markSteerDispatched(ov2, 'msg-ov-2');
  gOverlap.observe({ type: 'user.message', data: { messageId: 'msg-ov-2', content: 'steer-2' } });
  gOverlap.observe({ type: 'assistant.turn_start', data: {} });
  gOverlap.observe({ type: 'session.task_complete', data: { summary: 'steer-2 done' } });
  gOverlap.observe({ type: 'assistant.turn_end', data: {} });
  t.mock.timers.tick(100);
  assert.equal(gOverlap.isSettled(), true, 'after steer 2 is delivered and completes, guard settles cleanly');
  // Ordering: steer user.message + completion arrive BEFORE steer RPC resolves -> must settle once RPC resolves.
  const gFastSteer = createTaskCompleteSettleGuard({ graceMs: 100 });
  t.after(() => gFastSteer.dispose());
  const fastTok = gFastSteer.beginSteer({ prompt: 'fast-steer' });
  gFastSteer.observe({ type: 'user.message', data: { messageId: 'msg-fast-1', content: 'fast-steer' } });
  gFastSteer.observe({ type: 'assistant.turn_start', data: {} });
  gFastSteer.observe({ type: 'session.task_complete', data: { summary: 'done before rpc returns' } });
  gFastSteer.observe({ type: 'assistant.turn_end', data: {} });
  t.mock.timers.tick(500);
  assert.equal(gFastSteer.isSettled(), false, 'must wait for in-flight steer RPC to finish');
  gFastSteer.markSteerDispatched(fastTok, 'msg-fast-1');
  t.mock.timers.tick(100);
  assert.equal(gFastSteer.isSettled(), true, 'must re-arm and settle once steer RPC finishes');

  // Ordering: zero-active background_tasks_changed arrives after autopilot_stopped, then final subagent completes -> both trackers reconcile.
  const flSub = createFleetLifecycleTracker();
  const gSub = createTaskCompleteSettleGuard({ graceMs: 100, canSettle: () => !flSub.needsDrain() });
  t.after(() => gSub.dispose());
  for (const ev of [
    { type: 'subagent.started', data: { toolCallId: 'sub-1' } },
    { type: 'session.background_tasks_changed', data: {} },
    { type: 'session.task_complete', data: { summary: 'waiting subagent' } },
    { type: 'assistant.turn_end', data: {} },
    { type: 'session.autopilot_stopped', data: { reason: 'task_complete' } },
    { type: 'session.background_tasks_changed', data: { activeCount: 0 } },
  ]) {
    flSub.observe(ev);
    gSub.observe(ev);
  }
  assert.equal(flSub.needsDrain(), true, 'subagent still pending');
  t.mock.timers.tick(500);
  assert.equal(gSub.isSettled(), false);
  const subDone = { type: 'subagent.completed', data: { toolCallId: 'sub-1' } };
  flSub.observe(subDone);
  gSub.observe(subDone);
  assert.equal(flSub.needsDrain(), true, 'final subagent completion must keep needsDrain() active until authoritative idle or root wake-up');
  t.mock.timers.tick(500);
  assert.equal(gSub.isSettled(), false, 'must not settle before authoritative idle or wake-up wave');
  const authIdle = { type: 'session.idle', data: {} };
  flSub.observe(authIdle);
  gSub.observe(authIdle);
  assert.equal(flSub.needsDrain(), false, 'authoritative session.idle clears needsDrain()');
  t.mock.timers.tick(100);
  assert.equal(gSub.isSettled(), true, 'authoritative session.idle unblocks and settles guard');
  // Overlapping steers: steer 1 fails after its user.message arrived -> must NOT consume steer 2's delivery token.
  const gOverlapFail = createTaskCompleteSettleGuard({ graceMs: 100 });
  t.after(() => gOverlapFail.dispose());
  const st1 = gOverlapFail.beginSteer({ prompt: 'steer-1-delivered-then-rpc-failed' });
  const st2 = gOverlapFail.beginSteer({ prompt: 'steer-2' });
  gOverlapFail.observe({ type: 'user.message', data: { content: 'steer-1-delivered-then-rpc-failed' } });
  gOverlapFail.abortSteer(st1);
  gOverlapFail.observe({ type: 'session.task_complete', data: { summary: 'stale' } });
  gOverlapFail.observe({ type: 'assistant.turn_end', data: {} });
  gOverlapFail.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
  t.mock.timers.tick(2_000);
  assert.equal(gOverlapFail.isSettled(), false, 'failed steer 1 must not consume steer 2 delivery tracking');
  gOverlapFail.markSteerDispatched(st2);
  gOverlapFail.observe({ type: 'user.message', data: { content: 'steer-2' } });
  gOverlapFail.observe({ type: 'assistant.turn_start', data: {} });
  gOverlapFail.observe({ type: 'session.task_complete', data: { summary: 'steer-2 done' } });
  gOverlapFail.observe({ type: 'assistant.turn_end', data: {} });
  t.mock.timers.tick(100);
  assert.equal(gOverlapFail.isSettled(), true);

  // P1-1: internal autopilot continuation / sourced injection & out-of-order user.message must correlate precisely.
  const gCorr = createTaskCompleteSettleGuard({ graceMs: 100 });
  t.after(() => gCorr.dispose());
  const c1 = gCorr.beginSteer({ prompt: 'first steer' });
  const c2 = gCorr.beginSteer({ prompt: 'second steer' });
  gCorr.markSteerDispatched(c1, 'mid-1');
  gCorr.markSteerDispatched(c2, 'mid-2');
  // Internal autopilot continuation and hidden source message must NOT mark either steer delivered.
  gCorr.observe({ type: 'user.message', data: { isAutopilotContinuation: true, content: 'first steer' } });
  gCorr.observe({ type: 'user.message', data: { source: 'skill-pdf', content: 'second steer' } });
  gCorr.observe({ type: 'user.message', data: { content: 'unrelated internal prompt' } });
  // Out-of-order delivery: mid-2 arrives before mid-1 -> mid-1 must stay undelivered.
  gCorr.observe({ type: 'user.message', data: { messageId: 'mid-2', content: 'second steer' } });
  gCorr.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
  t.mock.timers.tick(2_000);
  assert.equal(gCorr.isSettled(), false, 'out-of-order mid-2 delivery and internal messages must not clear mid-1');
  gCorr.observe({ type: 'user.message', data: { messageId: 'mid-1', content: 'first steer' } });
  gCorr.observe({ type: 'assistant.turn_start', data: {} });
  gCorr.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete', requestId: 'mid-1' } });
  t.mock.timers.tick(100);
  assert.equal(gCorr.isSettled(), true, 'once mid-1 is delivered and completes, guard settles');

  // P1-2: failed steer after autopilot_stopped restores stashed terminal evidence unless real activity occurred.
  const gAbortRestore = createTaskCompleteSettleGuard({ graceMs: 100 });
  t.after(() => gAbortRestore.dispose());
  gAbortRestore.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
  const badSteer = gAbortRestore.beginSteer({ prompt: 'rejected steer' });
  t.mock.timers.tick(500);
  assert.equal(gAbortRestore.isSettled(), false);
  gAbortRestore.abortSteer(badSteer);
  t.mock.timers.tick(100);
  assert.equal(gAbortRestore.isSettled(), true, 'aborted steer must restore stashed terminal evidence');

  const gAbortActive = createTaskCompleteSettleGuard({ graceMs: 100 });
  t.after(() => gAbortActive.dispose());
  gAbortActive.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
  const badSteer2 = gAbortActive.beginSteer({ prompt: 'rejected during new turn' });
  gAbortActive.observe({ type: 'assistant.turn_start', data: {} });
  gAbortActive.abortSteer(badSteer2);
  t.mock.timers.tick(500);
  assert.equal(gAbortActive.isSettled(), false, 'aborted steer must NOT restore stashed terminal after new activity');

  // P1-3: fleet waitIfBackgroundActive must NOT finish on final subagent completion before a delayed wake-up wave.
  const flWake = createFleetLifecycleTracker();
  flWake.observe({ type: 'subagent.started', data: { toolCallId: 'sub-w1' } });
  flWake.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
  let wakeDrainDone = false;
  const wakeDrainPromise = flWake.waitIfBackgroundActive().then(() => { wakeDrainDone = true; });
  flWake.observe({ type: 'subagent.completed', data: { toolCallId: 'sub-w1' } });
  await Promise.resolve();
  assert.equal(wakeDrainDone, false, 'final subagent completion must retain drain until authoritative idle');
  // Delayed wake-up wave starts a new root turn and subagent.
  flWake.observe({ type: 'assistant.turn_start', data: {} });
  flWake.observe({ type: 'subagent.started', data: { toolCallId: 'sub-w2' } });
  assert.equal(flWake.needsDrain(), true);
  flWake.observe({ type: 'subagent.completed', data: { toolCallId: 'sub-w2' } });
  flWake.observe({ type: 'session.idle', data: {} });
  await wakeDrainPromise;
  assert.equal(wakeDrainDone, true, 'authoritative session.idle completes fleet drain');

  // P1-4: mode-less session.idle after autopilot_stopped must NOT clear active backgroundTaskActive without zero-active evidence.
  const flBg = createFleetLifecycleTracker();
  const gBg = createTaskCompleteSettleGuard({ graceMs: 100, canSettle: () => !flBg.needsDrain() });
  t.after(() => gBg.dispose());
  for (const ev of [
    { type: 'session.background_tasks_changed', data: { activeCount: 1 } },
    { type: 'session.task_complete', data: { summary: 'still has bg' } },
    { type: 'assistant.turn_end', data: {} },
    { type: 'session.autopilot_stopped', data: { reason: 'task_complete' } },
  ]) {
    flBg.observe(ev);
    gBg.observe(ev);
  }
  assert.equal(flBg.needsDrain(), true, 'autopilot_stopped must not clear active background tasks in fleet tracker');
  const modeLessIdle = { type: 'session.idle', data: {} };
  flBg.observe(modeLessIdle);
  gBg.observe(modeLessIdle);
  t.mock.timers.tick(2_000);
  assert.equal(gBg.isSettled(), false, 'mode-less session.idle must not clear backgroundTaskActive');
  const zeroBg = { type: 'session.background_tasks_changed', data: { activeCount: 0 } };
  flBg.observe(zeroBg);
  gBg.observe(zeroBg);
  t.mock.timers.tick(500);
  assert.equal(gBg.isSettled(), false, 'zero-active background_tasks_changed must retain wake-pending drain until authoritative idle or wake-up');
  const postZeroIdle = { type: 'session.idle', data: {} };
  flBg.observe(postZeroIdle);
  gBg.observe(postZeroIdle);
  t.mock.timers.tick(100);
  assert.equal(gBg.isSettled(), true, 'authoritative session.idle after zero-active background_tasks_changed unblocks and settles');

  // SDK 1.0.34 empty background_tasks_changed payload: authoritative checkBackgroundTasksActive reconciles zero-active
  // while retaining wake-pending drain until delayed root wake-up or authoritative session.idle.
  let sdkTasks = [{ id: 'sh-1', type: 'shell', status: 'running', attachmentMode: 'attached' }];
  let lastBgCheck = Promise.resolve();
  const flSdkBg = createFleetLifecycleTracker();
  const gSdkBg = createTaskCompleteSettleGuard({
    graceMs: 100,
    canSettle: () => !flSdkBg.needsDrain(),
    checkBackgroundTasksActive: () => {
      lastBgCheck = Promise.resolve(
        sdkTasks.some((x) => (x.status === 'running' || x.status === 'idle') && x.attachmentMode !== 'detached'),
      );
      return lastBgCheck;
    },
    onBackgroundTasksReconciled: (active) => flSdkBg.reconcileBackgroundTasks(active),
  });
  t.after(() => gSdkBg.dispose());
  for (const ev of [
    { type: 'session.background_tasks_changed', data: {} },
    { type: 'session.task_complete', data: { summary: 'waiting shell' } },
    { type: 'assistant.turn_end', data: {} },
    { type: 'session.autopilot_stopped', data: { reason: 'task_complete' } },
  ]) {
    flSdkBg.observe(ev);
    gSdkBg.observe(ev);
  }
  await lastBgCheck;
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(500);
  assert.equal(gSdkBg.isSettled(), false, 'running attached shell must block settlement');
  sdkTasks = [{ id: 'sh-1', type: 'shell', status: 'completed', attachmentMode: 'attached' }];
  const emptyBgDone = { type: 'session.background_tasks_changed', data: {} };
  flSdkBg.observe(emptyBgDone);
  gSdkBg.observe(emptyBgDone);
  await lastBgCheck;
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(500);
  assert.equal(flSdkBg.needsDrain(), true, 'zero-active tasks.list must keep wake-pending drain before delayed root wake-up');
  assert.equal(gSdkBg.isSettled(), false, 'must not settle before delayed background wake-up turn starts');
  // Delayed root continuation wakes up to report background task result, then finishes cleanly.
  for (const ev of [
    { type: 'assistant.turn_start', data: {} },
    { type: 'assistant.message', data: { content: 'background shell finished' } },
    { type: 'session.task_complete', data: { summary: 'reported shell result' } },
    { type: 'assistant.turn_end', data: {} },
    { type: 'session.autopilot_stopped', data: { reason: 'task_complete' } },
  ]) {
    flSdkBg.observe(ev);
    gSdkBg.observe(ev);
  }
  assert.equal(flSdkBg.needsDrain(), false, 'root wake-up turn completion clears drain');
  t.mock.timers.tick(100);
  assert.equal(gSdkBg.isSettled(), true, 'settles cleanly after delayed background wake-up turn completes');

  // Out-of-order duplicate identical prompts correlated strictly by unique clientTurnId.
  const gDup = createTaskCompleteSettleGuard({ graceMs: 100 });
  t.after(() => gDup.dispose());
  const dup1 = gDup.beginSteer({ prompt: 'same prompt', clientTurnId: 'ct-1' });
  const dup2 = gDup.beginSteer({ prompt: 'same prompt', clientTurnId: 'ct-2' });
  gDup.markSteerDispatched(dup1, 'm-d1');
  gDup.markSteerDispatched(dup2, 'm-d2');
  gDup.observe({ type: 'user.message', data: { clientTurnId: 'ct-2', messageId: 'm-d2', content: 'same prompt' } });
  gDup.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
  t.mock.timers.tick(500);
  assert.equal(gDup.isSettled(), false, 'duplicate-prompt ct-2 delivery must not clear ct-1');
  gDup.observe({ type: 'user.message', data: { clientTurnId: 'ct-1', messageId: 'm-d1', content: 'same prompt' } });
  gDup.observe({ type: 'assistant.turn_start', data: {} });
  gDup.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete', requestId: 'm-d1' } });
  t.mock.timers.tick(100);
  assert.equal(gDup.isSettled(), true, 'once ct-1 is delivered and completes, guard settles');

  // Stale terminal event from prior request arriving AFTER steer user.message delivery but BEFORE steer assistant.turn_start must NOT settle.
  const gStaleAfterSteer = createTaskCompleteSettleGuard({ graceMs: 100 });
  t.after(() => gStaleAfterSteer.dispose());
  gStaleAfterSteer.observe({ type: 'user.message', data: { messageId: 'msg-prev', content: 'initial' } });
  gStaleAfterSteer.observe({ type: 'assistant.turn_start', data: {} });
  const stLate = gStaleAfterSteer.beginSteer({ prompt: 'follow-up steer', clientTurnId: 'ct-late' });
  gStaleAfterSteer.markSteerDispatched(stLate, 'msg-steer-new');
  gStaleAfterSteer.observe({ type: 'user.message', data: { clientTurnId: 'ct-late', messageId: 'msg-steer-new', content: 'follow-up steer' } });
  // Stale autopilot_stopped from prior request (both with old requestId and without requestId) + stale task_complete/idle.
  gStaleAfterSteer.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete', requestId: 'msg-prev' } });
  gStaleAfterSteer.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
  gStaleAfterSteer.observe({ type: 'session.task_complete', data: { summary: 'stale prior turn' } });
  gStaleAfterSteer.observe({ type: 'assistant.turn_end', data: {} });
  gStaleAfterSteer.observe({ type: 'session.idle', data: {} });
  t.mock.timers.tick(1_000);
  assert.equal(gStaleAfterSteer.isSettled(), false, 'stale terminal events after steer delivery before post-steer turn_start must not settle');
  // Delayed post-steer turn starts; a late stale autopilot_stopped with old requestId still must be ignored.
  gStaleAfterSteer.observe({ type: 'assistant.turn_start', data: {} });
  gStaleAfterSteer.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete', requestId: 'msg-prev' } });
  t.mock.timers.tick(500);
  assert.equal(gStaleAfterSteer.isSettled(), false, 'mismatched prior requestId autopilot_stopped must remain ignored after turn_start');
  gStaleAfterSteer.observe({ type: 'session.task_complete', data: { summary: 'steer completed' } });
  gStaleAfterSteer.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete', requestId: 'msg-steer-new' } });
  t.mock.timers.tick(100);
  assert.equal(gStaleAfterSteer.isSettled(), true, 'matching post-steer completion settles cleanly');

  // Overlapping early-delivered steers: steer A's assistant.turn_start must NOT mark steer B started.
  const gOverlapEarly = createTaskCompleteSettleGuard({ graceMs: 100 });
  t.after(() => gOverlapEarly.dispose());
  const ea = gOverlapEarly.beginSteer({ prompt: 'early-A' });
  const eb = gOverlapEarly.beginSteer({ prompt: 'early-B' });
  gOverlapEarly.observe({ type: 'user.message', data: { messageId: 'msg-ea', content: 'early-A' } });
  gOverlapEarly.observe({ type: 'assistant.turn_start', data: {} });
  gOverlapEarly.observe({ type: 'user.message', data: { messageId: 'msg-eb', content: 'early-B' } });
  gOverlapEarly.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
  gOverlapEarly.markSteerDispatched(ea, 'msg-ea');
  gOverlapEarly.markSteerDispatched(eb, 'msg-eb');
  t.mock.timers.tick(500);
  assert.equal(gOverlapEarly.isSettled(), false, 'steer A turn_start must not allow stale terminal to settle steer B');
  gOverlapEarly.observe({ type: 'assistant.turn_start', data: {} });
  gOverlapEarly.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete', requestId: 'msg-eb' } });
  t.mock.timers.tick(100);
  assert.equal(gOverlapEarly.isSettled(), true, 'once steer B starts and completes, guard settles');

  // Reversed RPC responses (both clientTurnId and early messageId): late RPC for older steer A must NOT overwrite activeRequestId of newer steer B.
  for (const mode of ['clientTurnId', 'earlyMessageId']) {
    const gRev = createTaskCompleteSettleGuard({ graceMs: 100 });
    t.after(() => gRev.dispose());
    const sa = gRev.beginSteer(mode === 'clientTurnId' ? { prompt: 'rev-A', clientTurnId: 'ct-rev-a' } : { prompt: 'rev-A' });
    const sb = gRev.beginSteer(mode === 'clientTurnId' ? { prompt: 'rev-B', clientTurnId: 'ct-rev-b' } : { prompt: 'rev-B' });
    gRev.observe({ type: 'user.message', data: mode === 'clientTurnId' ? { clientTurnId: 'ct-rev-a', content: 'rev-A' } : { messageId: 'msg-rev-a', content: 'rev-A' } });
    gRev.observe({ type: 'assistant.turn_start', data: {} });
    gRev.observe({ type: 'user.message', data: mode === 'clientTurnId' ? { clientTurnId: 'ct-rev-b', messageId: 'msg-rev-b', content: 'rev-B' } : { messageId: 'msg-rev-b', content: 'rev-B' } });
    // Newer steer B RPC resolves first, older steer A RPC resolves second (reversed order).
    gRev.markSteerDispatched(sb, 'msg-rev-b');
    gRev.markSteerDispatched(sa, 'msg-rev-a');
    // Stale autopilot_stopped for older steer A must NOT match activeRequestId (which must remain msg-rev-b).
    gRev.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete', requestId: 'msg-rev-a' } });
    t.mock.timers.tick(500);
    assert.equal(gRev.isSettled(), false, `${mode}: late RPC for older steer A must not overwrite activeRequestId`);
    gRev.observe({ type: 'assistant.turn_start', data: {} });
    gRev.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete', requestId: 'msg-rev-b' } });
    t.mock.timers.tick(100);
    assert.equal(gRev.isSettled(), true, `${mode}: newer steer B completion settles cleanly`);
  }

  // RPC returns messageId BEFORE user.message delivery, and user.message omits messageId -> must retain matched.messageId as activeRequestId.
  const gRpcBeforeDel = createTaskCompleteSettleGuard({ graceMs: 100 });
  t.after(() => gRpcBeforeDel.dispose());
  gRpcBeforeDel.observe({ type: 'user.message', data: { messageId: 'msg-old', content: 'initial' } });
  gRpcBeforeDel.observe({ type: 'assistant.turn_start', data: {} });
  const rbd = gRpcBeforeDel.beginSteer({ prompt: 'rpc-first', clientTurnId: 'ct-rbd' });
  gRpcBeforeDel.markSteerDispatched(rbd, 'msg-rbd-new');
  // Delivered via clientTurnId without messageId on the event.
  gRpcBeforeDel.observe({ type: 'user.message', data: { clientTurnId: 'ct-rbd', content: 'rpc-first' } });
  gRpcBeforeDel.observe({ type: 'assistant.turn_start', data: {} });
  // Stale autopilot_stopped for msg-old must still be rejected using matched.messageId ('msg-rbd-new').
  gRpcBeforeDel.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete', requestId: 'msg-old' } });
  t.mock.timers.tick(500);
  assert.equal(gRpcBeforeDel.isSettled(), false, 'must retain matched.messageId when user.message omits messageId');
  gRpcBeforeDel.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete', requestId: 'msg-rbd-new' } });
  t.mock.timers.tick(100);
  assert.equal(gRpcBeforeDel.isSettled(), true, 'matching msg-rbd-new autopilot_stopped settles cleanly');

  // Slow async background tasks.list() resolving inactive AFTER wake-up turn and session.idle must still re-arm and settle.
  let resolveLateBgCheck = null;
  const flLateBg = createFleetLifecycleTracker();
  const gLateBg = createTaskCompleteSettleGuard({
    graceMs: 100,
    canSettle: () => !flLateBg.needsDrain(),
    checkBackgroundTasksActive: () => new Promise((r) => { resolveLateBgCheck = r; }),
    onBackgroundTasksReconciled: (active, opts) => flLateBg.reconcileBackgroundTasks(active, opts),
  });
  t.after(() => gLateBg.dispose());
  for (const ev of [
    { type: 'session.background_tasks_changed', data: {} },
    { type: 'assistant.turn_start', data: {} },
    { type: 'session.task_complete', data: { summary: 'wake-up completed before tasks.list resolved' } },
    { type: 'assistant.turn_end', data: {} },
    { type: 'session.autopilot_stopped', data: { reason: 'task_complete' } },
    { type: 'session.idle', data: {} },
  ]) {
    flLateBg.observe(ev);
    gLateBg.observe(ev);
  }
  t.mock.timers.tick(500);
  assert.equal(gLateBg.isSettled(), false, 'still awaiting in-flight tasks.list()');
  resolveLateBgCheck(false);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(flLateBg.needsDrain(), false, 'late inactive reconciliation with observed wake/idle clears drain');
  t.mock.timers.tick(100);
  assert.equal(gLateBg.isSettled(), true, 'late inactive tasks.list() after wake-up and idle must re-arm and settle');

  // Rejected steer replays terminal events that arrived while the steer was undelivered.
  const gReplay = createTaskCompleteSettleGuard({ graceMs: 100 });
  t.after(() => gReplay.dispose());
  const failTok = gReplay.beginSteer({ prompt: 'will fail', clientTurnId: 'ct-fail' });
  gReplay.observe({ type: 'session.task_complete', data: { summary: 'finished during failed steer' } });
  gReplay.observe({ type: 'assistant.turn_end', data: {} });
  gReplay.observe({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
  t.mock.timers.tick(500);
  assert.equal(gReplay.isSettled(), false, 'must not settle while steer is in flight');
  gReplay.abortSteer(failTok);
  t.mock.timers.tick(100);
  assert.equal(gReplay.isSettled(), true, 'aborted steer must replay deferred terminal events and settle');

  // Ordering: terminal evidence arrives while a tool is still active -> final tool.execution_complete re-arms settlement.
  let toolBusy = true;
  const gTool = createTaskCompleteSettleGuard({ graceMs: 100, canSettle: () => !toolBusy });
  t.after(() => gTool.dispose());
  gTool.observe({ type: 'session.task_complete', data: { summary: 'waiting tool' } });
  gTool.observe({ type: 'assistant.turn_end', data: {} });
  t.mock.timers.tick(500);
  assert.equal(gTool.isSettled(), false);
  toolBusy = false;
  gTool.observe({ type: 'tool.execution_complete', data: { toolName: 'powershell', success: true } });
  t.mock.timers.tick(100);
  assert.equal(gTool.isSettled(), true, 'final tool completion must re-arm pending settlement');
  t.mock.timers.reset();

  // 2. Integration: background_tasks_changed + autopilot_stopped, delayed runner.steer() RPC with stale terminal event during RPC, and approval/question callbacks all prevent premature settle.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-settle-p1-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let turnIndex = 0;
  let steerReady = null;
  class EdgeCaseClient {
    async start() {}
    async stop() {}
    async forceStop() {}
    async ping() { return { ok: true }; }
    _make(sessionId, options) {
      let emit = null;
      let steerResolve = null;
      return {
        sessionId,
        on(fn) { emit = fn; return () => { if (emit === fn) emit = null; }; },
        async disconnect() {},
        async abort() {},
        async send(input) {
          // Stale terminal event from previous work arrives during delayed RPC -> must NOT re-arm!
          setTimeout(() => {
            emit?.({ type: 'session.task_complete', data: { summary: 'stale previous work' } });
            emit?.({ type: 'assistant.turn_end', data: {} });
            emit?.({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
          }, 10);
          await new Promise((r) => setTimeout(r, 90));
          emit?.({ type: 'user.message', data: { content: input.prompt, clientTurnId: input.clientTurnId } });
          emit?.({ type: 'assistant.message', data: { messageId: 'm-steered', content: 'steered reply' } });
          emit?.({ type: 'session.idle', data: {} });
          steerResolve?.();
        },
        async sendAndWait() {
          turnIndex += 1;
          if (turnIndex === 1) {
            // Fleet background_tasks_changed followed by autopilot_stopped with pendingCount()=0 must NOT settle early.
            emit?.({ type: 'session.background_tasks_changed', data: {} });
            emit?.({ type: 'assistant.message', data: { messageId: 'm-bg1', content: 'waiting bg' } });
            emit?.({ type: 'session.task_complete', data: { summary: 'waiting bg' } });
            emit?.({ type: 'assistant.turn_end', data: {} });
            emit?.({ type: 'session.autopilot_stopped', data: { reason: 'task_complete' } });
            await new Promise((r) => setTimeout(r, 90));
            emit?.({ type: 'assistant.message', data: { messageId: 'm-bg2', content: 'bg finished' } });
            emit?.({ type: 'session.idle', data: {} });
            return;
          }
          if (turnIndex === 2) {
            // runner.steer() called during grace window with delayed send() RPC (>40ms) and stale terminal event in-flight.
            await new Promise((resolve) => {
              steerResolve = resolve;
              emit?.({ type: 'assistant.message', data: { messageId: 'm-st1', content: 'before steer' } });
              emit?.({ type: 'session.task_complete', data: { summary: 'before steer' } });
              emit?.({ type: 'assistant.turn_end', data: {} });
              steerReady?.();
            });
            return;
          }
          // Turn 3: interactive approval & question callbacks fire during grace window and complete quickly -> must cancel old timer!
          emit?.({ type: 'assistant.message', data: { messageId: 'm-cb1', content: 'before cb' } });
          emit?.({ type: 'session.task_complete', data: { summary: 'before cb' } });
          emit?.({ type: 'assistant.turn_end', data: {} });
          await new Promise((r) => setTimeout(r, 15));
          await options.onPermissionRequest({ kind: 'shell', toolName: 'powershell' });
          await options.onUserInputRequest({ question: 'Continue?' });
          await new Promise((r) => setTimeout(r, 60));
          emit?.({ type: 'assistant.message', data: { messageId: 'm-cb2', content: 'after cb' } });
          emit?.({ type: 'session.idle', data: {} });
        },
      };
    }
    async createSession(opts) { return this._make('sdk-p1-1', opts); }
    async resumeSession(id, opts) { return this._make(id, opts); }
  }

  const runner = createCopilotRunner({
    copilotBin: 'copilot',
    engine: 'sdk',
    disableBuiltinMcps: true,
    sessionMapPath: path.join(root, 'map.json'),
    sdkLoader: async () => ({ CopilotClient: EdgeCaseClient }),
    idleTimeoutMs: 0,
    taskCompleteSettleGraceMs: 40,
    logger: { warn() {}, info() {} },
  });
  t.after(() => runner.stop());

  const base = {
    sessionId: 'hub-p1-edge',
    executionMode: 'hitl',
    workspaceDir: root,
    member: { memberId: 'owner', workspaceKey: 'owner', role: 'owner' },
    prompt: 'go',
    onDelta() {},
    onApproval: async () => 'allowed-once',
    onQuestion: async () => ({ answer: 'yes' }),
  };

  const r1 = await runner.runTurn(base);
  assert.match(r1.text, /bg finished/, 'needsDrain() must prevent premature settle before background wake-up');

  const readyP = new Promise((r) => { steerReady = r; });
  const r2Promise = runner.runTurn({ ...base, prompt: 't2' });
  await readyP;
  assert.equal(await runner.steer('hub-p1-edge', { prompt: 'delayed steer' }), true);
  const r2 = await r2Promise;
  assert.match(r2.text, /steered reply/, 'runner.steer() must synchronously cancel settle guard before delayed RPC');

  const r3 = await runner.runTurn({ ...base, prompt: 't3' });
  assert.match(r3.text, /after cb/, 'approval/question callbacks during grace must cancel armed settle timer');
});


