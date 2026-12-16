import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const executableCache = new Map();
const envValue = (env, name) => String(env[Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase())] || '');
const windowsAbsolute = (dir) => /^[a-z]:[\\/]/i.test(dir);
let registryCache;

export function boundedProbeTimeoutMs(value, fallback, max) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? Math.min(max, Math.max(1, Math.trunc(ms))) : fallback;
}

export function isProbeTimeout(error) {
  return error?.code === 'ETIMEDOUT' || Boolean(error?.killed || error?.signal);
}

export function readWindowsPath(env, {
  platform = process.platform,
  execFileSyncImpl = execFileSync,
  logger = console,
  onPathProbeTimeout,
} = {}) {
  const root = envValue(env, 'SystemRoot');
  if (platform !== 'win32' || !windowsAbsolute(root)) return [];
  if (registryCache?.env === env && registryCache.exec === execFileSyncImpl
    && Date.now() - registryCache.at < 60000) return registryCache.dirs;
  const dirs = [];
  const timeoutMs = boundedProbeTimeoutMs(envValue(env, 'WEB_AGENT_HUB_WINDOWS_PATH_PROBE_TIMEOUT_MS'), 2000, 5000);
  let timedOut = false;
  const reg = path.win32.join(root, 'System32', 'reg.exe');
  for (const key of ['HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', 'HKCU\\Environment']) {
    try {
      const output = execFileSyncImpl(reg, ['query', key, '/v', 'Path'], {
        encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 65536, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const row = /^\s*Path[ \t]+(REG_(?:EXPAND_)?SZ)[ \t]+([^\r\n]*)/im.exec(output);
      if (!row) continue;
      const expand = (value) => row[1] === 'REG_EXPAND_SZ' ? value.replace(/%([^%]+)%/g, (match, name) =>
        name.toLowerCase() === 'path' ? match : envValue(env, name) || match) : value;
      dirs.push(...row[2].split(';').map(expand).filter((dir) => !dir.includes('%')));
    } catch (error) {
      if (isProbeTimeout(error)) {
        timedOut = true;
      } else if (error.status !== 1 && !['ENOENT', 'EACCES', 'EPERM', 'ENOBUFS'].includes(error.code)) {
        throw error;
      }
    }
  }
  if (timedOut) {
    const diagnostic = { probe: 'windows-path', code: 'ETIMEDOUT', timeoutMs };
    logger.warn('[web-agent-hub] Windows PATH registry probe timed out', diagnostic);
    onPathProbeTimeout?.(diagnostic);
  } else {
    registryCache = { env, exec: execFileSyncImpl, at: Date.now(), dirs };
  }
  return dirs;
}

function* findExecutables(names, dirs, { platform = process.platform, fsImpl = fs } = {}) {
  const win = platform === 'win32';
  const paths = win ? path.win32 : path;
  const found = new Set();
  for (const raw of dirs) {
    const dir = raw.trim().replace(/^"|"$/g, '');
    if (win ? !windowsAbsolute(dir) : !paths.isAbsolute(dir)) continue;
    for (const name of names) {
      const file = paths.join(dir, name);
      try {
        if (!fsImpl.statSync(file).isFile()) continue;
        fsImpl.accessSync(file, win ? fs.constants.F_OK : fs.constants.X_OK);
        const key = win ? file.toLowerCase() : file;
        if (found.has(key)) continue;
        found.add(key);
        yield file;
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
      }
    }
  }
}

export function resolveGitExecutable({
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
} = {}) {
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path;
  const envValue = (name) => {
    const key = Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase());
    return key ? String(env[key] || '') : '';
  };
  const searchPath = envValue('PATH') || (windows ? '' : '/usr/bin:/bin');
  const explicit = envValue('WEB_AGENT_HUB_GIT_BIN').trim();
  const local = envValue('LOCALAPPDATA');
  const programFiles = envValue('ProgramFiles');
  const programFilesX86 = envValue('ProgramFiles(x86)');
  const cacheKey = JSON.stringify([platform, process.cwd(), explicit, searchPath, local, programFiles, programFilesX86]);
  const usable = (file) => {
    try {
      if (!fsImpl.statSync(file).isFile()) return false;
      fsImpl.accessSync(file, windows ? fs.constants.F_OK : fs.constants.X_OK);
      return true;
    } catch (err) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(err.code)) return false;
      throw err;
    }
  };
  const cached = fsImpl === fs ? executableCache.get(cacheKey) : '';
  if (cached && usable(cached)) return cached;

  const candidates = explicit ? [paths.resolve(explicit)] : [];
  for (const dir of searchPath.split(windows ? ';' : path.delimiter).filter(Boolean)) {
    candidates.push(paths.resolve(dir.replace(/^"|"$/g, ''), windows ? 'git.exe' : 'git'));
  }
  let executable = candidates.find(usable);
  if (!executable && windows) {
    if (local) {
      let entries = [];
      try {
        entries = fsImpl.readdirSync(local).filter((name) => name.startsWith('github-copilot-git-'));
      } catch (err) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(err.code)) throw err;
      }
      const bundled = entries.map((name) => ({
        name,
        file: paths.join(local, name, 'cmd', 'git.exe'),
      })).filter(({ file }) => usable(file));
      bundled.sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true })
        || fsImpl.statSync(b.file).mtimeMs - fsImpl.statSync(a.file).mtimeMs);
      candidates.push(...bundled.map(({ file }) => file));
    }
    if (programFiles) candidates.push(paths.join(programFiles, 'Git', 'cmd', 'git.exe'));
    if (programFilesX86) candidates.push(paths.join(programFilesX86, 'Git', 'cmd', 'git.exe'));
    if (local) candidates.push(paths.join(local, 'Programs', 'Git', 'cmd', 'git.exe'));
  }
  executable ||= candidates.find(usable);
  if (!executable) {
    const err = new Error('Git executable not found; install Git or set WEB_AGENT_HUB_GIT_BIN to an executable file.');
    err.code = 'ENOENT';
    throw err;
  }
  if (fsImpl === fs) {
    if (executableCache.size >= 8) executableCache.delete(executableCache.keys().next().value);
    executableCache.set(cacheKey, executable);
  }
  return executable;
}

