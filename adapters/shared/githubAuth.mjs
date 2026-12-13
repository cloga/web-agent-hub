import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { launchAzureProcess } from './azureProcess.mjs';
import { resolveGhExecutable } from './gitExec.mjs';
import { normalizeGitRepoInput } from './gitRepo.mjs';

export { resolveGhExecutable, safeLogin as sanitizeGitHubLogin };

const PROFILE_ID = /^[a-zA-Z0-9._-]{1,48}$/;
const LOGIN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,38}$/;
const OPERATION_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const caches = new Map();
const safeLogin = (value) => typeof value === 'string' && LOGIN.test(value)
  && !/^(?:gh[pousr]_|github_pat_)/i.test(value) ? value : '';
export const validateGitHubProfileId = (id) => typeof id === 'string' && PROFILE_ID.test(id)
  && id !== '.' && id !== '..' && !/[. ]$/.test(id)
  && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(id);

export function resolveGitHubProfile(profileId, { homeDir = os.homedir(), fsImpl = fs, create = false, env = process.env } = {}) {
  if (!validateGitHubProfileId(profileId)) throw new Error('Invalid GitHub profile ID.');
  const home = fsImpl.realpathSync(homeDir);
  if (profileId === 'default') {
    if (create) throw new Error('Default GitHub profile is read-only.');
    const value = (name) => env[Object.keys(env).find((key) => key.toUpperCase() === name)];
    const configDir = value('GH_CONFIG_DIR') || (value('XDG_CONFIG_HOME') ? path.join(value('XDG_CONFIG_HOME'), 'gh')
      : process.platform === 'win32' ? path.join(value('APPDATA') || path.join(home, 'AppData', 'Roaming'), 'GitHub CLI')
        : path.join(home, '.config', 'gh'));
    return { profileId, configDir };
  }
  let current = home;
  for (const part of ['.web-agent-hub', 'gh-profiles', profileId]) {
    const parent = current;
    current = path.join(current, part);
    try {
      if (part === profileId && fsImpl.readdirSync(parent).some((name) =>
        name.toLowerCase() === profileId.toLowerCase() && name !== profileId)) throw new Error();
      const stat = fsImpl.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error();
      const real = fsImpl.realpathSync(current);
      const relative = path.relative(home, real);
      if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error();
      current = real;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Unsafe GitHub profile directory.');
      if (create) fsImpl.mkdirSync(current, { mode: 0o700 });
    }
  }
  // Never let gh follow a credential/config file link outside the isolated directory.
  for (const name of ['hosts.yml', 'config.yml']) {
    try {
      const stat = fsImpl.lstatSync(path.join(current, name));
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) throw new Error();
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Unsafe GitHub profile file.');
    }
  }
  return { profileId, configDir: current };
}

export function githubChildEnvironment(configDir, env = process.env) {
  const excluded = new Set(['GH_CONFIG_DIR', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN',
    'GH_HOST', 'GH_PROMPT_DISABLED']);
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !excluded.has(key.toUpperCase()))),
    GH_CONFIG_DIR: configDir, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1',
  };
}

export function listGitHubProfileIds(options = {}) {
  const { fsImpl = fs } = options;
  try {
    const base = path.dirname(resolveGitHubProfile('discovery-probe', options).configDir);
    return fsImpl.readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== 'default' && validateGitHubProfileId(entry.name))
      .map((entry) => entry.name).sort((a, b) => a.localeCompare(b)).slice(0, 31);
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('GitHub profile discovery failed.');
    return [];
  }
}

// Reuse the Azure controller's shell-free execution and confirmed process-tree cancellation.
export function launchGitHubProcess(args, options = {}) {
  const executable = options.executable || resolveGhExecutable({
    env: options.env,
    platform: options.platform,
    fsImpl: options.fsImpl,
  });
  const proc = launchAzureProcess(args, { ...options, executable });
  return {
    cancel: proc.cancel,
    completion: proc.completion.then((result) => ({
      ...result, error: result.error?.replace(/^AZURE_/, 'GITHUB_') || '',
    })),
  };
}

function profileSummary(raw, profileId, checkedAt) {
  const parsed = JSON.parse(stripVTControlCharacters(String(raw)));
  const hosts = parsed?.hosts && typeof parsed.hosts === 'object' ? parsed.hosts['github.com'] || [] : null;
  if (!Array.isArray(hosts)) throw new Error('Invalid GitHub auth summary.');
  const active = hosts.find((item) => item?.active === true);
  const login = safeLogin(active?.login);
  if (active?.state === 'success' && !login) throw new Error('Invalid GitHub login.');
  return { profileId, status: active?.state === 'success' ? 'authenticated' : 'auth_required',
    ...(login ? { login } : {}), host: 'github.com', checkedAt };
}

