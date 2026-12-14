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
}

const flushAzure = () => new Promise((resolve) => setImmediate(resolve));

function azureDeliveryFixture(t, adapterType, respond, { lifetime = 60_000, launchFixture } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 11, 14) });
  const payload = { operationId: uuid, profileId: 'team', expiresAt: new Date(Date.now() + lifetime).toISOString() };
  const posts = [], claims = [], processes = [];
  const bridge = new WebAgentHubBridge({
    adapterType: adapterType === 'copilot' ? 'copilot-cli' : adapterType,
    hubUrl: 'https://hub.example', hostId: 'host1', hostToken: 'fixture-token',
    azureAuthOptions: {
      homeDir: fixture(t), execute: async () => JSON.stringify([{ id: uuid, tenantId: uuid, isDefault: true }]),
      launch: launchFixture || ((_args, { onData }) => {
        let finish;
        const proc = { completion: new Promise((resolve) => { finish = resolve; }),
          showCode: () => onData('https://microsoft.com/devicelogin enter code FIXTURE1.'),
          finish: (code = 0) => finish({ code }),
          timeout: () => finish({ code: null, timedOut: true }),
          cancels: 0,
          cancel() { this.cancels++; finish({ code: null, cancelled: true }); } };
        processes.push(proc);
        return proc;
      }),
    },
    async fetchImpl(url, init) {
      if (url.endsWith('/auth-status')) {
        const state = JSON.parse(init.body);
        const call = { state, body: init.body, at: Date.now(), signal: init.signal, redirect: init.redirect };
        posts.push(call);
        return respond(call, posts);
      }
      const { pathname, searchParams } = new URL(url);
      assert.equal(pathname, '/api/hosts/azure/command');
      const type = searchParams.get('type');
      claims.push(type);
      return { ok: true, json: async () => ({ command: { type, payload } }) };
    },
  });
  bridge.sendHeartbeat = async () => {};
  t.after(() => bridge.stop());
  const command = (type) => bridge.handleEnvelope({ type, payload });
  const outcome = command('azure.auth_start').then(() => null, (error) => error);
  return { bridge, claims, posts, processes, outcome, cancel: () => command('azure.auth_cancel'),
    async tick(ms) { t.mock.timers.tick(ms); await flushAzure(); } };
}

