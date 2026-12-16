import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  validateAzureProfileId, resolveAzureProfile, resolveAzureConfigDir, probeAzureAuth,
  createAzureAuthController, annotateAzurePrompt, resolveAzExecutable, parseAzureDeviceCode,
} from '../../shared/azureAuth.mjs';
import { azureChildEnvironment, launchAzureProcess } from '../../shared/azureProcess.mjs';
import { createCopilotRunner } from '../src/runner.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';

const uuid = '11111111-2222-3333-4444-555555555555';
function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-azure-test-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  return homeDir;
}

test('strict IDs and physical profiles reject traversal and junction escapes', (t) => {
  const homeDir = fixture(t);
  for (const id of ['default', 'team-1', 'a_b']) assert.equal(validateAzureProfileId(id), true);
  for (const id of ['', '../x', 'UPPER', 'a/b', 'a\\b', 'x'.repeat(33), ' a']) assert.equal(validateAzureProfileId(id), false);
  assert.equal(resolveAzureConfigDir('default', { baseDir: homeDir }), path.join(homeDir, '.azure'));
  const named = resolveAzureProfile('team-1', { homeDir, create: true });
  assert.equal(named.configDir, path.join(homeDir, '.web-agent-hub', 'azure-profiles', 'team-1'));
  const outside = path.join(homeDir, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(homeDir, '.web-agent-hub', 'azure-profiles', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => resolveAzureConfigDir('linked', { baseDir: homeDir }), /profile/i);
});

test('probe is bounded, strips ANSI/secrets, caches TTL and discovers valid profiles', async (t) => {
  const homeDir = fixture(t);
  resolveAzureProfile('team', { homeDir, create: true });
  let calls = 0;
  const execute = async (args, configDir) => {
    calls++;
    assert.deepEqual(args, ['account', 'list', '--output', 'json']);
    assert.ok(configDir.startsWith(homeDir));
    return JSON.stringify(Array.from({ length: 14 }, (_, i) => ({
      id: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`,
      name: '\u001b[31mSafe\u001b[0m', tenantId: uuid, isDefault: i === 12,
      accessToken: 'SECRET', user: { name: 'alice@example.com', password: 'PRIVATE' },
    })));
  };
  const cache = {};
  const result = await probeAzureAuth({ homeDir, execute, cache });
  assert.equal(result.profiles.length, 2);
  assert.equal(result.profiles[0].subscriptions.length, 10);
  assert.equal(result.profiles[0].subscriptionId, '00000000-0000-0000-0000-000000000012');
  assert.equal(result.profiles[0].subscriptionName, 'Safe');
  assert.doesNotMatch(JSON.stringify(result), /(?:SECRET|PRIVATE|accessToken|\\u001b)/);
  await probeAzureAuth({ homeDir, execute, cache });
  assert.equal(calls, 2);
  await probeAzureAuth({ homeDir, execute, cache, force: true });
  assert.equal(calls, 4);
});

test('probe coalesces in-flight requests and never returns raw failure output', async (t) => {
  const homeDir = fixture(t), cache = {};
  let calls = 0, release;
  const execute = async () => { calls++; await new Promise((r) => { release = r; }); throw new Error('Bearer SECRET'); };
  const a = probeAzureAuth({ homeDir, execute, cache });
  const b = probeAzureAuth({ homeDir, execute, cache });
  release();
  const [first, second] = await Promise.all([a, b]);
  assert.equal(calls, 1);
  assert.deepEqual(first, second);
  assert.equal(first.profiles[0].status, 'error');
  assert.ok(first.profiles[0].error.length <= 160);
  assert.doesNotMatch(JSON.stringify(first), /Bearer|SECRET/);
});

test('Windows az.cmd discovery supports ProgramFiles fallback and bundled Python', () => {
  const root = 'C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2';
  const files = new Set([`${root}\\wbin\\az.cmd`, `${root}\\python.exe`]);
  const fsImpl = { statSync(p) { if (!files.has(p)) throw new Error(); return { isFile: () => true }; }, accessSync() {} };
  const exe = resolveAzExecutable({ platform: 'win32', env: { ProgramFiles: 'C:\\Program Files', PATH: '' }, fsImpl });
  assert.equal(exe.command, `${root}\\python.exe`);
  assert.deepEqual(exe.prefix, ['-m', 'azure.cli']);
});

test('prompt and child environment scope Azure without changing inherited defaults', (t) => {
  const homeDir = fixture(t), before = process.env.AZURE_CONFIG_DIR;
  const prompt = annotateAzurePrompt('deploy', { profileId: 'team', subscriptionId: uuid }, { homeDir });
  assert.ok(prompt.includes(JSON.stringify(path.join(homeDir, '.web-agent-hub', 'azure-profiles', 'team'))));
  assert.match(prompt, /NEVER run az account set/);
  const inherited = { Azure_Config_Dir: 'unsafe', Path: 'unchanged' };
  const child = azureChildEnvironment('isolated', inherited);
  assert.equal(child.AZURE_CONFIG_DIR, 'isolated');
  assert.equal(child.Azure_Config_Dir, undefined);
  assert.equal(inherited.Azure_Config_Dir, 'unsafe');
  assert.equal(process.env.AZURE_CONFIG_DIR, before);
  assert.throws(() => annotateAzurePrompt('deploy', { profileId: '../x' }, { homeDir }));
});

test('heartbeat does not await a stuck probe while management stays available', async (t) => {
  const homeDir = fixture(t);
  let heartbeat;
  const controller = createAzureAuthController({ homeDir, execute: () => new Promise(() => {}) });
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example', hostId: 'host1', hostToken: 'token',
    azureAuthController: controller,
    fetchImpl: async (_url, init) => { heartbeat = JSON.parse(init.body); return { ok: true }; },
  });
  t.after(() => bridge.stop());
  await bridge.sendHeartbeat();
  assert.deepEqual(heartbeat.azureAuth.profiles, []);
  assert.equal(typeof controller.startDeviceCodeLogin, 'function');
  assert.equal(typeof controller.action, 'function');
});

test('device login streams only an allowlisted code and cancellation waits for termination', async (t) => {
  const homeDir = fixture(t), reports = [];
  let launchOptions, complete, cancelled = false;
  const controller = createAzureAuthController({
    homeDir, emit: async (status) => reports.push(status), execute: async () => '[]',
    launch(_args, options) {
      launchOptions = options;
      return { completion: new Promise((resolve) => { complete = resolve; }),
        cancel() { cancelled = true; complete({ code: null, cancelled: true }); } };
    },
  });
  t.after(() => controller.dispose());
  const running = controller.startDeviceCodeLogin({ operationId: uuid, profileId: 'team' });
  await new Promise(setImmediate);
  launchOptions.onData('To sign in, use https://microsoft.com/device');
  launchOptions.onData('login and enter the code ABCD12345 to authenticate. Bearer SECRET');
  await new Promise(setImmediate);
  assert.equal(reports.at(-1).status, 'code_ready');
  assert.equal(reports.at(-1).userCode, 'ABCD12345');
  assert.equal(launchOptions.env.AZURE_CONFIG_DIR, resolveAzureConfigDir('team', { baseDir: homeDir }));
  assert.equal(controller.cancel({ operationId: uuid, profileId: 'team' }), true);
  await running;
  assert.equal(cancelled, true);
  assert.equal(reports.at(-1).status, 'cancelled');
  assert.doesNotMatch(JSON.stringify(reports), /SECRET|Bearer|stdout|accessToken/);
});

test('management never mutates the native default profile or accepts traversal', async (t) => {
  const controller = createAzureAuthController({ homeDir: fixture(t), execute: async () => assert.fail('must not execute') });
  t.after(() => controller.dispose());
  for (const profileId of ['default', '../escape', 'a\\b']) {
    await assert.rejects(controller.startDeviceCodeLogin({ operationId: uuid, profileId }));
    for (const action of ['logout', 'set-subscription']) {
      await assert.rejects(controller.action({ operationId: uuid, profileId, action, subscriptionId: uuid }));
    }
  }
});

test('Device Code parser rejects untrusted or credential-bearing URLs', () => {
  for (const uri of ['https://evil.test/devicelogin', 'https://microsoft.com.evil.test/devicelogin',
    'https://microsoft.com/devicelogin?token=SECRET', 'https://login.microsoftonline.com/evil',
    'https://user:pass@' + 'microsoft.com/devicelogin']) {
    assert.equal(parseAzureDeviceCode(`Open ${uri} and enter the code ABCD12345`), null);
  }
  assert.deepEqual(parseAzureDeviceCode('\u001b[33mOpen https://aka.ms/devicelogin and enter the code ABCD12345 to authenticate.\u001b[0m'),
    { verificationUri: 'https://aka.ms/devicelogin', userCode: 'ABCD12345' });
  assert.equal(parseAzureDeviceCode('Open https://aka.ms/devicelogin and enter the code ABCD12'), null);
});

test('Device Code waits for the trailing delimiter across arbitrary stream chunks', async (t) => {
  const reports = [];
  let settings, finish;
  const controller = createAzureAuthController({ homeDir: fixture(t), emit: async (state) => reports.push(state),
    launch(_args, options) {
      settings = options;
      return { completion: new Promise((resolve) => { finish = resolve; }), cancel() { finish({ code: null, cancelled: true }); } };
    } });
  t.after(() => controller.dispose());
  const running = controller.startDeviceCodeLogin({ operationId: uuid, profileId: 'team' });
  await new Promise(setImmediate);
  settings.onData('Open https://microsoft.com/devicelogin and enter the code ABCD12');
  await new Promise(setImmediate);
  assert.equal(reports.at(-1).status, 'pending');
  settings.onData('345');
  await new Promise(setImmediate);
  assert.equal(reports.at(-1).status, 'pending');
  settings.onData(' to authenticate.');
  await new Promise(setImmediate);
  assert.equal(reports.at(-1).userCode, 'ABCD12345');
  controller.cancel({ operationId: uuid, profileId: 'team' });
  await running;
});

for (const adapterType of ['copilot', 'dsh']) {
  test(`shared ${adapterType} cancellation can overtake a delayed start-claim response`, async (t) => {
    let releaseClaim, reachedClaim;
    const claimed = new Promise((resolve) => { reachedClaim = resolve; }), statuses = [];
    const bridge = new WebAgentHubBridge({
      adapterType, hubUrl: 'https://hub.example', hostId: 'host1', hostToken: 'token',
      azureAuthOptions: { homeDir: fixture(t), launch() { assert.fail('cancelled login must never spawn'); } },
      fetchImpl: async (url, init) => {
        if (url.includes('/command?')) {
          const type = new URL(url).searchParams.get('type');
          if (type === 'azure.auth_start') { reachedClaim(); await new Promise((resolve) => { releaseClaim = resolve; }); }
          return { ok: true, json: async () => ({ command: { type, payload: { operationId: uuid, profileId: 'team' } } }) };
        }
        statuses.push(JSON.parse(init.body));
        return { ok: true };
      },
    });
    t.after(() => bridge.stop());
    const payload = { operationId: uuid, profileId: 'team' };
    const starting = bridge.handleEnvelope({ type: 'azure.auth_start', payload });
    await claimed;
    assert.equal(await bridge.handleEnvelope({ type: 'azure.auth_cancel', payload }), true);
    releaseClaim();
    await starting;
    assert.equal(statuses.at(-1).status, 'cancelled');
  });

  test(`shared ${adapterType} sibling refresh replaces a cached snapshot and sends it without signing in`, async (t) => {
    const homeDir = fixture(t), heartbeats = [], probes = [];
    const { configDir } = resolveAzureProfile('team', { homeDir, create: true });
    const type = 'azure.auth_refresh', payload = { operationId: uuid, profileId: 'team' };
    const env = { type, hostId: 'host1', payload };
    let active = false;
    const bridge = new WebAgentHubBridge({
      adapterType, hubUrl: 'https://hub.example', hostId: 'host1', hostToken: 'token',
      azureAuthOptions: { homeDir, execute: async (args, dir) => {
        assert.deepEqual(args, ['account', 'list', '--output', 'json']);
        probes.push(dir);
        return dir === configDir && active ? JSON.stringify([{ id: uuid, tenantId: uuid, isDefault: true }]) : '[]';
      } },
      fetchImpl: async (url, init) => {
        if (url.includes('/command?')) return { ok: true, json: async () => ({ command: { type, payload } }) };
        assert.ok(url.endsWith('/heartbeat'));
        heartbeats.push(JSON.parse(init.body));
        return { ok: true };
      },
    });
    t.after(() => bridge.stop());
    await bridge.azureAuth.refresh();
    assert.equal(bridge.azureAuth.getCached().profiles.find((item) => item.profileId === 'team').status, 'auth_required');
    const before = probes.length;
    active = true;
    await bridge.handleEnvelope(env);
    assert.equal(probes.length, before, 'a group message cannot trigger a probe');
    await Promise.all([bridge.handleEnvelope(env, { fromHub: true }), bridge.handleEnvelope(env, { fromHub: true })]);
    await new Promise(setImmediate);
    assert.equal(probes.length, before + 2, 'one forced probe of default and the named profile');
    assert.equal(heartbeats.length, 1);
    assert.equal(heartbeats[0].azureAuth.profiles.find((item) => item.profileId === 'team').subscriptionId, uuid);
  });
}

test('named subscription/logout/refresh actions force snapshots without touching native defaults', async (t) => {
  const homeDir = fixture(t), calls = [], reports = [];
  resolveAzureProfile('work', { homeDir, create: true });
  let loggedOut = false;
  const controller = createAzureAuthController({
    homeDir, emit: async (status) => reports.push(status),
    execute: async (args, dir) => {
      calls.push({ args, dir });
      if (args[0] === 'logout') loggedOut = true;
      return JSON.stringify(loggedOut ? [] : [{ id: uuid, tenantId: uuid, name: 'Work', isDefault: true }]);
    },
  });

  t.after(() => controller.dispose());
  for (const [i, action] of ['set-subscription', 'refresh', 'logout'].entries()) {
    await controller.action({ operationId: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`,
      profileId: 'work', action, subscriptionId: uuid });
    assert.equal(reports.at(-1).status, 'succeeded');
  }
  assert.equal(reports.at(-1).profile.status, 'auth_required');
  for (const call of calls.filter(({ args }) => args[0] === 'logout' || args[1] === 'set')) {
    assert.equal(call.dir, resolveAzureConfigDir('work', { baseDir: homeDir }));
  }
  assert.deepEqual(calls.find(({ args }) => args[1] === 'set').args, ['account', 'set', '--subscription', uuid]);
  assert.ok(calls.filter(({ args }) => args[1] === 'list').length >= 6);
});

test('cancelling refresh terminates every owned probe before reporting cancellation', async (t) => {
  const homeDir = fixture(t), children = [], reports = [];
  resolveAzureProfile('work', { homeDir, create: true });
  const controller = createAzureAuthController({
    homeDir, executable: { command: 'fake-az' }, emit: async (state) => reports.push(state),
    launch() {
      let finish;
      const child = { completion: new Promise((resolve) => { finish = resolve; }), cancelled: false,
        cancel() { this.cancelled = true; finish({ code: null, cancelled: true }); } };
      children.push(child);
      return child;
    },
  });
  t.after(() => controller.dispose());
  const running = controller.action({ operationId: uuid, profileId: 'work', action: 'refresh' });
  await new Promise(setImmediate);
  assert.equal(children.length, 2);
  controller.cancel({ operationId: uuid, profileId: 'work' });
  assert.ok(children.every((child) => child.cancelled));
  await running;
  assert.equal(reports.at(-1).status, 'cancelled');
});

test('an unconfirmed refresh tree keeps its profile quarantined', async (t) => {
  const homeDir = fixture(t), reports = [];
  resolveAzureProfile('work', { homeDir, create: true });
  let launches = 0;
  const controller = createAzureAuthController({
    homeDir, executable: { command: 'fake-az' }, emit: async (state) => reports.push(state),
    launch() { launches++; return { completion: Promise.resolve({ code: null, terminationUnconfirmed: true }), cancel() {} }; },
  });
  t.after(() => controller.dispose());
  await controller.action({ operationId: uuid, profileId: 'work', action: 'refresh' });
  assert.equal(reports.at(-1).status, 'failed');
  const previous = launches;
  await assert.rejects(controller.action({ operationId: '22222222-2222-2222-2222-222222222222', profileId: 'work', action: 'refresh' }), /busy|termination/i);
  assert.equal(launches, previous);
});

for (const cancelledProfile of ['alpha', 'beta']) {
  test(`concurrent forced refreshes isolate ${cancelledProfile} cancellation across profiles`, async (t) => {
    const homeDir = fixture(t), children = [], reports = [];
    for (const profileId of ['alpha', 'beta']) resolveAzureProfile(profileId, { homeDir, create: true });
    const controller = createAzureAuthController({
      homeDir, executable: { command: 'fake-az' }, emit: async (state) => reports.push(state),
      launch() {
        let finish;
        const child = { completion: new Promise((resolve) => { finish = resolve; }), cancelled: false,
          succeed() { finish({ code: 0, stdout: '[]' }); },
          cancel() { this.cancelled = true; finish({ code: null, cancelled: true }); } };
        children.push(child);
        return child;
      },
    });
    t.after(() => controller.dispose());
    const requests = ['alpha', 'beta'].map((profileId, i) => ({
      operationId: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`, profileId, action: 'refresh',
    }));
    const [alpha, beta] = requests.map((request) => controller.action(request));
    await new Promise(setImmediate);
    assert.equal(children.length, 3);
    controller.cancel(requests.find((request) => request.profileId === cancelledProfile));
    if (cancelledProfile === 'alpha') {
      assert.ok(children.every((child) => child.cancelled));
    } else {
      assert.ok(children.every((child) => !child.cancelled));
      for (const child of children) child.succeed();
    }
    await alpha;
    await new Promise(setImmediate);
    const betaChildren = children.slice(3);
    assert.ok(betaChildren.every((child) => !child.cancelled));
    for (const child of betaChildren) child.succeed();
    await beta;
    for (const request of requests) {
      assert.equal(reports.filter((state) => state.operationId === request.operationId).at(-1).status,
        request.profileId === cancelledProfile ? 'cancelled' : 'succeeded');
    }
    assert.equal(children.length, cancelledProfile === 'alpha' ? 6 : 3);
  });
}

test('login timeout and process failure return fixed terminal states without raw output', async (t) => {
  for (const result of [{ code: null, timedOut: true }, { code: 1, stdout: 'Bearer SECRET' }]) {
    const reports = [];
    const controller = createAzureAuthController({ homeDir: fixture(t), emit: async (state) => reports.push(state),
      launch: () => ({ completion: Promise.resolve(result), cancel() {} }) });
    t.after(() => controller.dispose());
    await controller.startDeviceCodeLogin({ operationId: uuid, profileId: 'team' });
    assert.equal(reports.at(-1).status, result.timedOut ? 'timed_out' : 'failed');
    assert.doesNotMatch(JSON.stringify(reports), /Bearer|SECRET|stdout/);
  }
});

for (const adapterType of ['copilot', 'dsh']) {
  test(`shared ${adapterType} management claims stored commands instead of browser payload and refreshes heartbeat`, async (t) => {
    const homeDir = fixture(t), calls = [], statuses = [];
    const bridge = new WebAgentHubBridge({
      adapterType, hubUrl: 'https://hub.example', hostId: 'host1', hostToken: 'token',
      azureAuthOptions: { homeDir, execute: async () => '[]' },
      fetchImpl: async (url, init) => {
        calls.push(url);
        if (url.includes('/command?')) return { ok: true, json: async () => ({ command: {
          type: 'azure.auth_action', payload: { operationId: uuid, profileId: 'team', action: 'refresh' },
        } }) };
        if (url.endsWith('auth-status')) statuses.push(JSON.parse(init.body));
        return { ok: true };
      },
    });
    resolveAzureProfile('team', { homeDir, create: true });
    t.after(() => bridge.stop());
    await bridge.handleEnvelope({ type: 'azure.auth_action', payload: { operationId: uuid, profileId: 'team', action: 'logout' } });
    await new Promise(setImmediate);
    assert.equal(statuses.at(-1).status, 'succeeded');
    assert.ok(calls.some((url) => url.endsWith('/heartbeat')));
    await assert.rejects(bridge.handleEnvelope({ hostId: 'other', type: 'azure.auth_start', payload: { operationId: uuid, profileId: 'team' } }), /authorization/);
  });
}

test('Azure-bound SDK turns own a child environment and stop on startup failure', async (t) => {
  const homeDir = fixture(t), before = process.env.AZURE_CONFIG_DIR;
  let captured, stopped = false;
  class Client {
    constructor(options) { captured = options; }
    async start() { throw new Error('startup failure'); }
    async stop() { stopped = true; }
  }
  const runner = createCopilotRunner({ engine: 'sdk', sessionMapPath: '', sdkLoader: async () => ({ CopilotClient: Client }) });
  await assert.rejects(runner.runTurn({
    sessionId: 'azure-sdk', prompt: 'deploy', azureConfigDir: homeDir,
    workspaceDir: homeDir, member: { role: 'owner' }, onDelta() {}, onTool() {},
  }), /startup failure/);
  assert.equal(captured.env.AZURE_CONFIG_DIR, homeDir);
  assert.equal(captured.connection.kind, 'stdio');
  assert.equal(stopped, true);
  assert.equal(process.env.AZURE_CONFIG_DIR, before);
});

for (const adapterType of ['copilot', 'dsh']) {
  test(`shared ${adapterType} normal and work-order turns use host-authorized context`, async (t) => {
    const homeDir = fixture(t), prompts = [];
    let registered;
    const bridge = new WebAgentHubBridge({
      adapterType, hubUrl: 'https://hub.example', hostId: 'host1', hostToken: 'token',
      azureAuthOptions: { homeDir, execute: async () => '[]' }, workspacesMap: { owner: homeDir },
      runTurnPreflightImpl: async () => ({ ok: true, githubTaskContext: null }),
      fetchImpl: async () => ({ ok: true, text: async () => '{}', json: async () => ({ azureContext: registered.payload.azureContext, envelope: registered }) }),
      runner: { async runTurn(context) { prompts.push(context); return { text: '' }; } },
    });
    t.after(() => bridge.stop());
    bridge.publishToSession = () => {};
    for (const suffix of ['normal', 'workorder']) {
      registered = {
        type: 'turn.start', sessionId: `s-${suffix}`, turnId: `t-${suffix}`,
        payload: { prompt: 'deploy safely', ...(suffix === 'workorder' ? { workOrderId: 'wo-1' } : {}),
          member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' },
          azureContext: { profileId: 'team', subscriptionId: uuid } },
      };
      await bridge.handleEnvelope({ ...registered, payload: { ...registered.payload, prompt: 'spoofed', azureContext: { profileId: 'spoofed' } } });
    }
    assert.equal(prompts.length, 2);
    for (const context of prompts) {
      assert.equal(context.azureConfigDir, path.join(homeDir, '.web-agent-hub', 'azure-profiles', 'team'));
      assert.equal(context.azureSubscriptionId, uuid);
      assert.ok(context.prompt.startsWith('deploy safely'));
    }
  });

  test(`shared ${adapterType} does not run a cancelled turn after late Azure authorization`, async (t) => {
    const homeDir = fixture(t);
    const requested = Promise.withResolvers();
    const response = Promise.withResolvers();
    const azureContext = { profileId: 'team', subscriptionId: uuid };
    const scope = { hostId: 'host1', sessionId: 'session', turnId: 'recovery' };
    const envelope = {
      type: 'turn.start', ...scope,
      payload: {
        prompt: 'Resume work', workOrderId: 'wo-1',
        member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner' }, azureContext,
      },
    };
    const runner = t.mock.fn(async () => ({ text: '' }));
    const bridge = new WebAgentHubBridge({
      adapterType, hubUrl: 'https://hub.example', hostId: 'host1', hostToken: 'token',
      azureAuthOptions: { homeDir, execute: async () => '[]' }, workspacesMap: { owner: homeDir },
      fetchImpl: async (url) => {
        if (new URL(url).pathname === '/api/hosts/azure/task-context') {
          requested.resolve();
          return response.promise;
        }
        return { ok: true, text: async () => '{}' };
      },
      runner: { runTurn: runner },
    });
    t.after(() => bridge.stop());
    bridge.publishToSession = () => {};

    const starting = bridge.handleEnvelope(envelope, { fromHub: true });
    await requested.promise;
    await bridge.handleEnvelope({ type: 'turn.cancel', ...scope }, { fromHub: true });
    response.resolve({ ok: true, json: async () => ({ envelope, azureContext }) });
    await starting;

    assert.equal(runner.mock.callCount(), 0);
    assert.equal(bridge.hasActiveWork(), false);
  });
}

test('steering cannot retain an isolated environment after a binding is removed', async (t) => {
  const homeDir = fixture(t);
  let steered = false, cancelled = false;
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example', hostId: 'host1', hostToken: 'token',
    azureAuthOptions: { homeDir, execute: async () => '[]' },
    runner: { async steer() { steered = true; return true; } },
  });
  t.after(() => bridge.stop());
  bridge.publishToSession = () => {};
  bridge.activeSessionTurns.set('session', {
    sessionId: 'session', turnId: 'active', azureProfileId: 'team', cancel() { cancelled = true; },
  });
  await bridge.handleEnvelope({
    type: 'turn.start', sessionId: 'session', turnId: 'next',
    payload: { prompt: 'unbound task', deliveryMode: 'steer' },
  });
  assert.equal(steered, false);
  assert.equal(cancelled, true);
  assert.equal(bridge.sessionQueues.get('session')?.length, 1);
});

test('unregistered Azure contexts cannot select host credentials', async (t) => {
  const homeDir = fixture(t);
  let ran = false;
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example', hostId: 'host1', hostToken: 'token',
    azureAuthOptions: { homeDir, execute: async () => '[]' },
    fetchImpl: async () => ({ ok: false }), runner: { async runTurn() { ran = true; } },
  });
  t.after(() => bridge.stop());
  await assert.rejects(bridge.handleEnvelope({
    type: 'turn.start', sessionId: 'forged', turnId: 'forged',
    payload: { azureContext: { profileId: 'owner-profile' } },
  }), /authorization failed/i);
  assert.equal(ran, false);
});

test('bounded process cancellation confirms the owned Windows process tree', async () => {
  const spawned = [];
  const proc = launchAzureProcess(['account', 'list', '--output', 'json'], {
    executable: { command: 'fake-az', prefix: [] }, platform: 'win32', env: {},
    spawnImpl(command, args) {
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 1234;
      spawned.push({ command, args, child });
      return child;
    },
  });
  proc.cancel();
  assert.deepEqual(spawned[1].args, ['/PID', '1234', '/T', '/F']);
  spawned[0].child.emit('close', 1);
  spawned[1].child.emit('close', 0);
  assert.equal((await proc.completion).terminationUnconfirmed, false);
});