async function executeGitHub(args, configDir, options) {
  const proc = (options.launch || launchGitHubProcess)(args, {
    ...(options.executable ? { executable: options.executable } : {}),
    env: githubChildEnvironment(configDir, options.env), timeoutMs: 8000,
    ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
  });
  options.onProcess?.(proc);
  const result = await proc.completion;
  if (result.terminationUnconfirmed || result.cancelled || result.timedOut || result.error) {
    throw Object.assign(new Error('GitHub probe failed.'), {
      code: result.error || (result.timedOut ? 'GITHUB_TIMEOUT' : 'GITHUB_OPERATION_FAILED'),
      terminationUnconfirmed: result.terminationUnconfirmed,
    });
  }
  // gh returns exit 1 for an invalid account, but still supplies the structured summary.
  if (result.stdout?.trim()) return result.stdout;
  if (result.code !== 0) return '{"hosts":{"github.com":[]}}';
  throw new Error('Missing GitHub auth summary.');
}

export async function probeGitHubAuth(options = {}) {
  const { homeDir = os.homedir(), fsImpl = fs, profileIds = [], ttlMs = 120000, force = false } = options;
  if (!Array.isArray(profileIds) || profileIds.length > 32 || !profileIds.every(validateGitHubProfileId)) {
    throw new Error('Invalid GitHub profile IDs.');
  }
  const ids = new Set(['default', ...profileIds]);
  for (const id of listGitHubProfileIds({ ...options, homeDir, fsImpl })) {
    if (ids.size >= 32) break;
    ids.add(id);
  }
  const key = `${homeDir}\0${[...ids].sort().join(',')}`;
  if (!caches.has(key)) caches.set(key, {});
  if (caches.size > 64) caches.delete(caches.keys().next().value);
  const cache = options.cache || caches.get(key);
  const coversIds = [...ids].every((id) => cache.value?.profiles.some((profile) => profile.profileId === id));
  if (!force && coversIds && cache.value && Date.now() - cache.at < ttlMs) return cache.value;
  if (cache.pending) {
    await cache.pending;
    return probeGitHubAuth({ ...options, cache });
  }
  cache.pending = (async () => {
    let cliAvailable = true;
    const checkedAt = new Date().toISOString();
    const profiles = [];
    for (const profileId of ids) {
      if (options.shouldCancel?.()) throw new Error('GitHub probe cancelled.');
      try {
        const { configDir } = resolveGitHubProfile(profileId, { ...options, homeDir, fsImpl });
        const raw = await (options.execute || ((args, dir) => executeGitHub(args, dir, options)))(
          ['auth', 'status', '--active', '--hostname', 'github.com', '--json', 'hosts'], configDir);
        profiles.push(profileSummary(raw, profileId, checkedAt));
      } catch (error) {
        if (error.terminationUnconfirmed) throw error;
        if (error.code === 'GITHUB_CLI_UNAVAILABLE') cliAvailable = false;
        profiles.push({ profileId, status: 'error', host: 'github.com', checkedAt });
      }
    }
    cache.at = Date.now();
    cache.value = { cliAvailable, checkedAt, profiles };
    return cache.value;
  })();
  try { return await cache.pending; } finally { cache.pending = null; }
}

