import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildTurnTelemetryPayload,
  enrichTurnTelemetry,
  normalizeTokenUsage,
  postTurnTelemetryBeacon,
} from '../../shared/bridge/telemetry.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { readCopilotUsageEvent } from '../src/copilotQuota.mjs';
import { createCopilotRunner } from '../src/runner.mjs';

test('normalizeTokenUsage extracts cachedInputTokens, reasoningTokens, and computes clamped contextPct', () => {
  assert.equal(normalizeTokenUsage(null), null);
  assert.equal(normalizeTokenUsage({}), null);

  const normalized = normalizeTokenUsage({
    currentTokens: 25000,
    inputTokens: 12000,
    cacheReadTokens: 8000,
    outputTokens: 1500,
    reasoning_tokens: 450,
    tokenLimit: 200000,
  });
  assert.deepEqual(normalized, {
    inputTokens: 12000,
    cachedInputTokens: 8000,
    outputTokens: 1500,
    reasoningTokens: 450,
    contextLimit: 200000,
    contextPct: 12.5,
  });

  const clamped = normalizeTokenUsage({ inputTokens: 300000, contextLimit: 200000 });
  assert.equal(clamped.contextPct, 100);
});

test('turn beacon preserves full model identifiers and never aliases an oversized identifier', () => {
  const model = 'Provider/Model+v1:'.padEnd(120, 'x');
  for (const adapterType of ['dsh', 'copilot-sdk']) {
    const payload = buildTurnTelemetryPayload({ adapterType, modelRequested: model, turnTelemetry: { effectiveModel: model } });
    assert.equal(payload.modelRequested, model);
    assert.equal(payload.modelObserved, model);
    assert.equal(buildTurnTelemetryPayload({ adapterType, modelObserved: `${model}a` }).modelObserved, null);
  }
});

test('turn beacon retains nested tool latency, sums failure kinds and distinguishes zero from missing timing', () => {
  const payload = (toolBreakdown) => buildTurnTelemetryPayload({ turnTelemetry: { toolBreakdown } });
  const result = payload([
    { tool: 'weather_get', calls: 3, failures: { timeout: 1, tool_error: 1 }, latency: { totalMs: 1500, maxMs: 800 } },
    { name: 'list_devices', calls: 1, durationMs: 90 },
  ]);
  assert.equal(result.latencyBreakdown.toolWaitMs, 1590);
  assert.equal(result.toolSummary.failures, 2);
  assert.equal(result.toolSummary.calls, 4);
  assert.deepEqual(result.toolSummary.topTools[0], { name: 'weather_get', calls: 3, failures: 2, avgMs: 500, totalMs: 1500, maxMs: 800 });
  assert.equal(payload([{ calls: 1, latency: { totalMs: 0 } }]).latencyBreakdown.toolWaitMs, 0);
  assert.equal(payload([{ calls: 1 }]).latencyBreakdown.toolWaitMs, null);
});

