import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { resolveGitExecutable } from '../../shared/gitExec.mjs';
import { probeGitHubApi, probeSpawnPipe, runTurnPreflight } from '../../shared/hostPreflight.mjs';
import { clearToolchainsCache, getCachedHostToolchains, probeHostToolchains as probeToolchains } from '../../shared/toolchains.mjs';

function probeHostToolchains(options) {
  return probeToolchains({ env: {}, ...options });
}

function ghStatusJson(entries) {
  if (!entries || entries.length === 0) return '{"hosts":{}}';
  const list = entries.map((entry, index) => (typeof entry === 'string'
    ? { state: 'success', active: index === 0, host: 'github.com', login: entry }
    : { state: 'success', active: index === 0, host: 'github.com', login: '', ...entry }));
  return JSON.stringify({ hosts: { 'github.com': list } });
}

function fakeExec({ python = 'Python 3.12.8', login = 'example-owner', accounts = login, az = '2.67.0', installedGh = true } = {}) {
  const calls = [];
  const exec = (binary, args, options) => {
    calls.push({ binary, args, options });
    if (binary === process.execPath && args[0] === '-e') return 'ok';
    if (binary === resolveGitExecutable()) return 'git version 2.47.1.windows.1';
    if (binary === 'python') return python;
    if (binary === 'gh') {
      if (!installedGh) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      if (args[0] === '--version') return 'gh version 2.65.0 (2025-01-01)';
      if (args[0] === 'api') return 'HTTP/2.0 200 OK\r\n';
      if (options?.env?.GH_CONFIG_DIR) return ghStatusJson([]);
      if (typeof accounts === 'string' && accounts.trim().startsWith('{')) return accounts;
      const list = Array.isArray(accounts)
        ? accounts
        : [login, ...String(accounts || '').split(/\r?\n/)].filter(Boolean);
      const unique = [];
      const seen = new Set();
      for (const item of list) {
        if (typeof item === 'string') {
          if (seen.has(item)) continue;
          seen.add(item);
        }
        unique.push(item);
      }
      return ghStatusJson(unique);
    }
    if (binary === 'az') return az;
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
  return { exec, calls };
}

test('toolchains probe publishes only compact versions and verified GitHub login with bounded noninteractive commands', (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-toolchain-home-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const { exec, calls } = fakeExec();
  const result = probeHostToolchains({ homeDir, execFileSyncImpl: exec, timeoutMs: 99999, cacheTtlMs: 0, playwrightSearchRoots: [] });
  const { probes, ...versions } = result;
  assert.deepEqual(versions, {
    node: process.versions.node.split('.').slice(0, 2).join('.'),
    git: '2.47', python: '3.12', gh: 'auth:example-owner', az: '2.67',
    ghPrOwners: ['example-owner'], ghActiveProfiles: { default: 'example-owner' }, dotnet: null, playwright: false,
  });
  assert.ok(Number.isFinite(Date.parse(probes.checkedAt)));
  assert.deepEqual(probes.spawnPipe, { ok: true });
  assert.deepEqual(probes.githubApi, { ok: true, profiles: { default: { ok: true } } });
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 768);
  assert.equal(calls.some(({ binary }) => binary === 'node'), false);
  for (const { binary, args, options } of calls) {
    const maxTimeout = binary === 'gh' && args[0] === 'auth' ? 8000 : args[0] === '-e' ? 2500 : 5000;
    assert.ok(options.timeout <= maxTimeout);
    assert.equal(options.windowsHide, true);
    if (!['api', '-e'].includes(args[0])) assert.equal(options.env.GIT_TERMINAL_PROMPT, '0');
    if (args[0] !== '-e') assert.equal(options.env.GH_PROMPT_DISABLED, '1');
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(options.shell, undefined);
  }
  const auth = calls.find(({ binary, args }) => binary === 'gh' && args[0] === 'auth');
  assert.deepEqual(auth.args, ['auth', 'status', '--no-refresh', '--hostname', 'github.com', '--json', 'hosts']);
});

test('cold GitHub CLI version and API probes succeed within their bounded budgets', () => {
  const { exec, calls } = fakeExec();
  const simulatedElapsedMs = { '--version': 1800, auth: 2500, api: 4600 };
  const coldExec = (binary, args, options) => {
    if (binary === 'gh' && options.timeout < simulatedElapsedMs[args[0]]) {
      throw Object.assign(new Error('cold startup'), { code: 'ETIMEDOUT' });
    }
    return exec(binary, args, options);
  };
  const result = probeHostToolchains({ execFileSyncImpl: coldExec, playwrightSearchRoots: [] });
  assert.equal(result.gh, 'auth:example-owner');
  assert.deepEqual(result.probes.githubApi, { ok: true, profiles: { default: { ok: true } } });
  const count = calls.length;
  assert.equal(probeHostToolchains({ execFileSyncImpl: coldExec }), result);
  assert.equal(calls.length, count);
});

