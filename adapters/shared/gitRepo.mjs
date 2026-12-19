import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { isIPv6 } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveGhExecutable, resolveGitExecutable } from './gitExec.mjs';
import adoGit from '../../api/src/lib/adoGit.cjs';

const { ADO_HOST, isAdoGitHost, parseAdoGitRepo, parseAdoPrUrl } = adoGit;
export { parseAdoGitRepo, parseAdoPrUrl };
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
const SAFE_HOST_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,120}[a-zA-Z0-9])?$/;
const SAFE_REF_RE = /^[a-zA-Z0-9._/-]{1,120}$/;
const execFileAsync = promisify(execFile);
const githubSshCaches = new Map();
const windowsGitSshLookup =
  'p=$(command -v "$1") && h=$(cd -- "$HOME" && pwd -W) && cd -- "${p%/*}" && printf "%s/%s\\n%s\\n" "$(pwd -W)" "${p##*/}" "$h"';

export async function probeGitHubSshIdentity({ run = execFileAsync, cache, ttlMs = 600000, cwd, env, command = 'ssh' } = {}) {
  const options = { cwd, env, timeout: 5000, windowsHide: true, encoding: 'utf8', maxBuffer: 65536 };
  let config;
  try {
    ({ stdout: config } = await run(command, ['-G', 'git@github.com'], options));
  } catch {
    return '';
  }
  const fields = new Map(config.split(/\r?\n/).map((line) => [line.split(' ', 1)[0], line.slice(line.indexOf(' ') + 1)]));
  if (fields.get('hostname') !== 'github.com' || fields.get('user') !== 'git' || fields.get('port') !== '22'
    || ['proxycommand', 'proxyjump', 'hostkeyalias', 'controlpath', 'remotecommand']
      .some((key) => fields.has(key) && fields.get(key) !== 'none')) return '';
  if (!cache) {
    const key = createHash('sha256').update(JSON.stringify([
      command, path.resolve(cwd || '.'), env?.PATH || env?.Path, env?.HOME, env?.SSH_AUTH_SOCK, config,
    ])).digest('hex');
    if (!githubSshCaches.has(key)) {
      if (githubSshCaches.size >= 32) githubSshCaches.delete(githubSshCaches.keys().next().value);
      githubSshCaches.set(key, {});
    }
    cache = githubSshCaches.get(key);
  }
  if (cache.pending) return cache.pending;
  if (cache.checkedAt !== undefined && Date.now() - cache.checkedAt < ttlMs) return cache.login;
  cache.pending = (async () => {
    let output;
    try {
      await run(command, ['-T', '-n', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', 'UpdateHostKeys=no', '-o', 'ClearAllForwardings=yes', '-o', 'ControlPath=none',
        '-o', 'PermitLocalCommand=no', '-o', 'RemoteCommand=none', '-o', 'ConnectTimeout=4',
        '-o', 'HostName=github.com', '-o', 'ProxyCommand=none', '-o', 'ProxyJump=none', '-p', '22', 'git@github.com'], options);
    } catch (error) {
      // GitHub authenticates but deliberately returns 1 because it does not offer a shell.
      if (error.code === 1 && !error.signal && !error.killed) output = `${error.stdout || ''}\n${error.stderr || ''}`;
    }
    const login = /permission denied|host key verification failed/i.test(output || '') ? ''
      : /^Hi ([a-z0-9][a-z0-9-]{0,38})! You've successfully authenticated, but GitHub does not provide shell access\.\r?$/im
        .exec(output || '')?.[1].toLowerCase() || '';
    cache.login = login;
    cache.checkedAt = Date.now();
    return login;
  })();
  try { return await cache.pending; } finally { cache.pending = null; }
}

async function runInspectionCommand(execFileSyncImpl, binary, args, options) {
  if (execFileSyncImpl !== execFileSync) return execFileSyncImpl(binary, args, options);
  const { stdout } = await execFileAsync(binary, args, options);
  return stdout;
}

const isSafeSegment = (s) => SAFE_SEGMENT_RE.test(s) && !s.includes('..');

function assertSafeSegment(seg, label) {
  const s = String(seg || '').trim();
  if (!isSafeSegment(s)) {
    throw new Error(`非法的仓库${label}标识：${s || '(空)'}`);
  }
  return s;
}

export function validateGitRef(rawRef) {
  const ref = String(rawRef || '').trim();
  if (!ref) return '';
  if (
    ref.startsWith('-')
    || ref.startsWith('/')
    || ref.endsWith('/')
    || ref.endsWith('.')
    || ref.includes('..')
    || ref.includes('@{')
    || ref.includes('//')
    || ref.includes('\\')
    || !SAFE_REF_RE.test(ref)
  ) {
    throw new Error(`非法的分支或 commit 引用：${ref}`);
  }
  return ref;
}

/**
 * Strictly validates and normalizes a Git repository specifier (`owner/repo`, HTTPS, or SSH URL).
 * Strips embedded credentials and blocks shell metacharacters, flag injection, `file://`, and path traversal.
 */
