import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { resolveGhExecutable, resolveGitExecutable } from './gitExec.mjs';
import { githubChildEnvironment, resolveGitHubProfile, resolveGitHubProfileForRepo, sanitizeGitHubLogin } from './githubAuth.mjs';
import { parseSkillFrontmatter } from './skillMetadata.mjs';

const GITHUB_REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/;
const DEFAULT_SYNC_TTL_MS = 10 * 60 * 1000;
const DEFAULT_GIT_TIMEOUT_MS = 15000;
const MAX_SKILLS_PER_PACK = 20;
const MAX_APPENDIX_CHARS = 1600;
const GIT_REPOSITORY_ENV = /^(?:GIT_(?:DIR|WORK_TREE|IMPLICIT_WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|GRAFT_FILE|INDEX_FILE|PREFIX|SHALLOW_FILE|REPLACE_REF_BASE|NO_REPLACE_OBJECTS|CONFIG|CONFIG_PARAMETERS))$/i;
const execFileAsync = promisify(execFile);
const packSyncs = new Map();
const SYNC_ERRORS = Object.freeze({
  authentication_or_not_found: 'Repository is unavailable or access was denied. Check the active gh account or SSH repository access.',
  ref_not_found: 'The requested branch, tag, or commit was not found.',
  network: 'GitHub could not be reached. Check the network and retry.',
  timeout: 'The Git operation timed out. Retry when connectivity is restored.',
  ssh_host_key: 'SSH host verification failed. Verify the GitHub host key before retrying.',
  ssh_config: 'Git configuration prevents a direct SSH connection to the requested GitHub repository.',
  git_unavailable: 'Git is unavailable. Check the host Git installation.',
  local_io: 'The local capability cache could not be accessed.',
  cache_corrupt: 'The local capability cache is damaged or its Git ownership could not be verified.',
  sync_failed: 'The Git operation failed. Check host repository access and retry.',
});