test('slow Git version detection retries within 30 seconds; confirmed absence keeps the normal TTL', (t) => {
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const { exec } = fakeExec();
  for (const code of ['ETIMEDOUT', 'ENOENT']) {
    let elapsedMs = 4500;
    const options = { playwrightSearchRoots: [], env: { WEB_AGENT_HUB_TOOLCHAIN_PROBE_TIMEOUT_MS: '3500' },
      execFileSyncImpl(binary, args, settings) {
        if (binary === resolveGitExecutable() && elapsedMs > settings.timeout) {
          throw Object.assign(new Error('probe failed'), { code, stdout: 'git version 99.99.0' });
        }
        return exec(binary, args, settings);
      },
    };
    const first = probeHostToolchains(options);
    assert.equal(first.git, null);
    assert.equal(first.probes.githubApi.ok, true);
    assert.deepEqual(first.probes.timeouts, code === 'ETIMEDOUT'
      ? [{ probe: 'git', code, timeoutMs: 3500 }] : undefined);
    elapsedMs = 2500; // Would still exceed the old 800 ms cap.
    now += 29999;
    assert.equal(probeHostToolchains(options), first);
    now += 1;
    const next = probeHostToolchains(options);
    if (code === 'ETIMEDOUT') {
      assert.equal(next.git, '2.47');
      assert.equal(next.probes.timeouts, undefined);
    } else {
      assert.equal(next, first);
      now += 570000;
      assert.equal(probeHostToolchains(options).git, '2.47');
    }
  }
});

test('killed gh auth probe does not report signed out or trust partial auth output', () => {
  const { exec } = fakeExec();
  const result = probeHostToolchains({
    playwrightSearchRoots: [], cacheTtlMs: 0,
    execFileSyncImpl(binary, args, settings) {
      if (binary === 'gh' && args[0] === 'auth') {
        throw Object.assign(new Error('killed'), { signal: 'SIGKILL', status: 1, stdout: ghStatusJson(['unverified']) });
      }
      return exec(binary, args, settings);
    },
  });
  assert.equal(result.gh, null);
  assert.deepEqual(result.ghPrOwners, []);
  assert.deepEqual(result.ghActiveProfiles, {});
  assert.equal(result.probes.githubApi.reason, 'github_etimedout');
  assert.equal(result.probes.timeouts[0].probe, 'gh-auth');
});

