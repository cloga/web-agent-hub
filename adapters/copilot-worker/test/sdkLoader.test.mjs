import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import net from 'node:net';
import {
  loadCopilotSdk, resolveSdkEntry, resolveNpmCli, installSdkDependencies,
  sdkInstallLockAddress, buildCopilotClientOptions, resolveEffectiveCopilotBin,
  resolveBundledRuntimeForSdk, findPackageRootFromEntry,
} from '../src/sdkLoader.mjs';
import { buildCopilotWorkerRelease } from '../scripts/build-release.mjs';
import zlib from 'node:zlib';

const logger = { warn() {}, info() {} };
const missing = () => { throw Object.assign(new Error('SDK not installed'), { code: 'ERR_MODULE_NOT_FOUND' }); };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-sdk-loader-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root, runtimeDir: path.join(root, 'runtime'), cwd: root, env: {}, platform: 'linux', logger, workerVersion: 'test-worker',
    importImpl: async (target) => target === '@github/copilot-sdk' ? missing() : import(target),
  };
}
function sdk(modulesDir, pkg = { exports: { '.': { import: './entry.mjs' } } }) {
  const dir = path.join(modulesDir, '@github', 'copilot-sdk');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
  fs.writeFileSync(path.join(dir, 'entry.mjs'), 'export class CopilotClient {};\n');
  return dir;
}

function bundledSdk(dir, source = 'export class CopilotClient {}', type = 'module') {
  fs.mkdirSync(path.join(dir, 'copilot-sdk'), { recursive: true });
  if (type) fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type }));
  const entry = path.join(dir, 'copilot-sdk', 'index.js');
  fs.writeFileSync(entry, source);
  return entry;
}

test('runtime-matched bundled SDK takes precedence without npm or runtime writes', async (t) => {
  const opts = fixture(t);
  const pkg = path.join(opts.root, 'copilot', 'pkg', 'win32-x64', '1.0.124-2');
  const entry = bundledSdk(pkg);
  const copilotBin = path.join(pkg, 'prebuilds', 'win32-x64', 'copilot-runtime.exe');
  bundledSdk(path.join(opts.root, 'copilot', 'pkg', 'win32-x64', '1.0.125'));
  const calls = [];
  const mod = await loadCopilotSdk({
    ...opts, copilotBin, env: { LOCALAPPDATA: opts.root },
    importImpl: async (target) => { calls.push(target); return opts.importImpl(target); },
    installImpl: () => assert.fail('must not install'),
  });
  assert.equal(typeof mod.CopilotClient, 'function');
  assert.deepEqual(calls, [pathToFileURL(entry).href]);
  assert.equal(fs.existsSync(opts.runtimeDir), false);
});

test('Windows package discovery uses runtime version ordering and skips incompatible bundles', async (t) => {
  const opts = fixture(t);
  const root = path.join(opts.root, 'copilot', 'pkg', 'win32-x64');
  const entries = [
    bundledSdk(path.join(root, '1.0.124-2')),
    bundledSdk(path.join(root, '1.0.124-10')),
    bundledSdk(path.join(root, '1.0.124')),
    bundledSdk(path.join(root, '1.0.125'), 'export const CopilotClient = 42;'),
    bundledSdk(path.join(root, '1.0.126'), 'not valid javascript!'),
  ];
  bundledSdk(path.join(root, 'not-a-version'));
  const warnings = [];
  for (const expected of entries.slice(0, 3).reverse()) {
    const calls = [];
    const mod = await loadCopilotSdk({
      ...opts, platform: 'win32', env: { LOCALAPPDATA: opts.root },
      logger: { warn(...args) { warnings.push(args); } },
      importImpl: async (target) => { calls.push(target); return opts.importImpl(target); },
      installImpl: () => assert.fail('must not install'),
    });
    assert.equal(typeof mod.CopilotClient, 'function');
    assert.deepEqual(calls, [entries[4], entries[3], expected].map((entry) => pathToFileURL(entry).href));
    fs.rmSync(path.dirname(path.dirname(expected)), { recursive: true });
  }
  assert.ok(warnings.length >= 6);
  assert.equal(fs.existsSync(opts.runtimeDir), false);
});

test('unreadable bundled package roots warn and do not block later candidates', async (t) => {
  const opts = fixture(t);
  const root = path.join(opts.root, 'copilot', 'pkg');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'win32-x64'), 'not a directory');
  sdk(path.join(opts.cwd, 'node_modules'));
  const warnings = [];
  const mod = await loadCopilotSdk({
    ...opts, platform: 'win32', env: { LOCALAPPDATA: opts.root },
    logger: { warn(...args) { warnings.push(args); } },
    installImpl: () => assert.fail('must not install'),
  });
  assert.equal(typeof mod.CopilotClient, 'function');
  assert.ok(warnings.length);
});

test('Desktop App bundle without a package scope is loaded or safely skipped using real Node behavior', async (t) => {
  const opts = fixture(t);
  const entry = bundledSdk(path.join(opts.root, 'Programs', 'GitHub Copilot'), undefined, null);
  const good = sdk(path.join(opts.cwd, 'node_modules'));
  let direct;
  try { direct = await import(pathToFileURL(entry).href); } catch (error) {
    assert.ok(error instanceof SyntaxError);
  }
  const calls = [];
  const mod = await loadCopilotSdk({
    ...opts, platform: 'win32', env: { LOCALAPPDATA: opts.root },
    importImpl: async (target) => { calls.push(target); return opts.importImpl(target); },
    installImpl: () => assert.fail('must not install'),
  });
  assert.equal(typeof mod.CopilotClient, 'function');
  assert.equal(calls[0], pathToFileURL(entry).href);
  assert.equal(mod, direct || await import(pathToFileURL(path.join(good, 'entry.mjs')).href));
  assert.equal(fs.existsSync(path.join(path.dirname(path.dirname(entry)), 'package.json')), false);
});