export function parseGitHubDeviceCode(text) {
  const clean = stripVTControlCharacters(String(text)).slice(-8192);
  const links = clean.match(/https:\/\/[^\s"'<>]+/g) || [];
  const uri = links.find((raw) => raw.replace(/[.,;)]+$/, '') === 'https://github.com/login/device');
  const code = /\b(?:one-time\s+code|code)\s*[:=]?\s+([A-Z0-9]{4}-[A-Z0-9]{4})(?=[\s.,;:!?'"()<>\[\]])/i.exec(clean);
  return uri && code ? { verificationUri: 'https://github.com/login/device', userCode: code[1].toUpperCase() } : null;
}

function localRepoBindings(env) {
  const raw = env.HUB_GITHUB_REPO_PROFILES_JSON?.trim();
  if (!raw) return [];
  const invalid = () => new Error('Invalid HUB_GITHUB_REPO_PROFILES_JSON; expected an object mapping owner/repo or owner/* to a profile ID.');
  let bindings;
  try {
    bindings = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) throw invalid();
  const entries = Object.entries(bindings);
  if (entries.some(([repo, profileId]) =>
    !/^[a-z0-9][a-z0-9._-]{0,99}\/(?:\*|[a-z0-9][a-z0-9._-]{0,99})$/i.test(repo) ||
    !validateGitHubProfileId(profileId))) throw invalid();
  return entries;
}

export function resolveGitHubProfileForRepo(repo, bindings = {}, profileOptions) {
  // Workspace inspection also returns host/owner/repo for non-GitHub remotes.
  if (typeof repo === 'string' && /^[a-zA-Z0-9.-]+\/[^/]+\/[^/]+$/.test(repo)) return null;
  const spec = normalizeGitRepoInput(repo);
  if (!spec || spec.host !== 'github.com') return null;
  const entries = Array.isArray(bindings) ? bindings.map((item) => [item?.repo, item?.profileId]) : Object.entries(bindings || {});
  const login = spec.owner.toLowerCase();
  const lookup = (entries) => {
    const matches = (entry, key) => typeof entry[0] === 'string' && entry[0].toLowerCase() === key;
    return (entries.find((entry) => matches(entry, spec.repo)) ||
      entries.find((entry) => matches(entry, `${login}/*`)))?.[1];
  };
  const binding = lookup(entries) ?? lookup(localRepoBindings(profileOptions?.env ?? process.env));
  const profileId = (binding && typeof binding === 'object' ? binding.profileId : binding) ?? null;
  if (profileId !== null && !validateGitHubProfileId(profileId)) throw new Error('Invalid GitHub repository binding.');
  if (!profileId && profileOptions && login !== 'default' && validateGitHubProfileId(login)) {
    try {
      const { configDir } = resolveGitHubProfile(login, profileOptions);
      if ((profileOptions.fsImpl || fs).existsSync(configDir)) return login;
    } catch {
      // Unsafe owner directories must not become an implicit binding.
    }
  }
  return profileId;
}

export function annotateGitHubPrompt(prompt, context, options = {}) {
  if (context == null) return prompt;
  const { configDir } = resolveGitHubProfile(context.profileId, options);
  const login = safeLogin(context.login);
  return `${prompt}\n\n[Host GitHub task context - command scoping required; not a security sandbox]
Profile: ${context.profileId}; hostname: github.com; expected login: ${login || 'verify before writes'}.
${context.profileId === 'default' ? 'Default configuration is read-only: never login, logout, switch accounts or change its files.'
    : `Active GH_CONFIG_DIR=${JSON.stringify(configDir)}. Set this on EACH gh/Git credential-helper child command; remove GH_TOKEN, GITHUB_TOKEN, GH_ENTERPRISE_TOKEN and GITHUB_ENTERPRISE_TOKEN in that child only.`}
Verify gh api user --jq .login matches the expected login before any GitHub write. Missing authentication does not block read-only conversation.
Never change the parent process environment, global Git configuration, default GitHub credentials, or another profile. Never print tokens, raw authentication output, or credential files.
[/Host GitHub task context]`;
}

export function createGitHubAuthController(options = {}) {
  const cache = {}, active = new Map(), seen = new Set(), cancellations = new Map(), processes = new Set(), unsafeDirs = new Set();
  let disposed = false, scheduled = false;
  const launch = (args, settings) => {
    const proc = (options.launch || launchGitHubProcess)(args, settings);
    processes.add(proc);
    proc.completion.then(() => processes.delete(proc), () => processes.delete(proc));
    return proc;
  };
  const probe = (settings = {}) => probeGitHubAuth({ ...options, ...settings, cache,
    shouldCancel: () => disposed || settings.operation?.cancelled,
    launch, onProcess: (proc) => settings.operation?.processes.add(proc) });
  const report = async (operation, status, extra = {}) => {
    try { await options.emit?.({ operationId: operation.operationId, status, ...extra }); }
    catch {
      for (const proc of operation.processes) proc.cancel();
      throw Object.assign(new Error('GitHub status delivery failed.'), { code: 'GITHUB_STATUS_DELIVERY_FAILED' });
    }
  };
  const run = async (request, action) => {
    if (disposed || !OPERATION_ID.test(request?.operationId || '') || !validateGitHubProfileId(request?.profileId)
      || (request.hostname !== undefined && request.hostname !== 'github.com')) throw new Error('Invalid GitHub operation.');
    if (request.profileId === 'default' && action !== 'refresh') throw new Error('Default GitHub profile is read-only.');
    if (active.size || seen.has(request.operationId)) throw new Error('GitHub operation busy or replayed.');
    const profile = resolveGitHubProfile(request.profileId, { ...options, create: action === 'login' });
    if (unsafeDirs.has(profile.configDir)) throw new Error('GitHub process termination unconfirmed.');
    for (const [id, at] of cancellations) if (at < Date.now()) cancellations.delete(id);
    const operation = { ...profile, operationId: request.operationId, cancelled: cancellations.delete(request.operationId), processes: new Set() };
    active.set(operation.operationId, operation);
    seen.add(operation.operationId);
    if (seen.size > 256) seen.delete(seen.values().next().value);
    let delivery = Promise.resolve();
    try {
      await report(operation, 'pending');
      if (cache.pending) await cache.pending;
      if (operation.cancelled || disposed) { await report(operation, 'cancelled'); return; }
      if (action === 'login') {
        let buffered = '', codeSent = false;
        const timeoutMs = Math.max(1, Math.min(options.loginTimeoutMs ?? 8 * 60000, 15 * 60000));
        const expiresAt = new Date(Date.now() + timeoutMs).toISOString();
        const proc = launch(['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web', '--insecure-storage'], {
          ...(options.executable ? { executable: options.executable } : {}),
          env: githubChildEnvironment(operation.configDir, options.env), timeoutMs, captureStdout: false,
          ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
          ...(options.platform ? { platform: options.platform } : {}),
          onData(chunk) {
            buffered = (buffered + stripVTControlCharacters(String(chunk))).slice(-8192);
            const code = !codeSent && parseGitHubDeviceCode(buffered);
            if (code && !operation.cancelled && !disposed) {
              codeSent = true;
              buffered = '';
              delivery = report(operation, 'awaiting_device_login', { ...code, expiresAt });
              delivery.catch(() => { for (const child of operation.processes) child.cancel(); });
            }
          },
        });
        operation.processes.add(proc);
        const result = await proc.completion;
        operation.processes.delete(proc);
        if (result.terminationUnconfirmed) { unsafeDirs.add(operation.configDir); throw new Error('GitHub process termination unconfirmed.'); }
        await delivery;
        if (operation.cancelled || disposed || result.cancelled && !result.timedOut) { await report(operation, 'cancelled'); return; }
        if (result.timedOut) { await report(operation, 'timeout'); return; }
        if (result.error === 'GITHUB_CLI_UNAVAILABLE') { await report(operation, 'cli_unavailable'); return; }
        if (result.code !== 0) { await report(operation, 'login_failed'); return; }
      } else if (action === 'logout') {
        // gh logout can delete a shared OS-keyring credential. Remove only this profile's file.
        const { configDir } = resolveGitHubProfile(request.profileId, options);
        try { (options.fsImpl || fs).unlinkSync(path.join(configDir, 'hosts.yml')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (operation.cancelled || disposed) { await report(operation, 'cancelled'); return; }
      cache.at = 0;
      const snapshot = await probe({ profileIds: [request.profileId], force: true, operation });
      const summary = snapshot.profiles.find((item) => item.profileId === request.profileId);
      if (operation.cancelled || disposed) { await report(operation, 'cancelled'); return; }
      await report(operation, !snapshot.cliAvailable ? 'cli_unavailable' : summary?.status === 'error' ? 'login_failed'
        : action === 'login' && summary?.status !== 'authenticated' ? 'auth_required' : 'succeeded', { profile: summary });
    } catch (error) {
      if (error.terminationUnconfirmed) unsafeDirs.add(operation.configDir);
      if (error.code === 'GITHUB_STATUS_DELIVERY_FAILED') throw error;
      await delivery;
      await report(operation, operation.cancelled || disposed ? 'cancelled' : 'login_failed', { message: 'GitHub operation failed.' });
    } finally {
      if (!unsafeDirs.has(operation.configDir)) active.delete(operation.operationId);
    }
  };
  return {
    startDeviceCodeLogin(request) { return run(request, 'login'); },
    action(request) {
      if (!['refresh', 'logout'].includes(request?.action)) return Promise.reject(new Error('Invalid GitHub action.'));
      return run(request, request.action);
    },
    cancel({ operationId } = {}) {
      if (!OPERATION_ID.test(operationId || '')) return false;
      const operation = active.get(operationId);
      if (operation) {
        operation.cancelled = true;
        for (const proc of operation.processes) proc.cancel();
        return true;
      }
      if (seen.has(operationId)) return false;
      for (const [id, at] of cancellations) if (at < Date.now()) cancellations.delete(id);
      if (cancellations.size >= 256) throw new Error('GitHub cancellation capacity exceeded.');
      cancellations.set(operationId, Date.now() + 10 * 60000);
      return true;
    },
    probe(settings) {
      if (disposed || active.size) return Promise.resolve(cache.value || { cliAvailable: false, checkedAt: '', profiles: [] });
      return probe(settings);
    },
    getCached() {
      if (!disposed && !active.size && !scheduled && !cache.pending && (!cache.at || Date.now() - cache.at >= (options.ttlMs ?? 120000))) {
        scheduled = true;
        setImmediate(() => {
          scheduled = false;
          if (disposed || active.size) return;
          probe().catch(() => {
            cache.value = { cliAvailable: false, checkedAt: new Date().toISOString(), profiles: [] };
            cache.at = Date.now();
            (options.logger || console).warn('[web-agent-hub] GitHub authentication snapshot failed.');
          });
        }).unref?.();
      }
      return cache.value || { cliAvailable: false, checkedAt: '', profiles: [] };
    },
    dispose() {
      disposed = true;
      for (const operation of active.values()) operation.cancelled = true;
      for (const proc of processes) proc.cancel();
    },
  };
}
