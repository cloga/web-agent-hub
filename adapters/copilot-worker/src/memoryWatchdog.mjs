import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCb);

export const DEFAULT_MEMORY_WATCHDOG_INTERVAL_MS = 60_000;
export const DEFAULT_MEMORY_WATCHDOG_LIMIT_MB = 4096;
export const DEFAULT_MEMORY_WATCHDOG_STRIKES = 2;

export async function readProcessMemoryBytes(pid) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) return null;

  try {
    if (process.platform === 'win32') {
      // PrivateMemorySize64 captures committed memory even when paged out to the pagefile.
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-Process -Id ${numPid} -ErrorAction SilentlyContinue; if ($p) { $p.PrivateMemorySize64 }`,
        ],
        { timeout: 10_000, windowsHide: true },
      );
      const bytes = Number(String(stdout || '').trim());
      return Number.isFinite(bytes) && bytes > 0 ? bytes : null;
    }

    if (process.platform === 'linux') {
      const text = await fs.readFile(`/proc/${numPid}/status`, 'utf8');
      const rssKb = Number((text.match(/^VmRSS:\s+(\d+)\s+kB/m) || [])[1] || 0);
      const swapKb = Number((text.match(/^VmSwap:\s+(\d+)\s+kB/m) || [])[1] || 0);
      const totalBytes = (rssKb + swapKb) * 1024;
      return totalBytes > 0 ? totalBytes : null;
    }

    const { stdout } = await execFileAsync('ps', ['-o', 'rss=', '-p', String(numPid)], { timeout: 5_000 });
    const kb = Number(String(stdout || '').trim());
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
  } catch {
    return null;
  }
}

export function createWorkerMemoryWatchdog({
  intervalMs = DEFAULT_MEMORY_WATCHDOG_INTERVAL_MS,
  limitMb = DEFAULT_MEMORY_WATCHDOG_LIMIT_MB,
  strikes = DEFAULT_MEMORY_WATCHDOG_STRIKES,
  readMemoryBytes = readProcessMemoryBytes,
  getTargets = () => [],
  onLimitExceeded = () => {},
  logger = console,
} = {}) {
  const effectiveLimitMb = Number(limitMb);
  const enabled = Number.isFinite(effectiveLimitMb) && effectiveLimitMb > 0;
  const effectiveIntervalMs = Math.max(1000, Number(intervalMs) || DEFAULT_MEMORY_WATCHDOG_INTERVAL_MS);
  const effectiveStrikes = Math.max(1, Math.floor(Number(strikes) || DEFAULT_MEMORY_WATCHDOG_STRIKES));
  const limitBytes = effectiveLimitMb * 1024 * 1024;

  const strikeCounts = new Map();
  let timer = null;
  let inFlight = false;
  let stopped = false;

  async function checkOnce() {
    if (!enabled || stopped || inFlight) return [];
    inFlight = true;
    const triggered = [];
    try {
      const targets = (getTargets() || []).filter((t) => t && Number.isInteger(t.pid) && t.pid > 0);
      const activePids = new Set(targets.map((t) => t.pid));
      for (const pid of strikeCounts.keys()) {
        if (!activePids.has(pid)) strikeCounts.delete(pid);
      }

      for (const target of targets) {
        if (stopped) break;
        const bytes = await readMemoryBytes(target.pid);
        if (!Number.isFinite(bytes) || bytes <= 0) continue;

        if (bytes >= limitBytes) {
          const nextStrikes = (strikeCounts.get(target.pid) || 0) + 1;
          strikeCounts.set(target.pid, nextStrikes);
          const memoryMb = Math.round(bytes / (1024 * 1024));
          if (nextStrikes >= effectiveStrikes) {
            strikeCounts.delete(target.pid);
            const event = {
              ...target,
              memoryBytes: bytes,
              memoryMb,
              limitMb: effectiveLimitMb,
              strikes: nextStrikes,
            };
            triggered.push(event);
            logger.error(
              `[copilot-supervisor] ${target.role || 'worker'} pid=${target.pid} exceeded memory watchdog limit (${memoryMb} MB >= ${effectiveLimitMb} MB for ${nextStrikes} consecutive checks); terminating for recovery.`,
            );
            await Promise.resolve(onLimitExceeded(event));
          } else {
            logger.warn(
              `[copilot-supervisor] ${target.role || 'worker'} pid=${target.pid} memory high (${memoryMb} MB >= ${effectiveLimitMb} MB, strike ${nextStrikes}/${effectiveStrikes}).`,
            );
          }
        } else {
          strikeCounts.delete(target.pid);
        }
      }
      return triggered;
    } finally {
      inFlight = false;
    }
  }

  function start() {
    if (!enabled || timer) return;
    stopped = false;
    timer = setInterval(() => {
      checkOnce().catch((err) => {
        logger.warn('[copilot-supervisor] memory watchdog check failed:', err?.message || err);
      });
    }, effectiveIntervalMs);
    timer.unref?.();
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    strikeCounts.clear();
  }

  return {
    enabled,
    limitMb: effectiveLimitMb,
    intervalMs: effectiveIntervalMs,
    strikes: effectiveStrikes,
    start,
    stop,
    checkOnce,
  };
}

export function createSupervisorMemoryWatchdog(supervisor, {
  intervalMs = DEFAULT_MEMORY_WATCHDOG_INTERVAL_MS,
  limitMb = undefined,
  strikes = DEFAULT_MEMORY_WATCHDOG_STRIKES,
  readMemoryBytes = undefined,
  env = process.env,
  logger = console,
} = {}) {
  const envLimit = typeof env?.COPILOT_WORKER_MEMORY_LIMIT_MB === 'string'
    ? env.COPILOT_WORKER_MEMORY_LIMIT_MB.trim()
    : env?.COPILOT_WORKER_MEMORY_LIMIT_MB;
  const envInterval = typeof env?.COPILOT_WORKER_MEMORY_WATCHDOG_INTERVAL_MS === 'string'
    ? env.COPILOT_WORKER_MEMORY_WATCHDOG_INTERVAL_MS.trim()
    : env?.COPILOT_WORKER_MEMORY_WATCHDOG_INTERVAL_MS;
  return createWorkerMemoryWatchdog({
    intervalMs: (envInterval !== undefined && envInterval !== '') ? envInterval : intervalMs,
    limitMb: limitMb ?? ((envLimit !== undefined && envLimit !== '') ? envLimit : DEFAULT_MEMORY_WATCHDOG_LIMIT_MB),
    strikes,
    ...(readMemoryBytes ? { readMemoryBytes } : {}),
    getTargets: () => {
      const targets = [];
      if (supervisor.child && Number.isInteger(supervisor.child.pid) && supervisor.child.exitCode === null && supervisor.child.signalCode === null) {
        targets.push({ child: supervisor.child, pid: supervisor.child.pid, role: 'active-worker' });
      }
      for (const c of supervisor.drainingChildren.keys()) {
        if (c && Number.isInteger(c.pid) && c.exitCode === null && c.signalCode === null) {
          targets.push({ child: c, pid: c.pid, role: 'draining-worker' });
        }
      }
      return targets;
    },
    onLimitExceeded: ({ child }) => {
      try { child.kill('SIGKILL'); } catch {
        try { child.kill(); } catch {}
      }
    },
    logger,
  });
}