export function normalizeGitRepoInput(raw) {
  if (!raw) return null;
  let rawUrl = '';
  let rawRef = '';
  if (typeof raw === 'string') {
    rawUrl = raw;
  } else if (typeof raw === 'object') {
    rawUrl = String(raw.url || raw.repo || '');
    rawRef = String(raw.ref || '').trim();
  }
  const ado = parseAdoGitRepo(rawUrl);
  if (ado) {
    const ref = validateGitRef(rawRef);
    return { ...ado, ...(ref ? { ref } : {}) };
  }
  const hasControl = /[\x00-\x1f\x7f-\x9f]/.test(rawUrl);
  rawUrl = rawUrl.trim();
  if (!rawUrl) return null;
  if (hasControl || /[\s"'`$|;&<>()\\]/.test(rawUrl) || rawUrl.startsWith('-')
    || /\/(?:\.|%2e){1,2}(?=\/|$)/i.test(rawUrl.split(/[?#]/, 1)[0])) {
    throw new Error('仓库地址包含非法字符或格式不受支持。');
  }

  let host = '';
  let owner = '';
  let name = '';
  let cloneUrl = '';

  // 1. Shorthand: owner/repo
  const shorthandMatch = /^([a-zA-Z0-9][a-zA-Z0-9._-]{0,99})\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,99})(?:\.git)?$/.exec(rawUrl);
  if (shorthandMatch) {
    host = 'github.com';
    owner = assertSafeSegment(shorthandMatch[1], 'Owner');
    name = assertSafeSegment(shorthandMatch[2].replace(/\.git$/i, ''), '名称');
    cloneUrl = `https://github.com/${owner}/${name}.git`;
  } else if (/^git@([^:\/]+):([^/]+)\/(.+)$/.test(rawUrl)) {
    // 2. SCP-like SSH: git@github.com:owner/repo(.git)
    const m = /^git@([^:\/]+):([^/]+)\/(.+)$/.exec(rawUrl);
    host = String(m[1] || '').toLowerCase();
    if (!SAFE_HOST_RE.test(host) || isAdoGitHost(host)) {
      throw new Error(`非法的 Git 远端主机名：${host}`);
    }
    const rawName = String(m[3] || '').replace(/\/+$/, '').replace(/\.git$/i, '');
    if (rawName.includes('/')) {
      throw new Error('仅支持两段式仓库路径（owner/repo）。');
    }
    owner = assertSafeSegment(m[2], 'Owner');
    name = assertSafeSegment(rawName, '名称');
    cloneUrl = `git@${host}:${owner}/${name}.git`;
  } else {
    // 3. Standard URL: https:// or ssh://
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('仓库地址格式无效，请使用 owner/repo、https:// 或 git@host:owner/repo 格式。');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:') {
      throw new Error(`仅允许 https:// 或 ssh:// 协议的 Git 仓库（不支持 ${parsed.protocol}）。`);
    }
    host = String(parsed.hostname || '').toLowerCase();
    if (!SAFE_HOST_RE.test(host) || isAdoGitHost(host)) {
      throw new Error(`非法的 Git 远端主机名：${host}`);
    }
    const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    if (parts.length !== 2) {
      throw new Error('仓库地址需包含完整的 owner/repo 路径。');
    }
    owner = assertSafeSegment(parts[0], 'Owner');
    name = assertSafeSegment(parts[1].replace(/\.git$/i, ''), '名称');
    // Rebuild clean URL without embedded username/password/query/hash
    cloneUrl = parsed.protocol === 'ssh:'
      ? `ssh://git@${host}${parsed.port ? `:${parsed.port}` : ''}/${owner}/${name}.git`
      : `https://${host}${parsed.port ? `:${parsed.port}` : ''}/${owner}/${name}.git`;
  }

  const ref = validateGitRef(rawRef);
  const canonicalRepo = host === 'github.com'
    ? `${owner.toLowerCase()}/${name.toLowerCase()}`
    : `${host}/${owner.toLowerCase()}/${name.toLowerCase()}`;

  return {
    repo: canonicalRepo,
    url: cloneUrl,
    ...(ref ? { ref } : {}),
    host,
    owner,
    name,
  };
}

const gitInspectCache = new Map(); // resolvedPath -> { ts, value }
const gitInspectInflight = new Map(); // resolvedPath -> Promise
let ghAuthCache = { ts: 0, value: null };
let ghAuthInflight = null;

export function clearGitInspectCache(dirPath = '') {
  if (!dirPath) {
    gitInspectCache.clear();
    gitInspectInflight.clear();
    ghAuthCache = { ts: 0, value: null };
    ghAuthInflight = null;
    return;
  }
  try {
    const key = path.resolve(dirPath);
    gitInspectCache.delete(key);
    gitInspectInflight.delete(key);
    gitInspectCache.delete(`${key}\0identity`);
    gitInspectInflight.delete(`${key}\0identity`);
  } catch {
    // ignore
  }
}

const KNOWN_DIRECT_GIT_HOSTS = new Set([
  'github.com',
  'gitlab.com',
  'bitbucket.org',
]);

function isLikelyProxyGitHost(host) {
  const h = String(host || '').trim().toLowerCase();
  if (!h || KNOWN_DIRECT_GIT_HOSTS.has(h) || isAdoGitHost(h)) return false;
  return /(?:ghfast|ghproxy|gitclone|mirror|proxy|hub\.fastgit|kgithub)/i.test(h);
}

function extractRemoteHost(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  const scp = /^[a-z0-9][a-z0-9._-]*@([^:/]+):/i.exec(s);
  if (scp) return String(scp[1] || '').trim().toLowerCase();
  try {
    const parsed = new URL(s);
    return String(parsed.hostname || '').trim().toLowerCase();
  } catch {
    return '';
  }
}

function classifyPushUrl(url) {
  if (!url.trim() || /[\x00-\x1f\x7f]/.test(url)) return 'unknown';
  if (/^[a-z]:(?!\/\/)/i.test(url)) return 'other';
  const scheme = /^([a-z][a-z\d+.-]*):\/\//i.exec(url)?.[1].toLowerCase();
  if (scheme) {
    const host = extractRemoteHost(url);
    if (scheme === 'file') return /^file:\/\/[^/]*\//i.test(url) ? 'other' : 'unknown';
    if (!host) return 'unknown';
    const authority = /^[a-z][a-z\d+.-]*:\/\/([^/?#\\\s]+)(?=[/?#]|$)/i.exec(url)?.[1];
    if (!authority || authority.indexOf('@') !== authority.lastIndexOf('@')) return 'unknown';
    if (scheme === 'ssh' || scheme === 'git+ssh' || scheme === 'ssh+git') {
      return /^[a-z+]+:\/\/[^/?#]+\//i.test(url) ? 'ssh' : 'unknown';
    }
    if (scheme === 'https' || scheme === 'http') return scheme;
    return 'other';
  }
  if (/^[\w.-]+::/.test(url)) return 'other'; // Git remote helper, not SCP syntax.
  const scpHost = /^(?:[^@:/\\\s]+@)?([a-z\d_.-]+|\[[^\]]+\]):.+$/i.exec(url)?.[1];
  if (scpHost) return !scpHost.startsWith('[') || isIPv6(scpHost.slice(1, -1)) ? 'ssh' : 'unknown';
  // Git treats a colon after the first slash as part of a local path.
  return /^[^/\\]*:/.test(url) ? 'unknown' : 'other';
}

async function detectGhAuthUser(execFileSyncImpl, { timeoutMs = 1000, cacheTtlMs = 120000 } = {}) {
  const useSharedCache = execFileSyncImpl === execFileSync && cacheTtlMs > 0;
  const now = Date.now();
  if (useSharedCache && ghAuthCache.ts > 0 && (now - ghAuthCache.ts) < cacheTtlMs) {
    return ghAuthCache.value;
  }

  if (useSharedCache && ghAuthInflight) {
    return ghAuthInflight;
  }
  const ghBinary = execFileSyncImpl === execFileSync ? resolveGhExecutable().command : 'gh';
  const task = (async () => {
    let user = '';
    try {
      const out = String(
        await runInspectionCommand(execFileSyncImpl, ghBinary, ['auth', 'status', '--no-refresh'], {
          timeout: timeoutMs,
          windowsHide: true,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, GH_PROMPT_DISABLED: '1' },
        }) || '',
      );
      const m = /Logged in to github\.com account\s+([a-zA-Z0-9_.-]+)/i.exec(out)
        || /Logged in to github\.com as\s+([a-zA-Z0-9_.-]+)/i.exec(out);
      if (m) user = String(m[1] || '').trim().slice(0, 64);
    } catch (err) {
      const combined = `${err && err.stdout ? err.stdout : ''}\n${err && err.stderr ? err.stderr : ''}`;
      const m = /Logged in to github\.com account\s+([a-zA-Z0-9_.-]+)/i.exec(combined)
        || /Logged in to github\.com as\s+([a-zA-Z0-9_.-]+)/i.exec(combined);
      if (m) user = String(m[1] || '').trim().slice(0, 64);
    }
    if (useSharedCache && ghAuthInflight === task) {
      ghAuthCache = { ts: Date.now(), value: user };
    }
    return user;
  })();
  if (!useSharedCache) return task;
  ghAuthInflight = task;
  try {
    return await task;
  } finally {
    if (ghAuthInflight === task) ghAuthInflight = null;
  }
}

const GH_HTTPS_AUTH_WARNING = 'gh 未安装或未登录 github.com，HTTPS 推送与 PR 操作可能受阻';

export function applyGitHubHttpsReadiness(git, { profileId, profileReady, probes } = {}) {
  if (git.remoteHost !== 'github.com' || git.pushTransport !== 'https' || git.pushHealth === 'blocked') return;
  const githubApi = probes?.githubApi?.profiles?.[profileId || 'default'] ?? probes?.githubApi;
  const failed = probes?.spawnPipe?.ok === false ? probes.spawnPipe
    : githubApi?.ok === false ? githubApi : null;
  if (failed || profileReady === false) {
    git.pushHealth = 'warning';
    git.pushHealthReason = failed ? failed.reason || 'host_probe_failed' : 'github_profile_not_authenticated';
    git.canGitPush = false;
    git.canCreatePr = false;
  } else if (profileReady === true && git.pushHealth === 'warning' && git.pushHealthReason === GH_HTTPS_AUTH_WARNING) {
    git.pushHealth = 'ok';
    git.canGitPush = true;
    delete git.pushHealthReason;
  }
}

async function detectProxyInsteadOf(execFileSyncImpl, dirPath, timeoutMs) {
  try {
    const out = await runGitInspection(execFileSyncImpl, dirPath, ['config', '--get-regexp', '^url\\..*\\.insteadOf$'], timeoutMs);
    if (!out) return false;
    for (const line of out.split(/\r?\n/)) {
      const m = /^url\.([^\s]+)\.insteadof\s+(.+)$/i.exec(line.trim());
      if (!m) continue;
      const targetUrl = String(m[1] || '').trim();
      const replacedPrefix = String(m[2] || '').trim().toLowerCase();
      if (!replacedPrefix.includes('github.com')) continue;
      const targetHost = extractRemoteHost(targetUrl);
      if (targetHost && targetHost !== 'github.com' && isLikelyProxyGitHost(targetHost)) {
        return true;
      }
    }
  } catch {
    // ignore
  }
  return false;
}

async function runGitInspection(execFileSyncImpl, dirPath, args, timeoutMs, { trim = true, env = process.env } = {}) {
  const output = String(
    await runInspectionCommand(execFileSyncImpl, resolveGitExecutable({ env }), ['-C', dirPath, ...args], {
      timeout: timeoutMs,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...env, GIT_TERMINAL_PROMPT: '0' },
    }) || '',
  );
  return trim ? output.trim() : output;
}

async function inspectLocalBaseDrift(execFileSyncImpl, dirPath, timeoutMs, env) {
  const deadline = performance.now() + Math.min(timeoutMs, 2000);
  const read = (args) => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return Promise.resolve('');
    return runGitInspection(execFileSyncImpl, dirPath, ['--no-lazy-fetch', ...args], remaining,
      { env: { ...env, GIT_ALLOW_PROTOCOL: '' } });
  };
  try {
    const [ref, shallow] = await Promise.all([
      read(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']),
      read(['rev-parse', '--is-shallow-repository']),
    ]);
    const baseBranch = /^refs\/remotes\/origin\/([A-Za-z0-9._/-]{1,120})$/.exec(ref)?.[1];
    if (!baseBranch || baseBranch === 'HEAD' || baseBranch.includes('..') || shallow !== 'false') return {};
    const count = await read(['rev-list', '--count', `HEAD..${ref}`, '--']);
    const behindBase = Number(count);
    if (/^\d+$/.test(count) && Number.isSafeInteger(behindBase)) {
      return { behindBase, baseBranch, baseDriftCheckedAt: new Date().toISOString() };
    }
  } catch {
    // Absent local refs, unsupported Git, and timeouts are unknown, not zero drift.
  }
  return {};
}

export async function resolveGitSshClient({ env, readGit, platform = process.platform }) {
  const envValue = (name) => env[Object.keys(env).find((key) => platform === 'win32'
    ? key.toUpperCase() === name : key === name)];
  const gitCommand = async (name) => {
    try { return await readGit(['config', '--get', name]); }
    catch (error) {
      if (error?.code === 1 && !error.signal && !error.killed) return undefined;
      throw error;
    }
  };
  try {
    const variant = envValue('GIT_SSH_VARIANT') ?? await gitCommand('ssh.variant');
    if (variant && !['ssh', 'auto'].includes(variant)) return null;
    const shellCommand = envValue('GIT_SSH_COMMAND') ?? await gitCommand('core.sshCommand');
    const raw = shellCommand ?? envValue('GIT_SSH') ?? 'ssh';
    const quoted = shellCommand === undefined ? null
      : /^'([^'\x00-\x1f]+)'$/.exec(raw) || /^"([^"\\$`\x00-\x1f]+)"$/.exec(raw);
    const configured = quoted?.[1] ?? raw;
    const windows = platform === 'win32';
    const paths = windows ? path.win32 : path.posix;
    const bare = configured === 'ssh' || (windows && configured.toLowerCase() === 'ssh.exe');
    // Shell fragments, wrappers and extra arguments cannot be reproduced safely.
    const absolute = windows ? /^[a-z]:[\\/]/i.test(configured) : paths.isAbsolute(configured);
    if (!bare && (!absolute || !/^ssh(?:\.exe)?$/i.test(paths.basename(configured))
      || (shellCommand !== undefined && !quoted && /[\s\\'"$`;&|<>()*?!]/.test(configured)))) return null;
    if (!windows) return { command: configured, env };
    // Git for Windows establishes its own PATH and HOME before launching SSH.
    const output = await readGit(bare
      ? ['-c', `alias.hub-ssh-path=!f() { ${windowsGitSshLookup}; }; f`, 'hub-ssh-path', configured]
      : ['-c', 'alias.hub-ssh-path=!cd -- "$HOME" && pwd -W', 'hub-ssh-path']);
    const [executable, home, ...rest] = (bare ? output : `\n${output}`).split(/\r?\n/);
    if (rest.length || !paths.isAbsolute(home || '') || (bare && !paths.isAbsolute(executable || ''))) return null;
    const command = bare ? paths.normalize(/\.exe$/i.test(executable) ? executable : `${executable}.exe`) : configured;
    const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== 'HOME'));
    return { command, env: { ...childEnv, HOME: paths.normalize(home) } };
  } catch {
    return null;
  }
}

async function inspectPushUrls(execFileSyncImpl, dirPath, timeoutMs, branch) {
  if (!branch) return null; // A failed branch probe cannot establish the effective push remote.
  try {
    const output = await runGitInspection(execFileSyncImpl, dirPath, [
      'config', '--null', '--get-regexp',
      '^(branch\\..*\\.(remote|pushremote)|remote\\.(pushdefault|.*\\.(url|pushurl))|url\\..*\\.(insteadof|pushinsteadof))$',
    ], timeoutMs, { trim: false }).catch((err) => {
      if (err?.code === 1 && !err.signal && !err.killed) return '';
      throw err;
    });
    // NUL records preserve embedded line breaks in configured URLs and rewrite prefixes.
    const config = output.split('\0').slice(0, -1).map((record) => {
      const separator = record.indexOf('\n');
      return separator === -1 ? [record, ''] : [record.slice(0, separator), record.slice(separator + 1)];
    });
    const values = new Map(config);
    let name = (branch === 'HEAD' ? undefined : values.get(`branch.${branch}.pushremote`))
      ?? values.get('remote.pushdefault')
      ?? (branch === 'HEAD' ? undefined : values.get(`branch.${branch}.remote`));
    if (name === undefined) {
      const remotes = (await runGitInspection(execFileSyncImpl, dirPath, ['remote'], timeoutMs)).split(/\r?\n/).filter(Boolean);
      name = remotes.length === 1 ? remotes[0] : 'origin';
    }
    if (!name || /[\x00-\x1f\x7f]/.test(name)) return null;
    const configured = (key) => {
      const urls = config.filter(([entry]) => entry === key).map(([, value]) => value);
      return urls.slice(urls.lastIndexOf('') + 1);
    };
    const explicitPushUrls = configured(`remote.${name}.pushurl`);
    const configuredUrls = explicitPushUrls.length ? explicitPushUrls : configured(`remote.${name}.url`);
    const urls = await runGitInspection(execFileSyncImpl, dirPath, ['remote', 'get-url', '--push', '--all', '--', name], timeoutMs, { trim: false });
    if (configuredUrls.some((url) => /[\r\n]/.test(url))) {
      // Git's line-delimited output cannot distinguish a multiline URL from multiple URLs.
      // Verify the output against the applicable rewrites before splitting.
      const rewrite = (url, kind) => {
        const rules = new Map();
        const suffix = `.${kind}`;
        for (const [key, prefix] of config) {
          if (!key.startsWith('url.') || !key.endsWith(suffix)) continue;
          const base = key.slice(4, -suffix.length);
          if (!rules.has(base)) rules.set(base, []);
          rules.get(base).push(prefix);
        }
        let longest = -1;
        let result;
        for (const [base, prefixes] of rules) {
          for (const prefix of prefixes) {
            if (prefix.length > longest && url.startsWith(prefix)) {
              longest = prefix.length;
              result = base + url.slice(prefix.length);
            }
          }
        }
        return result;
      };
      const pushAliases = explicitPushUrls.length ? []
        : configuredUrls.map((url) => rewrite(url, 'pushinsteadof')).filter(Boolean);
      const candidates = pushAliases.length > 0 ? pushAliases : configuredUrls.map((url) => rewrite(url, 'insteadof') ?? url);
      if (candidates.some((url) => /[\r\n]/.test(url)) || `${candidates.join('\n')}\n` !== urls) return null;
    }
    return { name, urls: urls.replace(/\n$/, '').split('\n') };
  } catch {
    return null;
  }
}

async function probeAdoPush({ readGit, remote, transport, env, platform, timeoutMs }) {
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !['GIT_ASKPASS', 'SSH_ASKPASS'].includes(key.toUpperCase())));
  if (transport === 'ssh') {
    const client = await resolveGitSshClient({ env: childEnv, readGit: (args) => readGit(args, childEnv), platform });
    if (!client) return 'ado_ssh_target_unverified';
    const command = `'${client.command.replaceAll("'", "'\\''")}'`;
    Object.assign(childEnv, client.env, {
      GIT_SSH_VARIANT: 'ssh',
      GIT_SSH_COMMAND: `${command} -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no`
        + ' -o ClearAllForwardings=yes -o ControlPath=none -o PermitLocalCommand=no -o RemoteCommand=none',
    });
  }
  try {
    await readGit([
      '-c', 'core.askPass=', '-c', 'credential.interactive=false', '-c', 'push.followTags=false',
      'push', '--dry-run', '--no-verify', '--recurse-submodules=no', '--receive-pack=git-receive-pack',
      '--', remote, 'HEAD:refs/heads/web-agent-hub-push-check',
    ], { ...childEnv, GCM_INTERACTIVE: 'never', GIT_ALLOW_PROTOCOL: transport, SSH_ASKPASS_REQUIRE: 'never' }, timeoutMs);
    return '';
  } catch (error) {
    return error?.killed || error?.signal || error?.code === 'ETIMEDOUT'
      ? 'ado_push_probe_timeout' : 'ado_push_unverified';
  }
}