test('Python falls back past Windows Store stubs and nonzero exits, accepting only successful version stdout', () => {
  for (const first of ['Python was not found; run without arguments to install from the Microsoft Store.', '', 'C:\\WindowsApps\\python.exe']) {
    const calls = [];
    const result = probeHostToolchains({
      cacheTtlMs: 0,
      execFileSyncImpl(binary, args) {
        calls.push([binary, args]);
        if (binary === 'python') return first;
        if (binary === 'python3') throw Object.assign(new Error('exit 1'), { status: 1, stdout: 'Python 3.99.0' });
        if (binary === 'py') {
          assert.deepEqual(args, ['-3', '--version']);
          return 'Python 3.13.1\r\n';
        }
        throw Object.assign(new Error('unavailable'), { code: 'ENOENT' });
      },
    });
    assert.equal(result.python, '3.13');
    assert.equal(result.git, null);
    assert.deepEqual(calls.filter(([binary]) => ['python', 'python3', 'py'].includes(binary)).map(([binary]) => binary), ['python', 'python3', 'py']);
  }
  const { exec } = fakeExec({ python: 'Python not found' });
  assert.equal(probeHostToolchains({ execFileSyncImpl: exec }).python, null);
  const python3 = probeHostToolchains({
    cacheTtlMs: 0,
    execFileSyncImpl(binary) {
      if (binary === 'python3') return 'Python 3.11.9';
      if (binary === 'py') assert.fail('must stop at first successful Python');
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
  });
  assert.equal(python3.python, '3.11');
});

test('stale Windows PATH finds gh and Python without changing inherited PATH or probing relative directories', () => {
  const win = path.win32;
  const home = 'C:\\repo', local = 'C:\\local', current = 'C:\\bin';
  const pythonRoot = win.join(local, 'Programs', 'Python');
  const gh = win.join(home, '.web-agent-hub', 'bin', 'gh.exe');
  const py = win.join(pythonRoot, 'Python312', 'python.exe');
  const nativePy = win.join(current, 'python.exe');
  const env = { Path: `relative;"${current}"`, LocalAppData: local, USERPROFILE: home };
  const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
  const calls = [];
  const result = probeHostToolchains({
    env, platform: 'win32', cacheTtlMs: 0, playwrightSearchRoots: [],
    fsImpl: {
      statSync(file) {
        assert.match(file, /^[A-Z]:\\/i);
        if (![gh, py, nativePy].includes(file)) throw missing();
        return { isFile: () => true };
      },
      accessSync() {},
      readdirSync(dir) {
        if (dir !== pythonRoot) throw missing();
        return [{ name: 'Python312', isDirectory: () => true }];
      },
    },
    execFileSyncImpl(binary, args, options) {
      calls.push(binary);
      if (args[0] === '-e') return 'ok';
      assert.equal(options.env.Path, env.Path);
      if (binary === nativePy) return 'Windows Store alias';
      if (binary === py) return 'Python 3.12.8';
      if (binary === gh) return args[0] === '--version' ? 'gh version 2.107.0' : ghStatusJson(['example-owner']);
      throw missing();
    },
  });
  assert.equal(result.gh, 'auth:example-owner');
  assert.equal(result.python, '3.12');
  assert.ok(calls.indexOf(nativePy) < calls.indexOf(py));
});

test('toolchains distinguishes missing gh, unauthenticated gh, timeouts and sanitized active identities', () => {
  for (const [options, expected] of [
    [{ installedGh: false }, null],
    [{ login: '' }, 'unauth'],
    [{ login: 'alice_microsoft' }, 'auth:alice_microsoft'],
    [{ login: 'ghp_secret' }, 'unauth'],
    [{ login: 'github_pat_secret' }, 'unauth'],
    [{ login: 'example-owner\nTOKEN=secret', accounts: '' }, 'unauth'],
    [{ login: 'C:\\Users\\private' }, 'unauth'],
    [{ login: 'a'.repeat(40) }, 'unauth'],
  ]) {
    const { exec } = fakeExec(options);
    assert.equal(probeHostToolchains({ execFileSyncImpl: exec }).gh, expected);
  }
  const result = probeHostToolchains({
    playwrightSearchRoots: [],
    execFileSyncImpl() {
      throw Object.assign(new Error('secret timeout'), { code: 'ETIMEDOUT', stdout: 'secret', stderr: 'secret' });
    },
  });
  const { probes, ...versions } = result;
  assert.deepEqual(versions, { node: process.versions.node.split('.').slice(0, 2).join('.'), git: null, python: null, gh: null,
    ghPrOwners: [], dotnet: null, playwright: false });
  assert.deepEqual(probes.spawnPipe, { ok: false, reason: 'spawn_etimedout' });
  assert.equal(probes.githubApi.reason, 'github_etimedout');
  assert.ok(!JSON.stringify(result).includes('secret'));
  const { exec } = fakeExec({ python: 'Python 999.999.999', login: 'a'.repeat(39), az: '999.999.999' });
  const compact = probeHostToolchains({ execFileSyncImpl: exec });
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) < 768);
});

test('missing or inaccessible gh, CLI or API timeout, and pipe timeout are retried within 60 seconds', (t) => {
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  for (const [command, code, probe, reason] of [
    ['gh', 'ENOENT', 'githubApi', 'gh_unavailable'],
    ['gh', 'EPERM', 'githubApi', 'github_eperm'],
    ['gh', 'EACCES', 'githubApi', 'github_eacces'],
    ['gh', 'ETIMEDOUT', 'githubApi', 'github_etimedout'],
    ['api', 'ETIMEDOUT', 'githubApi', 'github_etimedout'],
    ['-e', 'ETIMEDOUT', 'spawnPipe', 'spawn_etimedout'],
  ]) {
    let failing = true;
    const { exec } = fakeExec();
    const opts = { playwrightSearchRoots: [], execFileSyncImpl(binary, args, options) {
      if (failing && (command === binary || command === args[0])) throw Object.assign(new Error(code), { code });
      return exec(binary, args, options);
    } };
    const negative = probeHostToolchains(opts);
    assert.equal(negative.probes[probe].reason, reason);
    if (command === 'api') assert.equal(negative.gh, 'auth:example-owner');
    failing = false;
    now += 1;
    assert.equal(probeHostToolchains(opts), negative, 'repeated reads must not spawn immediately');
    now += 59999;
    const healthy = probeHostToolchains(opts);
    assert.equal(healthy.gh, 'auth:example-owner');
    assert.equal(healthy.probes[probe].ok, true);
  }
});