for (const adapterType of ['copilot', 'dsh']) {
  for (const stage of ['pending', 'code_ready']) {
    test(`Azure status ${adapterType} retries a single ${stage} failure without restarting login`, async (t) => {
      const f = azureDeliveryFixture(t, adapterType, ({ state }, posts) => {
        if (state.status !== stage || posts.filter((post) => post.state.status === stage).length > 1) return { ok: true };
        if (stage === 'pending') return { status: 503 };
        throw new DOMException('Synthetic transport timeout', 'TimeoutError');
      });
      await flushAzure();
      if (stage === 'pending') assert.equal(f.processes.length, 0, 'pending must be acknowledged before launch');
      await f.tick(250);
      if (!f.processes.length) assert.ifError(await f.outcome);
      assert.equal(f.processes.length, 1);
      f.processes[0].showCode();
      await flushAzure();
      await f.tick(250);
      f.processes[0].finish();
      assert.ifError(await f.outcome);
      const attempts = f.posts.filter((post) => post.state.status === stage);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0].body, attempts[1].body);
      assert.equal(f.posts.at(-1).state.status, 'succeeded');
      assert.equal(f.processes[0].cancels, 0);
      assert.deepEqual(f.claims, ['azure.auth_start']);
    });
  }

  test(`Azure status ${adapterType} retries a committed terminal ACK without replaying login`, async (t) => {
    let stored;
    const f = azureDeliveryFixture(t, adapterType, ({ state }) => {
      if (state.status !== 'succeeded' || stored) return { ok: true };
      stored = state;
      throw new TypeError('Synthetic fetch failure', { cause: { code: 'ECONNRESET' } });
    });
    await flushAzure();
    f.processes[0].showCode();
    await flushAzure();
    f.processes[0].finish();
    await flushAzure();
    await f.tick(250);
    assert.ifError(await f.outcome);
    assert.deepEqual(f.posts.map(({ state }) => state.status), ['pending', 'code_ready', 'succeeded', 'succeeded']);
    assert.equal(f.posts[2].body, f.posts[3].body);
    assert.equal(stored.userCode, undefined);
    assert.equal(f.processes.length, 1);
    assert.deepEqual(f.claims, ['azure.auth_start']);
  });

  for (const [trigger, terminal] of [
    ['cancel', 'cancelled'], ['stop', 'cancelled'], ['process timeout', 'timed_out'],
    ['successful exit', 'succeeded'], ['failed exit', 'failed'],
  ]) {
    test(`Azure status ${adapterType} ${trigger} interrupts code backoff but delivers terminal status`, async (t) => {
      const f = azureDeliveryFixture(t, adapterType, ({ state }, posts) => {
        if (state.status === 'code_ready') {
          throw new TypeError('Synthetic lost ACK', { cause: { code: 'ECONNRESET' } });
        }
        if (state.status === terminal && posts.filter((post) => post.state.status === terminal).length === 1) {
          return { status: 408 };
        }
        return { ok: true };
      });
      await flushAzure();
      f.processes[0].showCode();
      await flushAzure();
      if (trigger === 'cancel') assert.equal(await f.cancel(), true);
      else if (trigger === 'stop') f.bridge.stop();
      else if (trigger === 'process timeout') f.processes[0].timeout();
      else f.processes[0].finish(trigger === 'successful exit' ? 0 : 1);
      await flushAzure();
      assert.deepEqual(f.posts.map(({ state }) => state.status), ['pending', 'code_ready', terminal]);
      await f.tick(250);
      assert.ifError(await f.outcome);
      assert.deepEqual(f.posts.map(({ state }) => state.status), ['pending', 'code_ready', terminal, terminal]);
      assert.equal(f.posts.at(-1).state.userCode, undefined);
      assert.equal(f.posts[1].signal.aborted, true);
      assert.equal(f.posts.at(-1).signal.aborted, false);
      assert.equal(f.processes.length, 1);
    });
  }
}

for (const [trigger, code, terminal] of [['clean exit', 0, 'succeeded'], ['failed exit', 1, 'failed'],
  ['timeout', null, 'timed_out']]) {
  test(`Azure status aborts code delivery on ${trigger} before process cleanup`, async (t) => {
    const child = Object.assign(new EventEmitter(), { pid: 1234, stdout: new EventEmitter() });
    const killer = new EventEmitter();
    let kills = 0;
    const f = azureDeliveryFixture(t, 'copilot', ({ state, signal }) => {
      if (state.status !== 'code_ready') return { ok: true };
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }, {
      lifetime: 15_400,
      launchFixture: (args, settings) => launchAzureProcess(args, {
        ...settings, executable: { command: 'fake-az' }, platform: 'win32',
        spawnImpl(command) {
          if (command !== 'fake-az') { kills++; return killer; }
          if (trigger === 'timeout') t.mock.timers.tick(100);
          return child;
        },
      }),
    });
    await flushAzure();
    child.stdout.emit('data', 'https://microsoft.com/devicelogin enter code FIXTURE1.');
    await flushAzure();
    if (trigger === 'timeout') await f.tick(300);
    else {
      child.emit('exit', code);
      await f.tick(401);
    }
    await flushAzure();
    assert.equal(f.posts[1].signal.aborted, true);
    assert.equal(kills, trigger === 'timeout' ? 1 : 0);
    assert.deepEqual(f.posts.map(({ state }) => state.status), ['pending', 'code_ready']);
    if (trigger === 'timeout') killer.emit('close', 0);
    else child.emit('close', code);
    assert.ifError(await f.outcome);
    assert.deepEqual(f.posts.map(({ state }) => state.status), ['pending', 'code_ready', terminal]);
    assert.equal(f.posts.at(-1).state.userCode, undefined);
  });
}

test('Azure status skips a code retry that would cross the operation deadline', async (t) => {
  const f = azureDeliveryFixture(t, 'dsh', ({ state }) => state.status === 'code_ready'
    ? { status: 429, headers: new Headers({ 'Retry-After': '1' }) } : { ok: true }, { lifetime: 15_400 });
  await flushAzure();
  f.processes[0].showCode();
  await f.tick(1000);
  assert.equal((await f.outcome)?.code, 'AZURE_STATUS_DELIVERY_FAILED');
  assert.deepEqual(f.posts.map(({ state }) => state.status), ['pending', 'code_ready']);
  assert.equal(f.processes[0].cancels, 1);
});

