import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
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

test('SDK role model routing revalidates the target account catalog before sending a wake', async () => {
  for (const secondRead of ['revoked', 'account-changed', 'expired', 'incomplete']) {
    let queries = 0;
    let sends = 0;
    const pinned = 'fiction-a/quartz';
    const runner = createCopilotRunner({
      logger: { log() {}, warn() {}, error() {} },
      sdkLoader: async () => ({
        CopilotClient: class {
          async start() {}
          rpc = { models: { list: async () => {
            if (++queries === 1) return { models: [eligibleModel(pinned)] };
            if (secondRead === 'expired') throw new Error('target catalog unavailable');
            if (secondRead === 'incomplete') return {};
            if (secondRead === 'account-changed') return { models: [eligibleModel('fiction-b/spindle')] };
            return { models: [{ ...eligibleModel(pinned), policy: { state: 'disabled' } }] };
          } } };
          async createSession() {
            return { sessionId: 'target-runtime-1', on: () => () => {}, async sendAndWait() { sends += 1; } };
          }
        },
      }),
    });
    await assert.rejects(runner.runTurn({
      sessionId: `revoked-${secondRead}`, turnId: 'wake-1', prompt: 'Reconcile',
      roleModelIntent: 'strong', autoWakeModelRouting: true, model: pinned,
      strictModelObservation: true, member: { role: 'owner' }, executionMode: 'readonly',
    }), { code: 'ROLE_MODEL_UNAVAILABLE', zeroSideEffect: true });
    assert.equal(queries, 2);
    assert.equal(sends, 0);
  }
});

test('SDK role model routing refuses steer during model preflight and allows it after dispatch', { timeout: 5000 }, async () => {
  for (const revoked of [true, false]) {
    const revalidation = Promise.withResolvers();
    const catalog = Promise.withResolvers();
    const dispatched = Promise.withResolvers();
    const completed = Promise.withResolvers();
    const selected = eligibleModel('fiction-a/quartz');
    const sends = [];
    let queries = 0;
    const runner = createCopilotRunner({
      logger: { log() {}, warn() {}, error() {} },
      sdkLoader: async () => ({
        CopilotClient: class {
          async start() {}
          rpc = { models: { list: async () => {
            if (++queries === 1) return { models: [selected] };
            revalidation.resolve();
            return catalog.promise;
          } } };
          async createSession() {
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
    const sessionId = `steer-preflight-${revoked}`;
    const result = runner.runTurn({
      sessionId, turnId: 'wake-1', prompt: 'Reconcile', roleModelIntent: 'strong',
      member: { role: 'owner' }, executionMode: 'readonly',
    });
    const outcome = revoked ? assert.rejects(result, { code: 'ROLE_MODEL_UNAVAILABLE', zeroSideEffect: true }) : result;
    let earlySteer;
    try {
      await revalidation.promise;
      earlySteer = await runner.steer(sessionId, { prompt: 'Too early' });
      catalog.resolve({ models: revoked ? [] : [selected] });
      if (!revoked) {
        await dispatched.promise;
        assert.equal(await runner.steer(sessionId, { prompt: 'Follow up' }), true);
      }
    } finally {
      catalog.resolve({ models: [] });
      completed.resolve();
      await outcome;
    }
    assert.equal(earlySteer, false);
    assert.deepEqual(sends, revoked ? [] : ['Reconcile', 'Follow up']);
  }
});

test('role model routing parks qualified overrides rather than stripping the namespace in CLI mode', async () => {
  const runner = createCopilotRunner({ engine: 'cli', copilotBin: 'does-not-exist-for-routing-test' });
  await assert.rejects(runner.runTurn({
    sessionId: 'qualified-cli', turnId: 'qualified-cli-turn', prompt: 'Check',
    model: 'fiction-b/quartz', strictModelObservation: true,
    member: { role: 'owner' }, executionMode: 'autopilot',
  }), { code: 'ROLE_MODEL_UNAVAILABLE', failurePhase: 'model_pending', zeroSideEffect: true });
});

test('SDK role model routing reports only a primary model attested for its invocation', async () => {
  const choices = [];
  let catalogReads = 0;
  const runner = createCopilotRunner({
    defaultModel: 'configured-default',
    logger: { log() {}, warn() {}, error() {} },
    sdkLoader: async () => ({
      CopilotClient: class {
        async start() {}
        rpc = { models: { list: async () => {
          catalogReads += 1;
          return { models: [eligibleModel('fiction-a/quartz')] };
        } } };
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
    roleModelIntent: 'routine', strictModelObservation: true, reasoningEffort: 'high',
    member: { role: 'owner' }, executionMode: 'readonly',
  };
  const auto = await runner.runTurn({ ...ctx, sessionId: 'routing-auto', turnId: 'routing-1', prompt: 'attested' });
  const manual = await runner.runTurn({ ...ctx, sessionId: 'routing-manual', turnId: 'routing-2', prompt: 'unattested', model: 'fiction-b/quartz' });
  await assert.rejects(runner.runTurn({
    ...ctx, roleModelIntent: 'strong', reasoningEffort: 'max', sessionId: 'routing-strong', turnId: 'routing-3', prompt: 'no eligible model',
  }), { code: 'ROLE_MODEL_UNAVAILABLE' });
  assert.deepEqual(choices, ['fiction-a/quartz', 'fiction-b/quartz']);
  assert.equal(catalogReads, 3);
  assert.equal(auto.selectedModel, 'fiction-a/quartz');
  assert.equal(auto.requestedModel, undefined);
  assert.equal(auto.effectiveModel, 'actual-model');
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
    async runTurn({ hubTools = [], onDelta, onTool }) {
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
});
