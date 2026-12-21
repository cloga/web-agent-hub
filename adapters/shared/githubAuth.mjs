import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { launchAzureProcess } from './azureProcess.mjs';
import { authorizeGitHubDevice, isGitHubDeviceLoginConfigured, refreshGitHubAccessToken } from './githubDeviceFlow.mjs';
import {
  HOSTS_FILE, OAUTH_FILE, profileFileStat, profileFileIdentity, readOAuthProfile, canRefreshOAuthProfile,
  oauthProfileSummary, writeOAuthProfile, invalidateOAuthProfile, removeProfileFile, profileLockOwner, withOAuthProfileLock,
} from './githubOAuthProfile.mjs';
import { AUTH_EVENTS_FILE, authReason, createGitHubAuthEvents, githubTokenMetadata, looksLikeGitHubSecret } from './githubAuthEvents.mjs';
import { resolveGhExecutable } from './gitExec.mjs';
import { normalizeGitRepoInput } from './gitRepo.mjs';

export { resolveGhExecutable, safeLogin as sanitizeGitHubLogin };
export const GITHUB_AUTH_TIMEOUT_MS = 8000;

const AUTH_CACHE_TTL_MS = 120000;
const AUTH_PROBE_RETRY_MS = 30000;
const OAUTH_REFRESH_WINDOW_MS = 30 * 60000;
const PROFILE_WATCH_DEBOUNCE_MS = 300;
const PROFILE_ID = /^[a-zA-Z0-9._-]{1,48}$/;
const LOGIN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,38}$/;
const OPERATION_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const CLI_VERSION = /^gh version (\d{1,3}\.\d{1,3}\.\d{1,3})(?:[-+\s]|$)/m;
const AUTH_UNAUTHORIZED_RE = /\b(?:HTTP 401|401 unauthorized|Bad credentials|refresh_expired)\b/i;
const httpStatusFrom = (text) => Number(/\bHTTP\s+([1-5]\d{2})\b/i.exec(text || '')?.[1]) || undefined;
const GO_TIMEOUT_RE = /\b(?:timed out|i\/o timeout|context deadline exceeded|Client\.Timeout|TLS handshake timeout)\b/i;
const caches = new Map();
export const isGitHubCliUnsupportedFlagError = (text) =>
  /\bunknown flag:\s*--(?:no-refresh|json|active)\b/i.test(stripVTControlCharacters(String(text || '')));
export function classifyGitHubProbeError(state, errorText = '') {
  const err = stripVTControlCharacters(String(errorText || ''));
  if (state === 'timeout' || GO_TIMEOUT_RE.test(err)) return 'github_etimedout';
  if (/no such host|could not resolve host|ENOTFOUND|EAI_AGAIN/i.test(err)) return 'github_dns_failed';
  if (/connection refused|ECONNREFUSED|actively refused|proxyconnect/i.test(err)) return 'github_connection_refused';
  if (/\btls:|\bx509:|certificate verify/i.test(err)) return 'github_tls_failed';
  return 'github_api_failed';
}
const safeLogin = (value) => typeof value === 'string' && LOGIN.test(value)
  && !looksLikeGitHubSecret(value) ? value : '';
export const validateGitHubProfileId = (id) => typeof id === 'string' && PROFILE_ID.test(id)
  && id !== '.' && id !== '..' && !/[. ]$/.test(id)
  && !looksLikeGitHubSecret(id) && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(id);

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
      if (create) {
        try { fsImpl.mkdirSync(current, { mode: 0o700 }); } catch (mkdirError) {
          if (mkdirError.code !== 'EEXIST') throw mkdirError;
          return resolveGitHubProfile(profileId, { homeDir, fsImpl, create, env });
        }
      }
    }
  }
  // Never let gh follow a credential/config file link outside the isolated directory.
  for (const name of [HOSTS_FILE, 'config.yml', OAUTH_FILE, AUTH_EVENTS_FILE]) profileFileStat(fsImpl, path.join(current, name));
  profileLockOwner(fsImpl, current);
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