test('incompatible bundled SDKs do not suppress managed recovery', async (t) => {
  const opts = fixture(t);
  bundledSdk(path.join(opts.root, 'Programs', 'GitHub Copilot'), 'export const unrelated = true;');
  let installs = 0;
  const mod = await loadCopilotSdk({
    ...opts, platform: 'win32', env: { LOCALAPPDATA: opts.root },
    installImpl: async ({ cwd }) => { installs++; sdk(path.join(cwd, 'node_modules')); },
  });
  assert.equal(typeof mod.CopilotClient, 'function');
  assert.equal(installs, 1);
});

test('an environment-selected runtime bundle is found on non-Windows platforms', async (t) => {
  const opts = fixture(t);
  const pkg = path.join(opts.root, 'copilot', 'pkg', 'linux-x64', '1.0.124');
  const entry = bundledSdk(pkg);
  const mod = await loadCopilotSdk({
    ...opts, env: { COPILOT_CLI_BIN: path.join(pkg, 'prebuilds', 'linux-x64', 'copilot-runtime') },
    installImpl: () => assert.fail('must not install'),
  });
  assert.equal(mod, await import(pathToFileURL(entry).href));
});

test('native and user-managed SDKs require a callable CopilotClient export', async (t) => {
  const opts = fixture(t);
  await assert.rejects(loadCopilotSdk({
    ...opts, importImpl: async () => ({ CopilotClient: {} }),
    installImpl: () => assert.fail('must not install'),
  }), { isSdkUnavailable: true, message: /native-import.*CopilotClient/ });
  const dir = sdk(path.join(opts.cwd, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'entry.mjs'), 'export const CopilotClient = false;');
  await assert.rejects(loadCopilotSdk({
    ...opts, installImpl: () => assert.fail('must not install'),
  }), { isSdkUnavailable: true, message: /candidate-import.*CopilotClient/ });
});

test('native SDK import remains first and does not install or touch runtime directories', async (t) => {
  const opts = fixture(t);
  const native = { CopilotClient: class {} };
  assert.equal(await loadCopilotSdk({
    ...opts, importImpl: async () => native, installImpl: () => assert.fail('must not install'),
  }), native);
  assert.equal(fs.existsSync(opts.runtimeDir), false);
});

test('ESM fallback imports real files under NODE_PATH, sdk cache and both cwd layouts in precedence order', async (t) => {
  const opts = fixture(t);
  const modules = [
    path.join(opts.root, 'external modules #1'),
    path.join(opts.root, 'external modules #2'),
    path.join(opts.runtimeDir, 'sdk-deps', 'node_modules'),
    path.join(opts.cwd, 'node_modules'),
    path.join(opts.cwd, 'adapters', 'copilot-worker', 'node_modules'),
  ];
  const dirs = modules.map((dir) => sdk(dir));
  opts.env.NODE_PATH = modules.slice(0, 2).join(path.delimiter);
  for (const dir of dirs) {
    const calls = [];
    const mod = await loadCopilotSdk({
      ...opts,
      importImpl: async (target) => {
        calls.push(target);
        return opts.importImpl(target);
      },
      installImpl: () => assert.fail('must not install'),
    });
    assert.equal(typeof mod.CopilotClient, 'function');
    assert.equal(calls[1], pathToFileURL(path.join(dir, 'entry.mjs')).href);
    fs.rmSync(dir, { recursive: true });
  }
});

test('entry resolution supports conditional, string, module and main entries but rejects invalid exports', (t) => {
  const opts = fixture(t);
  for (const pkg of [
    { exports: { '.': { types: './types.d.ts', import: './entry.mjs', require: './wrong.cjs' } } },
    { exports: { '.': { node: { import: './entry.mjs' } } } },
    { exports: { '.': './entry.mjs' } },
    { exports: './entry.mjs' },
    { exports: { '.': { default: './entry.mjs' } } },
    { module: './entry.mjs', main: './wrong.cjs' },
    { main: './entry.mjs' },
  ]) {
    const dir = sdk(path.join(opts.root, 'modules'), pkg);
    assert.equal(resolveSdkEntry(dir), path.join(dir, 'entry.mjs'));
  }
  for (const pkg of [
    { exports: { '.': null }, main: './entry.mjs' },
    { exports: { '.': { require: './wrong.cjs' } }, main: './entry.mjs' },
    { exports: { '.': '../outside.mjs' } },
    { main: './missing.mjs' },
  ]) {
    assert.throws(() => resolveSdkEntry(sdk(path.join(opts.root, 'modules'), pkg)));
  }
});

test('bad candidate does not hide a later usable SDK and never triggers a reinstall', async (t) => {
  const opts = fixture(t);
  sdk(path.join(opts.root, 'bad'), { main: './missing.mjs' });
  sdk(path.join(opts.root, 'good'));
  const mod = await loadCopilotSdk({
    ...opts, env: { NODE_PATH: [path.join(opts.root, 'bad'), path.join(opts.root, 'good')].join(path.delimiter) },
    installImpl: () => assert.fail('must not install'),
  });
  assert.equal(typeof mod.CopilotClient, 'function');
  await assert.rejects(loadCopilotSdk({
    ...opts, env: { NODE_PATH: path.join(opts.root, 'bad') }, installImpl: () => assert.fail('must not install'),
  }), { isSdkUnavailable: true, message: /candidate-import/ });
});

