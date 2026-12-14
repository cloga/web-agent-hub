import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createCopilotRunner } from '../src/runner.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { selectRoleModel } from '../../shared/policy.mjs';

const eligibleModel = (id) => ({
  id, policy: { state: 'enabled' }, billing: { multiplier: 0 },
  capabilities: { supports: { toolCalls: true, vision: true }, limits: { max_prompt_tokens: 8192 } },
  supportedReasoningEfforts: ['high', 'xhigh'],
});

test('role model routing is invariant to unrelated target catalogs, opaque renames and reordering past display caps', () => {
  for (const [prefix, winner] of [['fiction-a', 'quartz'], ['fiction-b', 'spindle']]) {
    const qualified = eligibleModel(`${prefix}/${winner}`);
    const models = [
      ...Array.from({ length: 60 }, (_, i) => ({ id: `${prefix}/decoy-${i}` })),
      { ...qualified, id: `other-${prefix}/${winner}`, policy: { state: 'disabled' } },
      qualified,
    ];
    const args = { intent: 'strong', tools: true, vision: true, minPromptTokens: 4096 };
    assert.equal(selectRoleModel({ ...args, reasoningEffort: 'xhigh', models }), qualified.id);
    assert.equal(selectRoleModel({ ...args, reasoningEffort: 'xhigh', models: [...models].reverse() }), qualified.id);
    assert.equal(selectRoleModel({ ...args, reasoningEffort: 'xhigh', models: models.slice(0, 50) }), '');
    assert.equal(selectRoleModel({ ...args, reasoningEffort: 'xhigh', models: [qualified], requestedModel: `other-${prefix}/${winner}` }), '');
    assert.equal(selectRoleModel({ ...args, reasoningEffort: 'max', models: [qualified] }), '');
    assert.equal(selectRoleModel({ ...args, reasoningEffort: 'high', models: [qualified] }), '');
    assert.equal(selectRoleModel({ ...args, reasoningEffort: 'xhigh', models: [{ ...qualified, billing: { multiplier: 1 } }] }), '');
    assert.equal(selectRoleModel({ ...args, reasoningEffort: 'xhigh', models: [qualified, eligibleModel(`${prefix}/new`)] }), '');
    const priced = { ...qualified, billing: { multiplier: 1 } };
    for (const choice of [{ requestedModel: qualified.id }, { defaultModel: qualified.id }]) {
      assert.equal(selectRoleModel({ ...args, ...choice, reasoningEffort: 'xhigh', models: [priced] }), '');
    }
    const newlyDiscovered = eligibleModel(`${prefix}/unseen`);
    assert.equal(selectRoleModel({
      ...args, reasoningEffort: 'xhigh', models: [priced, newlyDiscovered], defaultModel: priced.id,
    }), newlyDiscovered.id);
    assert.equal(selectRoleModel({
      ...args, reasoningEffort: 'xhigh', models: [newlyDiscovered, qualified], defaultModel: qualified.id,
    }), '');
  }
});

test('a global SDK model catalog cannot authorize a session-scoped turn', async () => {
  const pinned = 'fiction-a/quartz';
  let sends = 0;
  const runner = createCopilotRunner({
    logger: { log() {}, warn() {}, error() {} },
    sdkLoader: async () => ({
      RuntimeConnection: { forStdio: (opts) => opts },
      CopilotClient: class {
        async start() {}
        async getStatus() { return { version: '1.0.112', protocolVersion: 3 }; }
        rpc = { models: { list: async () => ({ models: [eligibleModel(pinned)] }) } };
        async createSession() {
          return { sessionId: 'target-runtime-1', on: () => () => {}, async sendAndWait() { sends += 1; } };
        }
      },
    }),
  });
  await assert.rejects(runner.runTurn({
    sessionId: 'stable-catalog-no-budget', turnId: 'wake-1', prompt: 'Reconcile',
    roleModelIntent: 'strong', autoWakeModelRouting: true, model: pinned,
    strictModelObservation: true, member: { role: 'owner' }, executionMode: 'readonly',
  }), { code: 'ROLE_MODEL_UNAVAILABLE', failurePhase: 'model_pending', zeroSideEffect: true });
  assert.equal(sends, 0);
});

