import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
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
    async runTurn({ hubTools = [], onDelta }) {
      const askTool = hubTools.find((t) => t.name === 'ask_agents');
      const dispatchTool = hubTools.find((t) => t.name === 'dispatch_task');
      assert.ok(dispatchTool.parameters.properties.reasoningEffort, 'dispatch_task schema should expose reasoningEffort');
      await askTool.execute({ targets: ['h2'], question: '分析日志' });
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
          toolCalls: 2,
          toolFailures: 0,
          requestedEffort: 'high',
          effectiveEffort: 'high',
          effortReported: true,
          effortFallback: false,
        },
      };
    },
  };

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'h1',
    adapterType: 'copilot-cli',
    hostToken: 'tok-test',
    workspacesMap: { owner: os.tmpdir() },
    runner,
    fetchImpl: fakeFetch,
    logger: { log() {}, warn() {}, error() {} },
  });
  bridge.publishToSession = (sessionId, type, turnId, payload) => {
    published.push({ sessionId, type, turnId, payload });
  };

  const abortController = new AbortController();
  await bridge._executeTurn({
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
  }, { startedAt: Date.now(), text: '', steeredTurnIds: [] }, abortController);

  assert.equal(dispatchedWorkOrderBody.reasoningEffort, 'high');
  assert.equal(persisted.length, 1);
  assert.match(persisted[0].messageId, /^reply_[a-f0-9]{32}$/);
  const msgTel = persisted[0].turnTelemetry;
  assert.ok(msgTel, 'POST /messages must include turnTelemetry');
  assert.equal(msgTel.ttftMs, 420);
  assert.equal(msgTel.durationMs, 1500);
  assert.equal(msgTel.toolCalls, 2);
  assert.equal(msgTel.toolFailures, 0);
  assert.equal(msgTel.requestedEffort, 'high');
  assert.equal(msgTel.effectiveEffort, 'high');
  assert.equal(msgTel.effortReported, true);
  assert.equal(msgTel.toolCountsReported, true);
  assert.equal(msgTel.effortFallback, false);
  assert.equal(msgTel.delegatedMaxEffort, 'xhigh');
  assert.equal(JSON.stringify(msgTel).includes('SECRET_'), false);

  const doneEvt = published.find((e) => e.type === 'turn.done');
  assert.ok(doneEvt?.payload?.turnTelemetry, 'turn.done must include turnTelemetry');
  assert.equal(doneEvt.payload.turnTelemetry.delegatedMaxEffort, 'xhigh');

  bridge.adapterType = 'dsh';
  runner.runTurn = async ({ onTool, onDelta }) => {
    onTool('Working');
    onDelta('DSH reply');
    return { text: 'DSH reply', telemetry: { effectiveEffort: 'high' } };
  };
  await bridge._executeTurn({
    sessionId: 'sm-1', turnId: 't-dsh',
    payload: { prompt: 'DSH fixture', reasoningEffort: 'high', isSuperMaster: true,
      member: { memberId: 'm1', role: 'owner', workspaceKey: 'owner' } },
  }, { startedAt: Date.now(), text: '', steeredTurnIds: [] }, new AbortController());
  const dsh = persisted[1].turnTelemetry;
  assert.equal(dsh.requestedEffort, 'high');
  assert.equal(dsh.effectiveEffort, undefined);
  assert.equal(dsh.effortReported, undefined);
  assert.equal(dsh.toolCalls, undefined);
  assert.deepEqual(published.find((e) => e.type === 'turn.done' && e.turnId === 't-dsh').payload.turnTelemetry, dsh);
});