test('automatic install is single-flight, initializes only isolated deps and immediately imports the installed SDK', async (t) => {
  const opts = fixture(t);
  let installs = 0;
  const load = () => loadCopilotSdk({
    ...opts,
    async installImpl({ cwd, signal, timeoutMs, env }) {
      installs++;
      assert.equal(cwd, path.join(opts.runtimeDir, 'sdk-deps'));
      assert.equal(timeoutMs, 180000);
      assert.equal(signal.aborted, false);
      assert.equal(env, opts.env);
      assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'))).private, true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      sdk(path.join(cwd, 'node_modules'));
    },
  });
  const results = await Promise.all(Array.from({ length: 10 }, load));
  assert.equal(installs, 1);
  assert.ok(results.every((mod) => mod === results[0]));
  await load();
  assert.equal(installs, 1);
  assert.equal(fs.existsSync(path.join(opts.cwd, 'package.json')), false);
  assert.equal(fs.existsSync(path.join(opts.runtimeDir, 'sdk-deps', 'install.lock')), false);
});

test('failed installs are flagged, logged without ANSI or credentials and cooled down for exactly ten minutes', async (t) => {
  const opts = fixture(t);
  let time = 1000;
  let calls = 0;
  const warnings = [];
  const installImpl = async () => {
    calls++;
    throw new Error('\x1b[31mregistry https://user:password@example.test unavailable\x1b[0m');
  };
  const load = () => loadCopilotSdk({ ...opts, now: () => time, installImpl, logger: { warn(...args) { warnings.push(args); } } });
  await assert.rejects(load(), { isSdkUnavailable: true });
  assert.equal(JSON.stringify(warnings).includes('user:password'), false);
  assert.equal(JSON.stringify(warnings).includes('\\u001b'), false);
  time += 599999;
  await assert.rejects(load(), /cooling down/);
  assert.equal(calls, 1);
  time++;
  await assert.rejects(load(), { isSdkUnavailable: true });
  assert.equal(calls, 2);
});

test('persisted cooldown protects restarted workers without invoking npm', async (t) => {
  const opts = fixture(t);
  const deps = path.join(opts.runtimeDir, 'sdk-deps');
  fs.mkdirSync(deps, { recursive: true });
  fs.writeFileSync(path.join(deps, 'install-failure.json'), JSON.stringify({ failedAt: Date.now(), workerVersion: opts.workerVersion }));
  await assert.rejects(loadCopilotSdk({
    ...opts, installImpl: () => assert.fail('must honor persisted cooldown'),
  }), { isSdkUnavailable: true, message: /cooling down/ });
});

test('a live install lock is not stolen, lock waits time out and enter local cooldown', async (t) => {
  const opts = fixture(t);
  const deps = path.join(opts.runtimeDir, 'sdk-deps');
  const key = process.platform === 'win32' ? deps.toLowerCase() : deps;
  const address = sdkInstallLockAddress(key);
  const lock = net.createServer((socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    lock.once('error', reject);
    lock.listen(address, resolve);
  });
  t.after(() => new Promise((resolve) => lock.close(resolve)));
  await assert.rejects(loadCopilotSdk({
    ...opts, timeoutMs: 20, installImpl: () => assert.fail('must not steal lock'),
  }), { isSdkUnavailable: true, message: /timed out/ });
  assert.equal(lock.listening, true);
  await assert.rejects(loadCopilotSdk({
    ...opts, installImpl: () => assert.fail('must honor cooldown after waiting'),
  }), /cooling down/);
});

test('an installer that reports success without a valid local package fails and preserves an existing manifest', async (t) => {
  const opts = fixture(t);
  const deps = path.join(opts.runtimeDir, 'sdk-deps');
  fs.mkdirSync(deps, { recursive: true });
  const manifest = '{"name":"existing-isolated-project","private":true}';
  fs.writeFileSync(path.join(deps, 'package.json'), manifest);
  await assert.rejects(loadCopilotSdk({ ...opts, installImpl: async () => {} }), {
    isSdkUnavailable: true, message: /install/,
  });
  assert.equal(fs.readFileSync(path.join(deps, 'package.json'), 'utf8'), manifest);
  assert.equal(fs.existsSync(path.join(deps, 'install.lock')), false);
});

test('hung installs respect the deadline, abort their child signal and enter failure cooldown', async (t) => {
  const opts = fixture(t);
  let signal;
  await assert.rejects(loadCopilotSdk({
    ...opts, timeoutMs: 20,
    installImpl: (args) => { signal = args.signal; return new Promise(() => {}); },
  }), { isSdkUnavailable: true, message: /timed out/ });
  assert.equal(signal.aborted, true);
  await assert.rejects(loadCopilotSdk({
    ...opts, installImpl: () => assert.fail('must not retry during cooldown'),
  }), /cooling down/);
});

test('native evaluation failures are explicit and cannot trigger package installation', async (t) => {
  const opts = fixture(t);
  await assert.rejects(loadCopilotSdk({
    ...opts, importImpl: async () => { throw new Error('SDK evaluation failed'); },
    installImpl: () => assert.fail('must not install'),
  }), { isSdkUnavailable: true, message: /native-import.*SDK evaluation failed/ });
});

