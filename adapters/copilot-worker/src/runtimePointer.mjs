import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const RUNTIME_POINTER_LOCK_STALE_MS = 60 * 1000;

export function isSafeRelativePath(rel) {
  if (!rel || typeof rel !== 'string') return false;
  if (rel.startsWith('/') || rel.startsWith('\\') || rel.includes('\0')) return false;
  if (/^[a-zA-Z]:/.test(rel)) return false;
  const parts = rel.split(/[\\/]+/);
  return parts.every((p) => p !== '' && p !== '.' && p !== '..');
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

export function tryReclaimStaleLock(lockPath, staleMs = RUNTIME_POINTER_LOCK_STALE_MS) {
  let stat;
  try {
    stat = fs.statSync(lockPath);
  } catch (error) {
    return error?.code === 'ENOENT';
  }
  let pid = NaN;
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (raw.startsWith('{')) {
      const obj = JSON.parse(raw);
      const parsed = Number(obj?.pid);
      if (Number.isInteger(parsed) && parsed > 0) pid = parsed;
    } else {
      const parsed = Number.parseInt(raw.split(/\s+/)[0], 10);
      if (Number.isInteger(parsed) && parsed > 0) pid = parsed;
    }
  } catch {
    // Fall back to mtime age when the lock file cannot be read.
  }
  const ageMs = Math.max(0, Date.now() - stat.mtimeMs);
  const deadPid = Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid);
  if (!deadPid && ageMs < staleMs) return false;
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

export function mutateRuntimePointer(runtimeDir, update, { staleLockMs = RUNTIME_POINTER_LOCK_STALE_MS } = {}) {
  fs.mkdirSync(runtimeDir, { recursive: true });
  const pointerPath = path.join(runtimeDir, 'current.json');
  const lockPath = `${pointerPath}.lock`;
  let lock = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      lock = fs.openSync(lockPath, 'wx');
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST' || attempt >= 2 || !tryReclaimStaleLock(lockPath, staleLockMs)) {
        throw error;
      }
    }
  }
  const pending = `${pointerPath}.tmp.${process.pid}.${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(lock, `${process.pid}\n`, 'utf8');
    let pointer = null;
    try {
      pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
      if (!pointer || typeof pointer !== 'object' || Array.isArray(pointer)) throw new Error('Invalid runtime pointer');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const next = update(pointer);
    if (!next) return null;
    fs.writeFileSync(pending, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx' });
    fs.renameSync(pending, pointerPath);
    return next;
  } finally {
    try {
      fs.unlinkSync(pending);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    } finally {
      if (lock !== null) {
        try { fs.closeSync(lock); } catch {}
      }
      try {
        fs.unlinkSync(lockPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
}
