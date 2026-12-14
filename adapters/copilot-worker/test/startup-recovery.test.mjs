import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { createCopilotRunner } from '../src/runner.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';

function makeSilentLogger() {
  const warnings = [];
  return {
    warnings,
    info() {},
    warn(...args) { warnings.push(args); },
    error() {},
    debug() {},
  };
}

test('model recovery confirms the exact SDK provider before the only send and restores the previous model', async () => {
  const rows = [
    { id: 'blocked-model', policy: { state: 'disabled' } },
    { id: 'new-model', provider: { id: 'expected-provider' } },
    { id: 'ambiguous', provider: { id: 'provider-one' } },
    { id: 'ambiguous', provider: { id: 'provider-two' } },
  ];
  const sends = [];
  const prior = { modelId: 'old-model', providerId: 'prior-provider', contextTier: 'long_context', reasoningEffort: 'high' };
  let selected = prior;
  let defer = false;
  let removed = true;
  const removeCalls = [];
  class Client {
    async start() {}
    async stop() {}
    async listModels() { return rows; }
    async createSession() { throw new Error('must not abandon the original session'); }
    async resumeSession(sessionId, options) {
      assert.equal(sessionId, 'synthetic-context');
      assert.equal(options.model, undefined);
      return {
        sessionId,
        rpc: { queue: { async removeAt({ id }) { removeCalls.push(id); return { removed }; } }, model: {
          list: async () => ({ models: rows }),
          getCurrent: async () => selected,
          switchTo: async ({ modelId, providerId, contextTier, reasoningEffort }) => {
            if (defer && modelId === 'new-model') return { deferred: true, queueId: 'synthetic-switch' };
            selected = { modelId, providerId, ...(contextTier ? { contextTier } : {}),
              ...(reasoningEffort ? { reasoningEffort } : {}) };
            return {};
          },
        } },
        on(cb) { this.listener = cb; return () => {}; },
        async sendAndWait({ prompt }) {
          sends.push({ prompt, selected });
          this.listener({ type: 'assistant.message', data: { content: 'synthetic output' } });
        },
      };
    }
  }
  const runner = createCopilotRunner({
    engine: 'sdk', ownerOnly: false, sessionMapPath: '', logger: makeSilentLogger(),
    sdkLoader: async () => ({ CopilotClient: Client }),
  });
  assert.deepEqual(await runner.getRecoveryModelCatalog(), {
    source: 'live', models: ['new-model'], disabled: ['blocked-model'],
  });
  const turn = { sessionId: 's', externalSessionId: 'synthetic-context', workspaceDir: os.tmpdir(),
    prompt: 'original prompt', modelRecovery: true };
  for (const id of ['blocked-model', 'ambiguous', 'provider/new-model']) {
    await assert.rejects(runner.runTurn({ ...turn, model: id }), { failurePhase: 'pre_start', zeroSideEffect: true });
  }
  assert.equal(sends.length, 0);
  await runner.runTurn({ ...turn, model: 'new-model' });
  assert.deepEqual(sends, [{ prompt: 'original prompt', selected: { modelId: 'new-model', providerId: 'expected-provider' } }]);
  assert.deepEqual(selected, prior);
  defer = true;
  await assert.rejects(runner.runTurn({ ...turn, model: 'new-model' }), { failurePhase: 'pre_start', zeroSideEffect: true });
  removed = false;
  await assert.rejects(runner.runTurn({ ...turn, model: 'new-model' }), { failurePhase: 'mid_turn', zeroSideEffect: false });
  assert.deepEqual(removeCalls, ['synthetic-switch', 'synthetic-switch']);
  assert.equal(sends.length, 1);
  const unsupported = createCopilotRunner({ engine: 'cli', sessionMapPath: '' });
  await assert.rejects(unsupported.runTurn({ ...turn, model: 'new-model' }), { failurePhase: 'pre_start' });
});