test('a timed-out gh version check can still verify auth and the API using the resolved command', () => {
  let failVersion = false;
  const { exec } = fakeExec();
  const opts = { cacheTtlMs: 0, playwrightSearchRoots: [], execFileSyncImpl(binary, args, options) {
    if (failVersion && binary === 'gh' && args[0] === '--version') {
      throw Object.assign(new Error('cold startup'), { code: 'ETIMEDOUT' });
    }
    return exec(binary, args, options);
  } };
  assert.equal(probeHostToolchains(opts).gh, 'auth:example-owner');
  failVersion = true;
  const recovered = probeHostToolchains(opts);
  assert.equal(recovered.gh, 'auth:example-owner');
  assert.deepEqual(recovered.probes.githubApi, { ok: true, profiles: { default: { ok: true } } });
});

test('background readiness expires negative evidence and only serves healthy evidence during a bounded refresh', (t) => {
  clearToolchainsCache();
  t.after(clearToolchainsCache);
  let now = 1000000;
  const workers = [];
  t.mock.method(Date, 'now', () => now);
  class ProbeWorker extends EventEmitter {
    constructor() { super(); workers.push(this); }
    terminate() {}
    unref() {}
  }
  const read = () => getCachedHostToolchains({ warn() {} }, { WorkerImpl: ProbeWorker });
  assert.equal(read(), null);
  const mixed = { gh: 'auth:example-owner', ghPrOwners: ['example-owner'], probes: { githubApi: { ok: true, profiles: {
    default: { ok: true }, secondary: { ok: false, reason: 'github_etimedout' },
  } } } };
  workers[0].emit('message', mixed);
  workers[0].emit('exit', 0);
  now += 1;
  assert.equal(read(), mixed);
  assert.equal(workers.length, 1);
  now += 29999;
  assert.equal(read(), mixed, 'keep the default API success while the secondary profile is retried');
  assert.equal(workers.length, 2);
  now += 30000;
  assert.deepEqual(read().probes.githubApi, { ok: false, reason: 'github_probe_pending' });
  workers[1].emit('exit', 1);
  assert.equal(read().probes.githubApi.ok, false, 'failed retries must not extend expired API evidence');
  assert.equal(workers.length, 3);
  const healthy = { gh: 'auth:example-owner', probes: { githubApi: { ok: true } } };
  workers[2].emit('message', healthy);
  workers[2].emit('exit', 0);
  assert.equal(read(), healthy);
  now += 599999;
  assert.equal(read(), healthy);
  assert.equal(workers.length, 3);
  now += 1;
  assert.equal(read(), healthy, 'normal refresh must not report pending on the first heartbeat after TTL');
  assert.equal(workers.length, 4);
  now += 29999;
  assert.equal(read(), healthy, 'a pending refresh retains the verified result inside the grace period');
  now += 1;
  assert.deepEqual(read().probes.githubApi, { ok: false, reason: 'github_probe_pending' });
  assert.equal(workers.length, 4, 'reads cannot extend grace or duplicate a pending probe');
});

test('a timed-out Git version does not linger in the background heartbeat cache', (t) => {
  clearToolchainsCache();
  t.after(clearToolchainsCache);
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const workers = [];
  const warnings = [];
  class ProbeWorker extends EventEmitter {
    constructor() { super(); workers.push(this); }
    unref() {}
  }
  const read = () => getCachedHostToolchains({ warn: (...args) => warnings.push(args) }, { WorkerImpl: ProbeWorker });
  assert.equal(read(), null);
  const timeouts = [{ probe: 'git', code: 'ETIMEDOUT', timeoutMs: 4000 }];
  workers[0].emit('message', { git: null, python: '3.12', probes: { githubApi: { ok: true }, timeouts } });
  workers[0].emit('exit', 0);
  assert.deepEqual(warnings[0][1], timeouts);
  now += 30000;
  assert.equal(read().git, null);
  assert.equal(workers.length, 2);
  now += 30000;
  assert.equal(read().git, undefined, 'an overdue retry must not leave the timed-out null in heartbeats');
  assert.equal(read().python, '3.12');
  workers[1].emit('message', { git: '2.47', probes: { githubApi: { ok: true } } });
  workers[1].emit('exit', 0);
  assert.equal(read().git, '2.47');
});

test('toolchains cache respects TTL, disabled caching, executor isolation and explicit clearing', (t) => {
  clearToolchainsCache();
  t.after(clearToolchainsCache);
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const { exec, calls } = fakeExec();
  const first = probeHostToolchains({ execFileSyncImpl: exec });
  const count = calls.length;
  now += 599999;
  assert.equal(probeHostToolchains({ execFileSyncImpl: exec }), first);
  assert.equal(calls.length, count);
  assert.ok(Object.isFrozen(first));
  now += 1;
  assert.notEqual(probeHostToolchains({ execFileSyncImpl: exec }), first);
  assert.equal(calls.length, count * 2);
  probeHostToolchains({ execFileSyncImpl: exec, cacheTtlMs: 0 });
  assert.equal(calls.length, count * 3);
  const other = fakeExec({ python: 'Python 3.10.1' });
  assert.equal(probeHostToolchains({ execFileSyncImpl: other.exec }).python, '3.10');
  clearToolchainsCache();
  probeHostToolchains({ execFileSyncImpl: exec });
  assert.equal(calls.length, count * 4);
});

