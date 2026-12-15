import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveGitExecutable } from '../../shared/gitExec.mjs';
import { probeGitHubApi, probeSpawnPipe, runTurnPreflight } from '../../shared/hostPreflight.mjs';
import { clearToolchainsCache, getCachedHostToolchains, probeHostToolchains } from '../../shared/toolchains.mjs';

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
      return args.includes('--active') ? login : accounts;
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
    assert.equal(options.timeout, { auth: 3000, api: 5000, '-e': 3000 }[args[0]] || (binary === 'gh' ? 3000 : 800));
    assert.equal(options.windowsHide, true);
    if (!['api', '-e'].includes(args[0])) assert.equal(options.env.GIT_TERMINAL_PROMPT, '0');
    if (args[0] !== '-e') assert.equal(options.env.GH_PROMPT_DISABLED, '1');
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(options.shell, undefined);
  }
  const auth = calls.find(({ binary, args }) => binary === 'gh' && args[0] === 'auth');
  assert.ok(auth.args.includes('github.com'));
  assert.match(auth.args.at(-1), /active.*state.*success/);
});

test('GitHub authentication survives a cold startup longer than 800ms and is cached', () => {
  const { exec, calls } = fakeExec();
  const coldExec = (binary, args, options) => {
    if (binary === 'gh' && ['--version', 'auth'].includes(args[0]) && options.timeout < 2500) {
      throw Object.assign(new Error('cold startup'), { code: 'ETIMEDOUT' });
    }
    return exec(binary, args, options);
  };
  assert.equal(probeHostToolchains({ execFileSyncImpl: coldExec }).gh, 'auth:example-owner');
  const count = calls.length;
  assert.equal(probeHostToolchains({ execFileSyncImpl: coldExec }).gh, 'auth:example-owner');
  assert.equal(calls.length, count);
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
      if (binary === gh) return args[0] === '--version' ? 'gh version 2.107.0' : 'example-owner';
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
  assert.ok(!JSON.stringify(result).includes('secret'));
  const { exec } = fakeExec({ python: 'Python 999.999.999', login: 'a'.repeat(39), az: '999.999.999' });
  const compact = probeHostToolchains({ execFileSyncImpl: exec });
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) < 768);
});

test('toolchains cache respects TTL, disabled caching, executor isolation and explicit clearing', (t) => {
  clearToolchainsCache();
  t.after(clearToolchainsCache);
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const { exec, calls } = fakeExec();
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-ttl-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const probe = (options = {}) => probeHostToolchains({ homeDir, playwrightSearchRoots: [], execFileSyncImpl: exec, ...options });
  const first = probe();
  const count = calls.length;
  now += 599999;
  assert.equal(probe(), first);
  assert.equal(calls.length, count);
  assert.ok(Object.isFrozen(first));
  now += 1;
  assert.notEqual(probe(), first);
  assert.equal(calls.length, count * 2);
  probe({ cacheTtlMs: 0 });
  assert.equal(calls.length, count * 3);
  const other = fakeExec({ python: 'Python 3.10.1' });
  assert.equal(probe({ execFileSyncImpl: other.exec }).python, '3.10');
  clearToolchainsCache();
  probe();
  assert.equal(calls.length, count * 4);
});

test('gh version negatives distinguish absence from inconclusive checks and retry in one minute', (t) => {
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  for (const [failure, reason] of [
    [{ code: 'ENOENT' }, 'gh_unavailable'], [{ code: 'ETIMEDOUT' }, 'github_etimedout'],
    [{ code: 'EACCES' }, 'github_eacces'], [{ code: 'EPERM' }, 'github_eperm'],
    [{ status: 1 }, 'github_api_failed'], [null, 'github_api_failed'],
  ]) {
    const { exec } = fakeExec();
    let healthy = false;
    const execFileSyncImpl = (binary, args, options) => {
      if (binary === 'gh' && !healthy) {
        assert.deepEqual(args, ['--version']);
        if (failure) throw Object.assign(new Error('secret'), failure, { stdout: 'secret' });
        return 'secret'; // successful exit, malformed output
      }
      return exec(binary, args, options);
    };
    const probe = () => probeHostToolchains({ execFileSyncImpl, playwrightSearchRoots: [] });
    const first = probe();
    assert.deepEqual(first.probes.githubApi, { ok: false, reason });
    assert.equal(first.gh, null);
    assert.ok(!JSON.stringify(first).includes('secret'));
    healthy = true;
    now += 1;
    assert.equal(probe(), first);
    now += 59999;
    assert.equal(probe().gh, 'auth:example-owner');
  }
});