export function hasGitHubProfileConfig(configDir, fsImpl = fs) {
  try { return fsImpl.statSync(path.join(configDir, 'hosts.yml')).size > 0; }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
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

export function parseGitHubAuthStatusJson(raw) {
  const parsed = JSON.parse(stripVTControlCharacters(String(raw)));
  const map = parsed?.hosts;
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('Invalid GitHub auth summary.');
  if (Object.values(map).some((entries) => !Array.isArray(entries)
    || entries.some((item) => typeof item?.active !== 'boolean'
      || typeof item.login !== 'string' || ((item.login || item.state === 'success') && !safeLogin(item.login))
      || (Object.hasOwn(item, 'error') && typeof item.error !== 'string')
      || !['success', 'error', 'timeout', 'refresh_expired'].includes(item.state))
    || (entries.length > 0 && entries.filter((item) => item.active).length !== 1))) {
    throw new Error('Invalid GitHub auth summary.');
  }
  const hosts = map['github.com'] || [];
  const authenticatedLogins = [];
  const seenLogins = new Set();
  for (const item of hosts) {
    if (item.state !== 'success') continue;
    const valid = safeLogin(item.login);
    if (valid && !seenLogins.has(valid.toLowerCase())) {
      seenLogins.add(valid.toLowerCase());
      authenticatedLogins.push(valid);
    }
  }
  const activeEntry = hosts.find((item) => item?.active === true);
  if (!activeEntry) {
    return {
      active: { status: 'auth_required', login: '', reason: 'github_auth_required', timedOut: false },
      authenticatedLogins,
    };
  }
  const login = safeLogin(activeEntry.login);
  if (activeEntry.state === 'success') {
    return {
      active: { status: 'authenticated', login, reason: '', timedOut: false },
      authenticatedLogins,
    };
  }
  const unauthorized = activeEntry.state === 'refresh_expired'
    || (activeEntry.state === 'error' && AUTH_UNAUTHORIZED_RE.test(activeEntry.error || ''));
  const httpStatus = httpStatusFrom(activeEntry.error);
  if (unauthorized || (activeEntry.state === 'error' && /\bno token available\b/i.test(activeEntry.error || ''))) {
    return {
      active: { status: 'auth_required', login, reason: unauthorized ? 'github_unauthorized' : 'github_auth_required', timedOut: false,
        ...(httpStatus ? { httpStatus } : {}) },
      authenticatedLogins,
    };
  }
  const reason = classifyGitHubProbeError(activeEntry.state, activeEntry.error);
  return {
    active: { status: 'error', login, reason, timedOut: reason === 'github_etimedout', ...(httpStatus ? { httpStatus } : {}) },
    authenticatedLogins,
  };
}

function profileSummary(active, profileId, checkedAt) {
  return { profileId, status: active.status,
    ...(active.status !== 'error' && active.login ? { login: active.login } : {}), host: 'github.com', checkedAt,
    ...(active.timedOut ? { probeTimedOut: true } : {}) };
}

async function probeGitHubProfile(profile, checkedAt, options, events) {
  const { profileId, configDir } = profile;
  const disk = options.fsImpl || fs;
  const read = () => readOAuthProfile(disk, configDir, safeLogin);
  const status = async () => {
    const raw = await (options.execute || ((args, dir) => executeGitHub(args, dir, options)))(
      ['auth', 'status', '--no-refresh', '--active', '--hostname', 'github.com', '--json', 'hosts'], configDir);
    return parseGitHubAuthStatusJson(raw).active;
  };
  if (profileId === 'default') return options.cliUpgradeRequired
    ? { profileId, status: 'error', host: 'github.com', checkedAt } : profileSummary(await status(), profileId, checkedAt);
  let observed = read();
  const started = Date.now();
  const metadata = () => events ? tokenMetadata(disk, profile, observed.state, options) : {};
  const recordDetached = (locked) => {
    if (observed.stateDetached && !options.readOnly) return events?.recordStateDetached(metadata(), locked);
  };
  await recordDetached();
  const checkedStatus = async () => {
    const version = events && profileFileIdentity(profileFileStat(disk, path.join(configDir, HOSTS_FILE)));
    const token = metadata();
    const active = await status();
    const unchanged = version && version === profileFileIdentity(profileFileStat(disk, path.join(configDir, HOSTS_FILE)));
    return { active, token: unchanged ? token : {} };
  };
  const observe = (active, probeError = active.status === 'error', token = metadata()) => {
    const sameLogin = !active.login || !token.login || active.login.toLowerCase() === token.login.toLowerCase();
    const data = { ...(sameLogin ? token : {}), ...active, durationMs: Date.now() - started };
    return options.readOnly ? events?.snapshot(data) : events?.probe(data, { probeError });
  };
  const summarize = async (active, state = observed.state, probeError, token) => ({
    ...profileSummary(active, profileId, checkedAt), ...oauthProfileSummary(state), ...await observe(active, probeError, token),
    ...(active.status === 'authenticated' && !observed.interrupted && state?.clientId && !looksLikeGitHubSecret(state.clientId)
      ? { oauthClientId: state.clientId.trim() } : {}),
  });
  const signedOut = (reason) => summarize({ status: 'auth_required', login: observed.state?.login, reason });
  if (options.cliUpgradeRequired && observed.signedIn) return summarize({ status: 'error', reason: 'cli_upgrade_required' }, null);
  let rejected;
  const refresh = async (began) => {
    const signal = options.signal;
    await withOAuthProfileLock(disk, configDir, signal, async () => {
      checkWritableProfile(profile, options);
      signal?.throwIfAborted();
      const current = read();
      const updated = !current.interrupted && (observed.interrupted
        || current.state?.hostsDigest !== observed.state?.hostsDigest || current.state?.refreshedAt !== observed.state?.refreshedAt);
      observed = current;
      const { state } = current;
      if (current.stateDetached) { await recordDetached(true); return; }
      if (updated) {
        if (current.signedIn && !state?.refreshRejected) await events?.record('refresh_skipped_reused', {
          ...metadata(), durationMs: Date.now() - began,
        }, true);
        return;
      }
      if (!canRefreshOAuthProfile(state)) return;
      const stillManaged = () => {
        observed = read();
        return observed.state?.hostsDigest === state.hostsDigest && observed.state.refreshToken === state.refreshToken;
      };
      let credentials;
      try {
        // Once the exchange starts, finish saving its bounded result even if the operation is cancelled.
        credentials = await refreshGitHubAccessToken({
          clientId: state.clientId, refreshToken: state.refreshToken, fetchImpl: options.refreshFetch,
        });
      } catch (error) {
        if (!error.permanent) throw error;
        if (!stillManaged()) { await recordDetached(true); return; }
        invalidateOAuthProfile(disk, configDir, state);
        observed = read();
        rejected = error;
        await events?.record('refresh_failed', { ...metadata(), status: 'auth_required',
          reason: authReason(error.code, 'github_refresh_rejected'), httpStatus: error.httpStatus,
          durationMs: Date.now() - began }, true);
        return;
      }
      if (!stillManaged()) { await recordDetached(true); return; }
      writeOAuthProfile(disk, configDir, { ...credentials, clientId: state.clientId, login: state.login }, state);
      observed = read();
      await events?.record('refresh_succeeded', { ...metadata(), httpStatus: credentials.httpStatus, durationMs: Date.now() - began }, true);
    });
  };
  let attempted = false;
  const attemptRefresh = async () => {
    attempted = true;
    const began = Date.now();
    try { await refresh(began); } catch (error) {
      if (options.signal?.aborted) throw error;
      const timedOut = error.code === 'GITHUB_TIMEOUT';
      const failure = { status: 'error', timedOut, reason: authReason(error.code,
        timedOut ? 'github_etimedout' : 'github_refresh_unavailable'), httpStatus: error.httpStatus };
      await events?.record('refresh_failed', { ...metadata(), ...failure, durationMs: Date.now() - began });
      return summarize(failure, observed.state, false);
    }
  };
  const now = Date.now();
  const expiry = Date.parse(observed.state?.accessTokenExpiresAt);
  const managed = Boolean(observed.state && !isNativeGitHubProfile(profile, options));
  const writable = managed && !options.readOnly;
  if (writable && canRefreshOAuthProfile(observed.state, now) && (observed.interrupted || expiry <= now + OAUTH_REFRESH_WINDOW_MS)) {
    const failure = await attemptRefresh();
    if (failure) return failure;
  }
  const unavailable = () => observed.state?.refreshRejected
    ? 'github_refresh_rejected' : observed.state?.refreshToken && !canRefreshOAuthProfile(observed.state)
      && Date.parse(observed.state.accessTokenExpiresAt) <= now ? 'github_refresh_expired' : '';
  if (rejected) return summarize({ status: 'auth_required', login: observed.state?.login,
    reason: 'github_refresh_rejected', httpStatus: rejected.httpStatus });
  if (!observed.signedIn || (managed && unavailable())) return signedOut(unavailable() || 'github_auth_required');
  let { active, token } = await checkedStatus();
  if (!attempted && writable && active.reason === 'github_unauthorized' && canRefreshOAuthProfile(observed.state)
    && (!active.login || active.login.toLowerCase() === observed.state.login.toLowerCase())) {
    await observe(active, false, token);
    const failure = await attemptRefresh();
    if (failure) return failure;
    if (rejected || !observed.signedIn || observed.state?.refreshRejected) {
      return summarize({ status: 'auth_required', login: observed.state?.login,
        reason: unavailable() || 'github_auth_required', httpStatus: rejected?.httpStatus });
    }
    ({ active, token } = await checkedStatus());
  }
  const sameLogin = !active.login || active.login.toLowerCase() === observed.state?.login.toLowerCase();
  if (sameLogin && active.status === 'auth_required' && Date.parse(observed.state?.accessTokenExpiresAt) <= now) {
    active = { ...active, reason: 'github_token_expired' };
  }
  return summarize(active, sameLogin ? observed.state : null, undefined, token);
}

async function executeGitHub(args, configDir, options) {
  let diagnostics = '';
  const proc = (options.launch || launchGitHubProcess)(args, {
    ...(options.executable ? { executable: options.executable } : {}),
    env: githubChildEnvironment(configDir, options.env), timeoutMs: GITHUB_AUTH_TIMEOUT_MS,
    ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    onData: (chunk) => { diagnostics = (diagnostics + chunk).slice(-4096); },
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
  if ([0, 1].includes(result.code) && result.stdout?.trim()) return result.stdout;
  const cleanDiagnostics = stripVTControlCharacters(diagnostics);
  if (result.code === 1 && /^You are not logged into any (?:GitHub hosts\b|accounts on github\.com\s*$)/m
    .test(cleanDiagnostics)) return '{"hosts":{}}';
  if (isGitHubCliUnsupportedFlagError(cleanDiagnostics)) {
    throw Object.assign(new Error('GitHub CLI upgrade required.'), { code: 'GITHUB_CLI_UPGRADE_REQUIRED' });
  }
  throw Object.assign(new Error('Missing GitHub auth summary.'), {
    code: classifyGitHubProbeError('', cleanDiagnostics), httpStatus: httpStatusFrom(cleanDiagnostics),
  });
}

async function probeGitHubCliVersion(options) {
  try {
    const proc = (options.launch || launchGitHubProcess)(['--version'], {
      ...(options.executable ? { executable: options.executable } : {}),
      env: { ...(options.env || process.env), GH_PROMPT_DISABLED: '1' },
      timeoutMs: 3000,
      ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
    });
    options.onProcess?.(proc);
    const result = await proc.completion;
    if (result.terminationUnconfirmed || result.cancelled || result.timedOut || result.error || result.code !== 0) return '';
    const match = CLI_VERSION.exec(stripVTControlCharacters(String(result.stdout || '')));
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

function profileFilesSignature(ids, options = {}) {
  const disk = options.fsImpl || fs;
  const parts = [];
  for (const profileId of [...ids].sort()) {
    try {
      const { configDir } = resolveGitHubProfile(profileId, options);
      const hosts = profileId === 'default' ? disk.statSync(path.join(configDir, HOSTS_FILE))
        : profileFileStat(disk, path.join(configDir, HOSTS_FILE));
      const oauth = profileId === 'default' ? null : profileFileStat(disk, path.join(configDir, OAUTH_FILE));
      parts.push(`${profileId}:${profileFileIdentity(hosts)}:${profileFileIdentity(oauth)}`);
    } catch (error) {
      parts.push(`${profileId}:${error?.code === 'ENOENT' ? 'missing' : 'err'}`);
    }
  }
  return parts.join('|');
}

function watchGitHubProfileFiles(options, onChange) {
  const { fsImpl: disk = fs, logger = console } = options;
  const watchers = new Map();
  let warned = false;
  const warn = (error) => {
    if (warned || ['ENOENT', 'ENOTDIR'].includes(error?.code)) return;
    warned = true;
    logger.warn('[web-agent-hub] GitHub credential watcher unavailable; snapshots will still check files on demand.');
  };
  const close = (dir) => {
    watchers.get(dir)?.watcher.close();
    watchers.delete(dir);
  };
  const hostsFile = (_event, name) => name.toLowerCase() === HOSTS_FILE;
  const isolatedFile = (event, name) => hostsFile(event, name) || name.toLowerCase() === OAUTH_FILE;
  const childEntry = (child) => (event, name) => event === 'rename'
    && (process.platform === 'win32' ? name.toLowerCase() === child.toLowerCase() : name === child);
  return {
    sync() {
      if (typeof disk.watch !== 'function') { warn(); return; }
      const desired = new Map();
      const add = (dir, filter, noLinks = false) => {
        try {
          const stat = noLinks ? disk.lstatSync(dir) : disk.statSync(dir);
          if (!stat.isDirectory()) return false;
          if (!desired.has(dir)) desired.set(dir, { identity: `${stat.dev}:${stat.ino}`, filters: [] });
          desired.get(dir).filters.push(filter);
          return true;
        } catch (error) {
          warn(error);
          return false;
        }
      };
      try {
        const home = disk.realpathSync(options.homeDir || os.homedir());
        const hub = path.join(home, '.web-agent-hub');
        const root = path.join(hub, 'gh-profiles');
        add(home, childEntry(path.basename(hub)));
        if (add(hub, childEntry(path.basename(root)), true)
          && add(root, (event, name) => event === 'rename' && validateGitHubProfileId(name), true)) {
          for (const id of listGitHubProfileIds(options)) add(path.join(root, id), isolatedFile, true);
        }
      } catch (error) { warn(error); }
      try {
        const native = path.resolve(resolveGitHubProfile('default', options).configDir);
        add(native, hostsFile);
        // Watch the nearest existing parent as well, so creation and replacement can reattach the watcher.
        for (let child = native, parent = path.dirname(child); parent !== child; child = parent, parent = path.dirname(child)) {
          if (add(parent, childEntry(path.basename(child)))) break;
        }
      } catch (error) { warn(error); }
      for (const [dir, entry] of watchers) {
        const next = desired.get(dir);
        if (next?.identity === entry.identity) entry.filters = next.filters;
        else close(dir);
      }
      for (const [dir, entry] of desired) {
        if (watchers.has(dir)) continue;
        try {
          const selfRenamed = childEntry(path.basename(dir));
          const watcher = disk.watch(dir, { persistent: false }, (event, name) => {
            if (!name || selfRenamed(event, name) || entry.filters.some((matches) => matches(event, name))) onChange();
          });
          entry.watcher = watcher;
          watchers.set(dir, entry);
          watcher.on('error', (error) => { warn(error); if (watchers.get(dir)?.watcher === watcher) close(dir); });
        } catch (error) { warn(error); }
      }
    },
    close() { for (const dir of watchers.keys()) close(dir); },
  };
}

function authSnapshotTtl(snapshot, ttl = AUTH_CACHE_TTL_MS) {
  return snapshot?.probeTimedOut || snapshot?.profiles.some((profile) => profile.status === 'error')
    ? Math.min(ttl, AUTH_PROBE_RETRY_MS) : ttl;
}

export async function probeGitHubAuth(options = {}) {
  const { homeDir = os.homedir(), fsImpl = fs, profileIds = [], ttlMs, force = false } = options;
  if (!Array.isArray(profileIds) || profileIds.length > 32 || !profileIds.every(validateGitHubProfileId)) {
    throw new Error('Invalid GitHub profile IDs.');
  }
  const ids = new Set(options.explicitOnly ? profileIds : ['default', ...profileIds]);
  for (const id of options.explicitOnly ? [] : listGitHubProfileIds({ ...options, homeDir, fsImpl })) {
    if (ids.size >= 32) break;
    ids.add(id);
  }
  const key = `${homeDir}\0${[...ids].sort().join(',')}`;
  if (!caches.has(key)) caches.set(key, {});
  if (caches.size > 64) caches.delete(caches.keys().next().value);
  const cache = options.cache || caches.get(key);
  const fileSignature = profileFilesSignature(ids, { ...options, homeDir, fsImpl });
  const filesChanged = cache.fileSignature !== undefined && cache.fileSignature !== fileSignature;
  const coversIds = [...ids].every((id) => cache.value?.profiles.some((profile) => profile.profileId === id));
  if (!force && !filesChanged && coversIds && cache.value && Date.now() - cache.at < authSnapshotTtl(cache.value, ttlMs)) return cache.value;
  if (cache.pending) {
    await cache.pending;
    return probeGitHubAuth({ ...options, cache });
  }
  cache.pending = (async () => {
    let cliAvailable = true;
    let cliUpgradeRequired = false;
    let probeTimedOut = false;
    let cliVersion = '';
    const checkedAt = new Date().toISOString();
    const profiles = [];
    for (const profileId of ids) {
      if (options.shouldCancel?.()) throw new Error('GitHub probe cancelled.');
      let profile, events;
      const started = Date.now();
      try {
        profile = resolveGitHubProfile(profileId, { ...options, homeDir, fsImpl });
        events = profileEvents(profile, options);
        const summary = await probeGitHubProfile(profile, checkedAt, { ...options, cliUpgradeRequired }, events);
        probeTimedOut ||= summary.probeTimedOut === true;
        profiles.push(summary);
      } catch (error) {
        if (error.terminationUnconfirmed) {
          throw Object.assign(new Error('GitHub process termination unconfirmed.'), { terminationUnconfirmed: true });
        }
        if (options.shouldCancel?.() || options.signal?.aborted) throw new Error('GitHub probe cancelled.');
        if (error.code === 'GITHUB_CLI_UNAVAILABLE') cliAvailable = false;
        if (error.code === 'GITHUB_CLI_UPGRADE_REQUIRED') cliUpgradeRequired = true;
        const timedOut = ['GITHUB_TIMEOUT', 'ETIMEDOUT', 'github_etimedout'].includes(error.code);
        const reason = error.code === 'GITHUB_CLI_UNAVAILABLE' ? 'cli_unavailable'
          : error.code === 'GITHUB_CLI_UPGRADE_REQUIRED' ? 'cli_upgrade_required'
            : timedOut ? 'github_etimedout' : authReason(error.code, 'github_api_failed');
        const evidence = { ...tokenMetadata(fsImpl, profile, null, options), status: 'error',
          reason, httpStatus: Number.isInteger(error.httpStatus) && error.httpStatus >= 100 && error.httpStatus <= 599
            ? error.httpStatus : undefined, durationMs: Date.now() - started };
        const diagnostics = options.readOnly ? events?.snapshot(evidence) : await events?.probe(evidence, { probeError: true });
        probeTimedOut ||= timedOut;
        profiles.push({ profileId, status: 'error', host: 'github.com', checkedAt,
          ...(timedOut ? { probeTimedOut: true } : {}), ...diagnostics });
      }
    }
    if (cliUpgradeRequired && (!options.execute || options.launch) && !options.shouldCancel?.()) {
      cliVersion = await probeGitHubCliVersion(options);
    }
    if (options.shouldCancel?.()) throw new Error('GitHub probe cancelled.');
    cache.at = Date.now();
    cache.fileSignature = fileSignature;
    cache.value = {
      cliAvailable,
      ...(cliUpgradeRequired ? { cliUpgradeRequired: true, ...(cliVersion ? { cliVersion } : {}) } : {}),
      ...(probeTimedOut ? { probeTimedOut: true } : {}),
      checkedAt,
      profiles,
    };
    return cache.value;
  })();
  try { return await cache.pending; } finally { cache.pending = null; }
}

export function parseGitHubDeviceCode(text) {
  const clean = stripVTControlCharacters(String(text)).slice(-8192);
  const uri = (clean.match(/https:\/\/[^\s"'<>]+/g) || []).some((url) =>
    url.replace(/[.,;:!?)}\]]+$/, '') === 'https://github.com/login/device');
  const code = /\b(?:one-time\s+code|device\s+code|code)\s*[:=]?\s*[(\["']?([A-Z0-9]{4}-[A-Z0-9]{4})(?=$|[\s.,;:!?'"()<>\[\]])/i.exec(clean);
  return uri && code ? { verificationUri: 'https://github.com/login/device', userCode: code[1].toUpperCase() } : null;
}

function isNativeGitHubProfile(profile, options) {
  const disk = options.fsImpl || fs;
  const native = resolveGitHubProfile('default', options).configDir;
  let realNative;
  try { realNative = disk.realpathSync(native); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    realNative = path.resolve(native);
  }
  const comparable = (dir) => process.platform === 'win32' ? dir.toLowerCase() : dir;
  return profile.profileId === 'default' || comparable(realNative) === comparable(profile.configDir);
}

function checkWritableProfile(profile, options, create = false) {
  const checked = resolveGitHubProfile(profile.profileId, { ...options, create });
  if (checked.configDir !== profile.configDir) throw new Error('GitHub profile directory changed.');
  if (isNativeGitHubProfile(checked, options)) throw new Error('Default GitHub profile is read-only.');
}

function profileEvents(profile, options) {
  if (['default', 'native'].includes(profile.profileId.toLowerCase()) || isNativeGitHubProfile(profile, options)) return;
  return createGitHubAuthEvents(profile, {
    disk: options.fsImpl || fs, hostId: options.hostId, getMachineGroupId: options.getMachineGroupId,
    signal: options.signal, logger: options.logger || console, checkWritable: () => checkWritableProfile(profile, options),
  });
}

function tokenMetadata(disk, profile, state, options) {
  try { return githubTokenMetadata(disk, profile.configDir, state); }
  catch {
    (options.logger || console).warn('[web-agent-hub] GitHub auth token metadata unavailable.');
    return {};
  }
}

function localRepoBindings(env) {
  const raw = env.HUB_GITHUB_REPO_PROFILES_JSON?.trim();
  if (!raw) return [];
  const invalid = () => new Error('Invalid HUB_GITHUB_REPO_PROFILES_JSON; expected an object mapping owner/repo or owner/* to a profile ID.');
  let bindings;
  try { bindings = JSON.parse(raw); } catch { throw invalid(); }
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) throw invalid();
  const entries = Object.entries(bindings);
  if (entries.some(([repo, profileId]) =>
    !/^[a-z0-9][a-z0-9._-]{0,99}\/(?:\*|[a-z0-9][a-z0-9._-]{0,99})$/i.test(repo) || !validateGitHubProfileId(profileId))) throw invalid();
  return entries;
}

export function hasPossibleGitHubRepoBinding(bindings = {}, profileOptions) {
  if (Array.isArray(bindings) ? bindings.some((item) => item?.repo && item?.profileId)
    : Boolean(bindings && typeof bindings === 'object' && Object.keys(bindings).length)) return true;
  const raw = (profileOptions?.env ?? process.env)?.HUB_GITHUB_REPO_PROFILES_JSON;
  if (typeof raw === 'string' && raw.trim()) return true;
  if (!profileOptions) return false;
  try { return listGitHubProfileIds(profileOptions).length > 0; } catch { return true; }
}

export function resolveGitHubProfileForRepo(repo, bindings = {}, profileOptions) {
  // Workspace inspection also returns host/owner/repo for non-GitHub remotes.
  if (typeof repo === 'string' && /^[a-zA-Z0-9.-]+\/[^/]+\/[^/]+$/.test(repo)) return null;
  const spec = normalizeGitRepoInput(repo);
  if (!spec || spec.host !== 'github.com') return null;
  const entries = Array.isArray(bindings) ? bindings.map((item) => [item?.repo, item?.profileId]) : Object.entries(bindings || {});
  const login = spec.owner.toLowerCase();
  const lookup = (list) => (list.find((e) => typeof e[0] === 'string' && e[0].toLowerCase() === spec.repo)
    || list.find((e) => typeof e[0] === 'string' && e[0].toLowerCase() === `${login}/*`))?.[1];
  const binding = lookup(entries) ?? lookup(localRepoBindings(profileOptions?.env ?? process.env));
  const profileId = (binding && typeof binding === 'object' ? binding.profileId : binding) ?? null;
  if (profileId !== null && !validateGitHubProfileId(profileId)) throw new Error('Invalid GitHub repository binding.');
  if (!profileId && profileOptions && login !== 'default' && validateGitHubProfileId(login)) {
    try { if ((profileOptions.fsImpl || fs).existsSync(resolveGitHubProfile(login, profileOptions).configDir)) return login; } catch {}
  }
  return profileId;
}

export function annotateGitHubPrompt(prompt, context, options = {}) {
  if (context == null) return prompt;
  if (options.readOnly) {
    return `${prompt}\n\nUse the scoped GitHub MCP for GitHub queries if available; otherwise report that it is unavailable. Do not invoke the gh CLI or shell, change GitHub state, or print credentials.`;
  }
  const { configDir } = resolveGitHubProfile(context.profileId, options);
  if (options.directChat && (context.profileId === 'default' || options.environmentScoped)) return prompt;
  const login = safeLogin(context.login);
  return `${prompt}\n\n[Host GitHub task context - command scoping required; not a security sandbox]
Profile: ${context.profileId}; hostname: github.com; expected login: ${login || 'verify before writes'}.
${context.profileId === 'default' ? 'Default configuration is read-only: never login, logout, switch accounts or change its files.'
    : options.environmentScoped ? 'Inherit the scoped GH_CONFIG_DIR; do not override it or inject GitHub token variables.'
    : `Active GH_CONFIG_DIR=${JSON.stringify(configDir)}. Set this on EACH gh/Git credential-helper child command; remove GH_TOKEN, GITHUB_TOKEN, GH_ENTERPRISE_TOKEN and GITHUB_ENTERPRISE_TOKEN in that child only.`}
Verify gh api user --jq .login matches the expected login before any GitHub write. Missing authentication does not block read-only conversation.
Never change the parent process environment, global Git configuration, default GitHub credentials, or another profile. Never print tokens, raw authentication output, or credential files.
[/Host GitHub task context]`;
}

export function createGitHubAuthController(options = {}) {
  const cache = {}, active = new Map(), seen = new Set(), cancellations = new Map(), processes = new Set(), unsafeDirs = new Set();
  const lifetime = new AbortController();
  const localClientId = (options.env || process.env).HUB_GITHUB_OAUTH_CLIENT_ID;
  const deviceLoginConfigured = isGitHubDeviceLoginConfigured(localClientId);
  let disposed = false, scheduled, observedSnapshot, watchTimer, watchDirty = false;
  const launch = (args, settings) => {
    const proc = (options.launch || launchGitHubProcess)(args, settings);
    processes.add(proc);
    proc.completion.then(() => processes.delete(proc), () => processes.delete(proc));
    return proc;
  };
  const probe = async (settings = {}) => {
    const previousSignature = cache.fileSignature;
    try {
      const snapshot = await probeGitHubAuth({ ...options, ...settings, cache: settings.cache || cache,
        signal: settings.operation?.abort.signal || lifetime.signal,
        shouldCancel: () => disposed || settings.operation?.cancelled,
        launch, onProcess: (proc) => settings.operation?.processes.add(proc) });
      if (!settings.operation && !disposed && snapshot !== observedSnapshot) {
        const previous = observedSnapshot;
        observedSnapshot = snapshot;
        const oldProfiles = new Map(previous?.profiles.map((profile) => [profile.profileId, profile]));
        // A replaced token can change API/push readiness even if gh reports the same account.
        if ((settings.watchUpdate && previousSignature !== cache.fileSignature)
          || (previous && (previous.cliAvailable !== snapshot.cliAvailable
            || Boolean(previous.cliUpgradeRequired) !== Boolean(snapshot.cliUpgradeRequired)
            || Boolean(previous.probeTimedOut) !== Boolean(snapshot.probeTimedOut)
            || snapshot.profiles.some(({ profileId, status, login, probeTimedOut, refreshable, tokenExpiresAt, lastRefreshedAt,
              lastReason, lastHttpStatus, tokenFingerprint, recentEvents }) => {
              const old = oldProfiles.get(profileId);
              return old ? old.status !== status || old.login !== login || old.probeTimedOut !== probeTimedOut
                || old.refreshable !== refreshable || old.tokenExpiresAt !== tokenExpiresAt || old.lastRefreshedAt !== lastRefreshedAt
                || old.lastReason !== lastReason || old.lastHttpStatus !== lastHttpStatus || old.tokenFingerprint !== tokenFingerprint
                || JSON.stringify(old.recentEvents) !== JSON.stringify(recentEvents)
                : status === 'authenticated';
            })
            || previous.profiles.some(({ profileId, status }) => status === 'authenticated'
              && !snapshot.profiles.some((profile) => profile.profileId === profileId))))) options.onProfileChanged?.();
      }
      return snapshot;
    } finally {
      flushWatchProbe();
    }
  };
  const refreshSnapshot = (settings) => probe(settings).catch(() => {
    if (disposed) return;
    const previous = cache.value;
    cache.value = previous
      ? { ...previous, probeTimedOut: true, checkedAt: new Date().toISOString() }
      : { cliAvailable: false, probeTimedOut: true, checkedAt: new Date().toISOString(), profiles: [] };
    cache.at = Date.now();
    observedSnapshot = cache.value;
    if (previous && !previous.probeTimedOut) options.onProfileChanged?.();
    (options.logger || console).warn('[web-agent-hub] GitHub authentication snapshot failed.');
  });
  function flushWatchProbe() {
    if (disposed || !watchDirty || watchTimer || active.size || cache.pending) return;
    watchDirty = false;
    void refreshSnapshot({ force: true, watchUpdate: true });
  }
  const profileWatch = watchGitHubProfileFiles(options, () => {
    if (disposed) return;
    watchDirty = true;
    clearTimeout(watchTimer);
    watchTimer = setTimeout(() => {
      watchTimer = undefined;
      profileWatch.sync();
      flushWatchProbe();
    }, PROFILE_WATCH_DEBOUNCE_MS).unref();
  });
  profileWatch.sync();
  const report = async (operation, status, extra = {}) => {
    // The Hub can release its slot as soon as it receives a terminal status. Local work is already done.
    if (status !== 'pending' && status !== 'awaiting_device_login' && !unsafeDirs.has(operation.configDir)) {
      active.delete(operation.operationId);
    }
    try { await options.emit?.({ operationId: operation.operationId, status, ...extra }); }
    catch (error) {
      const detail = Number.isInteger(error?.httpStatus) ? `, HTTP ${error.httpStatus}` : '';
      (options.logger || console).warn(`[web-agent-hub] GitHub status delivery failed (${status}${detail}).`);
    }
  };
  const run = async (request, action) => {
    if (disposed || !OPERATION_ID.test(request?.operationId || '') || !validateGitHubProfileId(request?.profileId)
      || (request.hostname !== undefined && request.hostname !== 'github.com')) throw new Error('Invalid GitHub operation.');
    if (request.profileId === 'default' && action !== 'refresh') throw new Error('Default GitHub profile is read-only.');
    const expectedLogin = action === 'login' ? safeLogin(request.expectedLogin).toLowerCase() : '';
    if (action === 'login' && request.expectedLogin !== undefined && !expectedLogin) throw new Error('Invalid expected GitHub login.');
    if (active.size || seen.has(request.operationId)) throw new Error('GitHub operation busy or replayed.');
    const profile = resolveGitHubProfile(request.profileId, options);
    if (action !== 'refresh' && isNativeGitHubProfile(profile, options)) throw new Error('Default GitHub profile is read-only.');
    if (unsafeDirs.has(profile.configDir)) throw new Error('GitHub process termination unconfirmed.');
    for (const [id, at] of cancellations) if (at < Date.now()) cancellations.delete(id);
    const operation = { ...profile, operationId: request.operationId, cancelled: cancellations.delete(request.operationId),
      processes: new Set(), abort: new AbortController() };
    active.set(operation.operationId, operation);
    seen.add(operation.operationId);
    if (seen.size > 256) seen.delete(seen.values().next().value);
    let delivery = Promise.resolve();
    let loginStarted, recheckDiagnostics = false;
    const disk = options.fsImpl || fs;
    let events;
    try {
      if (action !== 'refresh') events = profileEvents(profile, { ...options, signal: lifetime.signal });
      await report(operation, 'pending');
      if (cache.pending) await cache.pending;
      if (operation.cancelled || disposed) { await report(operation, 'cancelled'); return; }
      let snapshot;
      if (action === 'login' && request.force !== true) {
        const profileIds = [request.profileId];
        for (let attempt = 0; attempt < 2; attempt++) {
          const fresh = {};
          const checked = await probe({ profileIds, explicitOnly: true, force: true, operation, cache: fresh });
          if (operation.cancelled || disposed) { await report(operation, 'cancelled'); return; }
          if (fresh.fileSignature !== profileFilesSignature(profileIds, options)) continue;
          const [current] = checked.profiles;
          if ((current.status === 'authenticated' && (!expectedLogin || current.login.toLowerCase() === expectedLogin))
            || (current.status === 'error' && current.refreshable)) snapshot = checked;
          break;
        }
      }
      if (action === 'login' && !snapshot) {
        checkWritableProfile(profile, options, true);
        loginStarted = Date.now();
        await events?.record('login_started', { login: expectedLogin });
        const clientId = request.clientId === undefined ? localClientId : request.clientId;
        if (!isGitHubDeviceLoginConfigured(clientId)) {
          throw Object.assign(new Error('GitHub device login is not configured.'), { code: 'device_login_unconfigured' });
        }
        if (cache.value?.cliUpgradeRequired) {
          const precheck = await probe({ profileIds: ['default'], explicitOnly: true, force: true, operation, cache: {} });
          operation.abort.signal.throwIfAborted();
          if (precheck.cliUpgradeRequired) {
            const previous = cache.value;
            cache.value = {
              cliAvailable: previous?.cliAvailable || precheck.cliAvailable,
              cliUpgradeRequired: true,
              ...(precheck.cliVersion ? { cliVersion: precheck.cliVersion } : previous?.cliVersion ? { cliVersion: previous.cliVersion } : {}),
              checkedAt: precheck.checkedAt,
              profiles: previous?.profiles || [],
            };
            cache.at = Date.now();
            observedSnapshot = cache.value;
            options.onProfileChanged?.();
            throw Object.assign(new Error('GitHub CLI upgrade required.'), { code: 'cli_upgrade_required' });
          }
          if (precheck.cliAvailable && precheck.profiles.every((item) => item.status !== 'error')) {
            const { cliUpgradeRequired: _u, cliVersion: _v, ...rest } = cache.value;
            cache.value = rest;
          }
        }
        const timeoutMs = Math.max(1, Math.min(options.loginTimeoutMs ?? 8 * 60000, 15 * 60000));
        const expiresAt = Math.min(Date.now() + timeoutMs, Date.parse(request.expiresAt) || Infinity);
        const timeout = AbortSignal.timeout(Math.max(1, expiresAt - Date.now()));
        const signal = AbortSignal.any([operation.abort.signal, timeout]);
        const credentials = await authorizeGitHubDevice({
          clientId,
          fetchImpl: options.deviceFetch, wait: options.deviceWait, signal, expiresAt,
          onCode: (code) => { delivery = report(operation, 'awaiting_device_login', code); },
        }).catch((error) => {
          if (timeout.aborted || Date.now() >= expiresAt) throw Object.assign(new Error('GitHub login expired.'), { code: 'timeout' });
          throw error;
        });
        operation.abort.signal.throwIfAborted();
        if (timeout.aborted) throw Object.assign(new Error('GitHub login expired.'), { code: 'timeout' });
        if (!safeLogin(credentials.login) || (expectedLogin && credentials.login.toLowerCase() !== expectedLogin)) {
          throw new Error('Unexpected GitHub login.');
        }
        await withOAuthProfileLock(disk, profile.configDir, signal, async () => {
          checkWritableProfile(profile, options);
          signal.throwIfAborted();
          writeOAuthProfile(disk, profile.configDir, credentials);
          await events?.record('login_succeeded', { ...tokenMetadata(disk, profile, readOAuthProfile(disk, profile.configDir, safeLogin).state, options),
            status: 'authenticated', oauthClientId: clientId, httpStatus: credentials.httpStatus, durationMs: Date.now() - loginStarted }, true);
          loginStarted = undefined;
        });
      } else if (action === 'logout') {
        // gh logout can delete a shared OS-keyring credential. Remove only this profile's file.
        const began = Date.now();
        if (disk.existsSync(profile.configDir)) await withOAuthProfileLock(disk, profile.configDir, operation.abort.signal, async () => {
          checkWritableProfile(profile, options);
          const previousToken = tokenMetadata(disk, profile, null, options);
          removeProfileFile(disk, profile.configDir, OAUTH_FILE);
          removeProfileFile(disk, profile.configDir, HOSTS_FILE);
          await events?.record('logout', { ...previousToken, status: 'auth_required', durationMs: Date.now() - began }, true);
        });
      }
      if (operation.cancelled || disposed) { await report(operation, 'cancelled'); return; }
      const probeIds = action === 'refresh' && cache.value?.cliUpgradeRequired && request.profileId !== 'default'
        ? ['default', request.profileId] : [request.profileId];
      snapshot ??= await probe({ profileIds: probeIds, explicitOnly: true, force: true, operation, cache: {} });
      const summary = snapshot.profiles.find((item) => item.profileId === request.profileId);
      await delivery;
      if (operation.cancelled || disposed) { await report(operation, 'cancelled'); return; }
      const previous = cache.value;
      const profiles = [...(previous?.profiles || []).filter((item) => item.profileId !== request.profileId), summary];
      const defaultErrored = probeIds.includes('default')
        && snapshot.profiles.some((item) => item.profileId === 'default' && item.status === 'error');
      const keepPreviousUpgrade = Boolean(previous?.cliUpgradeRequired)
        && (action === 'logout' || summary?.status === 'error' || (summary?.status !== 'authenticated' && defaultErrored));
      const upgradeState = snapshot.cliUpgradeRequired
        ? { cliUpgradeRequired: true, ...(snapshot.cliVersion ? { cliVersion: snapshot.cliVersion } : previous?.cliVersion ? { cliVersion: previous.cliVersion } : {}) }
        : keepPreviousUpgrade
          ? { cliUpgradeRequired: true, ...(previous.cliVersion ? { cliVersion: previous.cliVersion } : {}) }
          : {};
      const keepPreviousTimedOut = Boolean(previous?.probeTimedOut)
        && (action === 'logout' || (summary?.status !== 'authenticated'
          && (profiles.some((item) => item.status === 'error') || !previous.cliAvailable)));
      cache.value = {
        cliAvailable: previous?.cliAvailable || snapshot.cliAvailable,
        ...upgradeState,
        ...(snapshot.probeTimedOut || keepPreviousTimedOut ? { probeTimedOut: true } : {}),
        checkedAt: snapshot.checkedAt,
        profiles,
      };
      cache.at = previous ? Date.now() : 0;
      try {
        const trackedIds = new Set(['default', ...(options.profileIds || []), ...listGitHubProfileIds(options)]);
        cache.fileSignature = profileFilesSignature(trackedIds, options);
      } catch {}
      observedSnapshot = cache.value;
      options.onProfileChanged?.();
      await report(operation, !snapshot.cliAvailable ? 'cli_unavailable'
        : snapshot.cliUpgradeRequired && action !== 'logout' ? 'cli_upgrade_required'
        : snapshot.probeTimedOut && action !== 'logout' && summary?.status !== 'authenticated' ? 'timeout'
        : action === 'refresh' && defaultErrored && summary?.status !== 'authenticated' ? 'login_failed'
        : summary?.status === 'auth_required' && action !== 'login' ? 'succeeded'
        : summary?.status === 'error' ? 'login_failed'
        : action === 'login' && summary?.status !== 'authenticated' ? 'auth_required' : 'succeeded', { profile: summary });
    } catch (error) {
      if (error.terminationUnconfirmed) unsafeDirs.add(operation.configDir);
      await delivery;
      const status = operation.cancelled || disposed ? 'cancelled'
        : error.code === 'GITHUB_TIMEOUT' ? 'timeout'
        : ['timeout', 'cancelled', 'device_login_unconfigured', 'cli_upgrade_required'].includes(error.code) ? error.code : 'login_failed';
      if (loginStarted !== undefined) {
        const reason = status === 'timeout' ? 'github_etimedout' : status;
        await events?.record('login_failed', { login: expectedLogin, status: 'error', reason, httpStatus: error.httpStatus,
          durationMs: Date.now() - loginStarted });
        recheckDiagnostics = !disposed;
      }
      await report(operation, status);
    } finally {
      if (!unsafeDirs.has(operation.configDir)) active.delete(operation.operationId);
      flushWatchProbe();
      if (recheckDiagnostics && !unsafeDirs.has(operation.configDir)) {
        void refreshSnapshot({ force: true });
      }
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
        if (operation.cancelled) return true;
        operation.cancelled = true;
        operation.abort.abort();
        for (const proc of operation.processes) proc.cancel();
        return true;
      }
      if (seen.has(operationId)) return false;
      for (const [id, at] of cancellations) if (at < Date.now()) cancellations.delete(id);
      if (cancellations.has(operationId)) return true;
      if (cancellations.size >= 256) throw new Error('GitHub cancellation capacity exceeded.');
      cancellations.set(operationId, Date.now() + 10 * 60000);
      return true;
    },
    probe(settings) {
      if (disposed || active.size) return Promise.resolve(cache.value || { cliAvailable: false, checkedAt: '', profiles: [] });
      return probe(settings);
    },
    async probeSibling({ profileId, expiresAt }) {
      if (disposed || !validateGitHubProfileId(profileId) || profileId === 'default'
        || !(Date.parse(expiresAt) > Date.now()) || active.size) return;
      const previous = cache.value, scopedCache = {};
      const snapshot = await probeGitHubAuth({ ...options, profileIds: [profileId], explicitOnly: true, readOnly: true,
        force: true, cache: scopedCache, launch, signal: lifetime.signal });
      if (disposed || active.size || cache.pending || cache.value !== previous
        || scopedCache.fileSignature !== profileFilesSignature([profileId], options)) return;
      const profiles = [...(previous?.profiles || []).filter((item) => item.profileId !== profileId), ...snapshot.profiles];
      cache.value = observedSnapshot = { ...previous, ...snapshot, cliAvailable: previous?.cliAvailable || snapshot.cliAvailable, profiles };
      cache.at ||= Date.now();
      options.onProfileChanged?.();
    },
    getCached() {
      let filesChanged = false;
      if (cache.at && cache.fileSignature !== undefined) {
        try {
          const trackedIds = new Set(['default', ...(options.profileIds || []), ...listGitHubProfileIds(options)]);
          filesChanged = profileFilesSignature(trackedIds, options) !== cache.fileSignature;
        } catch {}
      }
      if (!disposed && !active.size && !scheduled && !cache.pending && !watchDirty
        && (filesChanged || !cache.at || Date.now() - cache.at >= authSnapshotTtl(cache.value, options.ttlMs))) {
        scheduled = setImmediate(() => {
          scheduled = undefined;
          if (disposed || active.size || cache.pending || watchDirty) return;
          profileWatch.sync();
          void refreshSnapshot(filesChanged ? { force: true, watchUpdate: true } : {});
        }).unref();
      }
      return { ...(cache.value || { cliAvailable: false, checkedAt: '', profiles: [] }), deviceLoginConfigured, supportsRemoteClientId: true,
        ...(deviceLoginConfigured && !looksLikeGitHubSecret(localClientId) ? { deviceLoginClientId: localClientId.trim() } : {}) };
    },
    dispose() {
      disposed = true;
      lifetime.abort();
      clearImmediate(scheduled);
      clearTimeout(watchTimer);
      profileWatch.close();
      for (const operation of active.values()) {
        operation.cancelled = true;
        operation.abort.abort();
      }
      for (const proc of processes) proc.cancel();
    },
  };
}