test('background readiness never waits for process probes and becomes available to subsequent heartbeats', { timeout: 60000 }, async (t) => {
  clearToolchainsCache();
  t.after(clearToolchainsCache);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-background-readiness-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, PATH: home, TEMP: home, TMP: home,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  };
  let probe;
  const WorkerImpl = class extends Worker {
    constructor(url, options) {
      super(url, { ...options, env });
      probe = this;
    }
  };
  const ready = Promise.withResolvers();
  assert.equal(getCachedHostToolchains(console, { onReady: ready.resolve, WorkerImpl }), null);
  probe?.ref();
  await ready.promise;
  const value = getCachedHostToolchains();
  assert.ok(value, 'background worker must publish readiness without blocking the event loop');
  assert.match(value.node, /^\d+\.\d+$/);
  assert.ok(Buffer.byteLength(JSON.stringify(value)) < 768);
  assert.equal(getCachedHostToolchains(), value);
});

test('dotnet selects the newest installed SDK, falls back to version and rejects unavailable runtimes', () => {
  for (const [sdks, version, expected] of [
    [`8.0.405 [${'C:\\dotnet\\sdk'}]\n10.0.100 [${'C:\\dotnet\\sdk'}]`, '', '10.0'],
    ['', '9.0.101', '9.0'],
    ['No SDKs were found.', 'not available', null],
  ]) {
    const { exec } = fakeExec();
    const result = probeHostToolchains({ cacheTtlMs: 0, playwrightSearchRoots: [],
      execFileSyncImpl(binary, args, options) {
        if (binary === 'dotnet') {
          assert.ok(options.timeout >= 3000 && options.timeout <= 5000);
          return args[0] === '--list-sdks' ? sdks : version;
        }
        return exec(binary, args, options);
      },
    });
    assert.equal(result.dotnet, expected);
  }
});

test('Playwright requires an executable matching the installed Chromium revision', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-playwright-probe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packageDir = path.join(root, 'node_modules', 'playwright-core');
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: 'playwright-core', version: '1.57.0' }));
  fs.writeFileSync(path.join(packageDir, 'browsers.json'), JSON.stringify({ browsers: [{ name: 'chromium-headless-shell', revision: '1234' }] }));
  const { exec, calls } = fakeExec();
  const options = { cacheTtlMs: 0, execFileSyncImpl: exec, platform: 'linux',
    env: { PLAYWRIGHT_BROWSERS_PATH: '0' }, playwrightSearchRoots: [path.join(root, 'node_modules')] };
  const missing = probeHostToolchains(options);
  assert.equal(missing.playwright, false);
  assert.deepEqual(missing.probes.playwrightBrowser, { ok: false, reason: 'browser_binary_missing' });
  const binary = path.join(packageDir, '.local-browsers', 'chromium_headless_shell-1234', 'chrome-headless-shell-linux64', 'chrome-headless-shell');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, '', { mode: 0o755 });
  assert.equal(probeHostToolchains(options).playwright, '1.57');
  assert.deepEqual(probeHostToolchains(options).probes.playwrightBrowser, { ok: true });
  fs.writeFileSync(path.join(packageDir, 'package.json'), '{broken');
  assert.equal(probeHostToolchains(options).playwright, false);
  assert.ok(!calls.some(({ binary }) => /npx|npm|playwright/i.test(path.basename(binary))));
});

test('ghPrOwners records only successful sanitized accounts, independently of Git transport', () => {
  const { exec } = fakeExec();
  const result = probeHostToolchains({ cacheTtlMs: 0, playwrightSearchRoots: [],
    execFileSyncImpl(binary, args, options) {
      if (binary === 'gh' && args[0] === 'auth') {
        assert.deepEqual(args, ['auth', 'status', '--no-refresh', '--hostname', 'github.com', '--json', 'hosts']);
        return ghStatusJson([
          { state: 'success', active: true, login: 'example-owner' },
          { state: 'success', active: false, login: 'alice_microsoft' },
          { state: 'success', active: false, login: 'example-owner' },
          { state: 'error', active: false, login: 'broken-user', error: 'HTTP 401: Bad credentials' },
        ]);
      }
      return exec(binary, args, options);
    },
  });
  assert.deepEqual(result.ghPrOwners, ['example-owner', 'alice_microsoft']);
});