test('healthy default profile does not hide a named profile auth or API failure from the cache', (t) => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wah-gh-partial-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const configDir = path.join(homeDir, '.web-agent-hub', 'gh-profiles', 'release');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'hosts.yml'), 'fixture');
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const { exec } = fakeExec();
  for (const failedStage of ['auth', 'api']) {
    let healthy = false;
    const execFileSyncImpl = (binary, args, options) => {
      if (binary === 'gh' && options.env.GH_CONFIG_DIR === configDir) {
        if (!healthy && args[0] === failedStage) throw Object.assign(new Error('cold'), { code: 'ETIMEDOUT' });
        if (args[0] === 'auth') return 'active:release-owner';
      }
      return exec(binary, args, options);
    };
    const probe = () => probeHostToolchains({ homeDir, env: {}, execFileSyncImpl, playwrightSearchRoots: [] });
    const partial = probe();
    assert.equal(partial.probes.githubApi.ok, true);
    assert.deepEqual(partial.probes.githubApi.profiles.release, { ok: false, reason: 'github_etimedout' });
    healthy = true;
    now += 60000;
    const recovered = probe();
    assert.equal(recovered.probes.githubApi.profiles.release?.ok, true);
    now += 599999;
    assert.equal(probe(), recovered);
  }
});

test('background cache retries partial profiles and worker failures without restoring invalidated auth', (t) => {
  clearToolchainsCache();
  t.after(clearToolchainsCache);
  let now = 1000000, failStart = true;
  t.mock.method(Date, 'now', () => now);
  const workers = [];
  class ProbeWorker extends EventEmitter {
    constructor() { super(); if (failStart) throw new Error('failed'); workers.push(this); }
    unref() {}
    terminate() {}
  }
  const read = (refreshGitHub = false) => getCachedHostToolchains({ warn() {} }, { WorkerImpl: ProbeWorker, refreshGitHub });
  const healthy = { gh: 'auth:owner', ghPrOwners: ['owner'], ghActiveProfiles: { default: 'owner' },
    probes: { githubApi: { ok: true, profiles: { default: { ok: true } } } } };
  read();
  failStart = false;
  for (const outcome of ['error', 'exit', 'partial', 'success']) {
    const before = workers.length;
    now += 1;
    read();
    assert.equal(workers.length, before, 'failed probes must not spin on every heartbeat');
    now += 59999;
    read();
    assert.equal(workers.length, before + 1, `must retry before ${outcome}`);
    const worker = workers.at(-1);
    if (outcome === 'error') worker.emit('error', new Error('failed'));
    if (outcome === 'partial') worker.emit('message', { ...healthy, probes: { githubApi: { ok: true,
      profiles: { default: { ok: true }, release: { ok: false, reason: 'github_etimedout' } } } } });
    if (outcome === 'success') worker.emit('message', healthy);
    worker.emit('exit', outcome === 'error' ? 1 : 0);
    if (outcome === 'error' || outcome === 'exit') assert.equal(read()?.probes.githubApi.ok, false);
  }
  now += 599999;
  assert.equal(read(), healthy);
  const pending = read(true);
  assert.equal(pending.probes.githubApi.reason, 'github_probe_pending');
  assert.equal(pending.gh, undefined);
  assert.equal(pending.ghPrOwners, undefined);
  workers.at(-1).emit('exit', 1);
  assert.equal(read().ghActiveProfiles, undefined);
  assert.equal(read().probes.githubApi.ok, false);
});

test('background readiness never waits for process probes and becomes available to subsequent heartbeats', async (t) => {
  clearToolchainsCache();
  t.after(clearToolchainsCache);
  assert.equal(getCachedHostToolchains(), null);
  let value;
  const deadline = Date.now() + 15000;
  while (!(value = getCachedHostToolchains()) && Date.now() < deadline) await delay(25);
  assert.ok(value, 'background worker must publish readiness without blocking the event loop');
  assert.match(value.node, /^\d+\.\d+$/);
  assert.ok(Buffer.byteLength(JSON.stringify(value)) < 768);
  assert.equal(getCachedHostToolchains(), value);
  t.mock.method(Date, 'now', () => deadline + 600000);
  let expired = value;
  for (let attempt = 0; attempt < 100 && expired === value; attempt++) {
    expired = getCachedHostToolchains();
    if (expired === value) await delay(10);
  }
  assert.equal(expired?.probes.githubApi.reason, 'github_probe_pending', 'expired readiness must fail closed during refresh');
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
          assert.ok(options.timeout <= 800);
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
  assert.ok(!calls.some(({ binary }) => /npx|npm|playwright/.test(binary)));
});

