import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveGhExecutable, resolveGitExecutable } from './gitExec.mjs';
import { githubChildEnvironment, resolveGitHubProfile, resolveGitHubProfileForRepo, sanitizeGitHubLogin } from './githubAuth.mjs';
import { parseSkillFrontmatter } from './skillMetadata.mjs';

const GITHUB_REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/;
const DEFAULT_SYNC_TTL_MS = 10 * 60 * 1000;
const DEFAULT_GIT_TIMEOUT_MS = 15000;
const MAX_SKILLS_PER_PACK = 20;
const MAX_APPENDIX_CHARS = 2800;
const execFileAsync = promisify(execFile);
const packSyncs = new Map();
const SYNC_ERRORS = Object.freeze({
  authentication_or_not_found: 'Repository is unavailable or access was denied. Check the active gh account or SSH repository access.',
  ref_not_found: 'The requested branch, tag, or commit was not found.',
  network: 'GitHub could not be reached. Check the network and retry.',
  timeout: 'The Git operation timed out. Retry when connectivity is restored.',
  ssh_host_key: 'SSH host verification failed. Verify the GitHub host key before retrying.',
  git_unavailable: 'Git is unavailable. Check the host Git installation.',
  local_io: 'The local capability cache could not be accessed.',
  sync_failed: 'The Git operation failed. Check host repository access and retry.',
});

function classifySyncError(err) {
  if (Object.hasOwn(SYNC_ERRORS, err?.code)) return err.code;
  const text = `${err?.stderr || ''} ${err?.message || ''}`;
  if (err?.killed || err?.code === 'ETIMEDOUT' || /timed? out/i.test(text)) return 'timeout';
  if (err?.code === 'ENOENT') return 'git_unavailable';
  if (['EACCES', 'EPERM', 'ENOSPC', 'EROFS'].includes(err?.code)) return 'local_io';
  if (/host key verification failed|host key has changed/i.test(text)) return 'ssh_host_key';
  if (/remote branch .+ not found|couldn't find remote ref|not our ref|unadvertised object/i.test(text)) return 'ref_not_found';
  if (/authentication failed|could not read (?:username|password)|terminal prompts disabled|repository not found|repository .+ not found|permission denied|access denied|(?:error|returned|HTTP)[^\r\n]*\b(?:401|403|404)\b/i.test(text)) return 'authentication_or_not_found';
  if (/could not resolve|couldn't resolve|unable to access|failed to connect|network is unreachable|connection (?:refused|reset)|HTTP[^\r\n]*\b5\d\d\b/i.test(text)) return 'network';
  return 'sync_failed';
}

export function formatCapabilityPackSyncError(err) {
  const code = classifySyncError(err);
  return `Capability pack sync failed [${code}]: ${SYNC_ERRORS[code]}`;
}

function noninteractiveGitEnv({ profileDir, https = false, ssh = false } = {}) {
  const env = {
    ...(profileDir ? githubChildEnvironment(profileDir) : process.env),
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
  };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'GIT_CONFIG_PARAMETERS') delete env[key];
  }
  const config = [['core.askPass', ''], ['credential.interactive', 'false']];
  if (https) config.push(['credential.helper', '']);
  if (profileDir) {
    const gh = resolveGhExecutable({ env }).command;
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') || 'PATH';
    if (path.isAbsolute(gh)) env[pathKey] = [path.dirname(gh), env[pathKey]].filter(Boolean).join(path.delimiter);
    config.push(['credential.helper', '!gh auth git-credential']);
  }
  appendGitConfig(env, config);
  if (ssh) {
    env.GIT_SSH_COMMAND = `${env.GIT_SSH_COMMAND || 'ssh'} -o BatchMode=yes -o StrictHostKeyChecking=yes`;
  }
  return env;
}