test('npm is executed through Node with fixed argument array, no shell and a bounded child lifetime', async (t) => {
  const opts = fixture(t);
  const bin = path.join(opts.root, 'node bin');
  const cli = path.join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, '');
  const env = {
    PATH: bin, NPM_CONFIG_GLOBAL: 'true', npm_config_prefix: 'C:\\live profile',
    NPM_CONFIG_LOCATION: 'global', NPM_CONFIG_WORKSPACES: 'true',
    NPM_CONFIG_REGISTRY: 'https://registry.example.test', NPM_CONFIG_STRICT_SSL: 'true',
    npm_config_userconfig: 'C:\\corporate.npmrc', NPM_CONFIG_GLOBALCONFIG: 'C:\\global.npmrc',
    HTTP_PROXY: 'http://proxy.test', HTTPS_PROXY: 'http://proxy.test', NO_PROXY: 'localhost',
  };
  assert.equal(resolveNpmCli({ env, execPath: path.join(bin, 'node.exe') }), cli);
  assert.throws(() => resolveNpmCli({ env: {}, execPath: path.join(opts.root, 'missing', 'node.exe') }), { code: 'NPM_NOT_FOUND' });
  const controller = new AbortController();
  await installSdkDependencies({
    cwd: opts.root, env, signal: controller.signal,
    execFileImpl(command, args, options, callback) {
      assert.equal(command, process.execPath);
      assert.deepEqual(args.slice(1), [
        'install', '--no-audit', '--no-fund', '--omit=dev', '--global=false',
        '--prefix', opts.root, '--workspaces=false',
        '@github/copilot-sdk@^1.0.34',
      ]);
      assert.equal(options.shell, undefined);
      assert.equal(options.timeout, 90000);
      assert.equal(options.signal, controller.signal);
      assert.equal(options.cwd, opts.root);
      assert.deepEqual(options.env, {
        PATH: bin, NPM_CONFIG_STRICT_SSL: 'true',
        NPM_CONFIG_REGISTRY: 'https://registry.example.test',
        npm_config_userconfig: 'C:\\corporate.npmrc', NPM_CONFIG_GLOBALCONFIG: 'C:\\global.npmrc',
        HTTP_PROXY: 'http://proxy.test', HTTPS_PROXY: 'http://proxy.test', NO_PROXY: 'localhost',
      });
      assert.equal(fs.existsSync(path.join(opts.root, 'sdk-install.npmrc')), false);
      assert.equal(env.NPM_CONFIG_GLOBAL, 'true', 'caller environment must not be changed');
      callback(null);
    },
  });
});

function npmFixture(t) {
  const opts = fixture(t);
  const bin = path.join(opts.root, 'bin');
  const cli = path.join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, '');
  return { ...opts, env: { PATH: bin } };
}

test('npm tries host defaults before isolated public fallback with only the remaining deadline budget', async (t) => {
  const opts = npmFixture(t);
  const env = {
    ...opts.env, npm_config_registry: 'https://enterprise.test',
    NPM_CONFIG_USERCONFIG: 'enterprise.npmrc', npm_config_globalconfig: 'global.npmrc',
    NPM_CONFIG_GLOBAL: 'true', HTTPS_PROXY: 'http://proxy.test',
  };
  let time = 0;
  const attempts = [];
  await installSdkDependencies({
    cwd: opts.root, env, now: () => time, timeoutMs: 180000,
    execFileImpl(command, args, options, callback) {
      attempts.push({ args, options });
      if (attempts.length === 1) {
        time = 45000;
        callback(Object.assign(new Error('Command failed: lengthy executable path'), { code: 1 }), '', 'npm ERR! code E403');
      } else {
        callback(null, 'installed', '');
      }
    },
  });
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].args.includes('--userconfig'), false);
  assert.equal(attempts[0].args.some((arg) => arg.startsWith('--registry')), false);
  assert.equal(attempts[0].options.timeout, 90000);
  assert.equal(attempts[0].options.env.NPM_CONFIG_GLOBAL, undefined);
  assert.equal(attempts[0].options.env.NPM_CONFIG_USERCONFIG, 'enterprise.npmrc');
  assert.equal(attempts[0].options.env.npm_config_registry, 'https://enterprise.test');
  assert.equal(attempts[0].options.env.npm_config_globalconfig, 'global.npmrc');
  assert.ok(attempts[1].args.includes('--registry=https://registry.npmjs.org'));
  assert.ok(attempts[1].args.includes('--userconfig'));
  assert.equal(fs.readFileSync(path.join(opts.root, 'sdk-install.npmrc'), 'utf8'), '');
  assert.equal(attempts[1].options.timeout, 135000);
  assert.equal(attempts[1].options.env.NPM_CONFIG_GLOBAL, undefined);
  assert.equal(attempts[1].options.env.NPM_CONFIG_USERCONFIG, undefined);
  assert.equal(attempts[1].options.env.npm_config_registry, undefined);
  assert.equal(attempts[1].options.env.npm_config_globalconfig, undefined);
  assert.equal(attempts[1].options.env.HTTPS_PROXY, 'http://proxy.test');
});

for (const mode of ['aborted', 'budget']) {
  test(`npm does not retry after user cancellation or exhausted budget (${mode})`, async (t) => {
    const opts = npmFixture(t);
    const controller = new AbortController();
    let attempts = 0;
    let time = 0;
    await assert.rejects(installSdkDependencies({
      cwd: opts.root, env: opts.env, signal: controller.signal, now: () => time,
      execFileImpl(command, args, options, callback) {
        attempts++;
        if (mode === 'aborted') controller.abort();
        if (mode === 'budget') time = 180000;
        callback(Object.assign(new Error('installation stopped'), {
          ...(mode === 'killed' ? { killed: true } : { code: mode }),
        }), '', 'npm error installation stopped');
      },
    }), /installation stopped/);
    assert.equal(attempts, 1);
  });
}

for (const mode of ['killed', 'ETIMEDOUT', 'ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE', 'E401', 'ENOTFOUND']) {
  test(`npm can recover from a host attempt failure (${mode}) within a split budget`, async (t) => {
    const opts = npmFixture(t);
    let time = 0;
    let attempts = 0;
    await installSdkDependencies({
      cwd: opts.root, env: opts.env, timeoutMs: 10000, now: () => time,
      execFileImpl(command, args, options, callback) {
        attempts++;
        if (attempts === 1) {
          assert.equal(options.timeout, 4000);
          time = 4000;
          callback(Object.assign(new Error(mode), { code: mode, killed: mode === 'killed' }), '', mode);
        } else {
          assert.equal(options.timeout, 6000);
          callback(null);
        }
      },
    });
    assert.equal(attempts, 2);
  });
}