function routingFixture(t, { mutate = () => {}, gated = false, runtimeVersion = '1.0.112' } = {}) {
  const account = { kind: 'activeAccount', account: { host: 'https://github.com', login: 'test-user', kind: 'github', accountId: 'account-a' } };
  const model = eligibleModel('quartz');
  model.provider = { id: 'fixture-provider' };
  model.capabilities.limits = { max_prompt_tokens: 64000, max_context_window_tokens: 65000, max_output_tokens: 1000 };
  const modelState = { modelId: model.id, providerId: model.provider.id, reasoningEffort: 'xhigh' };
  const state = {
    account, model, modelState, selected: [], sends: [], input: [], accountReads: 0,
    started: Promise.withResolvers(), complete: Promise.withResolvers(), responseOrigin: 'current-message',
    runtimeOptions: [], resumed: [], retainedContext: { totalTokens: 1000 },
  };
  const sdk = {
      RuntimeConnection: { forStdio(options) { state.runtimeOptions.push(options); return options; } },
      CopilotClient: class {
        async start() {}
        async getStatus() { return { version: runtimeVersion, protocolVersion: 3 }; }
        async getAuthStatus() { return { isAuthenticated: true, host: 'https://github.com', login: 'test-user' }; }
        async resumeSession(sessionId, opts) {
          state.resumed.push(sessionId);
          return this.createSession(opts);
        }
        async createSession(opts) {
          state.input.push(opts);
          let notify;
          const session = {
            sessionId: 'preflight-session',
            rpc: {
              accounts: { get: async (req) => {
                assert.deepEqual(req, { query: { kind: 'activeAccount' } });
                state.accountReads++;
                return state.account;
              } },
              metadata: { contextInfo: async () => ({ contextInfo: state.retainedContext }) },
              model: {
                list: async (req) => {
                  assert.deepEqual(req, { skipCache: true });
                  return { list: [state.model, ...(state.otherModels || [])] };
                },
                switchTo: async (req) => {
                  state.selected.push(req);
                  return { modelState: state.modelState };
                },
                getCurrent: async () => state.modelState,
              },
            },
            on(listener) { notify = listener; return () => {}; },
            async send({ prompt }) { state.sends.push(prompt); },
            async sendAndWait({ prompt, clientTurnId }) {
              state.sends.push(prompt);
              state.started.resolve();
              if (gated) await state.complete.promise;
              notify({ type: 'user.message', data: { clientTurnId, messageId: 'current-message' } });
              notify({ type: 'assistant.message', agentId: 'child', data: { model: 'quartz', providerId: 'other-provider', originatingMessageId: 'current-message' } });
              return { type: 'assistant.message', data: {
                model: 'quartz', providerId: state.model.provider.id, originatingMessageId: state.responseOrigin,
              } };
            },
          };
          mutate(state, session);
          return session;
        }
      },
  };
  const runner = createCopilotRunner({
    sessionMapPath: '',
    copilotBin: 'unverified-desktop-runtime',
    logger: { log() {}, warn() {}, error() {} },
    sdkLoader: async ({ rolePreflight }) => {
      assert.equal(rolePreflight, true);
      return sdk;
    },
  });
  t.after(() => runner.stop());
  const ctx = {
    sessionId: 'preflight-turn', turnId: 'logical-1', prompt: 'Reconcile',
    roleModelIntent: 'strong', model: 'fixture-provider/quartz',
    member: { role: 'owner' }, executionMode: 'readonly',
  };
  return { ctx, runner, state };
}

test('Plan A dispatches a qualified role model and reports soft, distinct execution evidence', async (t) => {
  const { ctx, runner, state } = routingFixture(t);
  const result = await runner.runTurn({ ...ctx, model: 'auto' });
  assert.deepEqual(state.sends, ['Reconcile']);
  assert.equal(state.runtimeOptions[0].path, undefined);
  assert.equal(state.runtimeOptions[0].args, undefined);
  assert.deepEqual(state.selected, [{ modelId: 'quartz', providerId: 'fixture-provider', reasoningEffort: 'xhigh', requireAvailable: true }]);
  assert.ok(state.accountReads >= 2);
  assert.ok(state.input[0].sessionLimits.maxAiCredits > 0);
  assert.equal(result.selectedModel, 'fixture-provider/quartz');
  assert.equal(result.effectiveModel, 'fixture-provider/quartz');
  assert.equal(result.modelConfirmed, true);
  assert.equal(result.modelPreflight.kind, 'soft');
  assert.equal(result.modelPreflight.referenceMultiplier, 0);
  assert.ok(result.modelPreflight.estimatedPromptTokens < result.modelPreflight.promptTokenLimit);
});

