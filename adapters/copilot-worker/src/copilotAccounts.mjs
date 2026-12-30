import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LOGIN_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,62}[a-zA-Z0-9])?$/;
const DEFAULT_HOST = 'https://github.com';

const SHARED_COPILOT_DIRS = ['session-state', 'skills', 'mcp-oauth-config'];
const SHARED_COPILOT_FILES = ['settings.json', 'mcp-config.json'];

function stripJsonComments(raw) {
  const s = String(raw || '').replace(/^\uFEFF/, '');
  let out = '';
  let inStr = false;
  let escape = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === '/' && s[i + 1] === '/') {
      while (i < s.length && s[i] !== '\n') i += 1;
      if (i < s.length) out += '\n';
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

export function sanitizeCopilotAccountLogin(raw) {
  const s = String(raw || '').trim().replace(/^@/, '');
  return LOGIN_RE.test(s) ? s : '';
}

function normalizeHostUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return DEFAULT_HOST;
  try {
    const u = new URL(s.includes('://') ? s : `https://${s}`);
    if (u.protocol !== 'https:') return DEFAULT_HOST;
    return `${u.protocol}//${u.hostname.toLowerCase()}`;
  } catch {
    return DEFAULT_HOST;
  }
}

const TRANSIENT_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function readRawCopilotConfig(baseDir, fsImpl = fs) {
  const configPath = path.join(baseDir, 'config.json');
  try {
    const raw = fsImpl.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(stripJsonComments(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isolatedConfigMatchesTarget(parsed, target) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const rawLast = parsed.lastLoggedInUser ?? parsed.last_logged_in_user ?? null;
  const login = sanitizeCopilotAccountLogin(typeof rawLast === 'string' ? rawLast : rawLast?.login);
  const host = normalizeHostUrl(typeof rawLast === 'object' ? rawLast?.host : '');
  if (!login || login.toLowerCase() !== target.login.toLowerCase() || host !== target.host) return false;
  if (parsed.lastLoggedInUser && parsed.last_logged_in_user) {
    const alt = parsed.last_logged_in_user;
    const altLogin = sanitizeCopilotAccountLogin(typeof alt === 'string' ? alt : alt?.login);
    const altHost = normalizeHostUrl(typeof alt === 'object' ? alt?.host : '');
    if (!altLogin || altLogin.toLowerCase() !== target.login.toLowerCase() || altHost !== target.host) return false;
  }
  const rawList = Array.isArray(parsed.loggedInUsers)
    ? parsed.loggedInUsers
    : (Array.isArray(parsed.logged_in_users) ? parsed.logged_in_users : []);
  return rawList.some((item) => {
    if (!item || typeof item !== 'object') return false;
    const itemLogin = sanitizeCopilotAccountLogin(item.login);
    return Boolean(itemLogin)
      && itemLogin.toLowerCase() === target.login.toLowerCase()
      && normalizeHostUrl(item.host) === target.host;
  });
}

function writeConfigAtomically(cfgPath, nextJson, { fsImpl = fs, verifyExisting } = {}) {
  const uniqueSuffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = `${cfgPath}.${uniqueSuffix}.tmp`;
  let renamed = false;
  try {
    fsImpl.writeFileSync(tmpPath, nextJson, 'utf8');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fsImpl.renameSync(tmpPath, cfgPath);
        renamed = true;
        return;
      } catch (err) {
        if (!TRANSIENT_LOCK_CODES.has(err?.code)) throw err;
        if (typeof verifyExisting === 'function' && verifyExisting()) return;
        if (attempt === 2) throw err;
      }
    }
  } finally {
    if (!renamed) {
      try { fsImpl.unlinkSync(tmpPath); } catch {}
    }
  }
}

/**
 * Read non-secret Copilot CLI account metadata from `~/.copilot/config.json`.
 * Never reads or returns OAuth tokens (those remain in the OS credential store).
 */
export function readCopilotAccountsSnapshot({ configDir = '', homeDir = os.homedir(), fsImpl = fs } = {}) {
  const baseDir = configDir ? path.resolve(String(configDir)) : path.join(homeDir, '.copilot');
  const parsed = readRawCopilotConfig(baseDir, fsImpl);
  if (!parsed) {
    return { activeAccount: '', accounts: [] };
  }
  const rawLast = parsed.lastLoggedInUser || parsed.last_logged_in_user || null;
  const activeLogin = sanitizeCopilotAccountLogin(
    typeof rawLast === 'string' ? rawLast : rawLast?.login,
  );
  const activeHost = normalizeHostUrl(typeof rawLast === 'object' ? rawLast?.host : '');

  const rawList = Array.isArray(parsed.loggedInUsers)
    ? parsed.loggedInUsers
    : (Array.isArray(parsed.logged_in_users) ? parsed.logged_in_users : []);

  const seen = new Map();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const login = sanitizeCopilotAccountLogin(item.login);
    if (!login) continue;
    const host = normalizeHostUrl(item.host);
    const key = login.toLowerCase();
    if (!seen.has(key)) seen.set(key, { login, host });
  }
  if (activeLogin && !seen.has(activeLogin.toLowerCase())) {
    seen.set(activeLogin.toLowerCase(), { login: activeLogin, host: activeHost });
  }
  return {
    activeAccount: activeLogin,
    accounts: [...seen.values()].slice(0, 12),
  };
}