/**
 * Strictly read-only inspection of a local directory's Git metadata.
 * Never runs fetch, pull, checkout, or any mutating command.
 * identityOnly returns only repo/remoteHost, without checking push readiness.
 */
export async function inspectGitWorkspace(dirPath, {
  timeoutMs = 2000,
  cacheTtlMs = 60000,
  identityOnly = false,
  execFileSyncImpl = execFileSync,
  probeSsh = execFileSyncImpl === execFileSync ? probeGitHubSshIdentity : async () => '',
  env = process.env,
  adoProbeTimeoutMs = env.HUB_ADO_PROBE_TIMEOUT_MS,
} = {}) {
  const requestedAdoTimeout = Number(adoProbeTimeoutMs);
  const adoTimeout = Number.isFinite(requestedAdoTimeout) && requestedAdoTimeout > 0
    ? Math.max(1000, Math.min(15000, Math.floor(requestedAdoTimeout))) : 8000;
  const raw = String(dirPath || '').trim();
  if (!raw) return null;
  let resolved;
  try {
    resolved = path.resolve(raw);
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) return null;
  } catch {
    return null;
  }

  const useSharedCache = execFileSyncImpl === execFileSync && env === process.env && cacheTtlMs > 0;
  const cacheKey = identityOnly ? `${resolved}\0identity` : resolved;
  const now = Date.now();
  const cached = gitInspectCache.get(cacheKey);
  if (useSharedCache && cached
    && (identityOnly || (!cached.value || (cached.value.canGitPush && cached.value.pushTransport !== 'ssh')))
    && (now - cached.ts) < cacheTtlMs) {
    return cached.value;
  }
  if (useSharedCache && gitInspectInflight.has(cacheKey)) {
    return gitInspectInflight.get(cacheKey);
  }

  const storeCache = (val) => {
    if (useSharedCache && gitInspectInflight.get(cacheKey) === inspectTask) {
      gitInspectCache.set(cacheKey, { ts: Date.now(), value: val });
      if (gitInspectCache.size > 200) {
        const firstKey = gitInspectCache.keys().next().value;
        if (firstKey !== undefined) gitInspectCache.delete(firstKey);
      }
    }
    return val;
  };

  const inspectTask = (async () => {
    let inside = '';
    try {
      inside = await runGitInspection(execFileSyncImpl, resolved, ['rev-parse', '--is-inside-work-tree'], timeoutMs);
    } catch (err) {
      if (err && (err.killed || err.code === 'ETIMEDOUT' || err.signal)) {
        return null;
      }
      return storeCache(null);
    }
    if (inside !== 'true') {
      return storeCache(null);
    }

    const resolveRemote = async () => {
      try {
        return await runGitInspection(execFileSyncImpl, resolved, ['remote', 'get-url', 'origin'], timeoutMs);
      } catch {
        try {
          const remotes = (await runGitInspection(execFileSyncImpl, resolved, ['remote'], timeoutMs)).split(/\r?\n/).filter(Boolean);
          if (remotes.length > 0) {
            return await runGitInspection(execFileSyncImpl, resolved, ['remote', 'get-url', '--', remotes[0]], timeoutMs);
          }
        } catch {
          return '';
        }
      }
      return '';
    };

    const remotePromise = resolveRemote();
    const statePromise = identityOnly ? null : Promise.all([
      runGitInspection(execFileSyncImpl, resolved, ['symbolic-ref', '--quiet', 'HEAD'], timeoutMs)
        .then((ref) => ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : '')
        .catch((err) => err?.code === 1 && !err.signal && !err.killed ? 'HEAD' : ''),
      runGitInspection(execFileSyncImpl, resolved, ['rev-parse', '--short=7', 'HEAD'], timeoutMs)
        .then((out) => out.slice(0, 16))
        .catch(() => ''),
      runGitInspection(execFileSyncImpl, resolved, ['status', '--porcelain', '--untracked-files=normal'], timeoutMs)
        .then((out) => out.length > 0)
        .catch(() => false),
      detectProxyInsteadOf(execFileSyncImpl, resolved, timeoutMs),
      inspectLocalBaseDrift(execFileSyncImpl, resolved, timeoutMs, env),
    ]);
    const [remoteUrl, state] = await Promise.all([remotePromise, statePromise]);

    let repo = '';
    let remoteHost = '';
    let repoOwner = '';
    if (remoteUrl) {
      remoteHost = extractRemoteHost(remoteUrl);
      try {
        const spec = normalizeGitRepoInput(remoteUrl);
        if (spec) {
          repo = spec.repo;
          remoteHost = spec.host || remoteHost;
          repoOwner = spec.owner || '';
        }
      } catch {
        repo = '';
      }
    }

    if (identityOnly) {
      if (!remoteUrl) return null;
      return storeCache({ ...(repo ? { repo } : {}), ...(remoteHost ? { remoteHost } : {}) });
    }

    const [fullBranch, commit, dirty, proxyRewrite, baseDrift] = state;
    const branch = fullBranch.slice(0, 80);
    if (!repo && !branch && !commit) {
      return storeCache(null);
    }

    const pushRemote = await inspectPushUrls(execFileSyncImpl, resolved, timeoutMs, fullBranch);
    const pushUrls = pushRemote?.urls || [];
    const adoPush = isAdoGitHost(remoteHost) || pushUrls.some((url) => isAdoGitHost(extractRemoteHost(url)));
    const transports = pushUrls.map(classifyPushUrl);
    const protocols = new Set(transports);
    const pushTransport = protocols.size === 0 || protocols.has('unknown') ? 'unknown'
      : protocols.size > 1 ? 'mixed' : transports[0];
    const sshRemote = pushTransport === 'ssh';
    const githubHosts = ['github.com', 'ssh.github.com'];
    const githubSsh = !adoPush && sshRemote && (githubHosts.includes(remoteHost)
      || pushUrls.some((url) => githubHosts.includes(extractRemoteHost(url))));
    let sshCommandConfigured = false;
    if (sshRemote) {
      try {
        sshCommandConfigured = Boolean(await runGitInspection(execFileSyncImpl, resolved, ['config', '--local', '--get', 'core.sshCommand'], timeoutMs));
      } catch {
        // An unset repository-local SSH command uses the host's normal SSH configuration.
      }
    }
    let sshIdentityVerified = false;
    const webPush = pushTransport === 'https' || pushTransport === 'http';
    const githubWebPush = !adoPush && webPush && (remoteHost === 'github.com'
      || pushUrls.some((url) => extractRemoteHost(url) === 'github.com'));
    const ghUser = githubWebPush
      ? await detectGhAuthUser(execFileSyncImpl, { timeoutMs: Math.min(timeoutMs, 1000) })
      : '';

    let pushHealth = 'unknown';
    let pushHealthReason = '';
    if (!remoteUrl) {
      pushHealth = 'blocked';
      pushHealthReason = '未配置 origin 远端仓库';
    } else if (isLikelyProxyGitHost(remoteHost)) {
      pushHealth = 'blocked';
      pushHealthReason = `origin 使用代理镜像 (${remoteHost})，无法直连推送`;
    } else if (proxyRewrite && !adoPush) {
      pushHealth = 'blocked';
      pushHealthReason = 'Git url.insteadOf 将 github.com 重写至代理';
    } else if (pushUrls.some((url) => isLikelyProxyGitHost(extractRemoteHost(url)))) {
      pushHealth = 'blocked';
      pushHealthReason = '推送远端使用代理镜像，无法直连推送';
    } else if (pushTransport === 'mixed') {
      pushHealth = 'warning';
      pushHealthReason = '推送远端使用多种协议，无法确认所有目标均可推送';
    } else if (pushTransport === 'unknown' || pushTransport === 'other') {
      pushHealthReason = '无法确认推送远端可用性';
    } else if (adoPush) {
      // Only probe the effective destination when every URL points at the workspace repository.
      pushHealthReason = !repo || !isAdoGitHost(remoteHost) || (!sshRemote && pushTransport !== 'https')
        || !pushUrls.every((url) => parseAdoGitRepo(url)?.repo === repo)
        ? 'ado_push_target_unverified'
        : await probeAdoPush({
          env, remote: pushRemote.name, transport: pushTransport,
          platform: execFileSyncImpl === execFileSync ? process.platform : 'linux',
          timeoutMs: adoTimeout,
          readGit: (args, probeEnv, deadline = timeoutMs) =>
            runGitInspection(execFileSyncImpl, resolved, args, deadline, { env: probeEnv }),
        });
      pushHealth = pushHealthReason ? 'warning' : 'ok';
      sshIdentityVerified = sshRemote && pushHealth === 'ok';
    } else if (githubWebPush && !ghUser) {
      pushHealth = 'warning';
      pushHealthReason = GH_HTTPS_AUTH_WARNING;
    } else if (webPush && !githubWebPush && classifyPushUrl(remoteUrl) === 'ssh') {
      pushHealth = 'warning';
      pushHealthReason = '拉取使用 SSH，无法确认 HTTP(S) 推送凭据';
    } else if (remoteHost === 'github.com' && ghUser && repoOwner && ghUser.toLowerCase() !== repoOwner.toLowerCase()) {
      pushHealth = 'warning';
      pushHealthReason = `gh 当前登录账号 (${ghUser}) 与仓库所有者 (${repoOwner}) 不一致，派写单前需确认推送权限`;
    } else if (githubSsh) {
      const standardTarget = repoOwner && remoteHost === 'github.com' && pushUrls.length === 1 && pushUrls.every((url) => {
        const target = /^(?:git@github\.com:|(?:git\+)?ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)$/.exec(url);
        const repoName = target?.[2].replace(/\.git$/, '');
        return target?.[1].toLowerCase() === repoOwner.toLowerCase() && Boolean(repoName && isSafeSegment(repoName));
      });
      const readGit = (args) => runGitInspection(execFileSyncImpl, resolved, args, timeoutMs, {
        env: execFileSyncImpl === execFileSync ? env : process.env,
      });
      const workspaceRoot = standardTarget && execFileSyncImpl === execFileSync
        ? await readGit(['rev-parse', '--show-toplevel']).catch(() => '') : resolved;
      const client = standardTarget && path.isAbsolute(workspaceRoot) ? await resolveGitSshClient({
        env, readGit, platform: execFileSyncImpl === execFileSync ? process.platform : 'linux',
      }) : null;
      const login = client ? await probeSsh({ cwd: path.normalize(workspaceRoot), ...client }) : '';
      sshIdentityVerified = Boolean(login) && login.toLowerCase() === repoOwner.toLowerCase();
      pushHealth = sshIdentityVerified ? 'ok' : 'warning';
      if (!sshIdentityVerified) pushHealthReason = !client ? 'ssh_target_unverified'
        : login ? 'ssh_owner_mismatch' : 'ssh_auth_failed';
    } else if (sshRemote) {
      pushHealth = 'warning';
      pushHealthReason = 'ssh_target_unverified';
    } else if (remoteHost) {
      pushHealth = 'ok';
    }

    return storeCache({
      ...(repo ? { repo } : {}),
      ...(branch ? { branch } : {}),
      ...(commit ? { commit } : {}),
      ...baseDrift,
      dirty,
      ...(remoteHost ? { remoteHost } : {}),
      ...(ghUser ? { ghUser } : {}),
      ...(sshCommandConfigured ? { sshCommandConfigured: true } : {}),
      pushTransport,
      ...(githubSsh || (adoPush && sshRemote) ? { sshIdentityVerified } : {}),
      pushHealth,
      canGitPush: pushHealth === 'ok',
      ...(adoPush ? { canCreatePr: false } : {}),
      ...(pushHealthReason ? { pushHealthReason: pushHealthReason.slice(0, 160) } : {}),
    });
  })();

  if (!useSharedCache) return inspectTask;
  gitInspectInflight.set(cacheKey, inspectTask);
  try {
    return await inspectTask;
  } finally {
    if (gitInspectInflight.get(cacheKey) === inspectTask) {
      gitInspectInflight.delete(cacheKey);
    }
  }
}

