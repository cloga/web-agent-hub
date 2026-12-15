import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

export const DEFAULT_LOCK_DIR = path.join(os.homedir(), '.web-agent-hub', 'locks', 'verify-ci-local.lock');
const FAST_LOCK_DIR = path.join(path.dirname(DEFAULT_LOCK_DIR), 'verify-ci-local-fast.lock');
const SHARED_CONCURRENCY = 'HUB_LOCAL_CI_CONCURRENCY';
const STALE_MS = 30 * 60 * 1000;

function nonBlank(value) {
  return typeof value === 'string' && !value.trim() ? undefined : value;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

function removeOwner(slot, owner) {
  try {
    // Unique owner names prevent an old owner/reaper from unlinking a successor.
    fs.unlinkSync(path.join(slot, owner));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  fs.rmdirSync(slot);
}

function reclaim(slot, now, staleMs, log) {
  try {
    const owners = fs.readdirSync(slot);
    if (!owners.length) {
      if (now - fs.statSync(slot).mtimeMs > staleMs) {
        fs.rmdirSync(slot);
        log('Reclaimed stale incomplete CI slot.');
      }
      return;
    }
    for (const owner of owners) {
      if (!/^owner-[\w-]+\.json$/.test(owner)) throw new Error(`Unexpected CI lock entry: ${path.join(slot, owner)}`);
      const file = path.join(slot, owner);
      const stat = fs.statSync(file);
      let metadata;
      try {
        metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        // A creator may still be writing metadata; only recover old partial writes.
      }
      const validPid = Number.isSafeInteger(metadata?.pid) && metadata.pid > 0;
      if ((validPid && !isAlive(metadata.pid)) || now - stat.mtimeMs > staleMs) {
        removeOwner(slot, owner);
        log(`Reclaimed abandoned CI slot (pid ${validPid ? metadata.pid : 'unknown'}).`);
      }
    }
  } catch (error) {
    if (!['ENOENT', 'EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
  }
}

async function retryWindowsSlotAccess(operation, syscall, pollMs, signal) {
  for (let retries = 3; ; retries -= 1) {
    try {
      return operation();
    } catch (error) {
      // Windows can deny access while another process deletes the slot or its owner file.
      if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code) ||
          error.syscall !== syscall || retries === 0) throw error;
      await sleep(Math.min(pollMs, 50), undefined, { signal });
    }
  }
}

export async function acquireLocalCiLock({
  env = process.env, args = process.argv.slice(2), cwd = process.cwd(),
  pool, lockDir = pool === 'fast' ? FAST_LOCK_DIR : DEFAULT_LOCK_DIR,
  pollMs = 1000, logIntervalMs = 30000,
  staleMs = STALE_MS, signal, log = console.log,
} = {}) {
  if (pool !== undefined && pool !== 'fast' && pool !== 'browser') {
    throw new Error('Invalid CI lock pool; expected fast or browser.');
  }
  const prefix = pool === undefined ? '[verify-ci-local]' : `[verify-ci-local] [${pool}]`;
  const report = (message) => log(`${prefix} ${message}`);
  if (args.includes('--no-lock') || env.HUB_LOCAL_CI_NO_LOCK === '1') {
    report('CI semaphore bypassed (--no-lock).');
    return { release() {} };
  }
  const poolKey = pool === 'fast' ? 'HUB_LOCAL_CI_FAST_CONCURRENCY' : 'HUB_LOCAL_CI_BROWSER_CONCURRENCY';
  const poolValue = pool === undefined ? undefined : nonBlank(env[poolKey]);
  const sharedValue = pool === undefined ? env[SHARED_CONCURRENCY] : nonBlank(env[SHARED_CONCURRENCY]);
  const slots = Number(poolValue ?? sharedValue ?? (pool === 'fast' ? 2 : 1));
  if (!Number.isSafeInteger(slots) || slots < 1 || slots > 32) {
    throw new Error(`${poolValue == null ? SHARED_CONCURRENCY : poolKey} must be an integer in 1..32.`);
  }
  fs.mkdirSync(lockDir, { recursive: true });
  let nextLog = 0;
  while (true) {
    signal?.throwIfAborted();
    for (let index = 0; index < slots; index += 1) {
      const slot = path.join(lockDir, `slot-${index}`);
      try {
        await retryWindowsSlotAccess(() => fs.mkdirSync(slot), 'mkdir', pollMs, signal);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        await retryWindowsSlotAccess(() => reclaim(slot, Date.now(), staleMs, report), 'open', pollMs, signal);
        continue;
      }
      const owner = `owner-${randomUUID()}.json`;
      const file = path.join(slot, owner);
      try {
        fs.writeFileSync(file, JSON.stringify({ pid: process.pid, cwd, startedAt: new Date().toISOString() }), { flag: 'wx' });
      } catch (error) {
        fs.rmSync(file, { force: true });
        fs.rmdirSync(slot);
        throw error;
      }
      let released = false;
      let heartbeat;
      const release = () => {
        if (released) return;
        released = true;
        clearInterval(heartbeat);
        process.removeListener('exit', release);
        removeOwner(slot, owner);
      };
      heartbeat = setInterval(() => {
        try {
          const now = new Date();
          fs.utimesSync(file, now, now);
        } catch (error) {
          console.error(`${prefix} CI lease renewal failed:`, error.message);
          process.exit(1);
        }
      }, Math.max(10, Math.min(10000, Math.floor(staleMs / 3))));
      heartbeat.unref();
      process.once('exit', release);
      report(`Acquired CI slot ${index + 1}/${slots} (pid ${process.pid}).`);
      return { release };
    }
    if (Date.now() >= nextLog) {
      report(`Waiting for a CI slot (${slots} shared slot${slots === 1 ? '' : 's'}; ${lockDir}).`);
      nextLog = Date.now() + logIntervalMs;
    }
    await sleep(pollMs, undefined, { signal });
  }
}