function ensureLink(linkPath, targetPath, isDir, fsImpl = fs) {
  try {
    if (!fsImpl.existsSync(targetPath)) return;
    try {
      const st = fsImpl.lstatSync(linkPath);
      if (st.isSymbolicLink()) return;
      return;
    } catch {
      // link does not exist yet
    }
    const type = isDir ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file';
    fsImpl.symlinkSync(targetPath, linkPath, type);
  } catch {
    // Non-fatal fallback: Copilot runtime can still operate with profileDir's own files
  }
}

/**
 * Resolve the effective Copilot account and COPILOT_HOME directory for a turn or quota check.
 * When `requestedAccount` differs from the host's default `lastLoggedInUser`, prepares an
 * isolated profile dir whose `config.json` selects that account while sharing session-state,
 * skills, and MCP settings with the main Copilot home — enabling concurrent multi-account turns.
 */
export function resolveCopilotAccountContext({
  requestedAccount = '',
  configDir = '',
  homeDir = os.homedir(),
  profileRoot = '',
  fsImpl = fs,
} = {}) {
  const baseDir = configDir ? path.resolve(String(configDir)) : path.join(homeDir, '.copilot');
  const snapshot = readCopilotAccountsSnapshot({ configDir: baseDir, homeDir, fsImpl });
  const wanted = sanitizeCopilotAccountLogin(requestedAccount);

  if (!wanted || !snapshot.accounts.length) {
    return {
      account: snapshot.activeAccount,
      configDir: configDir ? baseDir : '',
      isolated: false,
    };
  }

  const target = snapshot.accounts.find((a) => a.login.toLowerCase() === wanted.toLowerCase());
  if (!target) {
    return {
      account: snapshot.activeAccount,
      configDir: configDir ? baseDir : '',
      isolated: false,
    };
  }

  if (snapshot.activeAccount && target.login.toLowerCase() === snapshot.activeAccount.toLowerCase()) {
    return {
      account: target.login,
      configDir: configDir ? baseDir : '',
      isolated: false,
    };
  }

  const root = profileRoot
    ? path.resolve(String(profileRoot))
    : path.join(homeDir, '.web-agent-hub', 'copilot-accounts');
  const safeFolder = target.login.toLowerCase().replace(/[^a-z0-9._-]/g, '_');
  const profileDir = path.resolve(root, safeFolder);
  const rel = path.relative(root, profileDir);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing unsafe Copilot account profile path for ${target.login}`);
  }
  fsImpl.mkdirSync(profileDir, { recursive: true });

  for (const dirName of SHARED_COPILOT_DIRS) {
    ensureLink(path.join(profileDir, dirName), path.join(baseDir, dirName), true, fsImpl);
  }
  for (const fileName of SHARED_COPILOT_FILES) {
    ensureLink(path.join(profileDir, fileName), path.join(baseDir, fileName), false, fsImpl);
  }

  const existingParsed = readRawCopilotConfig(profileDir, fsImpl);
  if (!isolatedConfigMatchesTarget(existingParsed, target)) {
    const baseParsed = readRawCopilotConfig(baseDir, fsImpl) || {};
    const { last_logged_in_user: _dropSnakeLast, ...baseRest } = baseParsed;
    const existingUsers = Array.isArray(baseRest.loggedInUsers)
      ? baseRest.loggedInUsers
      : (Array.isArray(baseRest.logged_in_users) ? baseRest.logged_in_users : []);
    const hasTargetInUsers = existingUsers.some((item) => item && typeof item === 'object'
      && sanitizeCopilotAccountLogin(item.login).toLowerCase() === target.login.toLowerCase()
      && normalizeHostUrl(item.host) === target.host);
    const overrideCfg = {
      ...baseRest,
      lastLoggedInUser: { host: target.host, login: target.login },
      ...(hasTargetInUsers ? {} : { loggedInUsers: [...existingUsers, { host: target.host, login: target.login }] }),
    };
    const cfgPath = path.join(profileDir, 'config.json');
    const nextJson = JSON.stringify(overrideCfg, null, 2);
    writeConfigAtomically(cfgPath, nextJson, {
      fsImpl,
      verifyExisting: () => isolatedConfigMatchesTarget(readRawCopilotConfig(profileDir, fsImpl), target),
    });
  }

  return {
    account: target.login,
    configDir: profileDir,
    isolated: true,
  };
}