test('npm reports both failed attempts with separate sanitized labels', async (t) => {
  const opts = npmFixture(t);
  let attempts = 0;
  await assert.rejects(installSdkDependencies({
    cwd: opts.root, env: opts.env,
    execFileImpl(command, args, options, callback) {
      attempts++;
      callback(Object.assign(new Error('failed'), { code: 1 }), '',
        attempts === 1 ? 'npm error E401 token=host-secret' : 'npm error ENOTFOUND https://user:public-secret@registry.test');
    },
  }), (error) => {
    assert.match(error.message, /Host npm configuration attempt:.*E401/);
    assert.match(error.message, /Public registry fallback attempt:.*ENOTFOUND/);
    assert.doesNotMatch(error.message, /host-secret|public-secret/);
    return true;
  });
});

test('the total loader deadline retains host diagnostics when public fallback stalls', async (t) => {
  const opts = npmFixture(t);
  const warnings = [];
  let attempts = 0;
  let fallbackAborted = false;
  await assert.rejects(loadCopilotSdk({
    ...opts, timeoutMs: 150,
    logger: { warn(...args) { warnings.push(args); } },
    installImpl: (args) => installSdkDependencies({
      ...args,
      execFileImpl(command, argv, options, callback) {
        attempts++;
        if (attempts === 1) {
          callback(Object.assign(new Error('host certificate failure'), { code: 'CERT_HAS_EXPIRED' }), '',
            'npm error CERT_HAS_EXPIRED token=host-secret');
        } else {
          options.signal.addEventListener('abort', () => {
            fallbackAborted = true;
            queueMicrotask(() => callback(Object.assign(new Error('public fallback aborted'), { code: 'ABORT_ERR' })));
          }, { once: true });
        }
      },
    }),
  }), (error) => {
    assert.match(error.message, /Host npm configuration attempt:.*CERT_HAS_EXPIRED/);
    assert.match(error.message, /Public registry fallback attempt:.*timed out after 150ms/);
    assert.doesNotMatch(error.message, /host-secret/);
    return true;
  });
  assert.equal(attempts, 2);
  assert.equal(fallbackAborted, true);
  assert.match(JSON.stringify(warnings), /Host npm configuration attempt:.*CERT_HAS_EXPIRED/);
  assert.match(JSON.stringify(warnings), /Public registry fallback attempt:.*timed out/);
  assert.doesNotMatch(JSON.stringify(warnings), /host-secret/);
});

test('npm diagnostics prioritize real stderr and redact credentials before logging and truncation', async (t) => {
  const opts = npmFixture(t);
  const secrets = [
    'url-user:short', 'short-auth', 'short-pass', 'tiny-bearer', 'basic-value', 'quoted secret', 'npm_testsecret',
    'ansi-auth', 'ansi-pass', 'ansi-bearer', 'ansi-user:secret',
    'credentialSuffix', 'authSuffix', 'quotedSuffix',
  ];
  let attempts = 0;
  const warnings = [];
  await assert.rejects(loadCopilotSdk({
    ...opts,
    logger: { warn(...args) { warnings.push(args); } },
    installImpl: (args) => installSdkDependencies({
      ...args,
      execFileImpl(command, argv, options, callback) {
        attempts++;
        callback(Object.assign(new Error(`Command failed: ${'very-long-node-path '.repeat(30)}`), { code: 1 }), '', [
          'npm WARN noise',
          '\x1b[31mnpm ERR! code E401\x1b[0m',
          'npm error https://url-user:short@enterprise.test/feed _authToken=short-auth _password=short-pass',
          'npm error Authorization: Bearer tiny-bearer Basic basic-value token="quoted secret" npm_testsecret',
          'npm error \x1b[31m_authToken\x1b[0m=ansi-auth _password\x1b[0m=ansi-pass',
          'npm error Bearer\x1b[0m ansi-bearer https://ansi-user:\x1b[0msecret@enterprise.test/feed',
          'npm error password=prefix;credentialSuffix,tail&end _authToken=prefix,authSuffix;suffix _password="escaped\\"quotedSuffix"',
          ...Array.from({ length: 10 }, () => 'non-error noise'),
        ].join('\n'));
      },
    }),
  }), (error) => {
    assert.match(error.message, /^Copilot SDK unavailable \(install\): Host npm configuration attempt: npm ERR! code E401/);
    assert.match(error.message, /Public registry fallback attempt: npm ERR! code E401/);
    const output = error.message + JSON.stringify(warnings);
    assert.ok(!output.includes('very-long-node-path'));
    assert.ok(!output.includes('\\u001b'));
    for (const secret of secrets) assert.ok(!output.includes(secret), `leaked ${secret}`);
    return true;
  });
  assert.equal(attempts, 2);
});

test('npm uses nonempty stderr tail when npm error prefixes are absent', async (t) => {
  const opts = npmFixture(t);
  await assert.rejects(installSdkDependencies({
    cwd: opts.root, env: opts.env,
    execFileImpl(command, args, options, callback) {
      callback(Object.assign(new Error('Command failed: hidden.exe'), { code: 1 }), '', '\nproxy tunnel rejected\n\n');
    },
  }), /Host npm configuration attempt: proxy tunnel rejected\nPublic registry fallback attempt: proxy tunnel rejected/);
});

for (const previousVersion of [undefined, 'older-worker', 'test-worker']) {
  test(`persisted cooldown is version scoped (${previousVersion || 'legacy record'})`, async (t) => {
    const opts = fixture(t);
    const deps = path.join(opts.runtimeDir, 'sdk-deps');
    fs.mkdirSync(deps, { recursive: true });
    const failureFile = path.join(deps, 'install-failure.json');
    fs.writeFileSync(failureFile, JSON.stringify({ failedAt: Date.now(), workerVersion: previousVersion }));
    let installs = 0;
    const load = loadCopilotSdk({
      ...opts, installImpl: async ({ cwd }) => { installs++; sdk(path.join(cwd, 'node_modules')); },
    });
    if (previousVersion === opts.workerVersion) {
      await assert.rejects(load, /cooling down/);
      assert.equal(installs, 0);
    } else {
      assert.equal(typeof (await load).CopilotClient, 'function');
      assert.equal(installs, 1);
      assert.equal(fs.existsSync(failureFile), false);
    }
  });
}