function appendGitConfig(env, entries) {
  let count = Number(env.GIT_CONFIG_COUNT || 0);
  for (const [key, value] of entries) {
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count++}`] = value;
  }
  env.GIT_CONFIG_COUNT = String(count);
}

async function withoutInheritedExtraHeaders({ cwd, timeoutMs, env }) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(resolveGitExecutable(), [
      'config', '--null', '--name-only', '--get-regexp', '^http\\.(.*\\.)?extraheader$',
    ], { cwd, timeout: timeoutMs, env, windowsHide: true }));
  } catch (error) {
    if (error.code !== 1 || error.stderr) throw error;
    return env;
  }
  const scoped = { ...env };
  const keys = new Set(stdout.split('\0').filter((key) => /^http\.(.*\.)?extraheader$/.test(key)));
  appendGitConfig(scoped, [...keys].map((key) => [key, '']));
  return scoped;
}

async function defaultExecGh(args, { cwd, timeoutMs, env }) {
  return execFileAsync(resolveGhExecutable({ env }).command, args, { cwd, timeout: timeoutMs, env, windowsHide: true });
}

export function sanitizePackId(raw, fallback = 'pack') {
  const clean = String(raw || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean.slice(0, 64) || fallback;
}

export function normalizePackRepo(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/^https?:\/\/(?:www\.)?github\.com\//i, '');
  s = s.replace(/^git@github\.com:/i, '');
  s = s.replace(/\.git$/i, '');
  s = s.replace(/^\/+|\/+$/g, '');
  if (!GITHUB_REPO_SLUG_RE.test(s) || s.includes('..')) return '';
  return s;
}

export function normalizePackRef(raw) {
  const s = String(raw || '').trim() || 'main';
  if (!SAFE_GIT_REF_RE.test(s) || s.includes('..') || s.endsWith('/') || s.endsWith('.lock')) {
    return '';
  }
  return s;
}

async function defaultExecGit(args, { cwd, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, env = noninteractiveGitEnv() } = {}) {
  try {
    const { stdout } = await execFileAsync(resolveGitExecutable(), args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    return stdout;
  } catch (err) {
    throw Object.assign(new Error(formatCapabilityPackSyncError(err)), { code: classifySyncError(err) });
  }
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export async function inspectCapabilityPackDir(packDir, { execGit = defaultExecGit } = {}) {
  if (!packDir || !fs.existsSync(packDir)) {
    return { commit: '', instructionFiles: [], skills: [] };
  }
  let commit = '';
  try {
    const rev = await execGit(['rev-parse', '--short', 'HEAD'], { cwd: packDir, timeoutMs: 3000 });
    commit = String(rev || '').trim().slice(0, 16);
  } catch {}

  const candidateInstructions = [
    '.copilot/copilot-instructions.md',
    'AGENTS.md',
    'CLAUDE.md',
  ];
  const instructionFiles = candidateInstructions.filter((rel) => {
    try {
      return fs.existsSync(path.join(packDir, ...rel.split('/')));
    } catch {
      return false;
    }
  });

  const skills = [];
  const skillsRoot = path.join(packDir, 'skills');
  try {
    if (fs.existsSync(skillsRoot) && fs.statSync(skillsRoot).isDirectory()) {
      const entries = fs.readdirSync(skillsRoot, { withFileTypes: true })
        .filter((e) => e && e.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const skillMd = path.join(skillsRoot, entry.name, 'SKILL.md');
        if (!fs.existsSync(skillMd)) continue;
        try {
          const head = fs.readFileSync(skillMd, 'utf8');
          const meta = parseSkillFrontmatter(head, entry.name);
          skills.push({
            name: meta.name.slice(0, 60),
            path: `skills/${entry.name}/SKILL.md`,
            description: meta.description.replace(/\s+/g, ' ').slice(0, 100),
          });
          if (skills.length >= MAX_SKILLS_PER_PACK) break;
        } catch {}
      }
    }
  } catch {}

  return { commit, instructionFiles, skills };
}

export async function syncSingleCapabilityPack(options) {
  const { workspaceDir, pack } = options;
  const repo = normalizePackRepo(pack && (pack.repo || pack.url));
  const key = path.resolve(workspaceDir, '.hub-capabilities', sanitizePackId(pack?.id || repo, 'pack'));
  const previous = packSyncs.get(key);
  const pending = (previous || Promise.resolve()).then(() => syncCapabilityPackWithLock(options));
  packSyncs.set(key, pending);
  try {
    return await pending;
  } finally {
    if (packSyncs.get(key) === pending) packSyncs.delete(key);
  }
}

async function syncCapabilityPackWithLock(options) {
  const { workspaceDir, pack, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, lockTimeoutMs = 6 * timeoutMs + 3000 } = options;
  const repo = normalizePackRepo(pack && (pack.repo || pack.url));
  const ref = normalizePackRef(pack && pack.ref);
  if (!repo || !ref) return syncSingleCapabilityPackUnlocked(options);
  const id = sanitizePackId(pack?.id || repo, 'pack');
  const baseDir = path.join(workspaceDir, '.hub-capabilities');
  await fs.promises.mkdir(baseDir, { recursive: true });
  const lockPath = path.join(baseDir, `${id}.hub-sync.lock`);
  const deadline = Date.now() + lockTimeoutMs;
  let lock;
  let transientLockErrors = 0;
  const maxTransientLockErrors = 10;
  while (!lock) {
    try {
      lock = await fs.promises.open(lockPath, 'wx');
    } catch (err) {
      // On Windows NTFS, opening a lock file concurrently with unlink() can fail
      // with EPERM/EACCES/EBUSY (STATUS_DELETE_PENDING) instead of EEXIST.
      const isTransientWinLockRace = (
        err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EBUSY'
      ) && transientLockErrors < maxTransientLockErrors;
      if (err?.code !== 'EEXIST' && !isTransientWinLockRace) throw err;
      if (isTransientWinLockRace) transientLockErrors += 1;
      if (Date.now() >= deadline) {
        return {
          id,
          name: String(pack?.name || repo.split('/').pop()).trim().slice(0, 60),
          repo,
          ref,
          status: 'degraded',
          staleCache: false,
          error: 'Capability pack cache is locked by another sync; no partial cache will be used.',
          relPath: '',
          commit: '',
          instructionFiles: [],
          skills: [],
        };
      }
      await new Promise((resolve) => setTimeout(resolve, isTransientWinLockRace ? 50 : 100));
    }
  }
  try {
    return await syncSingleCapabilityPackUnlocked(options);
  } finally {
    await lock.close().catch(() => {});
    await fs.promises.unlink(lockPath).catch((err) => {
      if (err?.code !== 'ENOENT') throw err;
    });
  }
}

async function syncSingleCapabilityPackUnlocked({
  workspaceDir,
  pack,
  ttlMs = DEFAULT_SYNC_TTL_MS,
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
  nowMs = Date.now(),
  execGit = defaultExecGit,
  execGh = defaultExecGh,
  homeDir,
  githubBindings,
}) {
  const repo = normalizePackRepo(pack && (pack.repo || pack.url));
  const ref = normalizePackRef(pack && pack.ref);
  if (!repo || !ref) {
    return {
      id: sanitizePackId(pack && pack.id, 'invalid'),
      name: String((pack && pack.name) || 'unknown'),
      repo: '',
      ref: '',
      status: 'degraded',
      staleCache: false,
      error: '能力包仓库或 ref 格式无效，已跳过同步',
      relPath: '',
      commit: '',
      instructionFiles: [],
      skills: [],
    };
  }
  const id = sanitizePackId((pack && pack.id) || repo, 'pack');
  const name = String((pack && pack.name) || repo.split('/').pop() || repo).trim().slice(0, 60);
  const relPath = `.hub-capabilities/${id}`;
  const baseDir = path.join(workspaceDir, '.hub-capabilities');
  const packDir = path.join(baseDir, id);
  const metaPath = path.join(baseDir, `${id}.hub-sync-meta.json`);
  fs.mkdirSync(baseDir, { recursive: true });

  const prevMeta = readJsonSafe(metaPath);
  const hasGitDir = fs.existsSync(path.join(packDir, '.git'));
  if (
    hasGitDir
    && prevMeta
    && prevMeta.repo === repo
    && prevMeta.ref === ref
    && typeof prevMeta.syncedAtMs === 'number'
    && (nowMs - prevMeta.syncedAtMs) < ttlMs
  ) {
    const inspected = await inspectCapabilityPackDir(packDir, { execGit });
    return {
      id,
      name,
      repo,
      ref,
      status: 'cached',
      staleCache: false,
      error: '',
      relPath,
      ...inspected,
    };
  }

  const syncRemote = async (remoteUrl, env) => {
    const gitOptions = { cwd: packDir, timeoutMs, env };
    const runNetworkGit = async (args, opts = gitOptions) => execGit(args, {
      ...opts,
      env: remoteUrl.startsWith('https:') ? await withoutInheritedExtraHeaders(opts) : opts.env,
    });
    if (!hasGitDir) {
      if (fs.existsSync(packDir)) {
        fs.rmSync(packDir, { recursive: true, force: true });
      }
      try {
        await runNetworkGit(
          ['clone', '--depth', '1', '--branch', ref, '--single-branch', remoteUrl, packDir],
          { ...gitOptions, cwd: baseDir },
        );
      } catch (err) {
        // clone --branch cannot resolve commit SHAs; fetch can.
        if (classifySyncError(err) !== 'ref_not_found') throw err;
        if (fs.existsSync(packDir)) {
          fs.rmSync(packDir, { recursive: true, force: true });
        }
        fs.mkdirSync(packDir, { recursive: true });
        await execGit(['init'], gitOptions);
        await execGit(['remote', 'add', 'origin', remoteUrl], gitOptions);
        await runNetworkGit(['fetch', '--depth', '1', 'origin', ref]);
        await execGit(['checkout', '--detach', 'FETCH_HEAD'], gitOptions);
      }
    } else {
      await execGit(['remote', 'set-url', 'origin', remoteUrl], gitOptions);
      await runNetworkGit(['fetch', '--depth', '1', 'origin', ref]);
      await execGit(['checkout', '--detach', 'FETCH_HEAD'], gitOptions);
    }
  };

  try {
    let profileDir;
    const owner = repo.split('/')[0].toLowerCase();
    const boundProfile = resolveGitHubProfileForRepo(repo, githubBindings);
    const profileId = boundProfile ?? owner;
    try {
      const configDir = profileId === 'default' ? '' : resolveGitHubProfile(profileId, { homeDir }).configDir;
      if (configDir && fs.existsSync(configDir)) {
        const auth = await execGh([
          'auth', 'status', '--active', '--hostname', 'github.com', '--json', 'hosts',
          '--jq', '.hosts["github.com"][] | select(.active and .state == "success") | .login',
        ], {
          cwd: baseDir,
          timeoutMs: Math.min(timeoutMs, 3000),
          env: githubChildEnvironment(configDir),
        });
        const login = sanitizeGitHubLogin(String(auth?.stdout || '').trim()).toLowerCase();
        if (login && (boundProfile || login === owner)) profileDir = configDir;
      }
    } catch {
      // Unavailable or unsafe profiles cannot supply HTTPS credentials.
    }
    try {
      // Keep anonymous HTTPS for public packs without consulting another owner's credentials.
      await syncRemote(`https://github.com/${repo}.git`, noninteractiveGitEnv({ profileDir, https: true }));
    } catch (err) {
      if (classifySyncError(err) !== 'authentication_or_not_found') throw err;
      await syncRemote(`git@github.com:${repo}.git`, noninteractiveGitEnv({ ssh: true }));
    }

    const inspected = await inspectCapabilityPackDir(packDir, { execGit });
    try {
      fs.writeFileSync(
        metaPath,
        JSON.stringify({
          id,
          repo,
          ref,
          commit: inspected.commit,
          syncedAtMs: nowMs,
          syncedAt: new Date(nowMs).toISOString(),
        }, null, 2),
        'utf8',
      );
    } catch {}

    return {
      id,
      name,
      repo,
      ref,
      status: 'synced',
      staleCache: false,
      error: '',
      relPath,
      ...inspected,
    };
  } catch (err) {
    const inspected = hasGitDir ? await inspectCapabilityPackDir(packDir, { execGit }) : { commit: '', instructionFiles: [], skills: [] };
    return {
      id,
      name,
      repo,
      ref,
      status: 'degraded',
      staleCache: hasGitDir,
      error: formatCapabilityPackSyncError(err),
      errorCode: classifySyncError(err),
      relPath,
      ...inspected,
    };
  }
}

