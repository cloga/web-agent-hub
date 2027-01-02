import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCopilotRunner } from '../src/runner.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';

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
              listener({ type: 'session.usage_info', data: { currentTokens: 25, tokenLimit: 100 } });
              listener({ type: 'session.usage_info', agentId: 'other', data: { currentTokens: 90, tokenLimit: 100 } });
              listener({ type: 'assistant.usage', data: { inputTokens: 12, outputTokens: 0, cost: 999 } });
              listener({ type: 'assistant.usage', checkpoint: true, data: { inputTokens: 900 } });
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
  assert.equal(res.telemetry.configuredEffort, undefined);
  assert.equal(res.responseEvidence, undefined);
  assert.equal(res.telemetry.effortFallback, true);
  assert.deepEqual(res.copilotUsage, { currentTokens: 25, tokenLimit: 100, inputTokens: 12, outputTokens: 0 });
});

test('runner (SDK): only a producing model on the retained primary response is evidence', async () => {
  const sessionModel = { type: 'session.model_change', data: { newModel: 'configured-model' } };
  const response = (content, model, fields = {}) => ({ type: 'assistant.message', data: { content, model, ...fields } });
  let events = [];
  let requestedEffort;
  const runner = createCopilotRunner({
    sdkLoader: async () => ({ CopilotClient: class {
      async start() {}
      async stop() {}
      async createSession(opts) {
        assert.equal(opts.reasoningEffort, requestedEffort);
        let listener;
        return {
          on(fn) {
            listener = fn;
            listener({ type: 'session.model_change', data: { newModel: 'previous-turn-model' } });
            return () => {};
          },
          async sendAndWait() { for (const event of events) listener(event); },
        };
      }
    } }),
    logger: { log() {}, warn() {}, error() {} },
  });
  const cases = [
    { events: [sessionModel, response('Answer', undefined)], configuredModel: 'configured-model' },
    { events: [sessionModel, response('Answer', undefined)], configuredModel: 'configured-model', effort: 'max' },
    { events: [sessionModel, response('Answer', 'response-model'), sessionModel], configuredModel: 'configured-model', model: 'response-model' },
    { events: [{ type: 'session.start', data: { selectedModel: 'requested-model' } },
      { ...sessionModel, checkpoint: true }, { ...sessionModel, agentId: 'delegated' }, response('Answer', undefined)] },
    { events: [sessionModel, { type: 'session.model_change', data: { newModel: 'auto' } }, response('Answer', undefined)] },
    { events: [{ ...response('Delegated', 'subagent-model'), agentId: 'delegated' }, response('Answer', undefined)],
      model: undefined, text: 'Answer' },
    { events: [response('First', 'first-model'), response('Second', 'second-model')], model: undefined },
    { events: [response('First', 'response-model'), response('Second', 'response-model')], model: 'response-model' },
    { events: [
      response('Working...', 'work-model', { toolRequests: [{ name: 'view' }] }),
      { type: 'tool.execution_start', data: { toolName: 'view' } },
      response('', 'gemini-4-neon', { toolRequests: [{ name: 'task_complete' }] }),
      { type: 'tool.execution_start', data: { toolName: 'task_complete', arguments: { summary: 'Done via task_complete' } } },
    ], model: 'gemini-4-neon', text: 'Done via task_complete' },
    { events: [
      response('Part 1', 'model-a'),
      response('', 'model-b', { toolRequests: [{ name: 'task_complete' }] }),
      { type: 'tool.execution_start', data: { toolName: 'task_complete', arguments: { summary: 'Part 2' } } },
    ], model: undefined },
    { events: [response('Thinking aloud', 'discarded-model'), { type: 'tool.execution_start', data: { toolName: 'view' } },
      response('Answer', undefined)], model: undefined },
  ];
  for (const [index, fixture] of cases.entries()) {
    events = fixture.events;
    requestedEffort = fixture.effort ?? 'high';
    const result = await runner.runTurn({
      sessionId: `provenance-${index}`, turnId: `turn-${index}`, prompt: 'Check',
      model: 'requested-model', reasoningEffort: requestedEffort, executionMode: 'readonly',
      member: { memberId: 'owner-1', role: 'owner' }, onDelta() {}, onTool() {},
    });
    assert.equal(result.telemetry.requestedEffort, requestedEffort);
    assert.equal(result.telemetry.configuredEffort, requestedEffort);
    assert.equal(result.telemetry.effectiveEffort, undefined);
    assert.equal(result.configuredModel, fixture.configuredModel);
    if (fixture.text) assert.equal(result.text, fixture.text);
    assert.deepEqual(result.responseEvidence, fixture.model
      ? { source: 'primary-assistant-response', model: fixture.model } : undefined);
  }
});