test('ghPrOwners records only successful sanitized accounts, independently of Git transport', () => {
  const { exec } = fakeExec();
  const result = probeHostToolchains({ cacheTtlMs: 0, playwrightSearchRoots: [],
    execFileSyncImpl(binary, args, options) {
      if (binary === 'gh' && args[0] === 'auth' && !args.includes('--active')) {
        assert.match(args.at(-1), /state.*success/);
        return 'example-owner\nalice_microsoft\nexample-owner\nghp_secret\nC:\\private';
      }
      return exec(binary, args, options);
    },
  });
  assert.deepEqual(result.ghPrOwners, ['example-owner', 'alice_microsoft']);
});

test('optional account listing timeout does not overwrite successful active profile API evidence', () => {
  const { exec } = fakeExec();
  const result = probeHostToolchains({ cacheTtlMs: 0, playwrightSearchRoots: [],
    execFileSyncImpl(binary, args, options) {
      if (binary === 'gh' && args[0] === 'auth' && !args.includes('--active')) {
        throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      }
      return exec(binary, args, options);
    },
  });
  assert.equal(result.gh, 'auth:example-owner');
  assert.deepEqual(result.probes.githubApi.profiles.default, { ok: true });
});

test('isolated GitHub profiles contribute authenticated owners even if the default is unauthenticated', (t) => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wah-profile-probe-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const configDir = path.join(homeDir, '.web-agent-hub', 'gh-profiles', 'example-owner');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'hosts.yml'), 'fixture');
  const { exec } = fakeExec();
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const options = {
    homeDir, env: { GH_TOKEN: 'fixture', GITHUB_TOKEN: 'fixture' },
    playwrightSearchRoots: [],
    execFileSyncImpl(binary, args, options) {
      if (args[0] === 'api') assert.equal(options.env.GH_CONFIG_DIR, configDir);
      if (binary !== 'gh' || args[0] !== 'auth') return exec(binary, args, options);
      if (options.env.GH_CONFIG_DIR !== configDir) return '';
      assert.equal(options.env.GH_TOKEN, undefined);
      assert.equal(options.env.GITHUB_TOKEN, undefined);
      return 'active:example-owner\nEXAMPLE-OWNER\nghp_secret';
    },
  };
  const result = probeHostToolchains(options);
  assert.equal(result.gh, 'auth:example-owner');
  assert.deepEqual(result.ghPrOwners, ['example-owner']);
  assert.deepEqual(result.ghActiveProfiles, { default: null, 'example-owner': 'example-owner' });
  assert.deepEqual(result.probes.githubApi, { ok: true, profiles: { 'example-owner': { ok: true } } });
  now += 599999;
  assert.equal(probeHostToolchains(options), result, 'intentionally unused default is not a failed profile probe');
});

test('GitHub API failures are classified without copying credential-bearing diagnostics', () => {
  const env = { GH_TOKEN: 'fixture', GITHUB_TOKEN: 'fixture', GH_ENTERPRISE_TOKEN: 'fixture',
    GITHUB_ENTERPRISE_TOKEN: 'fixture', GH_DEBUG: 'api' };
  for (const [error, expected] of [
    [null, { ok: true }],
    [{ code: 'EPERM' }, { ok: false, reason: 'github_eperm' }],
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
    assert.equal(calls[0].options.timeout, 5000);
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
  assert.deepEqual(await runTurnPreflight(input, { execFileSyncImpl }), { ok: false, reason: 'github_api_failed' });
  assert.deepEqual(commands, ['-e', '--version', '-e', '--version', '--version']);
  assert.deepEqual(await runTurnPreflight({ ...input, workspaceDir: path.join(root, 'missing') }, { execFileSyncImpl }),
    { ok: false, reason: 'workspace_missing' });
});

test('real pipe and Git checks complete within the write turn budget without a GitHub binding', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-live-preflight-'));
  t.after(() => fs.rmdirSync(root));
  const started = performance.now();
  const result = await runTurnPreflight({ executionMode: 'autopilot', taskType: 'refactor',
    workspaceDir: root, repo: 'octocat/example', githubProfileOptions: { homeDir: root, env: {} } });
  assert.deepEqual(result, { ok: true, githubTaskContext: null });
  assert.ok(performance.now() - started < 5500);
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
        ? 'active:example-owner\nanother' : exec(binary, args, options);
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