test('only the bound bridge authorizes and executes a model recovery once', async (t) => {
  const calls = [];
  let releaseAuthorization;
  const delayed = new Promise((resolve) => { releaseAuthorization = resolve; });
  const bridge = new WebAgentHubBridge({
    adapterType: 'copilot-cli', hubUrl: 'https://hub.example.test', hostId: 'fixture', hostToken: 'fixture',
    runner: { supportsModelRecovery: true },
    fetchImpl: async (url) => {
      if (url.includes('/pending-turns') && !url.includes('/ack')) {
        return { ok: true, json: async () => ({ pendingTurns: [{ envelope: stale }] }) };
      }
      if (url.includes('/task-context?')) {
        calls.push('authorize');
        if (url.includes('stopped-recovery')) {
          await delayed;
          return { ok: true, json: async () => ({ azureContext: null, envelope: stopped }) };
        }
        return { ok: true, json: async () => ({ azureContext: null, envelope: registered }) };
      }
      calls.push('ack');
      return { ok: true };
    },
  });
  t.after(() => bridge.stop());
  const registered = {
    type: 'turn.model_recovery', turnId: 'synthetic-recovery', sessionId: 's', hostId: 'fixture',
    payload: { model: 'new-model', modelRecoveryRuntimeId: bridge.askRuntimeId, prompt: 'registered input' },
  };
  const stale = { ...registered, payload: { ...registered.payload, modelRecoveryRuntimeId: 'retired-runtime' } };
  const stopped = { ...registered, turnId: 'stopped-recovery' };
  t.mock.method(bridge, '_runTurn', async (envelope) => { calls.push(envelope.payload.prompt); });
  await bridge.handleEnvelope(stale);
  assert.equal(await bridge.pullPendingTurns(), 0);
  assert.deepEqual(calls, []);
  await Promise.all([
    bridge.handleEnvelope({ ...registered, payload: { ...registered.payload, prompt: 'realtime input' } }),
    bridge.handleEnvelope(registered),
  ]);
  assert.deepEqual(calls.filter((call) => call === 'registered input'), ['registered input']);
  assert.equal(calls.includes('realtime input'), false);
  assert.equal(calls.filter((call) => call === 'authorize').length, 1);
  calls.length = 0;
  const preparing = bridge.handleEnvelope(stopped);
  await bridge.handleEnvelope({ ...stopped, type: 'turn.cancel' });
  releaseAuthorization();
  await preparing;
  assert.deepEqual(calls, ['authorize']);
  assert.equal(bridge._hasSeenTurn(stopped.turnId), false);
});

test('model recovery reports a pre-send failure rather than dropping an unavailable attachment', async (t) => {
  const bridge = new WebAgentHubBridge({
    adapterType: 'copilot-cli', hubUrl: 'https://hub.example.test', hostId: 'fixture',
    runner: { async runTurn() { assert.fail('the prompt must not be sent without its attachment'); } },
    getWorkspaceTree: () => [{ path: os.tmpdir() }],
    logger: makeSilentLogger(),
  });
  t.after(() => bridge.stop());
  t.mock.method(bridge, '_materializeAttachments', async () => [{ filename: 'fixture.txt', error: 'expired' }]);
  const failure = t.mock.method(bridge, '_reportTurnFailure', async () => {});
  await bridge._runTurn({
    type: 'turn.model_recovery', turnId: 'attachment-recovery', sessionId: 'synthetic-chat', hostId: 'fixture',
    payload: {
      prompt: 'synthetic input', model: 'new-model', workspacePath: os.tmpdir(),
      attachments: [{ filename: 'fixture.txt' }], reportFailureToHub: true,
    },
  });
  assert.equal(failure.mock.calls.length, 1);
  const [, , message, , , evidence] = failure.mock.calls[0].arguments;
  assert.match(message, /original attachment/);
  assert.equal(evidence.failurePhase, 'pre_start');
  assert.equal(evidence.zeroSideEffect, true);
});

