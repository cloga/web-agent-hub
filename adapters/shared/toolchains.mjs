import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { boundedProbeTimeoutMs, findWindowsPythonExecutables, isProbeTimeout, resolveGhExecutable, resolveGitExecutable } from './gitExec.mjs';
import { GITHUB_AUTH_TIMEOUT_MS, githubChildEnvironment, hasGitHubProfileConfig, isGitHubCliUnsupportedFlagError, listGitHubProfileIds, parseGitHubAuthStatusJson, resolveGitHubProfile } from './githubAuth.mjs';
import { probeGitHubApi, probePlaywrightBrowser, probeSpawnPipe } from './hostPreflight.mjs';

const CACHE_TTL_MS = 600000;
const HEALTHY_REFRESH_GRACE_MS = 30000;
const NEGATIVE_CACHE_TTL_MS = 30000;
const NEGATIVE_MAX_AGE_MS = 60000;
let probeCache = new WeakMap();
let backgroundCache = null;
let backgroundCheckedAt = -Infinity;
let backgroundAttemptedAt = -Infinity;
let backgroundAuthSignature;
let pendingWorker = null;

function readinessTtl(value, ttl = CACHE_TTL_MS) {
  const { githubApi, spawnPipe, timeouts } = value?.probes || {};
  return timeouts?.length || !githubApi?.ok || spawnPipe?.ok === false || Object.values(githubApi.profiles || {}).some((probe) => !probe.ok)
    ? Math.min(ttl, NEGATIVE_CACHE_TTL_MS) : ttl;
}

function probePlaywright(roots, options) {
  let browser = probePlaywrightBrowser(null);
  for (const root of roots) {
    for (const name of ['playwright', '@playwright/test', 'playwright-core']) {
      try {
        const manifestPath = path.join(root, name, 'package.json');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (manifest.name === name && /^\d+\.\d+\.\d+/.test(manifest.version || '')) {
          browser = probePlaywrightBrowser(manifestPath, options);
          if (browser.ok) return { version: manifest.version.split('.').slice(0, 2).join('.'), browser };
        }
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code) && !(error instanceof SyntaxError)) throw error;
      }
    }
  }
  return { version: false, browser };
}

function playwrightRoots() {
  const roots = [path.join(process.cwd(), 'node_modules'), path.join(process.cwd(), 'scripts', 'ux-probe', 'node_modules'),
    path.join(os.homedir(), 'node_modules')];
  for (const name of ['playwright', '@playwright/test', 'playwright-core']) {
    try {
      const manifest = createRequire(import.meta.url).resolve(`${name}/package.json`);
      roots.push(path.dirname(path.dirname(manifest)));
      if (name.startsWith('@')) roots.push(path.dirname(path.dirname(path.dirname(manifest))));
    } catch (error) {
      if (!['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(error.code)) throw error;
    }
  }
  if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, 'npm', 'node_modules'));
  const cache = process.env.npm_config_cache || (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'npm-cache')
    : path.join(os.homedir(), '.npm'));
  try {
    for (const entry of fs.readdirSync(path.join(cache, '_npx'), { withFileTypes: true }).slice(0, 32)) {
      if (entry.isDirectory()) roots.push(path.join(cache, '_npx', entry.name, 'node_modules'));
    }
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
  }
  return roots;
}

export function clearToolchainsCache() {
  probeCache = new WeakMap();
  backgroundCache = null;
  backgroundCheckedAt = -Infinity;
  backgroundAttemptedAt = -Infinity;
  backgroundAuthSignature = undefined;
  const worker = pendingWorker;
  pendingWorker = null;
  if (worker) void worker.terminate();
}

