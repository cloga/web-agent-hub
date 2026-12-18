import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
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
            listener({ type: 'session.model_change', data: { newModel: 'previous-turn-model', reasoningEffort: 'low' } });
            listener({ type: 'assistant.usage', data: { model: 'previous-turn-model', reasoningEffort: 'low' } });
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
      { ...sessionModel, checkpoint: true }, { ...sessionModel, agentId: 'delegated' }, response('Answer', undefined)],
      configuredModel: 'requested-model' },
    { events: [sessionModel, { type: 'session.model_change', data: { newModel: 'auto' } }, response('Answer', undefined)] },
    { events: [{ ...response('Delegated', 'subagent-model'), agentId: 'delegated' }, response('Answer', undefined)],
      model: undefined, text: 'Answer' },
    { events: [response('First', 'first-model'), response('Second', 'second-model')], model: undefined },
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

for (const engine of ['sdk', 'cli']) {
  test(`runner (${engine}): usage on the retained reply is evidence, session selection is not`, async () => {
    let events;
    const runner = createCopilotRunner({
      engine, copilotBin: 'copilot-test', sessionMapPath: '',
      sdkLoader: async () => ({ CopilotClient: class {
        async start() {}
        async stop() {}
        async createSession() {
          let listener;
          return {
            on(fn) { listener = fn; return () => {}; },
            async sendAndWait() { for (const event of events) listener(event); },
          };
        }
      } }),
      spawnImpl() {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        setImmediate(() => {
          child.stdout.end(events.map((event) => JSON.stringify(event)).join('\n') + '\n');
          child.emit('close', 0);
        });
        return child;
      },
      logger: { log() {}, warn() {}, error() {} },
    });
    const start = { type: 'session.start', data: { selectedModel: 'initial-model', reasoningEffort: 'high' } };
    const change = { type: 'session.model_change', data: {
      newModel: 'configured-model', previousReasoningEffort: 'high', reasoningEffort: 'low',
    } };
    const resume = { type: 'session.resume', data: { selectedModel: 'resumed-model', reasoningEffort: 'xhigh' } };
    const clear = { type: 'session.model_change', data: { newModel: 'auto', reasoningEffort: null } };
    const usage = (model, reasoningEffort, fields = {}) => ({ type: 'assistant.usage', data: { model, reasoningEffort, ...fields } });
    const reply = (model) => ({ type: 'assistant.message', data: { content: 'Answer', model } });
    const observed = (fields) => ({ source: 'primary-assistant-response', ...fields });
    const cases = [
      { events: [start, change, usage('used-model', 'medium'), reply()],
        configured: ['configured-model', 'low'], evidence: observed({ model: 'used-model', effort: 'medium' }) },
      { events: [resume, reply('message-model'), usage('used-model', 'none')],
        configured: ['resumed-model', 'xhigh'], evidence: observed({ model: 'message-model', effort: 'none' }) },
      { events: [start, reply(), usage('used-model', undefined, { reasoningTokens: 200 })],
        configured: ['initial-model', 'high'], evidence: observed({ model: 'used-model' }) },
      { events: [start, clear, reply(), usage('auto', 'max')],
        configured: [undefined, undefined], evidence: observed({ effort: 'max' }) },
      { events: [start, usage('tool-model', 'max'), { type: 'tool.execution_start', data: { toolName: 'view' } },
        { ...usage('checkpoint-model', 'high'), checkpoint: true },
        { ...usage('delegated-model', 'high'), agentId: 'sidekick' },
        usage('delegated-model', 'high', { parentToolCallId: 'sidekick' }),
        usage('background-model', 'high', { interactionType: 'conversation-compaction' }), reply('reply-model')],
        configured: ['initial-model', 'high'], evidence: observed({ model: 'reply-model' }) },
      { events: [start, usage('first-model', 'high'), usage('second-model'), reply('reply-model')],
        configured: ['initial-model', 'high'], evidence: observed({ model: 'reply-model' }) },
    ];
    for (const [index, fixture] of cases.entries()) {
      events = fixture.events;
      const result = await runner.runTurn({
        sessionId: `usage-provenance-${index}`, turnId: `turn-${index}`, prompt: 'Check',
        model: 'requested-model', reasoningEffort: 'medium', executionMode: 'readonly',
        member: { memberId: 'owner-1', role: 'owner' }, onDelta() {}, onTool() {},
      });
      assert.equal(result.text, 'Answer');
      assert.deepEqual(result.responseEvidence, fixture.evidence, `case ${index} evidence`);
      assert.deepEqual([result.configuredModel, result.telemetry.configuredEffort], fixture.configured, `case ${index} configuration`);
    }
  });
}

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
  assert.deepEqual(persisted[1].toolEvents, [{ ordinal: 1, revision: 2, label: 'read', status: 'success', at: 1000, durationMs: 30 }]);
  assert.equal(published.find((e) => e.type === 'turn.done' && e.turnId === 't-empty').payload.length, 0);
});