test('SDK client.start() cleans up stuck child and retries once with short backoff, succeeding on 2nd attempt', async () => {
  const logger = makeSilentLogger();
  let clientCount = 0;
  let stopCalls = 0;
  let forceStopCalls = 0;

  class FakeCopilotClient {
    constructor() {
      this.id = ++clientCount;
    }
    async start() {
      if (this.id === 1) {
        // Simulate hung startup that triggers startupTimeoutMs
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    async stop() {
      stopCalls += 1;
      if (this.id === 1) {
        // Simulate stop completing promptly
      }
    }
    async forceStop() {
      forceStopCalls += 1;
    }
    async createSession() {
      return {
        sessionId: 'sdk-sess-retry-ok',
        on(cb) {
          this._cb = cb;
          return () => {};
        },
        async sendAndWait() {
          this._cb({ type: 'assistant.message', data: { content: 'recovered after retry' } });
        },
      };
    }
  }

  const runner = createCopilotRunner({
    engine: 'sdk',
    ownerOnly: false,
    sessionMapPath: '',
    startupTimeoutMs: 40,
    startupRetryDelayMs: 10,
    startupMaxRetries: 1,
    sdkLoader: async () => ({ CopilotClient: FakeCopilotClient }),
    logger,
  });

  const tools = [];
  const res = await runner.runTurn({
    sessionId: 's_retry_ok',
    prompt: 'hello',
    workspaceDir: os.tmpdir(),
    member: { memberId: 'owner', role: 'owner' },
    onDelta: () => {},
    onTool: (label) => tools.push(label),
  });

  assert.equal(res.text, 'recovered after retry');
  assert.equal(clientCount, 2, 'should instantiate a fresh CopilotClient for the retry');
  assert.ok(stopCalls >= 1, 'should clean up stuck client before retry');
  assert.ok(forceStopCalls >= 0);
  assert.ok(logger.warnings.some((args) => String(args[0]).includes('SDK client.start() failed')));
  assert.ok(tools.some((t) => t.includes('重试')));
});

test('SDK pre-start failures (start / createSession) tag failurePhase=pre_start and zeroSideEffect=true', async () => {
  const logger = makeSilentLogger();
  let startAttempts = 0;

  class FailingStartClient {
    async start() {
      startAttempts += 1;
      const err = new Error('connect ECONNREFUSED 127.0.0.1:9999');
      err.stderr = 'stderr: failed to bind socket';
      throw err;
    }
    async stop() {}
  }

  const runner1 = createCopilotRunner({
    engine: 'sdk',
    ownerOnly: false,
    sessionMapPath: '',
    startupRetryDelayMs: 5,
    startupMaxRetries: 1,
    sdkLoader: async () => ({ CopilotClient: FailingStartClient }),
    logger,
  });

  await assert.rejects(
    () => runner1.runTurn({
      sessionId: 's_pre_start_fail',
      prompt: 'hi',
      workspaceDir: os.tmpdir(),
      member: { memberId: 'owner', role: 'owner' },
    }),
    (err) => {
      assert.equal(err.failurePhase, 'pre_start');
      assert.equal(err.zeroSideEffect, true);
      assert.equal(startAttempts, 2, '1 initial + 1 retry');
      return true;
    },
  );

  class FailingCreateSessionClient {
    async start() {}
    async stop() {}
    async createSession() {
      throw new Error('session init rpc failed');
    }
  }

  const runner2 = createCopilotRunner({
    engine: 'sdk',
    ownerOnly: false,
    sessionMapPath: '',
    sdkLoader: async () => ({ CopilotClient: FailingCreateSessionClient }),
    logger,
  });

  await assert.rejects(
    () => runner2.runTurn({
      sessionId: 's_create_fail',
      prompt: 'hi',
      workspaceDir: os.tmpdir(),
      member: { memberId: 'owner', role: 'owner' },
    }),
    (err) => {
      assert.equal(err.failurePhase, 'pre_start');
      assert.equal(err.zeroSideEffect, true);
      return true;
    },
  );
});

test('SDK mid-turn failure inside sendAndWait conservatively marks failurePhase=mid_turn and zeroSideEffect=false', async () => {
  const logger = makeSilentLogger();

  class MidTurnFailClient {
    async start() {}
    async stop() {}
    async createSession() {
      return {
        sessionId: 'sdk-sess-mid',
        on(cb) {
          this._cb = cb;
          return () => {};
        },
        async sendAndWait() {
          this._cb({ type: 'tool.execution_start', data: { toolName: 'bash' } });
          throw new Error('stream interrupted mid-turn');
        },
      };
    }
  }

  const runner = createCopilotRunner({
    engine: 'sdk',
    ownerOnly: false,
    sessionMapPath: '',
    sdkLoader: async () => ({ CopilotClient: MidTurnFailClient }),
    logger,
  });

  await assert.rejects(
    () => runner.runTurn({
      sessionId: 's_mid_fail',
      prompt: 'run build',
      workspaceDir: os.tmpdir(),
      member: { memberId: 'owner', role: 'owner' },
    }),
    (err) => {
      assert.equal(err.failurePhase, 'mid_turn');
      assert.equal(err.zeroSideEffect, false);
      return true;
    },
  );
});

test('WebAgentHubBridge forwards failurePhase and zeroSideEffect on turn.error and _reportTurnFailure even after status onTool labels', async () => {
  const published = [];
  const persisted = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'h_test',
    hostToken: 'tok_test',
    displayName: 'Test Host',
    workspacesBaseRoot: path.join(os.tmpdir(), 'wah-bridge-test'),
    logger: makeSilentLogger(),
    runner: {
      runTurn: async (ctx) => {
        ctx.onTool('正在连接 Copilot 引擎…');
        const err = new Error('Copilot SDK 启动超时（>60s）');
        err.failurePhase = 'pre_start';
        err.zeroSideEffect = true;
        err.telemetry = { toolCalls: 0 };
        throw err;
      },
    },
  });
  bridge.publishToSession = (sessionId, type, turnId, payload) => {
    published.push({ sessionId, type, turnId, payload });
  };
  bridge._persistMessageWithRetry = async (sessionId, body) => {
    persisted.push({ sessionId, body });
  };

  await bridge._runTurn({
    sessionId: 's_bridge_pre',
    turnId: 't_bridge_pre_1',
    payload: {
      prompt: 'check status',
      reportFailureToHub: true,
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    },
  });

  const errEvent = published.find((e) => e.type === 'turn.error');
  assert.ok(errEvent, 'should publish turn.error');
  assert.equal(errEvent.payload.failurePhase, 'pre_start');
  assert.equal(errEvent.payload.zeroSideEffect, true);

  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].body.role, 'system');
  assert.equal(persisted[0].body.status, 'failed');
  assert.equal(persisted[0].body.failurePhase, 'pre_start');
  assert.equal(persisted[0].body.zeroSideEffect, true);
});
