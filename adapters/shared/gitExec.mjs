import fs from 'node:fs';
import path from 'node:path';

const executableCache = new Map();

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

export function resolveGhExecutable({ env = process.env, platform = process.platform, fsImpl = fs } = {}) {
  const win = platform === 'win32';
  const paths = win ? path.win32 : path;
  const fallback = { command: win ? 'gh.exe' : 'gh', prefix: [] };
  const value = (name) => String(env[Object.keys(env || {}).find((key) => key.toLowerCase() === name.toLowerCase())] || '');
  const usable = (file) => {
    try {
      if (!fsImpl.statSync(file).isFile()) return false;
      fsImpl.accessSync(file, win ? fs.constants.F_OK : fs.constants.X_OK);
      return true;
    } catch { return false; }
  };
  const dirs = value('PATH').split(win ? ';' : ':').filter(Boolean).map((dir) => dir.replace(/^"|"$/g, ''));
  if (win) {
    const localAppData = value('LOCALAPPDATA') || (value('USERPROFILE') ? paths.join(value('USERPROFILE'), 'AppData', 'Local') : '');
    const userProfile = value('USERPROFILE');
    for (const root of [value('ProgramFiles'), value('ProgramFiles(x86)')].filter(Boolean)) {
      dirs.push(paths.join(root, 'GitHub CLI'));
    }
    if (localAppData) {
      dirs.push(paths.join(localAppData, 'Programs', 'GitHub CLI'));
      dirs.push(paths.join(localAppData, 'Microsoft', 'WinGet', 'Links'));
      try {
        const bundledDirs = fsImpl.readdirSync(localAppData, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && /^copilot-desktop-gh-/i.test(entry.name))
          .map((entry) => entry.name)
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        for (const name of bundledDirs) dirs.push(paths.join(localAppData, name));
      } catch {}
    }
    if (userProfile) {
      dirs.push(paths.join(userProfile, 'scoop', 'shims'));
    }
  } else {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
  }
  const seen = new Set();
  for (const dir of dirs) {
    const key = win ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const name of win ? ['gh.exe', 'gh'] : ['gh']) {
      const file = paths.resolve(dir, name);
      if (usable(file)) return { command: file, prefix: [] };
    }
  }
  return fallback;
}