function extractHttpStatusCodes(text) {
  const withoutUrls = text.replace(/\bhttps?:\/\/[^\s'"<>]+/gi, '');
  const codes = [];
  const patterns = [
    /\breturned error:\s*(\d{3})\b/gi,
    /\bHTTP\/\d+(?:\.\d+)?\s+(\d{3})\b/gi,
    /\bHTTP(?:\s+status(?:\s+code)?)?\s*:?\s*(\d{3})\b/gi,
    /\bstatus(?:\s+code)?\s*:?\s*(\d{3})\b/gi,
  ];
  for (const re of patterns) {
    for (const match of withoutUrls.matchAll(re)) codes.push(Number(match[1]));
  }
  return codes;
}

function classifySyncError(err, cwd) {
  if (Object.hasOwn(SYNC_ERRORS, err?.code)) return err.code;
  const text = (err?.stderr || err?.message || '').replace(/^Cloning into .+$/gm, '');
  if (err?.killed || err?.code === 'ETIMEDOUT') return 'timeout';
  if (err?.code === 'ENOENT') return 'git_unavailable';
  if (['EACCES', 'EPERM', 'ENOSPC', 'EROFS'].includes(err?.code)) return 'local_io';
  const badConfigPath = /^fatal: bad config line \d+ in file (.+)$/m.exec(text)?.[1];
  if (badConfigPath) {
    if (!cwd) return 'sync_failed';
    const reported = path.resolve(cwd, badConfigPath.trim());
    const localConfig = path.resolve(cwd, '.git', 'config');
    const isLocal = process.platform === 'win32' ? reported.toLowerCase() === localConfig.toLowerCase() : reported === localConfig;
    return isLocal ? 'cache_corrupt' : 'sync_failed';
  }
  const httpStatusCodes = extractHttpStatusCodes(text);
  const hasNetworkHttpStatus = httpStatusCodes.some((code) => code >= 500 && code <= 599);
  const hasAuthHttpStatus = httpStatusCodes.some((code) => code === 401 || code === 403 || code === 404);
  if (/host key verification failed|host (?:identification|key) has changed/i.test(text)) return 'ssh_host_key';
  if (/remote branch .+ not found|couldn't find remote ref|not our ref|unadvertised object/i.test(text)) return 'ref_not_found';
  if (hasNetworkHttpStatus || /could not (?:resolve|connect)|couldn't (?:resolve|connect)|failed to connect|network is unreachable|connection (?:refused|reset|timed out)|recv failure|proxy connect|\bcurl 92\b|\bHTTP\/2 stream\b|\b(?:schannel|tls|(?:open|libre)?ssl)\b/i.test(text)) return 'network';
  if (/timed? out/i.test(text)) return 'timeout';
  if (/\bcorrupt(?:ed|ion)?\b|not a git repository|invalid reference|reference broken|bad object|detected dubious ownership|needed a single revision|no such remote|[\\/]index\.lock\b|index file (?:smaller than expected|corrupt)|bad (?:signature|index file)|bad index version/i.test(text)) return 'cache_corrupt';
  if (hasAuthHttpStatus || /authentication failed|could not read (?:username|password)|terminal prompts disabled|repository not found|repository .+ not found|permission denied|access denied/i.test(text)) return 'authentication_or_not_found';
  if (/unable to access/i.test(text)) return 'network';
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
    if (GIT_REPOSITORY_ENV.test(key)) delete env[key];
  }
  const config = [['core.askPass', ''], ['credential.interactive', 'false']];
  if (https || ssh) config.push(['credential.helper', '']);
  if (profileDir) {
    const gh = resolveGhExecutable({ env }).command;
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') || 'PATH';
    if (path.isAbsolute(gh)) env[pathKey] = [path.dirname(gh), env[pathKey]].filter(Boolean).join(path.delimiter);
    config.push(['credential.helper', '!gh auth git-credential']);
  }
  appendGitConfig(env, config);
  if (ssh) {
    // OpenSSH uses the first value it sees for these settings.
    env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes';
    env.GIT_SSH_VARIANT = 'ssh';
    env.GIT_ALLOW_PROTOCOL = env.GIT_ALLOW_PROTOCOL === undefined || env.GIT_ALLOW_PROTOCOL.split(':').includes('ssh')
      ? 'ssh' : '';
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
  return clean.slice(0, 64).replace(/\.+$/, '') || fallback;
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

export async function fetchFreshPackRef(run, ref) {
  // Match clone --branch: prefer a branch over a tag with the same name.
  for (const candidate of ref.startsWith('refs/') ? [ref] : [`refs/heads/${ref}`, `refs/tags/${ref}`, ref]) {
    try {
      return await run(['fetch', '--depth', '1', 'origin', candidate]);
    } catch (err) {
      if (candidate === ref || classifySyncError(err) !== 'ref_not_found') throw err;
    }
  }
}

export function matchesEffectiveSshUrl(stdout, expected) {
  return stdout.replace(/\r?\n$/, '') === expected;
}

export function isSameCanonicalPath(
  left,
  right,
  { platform = process.platform, realpath = fs.realpathSync.native || fs.realpathSync } = {},
) {
  const realLeft = realpath(left);
  const realRight = realpath(right);
  if (platform === 'win32') {
    return path.win32.resolve(realLeft).toLowerCase() === path.win32.resolve(realRight).toLowerCase();
  }
  return !path.posix.relative(realLeft, realRight);
}

async function defaultExecGit(args, {
  cwd, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, env = noninteractiveGitEnv(), verifyWorktreeRoot = false, sshRemote, freshSshCheckout,
} = {}) {
  try {
    const git = resolveGitExecutable();
    const options = { cwd, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, env };
    const run = (gitArgs, directory = cwd) => execFileAsync(git, gitArgs, { ...options, cwd: directory });
    let repository = cwd;
    if (freshSshCheckout) {
      repository = freshSshCheckout.packDir;
      // Git must load the destination's includeIf.gitdir rules before checking the URL.
      await run(['init', '--', repository]);
      await run(['remote', 'add', 'origin', sshRemote], repository);
    }
    if (sshRemote) {
      const { stdout: effective } = await run(['ls-remote', '--get-url', '--', 'origin'], repository);
      if (!matchesEffectiveSshUrl(effective, sshRemote) || env.GIT_ALLOW_PROTOCOL !== 'ssh') {
        throw Object.assign(new Error(SYNC_ERRORS.ssh_config), { code: 'ssh_config' });
      }
    }
    if (freshSshCheckout) {
      await fetchFreshPackRef((gitArgs) => run(gitArgs, repository), freshSshCheckout.ref);
      return (await run(['checkout', '--detach', 'FETCH_HEAD'], repository)).stdout;
    }
    const gitArgs = verifyWorktreeRoot ? [args[0], '--show-toplevel', ...args.slice(1)] : args;
    const { stdout } = await run(gitArgs);
    if (verifyWorktreeRoot) {
      const [root, sha, ...extra] = stdout.trimEnd().split(/\r?\n/);
      if (!root || !sha || extra.length || !isSameCanonicalPath(cwd, root)) return '';
      const { stdout: statusOut } = await run(['--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=no']);
      if (statusOut) return '';
      const { stdout: indexOut } = await run(['ls-files', '-v', '-z']);
      if (indexOut && indexOut.split('\0').some((entry) => entry && !entry.startsWith('H '))) return '';
      return sha;
    }
    return stdout;
  } catch (err) {
    const code = classifySyncError(err, cwd);
    throw Object.assign(new Error(formatCapabilityPackSyncError({ code })), { code });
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

async function readPackHead(packDir, execGit) {
  const gitDir = path.resolve(packDir, '.git');
  if (!fs.lstatSync(packDir, { throwIfNoEntry: false })?.isDirectory()
    || !fs.lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory()) return '';
  try {
    // Keep Git's ownership check and reject HEAD from an enclosing repository.
    const rev = await execGit(['rev-parse', '--verify', '--short', 'HEAD^{commit}'], {
      cwd: packDir, timeoutMs: 3000, verifyWorktreeRoot: true,
    });
    const sha = String(rev || '').trim();
    return /^[a-f0-9]{4,64}$/i.test(sha) ? sha.slice(0, 16) : '';
  } catch (err) {
    if (classifySyncError(err, packDir) !== 'cache_corrupt') throw err;
    return '';
  }
}

function inspectPackFiles(packDir, commit) {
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

export async function inspectCapabilityPackDir(packDir, { execGit = defaultExecGit } = {}) {
  if (!packDir || !fs.existsSync(packDir)) return { commit: '', instructionFiles: [], skills: [] };
  return inspectPackFiles(packDir, await readPackHead(packDir, execGit).catch(() => ''));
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
  if (!fs.lstatSync(baseDir).isDirectory()) {
    throw new Error(SYNC_ERRORS.local_io);
  }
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
  const completeDir = path.join(baseDir, '@sync-complete');
  const completePath = path.join(completeDir, id);
  let reuseCache = false;
  const invalidateCache = () => {
    fs.rmSync(completePath, { force: true });
    reuseCache = false;
  };
  const resetCache = () => {
    invalidateCache();
    const entry = fs.lstatSync(packDir, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) throw Object.assign(new Error(SYNC_ERRORS.local_io), { code: 'local_io' });
    if (entry) fs.rmSync(packDir, { recursive: true, force: true });
  };
  const syncRemote = async (remoteUrl, env) => {
    const https = remoteUrl.startsWith('https:');
    const gitOptions = { cwd: packDir, timeoutMs, env };
    const runNetworkGit = async (args, opts = gitOptions) => {
      const scopedEnv = await withoutInheritedExtraHeaders(opts);
      const sshRemote = https ? undefined : remoteUrl;
      const freshSshCheckout = sshRemote && args[0] === 'clone' ? { packDir, ref } : undefined;
      try {
        return await execGit(args, { ...opts, env: scopedEnv, sshRemote, freshSshCheckout });
      } catch (err) {
        const code = classifySyncError(err, opts.cwd);
        if (https && ['authentication_or_not_found', 'network', 'timeout'].includes(code)) {
          throw Object.assign(new Error(SYNC_ERRORS[code]), { code, canFallBackToSsh: true });
        }
        throw err;
      }
    };
    if (reuseCache) {
      let checkoutStarted = false;
      try {
        await execGit(['remote', 'set-url', 'origin', remoteUrl], gitOptions);
        await runNetworkGit(['fetch', '--depth', '1', 'origin', ref]);
        // Checkout can change the worktree before moving HEAD or reporting an error.
        invalidateCache();
        checkoutStarted = true;
        await execGit(['checkout', '--detach', 'FETCH_HEAD'], gitOptions);
        return;
      } catch (err) {
        if (classifySyncError(err, packDir) !== 'cache_corrupt') {
          if (checkoutStarted) resetCache();
          throw err;
        }
      }
    }
    resetCache();
    try {
      try {
        await runNetworkGit(
          ['clone', '--depth', '1', '--branch', ref, '--single-branch', remoteUrl, packDir],
          { ...gitOptions, cwd: baseDir },
        );
      } catch (err) {
        // clone --branch cannot resolve commit SHAs; fetch can.
        if (!https || classifySyncError(err) !== 'ref_not_found') throw err;
        resetCache();
        fs.mkdirSync(packDir, { recursive: true });
        await execGit(['init'], gitOptions);
        await execGit(['remote', 'add', 'origin', remoteUrl], gitOptions);
        await runNetworkGit(['fetch', '--depth', '1', 'origin', ref]);
        await execGit(['checkout', '--detach', 'FETCH_HEAD'], gitOptions);
      }
    } catch (err) {
      resetCache();
      throw err;
    }
  };

  try {
    fs.mkdirSync(completeDir, { recursive: true });
    if (!fs.lstatSync(completeDir).isDirectory()) throw Object.assign(new Error(SYNC_ERRORS.local_io), { code: 'local_io' });
    const complete = fs.lstatSync(completePath, { throwIfNoEntry: false })?.isFile();
    const generation = complete ? fs.readFileSync(completePath, 'utf8') : '';
    const commit = generation ? await readPackHead(packDir, execGit) : '';
    reuseCache = Boolean(commit);
    const prevMeta = reuseCache ? readJsonSafe(metaPath) : null;
    if (reuseCache && prevMeta?.generation === generation && prevMeta.commit === commit && prevMeta.repo === repo && prevMeta.ref === ref
      && typeof prevMeta.syncedAtMs === 'number' && (nowMs - prevMeta.syncedAtMs) < ttlMs) {
      return {
        id, name, repo, ref, relPath,
        status: 'cached',
        staleCache: false,
        error: '',
        ...inspectPackFiles(packDir, commit),
      };
    }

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
      if (!err?.canFallBackToSsh) throw err;
      await syncRemote(`git@github.com:${repo}.git`, noninteractiveGitEnv({ ssh: true }));
    }

    const syncedCommit = await readPackHead(packDir, execGit);
    if (!syncedCommit) {
      resetCache();
      throw Object.assign(new Error(SYNC_ERRORS.cache_corrupt), { code: 'cache_corrupt' });
    }
    const inspected = inspectPackFiles(packDir, syncedCommit);
    const syncGeneration = randomUUID();
    const pendingCompletePath = `${completePath}.${syncGeneration}.tmp`;
    try {
      fs.writeFileSync(pendingCompletePath, syncGeneration, { flag: 'wx' });
      fs.renameSync(pendingCompletePath, completePath);
    } finally {
      fs.rmSync(pendingCompletePath, { force: true });
    }
    try {
      fs.writeFileSync(
        metaPath,
        JSON.stringify({
          id, repo, ref, generation: syncGeneration, commit: inspected.commit,
          syncedAtMs: nowMs, syncedAt: new Date(nowMs).toISOString(),
        }, null, 2),
        'utf8',
      );
    } catch (err) {
      if (typeof err?.errno !== 'number') throw err;
      console.warn('[capability-packs] Could not update cache TTL metadata; the verified checkout is still reusable.');
    }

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
    const commit = reuseCache ? await readPackHead(packDir, execGit).catch(() => '') : '';
    const inspected = commit ? inspectPackFiles(packDir, commit) : { commit: '', instructionFiles: [], skills: [] };
    const errorCode = classifySyncError(err, packDir);
    return {
      id,
      name,
      repo,
      ref,
      status: 'degraded',
      staleCache: Boolean(commit),
      error: formatCapabilityPackSyncError({ code: errorCode }),
      errorCode,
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
      const skillNames = res.skills.map((s) => s.name).filter(Boolean);
      lines.push(`  · 可用 Skills（按需读 ${res.relPath}/skills/<name>/SKILL.md）：${skillNames.join('、')}`);
    }
  }
  const text = lines.join('\n');
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(200, maxChars - 24))}\n…（索引已截断以控制上下文体积）`;
}
