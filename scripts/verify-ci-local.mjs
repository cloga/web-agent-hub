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
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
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
const runParallel = isFastNonBrowser && ciEnv.HUB_LOCAL_CI_SERIAL !== '1';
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
  'agent-risk-tier.test.mjs',
  'ci-workflow.test.mjs',
  'local-ci-lock.test.mjs',
  'repo-guardrails.test.mjs',
  'verify-ci-local-parallel.test.mjs',
  'verify-fast.test.mjs',
]);

const activeChildren = new Set();
const trackedRoots = new Map(); // pid -> startedAtMs (retained even if launcher exits before grandchildren)
const ciTreeToken = `wah-ci-${process.pid}-${crypto.randomUUID()}`;
let trackedRootsVersion = 0;
let lastCleanedVersion = -1;
let stageExitCode;
let abortTriggeredByFailure = false;
const controller = new AbortController();
let signalExitCode = 0;
let activeCleanupPromise = null;

function buildWindowsTreeStopScript(roots) {
  const entries = roots
    .filter((entry) => Number.isInteger(entry.pid) && entry.pid > 0 && Number.isFinite(entry.startedAtMs))
    .map((entry) => `@{ Pid = ${entry.pid}; MinUtcMs = ${Math.max(0, Math.floor(entry.startedAtMs) - 2000)} }`)
    .join(', ');
  if (!entries) return '';
  const safeToken = `WAH_CI_TREE_TOKEN=${ciTreeToken}`;
  const selfPid = process.pid;
  return [
    `$roots = @(${entries})`,
    `$tokenNeedle = '${safeToken}'`,
    `$runnerPid = ${selfPid}`,
    '$pebReady = $false',
    'try {',
    '  Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'public static class WahPebEnv {',
    '  [StructLayout(LayoutKind.Sequential)] struct PBI { public IntPtr R1; public IntPtr PebBase; public IntPtr R2; public IntPtr R3; public IntPtr Pid; public IntPtr R4; }',
    '  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);',
    '  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);',
    '  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);',
    '  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, ref PBI pbi, int len, out int retLen);',
    '  public static bool HasToken(int pid, string needle) {',
    '    if (IntPtr.Size != 8) return false;',
    '    IntPtr h = OpenProcess(0x0410u, false, pid);',
    '    if (h == IntPtr.Zero) return false;',
    '    try {',
    '      PBI pbi = new PBI(); int retLen;',
    '      if (NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(typeof(PBI)), out retLen) != 0 || pbi.PebBase == IntPtr.Zero) return false;',
    '      byte[] ptrBuf = new byte[8]; IntPtr n;',
    '      if (!ReadProcessMemory(h, IntPtr.Add(pbi.PebBase, 0x20), ptrBuf, 8, out n)) return false;',
    '      IntPtr procParams = (IntPtr)BitConverter.ToInt64(ptrBuf, 0);',
    '      if (procParams == IntPtr.Zero) return false;',
    '      if (!ReadProcessMemory(h, IntPtr.Add(procParams, 0x80), ptrBuf, 8, out n)) return false;',
    '      IntPtr envPtr = (IntPtr)BitConverter.ToInt64(ptrBuf, 0);',
    '      if (envPtr == IntPtr.Zero) return false;',
    '      if (!ReadProcessMemory(h, IntPtr.Add(procParams, 0x3F0), ptrBuf, 8, out n)) return false;',
    '      long rawSize = BitConverter.ToInt64(ptrBuf, 0);',
    '      int size = (int)Math.Min(Math.Max(rawSize, 0L), 262144L);',
    '      if (size <= 0) return false;',
    '      byte[] envBuf = new byte[size];',
    '      if (!ReadProcessMemory(h, envPtr, envBuf, size, out n) || n.ToInt64() <= 0) return false;',
    '      return Encoding.Unicode.GetString(envBuf, 0, (int)n.ToInt64()).Contains(needle);',
    '    } catch { return false; } finally { CloseHandle(h); }',
    '  }',
    '}',
    '"@ -ErrorAction Stop',
    '  $pebReady = $true',
    '} catch { $pebReady = $false }',
    '$seedPids = [System.Collections.Generic.HashSet[int]]::new()',
    '$minUtcMs = [long]::MaxValue',
    'foreach ($r in $roots) { [void]$seedPids.Add([int]$r.Pid); if ([long]$r.MinUtcMs -lt $minUtcMs) { $minUtcMs = [long]$r.MinUtcMs } }',
    '$cutoffUtc = [DateTimeOffset]::FromUnixTimeMilliseconds($minUtcMs).UtcDateTime',
    'for ($round = 0; $round -lt 8; $round++) {',
    '  $procs = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, CreationDate)',
    '  $byParent = @{}; $liveById = @{}',
    '  foreach ($p in $procs) {',
    '    $id = [int]$p.ProcessId; $ppid = [int]$p.ParentProcessId',
    '    $liveById[$id] = $p',
    '    if (-not $byParent.ContainsKey($ppid)) { $byParent[$ppid] = [System.Collections.Generic.List[int]]::new() }',
    '    $byParent[$ppid].Add($id)',
    '  }',
    '  if ($pebReady) {',
    '    foreach ($p in $procs) {',
    '      $id = [int]$p.ProcessId',
    '      if ($id -eq $PID -or $id -eq $runnerPid) { continue }',
    '      if ($null -ne $p.CreationDate -and $p.CreationDate.ToUniversalTime() -ge $cutoffUtc) {',
    '        if ([WahPebEnv]::HasToken($id, $tokenNeedle)) { [void]$seedPids.Add($id) }',
    '      }',
    '    }',
    '  }',
    '  $queue = [System.Collections.Generic.Queue[int]]::new()',
    '  $visited = [System.Collections.Generic.HashSet[int]]::new()',
    '  foreach ($s in $seedPids) { if ($s -ne $PID -and $s -ne $runnerPid -and $visited.Add($s)) { $queue.Enqueue($s) } }',
    '  $targets = [System.Collections.Generic.List[int]]::new()',
    '  while ($queue.Count -gt 0) {',
    '    $cur = $queue.Dequeue()',
    '    if ($cur -eq $PID -or $cur -eq $runnerPid) { continue }',
    '    if ($liveById.ContainsKey($cur)) {',
    '      $proc = $liveById[$cur]',
    '      if ($null -ne $proc.CreationDate -and $proc.CreationDate.ToUniversalTime() -ge $cutoffUtc) {',
    '        $targets.Add($cur); [void]$seedPids.Add($cur)',
    '      } else { continue }',
    '    }',
    '    if ($byParent.ContainsKey($cur)) {',
    '      foreach ($childId in $byParent[$cur]) {',
    '        if ($childId -eq $PID -or $childId -eq $runnerPid) { continue }',
    '        $childProc = $liveById[$childId]',
    '        if ($null -ne $childProc -and $null -ne $childProc.CreationDate -and $childProc.CreationDate.ToUniversalTime() -ge $cutoffUtc) {',
    '          if ($visited.Add($childId)) { $queue.Enqueue($childId) }',
    '        }',
    '      }',
    '    }',
    '  }',
    '  if ($targets.Count -eq 0) { break }',
    '  foreach ($id in $targets) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }',
    '  $deadline = [DateTime]::UtcNow.AddMilliseconds(2000)',
    '  while ([DateTime]::UtcNow -lt $deadline) {',
    '    $stillAlive = $false',
    '    foreach ($id in $targets) { if (Get-Process -Id $id -ErrorAction SilentlyContinue) { $stillAlive = $true; break } }',
    '    if (-not $stillAlive) { break }',
    '    Start-Sleep -Milliseconds 30',
    '  }',
    '  Start-Sleep -Milliseconds 40',
    '}',
  ].join('\n');
}

async function stopWindowsProcessTrees(roots) {
  const script = buildWindowsTreeStopScript(roots);
  if (!script) return;
  await new Promise((resolve) => {
    let stderr = '';
    const stopper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    stopper.stderr.on('data', (chunk) => { stderr += chunk; });
    stopper.on('error', (error) => {
      console.error('[verify-ci-local] Could not stop CI stage tree:', error.message);
      resolve();
    });
    stopper.on('close', (code) => {
      if (code) console.error(`[verify-ci-local] Stage-tree cleanup exited with ${code}.${stderr ? ` ${stderr.trim()}` : ''}`);
      resolve();
    });
  });
}

async function stopPosixProcessTrees(roots, signal) {
  const pids = roots.map((entry) => entry.pid).filter((pid) => Number.isInteger(pid) && pid > 0);
  if (!pids.length) return;
  const sendToGroups = (sig) => {
    for (const pid of pids) {
      try { process.kill(-pid, sig); } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
  };
  sendToGroups(signal || 'SIGTERM');
  const deadline = Date.now() + 5000;
  let escalated = false;
  while (Date.now() < deadline) {
    let anyAlive = false;
    for (const pid of pids) {
      try {
        process.kill(-pid, 0);
        anyAlive = true;
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    if (!anyAlive) return;
    if (!escalated && Date.now() > deadline - 3000) {
      escalated = true;
      sendToGroups('SIGKILL');
    }
    await sleep(30);
  }
}

function stopTrackedTrees(signal = 'SIGTERM') {
  if (activeCleanupPromise && lastCleanedVersion === trackedRootsVersion) {
    return activeCleanupPromise;
  }
  const targetVersion = trackedRootsVersion;
  lastCleanedVersion = targetVersion;
  const run = async () => {
    const roots = [...trackedRoots.entries()].map(([pid, startedAtMs]) => ({ pid, startedAtMs }));
    if (!roots.length) return;
    if (process.platform === 'win32') await stopWindowsProcessTrees(roots);
    else await stopPosixProcessTrees(roots, signal);
  };
  activeCleanupPromise = (activeCleanupPromise || Promise.resolve()).then(run, run);
  return activeCleanupPromise;
}

function interrupt(signal) {
  if (!signalExitCode) signalExitCode = signal === 'SIGINT' ? 130 : 143;
  controller.abort();
  if (trackedRoots.size > 0) void stopTrackedTrees(signal);
}
const onSigint = () => interrupt('SIGINT');
const onSigterm = () => interrupt('SIGTERM');
process.once('SIGINT', onSigint);
process.once('SIGTERM', onSigterm);

function createStageCoordinator(stageOrder) {
  let headIndex = 0;
  const slots = new Map(stageOrder.map((number) => [number, {
    number,
    done: false,
    chunks: [],
    timing: '',
  }]));

  function writeChunk(chunk) {
    if (chunk.stream === 'stderr') process.stderr.write(chunk.data);
    else process.stdout.write(chunk.data);
  }

  function flushSlot(slot) {
    if (!slot.chunks.length) return;
    for (const chunk of slot.chunks) writeChunk(chunk);
    slot.chunks.length = 0;
  }

  function advanceHead() {
    while (headIndex < stageOrder.length) {
      const slot = slots.get(stageOrder[headIndex]);
      flushSlot(slot);
      if (!slot.done) break;
      headIndex += 1;
    }
  }

  return {
    emit(number, stream, data) {
      const slot = slots.get(number);
      if (!slot) {
        writeChunk({ stream, data });
        return;
      }
      if (stageOrder[headIndex] === number) {
        flushSlot(slot);
        writeChunk({ stream, data });
      } else {
        slot.chunks.push({ stream, data });
      }
    },
    complete(number, timing) {
      const slot = slots.get(number);
      if (!slot) return;
      slot.timing = timing;
      slot.done = true;
      advanceHead();
    },
    flushAll() {
      for (const number of stageOrder) {
        flushSlot(slots.get(number));
      }
    },
    orderedTimings() {
      return stageOrder.map((number) => slots.get(number).timing).filter(Boolean);
    },
  };
}

let activeCoordinator = null;

function emitStageLog(stageNumber, message) {
  if (activeCoordinator && stageNumber !== undefined) {
    activeCoordinator.emit(stageNumber, 'stdout', `${message}\n`);
  } else {
    console.log(message);
  }
}

async function runNode(args, env = ciEnv, stageNumber) {
  controller.signal.throwIfAborted();
  const buffered = Boolean(activeCoordinator && stageNumber !== undefined);
  await new Promise((resolve, reject) => {
    const startedAtMs = Date.now();
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: { ...env, WAH_CI_TREE_TOKEN: ciTreeToken },
      stdio: buffered ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      detached: process.platform !== 'win32',
    });
    activeChildren.add(child);
    if (child.pid) {
      trackedRoots.set(child.pid, startedAtMs);
      trackedRootsVersion += 1;
    }
    if (buffered) {
      child.stdout.on('data', (data) => activeCoordinator.emit(stageNumber, 'stdout', data));
      child.stderr.on('data', (data) => activeCoordinator.emit(stageNumber, 'stderr', data));
    }
    if (controller.signal.aborted) {
      void stopTrackedTrees(signalExitCode === 130 ? 'SIGINT' : 'SIGTERM');
    }
    child.once('error', (error) => {
      activeChildren.delete(child);
      reject(error);
    });
    child.once('close', (code, signal) => {
      activeChildren.delete(child);
      if (code === 0) resolve();
      else {
        if (stageExitCode === undefined && !signalExitCode && !abortTriggeredByFailure) {
          stageExitCode = code;
        }
        reject(new Error(`CI command failed (${signal || code}): node ${args.join(' ')}`));
      }
    });
  });
}

async function stage(number, label, check) {
  emitStageLog(number, `\n=== [${number}/6] ${label} ===`);
  const started = performance.now();
  let timing = '';
  try {
    await check();
  } finally {
    timing = `[${number}/6] ${label}: ${((performance.now() - started) / 1000).toFixed(2)}s`;
    if (activeCoordinator) activeCoordinator.complete(number, timing);
    else timings.push(timing);
  }
}

let stubRoot = '';
let dshTestHome = '';
let workerTestHome = '';
let lock;
let hadFailure = false;
try {
  lock = await acquireLocalCiLock({ cwd: root, signal: controller.signal, pool: isFastNonBrowser ? 'fast' : 'browser' });
  controller.signal.throwIfAborted();

  const apiUnits = wants('api', 'api-web-contracts', 'api-page-context');
  const apiBrowser = wants('browser', 'browser-suites');
  const browserProbes = wants('browser', 'browser-probes');
  const browserAuth = wants('browser', 'browser-auth');
  const browserSuites = wants('browser', 'browser-suites');

  const runStage1 = async () => {
    await stage(1, apiUnits ? 'API unit tests' : 'API browser test', async () => {
      const hasAzureFn = fs.existsSync(path.join(root, 'api', 'node_modules', '@azure', 'functions'));
      const apiEnv = { ...ciEnv };
      if (!hasAzureFn) {
        stubRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-azure-stub-'));
        const azFnDir = path.join(stubRoot, '@azure', 'functions');
        fs.mkdirSync(azFnDir, { recursive: true });
        fs.writeFileSync(path.join(azFnDir, 'index.js'), 'module.exports = { app: { http() {} } };\n', 'utf8');
        apiEnv.NODE_PATH = apiEnv.NODE_PATH ? `${stubRoot}${path.delimiter}${apiEnv.NODE_PATH}` : stubRoot;
        emitStageLog(1, '[verify-ci-local] api/node_modules/@azure/functions not found; using temporary offline stub.');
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
      await runNode([...testArgs, ...filter, ...files], apiEnv, 1);
    });
  };

  const runStage2 = async () => {
    await stage(2, 'Build & verify DSH plugin contract', async () => {
      const plugin = path.join(root, 'adapters', 'dsh-plugin');
      // Both pools can rebuild the same lib/ when invoked from one checkout.
      const buildLock = await acquireLocalCiLock({
        lockDir: path.join(plugin, 'node_modules', '.cache', 'wah-ci-dsh-build.lock'),
        args: [],
        env: {},
        signal: controller.signal,
        cwd: root,
        log: (text) => emitStageLog(2, text),
      });
      try {
        await runNode([path.join(plugin, 'scripts', 'build.mjs')], ciEnv, 2);
        await runNode([path.join(plugin, 'scripts', 'verify-dsh-contract.mjs')], ciEnv, 2);
      } finally {
        buildLock.release();
      }
    });
  };

  // Default adapter workspace discovery must not read the operator's managed repositories.
  const runStage3 = async () => {
    await stage(3, 'DSH plugin unit tests', async () => {
      dshTestHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-dsh-test-home-'));
      await runNode([...testArgs, ...listTests('adapters/dsh-plugin/test', '.test.mjs')], {
        ...ciEnv, HOME: dshTestHome, USERPROFILE: dshTestHome,
        WEB_AGENT_HUB_MANAGED_REPOS_ROOT: path.join(dshTestHome, 'repos'),
      }, 3);
    });
  };

  const runStage4 = async () => {
    await stage(4, 'Copilot worker unit tests', async () => {
      workerTestHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-worker-test-home-'));
      await runNode([...testArgs, ...listTests('adapters/copilot-worker/test', '.test.mjs')], {
        ...ciEnv,
        HOME: workerTestHome,
        USERPROFILE: workerTestHome,
        COPILOT_WORKER_REPO_ROOT: '',
        COPILOT_WORKER_RUNTIME_DIR: path.join(workerTestHome, 'runtime'),
      }, 4);
    });
  };

  const runStage5 = async () => {
    await stage(5, 'Verify Web mobile-first UX invariants', async () => {
      await runNode([path.join(root, 'scripts', 'verify-web-mobile.mjs'), ...(!browserProbes ? ['--static-only'] : [])], ciEnv, 5);
      if (browserProbes) await runNode([path.join(root, 'scripts', 'verify-post-deploy-ux.mjs')], ciEnv, 5);
    });
  };

  const runStage6 = async () => {
    await stage(6, 'Repository and Web tests', async () => {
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
        await runNode([...testArgs, ...tests], testEnv, 6);
      }
      if (wants('guardrails', 'repo-contract')) {
        await runNode([path.join(root, 'scripts', 'verify-repo-guardrails.mjs')], ciEnv, 6);
      }
    });
  };

  const lanes = [];
  if (apiUnits || apiBrowser) lanes.push({ stages: [1], run: runStage1 });
  if (wants('adapters')) {
    lanes.push({ stages: [2, 3], run: async () => { await runStage2(); await runStage3(); } });
    lanes.push({ stages: [4], run: runStage4 });
  }
  if (wants('web') || browserProbes) lanes.push({ stages: [5], run: runStage5 });
  if (wants('web', 'guardrails', 'repo-contract', 'web-api-contracts') || browserAuth || browserSuites) {
    lanes.push({ stages: [6], run: runStage6 });
  }

  if (runParallel && lanes.length > 1) {
    const stageOrder = lanes.flatMap((lane) => lane.stages);
    activeCoordinator = createStageCoordinator(stageOrder);
    let firstError = null;
    try {
      await Promise.all(lanes.map(async (lane) => {
        try {
          await lane.run();
        } catch (error) {
          if (!firstError) {
            firstError = error;
            if (!signalExitCode) {
              abortTriggeredByFailure = true;
              controller.abort();
              void stopTrackedTrees('SIGTERM');
            }
          }
        }
      }));
    } finally {
      activeCoordinator.flushAll();
      timings.push(...activeCoordinator.orderedTimings());
      activeCoordinator = null;
    }
    if (firstError) throw firstError;
  } else {
    for (const lane of lanes) {
      await lane.run();
    }
  }

  console.log(`\n[verify-ci-local] ${selection ? 'SELECTED CHECKS PASSED.' : 'ALL 6 CI STAGES PASSED.'}`);
} catch (error) {
  hadFailure = true;
  console.error(`[verify-ci-local] ${signalExitCode ? 'Interrupted.' : error.message}`);
  process.exitCode = signalExitCode || (selection && stageExitCode) || 1;
} finally {
  // Always ensure all stage descendants have exited before deleting temp dirs or releasing locks.
  if ((signalExitCode || hadFailure) && trackedRoots.size > 0) {
    await stopTrackedTrees(signalExitCode === 130 ? 'SIGINT' : 'SIGTERM');
  } else if (activeCleanupPromise) {
    await activeCleanupPromise;
  }
  if (activeChildren.size > 0) {
    await Promise.all([...activeChildren].map((child) => new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('close', () => resolve());
    })));
  }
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
