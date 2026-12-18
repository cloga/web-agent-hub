import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { isGitHubDeviceLoginConfigured } from './githubDeviceFlow.mjs';
import { parseGitHubHosts } from './githubHosts.mjs';

export const HOSTS_FILE = 'hosts.yml';
export const OAUTH_FILE = 'oauth-state.json';
const LOCK_DIR = 'oauth-refresh.lock';
const OWNER_FILE = /^[a-f0-9-]{36}\.lock$/;
const LOCK_WAIT_MS = 18000;
const SHA256 = /^[a-f0-9]{64}$/;
const digest = (data) => createHash('sha256').update(data).digest('hex');
const isDigest = (value) => typeof value === 'string' && SHA256.test(value);
const tokenDigest = ({ login, token }) => digest(`${login.toLowerCase()}\0${token}`);
const iso = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString() : null;
const unsafeFile = () => new Error('Unsafe GitHub profile file.');

function ifPresent(call) {
  try { return call(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export function profileFileStat(disk, file) {
  const stat = ifPresent(() => disk.lstatSync(file));
  if (stat && (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1)) throw unsafeFile();
  return stat?.nlink ? stat : undefined;
}

export function readProfileFile(disk, file, maxBytes) {
  const before = profileFileStat(disk, file);
  if (!before) return;
  const fd = ifPresent(() => disk.openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)));
  if (fd === undefined) return;
  try {
    const stat = disk.fstatSync(fd);
    if (!stat.isFile() || stat.nlink > 1 || stat.dev !== before.dev) throw unsafeFile();
    if (stat.nlink === 0) return;
    // An atomic replacement can happen between lstat and open; verify the descriptor is still in the profile.
    if (stat.ino !== before.ino && stat.ino !== profileFileStat(disk, file)?.ino) throw unsafeFile();
    if (maxBytes === undefined) return disk.readFileSync(fd);
    if (stat.size > maxBytes) throw new Error('GitHub profile file exceeds its size limit.');
    const data = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < data.length) {
      const read = disk.readSync(fd, data, length, data.length - length, null);
      if (!read) break;
      length += read;
    }
    if (length > maxBytes) throw new Error('GitHub profile file exceeds its size limit.');
    return data.subarray(0, length);
  } finally { disk.closeSync(fd); }
}

export function profileFileIdentity(stat) {
  return stat ? `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}` : 'missing';
}

function hostsDocument(login, token) {
  // JSON is accepted by gh's YAML reader; both entries keep account lookup file-backed.
  return JSON.stringify({
    'github.com': { user: login, oauth_token: token, git_protocol: 'https', users: { [login]: { oauth_token: token } } },
  });
}

export function matchesOAuthCredential(state, credential) {
  if (state?.login.toLowerCase() !== credential.login.toLowerCase()) return false;
  // A legacy state can be reattached only if we can reproduce its original managed hosts document.
  return state.tokenDigest ? state.tokenDigest === tokenDigest(credential)
    : state.hostsDigest === digest(hostsDocument(state.login, credential.token));
}

export function readOAuthProfile(disk, dir, safeLogin) {
  const hosts = profileFileStat(disk, path.join(dir, HOSTS_FILE));
  const stateData = readProfileFile(disk, path.join(dir, OAUTH_FILE));
  const profile = { signedIn: (hosts?.size || 0) > 0, hostsVersion: profileFileIdentity(hosts) };
  if (!stateData) return profile;
  let state;
  try { state = JSON.parse(stateData); } catch { throw new Error('Invalid GitHub OAuth profile state.'); }
  if (!safeLogin(state?.login) || !isGitHubDeviceLoginConfigured(state.clientId)
    || !isDigest(state.hostsDigest)
    || [state.previousHostsDigest, state.tokenDigest, state.previousTokenDigest].some((value) => value != null && !isDigest(value))
    || (state.refreshToken != null && (typeof state.refreshToken !== 'string'
      || !/^[a-zA-Z0-9_]{20,255}$/.test(state.refreshToken)))) throw new Error('Invalid GitHub OAuth profile state.');
  const data = readProfileFile(disk, path.join(dir, HOSTS_FILE));
  const hostsDigest = data?.length ? digest(data) : null;
  if (hostsDigest === state.hostsDigest) return { ...profile, state, interrupted: false };
  if (hostsDigest && hostsDigest === state.previousHostsDigest) return { ...profile, state, interrupted: true };
  const credential = parseGitHubHosts(data);
  if (credential && matchesOAuthCredential(state, credential)) return { ...profile, state, interrupted: false };
  if (credential && tokenDigest(credential) === state.previousTokenDigest) return { ...profile, state, interrupted: true };
  return { ...profile, stateDetached: true };
}

export function canRefreshOAuthProfile(state, now = Date.now()) {
  return Boolean(state?.refreshToken && (!state.refreshTokenExpiresAt || Date.parse(state.refreshTokenExpiresAt) > now));
}

export function oauthProfileSummary(state) {
  if (!state) return {};
  const tokenExpiresAt = iso(state.accessTokenExpiresAt);
  const lastRefreshedAt = iso(state.refreshedAt);
  return {
    refreshable: canRefreshOAuthProfile(state),
    ...(tokenExpiresAt ? { tokenExpiresAt } : {}),
    ...(lastRefreshedAt ? { lastRefreshedAt } : {}),
  };
}