export function probeHostToolchains({
  cacheTtlMs = CACHE_TTL_MS,
  timeoutMs,
  githubAuthTimeoutMs = GITHUB_AUTH_TIMEOUT_MS,
  execFileSyncImpl = execFileSync,
  playwrightSearchRoots,
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
} = {}) {
  const cached = probeCache.get(execFileSyncImpl);
  if (cached && cacheTtlMs > 0 && Date.now() - cached.checkedAt < readinessTtl(cached.value, cacheTtlMs)) return cached.value;
  const timeout = boundedProbeTimeoutMs(timeoutMs ?? env.WEB_AGENT_HUB_TOOLCHAIN_PROBE_TIMEOUT_MS, 4000, 5000);
  const timeouts = new Map();
  const recordTimeout = (probe, timeoutMs) => timeouts.set(probe, { probe, code: 'ETIMEDOUT', timeoutMs });
  const onPathProbeTimeout = ({ probe, timeoutMs }) => recordTimeout(probe, timeoutMs);
  let ghUpgradeRequired = false;
  const run = (probe, binary, args, commandTimeout = timeout, childEnv = env, onFailure) => {
    try {
      return String(execFileSyncImpl(binary, args, {
        timeout: commandTimeout, windowsHide: true, encoding: 'utf8', maxBuffer: 16384, killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...childEnv, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GH_PROMPT_DISABLED: '1' },
      }) || '').trim();
    } catch (error) {
      if (isProbeTimeout(error)) {
        recordTimeout(probe, commandTimeout);
        onFailure?.('ETIMEDOUT');
        return null;
      }
      if (Number.isInteger(error.status)
        || ['ENOENT', 'EACCES', 'EPERM', 'ENOBUFS', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes(error.code)) {
        if (probe === 'gh-auth') {
          if (isGitHubCliUnsupportedFlagError(error.stderr)) ghUpgradeRequired = true;
          else if (error.status === 1 && !error.code) {
            const out = String(error.stdout || '').trim();
            if (out) return out;
            if (/^You are not logged into any (?:GitHub hosts\b|accounts on github\.com\s*$)/m.test(String(error.stderr || ''))) {
              return '{"hosts":{}}';
            }
          }
        }
        onFailure?.(error.code);
        return null;
      }
      throw error;
    }
  };
  const version = (output, pattern) => {
    const match = pattern.exec(output || '');
    return match ? `${Number(match[1])}.${Number(match[2])}` : null;
  };
  const ghBinary = execFileSyncImpl === execFileSync || platform === 'win32' && fsImpl !== fs
    ? resolveGhExecutable({ env, platform, fsImpl, onPathProbeTimeout }).command : 'gh';
  const checkedAt = new Date().toISOString();
  const spawnPipe = probeSpawnPipe({ execFileSyncImpl });
  const { version: playwright, browser: playwrightBrowser } = probePlaywright(playwrightSearchRoots || playwrightRoots(), { env, platform, homeDir });
  let git = null;
  try {
    git = version(run('git', resolveGitExecutable(), ['--version']), /^git version (\d{1,3})\.(\d{1,3})(?:\.|\s|$)/);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const result = {
    node: process.versions.node.split('.').slice(0, 2).join('.'),
    git,
    python: null,
    gh: null,
    ghPrOwners: [],
    dotnet: null,
    playwright,
  };
  const pythonCandidates = platform === 'win32' && (execFileSyncImpl === execFileSync || fsImpl !== fs)
    ? findWindowsPythonExecutables({ env, fsImpl, onPathProbeTimeout }) : ['python', 'python3', 'py'];
  for (const binary of pythonCandidates) {
    const args = /(?:^|\\)py(?:\.exe)?$/i.test(binary) ? ['-3', '--version'] : ['--version'];
    result.python = version(run('python', binary, args), /^Python (\d{1,3})\.(\d{1,3})(?:\.|\s|$)/);
    if (result.python) break;
  }
  let versionError;
  const ghVersion = run('gh-version', ghBinary, ['--version'], timeout, env, (code) => { versionError = code; });
  let ghAvailable = /^gh version \d+\.\d+(?:\.|\s|$)/.test(ghVersion || '');
  const versionTimedOut = versionError === 'ETIMEDOUT';
  let githubApi = { ok: false, reason: versionError === 'ENOENT' ? 'gh_unavailable'
    : ['ETIMEDOUT', 'EPERM', 'EACCES'].includes(versionError) ? `github_${versionError.toLowerCase()}` : 'github_api_failed' };
  // A slow version check does not invalidate the resolved command. Recheck auth
  // with that command rather than reviving a cached login.
  if (ghAvailable || versionTimedOut) {
    const authTimeout = Math.min(GITHUB_AUTH_TIMEOUT_MS, Math.max(3000,
      Math.trunc(Number(githubAuthTimeoutMs) || GITHUB_AUTH_TIMEOUT_MS)));
    const isLogin = (value) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,38}$/.test(value || '')
      && !/^(?:gh[pousr]_|github_pat_)/i.test(value);
    const owners = new Map();
    const addOwners = (output) => {
      for (const value of (output || '').split(/\r?\n/)) {
        if (isLogin(value) && !owners.has(value.toLowerCase()) && owners.size < 8) {
          owners.set(value.toLowerCase(), value);
        }
      }
    };
    const apiProfiles = new Map();
    const activeProfiles = new Map();
    const statusArgs = ['auth', 'status', '--no-refresh', '--hostname', 'github.com', '--json', 'hosts'];
    const checkApi = (id, configDir) => {
      apiProfiles.set(id, probeGitHubApi({ ghBinary, env, configDir, execFileSyncImpl }));
    };
    const probeProfileStatus = (id, childEnv, configDir) => {
      let procErrCode = '';
      const output = run('gh-auth', ghBinary, statusArgs, authTimeout, childEnv, (code) => {
        procErrCode = code || '';
      });
      if (output === null) {
        if (ghUpgradeRequired && procErrCode !== 'ETIMEDOUT') return;
        const reason = ['ETIMEDOUT', 'EPERM', 'EACCES', 'ENOENT'].includes(procErrCode)
          ? (procErrCode === 'ENOENT' ? 'gh_unavailable' : `github_${procErrCode.toLowerCase()}`)
          : 'github_api_failed';
        apiProfiles.set(id, { ok: false, reason });
        return;
      }
      ghAvailable = true;
      let parsed;
      try {
        parsed = parseGitHubAuthStatusJson(output);
      } catch {
        // Malformed or unexpected non-JSON output is inconclusive, never proof of sign-out.
        apiProfiles.set(id, { ok: false, reason: 'github_api_failed' });
        return;
      }
      for (const account of parsed.authenticatedLogins) addOwners(account);
      if (parsed.active.status === 'authenticated' && isLogin(parsed.active.login)) {
        activeProfiles.set(id, parsed.active.login);
        checkApi(id, configDir);
      } else if (parsed.active.status === 'auth_required') {
        activeProfiles.set(id, null);
        if (parsed.active.reason === 'github_unauthorized') {
          apiProfiles.set(id, { ok: false, reason: 'github_unauthorized' });
        }
      } else {
        // Go-level timeout/network/TLS/DNS error inside gh: inconclusive, keep activeProfiles omitted.
        if (parsed.active.timedOut) recordTimeout('gh-auth', authTimeout);
        apiProfiles.set(id, { ok: false, reason: parsed.active.reason || 'github_api_failed' });
      }
    };
    probeProfileStatus('default', env, undefined);
    for (const profileId of listGitHubProfileIds({ homeDir })) {
      let configDir;
      try {
        ({ configDir } = resolveGitHubProfile(profileId, { homeDir }));
      } catch {
        continue; // Never probe a linked or otherwise unsafe profile.
      }
      if (!hasGitHubProfileConfig(configDir)) {
        activeProfiles.set(profileId, null);
        continue;
      }
      probeProfileStatus(profileId, githubChildEnvironment(configDir, env), configDir);
    }
    result.ghPrOwners = [...owners.values()];
    if (ghAvailable) result.ghActiveProfiles = Object.fromEntries(activeProfiles);
    const authenticatedLogin = result.ghPrOwners[0];
    result.gh = authenticatedLogin ? `auth:${authenticatedLogin}` : ghAvailable && !timeouts.has('gh-auth') ? 'unauth' : null;
    const apiChecks = [...apiProfiles.values()];
    const apiHealth = apiChecks.find((check) => check.ok && !check.reason)
      || apiChecks.find((check) => check.ok) || apiChecks[0]
      || (ghAvailable ? { ok: false, reason: ghUpgradeRequired ? 'gh_upgrade_required' : 'github_auth_required' } : githubApi);
    githubApi = { ...apiHealth, ...(apiProfiles.size ? { profiles: Object.fromEntries(apiProfiles) } : {}) };
  }
  const sdks = (run('dotnet', 'dotnet', ['--list-sdks']) || '').split(/\r?\n/)
    .map((line) => version(line, /^(\d{1,3})\.(\d{1,3})\.\d+(?:[-\s]|$)/))
    .filter(Boolean).sort((a, b) => Number(b.split('.')[0]) - Number(a.split('.')[0])
      || Number(b.split('.')[1]) - Number(a.split('.')[1]));
  result.dotnet = sdks[0] || version(run('dotnet', 'dotnet', ['--version']), /^(\d{1,3})\.(\d{1,3})\.\d+(?:[-\s]|$)/);
  const az = version(run('az', 'az', ['version', '--query', '"azure-cli"', '--output', 'tsv']), /^(\d{1,3})\.(\d{1,3})(?:\.|\s|$)/);
  if (az) result.az = az;
  result.probes = { checkedAt, spawnPipe, playwrightBrowser, githubApi,
    ...(timeouts.size ? { timeouts: [...timeouts.values()] } : {}),
  };
  const value = Object.freeze(result);
  if (cacheTtlMs > 0) probeCache.set(execFileSyncImpl, { checkedAt: Date.now(), value });
  return value;
}

