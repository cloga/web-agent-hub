import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  createCopilotRunner,
  formatCopilotError,
  isCopilotAuthError,
  resolveCopilotLoginBin,
} from '../src/runner.mjs';
import {
  copilotLoginChildEnvironment,
  createCopilotDeviceAuthController,
  isValidCopilotVerificationUri,
  parseCopilotDeviceCode,
} from '../src/copilotDeviceAuth.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';

function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-copilot-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('isCopilotAuthError recognizes not signed in / not logged in and formatCopilotError avoids copilot-runtime login cmd', () => {
  assert.equal(isCopilotAuthError('This session is not signed in.'), true);
  assert.equal(isCopilotAuthError('User is not logged in'), true);
  assert.equal(isCopilotAuthError('Ordinary tool failure'), false);

  const runtimeMsg = formatCopilotError(
    'This session is not signed in.',
    path.win32.join('C:', 'tools', 'copilot', 'pkg', 'win32-x64', '1.0.125-0', 'prebuilds', 'win32-x64', 'copilot-runtime.exe'),
  );
  assert.doesNotMatch(runtimeMsg, /copilot-runtime\.exe"\s+login/i);
  assert.match(runtimeMsg, /copilot login --device-code/);
  assert.match(runtimeMsg, /登录 Copilot/);
});

test('resolveCopilotLoginBin skips copilot-runtime.exe and selects latest full copilot.exe', (t) => {
  const root = makeTmpDir(t);
  const localAppData = path.join(root, 'Local');
  const v1 = path.join(localAppData, 'copilot-sdk', 'cli', '1.0.124-0');
  const v2 = path.join(localAppData, 'copilot-sdk', 'cli', '1.0.125-0');
  fs.mkdirSync(v1, { recursive: true });
  fs.mkdirSync(v2, { recursive: true });
  fs.writeFileSync(path.join(v1, 'copilot.exe'), 'exe');
  fs.writeFileSync(path.join(v2, 'copilot.exe'), 'exe');

  const resolved = resolveCopilotLoginBin({
    explicitBin: path.join(localAppData, 'copilot', 'pkg', 'win32-x64', '1.0.125-0', 'prebuilds', 'win32-x64', 'copilot-runtime.exe'),
    env: { LOCALAPPDATA: localAppData, PATH: '' },
    platform: 'win32',
  });
  assert.equal(resolved, path.join(v2, 'copilot.exe'));
});

for (const engine of ['sdk', 'acp', 'cli']) {
  test(`runner (${engine}) preserves default gh engine token when GH_CONFIG_DIR is isolated and invalidates cache on sign-in failure`, async (t) => {
    const dir = makeTmpDir(t);
    const tokenNames = ['GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN', 'GH_CONFIG_DIR'];
    const saved = Object.fromEntries(tokenNames.map((k) => [k, process.env[k]]));
    for (const k of tokenNames) delete process.env[k];
    t.after(() => {
      for (const k of tokenNames) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });

    const captures = [];
    let tokenCalls = 0;
    let shouldFailAuth = true;

    class FakeClient {
      constructor(options) { captures.push(options); }
      async start() {
        if (shouldFailAuth) throw new Error('This session is not signed in.');
        throw new Error('expected-after-refresh');
      }
      async stop() {}
    }

    const runner = createCopilotRunner({
      engine,
      sessionMapPath: '',
      copilotBin: 'fake-copilot',
      resolveEngineToken: async () => {
        tokenCalls += 1;
        return `gho_engine_token_${tokenCalls}_abcdefghij`;
      },
      sdkLoader: async () => ({ CopilotClient: FakeClient }),
      spawnImpl(_bin, _args, options) {
        captures.push(options);
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => true;
        setImmediate(() => child.emit('error', new Error(shouldFailAuth ? 'This session is not signed in.' : 'expected-after-refresh')));
        return child;
      },
    });

    const err = await runner.runTurn({
      sessionId: `iso-${engine}`,
      prompt: 'hi',
      githubConfigDir: dir,
      workspaceDir: dir,
      member: { role: 'owner' },
      onDelta() {},
      onTool() {},
    }).catch((e) => e);

    assert.ok(err instanceof Error);
    assert.deepEqual(err.authRequired, { kind: 'copilot' });
    assert.equal(captures[0].env.GH_CONFIG_DIR, dir);
    assert.equal(captures[0].env.GH_TOKEN, undefined);
    assert.equal(captures[0].env.GITHUB_TOKEN, undefined);
    assert.equal(captures[0].env.COPILOT_GITHUB_TOKEN, 'gho_engine_token_1_abcdefghij');
    assert.equal(tokenCalls, 1);

    // After auth failure invalidated cache, the next turn must fetch a fresh engine token.
    shouldFailAuth = false;
    await assert.rejects(runner.runTurn({
      sessionId: `iso-${engine}`,
      prompt: 'retry',
      githubConfigDir: dir,
      workspaceDir: dir,
      member: { role: 'owner' },
      onDelta() {},
      onTool() {},
    }), /expected-after-refresh/);
    assert.equal(tokenCalls, 2);
    assert.equal(captures[1].env.COPILOT_GITHUB_TOKEN, 'gho_engine_token_2_abcdefghij');
  });
}

test('parseCopilotDeviceCode strips ANSI, validates URI and rejects unsafe URLs', () => {
  const parsed = parseCopilotDeviceCode(
    '\x1b[32mOpen https://github.com/login/device and enter code \x1b[1mABCD-1234\x1b[0m\n',
  );
  assert.deepEqual(parsed, {
    verificationUri: 'https://github.com/login/device',
    userCode: 'ABCD-1234',
  });

  const enterprise = parseCopilotDeviceCode('Visit https://ghe.corp.example/login/device with WXYZ-9876');
  assert.deepEqual(enterprise, {
    verificationUri: 'https://ghe.corp.example/login/device',
    userCode: 'WXYZ-9876',
  });

  assert.equal(isValidCopilotVerificationUri('http://github.com/login/device'), false);
  assert.equal(isValidCopilotVerificationUri('https://github.com/login/device?evil=1'), false);
  assert.equal(isValidCopilotVerificationUri('https://github.com/other'), false);
  assert.equal(isValidCopilotVerificationUri('https://github.com/login/device'), true);

  const cleanEnv = copilotLoginChildEnvironment({
    PATH: '/usr/bin',
    GH_CONFIG_DIR: '/isolated',
    GH_TOKEN: 'secret',
    COPILOT_GITHUB_TOKEN: 'secret2',
    COPILOT_HUB_HOST_TOKEN: 'secret3',
  });
  assert.equal(cleanEnv.GH_CONFIG_DIR, undefined);
  assert.equal(cleanEnv.GH_TOKEN, undefined);
  assert.equal(cleanEnv.COPILOT_GITHUB_TOKEN, undefined);
  assert.equal(cleanEnv.COPILOT_HUB_HOST_TOKEN, undefined);
  assert.equal(cleanEnv.GH_PROMPT_DISABLED, '1');
});

test('createCopilotDeviceAuthController completes device login, invokes onSucceeded and supports cancellation', async () => {
  const events = [];
  let succeededCalls = 0;
  let resolveChild;
  let cancelledCount = 0;

  const controller = createCopilotDeviceAuthController({
    resolveLoginBin: () => 'C:\\tools\\copilot.exe',
    launch(_args, { onData }) {
      const completion = new Promise((resolve) => {
        resolveChild = resolve;
      });
      setImmediate(() => {
        onData('Please open https://github.com/login/device and enter code QWER-5678\n');
      });
      return {
        cancel() {
          cancelledCount += 1;
          resolveChild({ code: null, timedOut: false });
        },
        completion,
      };
    },
    emit: async (ev) => { events.push(ev); },
    onSucceeded: async () => { succeededCalls += 1; },
  });

  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const op1 = controller.startDeviceCodeLogin({ operationId: 'op-1', expiresAt });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(events.length, 1);
  assert.equal(events[0].status, 'code_ready');
  assert.equal(events[0].userCode, 'QWER-5678');
  assert.equal(events[0].verificationUri, 'https://github.com/login/device');

  resolveChild({ code: 0, timedOut: false });
  await op1;
  assert.equal(succeededCalls, 1);
  assert.equal(events.at(-1).status, 'succeeded');

  // Cancel-before-start race must report cancelled without spawning a process.
  await controller.cancel({ operationId: 'op-pre-cancelled', expiresAt });
  await controller.startDeviceCodeLogin({ operationId: 'op-pre-cancelled', expiresAt });
  assert.equal(events.at(-1).operationId, 'op-pre-cancelled');
  assert.equal(events.at(-1).status, 'cancelled');

  // Active cancellation terminates child process.
  const op2 = controller.startDeviceCodeLogin({ operationId: 'op-2', expiresAt });
  await new Promise((r) => setTimeout(r, 20));
  await controller.cancel({ operationId: 'op-2', expiresAt });
  await op2;
  assert.equal(cancelledCount, 1);
  assert.equal(events.at(-1).status, 'cancelled');
  controller.dispose();
});

test('bridge force-probes bound GitHub profile on auth error, propagates authRequired, and gates copilot.auth_* on serverFrame', async (t) => {
  const homeDir = makeTmpDir(t);
  const posted = [];
  const published = [];
  const probeCalls = [];
  let copilotStartCalls = 0;

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'host-1',
    hostToken: 'tok',
    displayName: 'Host 1',
    adapterType: 'copilot-cli',
    workspacesBaseRoot: homeDir,
    runner: {
      async runTurn() {
        const err = new Error('This session is not signed in.');
        err.authRequired = { kind: 'copilot' };
        throw err;
      },
    },
    githubAuthController: {
      getCached: () => ({
        cliAvailable: true,
        profiles: [{ profileId: 'example-owner', status: 'authenticated', login: 'example-owner' }],
      }),
      async probe(opts) {
        probeCalls.push(opts);
        return {
          cliAvailable: true,
          profiles: [{ profileId: 'example-owner', status: 'auth_required', login: '' }],
        };
      },
      dispose() {},
    },
    githubAuthOptions: { homeDir },
    copilotAuthController: {
      isSupported: () => true,
      async startDeviceCodeLogin(req) { copilotStartCalls += 1; posted.push({ kind: 'start', req }); },
      async cancel() {},
      dispose() {},
    },
    fetchImpl: async (url, opts) => {
      posted.push({ url: String(url), body: JSON.parse(opts.body) });
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  t.after(() => bridge.stop());
  bridge.publishToSession = (sid, type, turnId, payload) => {
    published.push({ sid, type, turnId, payload });
  };

  // Non-server-frame copilot.auth_start must be ignored.
  await bridge.handleEnvelope({
    type: 'copilot.auth_start',
    hostId: 'host-1',
    payload: { hostId: 'host-1', operationId: 'op-rogue', expiresAt: new Date(Date.now() + 60000).toISOString() },
  }, { fromHub: false, serverFrame: false });
  assert.equal(copilotStartCalls, 0);

  // Server-frame copilot.auth_start is accepted.
  await bridge.handleEnvelope({
    type: 'copilot.auth_start',
    hostId: 'host-1',
    payload: { hostId: 'host-1', operationId: 'op-real', expiresAt: new Date(Date.now() + 60000).toISOString() },
  }, { fromHub: true, serverFrame: true });
  assert.equal(copilotStartCalls, 1);

  // Turn auth failure propagates authRequired and force-probes bound GitHub profile.
  await bridge._runTurn({
    type: 'turn.start',
    hostId: 'host-1',
    sessionId: 'sess-1',
    turnId: 't_1',
    payload: {
      prompt: 'hello',
      reportFailureToHub: true,
      githubContext: { repo: 'example-org/web-agent-hub', profileId: 'example-owner' },
      githubBindings: { 'example-org/*': { profileId: 'example-owner' } },
    },
  });
  await new Promise((r) => setTimeout(r, 30));

  const turnError = published.find((e) => e.type === 'turn.error');
  assert.deepEqual(turnError?.payload?.authRequired, { kind: 'copilot' });

  const persistedFailure = posted.find((p) => p.url?.endsWith('/api/sessions/sess-1/messages'));
  assert.deepEqual(persistedFailure?.body?.authRequired, { kind: 'copilot' });

  assert.ok(probeCalls.some((c) => c?.force === true && c?.profileIds?.includes('example-owner')));
  const statusPosts = posted.filter((p) => p.url?.endsWith('/api/github-auth/hosts/host-1/status'));
  assert.ok(statusPosts.some((p) => p.body.profileId === 'example-owner' && p.body.status === 'auth_required'));

  // DSH adapter without copilotAuthController reports unsupported_adapter cleanly.
  const dshPosts = [];
  const dshBridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'dsh-1',
    hostToken: 'tok',
    displayName: 'DSH Host',
    adapterType: 'dsh',
    runner: { async runTurn() { return { text: 'ok' }; } },
    fetchImpl: async (url, opts) => {
      dshPosts.push({ url: String(url), body: JSON.parse(opts.body) });
      return { ok: true, status: 200 };
    },
  });
  t.after(() => dshBridge.stop());
  await dshBridge.handleEnvelope({
    type: 'copilot.auth_start',
    hostId: 'dsh-1',
    payload: { hostId: 'dsh-1', operationId: 'op-dsh', expiresAt: new Date(Date.now() + 60000).toISOString() },
  }, { fromHub: true, serverFrame: true });
  assert.equal(dshPosts.length, 1);
  assert.equal(dshPosts[0].body.status, 'failed');
  assert.equal(dshPosts[0].body.error, 'unsupported_adapter');
});
