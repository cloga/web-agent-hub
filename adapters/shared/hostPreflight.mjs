import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { resolveGhExecutable, resolveGitExecutable } from './gitExec.mjs';
import { normalizeGitRepoInput } from './gitRepo.mjs';
import { githubChildEnvironment, resolveGitHubProfile, resolveGitHubProfileForRepo } from './githubAuth.mjs';

// The worker deadline includes startup and all local checks, not five seconds per command.
const PREFLIGHT_MS = 5000;
const PIPE_PROBE_MS = 3000;
const GITHUB_API_MS = 5000;
const PIPE_FAILURE_CODES = new Set(['EPERM', 'EACCES', 'ETIMEDOUT', 'ENOENT']);
const FILE_FAILURE_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM']);
const failure = (reason) => ({ ok: false, reason });
const processOptions = (timeout) => ({
  timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  encoding: 'utf8', maxBuffer: 16384, killSignal: 'SIGKILL',
});

export function probeSpawnPipe({ execFileSyncImpl = execFileSync, timeoutMs = PIPE_PROBE_MS } = {}) {
  try {
    const output = execFileSyncImpl(process.execPath, ['-e', 'process.stdout.write("ok")'], processOptions(timeoutMs));
    return output === 'ok' ? { ok: true } : failure('spawn_invalid_output');
  } catch (error) {
    return failure(PIPE_FAILURE_CODES.has(error.code) ? `spawn_${error.code.toLowerCase()}` : 'spawn_failed');
  }
}

// Only ENOENT on the local version probe means we could not find the CLI.
export function ghVersionFailureReason(error) {
  if (error?.code === 'ENOENT') return 'gh_unavailable';
  return PIPE_FAILURE_CODES.has(error?.code) ? `github_${error.code.toLowerCase()}` : 'github_api_failed';
}

export function probePlaywrightBrowser(manifestPath, { env = process.env, platform = process.platform, homeDir = os.homedir() } = {}) {
  if (!manifestPath) return failure('playwright_unavailable');
  try {
    let coreManifest = manifestPath;
    if (path.basename(path.dirname(manifestPath)) !== 'playwright-core') {
      const require = createRequire(manifestPath);
      const playwright = path.basename(path.dirname(manifestPath)) === 'playwright'
        ? require : createRequire(require.resolve('playwright/package.json'));
      coreManifest = playwright.resolve('playwright-core/package.json');
    }
    const coreDir = path.dirname(coreManifest);
    const { browsers } = JSON.parse(fs.readFileSync(path.join(coreDir, 'browsers.json'), 'utf8'));
    const cacheHome = platform === 'win32' ? env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local')
      : platform === 'darwin' ? path.join(homeDir, 'Library', 'Caches') : env.XDG_CACHE_HOME || path.join(homeDir, '.cache');
    const browsersPath = env.PLAYWRIGHT_BROWSERS_PATH;
    const cache = browsersPath === '0' ? path.join(coreDir, '.local-browsers')
      : browsersPath ? path.resolve(env.INIT_CWD || process.cwd(), browsersPath) : path.join(cacheHome, 'ms-playwright');
    for (const browser of browsers) {
      if (!['chromium', 'chromium-headless-shell'].includes(browser.name) || !/^\d+$/.test(browser.revision)) continue;
      const shell = browser.name === 'chromium-headless-shell';
      const candidates = platform === 'win32'
        ? (shell ? ['chrome-win/headless_shell.exe', 'chrome-headless-shell-win64/chrome-headless-shell.exe'] : ['chrome-win/chrome.exe', 'chrome-win64/chrome.exe'])
        : platform === 'darwin'
          ? (shell ? ['chrome-mac/headless_shell', 'chrome-headless-shell-mac-x64/chrome-headless-shell', 'chrome-headless-shell-mac-arm64/chrome-headless-shell']
            : ['chrome-mac/Chromium.app/Contents/MacOS/Chromium', 'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'])
          : (shell ? ['chrome-linux/headless_shell', 'chrome-headless-shell-linux64/chrome-headless-shell'] : ['chrome-linux/chrome', 'chrome-linux64/chrome']);
      for (const candidate of candidates) {
        const file = path.join(cache, `${browser.name.replaceAll('-', '_')}-${browser.revision}`, candidate);
        try {
          if (!fs.statSync(file).isFile()) continue;
          fs.accessSync(file, fs.constants.X_OK);
          return { ok: true };
        } catch (error) {
          if (!FILE_FAILURE_CODES.has(error.code)) throw error;
        }
      }
    }
    return failure('browser_binary_missing');
  } catch (error) {
    if (FILE_FAILURE_CODES.has(error.code) || error.code === 'MODULE_NOT_FOUND') return failure('browser_binary_missing');
    return failure('browser_probe_failed');
  }
}

