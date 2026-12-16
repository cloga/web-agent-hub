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
  test(`runner (${engine}) never leaks ambient gh tokens into isolated GH_CONFIG_DIR env and marks sign-in errors authRequired`, async (t) => {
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
    class FakeClient {
      constructor(options) { captures.push(options); }
      async start() { throw new Error('This session is not signed in.'); }
      async stop() {}
    }

    const runner = createCopilotRunner({
      engine,
      sessionMapPath: '',
      copilotBin: 'fake-copilot',
      sdkLoader: async () => ({ CopilotClient: FakeClient }),
      spawnImpl(_bin, _args, options) {
        captures.push(options);
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => true;
        setImmediate(() => child.emit('error', new Error('This session is not signed in.')));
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
    assert.equal(captures[0].env.COPILOT_GITHUB_TOKEN, undefined);
  });
}

test('askPool invalidateIdle retires busy clients upon release so post-login asks get fresh clients', async () => {
  const { createAskClientPool } = await import('../src/ask-client-pool.mjs');
  const destroyed = [];
  let seq = 0;
  const pool = createAskClientPool({ destroy: (c) => { destroyed.push(c.id); } });
  const lease1 = await pool.acquire('k', () => ({ id: ++seq }));
  await pool.invalidateIdle();
  assert.deepEqual(destroyed, []);
  await lease1.release(true);
  assert.deepEqual(destroyed, [1]);
  const lease2 = await pool.acquire('k', () => ({ id: ++seq }));
  assert.equal(lease2.reused, false);
  assert.equal(lease2.client.id, 2);
  await lease2.release(true);
  await pool.stop();
});

test('parseCopilotDeviceCode requires validated github.com or single-label *.ghe.com URI plus code context', () => {
  const parsed = parseCopilotDeviceCode(
    '\x1b[32mOpen https://github.com/login/device and enter code \x1b[1mABCD-1234\x1b[0m\n',
  );
  assert.deepEqual(parsed, {
    verificationUri: 'https://github.com/login/device',
    userCode: 'ABCD-1234',
  });

  const enterprise = parseCopilotDeviceCode('Visit https://acme.ghe.com/login/device\nFirst copy your one-time code: WXYZ-9876');
  assert.deepEqual(enterprise, {
    verificationUri: 'https://acme.ghe.com/login/device',
    userCode: 'WXYZ-9876',
  });

  // Rejects bare XXXX-XXXX without URI or code context, and rejects arbitrary HTTPS / malformed hosts.
  assert.equal(parseCopilotDeviceCode('WARN-1234 something happened'), null);
  assert.equal(parseCopilotDeviceCode('Open https://github.com/login/device then WARN-1234'), null);
  assert.equal(parseCopilotDeviceCode('Open https://evil.attacker.com/login/device and enter code ABCD-1234'), null);
  assert.equal(parseCopilotDeviceCode('First copy your one-time code: ABCD-1234'), null);

  assert.equal(isValidCopilotVerificationUri('http://github.com/login/device'), false);
  assert.equal(isValidCopilotVerificationUri('https://github.com/login/device?evil=1'), false);
  assert.equal(isValidCopilotVerificationUri('https://github.com/other'), false);
  assert.equal(isValidCopilotVerificationUri('https://evil.attacker.com/login/device'), false);
  assert.equal(isValidCopilotVerificationUri('https://a..b.ghe.com/login/device'), false);
  assert.equal(isValidCopilotVerificationUri('https://sub.sub.ghe.com/login/device'), false);
  assert.equal(isValidCopilotVerificationUri('https://acme.ghe.com/login/device'), true);
  assert.equal(isValidCopilotVerificationUri('https://github.com/login/device'), true);

  const cleanEnv = copilotLoginChildEnvironment({
    PATH: '/usr/bin',
    GH_CONFIG_DIR: '/isolated',
    GH_TOKEN: 'secret',
    COPILOT_GITHUB_TOKEN: 'secret2',
    COPILOT_HUB_HOST_TOKEN: 'secret3',
    COPILOT_HOME: '/old-home',
  }, '/custom-copilot-home');
  assert.equal(cleanEnv.GH_CONFIG_DIR, undefined);
  assert.equal(cleanEnv.GH_TOKEN, undefined);
  assert.equal(cleanEnv.COPILOT_GITHUB_TOKEN, undefined);
  assert.equal(cleanEnv.COPILOT_HUB_HOST_TOKEN, undefined);
  assert.equal(cleanEnv.COPILOT_HOME, '/custom-copilot-home');
  assert.equal(cleanEnv.GH_PROMPT_DISABLED, '1');
});

test('createCopilotDeviceAuthController forwards configDir, awaits cancelling child before retry, and fails closed on unconfirmed termination', async () => {
  const events = [];
  const launchedEnvs = [];
  let succeededCalls = 0;
  let resolveChild;
  let cancelledCount = 0;
  let nextTerminationUnconfirmed = false;

  const controller = createCopilotDeviceAuthController({
    configDir: '/worker-copilot-config',
    resolveLoginBin: () => 'C:\\tools\\copilot.exe',
    launch(_args, { onData, env }) {
      launchedEnvs.push(env);
      const completion = new Promise((resolve) => {
        resolveChild = resolve;
      });
      setImmediate(() => {
        onData('WARN-9999 banner\n');
        onData('Please open https://github.com/login/device and enter code QWER-5678\n');
      });
      return {
        cancel() {
          cancelledCount += 1;
          const unconfirmed = nextTerminationUnconfirmed;
          setTimeout(() => resolveChild({ code: null, timedOut: false, terminationUnconfirmed: unconfirmed }), 25);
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
  assert.equal(launchedEnvs[0].COPILOT_HOME, '/worker-copilot-config');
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

  // Immediate retry while prior cancelled child is exiting awaits clean exit instead of spurious host_busy.
  const op2 = controller.startDeviceCodeLogin({ operationId: 'op-2', expiresAt });
  await new Promise((r) => setTimeout(r, 15));
  void controller.cancel({ operationId: 'op-2', expiresAt });
  const op3 = controller.startDeviceCodeLogin({ operationId: 'op-3', expiresAt });
  await op2;
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(events.some((e) => e.operationId === 'op-3' && e.status === 'code_ready'));
  nextTerminationUnconfirmed = true;
  await controller.cancel({ operationId: 'op-3', expiresAt });
  await op3;
  assert.equal(cancelledCount, 2);

  // After unconfirmed termination, host fails closed with host_busy.
  await controller.startDeviceCodeLogin({ operationId: 'op-after-unconfirmed', expiresAt });
  assert.equal(events.at(-1).operationId, 'op-after-unconfirmed');
  assert.equal(events.at(-1).error, 'host_busy');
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

  // 401 Unauthorized: Bad credentials through real createCopilotRunner + bridge classifies as github (not copilot).
  const ghPublished = [];
  class Auth401Client {
    async start() { throw new Error('HTTP 401 Unauthorized: Bad credentials'); }
    async stop() {}
  }
  const ghRunner = createCopilotRunner({
    engine: 'sdk',
    sessionMapPath: '',
    copilotBin: 'fake-copilot',
    startupMaxRetries: 0,
    sdkLoader: async () => ({ CopilotClient: Auth401Client }),
  });
  const ghBridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'host-gh',
    hostToken: 'tok',
    displayName: 'Host GH',
    adapterType: 'copilot-cli',
    workspacesBaseRoot: homeDir,
    runner: ghRunner,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  });
  t.after(() => ghBridge.stop());
  ghBridge.publishToSession = (sid, type, turnId, payload) => {
    ghPublished.push({ sid, type, turnId, payload });
  };
  await ghBridge._runTurn({
    type: 'turn.start',
    hostId: 'host-gh',
    sessionId: 'sess-gh',
    turnId: 't_gh_1',
    payload: { prompt: 'hi', reportFailureToHub: false, member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' } },
  });
  const ghErr = ghPublished.find((e) => e.type === 'turn.error');
  assert.deepEqual(ghErr?.payload?.authRequired, { kind: 'github' });
  assert.doesNotMatch(ghErr?.payload?.message || '', /Copilot CLI 尚未登录/);
});

test('createCopilotDeviceAuthController honors cancel and dispose arriving during cancel settle wait', async () => {
  const expiresAt = new Date(Date.now() + 60_000).toISOString();

  // Case A: cancel(op2) arrives while op2 awaits op1 cancellation -> op2 emits cancelled without launching.
  {
    const events = [];
    let launches = 0;
    let resolveOp1;
    const controller = createCopilotDeviceAuthController({
      resolveLoginBin: () => 'C:\\tools\\copilot.exe',
      launch() {
        launches += 1;
        return {
          cancel() { setTimeout(() => resolveOp1({ code: null, timedOut: false }), 40); },
          completion: new Promise((resolve) => { resolveOp1 = resolve; }),
        };
      },
      emit: async (ev) => { events.push(ev); },
    });
    const op1 = controller.startDeviceCodeLogin({ operationId: 'op-a1', expiresAt });
    await new Promise((r) => setTimeout(r, 10));
    void controller.cancel({ operationId: 'op-a1', expiresAt });
    const op2 = controller.startDeviceCodeLogin({ operationId: 'op-a2', expiresAt });
    await new Promise((r) => setTimeout(r, 10));
    await controller.cancel({ operationId: 'op-a2', expiresAt });
    await Promise.all([op1, op2]);
    assert.equal(launches, 1);
    assert.ok(events.some((e) => e.operationId === 'op-a2' && e.status === 'cancelled'));
    controller.dispose();
  }

  // Case B: dispose() arrives while op2 awaits op1 cancellation -> op2 exits without launching.
  {
    let launches = 0;
    let resolveOp1;
    const controller = createCopilotDeviceAuthController({
      resolveLoginBin: () => 'C:\\tools\\copilot.exe',
      launch() {
        launches += 1;
        return {
          cancel() { setTimeout(() => resolveOp1({ code: null, timedOut: false }), 40); },
          completion: new Promise((resolve) => { resolveOp1 = resolve; }),
        };
      },
    });
    const op1 = controller.startDeviceCodeLogin({ operationId: 'op-b1', expiresAt });
    await new Promise((r) => setTimeout(r, 10));
    void controller.cancel({ operationId: 'op-b1', expiresAt });
    const op2 = controller.startDeviceCodeLogin({ operationId: 'op-b2', expiresAt });
    await new Promise((r) => setTimeout(r, 10));
    controller.dispose();
    await Promise.all([op1, op2]);
    assert.equal(launches, 1);
  }
});