test('buildTurnTelemetryPayload is strictly metadata-only and strips prompt, reply, and tool args', () => {
  const secretPrompt = 'TOP_SECRET_USER_PROMPT_12345';
  const secretReply = 'TOP_SECRET_ASSISTANT_REPLY_67890';
  const secretArg = 'TOP_SECRET_TOOL_ARGUMENT_ABCDE';

  const payload = buildTurnTelemetryPayload({
    traceId: 'trace-1',
    sessionId: 'sess-1',
    turnId: 'turn-1',
    hostId: 'host-1',
    adapterType: 'copilot-cli',
    adapterVersion: '0.2.3',
    storageMode: 'relay',
    modelRequested: 'gpt-5',
    modelObserved: 'gpt-5',
    reasoningEffort: 'high',
    agentMode: 'autopilot',
    finishReason: 'completed',
    prompt: secretPrompt,
    text: secretReply,
    reply: secretReply,
    content: secretReply,
    durationMs: 4200,
    turnTelemetry: {
      ttftMs: 400,
      prepareMs: 120,
      approvalWaitMs: 300,
      toolCalls: 2,
      toolFailures: 1,
      failureKinds: { timeout: 1 },
      loopDetections: 1,
      compactionCount: 1,
      compactionTokensRemoved: 5000,
      subagentCount: 2,
      subagentFailures: 1,
      approvalCount: 1,
      approvalRejects: 0,
      tokenUsage: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 300, contextLimit: 10000 },
      toolBreakdown: [{ name: 'bash', calls: 2, failures: 1, totalMs: 1000, arguments: secretArg, output: secretReply }],
    },
    toolTrace: { totalCount: 2, traceIncomplete: false },
  });

  const serialized = JSON.stringify(payload);
  assert.equal(serialized.includes(secretPrompt), false);
  assert.equal(serialized.includes(secretReply), false);
  assert.equal(serialized.includes(secretArg), false);

  assert.equal(payload.storageMode, 'relay');
  assert.equal(payload.finishReason, 'completed');
  assert.equal(payload.latencyBreakdown.totalMs, 4200);
  assert.equal(payload.latencyBreakdown.ttftMs, 400);
  assert.equal(payload.latencyBreakdown.approvalWaitMs, 300);
  assert.equal(payload.latencyBreakdown.toolWaitMs, 1000);
  assert.equal(payload.latencyBreakdown.generationMs, 2500);
  assert.equal(payload.tokenUsage.contextPct, 10);
  assert.deepEqual(payload.toolSummary.topTools, [{ name: 'bash', calls: 2, failures: 1, avgMs: 500, totalMs: 1000 }]);
  assert.equal(payload.compactionCount, 1);
  assert.equal(payload.compactionTokensRemoved, 5000);
  assert.equal(payload.subagentCount, 2);
  assert.equal(payload.subagentFailures, 1);
  assert.equal(payload.approvalCount, 1);
  assert.equal(payload.approvalRejects, 0);
});