test('a different runtime parks before opening an SDK session', async (t) => {
  const { ctx, runner, state } = routingFixture(t, { runtimeVersion: '1.0.124-3' });
  await assert.rejects(runner.runTurn(ctx), { failurePhase: 'model_pending', zeroSideEffect: true });
  assert.deepEqual(state.input, []);
  assert.deepEqual(state.sends, []);
});

test('a resumed Plan A turn must account for its retained context before sending', async (t) => {
  const { ctx, runner, state } = routingFixture(t);
  const resumed = { ...ctx, externalSessionId: 'preflight-session' };
  state.retainedContext = null;
  await assert.rejects(runner.runTurn(resumed), { failurePhase: 'model_pending', zeroSideEffect: true });
  state.retainedContext = { totalTokens: 63000 };
  await assert.rejects(runner.runTurn(resumed), { failurePhase: 'model_pending', zeroSideEffect: true });
  assert.deepEqual(state.sends, []);
  state.retainedContext = { totalTokens: 1000 };
  await runner.runTurn(resumed);
  assert.deepEqual(state.resumed, Array(3).fill(resumed.externalSessionId));
  assert.deepEqual(state.sends, ['Reconcile']);
});

test('a tool-incapable model can only pass when the session disables tools', async (t) => {
  const { ctx, runner, state } = routingFixture(t, {
    mutate: (s) => { s.model.capabilities.supports.toolCalls = false; },
  });
  const result = await runner.runTurn({ ...ctx, executionMode: 'no_tools' });
  assert.deepEqual(state.input[0].availableTools, []);
  assert.deepEqual(state.sends, ['Reconcile']);
  assert.equal(result.selectedModel, ctx.model);
});

test('Plan A qualifies a unique bare catalog ID but does not confirm a response from another turn', async (t) => {
  const { ctx, runner } = routingFixture(t, { mutate: (state) => {
    state.model.provider.id = state.modelState.providerId = 'fixture:provider';
    state.responseOrigin = 'previous-message';
  } });
  const result = await runner.runTurn({ ...ctx, model: 'quartz' });
  assert.equal(result.selectedModel, 'fixture:provider/quartz');
  assert.equal(result.effectiveModel, undefined);
  assert.equal(result.modelConfirmed, false);
});

test('the materialized attachment contributes its actual size to the Plan A budget', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'copilot-attachment-preflight-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'fixture.txt');
  await writeFile(file, Buffer.alloc(64000));
  const { ctx, runner, state } = routingFixture(t);
  await assert.rejects(runner.runTurn({
    ...ctx, attachments: [{ localPath: file, filename: 'fixture.txt', size: 1 }],
  }), { failurePhase: 'model_pending', zeroSideEffect: true });
  assert.deepEqual(state.sends, []);
});

test('Plan A refuses missing or switched account, withdrawn or costly models, insufficient capacity or reasoning', async (t) => {
  const cases = [
    ['missing account', {}, (s) => { s.account = { kind: 'activeAccount' }; }],
    ['account mismatch', {}, (s) => { s.account.account.login = 'wrong-user'; }],
    ['account changes during refresh', {}, (s, session) => {
      const { list } = session.rpc.model;
      session.rpc.model.list = (request) => {
        s.account.account.accountId = 'account-b';
        return list(request);
      };
    }],
    ['provider lock mismatch', { model: 'other-provider/quartz' }],
    ['ambiguous bare lock', { model: 'quartz' }, (s) => {
      s.otherModels = [{ ...s.model, provider: { id: 'other-provider' } }];
    }],
    ['withdrawn', {}, (s) => { s.model.policy.state = 'disabled'; }],
    ['native tools unavailable', {}, (s) => { s.model.capabilities.supports.toolCalls = false; }],
    ['reference multiplier', {}, (s) => { s.model.billing.multiplier = 1; }],
    ['future prompt too large', { prompt: 'a'.repeat(65000) }],
    ['system context too large', { systemPrompt: 'x'.repeat(65000) }],
    ['missing attachment', { attachments: [{ localPath: 'no-such-preflight-file.txt' }] }],
    ['below hard floor', { reasoningEffort: 'high' }],
    ['applied effort mismatch', {}, (s) => { s.modelState.reasoningEffort = 'high'; }],
    ['old SDK runtime', {}, (_s, session) => { delete session.rpc.accounts; }],
  ];
  for (const [name, overrides, mutate] of cases) await t.test(name, async (subtest) => {
    const { ctx, runner, state } = routingFixture(subtest, { mutate });
    await assert.rejects(runner.runTurn({ ...ctx, ...overrides }), {
      code: 'ROLE_MODEL_UNAVAILABLE', failurePhase: 'model_pending', zeroSideEffect: true,
    });
    assert.deepEqual(state.sends, []);
  });
});

