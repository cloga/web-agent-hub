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

test('a lost completion acknowledgement does not persist an execution failure', async () => {
    const roles = [];
    const events = [];
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test', hostId: 'fixture', hostToken: 'fixture',
      workspacesBaseRoot: os.tmpdir(), logger: makeSilentLogger(),
      runner: { runTurn: async () => ({ text: 'saved answer' }) },
    });
    bridge._persistMessageWithRetry = async (_sessionId, body) => {
      roles.push(body.role);
      throw new Error('completion acknowledgement lost');
    };
    bridge.publishToSession = (_sid, type, _tid, payload) => events.push({ type, payload });
    await bridge._runTurn({ sessionId: 's_fixture', turnId: 't_fixture', payload: {
      prompt: 'test', reportFailureToHub: true, member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
    } });
    assert.deepEqual(roles, ['assistant']);
    assert.equal(events.some((event) => event.type === 'turn.error'), false);
    assert.equal(events.find((event) => event.type === 'turn.done')?.payload.saveUnconfirmed, true);
});
