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
import { spawn, spawnSync } from 'node:child_process';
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

let cachedMainWorktreeNodeModules;
function resolveMainWorktreeNodeModules(env = process.env) {
  if (cachedMainWorktreeNodeModules) return cachedMainWorktreeNodeModules;
  cachedMainWorktreeNodeModules = { root: '', api: '' };
  const probe = spawnSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: root,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (probe.status !== 0 || !probe.stdout) return cachedMainWorktreeNodeModules;
  const commonGitDir = path.resolve(root, probe.stdout.trim());
  const mainRepoRoot = path.basename(commonGitDir).toLowerCase() === '.git'
    ? path.dirname(commonGitDir)
    : '';
  if (!mainRepoRoot || path.resolve(mainRepoRoot) === path.resolve(root)) {
    return cachedMainWorktreeNodeModules;
  }
  const mainRootModules = path.join(mainRepoRoot, 'node_modules');
  const mainApiModules = path.join(mainRepoRoot, 'api', 'node_modules');
  cachedMainWorktreeNodeModules = {
    root: fs.existsSync(mainRootModules) ? mainRootModules : '',
    api: fs.existsSync(mainApiModules) ? mainApiModules : '',
  };
  return cachedMainWorktreeNodeModules;
}

function resolveCiEnv(baseEnv = process.env) {
  const withGit = resolveEnvWithGit(baseEnv);
  if (fs.existsSync(path.join(root, 'node_modules'))) return withGit;
  const mainModules = resolveMainWorktreeNodeModules(withGit);
  if (!mainModules.root) return withGit;
  const existing = withGit.NODE_PATH ? [withGit.NODE_PATH] : [];
  return { ...withGit, NODE_PATH: [mainModules.root, ...existing].join(path.delimiter) };
}