test('Azure status caps code delivery at three attempts and cleans up the process on exhaustion', async (t) => {
  const f = azureDeliveryFixture(t, 'copilot', ({ state }) => state.status === 'code_ready'
    ? { status: 503 } : { ok: true });
  await flushAzure();
  f.processes[0].showCode();
  await flushAzure();
  await f.tick(250);
  await f.tick(500);
  const error = await f.outcome;
  assert.equal(error?.code, 'AZURE_STATUS_DELIVERY_FAILED');
  assert.doesNotMatch(error.message, /FIXTURE1|devicelogin/);
  assert.deepEqual(f.posts.map(({ state }) => state.status), ['pending', 'code_ready', 'code_ready', 'code_ready']);
  assert.equal(f.processes[0].cancels, 1);
});

for (const status of [307, 400, 401, 403, 404, 409, 501, 'TLS error']) {
  test(`Azure status does not retry permanent ${status} failures`, async (t) => {
    const f = azureDeliveryFixture(t, 'copilot', () => {
      if (status === 'TLS error') throw new TypeError('Synthetic TLS error', { cause: { code: 'CERT_HAS_EXPIRED' } });
      return { status };
    });
    await flushAzure();
    await f.tick(1000);
    assert.equal((await f.outcome)?.code, 'AZURE_STATUS_DELIVERY_FAILED');
    assert.equal(f.posts.length, 1);
    if (status === 307) assert.equal(f.posts[0].redirect, 'manual');
    assert.equal(f.processes.length, 0);
  });
}

test('Azure status honors both Retry-After formats and stops after three attempts without inventing a terminal result', async (t) => {
  const f = azureDeliveryFixture(t, 'dsh', ({ state }, posts) => {
    if (state.status !== 'succeeded') return { ok: true };
    const attempts = posts.filter((post) => post.state.status === 'succeeded').length;
    const delay = attempts === 1 ? '1' : new Date(Date.now() + 2000).toUTCString();
    return { status: 429, headers: new Headers({ 'Retry-After': delay }) };
  });
  await flushAzure();
  f.processes[0].finish();
  await flushAzure();
  await f.tick(999);
  assert.equal(f.posts.length, 2);
  await f.tick(1);
  assert.equal(f.posts.length, 3);
  await f.tick(1999);
  assert.equal(f.posts.length, 3);
  await f.tick(1);
  assert.equal((await f.outcome)?.code, 'AZURE_STATUS_DELIVERY_FAILED');
  assert.deepEqual(f.posts.map(({ state }) => state.status), ['pending', 'succeeded', 'succeeded', 'succeeded']);
  assert.equal(new Set(f.posts.slice(1).map(({ body }) => body)).size, 1);
  assert.equal(f.processes.length, 1);
});

test('Azure status aborts in-flight fetches within the total delivery budget', async (t) => {
  const f = azureDeliveryFixture(t, 'copilot', ({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  await flushAzure();
  await f.tick(8000);
  assert.equal(f.posts[0].signal.aborted, true);
  await f.tick(250);
  assert.equal(f.posts.length, 2);
  await f.tick(3750);
  assert.equal((await f.outcome)?.code, 'AZURE_STATUS_DELIVERY_FAILED');
  assert.equal(f.posts[1].signal.aborted, true);
  assert.equal(f.processes.length, 0);
});

test('Azure status cancellation aborts pending before launch and still sends the cancelled receipt', async (t) => {
  const f = azureDeliveryFixture(t, 'dsh', ({ state, signal }) => state.status !== 'pending'
    ? { ok: true } : new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
  await flushAzure();
  assert.equal(await f.cancel(), true);
  assert.ifError(await f.outcome);
  assert.deepEqual(f.posts.map(({ state }) => state.status), ['pending', 'cancelled']);
  assert.equal(f.posts[0].signal.aborted, true);
  assert.equal(f.processes.length, 0);
});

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
      assert.ok(context.prompt.startsWith('deploy safely'));
    }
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