function withoutGitHubReadiness(value, reason, keepOtherProbes) {
  const { gh, ghPrOwners, ghActiveProfiles, githubCheckedAt, probes, ...tools } = value || {};
  for (const { probe } of probes?.timeouts || []) {
    const tool = probe === 'windows-path' ? 'python' : probe;
    if (tools[tool] === null) delete tools[tool];
  }
  return { ...tools, githubCheckedAt: 0, probes: {
    ...(keepOtherProbes ? probes : undefined), githubApi: { ok: false, reason },
  } };
}

// Keep synchronous process startup and slow/missing tools off the heartbeat event loop.
export function getCachedHostToolchains(logger = console, { refreshGitHub = false, authSignature, onReady, WorkerImpl = Worker } = {}) {
  const invalidateGitHub = refreshGitHub || (authSignature !== undefined
    && backgroundAuthSignature !== undefined && authSignature !== backgroundAuthSignature);
  if (authSignature !== undefined) backgroundAuthSignature = authSignature;
  const now = Date.now();
  const ttl = readinessTtl(backgroundCache);
  const age = now - backgroundCheckedAt;
  const retry = invalidateGitHub || (!pendingWorker && age >= ttl && now - backgroundAttemptedAt >= NEGATIVE_CACHE_TTL_MS);
  const maxAge = ttl === CACHE_TTL_MS ? ttl + HEALTHY_REFRESH_GRACE_MS : NEGATIVE_MAX_AGE_MS;
  const expired = Number.isFinite(backgroundCheckedAt) && age >= maxAge;
  if (invalidateGitHub || expired) {
    backgroundCache = withoutGitHubReadiness(backgroundCache,
      retry || pendingWorker ? 'github_probe_pending' : 'github_api_failed', invalidateGitHub);
    backgroundCheckedAt = -Infinity;
  }
  if (retry) {
    backgroundAttemptedAt = now;
    if (invalidateGitHub) {
      const oldWorker = pendingWorker;
      pendingWorker = null;
      if (oldWorker) void oldWorker.terminate();
    }
    const failProbe = () => {
      backgroundCheckedAt = -Infinity;
      backgroundCache = withoutGitHubReadiness(backgroundCache, 'github_api_failed', true);
      onReady?.();
    };
    let worker;
    try {
      worker = new WorkerImpl(new URL('./toolchains.mjs', import.meta.url), {
        workerData: { probeToolchains: true },
      });
    } catch {
      logger.warn('[web-agent-hub] toolchain probe worker could not start; readiness unavailable');
      failProbe();
      return backgroundCache;
    }
    pendingWorker = worker;
    let receivedResult = false;
    worker.once('message', (value) => {
      if (pendingWorker !== worker) return;
      receivedResult = true;
      backgroundCache = Object.freeze(value);
      backgroundCheckedAt = Date.now();
      if (value.probes?.timeouts?.length) logger.warn('[web-agent-hub] toolchain probes timed out', value.probes.timeouts);
      onReady?.();
    });
    worker.once('error', () => {
      if (pendingWorker !== worker) return;
      pendingWorker = null;
      logger.warn('[web-agent-hub] toolchain probe worker failed; readiness unavailable');
      failProbe();
    });
    worker.once('exit', (code) => {
      if (pendingWorker !== worker) return;
      pendingWorker = null;
      if (code !== 0 || !receivedResult) {
        logger.warn('[web-agent-hub] toolchain probe worker exited without readiness');
        failProbe();
      }
    });
    worker.unref();
  }
  return backgroundCache;
}

if (!isMainThread && workerData?.probeToolchains === true) {
  const githubCheckedAt = Date.now();
  parentPort.postMessage({ ...probeHostToolchains(), githubCheckedAt });
}