function versionedWindowsDirs(root, pattern, fsImpl) {
  if (!windowsAbsolute(root)) return [];
  try {
    return fsImpl.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && pattern.test(entry.name))
      .map((entry) => entry.name).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map((name) => path.win32.join(root, name));
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    return [];
  }
}

function windowsRoots(env) {
  const home = envValue(env, 'USERPROFILE');
  const local = envValue(env, 'LOCALAPPDATA') || (home ? path.win32.join(home, 'AppData', 'Local') : '');
  const programs = [envValue(env, 'ProgramFiles'), envValue(env, 'ProgramFiles(x86)')].filter(windowsAbsolute);
  return { home, local, programs };
}

export function resolveGhExecutable({ env = process.env, platform = process.platform, fsImpl = fs, onPathProbeTimeout } = {}) {
  const win = platform === 'win32';
  const options = { platform, fsImpl };
  const names = win ? ['gh.exe', 'gh'] : ['gh'];
  const inPath = findExecutables(names, envValue(env, 'PATH').split(win ? ';' : ':'), options).next().value;
  if (inPath) return { command: inPath, prefix: [] };
  const dirs = [];
  if (win) {
    const join = path.win32.join;
    const { home, local, programs } = windowsRoots(env);
    dirs.push(...programs.map((root) => join(root, 'GitHub CLI')));
    if (windowsAbsolute(local)) {
      dirs.push(join(local, 'Programs', 'GitHub CLI'), join(local, 'Microsoft', 'WinGet', 'Links'),
        ...versionedWindowsDirs(local, /^copilot-desktop-gh-[a-z0-9._-]+$/i, fsImpl));
    }
    if (windowsAbsolute(home)) dirs.push(join(home, '.web-agent-hub', 'bin'), join(home, 'scoop', 'shims'));
  } else {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
  }
  const standard = findExecutables(names, dirs, options).next().value;
  const livePath = win && !standard && fsImpl === fs
    ? findExecutables(names, readWindowsPath(env, { platform, onPathProbeTimeout }), options).next().value : '';
  return { command: standard || livePath || names[0], prefix: [] };
}

export function* findWindowsPythonExecutables({ env = process.env, fsImpl = fs, onPathProbeTimeout } = {}) {
  const options = { platform: 'win32', fsImpl };
  const join = path.win32.join;
  const { local, programs } = windowsRoots(env);
  const search = envValue(env, 'PATH').split(';');
  yield* findExecutables(['python.exe', 'python3.exe', 'py.exe'], search, options);
  const dirs = programs.flatMap((root) => versionedWindowsDirs(root, /^Python3[0-9]{1,3}$/i, fsImpl));
  if (windowsAbsolute(local)) {
    dirs.push(...versionedWindowsDirs(join(local, 'Programs', 'Python'), /^Python3[0-9]{1,3}$/i, fsImpl),
      join(local, 'Programs', 'Python', 'Launcher'), join(local, 'Microsoft', 'WinGet', 'Links'));
  }
  const windows = envValue(env, 'SystemRoot');
  if (windowsAbsolute(windows)) dirs.push(windows);
  const seen = new Set(search.map((dir) => dir.trim().replace(/^"|"$/g, '').toLowerCase()));
  const remaining = (candidates) => candidates.filter((dir) => {
    const key = dir.trim().replace(/^"|"$/g, '').toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  yield* findExecutables(['python.exe', 'python3.exe', 'py.exe'], remaining(dirs), options);
  if (fsImpl === fs) {
    const livePath = readWindowsPath(env, { onPathProbeTimeout });
    yield* findExecutables(['python.exe', 'python3.exe', 'py.exe'], remaining(livePath), options);
  }
}

/**
 * Returns a cloned child environment that prevents Git for Windows from
 * launching the system browser (HTML help) when a headless agent runs
 * `git <subcommand> --help` or `git help <subcommand>`.
 *
 * Uses Git's native `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` /
 * `GIT_CONFIG_VALUE_<n>` mechanism (command-line precedence) without mutating
 * the parent process environment or global `.gitconfig`.
 */
export function headlessGitEnvironment(baseEnv = process.env, { platform = process.platform } = {}) {
  const env = baseEnv && typeof baseEnv === 'object' ? { ...baseEnv } : {};
  if (platform !== 'win32') return env;

  const findKey = (target) => Object.keys(env).find((key) => key.toLowerCase() === target.toLowerCase());
  const countKey = findKey('GIT_CONFIG_COUNT');
  const rawCount = countKey ? Number(env[countKey]) : 0;
  const count = Number.isInteger(rawCount) && rawCount > 0 ? rawCount : 0;

  for (let i = 0; i < count; i += 1) {
    const keyName = findKey(`GIT_CONFIG_KEY_${i}`);
    if (keyName && String(env[keyName] || '').trim().toLowerCase() === 'help.format') {
      return env;
    }
  }

  if (countKey && countKey !== 'GIT_CONFIG_COUNT') {
    delete env[countKey];
  }
  env[`GIT_CONFIG_KEY_${count}`] = 'help.format';
  env[`GIT_CONFIG_VALUE_${count}`] = 'man';
  env.GIT_CONFIG_COUNT = String(count + 1);
  return env;
}