test('bridge: forwards dispatch_task reasoningEffort, tracks delegatedMaxEffort, and attaches privacy-free turnTelemetry to messages and turn.done', async (t) => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-reasoning-tel-'));
  t.after(() => fs.rmSync(wsDir, { recursive: true, force: true }));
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
      return { ok: true, status: 201, json: async () => ({
        message: { messageId: 'm-1', role: 'assistant', turnId: body.turnId,
          reasoningMeta: { replyNodeAlias: 'Registered node', requestedEffort: 'high', durationMs: 1500 } },
      }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const runner = {
    async runTurn({ hubTools = [], onDelta, onTool }) {
      const askTool = hubTools.find((t) => t.name === 'ask_agents');
      const dispatchTool = hubTools.find((t) => t.name === 'dispatch_task');
      assert.ok(dispatchTool.parameters.properties.reasoningEffort, 'dispatch_task schema should expose reasoningEffort');
      assert.deepEqual(dispatchTool.parameters.properties.requiredToolchains.items.enum, ['az', 'playwright']);
      onTool('Calling ask_agents', { id: 'ask-1', phase: 'start', name: 'ask_agents', at: 1000 });
      await askTool.execute({ targets: ['h2'], question: '分析日志' });
      onTool('Ask done', { id: 'ask-1', phase: 'finish', success: false, errorKind: 'not_found', at: 1050, result: 'SECRET_OUTPUT' });
      onTool('Calling dispatch_task', { id: 'dispatch-1', phase: 'start', name: 'dispatch_task' });
      await dispatchTool.execute({
        candidateHostIds: ['h2', 'h3'],
        projectRepo: 'example/project',
        requiredToolchains: ['playwright'],
        prompt: '修复 ACL 漏洞',
        reasoningEffort: 'high',
        acceptanceCriteria: ['单测通过'],
      });
      onDelta('已完成派单。');
      return {
        text: '已完成派单。',
        configuredModel: 'sdk-session-model',
        telemetry: {
          ttftMs: 420,
          durationMs: 1500,
          toolCalls: 99,
          toolFailures: 0,
          requestedEffort: 'high',
          effectiveEffort: 'high',
          effortFallback: false,
          requestedAgentMode: 'autopilot',
          effectiveAgentMode: 'autopilot',
        },
      };
    },
  };

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'h1',
    hostToken: 'tok-test',
    workspacesMap: { owner: wsDir },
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
  assert.deepEqual(dispatchedWorkOrderBody.requiredToolchains, ['playwright']);
  assert.equal(persisted.length, 1);
  const msgTel = persisted[0].turnTelemetry;
  assert.ok(msgTel, 'POST /messages must include turnTelemetry');
  assert.equal(msgTel.ttftMs, 420);
  assert.equal(msgTel.durationMs, 1500);
  assert.equal(msgTel.toolCalls, 2);
  assert.equal(msgTel.toolFailures, 1);
  assert.equal(msgTel.actionableToolFailures, 0);
  assert.deepEqual(msgTel.failureKinds, { not_found: 1 });
  assert.deepEqual(msgTel.toolBreakdown, [
    { tool: 'ask_agents', calls: 1, failures: { not_found: 1 }, latency: { buckets: [1], totalMs: 50, maxMs: 50 } },
  ]);
  assert.equal(msgTel.requestedEffort, 'high');
  assert.equal(msgTel.configuredModel, 'sdk-session-model');
  assert.equal(msgTel.effectiveEffort, undefined);
  assert.equal(msgTel.responseEvidence, undefined);
  assert.equal(msgTel.effortFallback, false);
  assert.equal(msgTel.requestedAgentMode, 'autopilot');
  assert.equal(msgTel.effectiveAgentMode, 'autopilot');
  assert.equal(msgTel.delegatedMaxEffort, 'xhigh');
  assert.equal(JSON.stringify(msgTel).includes('SECRET_'), false);

  const doneEvt = published.find((e) => e.type === 'turn.done');
  assert.ok(doneEvt?.payload?.turnTelemetry, 'turn.done must include turnTelemetry');
  assert.equal(doneEvt.payload.totalCount, persisted[0].toolCallCount);
  assert.equal(doneEvt.payload.turnTelemetry.delegatedMaxEffort, 'xhigh');
  assert.deepEqual(doneEvt.payload.reasoningMeta,
    { replyNodeAlias: 'Registered node', requestedEffort: 'high', durationMs: 1500 });
  assert.equal(persisted[0].toolEvents, undefined, 'visible/super-master completions retain their prior contract');

  runner.runTurn = async ({ onTool }) => {
    onTool('Reading', { id: 'opaque-id', phase: 'start', name: 'read', at: 1000, args: 'PRIVATE_INPUT' });
    onTool('Read done', { id: 'opaque-id', phase: 'finish', name: 'read', at: 1030, success: true, result: 'PRIVATE_OUTPUT' });
    return { text: '' };
  };
  await bridge._runTurn({ sessionId: 'direct', turnId: 't-empty', payload: {
    prompt: 'Check', member: { memberId: 'm1', role: 'owner', workspaceKey: 'owner' },
  } });
  assert.equal(persisted[1].content, '');
  assert.equal(persisted[1].toolCallCount, 1);
  assert.equal(persisted[1].toolEvents.length, 1);
  assert.equal(published.find((e) => e.type === 'turn.done' && e.turnId === 't-empty').payload.length, 0);
});

test('runner (SDK): forwards contextTier on createSession, falls back cleanly on unsupported contextTier, and switches warm sessions in-place', async () => {
  const createCalls = [];
  const resumeCalls = [];
  const setModelCalls = [];
  let rejectContextTier = true;
  let failSetModel = false;
  const fakeSdk = {
    CopilotClient: class FakeClient {
      async start() {}
      async stop() {}
      async ping() {}
      _makeSession(sessionId) {
        let listener = null;
        return {
          sessionId,
          on(fn) { listener = fn; return () => {}; },
          async setModel(modelId, options) {
            setModelCalls.push({ modelId, options: options ? { ...options } : undefined });
            if (failSetModel) throw new Error('setModel temporarily unavailable');
          },
          async sendAndWait() {
            listener?.({ type: 'assistant.message', data: { content: 'ok' } });
          },
          async disconnect() {},
        };
      }
      async createSession(opts) {
        createCalls.push({ ...opts });
        if (rejectContextTier && opts.contextTier === 'long_context') {
          throw new Error('Model does not support contextTier=long_context');
        }
        return this._makeSession('sdk-ctx-1');
      }
      async resumeSession(sid, opts) {
        resumeCalls.push({ sid, opts: { ...opts } });
        return this._makeSession(sid);
      }
    },
  };

  const runner = createCopilotRunner({
    sdkLoader: async () => fakeSdk,
    logger: { log() {}, warn() {}, error() {} },
  });

  const sid = `sess-ctx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // 1. Cold session rejects contextTier -> retries without contextTier while keeping reasoningEffort
  const res1 = await runner.runTurn({
    sessionId: sid,
    turnId: 'turn-ctx-1',
    prompt: 'first',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    contextTier: 'long_context',
    executionMode: 'readonly',
    member: { memberId: 'owner-1', role: 'owner' },
    onDelta: () => {},
    onTool: () => {},
  });
  assert.equal(createCalls.length, 2);
  assert.equal(createCalls[0].contextTier, 'long_context');
  assert.equal(createCalls[0].reasoningEffort, 'high');
  assert.equal(createCalls[1].contextTier, undefined);
  assert.equal(createCalls[1].reasoningEffort, 'high');
  assert.equal(res1.telemetry.requestedContextTier, 'long_context');
  assert.equal(res1.telemetry.contextTierFallback, true);
  assert.equal(res1.telemetry.effortFallback, false);

  // 2. Subsequent standard-200k turn after fallen-back long_context skips redundant setModel and never leaks contextTierFallback
  rejectContextTier = false;
  const res2 = await runner.runTurn({
    sessionId: sid,
    turnId: 'turn-ctx-2',
    prompt: 'second',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    contextTier: '',
    executionMode: 'readonly',
    member: { memberId: 'owner-1', role: 'owner' },
    onDelta: () => {},
    onTool: () => {},
  });
  assert.equal(setModelCalls.length, 0);
  assert.equal(res2.telemetry.contextTierFallback, undefined);
  assert.equal(res2.telemetry.requestedContextTier, undefined);

  // 3. Warm session switch to long_context passes contextTier in-place via setModel
  await runner.runTurn({
    sessionId: sid,
    turnId: 'turn-ctx-3',
    prompt: 'third',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    contextTier: 'long_context',
    executionMode: 'readonly',
    member: { memberId: 'owner-1', role: 'owner' },
    onDelta: () => {},
    onTool: () => {},
  });
  assert.equal(setModelCalls.length, 1);
  assert.deepEqual(setModelCalls[0], {
    modelId: 'gemini-4-neon',
    options: { reasoningEffort: 'high', contextTier: 'long_context' },
  });

  // 4. Warm downgrade from active long_context back to default passes contextTier='default' via setModel
  const res4 = await runner.runTurn({
    sessionId: sid,
    turnId: 'turn-ctx-4',
    prompt: 'fourth',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    contextTier: '',
    executionMode: 'readonly',
    member: { memberId: 'owner-1', role: 'owner' },
    onDelta: () => {},
    onTool: () => {},
  });
  assert.equal(setModelCalls.length, 2);
  assert.deepEqual(setModelCalls[1], {
    modelId: 'gemini-4-neon',
    options: { reasoningEffort: 'high', contextTier: 'default' },
  });
  assert.equal(res4.telemetry.contextTierFallback, undefined);

  // 5. Warm downgrade from long_context back to default when setModel fails falls back to resumeSession WITH contextTier='default'
  await runner.runTurn({
    sessionId: sid,
    turnId: 'turn-ctx-5',
    prompt: 'fifth',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    contextTier: 'long_context',
    executionMode: 'readonly',
    member: { memberId: 'owner-1', role: 'owner' },
    onDelta: () => {},
    onTool: () => {},
  });
  failSetModel = true;
  await runner.runTurn({
    sessionId: sid,
    turnId: 'turn-ctx-6',
    prompt: 'sixth',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    contextTier: '',
    executionMode: 'readonly',
    member: { memberId: 'owner-1', role: 'owner' },
    onDelta: () => {},
    onTool: () => {},
  });
  assert.equal(resumeCalls.length, 1);
  assert.equal(resumeCalls[0].opts.contextTier, 'default');

  // 6. resumeSession rejects contextTier then fails with expired session -> falls back to createSession without contextTier (no ReferenceError)
  const expiredSid = `sess-ctx-exp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const expCreateCalls = [];
  let expResumeCount = 0;
  const expSdk = {
    CopilotClient: class ExpClient {
      async start() {}
      async stop() {}
      async ping() {}
      _makeSession(id) {
        let listener = null;
        return {
          sessionId: id,
          on(fn) { listener = fn; return () => {}; },
          async setModel() { throw new Error('force resume'); },
          async sendAndWait() { listener?.({ type: 'assistant.message', data: { content: 'ok' } }); },
          async disconnect() {},
        };
      }
      async createSession(opts) {
        expCreateCalls.push({ ...opts });
        return this._makeSession(`sdk-exp-${expCreateCalls.length}`);
      }
      async resumeSession(_sid, opts) {
        expResumeCount += 1;
        if (opts.contextTier === 'long_context') throw new Error('Model does not support contextTier=long_context');
        throw new Error('session expired on server');
      }
    },
  };
  const expRunner = createCopilotRunner({
    sdkLoader: async () => expSdk,
    logger: { log() {}, warn() {}, error() {} },
  });
  await expRunner.runTurn({
    sessionId: expiredSid, turnId: 't-exp-1', prompt: 'seed', model: 'gemini-4-neon',
    executionMode: 'readonly', member: { memberId: 'owner-1', role: 'owner' },
    onDelta: () => {}, onTool: () => {},
  });
  const expRes = await expRunner.runTurn({
    sessionId: expiredSid, turnId: 't-exp-2', prompt: 'recover', model: 'gemini-4-neon',
    contextTier: 'long_context', executionMode: 'readonly', member: { memberId: 'owner-1', role: 'owner' },
    onDelta: () => {}, onTool: () => {},
  });
  assert.equal(expResumeCount, 2);
  assert.equal(expCreateCalls.length, 2);
  assert.equal(expCreateCalls[1].contextTier, undefined);
  assert.equal(expRes.telemetry.contextTierFallback, true);
});

test('bridge: extracts valid contextTier and disableSkills in turn options and drops invalid values', async () => {
  const { extractBridgeTurnOptions } = await import('../../shared/bridge/relay.mjs');
  assert.deepEqual(extractBridgeTurnOptions({ contextTier: 'long_context' }), { contextTier: 'long_context' });
  assert.deepEqual(extractBridgeTurnOptions({ contextTier: 'DEFAULT' }), { contextTier: 'default' });
  assert.deepEqual(extractBridgeTurnOptions({ contextTier: '10M' }), {});
  assert.deepEqual(extractBridgeTurnOptions({ disableSkills: true }), { disableSkills: true });
  assert.deepEqual(extractBridgeTurnOptions({ disableSkills: false }), {});
  assert.deepEqual(extractBridgeTurnOptions({ disableSkills: 'true' }), {});
});

test('runner (SDK): auto-downgrades unsupported reasoningEffort emitted via session.error during sendAndWait without failing the turn', async () => {
  const effortSwitches = [];
  let sendCount = 0;
  let currentEffort = '';
  const fakeSdk = {
    CopilotClient: class FakeClient {
      async start() {}
      async stop() {}
      async ping() {}
      async createSession(opts) {
        currentEffort = opts.reasoningEffort || '';
        let listener = null;
        return {
          sessionId: 'sdk-send-fallback-1',
          on(fn) { listener = fn; return () => {}; },
          rpc: {
            model: {
              async setReasoningEffort({ reasoningEffort }) {
                effortSwitches.push(reasoningEffort);
                currentEffort = reasoningEffort;
              },
            },
          },
          async sendAndWait() {
            sendCount += 1;
            if (currentEffort === 'xhigh') {
              listener?.({
                type: 'session.error',
                data: { message: "Execution failed: Reasoning effort 'xhigh' is not supported for model 'gemini-4-neon'." },
              });
              return;
            }
            listener?.({ type: 'assistant.message_delta', data: { deltaContent: '降级后完成' } });
            listener?.({ type: 'assistant.message', data: { content: '降级后完成' } });
          },
          async disconnect() {},
        };
      }
    },
  };

  const runner = createCopilotRunner({
    sdkLoader: async () => fakeSdk,
    logger: { log() {}, warn() {}, error() {} },
  });
  const sid = `sess-send-fb-${Date.now()}`;
  const res = await runner.runTurn({
    sessionId: sid,
    turnId: 'turn-send-fb-1',
    prompt: 'check',
    model: 'gemini-4-neon',
    reasoningEffort: 'xhigh',
    executionMode: 'readonly',
    member: { memberId: 'owner-1', role: 'owner' },
    onDelta: () => {},
    onTool: () => {},
  });

  assert.equal(res.text, '降级后完成');
  assert.equal(sendCount, 2);
  assert.deepEqual(effortSwitches, ['high']);
  assert.equal(res.telemetry.requestedEffort, 'xhigh');
  assert.equal(res.telemetry.configuredEffort, 'high');
  assert.equal(res.telemetry.effortFallback, true);

  // Turn 2 on the same warm session with the same requested xhigh must reuse 'high' without re-trying xhigh.
  const res2 = await runner.runTurn({
    sessionId: sid,
    turnId: 'turn-send-fb-2',
    prompt: 'follow-up',
    model: 'gemini-4-neon',
    reasoningEffort: 'xhigh',
    executionMode: 'readonly',
    member: { memberId: 'owner-1', role: 'owner' },
    onDelta: () => {},
    onTool: () => {},
  });
  assert.equal(res2.text, '降级后完成');
  assert.equal(sendCount, 3, 'warm session reuse must not re-trigger xhigh error on turn 2');
  assert.deepEqual(effortSwitches, ['high']);
  assert.equal(res2.telemetry.configuredEffort, 'high');
  assert.equal(res2.telemetry.effortFallback, true);
});

test('runner (SDK): never retries reasoningEffort downgrade after partial output or tool side effects', async () => {
  let sendCount = 0;
  const fakeSdk = {
    CopilotClient: class FakeClient {
      async start() {}
      async stop() {}
      async ping() {}
      async createSession() {
        let listener = null;
        return {
          sessionId: 'sdk-send-nofb-1',
          on(fn) { listener = fn; return () => {}; },
          rpc: { model: { async setReasoningEffort() {} } },
          async sendAndWait() {
            sendCount += 1;
            listener?.({ type: 'assistant.message_delta', data: { deltaContent: 'partial output' } });
            listener?.({
              type: 'session.error',
              data: { message: "Execution failed: Reasoning effort 'xhigh' is not supported for model 'gemini-4-neon'." },
            });
          },
          async disconnect() {},
        };
      }
    },
  };

  const runner = createCopilotRunner({
    sdkLoader: async () => fakeSdk,
    logger: { log() {}, warn() {}, error() {} },
  });
  await assert.rejects(
    () => runner.runTurn({
      sessionId: `sess-send-nofb-${Date.now()}`,
      turnId: 'turn-send-nofb-1',
      prompt: 'check',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
      executionMode: 'readonly',
      member: { memberId: 'owner-1', role: 'owner' },
      onDelta: () => {},
      onTool: () => {},
    }),
    /Reasoning effort 'xhigh' is not supported/,
  );
  assert.equal(sendCount, 1, 'must not retry after partial text was already emitted');
});

test('runner (SDK): locks ttftMs on first tool call or reasoning delta before slow tool execution', async () => {
  const fakeSdk = {
    CopilotClient: class FakeClient {
      async start() {}
      async stop() {}
      async createSession() {
        const listeners = [];
        return {
          sessionId: 'sdk-ttft-tool-1',
          on(fn) { listeners.push(fn); return () => {}; },
          async sendAndWait() {
            for (const fn of listeners) fn({ type: 'tool.execution_start', data: { toolCallId: 'tc-1', toolName: 'slow_check' } });
            await new Promise((r) => setTimeout(r, 120));
            for (const fn of listeners) fn({ type: 'tool.execution_complete', data: { toolCallId: 'tc-1', toolName: 'slow_check', success: true } });
            for (const fn of listeners) fn({ type: 'assistant.message_delta', data: { deltaContent: 'finished' } });
            return { data: { content: 'finished' } };
          },
          async disconnect() {},
        };
      }
    },
  };
  const runner = createCopilotRunner({
    sdkLoader: async () => fakeSdk,
    logger: { log() {}, warn() {}, error() {} },
  });
  const res = await runner.runTurn({
    sessionId: `sess-ttft-tool-${Date.now()}`,
    turnId: 'turn-ttft-tool-1',
    prompt: 'run slow tool',
    model: 'gemini-4-neon',
    executionMode: 'readonly',
    member: { memberId: 'owner-1', role: 'owner' },
    onDelta: () => {},
    onTool: () => {},
  });
  assert.equal(typeof res.telemetry.ttftMs, 'number');
  assert.ok(res.telemetry.ttftMs < 90, `expected ttftMs locked at tool start before 120ms wait, got ${res.telemetry.ttftMs}ms`);
});

test('runner (SDK): pre-flights known minimums and retries rejected none with low on unknown models', async () => {
  const { buildRelayReasoningMeta } = await import('../../shared/bridge/relayHistory.mjs');
  const createCalls = [];
  const effortSwitches = [];
  let sendCount = 0;
  let currentEffort = '';
  const fakeSdk = {
    CopilotClient: class FakeClient {
      async start() {}
      async stop() {}
      async ping() {}
      async createSession(opts) {
        createCalls.push({ ...opts });
        if (opts.model === 'reject-open' && opts.reasoningEffort === 'none') throw new Error('Unsupported reasoning effort');
        currentEffort = opts.reasoningEffort || '';
        let listener = null;
        return {
          sessionId: 'sdk-none-1',
          on(fn) { listener = fn; return () => {}; },
          rpc: {
            model: {
              async setReasoningEffort({ reasoningEffort }) {
                effortSwitches.push(reasoningEffort);
                currentEffort = reasoningEffort;
              },
            },
          },
          async sendAndWait() {
            sendCount += 1;
            if (currentEffort === 'none') {
              listener?.({
                type: 'session.error',
                data: { message: "Execution failed: Reasoning effort 'none' is not supported." },
              });
              return;
            }
            listener?.({ type: 'assistant.message_delta', data: { deltaContent: 'fallback-ok' } });
            listener?.({ type: 'assistant.message', data: { content: 'fallback-ok' } });
          },
          async disconnect() {},
        };
      }
    },
  };

  const runner = createCopilotRunner({
    sdkLoader: async () => fakeSdk,
    logger: { log() {}, warn() {}, error() {} },
  });
  const run = (model) => runner.runTurn({
    sessionId: `sess-none-${model}-${Date.now()}`,
    turnId: 'turn-none-1',
    prompt: 'check none',
    model,
    reasoningEffort: 'none',
    executionMode: 'readonly',
    member: { memberId: 'owner-1', role: 'owner' },
    onDelta: () => {},
    onTool: () => {},
  });

  const mapped = await run('gemini-4-neon');
  assert.equal(createCalls[0].reasoningEffort, 'low');
  assert.equal(sendCount, 1);
  assert.deepEqual(effortSwitches, []);
  assert.equal(mapped.telemetry.requestedEffort, 'none');
  assert.equal(mapped.telemetry.configuredEffort, 'low');
  assert.equal(mapped.telemetry.effortFallback, false);

  const res = await run('unknown-model');
  assert.equal(createCalls[1].reasoningEffort, 'none');
  assert.equal(sendCount, 3);
  assert.deepEqual(effortSwitches, ['low']);
  assert.equal(res.text, 'fallback-ok');
  assert.equal(res.telemetry.requestedEffort, 'none');
  assert.equal(res.telemetry.configuredEffort, 'low');
  assert.equal(res.telemetry.effortFallback, true);

  const opened = await run('reject-open');
  assert.deepEqual(createCalls.slice(2).map(call => call.reasoningEffort), ['none', 'low']);
  assert.equal(opened.telemetry.configuredEffort, 'low');
  assert.equal(opened.telemetry.effortFallback, true);

  const relayMeta = buildRelayReasoningMeta({
    sessionId: 's_none',
    hostId: 'h1',
    displayName: 'Host',
    adapterType: 'copilot-cli',
    turnTelemetry: { requestedEffort: 'none', configuredEffort: 'none', effortFallback: false },
  });
  assert.equal(relayMeta.requestedEffort, 'none');
  assert.equal(relayMeta.configuredEffort, 'none');
});