test('postTurnTelemetryBeacon sends host auth headers and silently swallows 404 and network errors', async () => {
  const calls = [];
  const okRes = await postTurnTelemetryBeacon({
    apiBase: 'https://hub.example.test/',
    hostId: 'host-a',
    hostToken: 'tok-xyz',
    payload: { turnId: 't1' },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: false, status: 404 };
    },
  });
  assert.deepEqual(okRes, { ok: false, status: 404 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://hub.example.test/api/telemetry/turn');
  assert.equal(calls[0].init.headers['X-Hub-Host-Id'], 'host-a');
  assert.equal(calls[0].init.headers['x-host-id'], 'host-a');
  assert.equal(calls[0].init.headers['X-Hub-Host-Token'], 'tok-xyz');
  assert.equal(calls[0].init.headers['x-host-token'], 'tok-xyz');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok-xyz');

  const netRes = await postTurnTelemetryBeacon({
    apiBase: 'https://hub.example.test',
    hostId: 'host-a',
    hostToken: 'tok-xyz',
    payload: { turnId: 't2' },
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.deepEqual(netRes, { ok: false, status: 0 });
});

test('readCopilotUsageEvent extracts optional cachedInputTokens and reasoningTokens', () => {
  assert.deepEqual(
    readCopilotUsageEvent({
      type: 'assistant.usage',
      data: { inputTokens: 500, outputTokens: 120, cacheReadTokens: 300, reasoning_tokens: 45 },
    }),
    { inputTokens: 500, outputTokens: 120, cachedInputTokens: 300, reasoningTokens: 45 },
  );
});

test('Copilot SDK runner tracks compaction, subagents, approvals, and cached/reasoning token usage', async (t) => {
  const sdk = {
    CopilotClient: class {
      async start() {}
      async stop() {}
      async createSession(opts) {
        const listeners = new Set();
        return {
          sessionId: 'sdk-telemetry-fixture',
          on(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          async sendAndWait() {
            const emit = (ev) => { for (const fn of listeners) fn(ev); };
            emit({ type: 'session.usage_info', data: { currentTokens: 40000, tokenLimit: 100000 } });
            emit({ type: 'assistant.usage', data: { inputTokens: 10000, outputTokens: 500, cache_read_input_tokens: 6000, reasoning_tokens: 150 } });
            emit({ type: 'session.compaction_start', data: { compactionAttemptId: 'c1' } });
            emit({ type: 'session.compaction_complete', data: { compactionAttemptId: 'c1', success: true, tokensRemoved: 12000 } });
            emit({ type: 'subagent.started', data: { toolCallId: 'sub1', agentName: 'explore' } });
            emit({ type: 'subagent.completed', data: { toolCallId: 'sub1', agentName: 'explore' } });
            emit({ type: 'subagent.started', data: { toolCallId: 'sub2', agentName: 'critic' } });
            emit({ type: 'subagent.failed', data: { toolCallId: 'sub2', agentName: 'critic' } });
            await opts.onPermissionRequest({ kind: 'shell', toolName: 'bash', command: 'echo ok' });
            await opts.onPermissionRequest({ kind: 'shell', toolName: 'bash', command: 'rm -rf /tmp/x' });
            emit({ type: 'assistant.message_delta', data: { deltaContent: 'done' } });
            emit({ type: 'assistant.message', data: { content: 'done' } });
          },
        };
      }
    },
  };

  const runner = createCopilotRunner({
    engine: 'sdk',
    copilotBin: 'fake-copilot',
    configDir: path.join(os.tmpdir(), 'wah-copilot-telemetry-test'),
    sessionMapPath: '',
    sdkLoader: async () => sdk,
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => runner.stop());

  let approvalCall = 0;
  const res = await runner.runTurn({
    prompt: 'check telemetry',
    sessionId: 'sess-telemetry',
    turnId: 'turn-telemetry',
    executionMode: 'hitl',
    member: { role: 'owner' },
    onDelta() {},
    onTool() {},
    onApproval: async () => {
      approvalCall += 1;
      await new Promise((r) => setTimeout(r, 15));
      return approvalCall === 1 ? 'allowed-once' : 'rejected';
    },
  });

  assert.equal(res.telemetry.compactionCount, 1);
  assert.equal(res.telemetry.compactionTokensRemoved, 12000);
  assert.equal(res.telemetry.subagentCount, 2);
  assert.equal(res.telemetry.subagentFailures, 1);
  assert.equal(res.telemetry.approvalCount, 2);
  assert.equal(res.telemetry.approvalRejects, 1);
  assert.ok(res.telemetry.approvalWaitMs >= 10);
  assert.deepEqual(res.telemetry.tokenUsage, {
    inputTokens: 10000,
    cachedInputTokens: 6000,
    outputTokens: 500,
    reasoningTokens: 150,
    contextLimit: 100000,
    contextPct: 40,
  });

  const enriched = enrichTurnTelemetry({
    baseTelemetry: {},
    result: res,
    rawTel: res.telemetry,
    adapterType: 'copilot-cli',
    adapterVersion: '0.2.3',
    finishReason: 'completed',
  });
  assert.equal(enriched.compactionCount, 1);
  assert.equal(enriched.subagentFailures, 1);
  assert.equal(enriched.approvalRejects, 1);
  assert.equal(enriched.tokenUsage.contextPct, 40);
});

test('Pure Relay turn emits metadata-only beacon to /api/telemetry/turn without prompt or reply content', async () => {
  const beacons = [];
  const model = 'Provider/Relay+V2:'.padEnd(120, 'x');
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'relay-host',
    hostToken: 'secret-tok',
    adapterType: 'copilot-cli',
    version: '0.2.3',
    relayOnly: true,
    workspacesMap: { owner: process.cwd() },
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/api/telemetry/turn')) {
        beacons.push(JSON.parse(init.body));
        return { ok: true, status: 202 };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
    runner: {
      async runTurn() {
        return {
          text: 'SENSITIVE_ASSISTANT_TEXT',
          effectiveModel: model,
          telemetry: {
            ttftMs: 50,
            durationMs: 250,
            tokenUsage: { inputTokens: 400, cachedInputTokens: 100, outputTokens: 80, contextLimit: 10000 },
            compactionCount: 1,
          },
        };
      },
    },
    logger: { log() {}, info() {}, warn() {}, error() {} },
  });
  bridge.publishToSession = () => {};

  await bridge.handleEnvelope({
    type: 'turn.start',
    sessionId: 'relay-sess-1',
    turnId: 'relay-turn-1',
    hostId: 'relay-host',
    payload: {
      prompt: 'SENSITIVE_USER_PROMPT',
      model,
      member: { role: 'owner', workspaceKey: 'owner' },
      relayOnly: true,
    },
  }, { fromHub: true, serverFrame: true });

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(beacons.length, 1);
  const raw = JSON.stringify(beacons[0]);
  assert.equal(raw.includes('SENSITIVE_USER_PROMPT'), false);
  assert.equal(raw.includes('SENSITIVE_ASSISTANT_TEXT'), false);
  assert.equal(beacons[0].storageMode, 'relay');
  assert.equal(beacons[0].modelRequested, model);
  assert.equal(beacons[0].modelObserved, model);
  assert.equal(beacons[0].finishReason, 'completed');
  assert.equal(beacons[0].compactionCount, 1);
  assert.equal(beacons[0].tokenUsage.contextPct, 4);
});

test('WebAgentHubBridge sends immediate keepalive heartbeat when clearing a session previously reported active', async (t) => {
  const heartbeats = [];
  const persistedBodies = [];
  const model = 'Provider/Cloud+V2:'.padEnd(120, 'x');
  let releaseTurn;
  const turnGate = new Promise((resolve) => { releaseTurn = resolve; });
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'idle-clear-host',
    hostToken: 'tok',
    adapterType: 'copilot-cli',
    version: '0.2.152',
    workspacesMap: { owner: process.cwd() },
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/api/hosts/heartbeat')) {
        heartbeats.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({}) };
      }
      if (String(url).includes('/messages')) {
        persistedBodies.push(JSON.parse(init.body));
      }
      return { ok: true, status: 201, json: async () => ({ message: { messageId: 'm1' } }) };
    },
    runner: {
      async runTurn() {
        await turnGate;
        return {
          text: 'ok',
          effectiveModel: model,
          copilotUsage: { currentTokens: 170_000, tokenLimit: 200_000, inputTokens: 12_000, outputTokens: 250 },
        };
      },
    },
    logger: { log() {}, info() {}, warn() {}, error() {} },
  });
  t.after(() => bridge.stop());
  bridge.publishToSession = () => {};

  const turnPromise = bridge.handleEnvelope({
    type: 'turn.start',
    sessionId: 'sess-clear-1',
    turnId: 'turn-clear-1',
    hostId: 'idle-clear-host',
    payload: { model, prompt: 'fixture', member: { role: 'owner', workspaceKey: 'owner' } },
  }, { fromHub: true, serverFrame: true });

  await new Promise((r) => setTimeout(r, 25));
  await bridge.sendHeartbeat({ keepalive: true });
  assert.equal(heartbeats.length, 1);
  assert.deepEqual(heartbeats[0].activeSessionIds, ['sess-clear-1']);

  releaseTurn();
  await turnPromise;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(heartbeats.length, 2, 'must immediately clear activeSessionIds after turn finishes');
  assert.deepEqual(heartbeats[1].activeSessionIds, []);
  assert.equal(persistedBodies.length, 1);
  assert.equal(persistedBodies[0].requestedModel, model);
  assert.equal(persistedBodies[0].effectiveModel, model);
  assert.deepEqual(persistedBodies[0].sessionUsage, {
    currentTokens: 170_000,
    tokenLimit: 200_000,
    inputTokens: 12_000,
    outputTokens: 250,
  });
});