test('isolated GitHub profiles contribute authenticated owners even if the default is unauthenticated', (t) => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wah-profile-probe-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const configDir = path.join(homeDir, '.web-agent-hub', 'gh-profiles', 'example-owner');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'hosts.yml'), 'fixture');
  const { exec } = fakeExec();
  const result = probeHostToolchains({
    homeDir, env: { GH_TOKEN: 'fixture', GITHUB_TOKEN: 'fixture' },
    cacheTtlMs: 0, playwrightSearchRoots: [],
    execFileSyncImpl(binary, args, options) {
      if (args[0] === 'api') assert.equal(options.env.GH_CONFIG_DIR, configDir);
      if (binary !== 'gh' || args[0] !== 'auth') return exec(binary, args, options);
      if (options.env.GH_CONFIG_DIR !== configDir) return ghStatusJson([]);
      assert.equal(options.env.GH_TOKEN, undefined);
      assert.equal(options.env.GITHUB_TOKEN, undefined);
      return ghStatusJson([
        { state: 'success', active: true, login: 'example-owner' },
        { state: 'success', active: false, login: 'EXAMPLE-OWNER' },
      ]);
    },
  });
  assert.equal(result.gh, 'auth:example-owner');
  assert.deepEqual(result.ghPrOwners, ['example-owner']);
  assert.deepEqual(result.ghActiveProfiles, { default: null, 'example-owner': 'example-owner' });
  assert.deepEqual(result.probes.githubApi, { ok: true, profiles: { 'example-owner': { ok: true } } });
});

test('named profile auth timeout is inconclusive and does not overwrite verified default API health', (t) => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wah-profile-timeout-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const configDir = path.join(homeDir, '.web-agent-hub', 'gh-profiles', 'secondary');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'hosts.yml'), 'fixture');
  const { exec } = fakeExec();
  let timedOut = true;
  const options = {
    homeDir, cacheTtlMs: 0, playwrightSearchRoots: [],
    execFileSyncImpl(binary, args, options) {
      if (binary === 'gh' && args[0] === 'auth') {
        assert.ok(options.timeout >= 8000, 'auth can tolerate slow startup');
        if (options.env.GH_CONFIG_DIR === configDir) {
          if (timedOut) throw Object.assign(new Error('account enumeration timed out'), { code: 'ETIMEDOUT' });
          return ghStatusJson([]);
        }
        return ghStatusJson(['example-owner']);
      }
      return exec(binary, args, options);
    },
  };
  const result = probeHostToolchains(options);
  assert.equal(result.gh, 'auth:example-owner');
  assert.deepEqual(result.ghActiveProfiles, { default: 'example-owner' });
  assert.deepEqual(result.probes.githubApi, { ok: true, profiles: {
    default: { ok: true }, secondary: { ok: false, reason: 'github_etimedout' },
  } });
  timedOut = false;
  const signedOut = probeHostToolchains(options);
  assert.deepEqual(signedOut.ghActiveProfiles, { default: 'example-owner', secondary: null });
  assert.equal(signedOut.probes.githubApi.profiles.secondary, undefined);
});

test('issue-387: Go-level gh auth status network/TLS/timeout errors stay inconclusive while HTTP 401 marks signed out', (t) => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wah-gh-go-errors-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const configDir = path.join(homeDir, '.web-agent-hub', 'gh-profiles', 'cloga');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'hosts.yml'), 'fixture');
  const { exec } = fakeExec();
  for (const [entry, expectedReason] of [
    [{ state: 'timeout', active: true, login: 'cloga', error: 'request timed out' }, 'github_etimedout'],
    [{ state: 'error', active: true, login: 'cloga', error: 'Get "https://api.github.com/": net/http: TLS handshake timeout' }, 'github_etimedout'],
    [{ state: 'error', active: true, login: 'cloga', error: 'Get "https://api.github.com/": proxyconnect tcp: dial tcp 127.0.0.1:1: connectex: actively refused' }, 'github_connection_refused'],
    [{ state: 'error', active: true, login: 'cloga', error: 'Get "https://api.github.com/": dial tcp: lookup api.github.com: no such host' }, 'github_dns_failed'],
    [{ state: 'error', active: true, login: 'cloga', error: 'Get "https://api.github.com/": x509: certificate verify failed' }, 'github_tls_failed'],
    [{ state: 'error', active: true, login: 'cloga', error: 'HTTP 502: Bad Gateway' }, 'github_api_failed'],
  ]) {
    const result = probeHostToolchains({
      homeDir, cacheTtlMs: 0, playwrightSearchRoots: [],
      execFileSyncImpl(binary, args, options) {
        if (binary === 'gh' && args[0] === 'auth' && options.env.GH_CONFIG_DIR === configDir) {
          return ghStatusJson([entry]);
        }
        return exec(binary, args, options);
      },
    });
    assert.equal(Object.hasOwn(result.ghActiveProfiles, 'cloga'), false,
      `transient error (${expectedReason}) must NOT mark cloga as null / signed out`);
    assert.deepEqual(result.probes.githubApi.profiles.cloga, { ok: false, reason: expectedReason });
  }

  const revoked = probeHostToolchains({
    homeDir, cacheTtlMs: 0, playwrightSearchRoots: [],
    execFileSyncImpl(binary, args, options) {
      if (binary === 'gh' && args[0] === 'auth' && options.env.GH_CONFIG_DIR === configDir) {
        return ghStatusJson([{ state: 'error', active: true, login: 'cloga', error: 'HTTP 401: Bad credentials (https://api.github.com/)' }]);
      }
      return exec(binary, args, options);
    },
  });
  assert.equal(revoked.ghActiveProfiles.cloga, null, 'confirmed HTTP 401 must mark profile unauthenticated');
  assert.deepEqual(revoked.probes.githubApi.profiles.cloga, { ok: false, reason: 'github_unauthorized' });
});