test('an upgrade invalidates both in-memory and persisted failure cooldown', async (t) => {
  const opts = fixture(t);
  await assert.rejects(loadCopilotSdk({
    ...opts, installImpl: async () => { throw new Error('npm error E401'); },
  }), /E401/);
  const file = path.join(opts.runtimeDir, 'sdk-deps', 'install-failure.json');
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(record.workerVersion, opts.workerVersion);
  assert.ok(Number.isFinite(record.failedAt));
  const mod = await loadCopilotSdk({
    ...opts, workerVersion: 'upgraded-worker',
    installImpl: async ({ cwd }) => sdk(path.join(cwd, 'node_modules')),
  });
  assert.equal(typeof mod.CopilotClient, 'function');
});

test('user-global SDK candidates avoid network installation', async (t) => {
  const opts = fixture(t);
  const appData = path.join(opts.root, 'roaming');
  const prefix = path.join(opts.root, 'custom-prefix');
  for (const [env, modules] of [
    [{ APPDATA: appData }, path.join(appData, 'npm', 'node_modules')],
    [{ npm_config_prefix: prefix }, path.join(prefix, 'node_modules')],
  ]) {
    const dir = sdk(modules);
    const mod = await loadCopilotSdk({ ...opts, env, installImpl: () => assert.fail('must reuse SDK') });
    assert.equal(typeof mod.CopilotClient, 'function');
    fs.rmSync(dir, { recursive: true });
  }
});

test('an incomplete managed cache is repaired rather than treated as a successful concurrent install', async (t) => {
  const opts = fixture(t);
  sdk(path.join(opts.runtimeDir, 'sdk-deps', 'node_modules'), { main: './missing.mjs' });
  let installs = 0;
  const mod = await loadCopilotSdk({
    ...opts, installImpl: async ({ cwd }) => {
      installs++;
      const modules = path.join(cwd, 'node_modules');
      if (!fs.existsSync(path.join(modules, '@github', 'copilot-sdk'))) sdk(modules);
    },
  });
  assert.equal(installs, 1);
  assert.equal(typeof mod.CopilotClient, 'function');
});

test('release bundle contains the SDK loader and every relative runtime dependency', (t) => {
  const opts = fixture(t);
  const outDir = path.join(opts.root, 'bundle');
  buildCopilotWorkerRelease({ outDir });
  const bundle = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(outDir, 'bundle.bin'))));
  assert.ok(bundle.files['adapters/copilot-worker/src/sdkLoader.mjs']);
  assert.ok(bundle.files['adapters/shared/gitExec.mjs']);
  for (const [file, source] of Object.entries(bundle.files)) {
    if (!file.endsWith('.mjs')) continue;
    for (const match of source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]));
      assert.ok(bundle.files[target], `${file} requires missing ${target}`);
    }
  }
});

test('buildCopilotClientOptions adapts SDK v4, SDK v3, legacy mocks, and copilot-runtime binaries', () => {
  const v4Calls = [];
  const v4Mod = {
    RuntimeConnection: {
      forSpawnedStdio(opts) {
        v4Calls.push(opts);
        return { kind: 'spawned-stdio', ...opts };
      },
    },
  };
  const v4Opts = buildCopilotClientOptions(v4Mod, {
    copilotBin: 'C:\\tools\\copilot.exe',
    cliArgs: ['--secret-env-vars', 'COPILOT_HUB_HOST_TOKEN', '--disable-builtin-mcps'],
    cwd: 'C:\\repo',
    env: { PATH: 'x', COPILOT_HUB_HOST_TOKEN: 'secret-token', GH_CONFIG_DIR: 'C:\\gh' },
  });
  assert.equal(v4Opts.mode, 'coding-agent');
  assert.equal(v4Opts.runtime.kind, 'spawned-stdio');
  assert.equal(v4Opts.env, undefined);
  assert.equal(v4Opts.workingDirectory, undefined);
  assert.equal(v4Calls[0].path, 'C:\\tools\\copilot.exe');
  assert.deepEqual(v4Calls[0].args, ['--secret-env-vars', 'COPILOT_HUB_HOST_TOKEN', '--disable-builtin-mcps']);
  assert.equal(v4Calls[0].workingDirectory, 'C:\\repo');
  assert.equal(v4Calls[0].env.COPILOT_HUB_HOST_TOKEN, undefined);
  assert.equal(v4Calls[0].env.GH_CONFIG_DIR, 'C:\\gh');

  // copilot-runtime.exe rejects CLI-only flags; strip args and secret env vars directly.
  const runtimeOpts = buildCopilotClientOptions(v4Mod, {
    copilotBin: 'C:\\Users\\u\\AppData\\Local\\copilot\\pkg\\win32-x64\\1.0.125-0\\prebuilds\\win32-x64\\copilot-runtime.exe',
    cliArgs: ['--secret-env-vars', 'COPILOT_HUB_HOST_TOKEN'],
    cwd: 'C:\\repo',
  });
  assert.equal(runtimeOpts.mode, 'coding-agent');
  assert.equal(runtimeOpts.runtime.args, undefined);
  assert.equal(runtimeOpts.runtime.env.COPILOT_HUB_HOST_TOKEN, undefined);

  // SDK v3 uses RuntimeConnection.forStdio without duplicating top-level env.
  const v3Mod = {
    RuntimeConnection: {
      forStdio(opts) { return { kind: 'stdio', ...opts }; },
    },
  };
  const v3Opts = buildCopilotClientOptions(v3Mod, {
    copilotBin: 'copilot',
    cliArgs: ['--disable-builtin-mcps'],
    cwd: '/repo',
    env: { GH_CONFIG_DIR: '/gh', WEB_AGENT_HUB_HOST_TOKEN: 'secret' },
  });
  assert.equal(v3Opts.mode, undefined);
  assert.equal(v3Opts.env, undefined);
  assert.equal(v3Opts.workingDirectory, '/repo');
  assert.equal(v3Opts.connection.kind, 'stdio');
  assert.equal(v3Opts.connection.env.GH_CONFIG_DIR, '/gh');
  assert.equal(v3Opts.connection.env.WEB_AGENT_HUB_HOST_TOKEN, undefined);

  // Bare command names are resolved via env.PATH for SDK v4/v3 so existsSync checks succeed.
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-copilot-bin-'));
  try {
    const fakeCopilot = path.join(binDir, process.platform === 'win32' ? 'copilot.exe' : 'copilot');
    fs.writeFileSync(fakeCopilot, '');
    const bareOpts = buildCopilotClientOptions(v4Mod, {
      copilotBin: 'copilot',
      cwd: binDir,
      env: { PATH: binDir },
    });
    assert.equal(bareOpts.runtime.path.toLowerCase(), fakeCopilot.toLowerCase());
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
  }

  // Legacy / mock SDK without RuntimeConnection keeps cliPath/cliArgs/connection shape.
  const legacyOpts = buildCopilotClientOptions({}, {
    copilotBin: 'copilot',
    cliArgs: ['--disable-builtin-mcps'],
    cwd: '/repo',
    env: { AZURE_CONFIG_DIR: '/az' },
  });
  assert.equal(legacyOpts.cliPath, 'copilot');
  assert.equal(legacyOpts.connection.kind, 'stdio');
  assert.equal(legacyOpts.env.AZURE_CONFIG_DIR, '/az');
});