const ciEnv = resolveCiEnv(process.env);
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
const apiFilesArg = process.argv.find((arg) => arg.startsWith('--local-api-files='));
const planArg = process.argv.find((arg) => arg.startsWith('--local-api-plan='));
const localApiFiles = apiFilesArg?.slice('--local-api-files='.length).split(',');
let apiPlan;
let planSnapshot;
let receiptRunner;
if (apiFilesArg || planArg) {
  try {
    const { apiPlanSnapshot, isCi, receiptTest, runWithApiReceipt } = await import('./lib/local-ci-api-receipt.mjs');
    if (selection !== '--fast-stages=api' || isCi(ciEnv) || !localApiFiles?.length ||
        localApiFiles.some((file) => !/^[\w-]+\.test\.js$/.test(file)) ||
        new Set(localApiFiles).size !== localApiFiles.length) throw new Error('invalid local-only API file selection');
    apiPlan = JSON.parse(planArg?.slice('--local-api-plan='.length) ?? 'null');
    const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
    const inputPattern = /^api\/(?:test\/(?:fixtures\/[\w-]+\.json|[\w-]+\.test\.js)|src\/(?:functions|lib)\/[\w-]+\.js)$/;
    if (![apiPlan?.head, apiPlan?.baseline, apiPlan?.mergeBase].every((id) => oid.test(id)) ||
        typeof apiPlan.baselineRef !== 'string' || apiPlan.baselineRef.startsWith('-') ||
        !/^[a-f0-9]{64}$/.test(apiPlan.stamp) ||
        !/^[a-f0-9]{64}$/.test(apiPlan.inputsDigest) ||
        (apiPlan.graph === true ? apiPlan.receipt || apiPlan.inputs !== undefined
          : apiPlan.graph !== undefined || !Array.isArray(apiPlan.inputs) ||
            !apiPlan.inputs.every((file) => inputPattern.test(file)) ||
            !localApiFiles.every((file) => apiPlan.inputs.includes(`api/test/${file}`))) ||
        typeof apiPlan.force !== 'boolean' || typeof apiPlan.receipt !== 'boolean' ||
        !Array.isArray(apiPlan.args) || !apiPlan.args.every((arg) => typeof arg === 'string') ||
        (apiPlan.receipt && (localApiFiles.length !== 1 || localApiFiles[0] !== receiptTest))) {
      throw new Error('invalid local API plan');
    }
    planSnapshot = apiPlanSnapshot;
    receiptRunner = runWithApiReceipt;
  } catch (error) {
    console.error(`[verify-ci-local] ${error.message}`);
    process.exit(2);
  }
}
const wantsBrowser = wants('browser', 'browser-probes', 'browser-auth', 'browser-suites');
const isFastNonBrowser = Boolean(selection && !wantsBrowser);
const runParallel = isFastNonBrowser && ciEnv.HUB_LOCAL_CI_SERIAL !== '1';
const testConcurrency = isFastNonBrowser ? Math.min(4, Math.max(1, Math.floor(os.availableParallelism() / 2))) : 1;
const testArgs = ['--test', `--test-concurrency=${testConcurrency}`];
const apiBrowserTest = 'chat-rendering.test.js';
const browserAuthTests = new Set([
  'github-auth-ui.test.mjs',
  'sidebar-navigation-browser.test.mjs',
  'super-master-memory-ui.test.mjs',
  'super-master-reasoning-ui.test.mjs',
]);
const apiWebContracts = [apiBrowserTest, 'passkey.test.js', 'queue-manager.test.js'];
const webApiContracts = new Set(['decision-inbox.test.mjs', 'werewolf-moderator.test.mjs']);
const browserPrefix = 'real browser:';
const timings = [];
const browserTests = new Set([
  ...browserAuthTests,
  'decision-inbox-cleanup-ui.test.mjs',
  'post-deploy-ux-probe.test.mjs',
  'pr-metrics-browser.test.mjs',
  'tool-telemetry-browser.test.mjs',
  'sandbox-rpg-browser.test.mjs',
  'web-pwa-ux-browser.test.mjs',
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
const tokenKey = 'WAH_CI_TREE_TOKEN=';
const tokenNeedle = `:${ciTreeToken}:`;
const inheritedTokens = (process.env.WAH_CI_TREE_TOKEN ?? '').split(':').filter(Boolean);
const childTreeTokens = `:${[...inheritedTokens, ciTreeToken].join(':')}:`;
let trackedRootsVersion = 0;
let lastCleanedVersion = -1;
let stageExitCode;
let abortTriggeredByFailure = false;
let firstFailureMessage = '';
const controller = new AbortController();
let signalExitCode = 0;
let activeCleanupPromise = null;

function buildWindowsTreeStopScript(roots) {
  const cutoff = Math.min(...roots.map(({ startedAtMs }) => startedAtMs)) - 2000;
  const selfPid = process.pid;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$cutoffUtc = [DateTimeOffset]::FromUnixTimeMilliseconds(${cutoff}).UtcDateTime`,
    `$tokenNeedle = '${tokenNeedle}'`,
    `$runnerPid = ${selfPid}`,
    '  Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'public static class WahPebEnv {',
    '  [StructLayout(LayoutKind.Sequential)] struct PBI { public IntPtr R1; public IntPtr PebBase; public IntPtr R2; public IntPtr R3; public IntPtr Pid; public IntPtr R4; }',
    '  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);',
    '  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);',
    '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint exitCode);',
    '  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint milliseconds);',
    '  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);',
    '  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, ref PBI pbi, int len, out int retLen);',
    '  public static bool StopTagged(int pid, string needle) {',
    '    if (IntPtr.Size != 8) return false;',
    '    IntPtr h = OpenProcess(0x100411u, false, pid);',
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
    '      foreach (string entry in Encoding.Unicode.GetString(envBuf, 0, (int)n.ToInt64()).Split((char)0)) {',
    '        if (entry.StartsWith("WAH_CI_TREE_TOKEN=", StringComparison.Ordinal) && entry.IndexOf(needle, StringComparison.Ordinal) >= 0) {',
    '          bool signalled = TerminateProcess(h, 1);',
    '          int error = signalled ? 0 : Marshal.GetLastWin32Error();',
    '          if (WaitForSingleObject(h, signalled ? 0xffffffffu : 2000u) != 0) throw new InvalidOperationException("Could not stop a tagged CI stage process (Win32 " + error + ").");',
    '          return true;',
    '        }',
    '      }',
    '      return false;',
    '    } finally { CloseHandle(h); }',
    '  }',
    '}',
    '"@ -ErrorAction Stop',
    'if ([IntPtr]::Size -ne 8) { throw "Stage-tree cleanup requires 64-bit PowerShell." }',
    '$emptyPasses = 0',
    'for ($round = 0; $emptyPasses -lt 2; $round++) {',
    '  $found = $false',
    '  foreach ($p in (Get-CimInstance Win32_Process -ErrorAction Stop)) {',
    '    $id = [int]$p.ProcessId',
    '    if ($id -eq $PID -or $id -eq $runnerPid) { continue }',
    '    if ($null -ne $p.CreationDate -and $p.CreationDate.ToUniversalTime() -ge $cutoffUtc) {',
    '      if ([WahPebEnv]::StopTagged($id, $tokenNeedle)) { $found = $true }',
    '    }',
    '  }',
    '  if ($found) { $emptyPasses = 0 } else { $emptyPasses++ }',
    '  if ($round -eq 12 -and $emptyPasses -lt 2) { [Console]::Error.WriteLine("Still waiting for CI stage trees; retaining the lock and temp directories.") }',
    '  Start-Sleep -Milliseconds 40',
    '}',
  ].join('\n');
}

async function stopWindowsProcessTrees(roots) {
  const script = buildWindowsTreeStopScript(roots);
  await new Promise((resolve, reject) => {
    const stopper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['ignore', 'ignore', 'inherit'],
      windowsHide: true,
    });
    stopper.on('error', reject);
    stopper.on('close', (code) => code === 0 ? resolve() : reject(new Error(`Windows stage-tree cleanup exited with ${code}.`)));
  });
}

function hasTreeToken(field) {
  return field.startsWith(tokenKey) && field.includes(tokenNeedle);
}

function* liveLinuxTreeMembers(groups) {
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^[1-9]\d*$/.test(entry) || Number(entry) === process.pid) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const [state, , group] = fields;
      if (state === 'Z' || state === 'X') continue;
      // A detached descendant has its own process group but inherits this run's token.
      if (groups.has(Number(group)) || fs.readFileSync(`/proc/${entry}/environ`, 'utf8').split('\0').some(hasTreeToken)) {
        yield { pid: Number(entry), identity: `${entry}:${fields[19]}` };
      }
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
}

function* liveMacTreeMembers(groups) {
  const result = spawnSync('/bin/ps', [
    '-Eww', '-x', '-U', String(process.getuid()),
    '-o', 'pid=', '-o', 'pgid=', '-o', 'state=', '-o', 'lstart=', '-o', 'command=',
  ], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    throw new Error('Could not inspect macOS CI stage processes.', { cause: result.error });
  }
  for (const line of result.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
    if (!match) continue;
    const [, pid, group, state, started, command] = match;
    if (Number(pid) === process.pid || state.startsWith('Z')) continue;
    if (groups.has(Number(group)) || command.split(/\s+/).some(hasTreeToken)) {
      yield { pid: Number(pid), identity: `${pid}:${started}` };
    }
  }
}

async function stopTaggedProcessTrees(groups, signal, liveMembers) {
  const started = Date.now();
  const sent = new Map();
  let emptyPasses = 0;
  let warned = false;
  while (emptyPasses < 2) {
    const sig = Date.now() - started < 2000 ? signal : 'SIGKILL';
    const members = [...liveMembers(groups)];
    for (const { pid, identity } of members) {
      if (sent.get(identity) === sig) continue;
      try { process.kill(pid, sig); } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
      sent.set(identity, sig);
    }
    // Rescan after an empty snapshot in case a descendant was being spawned.
    emptyPasses = members.length ? 0 : emptyPasses + 1;
    if (!warned && emptyPasses < 2 && Date.now() - started >= 5000) {
      warned = true;
      console.error('[verify-ci-local] Still waiting for CI stage trees; retaining the lock and temp directories.');
    }
    await sleep(30);
  }
}

async function stopPosixProcessTrees(roots, signal) {
  const pids = roots.map((entry) => entry.pid).filter((pid) => Number.isInteger(pid) && pid > 0);
  if (!pids.length) return;
  if (process.platform === 'linux') return stopTaggedProcessTrees(new Set(pids), signal, liveLinuxTreeMembers);
  if (process.platform === 'darwin') return stopTaggedProcessTrees(new Set(pids), signal, liveMacTreeMembers);
  const sendToGroups = (sig) => {
    for (const pid of pids) {
      try { process.kill(-pid, sig); } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
  };
  sendToGroups(signal || 'SIGTERM');
  const started = Date.now();
  let escalated = false;
  let warned = false;
  while (true) {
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
    if (!escalated && Date.now() - started >= 2000) {
      escalated = true;
      sendToGroups('SIGKILL');
    }
    if (!warned && Date.now() - started >= 5000) {
      warned = true;
      console.error('[verify-ci-local] Still waiting for CI stage trees; retaining the lock and temp directories.');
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
  activeCleanupPromise = (activeCleanupPromise || Promise.resolve()).then(run).catch((error) => {
    fs.writeSync(2, `[verify-ci-local] Cleanup could not be verified; retaining the lock and temp directories: ${error.message}\n`);
    process.exit(process.exitCode || signalExitCode || stageExitCode || 1);
  });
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
  const coordinator = stageNumber !== undefined ? activeCoordinator : null;
  const buffered = Boolean(coordinator);
  await new Promise((resolve, reject) => {
    const startedAtMs = Date.now();
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: { ...env, WAH_CI_TREE_TOKEN: childTreeTokens },
      stdio: buffered ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      detached: process.platform !== 'win32',
    });
    activeChildren.add(child);
    if (child.pid) {
      trackedRoots.set(child.pid, startedAtMs);
      trackedRootsVersion += 1;
    }
    if (buffered) {
      child.stdout.on('data', (data) => coordinator.emit(stageNumber, 'stdout', data));
      child.stderr.on('data', (data) => coordinator.emit(stageNumber, 'stderr', data));
    }
    if (controller.signal.aborted) {
      void stopTrackedTrees(signalExitCode === 130 ? 'SIGINT' : 'SIGTERM');
    }
    child.once('error', (error) => {
      activeChildren.delete(child);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      if (code !== 0 && !signalExitCode && !abortTriggeredByFailure) {
        stageExitCode = code;
        abortTriggeredByFailure = true;
        firstFailureMessage = `CI command failed (${signal || code}): node ${args.join(' ')}`;
        controller.abort();
        // Descendants may hold the stdio pipes open after the launcher exits.
        void stopTrackedTrees();
      }
    });
    child.once('close', (code, signal) => {
      activeChildren.delete(child);
      if (code === 0) resolve();
      else reject(new Error(`CI command failed (${signal || code}): node ${args.join(' ')}`));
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
let stackchanTestHome = '';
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
      const filter = !apiUnits ? [`--test-name-pattern=^${browserPrefix}`]
        : !apiBrowser ? [`--test-skip-pattern=^${browserPrefix}`] : [];
      const files = [];
      if (localApiFiles) files.push(...localApiFiles.map((file) => path.join(root, 'api', 'test', file)));
      else if (wants('api')) files.push(...listTests('api/test', '.test.js'));
      else {
        const names = new Set(wants('api-web-contracts') ? apiWebContracts : []);
        if (wants('api-page-context')) names.add('page-context.test.js');
        if (apiBrowser) names.add(apiBrowserTest);
        files.push(...[...names].map((file) => path.join(root, 'api', 'test', file)));
      }
      const command = [...testArgs, ...filter, ...files];
      const report = (message) => emitStageLog(1, message);
      const before = apiPlan && planSnapshot(root, ciEnv, apiPlan);
      const assertStable = () => {
        if (apiPlan && planSnapshot(root, ciEnv, apiPlan, { duringExecution: true }) !== before) {
          throw new Error('API inputs changed during execution; rerun verification.');
        }
      };
      const run = async () => {
        const apiEnv = { ...ciEnv };
        const extraNodePaths = [];
        const mainRepoNodeModules = resolveMainWorktreeNodeModules();
        if (mainRepoNodeModules.root && !fs.existsSync(path.join(root, 'node_modules'))) {
          extraNodePaths.push(mainRepoNodeModules.root);
        }
        if (mainRepoNodeModules.api && !fs.existsSync(path.join(root, 'api', 'node_modules'))) {
          extraNodePaths.push(mainRepoNodeModules.api);
        }
        const hasAzureFn = fs.existsSync(path.join(root, 'api', 'node_modules', '@azure', 'functions'))
          || (mainRepoNodeModules.api && fs.existsSync(path.join(mainRepoNodeModules.api, '@azure', 'functions')));
        if (!hasAzureFn) {
          stubRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-azure-stub-'));
          const azFnDir = path.join(stubRoot, '@azure', 'functions');
          fs.mkdirSync(azFnDir, { recursive: true });
          fs.writeFileSync(path.join(azFnDir, 'index.js'), 'module.exports = { app: { http() {} } };\n', 'utf8');
          extraNodePaths.unshift(stubRoot);
          report('[verify-ci-local] api/node_modules/@azure/functions not found; using temporary offline stub.');
        }
        if (extraNodePaths.length > 0) {
          const existing = apiEnv.NODE_PATH ? [apiEnv.NODE_PATH] : [];
          apiEnv.NODE_PATH = [...extraNodePaths, ...existing].join(path.delimiter);
        }
        await runNode(command, apiEnv, 1);
        assertStable();
      };
      if (apiPlan?.receipt) {
        await receiptRunner({ root, env: ciEnv, context: apiPlan, command, signal: controller.signal, log: report, run });
        assertStable();
      } else {
        await run();
        if (localApiFiles) report(`[verify-fast] API test files: ran=${files.length} reused=0`);
      }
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
    await stage(4, 'Copilot worker, StackChan & camera unit tests', async () => {
      workerTestHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-worker-test-home-'));
      const deviceTests = [
        ...(fs.existsSync(path.join(root, 'adapters/stackchan-gateway/test')) ? listTests('adapters/stackchan-gateway/test', '.test.mjs') : []),
        ...(fs.existsSync(path.join(root, 'adapters/camera-device/test')) ? listTests('adapters/camera-device/test', '.test.mjs') : []),
      ];
      const stage4TestArgs = runParallel && deviceTests.length
        ? ['--test', `--test-concurrency=${Math.max(1, Math.floor(testConcurrency / 2))}`]
        : testArgs;
      const runCopilot = () => runNode([...stage4TestArgs, ...listTests('adapters/copilot-worker/test', '.test.mjs')], {
        ...ciEnv,
        HOME: workerTestHome,
        USERPROFILE: workerTestHome,
        COPILOT_WORKER_REPO_ROOT: '',
        COPILOT_WORKER_RUNTIME_DIR: path.join(workerTestHome, 'runtime'),
      }, 4);
      if (!deviceTests.length) { await runCopilot(); return; }
      stackchanTestHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-stackchan-test-home-'));
      const deviceEnv = { ...ciEnv, HOME: stackchanTestHome, USERPROFILE: stackchanTestHome };
      for (const k of Object.keys(deviceEnv)) if (k.toUpperCase().startsWith('STACKCHAN_')) delete deviceEnv[k];
      const runDevice = () => runNode([...stage4TestArgs, ...deviceTests], deviceEnv, 4);
      if (runParallel) {
        let firstErr = null;
        await Promise.all([runCopilot, runDevice].map(async (run) => {
          try { await run(); } catch (err) {
            if (!firstErr) {
              firstErr = err;
              if (!signalExitCode) { abortTriggeredByFailure = true; controller.abort(); void stopTrackedTrees('SIGTERM'); }
            }
          }
        }));
        if (firstErr) throw firstErr;
      } else { await runCopilot(); await runDevice(); }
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
        if (browserTests.has(name)) return browserAuthTests.has(name) ? browserAuth : browserSuites;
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
  console.error(`[verify-ci-local] ${signalExitCode ? 'Interrupted.' : (firstFailureMessage || error.message)}`);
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
    if (stackchanTestHome) fs.rmSync(stackchanTestHome, { recursive: true, force: true });
  } finally {
    lock?.release();
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  }
  if (dshTestHome) {
    fs.rmSync(dshTestHome, { recursive: true, force: true });
  }
}