test('steering an admitted turn rechecks the exact model and account before sending', { timeout: 5000 }, async (t) => {
  const { ctx, runner, state } = routingFixture(t, { gated: true });
  const running = runner.runTurn(ctx);
  try {
    await Promise.race([state.started.promise, running]);
    assert.equal(await runner.steer(ctx.sessionId, { prompt: 'Allowed', turnId: ctx.turnId }), true);
    state.retainedContext = null;
    assert.equal(await runner.steer(ctx.sessionId, { prompt: 'Unknown context', turnId: ctx.turnId }), false);
    state.retainedContext = { totalTokens: 1000 };
    state.model.billing.multiplier = 1;
    assert.equal(await runner.steer(ctx.sessionId, { prompt: 'Price changed', turnId: ctx.turnId }), false);
    state.model.billing.multiplier = 0;
    state.account.account.accountId = 'account-b';
    assert.equal(await runner.steer(ctx.sessionId, { prompt: 'Wrong account', turnId: ctx.turnId }), false);
  } finally {
    state.complete.resolve();
    await running;
  }
  assert.deepEqual(state.sends, ['Reconcile', 'Allowed']);
});

test('SDK refuses steer before explicit turn admission and allows it once the prompt is sent', { timeout: 5000 }, async () => {
  const preparing = Promise.withResolvers();
  const admit = Promise.withResolvers();
  const dispatched = Promise.withResolvers();
  const completed = Promise.withResolvers();
  const sends = [];
  const runner = createCopilotRunner({
    logger: { log() {}, warn() {}, error() {} },
    sdkLoader: async () => ({
      CopilotClient: class {
        async start() {}
        async createSession() {
          preparing.resolve();
          await admit.promise;
          return {
            sessionId: 'steer-preflight-runtime',
            async send({ prompt }) { sends.push(prompt); },
            async sendAndWait({ prompt }) {
              sends.push(prompt);
              dispatched.resolve();
              await completed.promise;
            },
          };
        }
      },
    }),
  });
  const sessionId = 'steer-preflight-manual';
  const result = runner.runTurn({
    sessionId, turnId: 'manual-1', prompt: 'Reconcile', model: 'fiction-a/quartz',
    strictModelObservation: true, member: { role: 'owner' }, executionMode: 'readonly',
  });
  try {
    await preparing.promise;
    assert.equal(await runner.steer(sessionId, { prompt: 'Too early' }), false);
    admit.resolve();
    await dispatched.promise;
    assert.equal(await runner.steer(sessionId, { prompt: 'Follow up' }), true);
  } finally {
    admit.resolve();
    completed.resolve();
    await result;
  }
  assert.deepEqual(sends, ['Reconcile', 'Follow up']);
});

test('role model routing parks qualified overrides rather than stripping the namespace in CLI mode', async () => {
  const runner = createCopilotRunner({ engine: 'cli', copilotBin: 'does-not-exist-for-routing-test' });
  await assert.rejects(runner.runTurn({
    sessionId: 'qualified-cli', turnId: 'qualified-cli-turn', prompt: 'Check',
    model: 'fiction-b/quartz', strictModelObservation: true,
    member: { role: 'owner' }, executionMode: 'autopilot',
  }), { code: 'ROLE_MODEL_UNAVAILABLE', failurePhase: 'model_pending', zeroSideEffect: true });
});

