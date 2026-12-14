import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import os from 'node:os';
import { headlessGitEnvironment } from '../../shared/gitExec.mjs';
import { createCopilotRunner } from '../src/runner.mjs';

test('headlessGitEnvironment: injects help.format=man on win32 without mutating input or clobbering existing GIT_CONFIG_*', () => {
  const input = { PATH: 'C:\\Windows\\System32' };
  const winEnv = headlessGitEnvironment(input, { platform: 'win32' });
  assert.equal(input.GIT_CONFIG_COUNT, undefined);
  assert.equal(winEnv.GIT_CONFIG_COUNT, '1');
  assert.equal(winEnv.GIT_CONFIG_KEY_0, 'help.format');
  assert.equal(winEnv.GIT_CONFIG_VALUE_0, 'man');

  // Appends after existing GIT_CONFIG_* entries and normalizes lowercase key
  const existing = {
    git_config_count: '1',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: 'manager',
  };
  const appended = headlessGitEnvironment(existing, { platform: 'win32' });
  assert.equal(appended.git_config_count, undefined);
  assert.equal(appended.GIT_CONFIG_COUNT, '2');
  assert.equal(appended.GIT_CONFIG_KEY_0, 'credential.helper');
  assert.equal(appended.GIT_CONFIG_KEY_1, 'help.format');
  assert.equal(appended.GIT_CONFIG_VALUE_1, 'man');

  // Does not duplicate when help.format is already configured
  const alreadySet = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'help.format',
    GIT_CONFIG_VALUE_0: 'info',
  };
  const unchanged = headlessGitEnvironment(alreadySet, { platform: 'win32' });
  assert.equal(unchanged.GIT_CONFIG_COUNT, '1');
  assert.equal(unchanged.GIT_CONFIG_VALUE_0, 'info');

  // Non-Windows leaves env unchanged
  const linuxEnv = headlessGitEnvironment(input, { platform: 'linux' });
  assert.equal(linuxEnv.GIT_CONFIG_COUNT, undefined);
  assert.equal(linuxEnv.PATH, input.PATH);
});

function assertHasHeadlessGitHelpFormat(env, label) {
  assert.ok(env, `expected ${label} to receive child env on win32`);
  const count = Number(env.GIT_CONFIG_COUNT || 0);
  assert.ok(count >= 1, `expected ${label} GIT_CONFIG_COUNT >= 1`);
  let found = false;
  for (let i = 0; i < count; i += 1) {
    if (env[`GIT_CONFIG_KEY_${i}`] === 'help.format' && env[`GIT_CONFIG_VALUE_${i}`] === 'man') {
      found = true;
    }
  }
  assert.equal(found, true, `expected ${label} env to set help.format=man`);
}

test('copilot-worker runner: passes headless Git help.format=man env to SDK, CLI, and ACP child processes on Windows', async () => {
  if (process.platform !== 'win32') return;
  const priorProcessGitConfigCount = process.env.GIT_CONFIG_COUNT;

  // 1. SDK engine
  let capturedSdkEnv = null;
  const fakeSdkLoader = async () => ({
    CopilotClient: class FakeClient {
      constructor(opts) {
        capturedSdkEnv = opts.env;
      }
      async start() {}
      async stop() {}
      async createSession() {
        return {
          sessionId: 'sdk-headless-git',
          on() { return () => {}; },
          async sendAndWait() {},
        };
      }
    },
  });

  const sdkRunner = createCopilotRunner({
    engine: 'sdk',
    ownerOnly: true,
    sessionMapPath: '',
    sdkLoader: fakeSdkLoader,
    logger: { warn() {}, info() {}, error() {} },
  });
  await sdkRunner.runTurn({
    sessionId: 'hub-headless-sdk',
    prompt: 'check git',
    member: { memberId: 'owner', role: 'owner' },
    workspaceDir: os.tmpdir(),
    onDelta: () => {},
    onTool: () => {},
  });
  assertHasHeadlessGitHelpFormat(capturedSdkEnv, 'SDK CopilotClient');

  // 2. CLI engine
  let capturedCliEnv = null;
  const fakeSpawn = (_bin, _args, opts) => {
    capturedCliEnv = opts.env;
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.end(`${JSON.stringify({ type: 'assistant.message', data: { content: 'ok' } })}\n`);
      child.emit('close', 0, null);
    });
    return child;
  };
  const cliRunner = createCopilotRunner({
    engine: 'cli',
    ownerOnly: true,
    sessionMapPath: '',
    spawnImpl: fakeSpawn,
    logger: { warn() {}, info() {}, error() {} },
  });
  await cliRunner.runTurn({
    sessionId: 'hub-headless-cli',
    prompt: 'check git cli',
    member: { memberId: 'owner', role: 'owner' },
    workspaceDir: os.tmpdir(),
    onDelta: () => {},
    onTool: () => {},
  });
  assertHasHeadlessGitHelpFormat(capturedCliEnv, 'CLI spawn');

  // 3. ACP engine
  let capturedAcpEnv = null;
  const fakeAcpSpawn = (_bin, _args, opts) => {
    capturedAcpEnv = opts.env;
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    child.stdin.on('data', (chunk) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const req = JSON.parse(line);
        if (req.method === 'initialize') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} })}\n`);
        } else if (req.method === 'session/new') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'acp-headless-git' } })}\n`);
        } else if (req.method === 'session/prompt') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } })}\n`);
          setImmediate(() => child.emit('close', 0, null));
        }
      }
    });
    return child;
  };
  const acpRunner = createCopilotRunner({
    engine: 'acp',
    copilotBin: 'fake-acp-cli',
    ownerOnly: true,
    sessionMapPath: '',
    spawnImpl: fakeAcpSpawn,
    logger: { warn() {}, info() {}, error() {} },
  });
  await acpRunner.runTurn({
    sessionId: 'hub-headless-acp',
    prompt: 'check git acp',
    member: { memberId: 'owner', role: 'owner' },
    workspaceDir: os.tmpdir(),
    onDelta: () => {},
    onTool: () => {},
  });
  assertHasHeadlessGitHelpFormat(capturedAcpEnv, 'ACP spawn');
  assert.equal(process.env.GIT_CONFIG_COUNT, priorProcessGitConfigCount);
});