test('GitHub API failures are classified without copying credential-bearing diagnostics', () => {
  const env = { GH_TOKEN: 'fixture', GITHUB_TOKEN: 'fixture', GH_ENTERPRISE_TOKEN: 'fixture',
    GITHUB_ENTERPRISE_TOKEN: 'fixture', GH_DEBUG: 'api' };
  for (const [error, expected] of [
    [null, { ok: true }],
    [{ code: 'EPERM' }, { ok: false, reason: 'github_eperm' }],
    [{ code: 'ENOENT' }, { ok: false, reason: 'github_enoent' }],
    [{ code: 'ETIMEDOUT' }, { ok: false, reason: 'github_etimedout' }],
    [{ stderr: 'net/http: TLS handshake timeout' }, { ok: false, reason: 'github_etimedout' }],
    [{ stderr: 'dial tcp: lookup api.github.com: no such host' }, { ok: false, reason: 'github_dns_failed' }],
    [{ stderr: 'dial tcp: connect: connection refused' }, { ok: false, reason: 'github_connection_refused' }],
    [{ stderr: 'tls: failed to verify certificate' }, { ok: false, reason: 'github_tls_failed' }],
    [{ stdout: 'HTTP/2.0 401 Unauthorized' }, { ok: false, reason: 'github_unauthorized' }],
    [{ stdout: 'HTTP/2.0 403 Forbidden' }, { ok: false, reason: 'github_forbidden' }],
    [{ stdout: 'HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\n' }, { ok: true, reason: 'rate_limited' }],
    [{ stdout: 'HTTP/2.0 429 Too Many Requests' }, { ok: true, reason: 'rate_limited' }],
  ]) {
    const calls = [];
    const result = probeGitHubApi({ ghBinary: 'gh', configDir: 'managed', env, execFileSyncImpl(binary, args, options) {
      calls.push({ binary, args, options });
      if (!error) return 'HTTP/2.0 200 OK\r\nAuthorization: should-not-leak\r\n';
      throw Object.assign(new Error('should-not-leak'), { ...error, stderr: `${error.stderr || ''}\nshould-not-leak` });
    } });
    assert.deepEqual(result, expected);
    assert.match(calls[0].args.join(' '), /github\.com.*\/rate_limit$/);
    assert.ok(calls[0].options.timeout <= 5000);
    assert.equal(calls[0].options.env.GH_CONFIG_DIR, 'managed');
    for (const key of Object.keys(env)) assert.equal(calls[0].options.env[key], undefined);
  }
  assert.equal(env.GH_TOKEN, 'fixture');
});