test('SDK strict model reporting only attributes the current primary invocation', async () => {
  const choices = [];
  const runner = createCopilotRunner({
    defaultModel: 'configured-default',
    logger: { log() {}, warn() {}, error() {} },
    sdkLoader: async () => ({
      CopilotClient: class {
        async start() {}
        async createSession(opts) {
          choices.push(opts.model);
          let notify;
          return {
            sessionId: `role-model-${choices.length}`,
            on(listener) {
              notify = listener;
              listener({ type: 'assistant.usage', data: { model: 'historical-model' } });
              return () => {};
            },
            async sendAndWait({ prompt, clientTurnId }) {
              notify({ type: 'session.model_change', data: { newModel: opts.model } });
              notify({ type: 'assistant.usage', agentId: 'delegated-agent', data: { model: 'agent-model' } });
              notify({ type: 'user.message', data: { clientTurnId, messageId: 'current-message', content: prompt } });
              notify({ type: 'assistant.usage', data: { model: 'other-model', interactionType: 'conversation-agent' } });
              const response = {
                type: 'assistant.message',
                data: {
                  content: 'Done', messageId: 'response', model: 'actual-model',
                  originatingMessageId: prompt === 'attested' ? 'current-message' : 'different-message',
                },
              };
              notify(response);
              return response;
            },
          };
        }
      },
    }),
  });
  const ctx = {
    strictModelObservation: true, reasoningEffort: 'high',
    member: { role: 'owner' }, executionMode: 'readonly',
  };
  const attested = await runner.runTurn({ ...ctx, sessionId: 'routing-attested', turnId: 'routing-1', prompt: 'attested', model: 'fiction-a/quartz' });
  const manual = await runner.runTurn({ ...ctx, sessionId: 'routing-manual', turnId: 'routing-2', prompt: 'unattested', model: 'fiction-b/quartz' });
  assert.deepEqual(choices, ['fiction-a/quartz', 'fiction-b/quartz']);
  assert.equal(attested.effectiveModel, 'actual-model');
  assert.equal(manual.effectiveModel, undefined);
  assert.equal(manual.modelConfirmed, false);
});

test('runner (SDK): telemetry records ttftMs, toolCalls/Failures, and effortFallback on unsupported reasoningEffort', async () => {
  let attempt = 0;
  const fakeSdk = {
    CopilotClient: class FakeClient {
      async start() {}
      async stop() {}
      async createSession(opts) {
        attempt += 1;
        if (attempt === 1 && opts.reasoningEffort === 'xhigh') {
          throw new Error('Model does not support reasoningEffort');
        }
        let listener = null;
        return {
          sessionId: 'sdk-tel-1',
          on(fn) { listener = fn; return () => {}; },
          async sendAndWait() {
            if (listener) {
              listener({ type: 'tool.execution_start', data: { callId: 'c1', toolName: 'view' } });
              listener({ type: 'tool.execution_complete', data: { callId: 'c1', toolName: 'view', success: false } });
              listener({ type: 'assistant.message_delta', data: { deltaContent: 'Hello' } });
              listener({ type: 'assistant.message', data: { content: 'Hello world' } });
            }
          },
        };
      }
    },
  };

  const runner = createCopilotRunner({
    sdkLoader: async () => fakeSdk,
    logger: { log() {}, warn() {}, error() {} },
  });

  const deltas = [];
  const res = await runner.runTurn({
    sessionId: 'sess-tel-1',
    turnId: 'turn-tel-1',
    prompt: 'test',
    reasoningEffort: 'xhigh',
    executionMode: 'readonly',
    member: { memberId: 'owner-1', role: 'owner' },
    onDelta: (c) => deltas.push(c),
    onTool: () => {},
  });

  assert.ok(deltas.join('').includes('Hello'));
  assert.ok(res.telemetry, 'runner should return telemetry snapshot');
  assert.equal(typeof res.telemetry.ttftMs, 'number');
  assert.ok(res.telemetry.ttftMs >= 0);
  assert.equal(typeof res.telemetry.durationMs, 'number');
  assert.equal(res.telemetry.toolCalls, 1);
  assert.equal(res.telemetry.toolFailures, 1);
  assert.equal(res.telemetry.requestedEffort, 'xhigh');
  assert.equal(res.telemetry.effectiveEffort, 'auto');
  assert.equal(res.telemetry.effortFallback, true);
});