export function writeProfileFile(disk, dir, name, content) {
  const temp = path.join(dir, `.${name}-${randomUUID()}.tmp`);
  try {
    disk.writeFileSync(temp, content, { flag: 'wx', mode: 0o600, flush: true });
    profileFileStat(disk, path.join(dir, name));
    disk.renameSync(temp, path.join(dir, name));
  } finally { ifPresent(() => disk.unlinkSync(temp)); }
}

export function writeOAuthProfile(disk, dir, credentials, previous = null) {
  const { login, token, clientId, refreshToken, expiresIn, refreshTokenExpiresIn } = credentials;
  const hosts = hostsDocument(login, token);
  if (refreshToken || expiresIn) {
    const now = Date.now();
    const updateExpiry = (seconds) => Number.isFinite(seconds) ? iso(new Date(now + seconds * 1000).toJSON()) : null;
    const state = {
      login, clientId, refreshToken: refreshToken ?? null,
      accessTokenExpiresAt: updateExpiry(expiresIn),
      refreshTokenExpiresAt: updateExpiry(refreshTokenExpiresIn)
        ?? (previous && previous.refreshToken === refreshToken ? previous.refreshTokenExpiresAt : null),
      refreshedAt: previous ? new Date(now).toISOString() : null,
      hostsDigest: digest(hosts),
      tokenDigest: tokenDigest({ login, token }),
    };
    const oldHosts = readProfileFile(disk, path.join(dir, HOSTS_FILE));
    state.previousHostsDigest = oldHosts?.length ? digest(oldHosts) : null;
    const oldCredential = parseGitHubHosts(oldHosts);
    state.previousTokenDigest = oldCredential ? tokenDigest(oldCredential) : null;
    // Save the rotated refresh token first so an interrupted hosts.yml write is recoverable.
    writeProfileFile(disk, dir, OAUTH_FILE, JSON.stringify(state));
  } else removeProfileFile(disk, dir, OAUTH_FILE);
  writeProfileFile(disk, dir, HOSTS_FILE, hosts);
}

export function invalidateOAuthProfile(disk, dir, state) {
  writeProfileFile(disk, dir, OAUTH_FILE, JSON.stringify({ ...state, refreshToken: null, refreshRejected: true }));
}

export function removeProfileFile(disk, dir, name) {
  const file = path.join(dir, name);
  if (profileFileStat(disk, file)) ifPresent(() => disk.unlinkSync(file));
}

export function profileLockOwner(disk, dir) {
  const lock = path.join(dir, LOCK_DIR);
  const stat = ifPresent(() => disk.lstatSync(lock));
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw unsafeFile();
  const entries = ifPresent(() => disk.readdirSync(lock));
  if (!entries?.length) return null;
  if (entries.length !== 1 || !OWNER_FILE.test(entries[0])) throw unsafeFile();
  const file = path.join(lock, entries[0]);
  if (!profileFileStat(disk, file)) return null;
  return file;
}

function pidIsAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

function rmdirIfEmpty(disk, lock) {
  try { disk.rmdirSync(lock); } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

export async function withOAuthProfileLock(disk, dir, signal, callback) {
  const lock = path.join(dir, LOCK_DIR);
  const deadline = Date.now() + LOCK_WAIT_MS;
  const staged = disk.mkdtempSync(path.join(dir, '.oauth-lock-'));
  const ownerName = `${randomUUID()}.lock`;
  const stagedOwner = path.join(staged, ownerName);
  try {
    disk.writeFileSync(stagedOwner, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), { flag: 'wx', mode: 0o600 });
    for (;;) {
      signal?.throwIfAborted();
      if (Date.now() >= deadline) throw Object.assign(new Error('GitHub OAuth profile lock is busy.'), { code: 'GITHUB_TIMEOUT' });
      const owner = profileLockOwner(disk, dir);
      if (owner) {
        const data = readProfileFile(disk, owner);
        if (!data) continue;
        let holder;
        try { holder = JSON.parse(data); } catch { throw unsafeFile(); }
        if (!Number.isSafeInteger(holder?.pid) || holder.pid <= 0 || !Number.isSafeInteger(holder.createdAt)) throw unsafeFile();
        if (!pidIsAlive(holder.pid)) {
          // A stale reaper can unlink only this generation's owner, never a successor's.
          ifPresent(() => disk.unlinkSync(owner));
          rmdirIfEmpty(disk, lock);
          continue;
        }
      } else {
        rmdirIfEmpty(disk, lock);
        let acquired = false;
        try {
          // Publish the exclusive owner file inside a non-empty directory in one atomic step.
          // Unlike unlinking a fixed stale file, racing reapers can't remove a newly acquired lock.
          disk.renameSync(staged, lock);
          acquired = true;
        } catch (error) {
          if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error;
        }
        if (acquired) {
          try { return await callback(); } finally {
            disk.unlinkSync(path.join(lock, ownerName));
            rmdirIfEmpty(disk, lock);
          }
        }
      }
      await sleep(50, undefined, { signal });
    }
  } finally {
    ifPresent(() => disk.unlinkSync(stagedOwner));
    ifPresent(() => disk.rmdirSync(staged));
  }
}