export function probeGitHubApi({ ghBinary, env = process.env, configDir, execFileSyncImpl = execFileSync }) {
  const childEnv = configDir ? githubChildEnvironment(configDir, env) : { ...env, GH_PROMPT_DISABLED: '1' };
  for (const key of Object.keys(childEnv)) {
    if (['GH_DEBUG', 'GH_FORCE_TTY'].includes(key.toUpperCase())) delete childEnv[key];
  }
  try {
    const output = execFileSyncImpl(ghBinary, ['api', '--hostname', 'github.com', '--include', '--silent', '/rate_limit'], {
      ...processOptions(GITHUB_API_MS), env: childEnv,
    });
    return /^HTTP\/[\d.]+\s+2\d\d\b/m.test(output) ? { ok: true } : failure('github_api_failed');
  } catch (error) {
    if (PIPE_FAILURE_CODES.has(error.code)) return failure(`github_${error.code.toLowerCase()}`);
    const headers = String(error.stdout || '');
    const diagnostics = String(error.stderr || '');
    const status = /^HTTP\/[\d.]+\s+(\d{3})\b/m.exec(headers)?.[1]
      || /\bHTTP (\d{3})\b/.exec(diagnostics)?.[1];
    if (status === '429' || (status === '403' && (/^x-ratelimit-remaining:\s*0\s*$/im.test(headers)
      || /^retry-after:\s*\d+/im.test(headers) || /rate limit/i.test(diagnostics)))) {
      return { ok: true, reason: 'rate_limited' };
    }
    if (status === '401') return failure('github_unauthorized');
    if (status === '403') return failure('github_forbidden');
    if (/i\/o timeout|context deadline exceeded|TLS handshake timeout|Client\.Timeout exceeded/i.test(diagnostics)) return failure('github_etimedout');
    if (/no such host|could not resolve host|ENOTFOUND|EAI_AGAIN/i.test(diagnostics)) return failure('github_dns_failed');
    if (/connection refused|ECONNREFUSED|actively refused/i.test(diagnostics)) return failure('github_connection_refused');
    if (/\btls:|\bx509:|certificate verify/i.test(diagnostics)) return failure('github_tls_failed');
    return failure('github_api_failed');
  }
}

export function needsTurnPreflight({ executionMode, taskType, workOrderId, isSuperMasterAsk } = {}) {
  return !isSuperMasterAsk && !['readonly', 'no_tools'].includes(executionMode)
    && !['research', 'review', 'readonly', 'ask'].includes(taskType)
    && Boolean(taskType || workOrderId);
}

export function workspacePreflightReason(error) {
  return ['ENOENT', 'ENOTDIR'].includes(error?.code) ? 'workspace_missing'
    : ['EACCES', 'EPERM'].includes(error?.code) ? 'workspace_unreadable' : '';
}

export function hasGitWorkspace(workspaceDir) {
  let directory = path.resolve(workspaceDir);
  while (!fs.existsSync(path.join(directory, '.git'))) {
    const parent = path.dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
  return true;
}

function checkTurnLocally({ workspaceDir, githubTaskContext, repo, githubBindings, githubProfileOptions, deadline },
  execFileSyncImpl, env) {
  try {
    if (!workspaceDir) return failure('workspace_missing');
    fs.opendirSync(workspaceDir).closeSync();
  } catch (error) {
    return failure(workspacePreflightReason(error) || 'workspace_unreadable');
  }
  const options = (timeout = PREFLIGHT_MS) => ({ ...processOptions(Math.max(1, Math.min(timeout, deadline - Date.now()))), cwd: workspaceDir, env });
  const pipe = probeSpawnPipe({ execFileSyncImpl, timeoutMs: options(PIPE_PROBE_MS).timeout });
  if (!pipe.ok) return pipe;
  let git;
  try {
    git = resolveGitExecutable({ env });
    if (!/^git version \d+\./.test(execFileSyncImpl(git, ['--version'], options()))) return failure('git_unavailable');
  } catch {
    return failure('git_unavailable');
  }
  if (!repo && !githubTaskContext && hasGitWorkspace(workspaceDir)) {
    try {
      repo = String(execFileSyncImpl(git, ['remote', 'get-url', 'origin'], options())).trim();
    } catch (error) {
      // Git exits 2 for no origin and 128 outside a repository.
      if (![2, 128].includes(error.status)) return failure('git_workspace_unavailable');
    }
  }
  let profileId;
  let configDir;
  try {
    repo = githubTaskContext?.repo || repo;
    profileId = githubTaskContext?.profileId || (repo && resolveGitHubProfileForRepo(repo, githubBindings, githubProfileOptions));
    if (!profileId) return { ok: true, githubTaskContext: null };
    const spec = normalizeGitRepoInput(repo);
    if (spec?.host !== 'github.com') return failure('github_profile_unavailable');
    repo = spec.repo;
    ({ configDir } = resolveGitHubProfile(profileId, githubProfileOptions));
    fs.opendirSync(configDir).closeSync();
  } catch {
    return failure('github_profile_unavailable');
  }
  try {
    const { command } = resolveGhExecutable({ env });
    if (!/^gh version \d+\./.test(execFileSyncImpl(command, ['--version'], {
      ...options(), env: githubChildEnvironment(configDir, env),
    }))) return failure(ghVersionFailureReason());
  } catch (error) {
    return failure(ghVersionFailureReason(error));
  }
  return { ok: true, githubTaskContext: { profileId, configDir, repo } };
}

export async function runTurnPreflight(input, { execFileSyncImpl = execFileSync, env = process.env } = {}) {
  if (!needsTurnPreflight(input)) return { ok: true };
  const deadline = Date.now() + PREFLIGHT_MS;
  if (execFileSyncImpl !== execFileSync) return checkTurnLocally({ ...input, deadline }, execFileSyncImpl, env);
  return new Promise((resolve) => {
    let worker;
    try {
      worker = new Worker(new URL('./hostPreflight.mjs', import.meta.url), {
        workerData: { turnPreflight: { ...input, deadline } }, env,
      });
    } catch {
      resolve(failure('preflight_worker_unavailable'));
      return;
    }
    const timer = setTimeout(() => {
      resolve(failure('preflight_timeout'));
      void worker.terminate();
    }, Math.max(0, deadline - Date.now()));
    const finish = (result) => {
      clearTimeout(timer);
      resolve(result);
    };
    worker.once('message', finish);
    worker.once('error', () => finish(failure('preflight_worker_unavailable')));
    worker.once('exit', () => finish(failure('preflight_worker_unavailable')));
  });
}

if (!isMainThread && workerData?.turnPreflight) {
  parentPort.postMessage(checkTurnLocally(workerData.turnPreflight, execFileSync, process.env));
}
