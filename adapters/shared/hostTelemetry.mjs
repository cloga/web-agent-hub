import { execFile } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, opendir, readFile, rm, stat, statfs, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { resolveGitExecutable } from './gitExec.mjs';

const SAMPLE_INTERVAL_MS = 15_000;
const SAMPLE_TTL_MS = 60_000;
const WORKTREE_INTERVAL_MS = 45_000;
const PROBE_TIMEOUT_MS = 2_000;
const EVENT_LOOP_LAG_RESOLUTION_MS = 20;
const EVENT_LOOP_LAG_MAX_MS = 60_000;
const WORKER_KIND = 'web-agent-hub:host-load';
const UNKNOWN = 'unknown';
const NO_DISK = Object.freeze({ diskFreePct: null, diskFreeGb: null });
const WORKSPACE_LIMIT = 12;
const monotonicMs = () => Number(process.hrtime.bigint() / 1_000_000n);
const bucket = (part, total) => Math.round((part / total) * 10) * 10;
const runGit = promisify(execFile);
const localPaths = (values) => [...new Set(values.filter((value) => typeof value === 'string' && value.trim())
  .map((value) => path.resolve(value)))].slice(0, WORKSPACE_LIMIT);

function boundedProbe(read) {
  let pending;
  return () => {
    // Filesystem calls may outlive their deadline; do not pile up calls to an unavailable volume.
    if (pending) return Promise.resolve(null);
    const controller = new AbortController();
    pending = Promise.resolve().then(() => read(controller.signal)).catch(() => null).finally(() => { pending = null; });
    return new Promise((resolve) => {
      const timer = setTimeout(() => { controller.abort(); resolve(null); }, PROBE_TIMEOUT_MS);
      pending.then((value) => { clearTimeout(timer); resolve(value); });
    });
  };
}

