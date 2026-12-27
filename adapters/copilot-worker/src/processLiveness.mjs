import { execFile } from 'node:child_process';

const DEFAULT_WIN_TIMEOUT_MS = 3000;
const DEFAULT_POSIX_TIMEOUT_MS = 2000;
const MAX_BUFFER_BYTES = 1024 * 1024;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function execFileAsync(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, options, (err, stdout) => {
      if (err) reject(err);
      else resolve({ stdout: String(stdout || ''), pid: child.pid });
    });
  });
}

export function parsePsCpuTimeMs(raw) {
  const text = String(raw || '').trim();
  if (!text) return 0;
  let days = 0;
  let rest = text;
  const dashIdx = rest.indexOf('-');
  if (dashIdx !== -1) {
    days = Number(rest.slice(0, dashIdx));
    rest = rest.slice(dashIdx + 1);
    if (!Number.isFinite(days) || days < 0) return 0;
  }
  const parts = rest.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  let seconds = 0;
  if (parts.length === 3) seconds = parts[0] * 3600 + parts[1] * 60 + parts[2];
  else if (parts.length === 2) seconds = parts[0] * 60 + parts[1];
  else if (parts.length === 1) seconds = parts[0];
  else return 0;
  return Math.round((days * 86400 + seconds) * 1000);
}

async function sampleWindowsCpuMs(rootPid) {
  const script = [
    `$root = ${rootPid}`,
    '$procs = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,KernelModeTime,UserModeTime',
    '$byParent = @{}',
    'foreach ($p in $procs) {',
    '  $ppid = [int]$p.ParentProcessId',
    '  if (-not $byParent.ContainsKey($ppid)) { $byParent[$ppid] = [System.Collections.Generic.List[object]]::new() }',
    '  $byParent[$ppid].Add($p)',
    '}',
    '$q = [System.Collections.Generic.Queue[int]]::new()',
    '$seen = [System.Collections.Generic.HashSet[int]]::new()',
    '[void]$seen.Add($root); [void]$seen.Add($PID); $q.Enqueue($root); $total = [double]0',
    'while ($q.Count -gt 0) {',
    '  $cur = $q.Dequeue()',
    '  if ($byParent.ContainsKey($cur)) {',
    '    foreach ($c in $byParent[$cur]) {',
    '      $cid = [int]$c.ProcessId',
    '      if ($seen.Add($cid)) { $total += [double]$c.KernelModeTime + [double]$c.UserModeTime; $q.Enqueue($cid) }',
    '    }',
    '  }',
    '}',
    '[math]::Floor($total / 10000)',
  ].join('; ');
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { timeout: DEFAULT_WIN_TIMEOUT_MS, windowsHide: true, maxBuffer: MAX_BUFFER_BYTES },
  );
  const value = Number(stdout.trim());
  return Number.isFinite(value) && value >= 0 ? value : null;
}

async function samplePosixCpuMs(rootPid) {
  const { stdout, pid: probePid } = await execFileAsync(
    'ps',
    ['-eo', 'pid=,ppid=,cputime='],
    { timeout: DEFAULT_POSIX_TIMEOUT_MS, maxBuffer: MAX_BUFFER_BYTES },
  );
  const byParent = new Map();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+(\S+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const cpuMs = parsePsCpuTimeMs(match[3]);
    let children = byParent.get(ppid);
    if (!children) {
      children = [];
      byParent.set(ppid, children);
    }
    children.push({ pid, cpuMs });
  }
  const seen = new Set([rootPid]);
  if (Number.isInteger(probePid) && probePid > 0) seen.add(probePid);
  const queue = [rootPid];
  let totalMs = 0;
  while (queue.length > 0) {
    const current = queue.shift();
    const children = byParent.get(current);
    if (!children) continue;
    for (const child of children) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      totalMs += child.cpuMs;
      queue.push(child.pid);
    }
  }
  return totalMs;
}

export async function sampleProcessTreeCpuMs(rootPid) {
  const pid = Number(rootPid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'win32') return await sampleWindowsCpuMs(pid);
    return await samplePosixCpuMs(pid);
  } catch {
    return null;
  }
}

export function createProcessTreeLivenessProbe({
  rootPid = process.pid,
  sampleCpuMs = null,
  minDeltaMs = 1,
  probeWindowMs = 200,
  sleep = defaultSleep,
} = {}) {
  const sampler = typeof sampleCpuMs === 'function' ? sampleCpuMs : sampleProcessTreeCpuMs;
  let prevCpuMs = null;
  return async function isActive() {
    try {
      if (prevCpuMs === null) {
        const first = await sampler(rootPid);
        if (!Number.isFinite(first) || first < 0) return false;
        if (probeWindowMs > 0) await sleep(probeWindowMs);
        const second = await sampler(rootPid);
        if (!Number.isFinite(second) || second < 0) return false;
        prevCpuMs = second;
        return (second - first) >= minDeltaMs;
      }
      const current = await sampler(rootPid);
      if (!Number.isFinite(current) || current < 0) return false;
      const delta = current - prevCpuMs;
      prevCpuMs = current;
      return delta >= minDeltaMs;
    } catch {
      return false;
    }
  };
}