export function defaultManagedReposRoot(env = process.env) {
  const explicit = String(
    (env && (env.WEB_AGENT_HUB_MANAGED_REPOS_ROOT || env.DSH_HUB_MANAGED_REPOS_ROOT || env.COPILOT_HUB_MANAGED_REPOS_ROOT)) || '',
  ).trim();
  if (explicit) return path.resolve(explicit);
  return path.join(os.homedir(), '.web-agent-hub', 'repos');
}

function managedRegistryPath(managedRoot) {
  return path.join(path.resolve(managedRoot), 'workspaces.json');
}

export function loadManagedWorkspaces(managedRoot = defaultManagedReposRoot()) {
  const regPath = managedRegistryPath(managedRoot);
  try {
    const raw = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw.filter((item) => item && typeof item === 'object' && item.workspaceId && item.path);
  } catch {
    return [];
  }
}

export function registerManagedWorkspace(managedRoot, entry) {
  const root = path.resolve(managedRoot);
  fs.mkdirSync(root, { recursive: true });
  const existing = loadManagedWorkspaces(root);
  const targetNorm = path.resolve(entry.path).toLowerCase();
  const next = existing.filter((item) => {
    try {
      return path.resolve(item.path).toLowerCase() !== targetNorm && item.workspaceId !== entry.workspaceId;
    } catch {
      return true;
    }
  });
  next.push({
    workspaceId: String(entry.workspaceId).slice(0, 80),
    title: String(entry.title || entry.repo || path.basename(entry.path)).slice(0, 60),
    path: path.resolve(entry.path).slice(0, 260),
    repo: parseAdoGitRepo(entry.repo)?.repo || String(entry.repo || '').toLowerCase().slice(0, 120),
    registeredAt: new Date().toISOString(),
  });
  const regPath = managedRegistryPath(root);
  const tmpPath = `${regPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(next.slice(-50), null, 2), 'utf8');
  fs.renameSync(tmpPath, regPath);
  return next;
}

function normalizePathKey(p) {
  if (!p) return '';
  try {
    return fs.realpathSync(p).toLowerCase();
  } catch {
    return path.resolve(p).toLowerCase();
  }
}

export async function mapWithConcurrency(items, concurrency, mapper) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(list.length, Math.trunc(Number(concurrency) || 4)));
  const results = new Array(list.length);
  let cursor = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (cursor < list.length) {
      const idx = cursor++;
      results[idx] = await mapper(list[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function mergeManagedWorkspacesIntoTree(tree, {
  managedRoot = defaultManagedReposRoot(),
  maxWorkspaces = 20,
  inspectOpts = {},
  concurrency = 4,
} = {}) {
  const list = Array.isArray(tree) ? [...tree] : [];
  const seenPaths = new Set();
  for (const ws of list) {
    if (ws && ws.path) {
      seenPaths.add(normalizePathKey(ws.path));
    }
  }
  const managed = loadManagedWorkspaces(managedRoot);
  const candidates = [];
  for (const item of managed) {
    if (list.length + candidates.length >= maxWorkspaces) break;
    if (!item.path || !fs.existsSync(item.path)) continue;
    const key = normalizePathKey(item.path);
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);
    candidates.push(item);
  }
  const inspected = await mapWithConcurrency(
    candidates,
    concurrency,
    async (item) => {
      const git = await inspectGitWorkspace(item.path, inspectOpts);
      return {
        workspaceId: String(item.workspaceId).slice(0, 80),
        title: String(item.title || item.repo || path.basename(item.path)).slice(0, 60),
        path: String(item.path).slice(0, 260),
        managed: true,
        ...(git ? { git } : {}),
        sessions: [],
      };
    },
  );
  list.push(...inspected);
  return list;
}

function isPathInsideRoot(rootDir, targetDir) {
  const rel = path.relative(rootDir, targetDir);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function execGitAsync(execFileImpl, args, { cwd = undefined, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    execFileImpl(
      resolveGitExecutable(),
      args,
      {
        ...(cwd ? { cwd } : {}),
        timeout: timeoutMs,
        windowsHide: true,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || stdout || err.message || 'git command failed').trim().slice(0, 400);
          reject(new Error(detail));
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
  });
}

/**
 * Clones a validated Git repository into the controlled managed root directory.
 * - Never overwrites an existing local working tree or runs `git pull`.
 * - Reuses local `git`/`gh` credentials on the host (zero tokens stored in cloud).
 * - Registers the workspace in `<managedRoot>/workspaces.json` so heartbeats include it immediately.
 */
export async function cloneManagedRepo({
  url = '',
  repo = '',
  ref = '',
  managedRoot = defaultManagedReposRoot(),
  execFileImpl = execFile,
  execFileSyncImpl = execFileSync,
  timeoutMs = 120000,
} = {}) {
  const spec = normalizeGitRepoInput({ url: url || repo, ref });
  if (!spec) {
    throw new Error('缺少有效的仓库地址。');
  }

  const root = path.resolve(managedRoot);
  fs.mkdirSync(root, { recursive: true });
  const realRoot = fs.realpathSync(root);

  // A bounded digest fits Windows paths and IDs even for long, space-encoded names.
  const adoDigest = isAdoGitHost(spec.host) && createHash('sha256').update(spec.repo).digest('hex');
  const subParts = adoDigest ? [ADO_HOST, adoDigest] : spec.host === 'github.com'
    ? [spec.owner.toLowerCase(), spec.name.toLowerCase()]
    : [spec.host, spec.owner.toLowerCase(), spec.name.toLowerCase()];
  const targetDir = path.resolve(realRoot, ...subParts);
  for (let dir = targetDir; dir !== realRoot; dir = path.dirname(dir)) {
    if (!isPathInsideRoot(realRoot, dir) || (fs.existsSync(dir) && !isPathInsideRoot(realRoot, fs.realpathSync(dir)))) {
      throw new Error('安全策略拦截：目标克隆路径越出托管根目录。');
    }
  }

  const workspaceId = adoDigest ? `managed:ado:${adoDigest}` : `managed:${spec.repo}`.slice(0, 80);

  if (fs.existsSync(targetDir)) {
    const existingGit = await inspectGitWorkspace(targetDir, { cacheTtlMs: 0, execFileSyncImpl });
    if (existingGit && existingGit.repo === spec.repo) {
      registerManagedWorkspace(realRoot, {
        workspaceId,
        title: spec.repo,
        path: targetDir,
        repo: spec.repo,
      });
      return {
        alreadyExisted: true,
        workspace: {
          workspaceId,
          title: spec.repo,
          path: targetDir,
          managed: true,
          git: existingGit,
          sessions: [],
        },
      };
    }
    const entries = fs.readdirSync(targetDir);
    if (entries.length > 0) {
      throw new Error(`托管目录 ${targetDir} 已存在非空内容且不匹配仓库 ${spec.repo}，为保护本地现场已中止克隆。`);
    }
  }

  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  await execGitAsync(execFileImpl, ['clone', '--', spec.url, targetDir], { timeoutMs });

  if (spec.ref) {
    // Only checkout requested ref on a freshly cloned repo
    try {
      await execGitAsync(execFileImpl, ['-C', targetDir, 'checkout', '--', spec.ref], { timeoutMs: 30000 });
    } catch {
      // If checkout by branch/commit fails, keep default branch and surface actual branch/commit in git metadata
    }
  }

  clearGitInspectCache(targetDir);
  const git = await inspectGitWorkspace(targetDir, { cacheTtlMs: 0, execFileSyncImpl });
  registerManagedWorkspace(realRoot, {
    workspaceId,
    title: spec.repo,
    path: targetDir,
    repo: spec.repo,
  });

  return {
    alreadyExisted: false,
    workspace: {
      workspaceId,
      title: spec.repo,
      path: targetDir,
      managed: true,
      ...(git ? { git } : {}),
      sessions: [],
    },
  };
}
