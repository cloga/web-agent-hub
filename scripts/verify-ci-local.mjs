#!/usr/bin/env node
/**
 * Local 6-stage CI runner matching `.github/workflows/ci.yml`:
 *   1. API unit tests (`api/test/*.test.js`) — uses a temporary `@azure/functions`
 *      registration stub automatically when `api/node_modules/@azure/functions` is
 *      absent (e.g. offline or npm-restricted hosts).
 *   2. DSH plugin build & contract verification
 *   3. DSH plugin unit tests (`adapters/dsh-plugin/test/*.test.mjs`)
 *   4. Copilot worker unit tests (`adapters/copilot-worker/test/*.test.mjs`)
 *   5. Web mobile-first UX / CSP / cache-busting and Playwright UX probe
 *   6. Repository guardrail tests, release integrity, and adapter versions
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { acquireLocalCiLock } from './lib/local-ci-lock.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const major = Number(String(process.versions.node || '0').split('.')[0]);
if (!Number.isFinite(major) || major < 22) {
  console.error(`[verify-ci-local] Requires Node.js >= 22 (current: v${process.versions.node}).`);
  process.exit(1);
}

function listTests(dirRel, suffix) {
  const dir = path.join(root, dirRel);
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(suffix))
    .sort()
    .map((f) => path.join(dir, f));
}

function resolveEnvWithGit(baseEnv = process.env) {
  if (process.platform !== 'win32') return baseEnv;
  const pathKey = Object.keys(baseEnv).find((k) => k.toLowerCase() === 'path') || 'Path';
  const currentPath = String(baseEnv[pathKey] || '');
  const hasGitOnPath = currentPath
    .split(path.delimiter)
    .filter(Boolean)
    .some((dir) => fs.existsSync(path.join(dir, 'git.exe')));
  if (hasGitOnPath) return baseEnv;

  const localAppData = baseEnv.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [];
  if (fs.existsSync(localAppData)) {
    for (const entry of fs.readdirSync(localAppData)) {
      if (!entry.startsWith('github-copilot-git-')) continue;
      const cmdDir = path.join(localAppData, entry, 'cmd');
      if (fs.existsSync(path.join(cmdDir, 'git.exe'))) {
        const mtime = fs.statSync(path.join(cmdDir, 'git.exe')).mtimeMs;
        candidates.push({ dir: cmdDir, mtime });
      }
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  const fallbackDirs = [
    ...candidates.map((c) => c.dir),
    'C:\\Program Files\\Git\\cmd',
    'C:\\Program Files (x86)\\Git\\cmd',
  ];
  const gitDir = fallbackDirs.find((dir) => fs.existsSync(path.join(dir, 'git.exe')));
  if (!gitDir) return baseEnv;
  console.log(`[verify-ci-local] git not in PATH; prepending ${gitDir}`);
  return { ...baseEnv, [pathKey]: `${gitDir}${path.delimiter}${currentPath}` };
}

const ciEnv = resolveEnvWithGit(process.env);
const selection = process.argv.find((arg) => arg.startsWith('--fast-stages='));
const selected = new Set(selection?.slice('--fast-stages='.length).split(','));
if ([...selected].some((check) => ![
  'api', 'api-web-contracts', 'api-page-context', 'adapters', 'web',
  'browser', 'browser-probes', 'browser-auth', 'browser-suites',
  'guardrails', 'repo-contract', 'web-api-contracts',
].includes(check))) {
  console.error(`[verify-ci-local] Invalid check selection: ${selection}`);
  process.exit(2);
}
const wants = (...checks) => !selection || checks.some((check) => selected.has(check));
const wantsBrowser = wants('browser', 'browser-probes', 'browser-auth', 'browser-suites');
const isFastNonBrowser = Boolean(selection && !wantsBrowser);
const testConcurrency = isFastNonBrowser ? Math.min(4, Math.max(1, Math.floor(os.availableParallelism() / 2))) : 1;
const testArgs = ['--test', `--test-concurrency=${testConcurrency}`];
const apiBrowserTest = 'chat-rendering.test.js';
const authBrowserTest = 'github-auth-ui.test.mjs';
const apiWebContracts = [apiBrowserTest, 'passkey.test.js', 'queue-manager.test.js'];
const webApiContracts = new Set(['decision-inbox.test.mjs', 'werewolf-moderator.test.mjs']);
const browserPrefix = 'real browser:';
const timings = [];
const browserTests = new Set([
  'decision-inbox-cleanup-ui.test.mjs',
  authBrowserTest,
  'post-deploy-ux-probe.test.mjs',
  'sandbox-rpg-browser.test.mjs',
  'super-master-memory-ui.test.mjs',
  'super-master-reasoning-ui.test.mjs',
]);
const harnessTests = new Set([
  'agent-risk-tier.test.mjs', 'local-ci-lock.test.mjs', 'repo-guardrails.test.mjs', 'verify-fast.test.mjs',
]);

let activeChild;
let stageExitCode;
const controller = new AbortController();
let signalExitCode = 0;
function interrupt(signal) {
  signalExitCode = signal === 'SIGINT' ? 130 : 143;
  controller.abort();
  if (!activeChild) return;
  // Keep the slot until the entire stage tree has stopped, not just its launcher.
  if (process.platform === 'win32') {
    const pid = activeChild.pid;
    if (!pid) return;
    const script = `function Stop-CiTree([int]$processId) {
      Get-CimInstance Win32_Process -Filter "ParentProcessId = $processId" | ForEach-Object { Stop-CiTree $_.ProcessId }
      if (Get-Process -Id $processId -ErrorAction SilentlyContinue) { Stop-Process -Id $processId -Force -ErrorAction Stop }
    }; Stop-CiTree ${pid}`;
    const stopper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'inherit' });
    stopper.on('error', (error) => console.error('[verify-ci-local] Could not stop CI stage tree:', error.message));
    stopper.on('close', (code) => {
      if (code) console.error(`[verify-ci-local] Stage-tree cleanup exited with ${code}.`);
    });
  } else {
    try { process.kill(-activeChild.pid, signal); } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
}
const onSigint = () => interrupt('SIGINT');
const onSigterm = () => interrupt('SIGTERM');
process.once('SIGINT', onSigint);
process.once('SIGTERM', onSigterm);

async function runNode(args, env = ciEnv) {
  controller.signal.throwIfAborted();
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: 'inherit', detached: process.platform !== 'win32' });
    activeChild = child;
    child.once('error', reject);
    child.once('close', (code, signal) => {
      activeChild = null;
      if (code === 0) resolve();
      else {
        stageExitCode = code;
        reject(new Error(`CI command failed (${signal || code}): node ${args.join(' ')}`));
      }
    });
  });
}

async function stage(number, label, check) {
  console.log(`\n=== [${number}/6] ${label} ===`);
  const started = performance.now();
  try {
    await check();
  } finally {
    timings.push(`[${number}/6] ${label}: ${((performance.now() - started) / 1000).toFixed(2)}s`);
  }
}

let stubRoot = '';
let dshTestHome = '';
let workerTestHome = '';
let lock;
try {
  lock = await acquireLocalCiLock({ cwd: root, signal: controller.signal, pool: isFastNonBrowser ? 'fast' : 'browser' });
  controller.signal.throwIfAborted();
  const apiUnits = wants('api', 'api-web-contracts', 'api-page-context');
  const apiBrowser = wants('browser', 'browser-suites');
  if (apiUnits || apiBrowser) await stage(1, apiUnits ? 'API unit tests' : 'API browser test', async () => {
    const hasAzureFn = fs.existsSync(path.join(root, 'api', 'node_modules', '@azure', 'functions'));
    const apiEnv = { ...ciEnv };
    if (!hasAzureFn) {
      stubRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-azure-stub-'));
      const azFnDir = path.join(stubRoot, '@azure', 'functions');
      fs.mkdirSync(azFnDir, { recursive: true });
      fs.writeFileSync(path.join(azFnDir, 'index.js'), 'module.exports = { app: { http() {} } };\n', 'utf8');
      apiEnv.NODE_PATH = apiEnv.NODE_PATH ? `${stubRoot}${path.delimiter}${apiEnv.NODE_PATH}` : stubRoot;
      console.log('[verify-ci-local] api/node_modules/@azure/functions not found; using temporary offline stub.');
    }
    const filter = !apiUnits ? [`--test-name-pattern=^${browserPrefix}`]
      : !apiBrowser ? [`--test-skip-pattern=^${browserPrefix}`] : [];
    const files = [];
    if (wants('api')) files.push(...listTests('api/test', '.test.js'));
    else {
      const names = new Set(wants('api-web-contracts') ? apiWebContracts : []);
      if (wants('api-page-context')) names.add('page-context.test.js');
      if (apiBrowser) names.add(apiBrowserTest);
      files.push(...[...names].map((file) => path.join(root, 'api', 'test', file)));
    }
    await runNode([...testArgs, ...filter, ...files], apiEnv);
  });

  if (wants('adapters')) await stage(2, 'Build & verify DSH plugin contract', async () => {
    const plugin = path.join(root, 'adapters', 'dsh-plugin');
    // Both pools can rebuild the same lib/ when invoked from one checkout.
    const buildLock = await acquireLocalCiLock({
      lockDir: path.join(plugin, 'node_modules', '.cache', 'wah-ci-dsh-build.lock'),
      args: [],
      env: {},
      signal: controller.signal,
      cwd: root,
    });
    try {
      await runNode([path.join(plugin, 'scripts', 'build.mjs')]);
      await runNode([path.join(plugin, 'scripts', 'verify-dsh-contract.mjs')]);
    } finally {
      buildLock.release();
    }
  });

  // Default adapter workspace discovery must not read the operator's managed repositories.
  if (wants('adapters')) await stage(3, 'DSH plugin unit tests', async () => {
    dshTestHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-dsh-test-home-'));
    await runNode([...testArgs, ...listTests('adapters/dsh-plugin/test', '.test.mjs')], {
      ...ciEnv, HOME: dshTestHome, USERPROFILE: dshTestHome,
      WEB_AGENT_HUB_MANAGED_REPOS_ROOT: path.join(dshTestHome, 'repos'),
    });
  });

  if (wants('adapters')) await stage(4, 'Copilot worker unit tests', async () => {
    workerTestHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-worker-test-home-'));
    await runNode([...testArgs, ...listTests('adapters/copilot-worker/test', '.test.mjs')], {
      ...ciEnv,
      HOME: workerTestHome,
      USERPROFILE: workerTestHome,
      COPILOT_WORKER_REPO_ROOT: '',
      COPILOT_WORKER_RUNTIME_DIR: path.join(workerTestHome, 'runtime'),
    });
  });

  const browserProbes = wants('browser', 'browser-probes');
  if (wants('web') || browserProbes) await stage(5, 'Verify Web mobile-first UX invariants', async () => {
    await runNode([path.join(root, 'scripts', 'verify-web-mobile.mjs'), ...(!browserProbes ? ['--static-only'] : [])]);
    if (browserProbes) await runNode([path.join(root, 'scripts', 'verify-post-deploy-ux.mjs')]);
  });

  const browserAuth = wants('browser', 'browser-auth');
  const browserSuites = wants('browser', 'browser-suites');
  if (wants('web', 'guardrails', 'repo-contract', 'web-api-contracts') || browserAuth || browserSuites) await stage(6, 'Repository and Web tests', async () => {
    const tests = listTests('scripts/test', '.test.mjs').filter((file) => {
      const name = path.basename(file);
      if (browserTests.has(name)) return name === authBrowserTest ? browserAuth : browserSuites;
      if (harnessTests.has(name)) return wants('guardrails');
      return wants('web') || (wants('web-api-contracts') && webApiContracts.has(name));
    });
    if (wants('web')) tests.push(...listTests('web', '.test.mjs'));
    if (tests.length) {
      // Harness tests launch their own CI runners with independent lock settings.
      const testEnv = { ...ciEnv };
      for (const key of Object.keys(testEnv)) {
        if (key.toUpperCase().startsWith('HUB_LOCAL_CI_')) delete testEnv[key];
      }
      await runNode([...testArgs, ...tests], testEnv);
    }
    if (wants('guardrails', 'repo-contract')) await runNode([path.join(root, 'scripts', 'verify-repo-guardrails.mjs')]);
  });

  console.log(`\n[verify-ci-local] ${selection ? 'SELECTED CHECKS PASSED.' : 'ALL 6 CI STAGES PASSED.'}`);
} catch (error) {
  console.error(`[verify-ci-local] ${signalExitCode ? 'Interrupted.' : error.message}`);
  process.exitCode = signalExitCode || (selection && stageExitCode) || 1;
} finally {
  if (timings.length) console.log(`\n[verify-ci-local] Stage timings:\n${timings.join('\n')}`);
  try {
    if (stubRoot) fs.rmSync(stubRoot, { recursive: true, force: true });
    if (workerTestHome) fs.rmSync(workerTestHome, { recursive: true, force: true });
  } finally {
    lock?.release();
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  }
  if (dshTestHome) {
    fs.rmSync(dshTestHome, { recursive: true, force: true });
  }
}