for (const staleLock of [false, true]) test(`overlapping workers serialize npm installation (orphan files: ${staleLock})`, async (t) => {
  const opts = fixture(t);
  if (staleLock) {
    let child;
    await new Promise((resolve, reject) => {
      child = execFile(process.execPath, ['-e', ''], (err) => err ? reject(err) : resolve());
    });
    const deps = path.join(opts.runtimeDir, 'sdk-deps');
    fs.mkdirSync(deps, { recursive: true });
    fs.writeFileSync(path.join(deps, 'install.lock'), JSON.stringify({ pid: child.pid, token: 'dead-owner' }));
    fs.writeFileSync(path.join(deps, 'install.lock.reclaim'), '');
  }
  const moduleUrl = new URL('../src/sdkLoader.mjs', import.meta.url).href;
  const code = `
    import { loadCopilotSdk } from ${JSON.stringify(moduleUrl)};
    import fs from 'node:fs';
    import path from 'node:path';
    await loadCopilotSdk({
      runtimeDir: ${JSON.stringify(opts.runtimeDir)}, cwd: ${JSON.stringify(opts.cwd)}, env: {}, platform: 'linux',
      logger: { warn() {}, info() {} },
      importImpl: async (s) => {
        if (s === '@github/copilot-sdk') throw Object.assign(new Error('missing'), { code: 'ERR_MODULE_NOT_FOUND' });
        return import(s);
      },
      installImpl: async ({ cwd }) => {
        fs.appendFileSync(path.join(cwd, 'installs.txt'), 'install\\n');
        await new Promise((r) => setTimeout(r, 100));
        const dir = path.join(cwd, 'node_modules', '@github', 'copilot-sdk');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ main: './entry.mjs' }));
        fs.writeFileSync(path.join(dir, 'entry.mjs'), 'export class CopilotClient {}');
      },
    });
  `;
  const run = () => new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', code], { timeout: 10000 }, (err) => err ? reject(err) : resolve());
  });
  await Promise.all([run(), run(), run(), run()]);
  assert.equal(fs.readFileSync(path.join(opts.runtimeDir, 'sdk-deps', 'installs.txt'), 'utf8'), 'install\n');
});

test('a crashed worker releases its OS-owned install lock without stale-lock cleanup', async (t) => {
  const opts = fixture(t);
  const deps = path.join(opts.runtimeDir, 'sdk-deps');
  const key = process.platform === 'win32' ? deps.toLowerCase() : deps;
  const address = sdkInstallLockAddress(key);
  const child = execFile(process.execPath, ['-e', `
    require('node:net').createServer().listen(${JSON.stringify(address)}, () => console.log('locked'));
  `], { timeout: 10000 });
  t.after(() => child.kill());
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error('lock fixture exited before readiness: ' + code)));
  });
  const exit = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await exit;
  let installs = 0;
  const mod = await loadCopilotSdk({
    ...opts, installImpl: async ({ cwd }) => { installs++; sdk(path.join(cwd, 'node_modules')); },
  });
  assert.equal(installs, 1);
  assert.equal(typeof mod.CopilotClient, 'function');
});