export async function syncCapabilityPacks({
  workspaceDir,
  packs = [],
  ttlMs = DEFAULT_SYNC_TTL_MS,
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
  nowMs = Date.now(),
  execGit = defaultExecGit,
  execGh = defaultExecGh,
  homeDir,
  githubBindings,
} = {}) {
  if (!workspaceDir || !Array.isArray(packs) || packs.length === 0) return [];
  const enabled = packs.filter((p) => p && p.enabled !== false).slice(0, 8);
  const results = [];
  for (const pack of enabled) {
    results.push(await syncSingleCapabilityPack({
      workspaceDir,
      pack,
      ttlMs,
      timeoutMs,
      nowMs,
      execGit,
      execGh,
      homeDir,
      githubBindings,
    }));
  }
  return results;
}

export function formatCapabilityPacksPromptAppendix(syncResults = [], { maxChars = MAX_APPENDIX_CHARS } = {}) {
  if (!Array.isArray(syncResults) || syncResults.length === 0) return '';
  const lines = [
    '[通用能力包宿主机同步与按需索引（只读隔离缓存）]',
  ];
  for (const res of syncResults) {
    if (!res) continue;
    const shaLabel = res.commit ? `@${res.commit}` : '';
    if (res.status === 'degraded') {
      const cacheNote = res.staleCache ? '（继续沿用旧本地缓存）' : '（当前无本地副本，降级为仅目录模式）';
      lines.push(`- ⚠️ ${res.name}（${res.repo}@${res.ref}${shaLabel}）：未同步${cacheNote}，原因：${res.error || '网络或权限受限'}`);
    } else {
      const stateLabel = res.status === 'cached' ? '已缓存' : '已同步';
      lines.push(`- ✅ ${res.name}（${res.repo}@${res.ref}${shaLabel}，${stateLabel}）：只读路径 \`${res.relPath}\``);
    }
    if (Array.isArray(res.instructionFiles) && res.instructionFiles.length > 0) {
      lines.push(`  · 常驻指令文件（按需读取）：${res.instructionFiles.map((f) => `${res.relPath}/${f}`).join('、')}`);
    }
    if (Array.isArray(res.skills) && res.skills.length > 0) {
      const skillSummaries = res.skills.map((s) => (s.description ? `${s.name}（${s.description}）` : s.name));
      lines.push(`  · 可用 Skills（按需读 ${res.relPath}/skills/<name>/SKILL.md）：${skillSummaries.join('；')}`);
    }
  }
  const text = lines.join('\n');
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(200, maxChars - 24))}\n…（索引已截断以控制上下文体积）`;
}