test('bridge: forwards dispatch_task reasoningEffort, tracks delegatedMaxEffort, and attaches privacy-free turnTelemetry to messages and turn.done', async () => {
  const persisted = [];
  const published = [];
  let dispatchedWorkOrderBody = null;
  const modelPreflight = {
    kind: 'soft', estimatedPromptTokens: 11000, promptTokenLimit: 16000,
    referenceMultiplier: 0, maxAiCredits: 1, reasoningEffort: 'high',
  };

  const fakeFetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (String(url).includes('/api/super-master/ask')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, pending: false, run: { runId: 'r1', reasoningEffort: 'medium', status: 'completed', results: [] } }),
      };
    }
    if (String(url).includes('/work-orders')) {
      dispatchedWorkOrderBody = body;
      return {
        ok: true,
        status: 201,
        json: async () => ({ workOrder: { workOrderId: 'wo-1', reasoningEffort: 'xhigh', status: 'running' } }),
      };
    }
    if (String(url).includes('/messages')) {
      persisted.push(body);
      return { ok: true, status: 201, json: async () => ({ message: { messageId: 'm-1' } }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const runner = {
    async runTurn({ hubTools = [], onDelta, onTool, model, roleModelIntent, strictModelObservation }) {
      assert.equal(model, 'auto');
      assert.equal(roleModelIntent, 'routine');
      assert.equal(strictModelObservation, true);
      const askTool = hubTools.find((t) => t.name === 'ask_agents');
      const dispatchTool = hubTools.find((t) => t.name === 'dispatch_task');
      assert.ok(dispatchTool.parameters.properties.reasoningEffort, 'dispatch_task schema should expose reasoningEffort');
      onTool('Calling ask_agents', { id: 'ask-1', phase: 'start', name: 'ask_agents' });
      await askTool.execute({ targets: ['h2'], question: '分析日志' });
      onTool('Calling dispatch_task', { id: 'dispatch-1', phase: 'start', name: 'dispatch_task' });
      await dispatchTool.execute({
        targetHostId: 'h2',
        prompt: '修复 ACL 漏洞',
        reasoningEffort: 'high',
        acceptanceCriteria: ['单测通过'],
      });
      onDelta('已完成派单。');
      return {
        text: '已完成派单。',
        selectedModel: 'fixture-provider/quartz',
        effectiveModel: 'fixture-provider/spindle',
        modelConfirmed: true,
        modelPreflight,
        telemetry: {
          ttftMs: 420,
          durationMs: 1500,
          toolCalls: 99,
          toolFailures: 0,
          requestedEffort: 'high',
          effectiveEffort: 'high',
          effortFallback: false,
        },
      };
    },
  };

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'h1',
    hostToken: 'tok-test',
    workspacesMap: { owner: os.tmpdir() },
    runner,
    fetchImpl: fakeFetch,
    logger: { log() {}, warn() {}, error() {} },
  });
  bridge.publishToSession = (sessionId, type, turnId, payload) => {
    published.push({ sessionId, type, turnId, payload });
  };

  await bridge._runTurn({
    sessionId: 'sm-1',
    turnId: 't-1',
    payload: {
      prompt: 'SECRET_USER_PROMPT',
      isSuperMaster: true,
      roleModelIntent: 'routine',
      model: 'auto',
      localEditPolicy: 'orchestrate_only',
      reasoningEffort: 'high',
      sourceMessageId: 'u-1',
      member: { memberId: 'm1', role: 'owner', workspaceKey: 'owner' },
    },
  });

  assert.equal(dispatchedWorkOrderBody.reasoningEffort, 'high');
  assert.equal(persisted.length, 1);
  const msgTel = persisted[0].turnTelemetry;
  assert.ok(msgTel, 'POST /messages must include turnTelemetry');
  assert.equal(msgTel.ttftMs, 420);
  assert.equal(msgTel.durationMs, 1500);
  assert.equal(msgTel.toolCalls, 2);
  assert.equal(msgTel.toolFailures, 0);
  assert.equal(msgTel.requestedEffort, 'high');
  assert.equal(msgTel.effectiveEffort, 'high');
  assert.equal(msgTel.effortFallback, false);
  assert.equal(msgTel.delegatedMaxEffort, 'xhigh');
  assert.equal(JSON.stringify(msgTel).includes('SECRET_'), false);

  const doneEvt = published.find((e) => e.type === 'turn.done');
  assert.ok(doneEvt?.payload?.turnTelemetry, 'turn.done must include turnTelemetry');
  assert.equal(doneEvt.payload.totalCount, persisted[0].toolCallCount);
  assert.equal(doneEvt.payload.turnTelemetry.delegatedMaxEffort, 'xhigh');
  for (const receipt of [persisted[0], doneEvt.payload]) {
    assert.equal(receipt.requestedModel, 'auto');
    assert.equal(receipt.selectedModel, 'fixture-provider/quartz');
    assert.equal(receipt.effectiveModel, 'fixture-provider/spindle');
    assert.deepEqual(receipt.modelPreflight, modelPreflight);
  }
});