test('write preflight is local, checks the bound profile without creating it, and fails immediately on EPERM', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wah-preflight-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const denied = () => { throw Object.assign(new Error('private path'), { code: 'EPERM' }); };
  assert.deepEqual(probeSpawnPipe({ execFileSyncImpl: denied }), { ok: false, reason: 'spawn_eperm' });
  const input = { executionMode: 'autopilot', taskType: 'implementation', workspaceDir: root,
    githubTaskContext: { profileId: 'release', repo: 'example-owner/project' }, githubProfileOptions: { homeDir: root } };
  assert.deepEqual(await runTurnPreflight(input, { execFileSyncImpl: denied }), { ok: false, reason: 'spawn_eperm' });
  const commands = [];
  const execFileSyncImpl = (_command, args) => {
    commands.push(args[0]);
    return args[0] === '-e' ? 'ok' : 'git version 2.47.0';
  };
  assert.deepEqual(await runTurnPreflight(input, { execFileSyncImpl }), { ok: false, reason: 'github_profile_unavailable' });
  assert.equal(fs.existsSync(path.join(root, '.web-agent-hub')), false);
  fs.mkdirSync(path.join(root, '.web-agent-hub', 'gh-profiles', 'release'), { recursive: true });
  assert.deepEqual(await runTurnPreflight(input, { execFileSyncImpl }), { ok: false, reason: 'gh_unavailable' });
  assert.deepEqual(commands, ['-e', '--version', '-e', '--version', '--version']);
  assert.deepEqual(await runTurnPreflight({ ...input, workspaceDir: path.join(root, 'missing') }, { execFileSyncImpl }),
    { ok: false, reason: 'workspace_missing' });
});

test('write preflight accommodates sequential cold Windows process starts under one deadline', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wah-cold-preflight-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.git'));
  const homeDir = root;
  const configDir = path.join(root, '.web-agent-hub', 'gh-profiles', 'release');
  fs.mkdirSync(configDir, { recursive: true });
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const input = { executionMode: 'autopilot', taskType: 'implementation', workspaceDir: root,
    githubBindings: { 'example-owner/project': 'release' }, githubProfileOptions: { homeDir, env: {} } };
  const commands = [];
  const expected = [[1200, 'ok'], [700, 'git version 2.47.0'], [300, 'https://github.com/example-owner/project'], [1800, 'gh version 2.107.0']];
  const result = await runTurnPreflight(input, { execFileSyncImpl(_binary, args, options) {
    const [elapsed, output] = expected[commands.length];
    commands.push(args);
    assert.ok(options.timeout <= 5000 - (now - 1000000));
    if (options.timeout < elapsed) throw Object.assign(new Error('cold startup'), { code: 'ETIMEDOUT' });
    now += elapsed;
    return output;
  } });
  assert.deepEqual(result, { ok: true, githubTaskContext: { profileId: 'release', configDir, repo: 'example-owner/project' } });
  assert.deepEqual(commands.map((args) => args[0]), ['-e', '--version', 'remote', '--version']);
});

test('real pipe and Git checks complete within the write turn budget without a GitHub binding', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-live-preflight-'));
  t.after(() => fs.rmdirSync(root));
  const started = performance.now();
  const result = await runTurnPreflight({ executionMode: 'autopilot', taskType: 'refactor',
    workspaceDir: root, repo: 'octocat/example', githubProfileOptions: { homeDir: root, env: {} } });
  assert.deepEqual(result, { ok: true, githubTaskContext: null });
  assert.ok(performance.now() - started < 5000);
});

test('a full account display still probes isolated profiles for workspace readiness', (t) => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wah-profile-cap-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const configDir = path.join(homeDir, '.web-agent-hub', 'gh-profiles', 'example-owner');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'hosts.yml'), 'fixture');
  const accounts = ['primary', 'example-owner', 'three', 'four', 'five', 'six', 'seven', 'eight'];
  const { exec } = fakeExec({ login: 'primary', accounts: accounts.join('\n') });
  const result = probeHostToolchains({
    homeDir, env: {}, cacheTtlMs: 0, playwrightSearchRoots: [],
    execFileSyncImpl(binary, args, options) {
      return binary === 'gh' && args[0] === 'auth' && options.env.GH_CONFIG_DIR === configDir
        ? ghStatusJson(['example-owner', 'another']) : exec(binary, args, options);
    },
  });
  assert.deepEqual(result.ghPrOwners, accounts);
  assert.deepEqual(result.ghActiveProfiles, { default: 'primary', 'example-owner': 'example-owner' });
});

test('toolchains probe flags outdated gh CLI rejecting --no-refresh or --json as gh_upgrade_required', (t) => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wah-gh-outdated-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const { exec } = fakeExec();
  const result = probeHostToolchains({
    homeDir, env: {}, cacheTtlMs: 0, playwrightSearchRoots: [],
    execFileSyncImpl(binary, args, options) {
      if (binary === 'gh' && args[0] === '--version') return 'gh version 2.71.2 (2025-04-24)';
      if (binary === 'gh' && args[0] === 'auth') {
        throw Object.assign(new Error('gh failed'), { status: 1, stdout: '', stderr: 'Error: unknown flag: --no-refresh\n' });
      }
      return exec(binary, args, options);
    },
  });
  assert.equal(result.gh, 'unauth');
  assert.deepEqual(result.probes.githubApi, { ok: false, reason: 'gh_upgrade_required' });
});
