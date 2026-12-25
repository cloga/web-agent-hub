import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { sanitizeRelayText } from './sanitize.mjs';
import { parseCopilotVersion, compareCopilotVersion } from './copilotVersion.mjs';

const SDK_PACKAGE = '@github/copilot-sdk';
const SDK_SPEC = `${SDK_PACKAGE}@^1.0.34`;
const INSTALL_TIMEOUT_MS = 180000;
const WORKER_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const FAILURE_COOLDOWN_MS = 10 * 60 * 1000;
const installations = new Map();
const failures = new Map();
const sdkBundledRuntimes = new WeakMap();
const moduleRequire = createRequire(import.meta.url);

function failureTimestamp(file, workerVersion) {
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Number.isFinite(record.failedAt)) throw new Error('Invalid SDK install cooldown record');
    return record.workerVersion === workerVersion ? record.failedAt : undefined;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export function sdkInstallLockAddress(key) {
  const hash = createHash('sha256').update(key).digest();
  return process.platform === 'win32'
    ? { path: path.win32.join('\\\\.\\', 'pipe', `web-agent-hub-sdk-${hash.toString('hex')}`), exclusive: true }
    : { host: '127.0.0.1', port: 49152 + hash.readUInt16BE(0) % 16384, exclusive: true };
}

// OS-owned endpoints release on crashes; Windows named pipes avoid reserved TCP port ranges.
async function acquireInstallLock(key, signal) {
  const address = sdkInstallLockAddress(key);
  while (true) {
    signal.throwIfAborted();
    const server = net.createServer((socket) => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(address, resolve);
      });
      if (signal.aborted) {
        await new Promise((resolve) => server.close(resolve));
        signal.throwIfAborted();
      }
      return () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      await delay(100, undefined, { signal });
    }
  }
}

function importTarget(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  if (Array.isArray(value)) return value.map(importTarget).find(Boolean) || '';
  for (const [condition, target] of Object.entries(value)) {
    if (['node', 'import', 'default', 'node-addons'].includes(condition)) {
      const entry = importTarget(target);
      if (entry) return entry;
    }
  }
  return '';
}

export function resolveSdkEntry(packageDir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
  const hasRootExport = pkg.exports && Object.hasOwn(pkg.exports, '.');
  const target = pkg.exports !== undefined
    ? importTarget(hasRootExport ? pkg.exports['.'] : pkg.exports)
    : pkg.module || pkg.main;
  if (typeof target !== 'string' || !target) {
    throw new Error('Copilot SDK package has no supported ESM entry');
  }
  const entry = path.resolve(packageDir, target);
  const relative = path.relative(packageDir, entry);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
    throw new Error('Copilot SDK entry escapes its package directory');
  }
  if (!fs.statSync(entry).isFile()) throw new Error('Copilot SDK entry is not a file');
  return entry;
}