export async function readWorkspaceDisk(candidates, readStats = statfs, signal) {
  for (const workspace of new Set(candidates)) {
    signal?.throwIfAborted();
    try {
      const { bsize, blocks, bavail } = await readStats(workspace);
      if ([bsize, blocks, bavail].every(Number.isFinite) && bsize > 0 && blocks > 0 && bavail >= 0 && bavail <= blocks) {
        return { diskFreePct: 100 * bavail / blocks, diskFreeGb: bavail * bsize / (1024 ** 3) };
      }
    } catch (error) {
      if (!isMissing(error) && !['EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  return NO_DISK;
}

const isMissing = (error) => ['ENOENT', 'ENOTDIR'].includes(error.code);
const belowRoot = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return Boolean(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

async function hasGitMarker(dir) {
  try {
    const marker = await lstat(path.join(dir, '.git'));
    return marker.isFile() || marker.isDirectory();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

export async function hasWorkspaceGitMarker(workspace) {
  let dir = path.resolve(workspace);
  try {
    if (!(await stat(dir)).isDirectory()) return false;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
  for (;;) {
    if (await hasGitMarker(dir)) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

export async function countOrphanWorktrees({
  workspaces = [], roots = [], git, signal = AbortSignal.timeout(PROBE_TIMEOUT_MS), gitEnv = {},
}) {
  const repos = new Set();
  let inspectedDirectory = false;
  const openWorkspace = async (dir) => {
    try {
      return await opendir(dir);
    } catch (error) {
      if (isMissing(error)) return null; // Stale workspace paths and uncreated optional roots are normal.
      throw error;
    }
  };
  for (const dir of workspaces) {
    signal.throwIfAborted();
    if (await hasGitMarker(dir)) {
      repos.add(dir);
    } else {
      const handle = await openWorkspace(dir);
      if (handle) {
        await handle.close();
        inspectedDirectory = true;
      }
    }
  }
  const pendingDirs = roots.map((dir) => ({ dir, depth: 0 }));
  let entriesLeft = 160;
  for (let scanned = 0; pendingDirs.length && scanned < 64 && repos.size < WORKSPACE_LIMIT; scanned++) {
    signal.throwIfAborted();
    const { dir, depth } = pendingDirs.shift();
    if (await hasGitMarker(dir)) { repos.add(dir); continue; }
    if (depth >= 3 || entriesLeft <= 0) continue;
    const handle = await openWorkspace(dir);
    if (!handle) continue;
    inspectedDirectory = true;
    for await (const entry of handle) {
      signal.throwIfAborted();
      if (entriesLeft-- <= 0) break;
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        pendingDirs.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
      }
    }
  }
  const orphans = new Set();
  let verified = false;
  const listWorktrees = async (repo) => {
    signal.throwIfAborted();
    try {
      const { stdout } = await runGit(git, ['-C', repo, 'worktree', 'list', '--porcelain', '-z'], {
        encoding: 'utf8', env: gitEnv, signal, timeout: PROBE_TIMEOUT_MS, maxBuffer: 128 * 1024, windowsHide: true,
      });
      return stdout;
    } catch (error) {
      signal.throwIfAborted();
      if (typeof error.code === 'number') return null; // One unusable checkout does not hide the rest.
      throw error;
    }
  };
  const checkouts = [...repos];
  if (!checkouts.length) return inspectedDirectory ? 0 : null;
  for (let i = 0; i < checkouts.length; i += 4) {
    const batch = checkouts.slice(i, i + 4);
    const results = await Promise.all(batch.map(listWorktrees));
    for (const [j, stdout] of results.entries()) {
      if (stdout === null) continue;
      verified = true;
      const scopedRoots = [...roots, path.join(batch[j], '.worktrees')];
      for (const entry of stdout.split('\0\0')) {
        const [worktree, ...flags] = entry.split('\0');
        if (!worktree.startsWith('worktree ') || !flags.some((flag) => /^prunable(?: |$)/.test(flag))
          || flags.some((flag) => /^locked(?: |$)/.test(flag))) continue;
        const dir = path.normalize(worktree.slice('worktree '.length));
        if (path.isAbsolute(dir) && scopedRoots.some((root) => belowRoot(root, dir))) {
          orphans.add(process.platform === 'win32' ? dir.toLowerCase() : dir);
          if (orphans.size === 100) return orphans.size;
        }
      }
    }
  }
  return verified ? orphans.size : null;
}

async function loadMachineSeed(file) {
  try {
    return await readFile(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, randomBytes(32), { flag: 'wx', mode: 0o600 });
    // Publish a complete seed without overwriting one won by another adapter.
    await link(tmp, file).catch((error) => { if (error.code !== 'EEXIST') throw error; });
  } finally {
    await rm(tmp, { force: true });
  }
  return readFile(file);
}

export async function loadMachineGroupId(hubUrl, file = process.env.WEB_AGENT_HUB_MACHINE_GROUP_FILE
  || path.join(os.homedir(), '.web-agent-hub', 'machine-group.seed')) {
  const origin = new URL(hubUrl).origin;
  const seed = await loadMachineSeed(file);
  if (seed.length !== 32) throw new Error('Invalid machine group seed');
  return `mg_${createHmac('sha256', seed).update(`web-agent-hub:machine-group:v1:${origin}`).digest('hex').slice(0, 32)}`;
}

function sumCpuTimes(cpus) {
  if (!cpus.length) return null;
  let busy = 0;
  let idle = 0;
  for (const { times } of cpus) {
    const values = [times.user, times.nice, times.sys, times.irq, times.idle];
    if (values.some((value) => !Number.isFinite(value) || value < 0)) return null;
    busy += times.user + times.nice + times.sys + times.irq;
    idle += times.idle;
  }
  return { busy, idle, cores: cpus.length };
}

export function createHostLoadSampler({
  cpuTimes = os.cpus, totalMem = os.totalmem, freeMem = os.freemem, now = monotonicMs,
} = {}) {
  let previous;
  return () => {
    let cpu;
    let memoryPct = UNKNOWN;
    let failed = false;
    try {
      cpu = sumCpuTimes(cpuTimes());
    } catch {
      failed = true;
    }
    try {
      const total = totalMem();
      const free = freeMem();
      if (Number.isFinite(total) && total > 0 && Number.isFinite(free) && free >= 0 && free <= total) {
        memoryPct = Math.floor(((total - free) / total) * 10) * 10;
      }
    } catch {
      failed = true;
    }
    const at = now();
    let cpuPct = UNKNOWN;
    if (cpu && previous?.cores === cpu.cores && at - previous.at <= SAMPLE_TTL_MS) {
      const busy = cpu.busy - previous.busy;
      const idle = cpu.idle - previous.idle;
      if (busy >= 0 && idle >= 0 && busy + idle > 0) cpuPct = bucket(busy, busy + idle);
    }
    previous = cpu ? { ...cpu, at } : null;
    return { cpuPct, memoryPct, at, failed: failed || !cpu || memoryPct === UNKNOWN };
  };
}

export function createEventLoopLagMonitor(createHistogram = monitorEventLoopDelay) {
  let histogram;
  try {
    histogram = createHistogram({ resolution: EVENT_LOOP_LAG_RESOLUTION_MS });
    histogram.enable();
  } catch {
    histogram = null;
  }
  return {
    sample() {
      if (!histogram || typeof histogram.percentile !== 'function') return null;
      try {
        if (!Number.isFinite(histogram.count) || histogram.count <= 0) return null;
        const p95Ns = Number(histogram.percentile(95));
        histogram.reset();
        if (!Number.isFinite(p95Ns) || p95Ns < 0) return null;
        return Math.min(EVENT_LOOP_LAG_MAX_MS, Math.max(0, Math.round(p95Ns / 1e6)));
      } catch {
        return null;
      }
    },
    stop() {
      try { histogram?.disable?.(); } catch {}
      histogram = null;
    },
  };
}

export function snapshotHostLoad(sample, now = monotonicMs(), { eventLoopLagMs } = {}) {
  const ageMs = now - sample?.at;
  const lag = Number.isInteger(eventLoopLagMs) && eventLoopLagMs >= 0 && eventLoopLagMs <= EVENT_LOOP_LAG_MAX_MS
    ? eventLoopLagMs
    : null;
  if (ageMs >= 0 && ageMs <= SAMPLE_TTL_MS) {
    const { cpuPct, memoryPct, diskFreePct = null, diskFreeGb = null, orphanWorktreesCount = null } = sample;
    if (cpuPct !== UNKNOWN || memoryPct !== UNKNOWN || diskFreePct !== null
      || diskFreeGb !== null || orphanWorktreesCount !== null) {
      return {
        cpuPct, memoryPct, diskFreePct, diskFreeGb, orphanWorktreesCount,
        ...(lag !== null ? { eventLoopLagMs: lag } : {}),
        freshness: 'fresh', ageMs,
      };
    }
  }
  return { cpuPct: UNKNOWN, memoryPct: UNKNOWN, ...NO_DISK, orphanWorktreesCount: null, freshness: UNKNOWN };
}

if (workerData?.kind === WORKER_KIND && parentPort) {
  const { roots, workspaceBase, configuredPaths, home, env } = workerData;
  let discoveredPaths = [];
  let worktrees;
  parentPort.on('message', (paths) => {
    discoveredPaths = paths;
    worktrees = undefined;
  });
  const paths = () => localPaths([...configuredPaths, ...discoveredPaths, workspaceBase]);
  const disk = boundedProbe((signal) => readWorkspaceDisk([...paths(), home], statfs, signal));
  const orphans = boundedProbe((signal) => countOrphanWorktrees({
    workspaces: paths(), roots, git: resolveGitExecutable({ env }), signal,
    gitEnv: Object.fromEntries(Object.entries(env).filter(([key]) => key.toLowerCase() === 'systemroot')),
  }));
  const sample = createHostLoadSampler();
  const publish = async () => {
    const result = sample();
    const currentPaths = discoveredPaths;
    const shouldScan = !worktrees || result.at - worktrees.at >= WORKTREE_INTERVAL_MS;
    const [diskSample, orphanWorktreesCount] = await Promise.all([
      disk(), shouldScan ? orphans() : worktrees.count,
    ]);
    if (shouldScan && currentPaths === discoveredPaths) worktrees = { at: result.at, count: orphanWorktreesCount };
    parentPort.postMessage({
      ...result, ...(diskSample || NO_DISK), orphanWorktreesCount,
      failed: result.failed || diskSample?.diskFreePct == null || orphanWorktreesCount === null,
    });
  };
  publish();
  setInterval(publish, SAMPLE_INTERVAL_MS);
}

export function createHostTelemetry({ hubUrl, logger, seedFile, workspaceBase, workspaces = [], managedRoot, home = os.homedir() }) {
  let running;
  let discoveredPaths = [];
  return {
    start() {
      if (running) return;
      const state = running = { eventLoopMonitor: createEventLoopLagMonitor() };
      loadMachineGroupId(hubUrl, seedFile).then((id) => { state.machineGroupId = id; }, () => {
        logger.warn('[web-agent-hub] Machine grouping unavailable; check the local seed file.');
      });
      try {
        const roots = localPaths([managedRoot, path.join(home, 'copilot-worktrees')]);
        const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
          /^(?:PATH|LOCALAPPDATA|SystemRoot|ProgramFiles(?:\(x86\))?|WEB_AGENT_HUB_GIT_BIN)$/i.test(key)));
        const worker = state.worker = new Worker(new URL(import.meta.url), {
          workerData: { kind: WORKER_KIND, roots, workspaceBase, configuredPaths: localPaths(workspaces), home, env: gitEnv },
          env: {}, execArgv: [],
        });
        if (discoveredPaths.length) worker.postMessage(discoveredPaths);
        worker.on('message', (sample) => {
          if (sample.failed && !state.sample?.failed) logger.warn('[web-agent-hub] Some host load measurements are unavailable.');
          state.sample = sample;
        });
        worker.on('error', () => { state.sample = undefined; });
        worker.once('exit', () => {
          state.sample = undefined;
          if (running === state) logger.warn('[web-agent-hub] Host load sampler exited; reporting unknown.');
        });
        worker.unref();
      } catch {
        logger.warn('[web-agent-hub] Host load sampler could not start; reporting unknown.');
      }
    },
    setWorkspacePaths(values) {
      const next = localPaths(values);
      if (next.length === discoveredPaths.length && next.every((value, i) => value === discoveredPaths[i])) return;
      discoveredPaths = next;
      running?.worker?.postMessage(next);
    },
    stop() {
      const worker = running?.worker;
      running?.eventLoopMonitor?.stop?.();
      running = undefined;
      return worker?.terminate().catch(() => logger.warn('[web-agent-hub] Host load sampler could not stop.'));
    },
    snapshot() {
      return {
        ...(running?.machineGroupId ? { machineGroupId: running.machineGroupId } : {}),
        loadSummary: snapshotHostLoad(running?.sample, undefined, {
          eventLoopLagMs: running?.eventLoopMonitor?.sample?.(),
        }),
      };
    },
  };
}