test('buildCopilotClientOptions prefers SDK-paired copilot-runtime on Linux/macOS when COPILOT_CLI_BIN is unset', async (t) => {
  const opts = fixture(t);
  const modulesDir = path.join(opts.cwd, 'node_modules');
  const sdkDir = path.join(modulesDir, '@github', 'copilot-sdk');
  fs.mkdirSync(sdkDir, { recursive: true });
  fs.writeFileSync(path.join(sdkDir, 'package.json'), JSON.stringify({ main: './entry.mjs' }));
  fs.writeFileSync(path.join(sdkDir, 'entry.mjs'), [
    'export class CopilotClient {}',
    'export const RuntimeConnection = { forStdio: (cfg) => ({ kind: "stdio", ...cfg }) };',
  ].join('\n'));
  const pairedRuntime = path.join(modulesDir, '@github', 'copilot-sdk-linux-x64', 'prebuilds', 'linux-x64', 'copilot-runtime');
  fs.mkdirSync(path.dirname(pairedRuntime), { recursive: true });
  fs.writeFileSync(pairedRuntime, '#!/bin/sh\n');

  const globalBinDir = path.join(opts.root, 'global-bin');
  fs.mkdirSync(globalBinDir, { recursive: true });
  const globalCli = path.join(globalBinDir, 'copilot');
  fs.writeFileSync(globalCli, '#!/bin/sh\n');

  const mod = await loadCopilotSdk({
    ...opts,
    platform: 'linux',
    arch: 'x64',
    installImpl: () => assert.fail('must not install'),
  });

  // 1) Default bare 'copilot' without COPILOT_CLI_BIN picks the SDK-paired runtime over global PATH CLI,
  // strips CLI-only args, and scrubs Hub secret env vars.
  const clientOpts = buildCopilotClientOptions(mod, {
    copilotBin: 'copilot',
    cliArgs: ['--disable-builtin-mcps', '--config-dir', '/tmp/cfg'],
    cwd: opts.root,
    env: { PATH: globalBinDir, COPILOT_HUB_HOST_TOKEN: 'secret-token', NORMAL_VAR: 'ok' },
    platform: 'linux',
  });
  assert.equal(clientOpts.connection.path, pairedRuntime);
  assert.equal(clientOpts.connection.args, undefined);
  assert.equal(clientOpts.connection.env.COPILOT_HUB_HOST_TOKEN, undefined);
  assert.equal(clientOpts.connection.env.NORMAL_VAR, 'ok');

  // 2) Explicit COPILOT_CLI_BIN (even bare 'copilot') takes precedence over the paired runtime.
  const explicitEnvOpts = buildCopilotClientOptions(mod, {
    copilotBin: 'copilot',
    cliArgs: ['--disable-builtin-mcps'],
    cwd: opts.root,
    env: { PATH: globalBinDir, COPILOT_CLI_BIN: 'copilot' },
    platform: 'linux',
  });
  assert.equal(explicitEnvOpts.connection.path, globalCli);
  assert.deepEqual(explicitEnvOpts.connection.args, ['--disable-builtin-mcps']);

  // 3) Explicit custom binary path takes precedence over the paired runtime.
  const customBin = path.join(opts.root, 'custom-copilot');
  assert.equal(
    resolveEffectiveCopilotBin(mod, { copilotBin: customBin, env: { PATH: globalBinDir }, platform: 'linux' }),
    customBin,
  );

  // 4) When the paired runtime is absent, falls back cleanly to PATH resolution.
  fs.rmSync(pairedRuntime);
  assert.equal(
    resolveEffectiveCopilotBin(mod, { copilotBin: 'copilot', env: { PATH: globalBinDir }, platform: 'linux' }),
    globalCli,
  );
});

test('resolveBundledRuntimeForSdk finds nested node_modules and bundled prebuilds across platforms', (t) => {
  const opts = fixture(t);
  const nestedSdk = path.join(opts.root, 'nested', '@github', 'copilot-sdk');
  const nestedRuntime = path.join(nestedSdk, 'node_modules', '@github', 'copilot-sdk-darwin-arm64', 'prebuilds', 'darwin-arm64', 'copilot-runtime');
  fs.mkdirSync(path.dirname(nestedRuntime), { recursive: true });
  fs.writeFileSync(nestedRuntime, '');
  assert.equal(resolveBundledRuntimeForSdk({ sdkPackageDir: nestedSdk, platform: 'darwin', arch: 'arm64' }), nestedRuntime);

  const bundledPkg = path.join(opts.root, 'pkg', 'linux-x64', '1.0.124');
  const bundledRuntime = path.join(bundledPkg, 'prebuilds', 'linux-x64', 'copilot-runtime');
  fs.mkdirSync(path.dirname(bundledRuntime), { recursive: true });
  fs.writeFileSync(bundledRuntime, '');
  assert.equal(resolveBundledRuntimeForSdk({ bundledPkgDir: bundledPkg, platform: 'linux', arch: 'x64' }), bundledRuntime);
});

test('native-import path discovers paired copilot-runtime even when package exports omit ./package.json', async (t) => {
  const opts = fixture(t);
  const modulesDir = path.join(opts.root, 'native-nm');
  const sdkDir = path.join(modulesDir, '@github', 'copilot-sdk');
  const entry = path.join(sdkDir, 'dist', 'index.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  // Matches real @github/copilot-sdk@1.0.34 exports map (no ./package.json export).
  fs.writeFileSync(path.join(sdkDir, 'package.json'), JSON.stringify({
    name: '@github/copilot-sdk',
    type: 'module',
    exports: { '.': { import: './dist/index.js' }, './extension': './dist/ext.js' },
  }));
  fs.writeFileSync(entry, [
    'export class CopilotClient {}',
    'export const RuntimeConnection = { forStdio: (cfg) => ({ kind: "stdio", ...cfg }) };',
  ].join('\n'));
  const pairedRuntime = path.join(modulesDir, '@github', 'copilot-sdk-linux-x64', 'prebuilds', 'linux-x64', 'copilot-runtime');
  fs.mkdirSync(path.dirname(pairedRuntime), { recursive: true });
  fs.writeFileSync(pairedRuntime, '#!/bin/sh\n');

  assert.equal(findPackageRootFromEntry(entry), sdkDir);

  const mod = await loadCopilotSdk({
    ...opts,
    platform: 'linux',
    arch: 'x64',
    resolveNativeEntry: () => entry,
    importImpl: async (specifier) => specifier === '@github/copilot-sdk'
      ? import(pathToFileURL(entry).href)
      : assert.fail(`unexpected specifier: ${specifier}`),
    installImpl: () => assert.fail('must not install'),
  });
  const clientOpts = buildCopilotClientOptions(mod, {
    copilotBin: 'copilot',
    cliArgs: ['--disable-builtin-mcps'],
    cwd: opts.root,
    env: {},
    platform: 'linux',
  });
  assert.equal(clientOpts.connection.path, pairedRuntime);
  assert.equal(clientOpts.connection.args, undefined);
});