// npm.cmd cannot be passed to execFile without a shell. Execute its JS entry instead.
export function resolveNpmCli({ env = process.env, execPath = process.execPath } = {}) {
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path');
  const dirs = [path.dirname(execPath), ...String(env[pathKey] || '').split(path.delimiter).filter(Boolean)];
  const candidates = [
    ...dirs.map((dir) => path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')),
    ...dirs.map((dir) => path.resolve(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')),
  ];
  for (const file of candidates) {
    if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
  }
  throw Object.assign(new Error('npm-cli.js not found beside Node or npm on PATH'), { code: 'NPM_NOT_FOUND' });
}

function sanitizeNpmText(value, maxLength = 500) {
  const redacted = stripVTControlCharacters(String(value || ''))
    .replace(/(https?:\/\/)[^\s/]+@/gi, '$1[REDACTED]@')
    .replace(/\b(Bearer|Basic)\s+[^\s"'<>]+/gi, '$1 [REDACTED]')
    .replace(/(["']?(?:_authToken|_password|_auth|password|token|access_token|authorization)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s"'<>]+)/gi, '$1[REDACTED]')
    .replace(/\bnpm_[A-Za-z0-9]+\b/g, '[REDACTED]');
  return sanitizeRelayText(redacted, maxLength);
}

function npmInstallError(error, stderr) {
  const lines = sanitizeNpmText(stderr, Infinity).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const npmErrors = lines.filter((line) => /^npm\s+(?:ERR!|error)(?:\s|$)/i.test(line));
  const detail = (npmErrors.length ? npmErrors : lines).slice(-8).join('\n');
  const fallback = String(error.message || error).replace(/^Command failed:[^\r\n]*(?:\r?\n)?/, '');
  return Object.assign(new Error(sanitizeNpmText(detail || fallback || `npm install failed (${error.code || 'unknown'})`)), {
    code: error.code,
    killed: error.killed,
    signal: error.signal,
    name: error.name,
  });
}

function npmFallbackError(hostError, fallbackError) {
  return Object.assign(new Error(`Host npm configuration attempt: ${sanitizeNpmText(hostError.message, 200)}\nPublic registry fallback attempt: ${sanitizeNpmText(fallbackError.message, 200)}`), {
    code: fallbackError.code,
  });
}

export async function installSdkDependencies({
  cwd, env = process.env, signal, timeoutMs = INSTALL_TIMEOUT_MS, execFileImpl = execFile, now = Date.now,
  onHostAttemptFailure,
}) {
  const cli = resolveNpmCli({ env });
  const installEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^npm_config_(global|prefix|location|workspace|workspaces)$/i.test(key)));
  const isolatedEnv = Object.fromEntries(Object.entries(installEnv).filter(([key]) =>
    !/^npm_config_(registry|userconfig|globalconfig|.*:registry)$/i.test(key)));
  const userconfig = path.join(cwd, 'sdk-install.npmrc');
  const startedAt = now();
  const attempt = (attemptEnv, extraArgs, remainingMs) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    execFileImpl(process.execPath, [
      cli, 'install', '--no-audit', '--no-fund', '--omit=dev',
      '--global=false', '--prefix', cwd, '--workspaces=false', ...extraArgs, SDK_SPEC,
    ], { cwd, env: attemptEnv, signal, timeout: remainingMs, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) reject(npmInstallError(error, stderr));
      else resolve();
    });
  });
  try {
    const firstAttemptMs = Math.min(timeoutMs, Math.max(1, Math.min(
      90000, Math.floor(timeoutMs * 0.55), timeoutMs - 6000,
    )));
    await attempt(installEnv, [], firstAttemptMs);
  } catch (error) {
    const remainingMs = timeoutMs - (now() - startedAt);
    if (signal?.aborted || remainingMs <= 0) throw error;
    onHostAttemptFailure?.(error);
    try {
      fs.writeFileSync(userconfig, '');
      await attempt(isolatedEnv, ['--userconfig', userconfig, '--registry=https://registry.npmjs.org'], remainingMs);
    } catch (fallbackError) {
      throw npmFallbackError(error, fallbackError);
    }
  }
}

export const SECRET_ENV_VAR_NAMES = Object.freeze([
  'COPILOT_HUB_HOST_TOKEN',
  'DSH_HUB_HOST_TOKEN',
  'WEB_AGENT_HUB_HOST_TOKEN',
  'HUB_SESSION_SECRET',
  'HUB_STORAGE_CONNECTION_STRING',
  'WEB_PUBSUB_CONNECTION_STRING',
]);

export function stripHubSecretEnv(baseEnv = process.env) {
  const blocked = new Set(SECRET_ENV_VAR_NAMES.map((key) => key.toUpperCase()));
  const out = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (!blocked.has(key.toUpperCase())) out[key] = value;
  }
  return out;
}

function resolveBareCommandOnPath(command, env = process.env, platform = process.platform, fsImpl = fs) {
  const raw = String(command || '').trim();
  if (!raw || /[\\/]/.test(raw)) return raw;
  const win = platform === 'win32';
  const paths = win ? path.win32 : path;
  const pathKey = Object.keys(env || {}).find((key) => key.toLowerCase() === 'path');
  const pathVal = pathKey ? String(env[pathKey] || '') : '';
  if (!pathVal) return raw;
  const hasExt = win && /\.[a-z0-9]+$/i.test(raw);
  const names = win
    ? (hasExt ? [raw] : [`${raw}.exe`, `${raw}.cmd`, raw])
    : [raw];
  for (const dir of pathVal.split(win ? ';' : ':').filter(Boolean).map((d) => d.replace(/^"|"$/g, ''))) {
    for (const name of names) {
      const candidate = paths.resolve(dir, name);
      try {
        if (fsImpl.statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return raw;
}

export function findPackageRootFromEntry(entryPath, expectedName = SDK_PACKAGE, fsImpl = fs) {
  const raw = String(entryPath || '').trim();
  if (!raw) return '';
  let dir = path.dirname(path.resolve(raw));
  while (true) {
    const manifest = path.join(dir, 'package.json');
    try {
      const pkg = JSON.parse(fsImpl.readFileSync(manifest, 'utf8'));
      if (!expectedName || pkg?.name === expectedName) return dir;
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) return '';
    dir = parent;
  }
}

function defaultResolveNativeSdkEntry() {
  try {
    return fileURLToPath(import.meta.resolve(SDK_PACKAGE));
  } catch {
    return moduleRequire.resolve(SDK_PACKAGE);
  }
}

export function resolveBundledRuntimeForSdk({
  sdkPackageDir = '',
  bundledPkgDir = '',
  platform = process.platform,
  arch = process.arch,
  fsImpl = fs,
} = {}) {
  const triplet = `${platform}-${arch}`;
  const runtimeFile = platform === 'win32' ? 'copilot-runtime.exe' : 'copilot-runtime';
  const candidates = [];
  if (bundledPkgDir) {
    candidates.push(path.join(bundledPkgDir, 'prebuilds', triplet, runtimeFile));
  }
  if (sdkPackageDir) {
    candidates.push(
      path.join(sdkPackageDir, 'node_modules', '@github', `copilot-sdk-${triplet}`, 'prebuilds', triplet, runtimeFile),
      path.resolve(sdkPackageDir, '..', `copilot-sdk-${triplet}`, 'prebuilds', triplet, runtimeFile),
    );
  }
  for (const candidate of candidates) {
    try {
      if (fsImpl.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return '';
}

function recordSdkBundledRuntime(mod, runtimePath) {
  if (runtimePath && mod && (typeof mod === 'object' || typeof mod === 'function')) {
    sdkBundledRuntimes.set(mod, runtimePath);
  }
  return mod;
}

export function resolveEffectiveCopilotBin(mod, {
  copilotBin = '',
  env = undefined,
  platform = process.platform,
  fsImpl = fs,
} = {}) {
  const rc = mod?.RuntimeConnection || mod?.default?.RuntimeConnection || null;
  const rawBin = String(copilotBin || '').trim();
  if (typeof rc?.forSpawnedStdio !== 'function' && typeof rc?.forStdio !== 'function') {
    return rawBin;
  }
  const effectiveEnv = env || process.env;
  const isDefaultBareBin = !rawBin || rawBin === 'copilot';
  const hasExplicitEnvBin = Boolean(effectiveEnv && String(effectiveEnv.COPILOT_CLI_BIN || '').trim());
  if (isDefaultBareBin && !hasExplicitEnvBin) {
    const paired = mod && (typeof mod === 'object' || typeof mod === 'function')
      ? sdkBundledRuntimes.get(mod)
      : '';
    if (paired) {
      try {
        if (fsImpl.statSync(paired).isFile()) return paired;
      } catch {}
    }
  }
  return resolveBareCommandOnPath(rawBin, effectiveEnv, platform, fsImpl);
}

export function buildCopilotClientOptions(mod, {
  copilotBin = '',
  cliArgs = [],
  cwd = '',
  env = undefined,
  platform = process.platform,
  fsImpl = fs,
} = {}) {
  const rc = mod?.RuntimeConnection || mod?.default?.RuntimeConnection || null;
  const bin = resolveEffectiveCopilotBin(mod, { copilotBin, env, platform, fsImpl });
  const isRuntimeBin = /(?:^|[\\/])copilot-runtime(?:\.exe)?$/i.test(bin);
  // `copilot-runtime` rejects CLI-only flags (such as --secret-env-vars or --disable-builtin-mcps);
  // strip Hub secret env vars directly from the spawned process environment instead.
  const effectiveArgs = isRuntimeBin ? [] : [...(cliArgs || [])];
  const effectiveEnv = env
    ? stripHubSecretEnv(env)
    : (isRuntimeBin ? stripHubSecretEnv(process.env) : undefined);

  // SDK v4 (protocol v4, e.g. Copilot >= 1.0.124): requires `mode` and `runtime` factory,
  // and rejects top-level `env` / `workingDirectory` on CopilotClientOptions.
  if (typeof rc?.forSpawnedStdio === 'function') {
    return {
      mode: 'coding-agent',
      runtime: rc.forSpawnedStdio({
        ...(bin ? { path: bin } : {}),
        ...(effectiveArgs.length > 0 ? { args: effectiveArgs } : {}),
        ...(cwd ? { workingDirectory: cwd } : {}),
        ...(effectiveEnv ? { env: effectiveEnv } : {}),
      }),
    };
  }

  // SDK v3 (e.g. bundled 1.0.99 or npm @github/copilot-sdk@1.0.34): uses `connection` factory
  // and rejects `env` when supplied on both `connection` and top-level options.
  if (typeof rc?.forStdio === 'function') {
    return {
      connection: rc.forStdio({
        ...(bin ? { path: bin } : {}),
        ...(effectiveArgs.length > 0 ? { args: effectiveArgs } : {}),
        ...(effectiveEnv ? { env: effectiveEnv } : {}),
      }),
      ...(cwd ? { workingDirectory: cwd } : {}),
    };
  }

  // Legacy SDK (v0.x or minimal test doubles without RuntimeConnection).
  return {
    cwd,
    cliPath: copilotBin,
    cliArgs: effectiveArgs,
    ...(env ? {
      connection: { kind: 'stdio', path: copilotBin, args: effectiveArgs },
      workingDirectory: cwd,
      env: effectiveEnv,
    } : {}),
  };
}

function bundledSdkEntries({ copilotBin, env, platform, logger }) {
  const candidates = [];
  const binary = String(copilotBin || env.COPILOT_CLI_BIN || '').trim();
  if (binary && path.isAbsolute(binary) && /^copilot-runtime(?:\.exe)?$/i.test(path.basename(binary))) {
    const archDir = path.dirname(binary);
    const prebuilds = path.dirname(archDir);
    const pkg = path.dirname(prebuilds);
    if (path.basename(prebuilds) === 'prebuilds'
      && path.basename(path.dirname(path.dirname(pkg))) === 'pkg'
      && path.basename(path.dirname(pkg)) === path.basename(archDir)) {
      candidates.push(path.join(pkg, 'copilot-sdk', 'index.js'));
    }
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const root = path.join(localAppData, 'copilot', 'pkg', 'win32-x64');
    try {
      const versions = fs.readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => ({ name: entry.name, version: parseCopilotVersion(entry.name) }))
        .filter((entry) => entry.version)
        .sort((a, b) => compareCopilotVersion(b.version, a.version));
      candidates.push(...versions.map(({ name }) => path.join(root, name, 'copilot-sdk', 'index.js')));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        logger.warn('[copilot-worker] sdk-loader: bundled discovery failed', sanitizeNpmText(error.message));
      }
    }
    candidates.push(path.join(localAppData, 'Programs', 'GitHub Copilot', 'copilot-sdk', 'index.js'));
  }
  return [...new Set(candidates)];
}

function unavailable(error, logger, stage) {
  const detail = sanitizeNpmText(error?.message || error);
  const result = new Error(`Copilot SDK unavailable (${stage}): ${detail}`);
  result.isSdkUnavailable = true;
  logger.warn('[copilot-worker] sdk-loader', JSON.stringify({ stage, error: detail, code: error?.code || '' }));
  return result;
}

export async function loadCopilotSdk({
  env = process.env,
  copilotBin,
  platform = process.platform,
  arch = process.arch,
  runtimeDir = env.COPILOT_WORKER_RUNTIME_DIR || path.join(os.homedir(), '.web-agent-hub', 'runtime'),
  cwd = process.cwd(),
  installImpl = installSdkDependencies,
  importImpl = (specifier) => import(specifier),
  resolveNativeEntry = defaultResolveNativeSdkEntry,
  logger = console,
  timeoutMs = INSTALL_TIMEOUT_MS,
  now = Date.now,
  workerVersion = WORKER_VERSION,
} = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > INSTALL_TIMEOUT_MS) {
    throw unavailable(new RangeError('SDK install timeout must be between 1 and 180000ms'), logger, 'configuration');
  }
  const importSdk = async (target, runtimeHints = null) => {
    const mod = await importImpl(target);
    if (typeof mod?.CopilotClient !== 'function') throw new Error('Copilot SDK does not export a callable CopilotClient');
    if (runtimeHints) {
      recordSdkBundledRuntime(mod, resolveBundledRuntimeForSdk({ ...runtimeHints, platform, arch }));
    }
    return mod;
  };
  for (const candidate of bundledSdkEntries({ copilotBin, env, platform, logger })) {
    if (!fs.existsSync(candidate)) continue;
    try {
      return await importSdk(pathToFileURL(candidate).href, { bundledPkgDir: path.dirname(path.dirname(candidate)) });
    } catch (error) {
      logger.warn('[copilot-worker] sdk-loader: bundled candidate skipped', sanitizeNpmText(error.message));
    }
  }
  try {
    let nativeSdkDir = '';
    try { nativeSdkDir = findPackageRootFromEntry(resolveNativeEntry()); } catch {}
    return await importSdk(SDK_PACKAGE, nativeSdkDir ? { sdkPackageDir: nativeSdkDir } : null);
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'MODULE_NOT_FOUND') {
      throw unavailable(error, logger, 'native-import');
    }
  }
  const depsDir = path.resolve(runtimeDir, 'sdk-deps');
  const key = process.platform === 'win32' ? depsDir.toLowerCase() : depsDir;
  const installedPackage = path.join(depsDir, 'node_modules', '@github', 'copilot-sdk');
  const nodePaths = String(env.NODE_PATH || '').split(path.delimiter).filter(Boolean);
  const candidates = [...new Set([
    ...nodePaths.map((dir) => path.resolve(dir, '@github', 'copilot-sdk')),
    installedPackage,
    path.resolve(cwd, 'node_modules', '@github', 'copilot-sdk'),
    path.resolve(cwd, 'adapters', 'copilot-worker', 'node_modules', '@github', 'copilot-sdk'),
    ...(env.APPDATA ? [path.resolve(env.APPDATA, 'npm', 'node_modules', '@github', 'copilot-sdk')] : []),
    path.resolve(path.dirname(process.execPath), 'node_modules', '@github', 'copilot-sdk'),
    path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules', '@github', 'copilot-sdk'),
    ...(env.NPM_CONFIG_PREFIX || env.npm_config_prefix
      ? [path.resolve(env.NPM_CONFIG_PREFIX || env.npm_config_prefix, 'node_modules', '@github', 'copilot-sdk')]
      : []),
  ])];
  let installation = installations.get(key);
  if (installation) {
    try {
      await installation;
      return await importSdk(pathToFileURL(resolveSdkEntry(installedPackage)).href, { sdkPackageDir: installedPackage });
    } catch (error) {
      throw unavailable(error, logger, 'install');
    }
  }
  let candidateError;
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      return await importSdk(pathToFileURL(resolveSdkEntry(candidate)).href, { sdkPackageDir: candidate });
    } catch (error) {
      if (candidate !== installedPackage) candidateError = error;
    }
  }
  if (candidateError) throw unavailable(candidateError, logger, 'candidate-import');

  if (!installation) {
    installation = (async () => {
      const cooldownFile = path.join(depsDir, 'install-failure.json');
      const previousFailure = failures.get(key);
      const failedAt = previousFailure?.workerVersion === workerVersion
        ? previousFailure.failedAt : failureTimestamp(cooldownFile, workerVersion);
      if (failedAt !== undefined && now() - failedAt < FAILURE_COOLDOWN_MS) {
        throw new Error('Automatic SDK install is cooling down for 10 minutes after its last failure');
      }
      fs.mkdirSync(depsDir, { recursive: true });
      const controller = new AbortController();
      let timer;
      let releaseLock;
      let hostAttemptError;
      try {
        await Promise.race([
          (async () => {
            releaseLock = await acquireInstallLock(key, controller.signal);
            controller.signal.throwIfAborted();
            const latestFailure = failureTimestamp(cooldownFile, workerVersion);
            if (latestFailure !== undefined && now() - latestFailure < FAILURE_COOLDOWN_MS) {
              throw new Error('Automatic SDK install is cooling down for 10 minutes after its last failure');
            }
            if (fs.existsSync(installedPackage)) {
              try {
                await importSdk(pathToFileURL(resolveSdkEntry(installedPackage)).href);
                return;
              } catch (error) {
                logger.warn('[copilot-worker] sdk-loader: repairing incomplete SDK cache', sanitizeNpmText(error.message));
                fs.rmSync(installedPackage, { recursive: true, force: true });
              }
            }
            const packageJson = path.join(depsDir, 'package.json');
            try {
              fs.writeFileSync(packageJson, `${JSON.stringify({ name: 'web-agent-hub-sdk-deps', private: true, type: 'module' })}\n`, { flag: 'wx' });
            } catch (error) {
              if (error.code !== 'EEXIST') throw error;
            }
            logger.info?.('[copilot-worker] sdk-loader', JSON.stringify({ stage: 'install', package: SDK_SPEC, timeoutMs }));
            await installImpl({
              cwd: depsDir, env, signal: controller.signal, timeoutMs,
              onHostAttemptFailure(error) { hostAttemptError = error; },
            });
          })(),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              const timeoutError = Object.assign(new Error(`Automatic SDK install timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' });
              reject(hostAttemptError ? npmFallbackError(hostAttemptError, timeoutError) : timeoutError);
            }, timeoutMs);
          }),
        ]);
        await importSdk(pathToFileURL(resolveSdkEntry(installedPackage)).href);
        failures.delete(key);
        fs.rmSync(cooldownFile, { force: true });
      } catch (error) {
        const failedAt = now();
        const record = { failedAt, workerVersion };
        failures.set(key, record);
        if (releaseLock) {
          fs.writeFileSync(cooldownFile, `${JSON.stringify(record)}\n`);
        }
        throw error;
      } finally {
        clearTimeout(timer);
        await releaseLock?.();
      }
    })();
    installations.set(key, installation);
  }
  try {
    await installation;
    return await importSdk(pathToFileURL(resolveSdkEntry(installedPackage)).href, { sdkPackageDir: installedPackage });
  } catch (error) {
    throw unavailable(error, logger, 'install');
  } finally {
    if (installations.get(key) === installation) installations.delete(key);
  }
}
