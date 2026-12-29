import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function sessionLockPath(sessionLockDir, hostId, sessionId) {
  if (!sessionLockDir || !sessionId) return '';
  const safeHost = String(hostId || 'host').replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeSid = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(sessionLockDir, `${safeHost}__${safeSid}.lock.json`);
}

export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function isFreshLockFileFallback(lockPath, sessionLockStaleMs, expectedSessionId = '') {
  try {
    const st = fs.statSync(lockPath);
    if (st && st.isFile() && (Date.now() - st.mtimeMs) < sessionLockStaleMs) {
      return { locked: true, sessionId: String(expectedSessionId || '') };
    }
    try { fs.unlinkSync(lockPath); } catch {}
  } catch {}
  return { locked: false, sessionId: '' };
}

export function inspectSessionLockFile(lockPath, {
  hostId,
  bridgeInstanceId,
  localSessionOwners,
  sessionLockStaleMs,
  isPidAliveFn = isPidAlive,
  expectedSessionId = '',
} = {}) {
  if (!lockPath) return { locked: false, sessionId: '' };
  let text;
  try {
    text = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { locked: false, sessionId: '' };
    return isFreshLockFileFallback(lockPath, sessionLockStaleMs, expectedSessionId);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return isFreshLockFileFallback(lockPath, sessionLockStaleMs, expectedSessionId);
  }
  if (!raw || typeof raw !== 'object') {
    return isFreshLockFileFallback(lockPath, sessionLockStaleMs, expectedSessionId);
  }
  const sid = String(raw.sessionId || expectedSessionId || '');
  if (raw.hostId && String(raw.hostId) !== String(hostId || '')) return { locked: false, sessionId: '' };
  if (raw.bridgeId && String(raw.bridgeId) === bridgeInstanceId) return { locked: false, sessionId: '' };
  const lockPid = Number(raw.pid);
  if (lockPid === process.pid) {
    const ownerKey = `${hostId}:${sid}`;
    const localOwner = sid && localSessionOwners ? localSessionOwners.get(ownerKey) : '';
    if (localOwner && raw.bridgeId && localOwner === String(raw.bridgeId)) return { locked: true, sessionId: sid };
    try { fs.unlinkSync(lockPath); } catch {}
    return { locked: false, sessionId: '' };
  }
  const updatedAt = Number(raw.updatedAt || raw.startedAt || 0);
  const isFresh = updatedAt > 0 && (Date.now() - updatedAt) < sessionLockStaleMs;
  if (isFresh && isPidAliveFn(lockPid)) {
    return { locked: true, sessionId: sid };
  }
  try { fs.unlinkSync(lockPath); } catch {}
  return { locked: false, sessionId: '' };
}

export function listExternallyLockedSessions({
  sessionLockDir,
  hostId,
  bridgeInstanceId,
  localSessionOwners,
  ownedSessionLocks,
  sessionLockStaleMs,
  isPidAliveFn = isPidAlive,
} = {}) {
  const locked = new Set();
  const ownerPrefix = `${hostId}:`;
  if (localSessionOwners) {
    for (const [ownerKey, ownerBridgeId] of localSessionOwners.entries()) {
      if (!ownerKey.startsWith(ownerPrefix) || ownerBridgeId === bridgeInstanceId) continue;
      const sid = ownerKey.slice(ownerPrefix.length);
      if (sid && !ownedSessionLocks?.has(sid)) locked.add(sid);
    }
  }
  if (sessionLockDir) {
    const safeHost = String(hostId || 'host').replace(/[^a-zA-Z0-9._-]/g, '_');
    const prefix = `${safeHost}__`;
    const suffix = '.lock.json';
    try {
      for (const name of fs.readdirSync(sessionLockDir)) {
        if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
        const fallbackSid = name.slice(prefix.length, -suffix.length);
        if (!fallbackSid || ownedSessionLocks?.has(fallbackSid)) continue;
        const inspected = inspectSessionLockFile(path.join(sessionLockDir, name), {
          hostId,
          bridgeInstanceId,
          localSessionOwners,
          sessionLockStaleMs,
          isPidAliveFn,
          expectedSessionId: fallbackSid,
        });
        if (inspected.locked && inspected.sessionId && !ownedSessionLocks?.has(inspected.sessionId)) {
          locked.add(inspected.sessionId);
        }
      }
    } catch {}
  }
  return locked;
}

export function writeSessionLockFile(lockPath, { bridgeId, hostId, sessionId, entry }) {
  if (!lockPath || !sessionId) return;
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const payload = JSON.stringify({
      bridgeId,
      pid: process.pid,
      hostId,
      sessionId: String(sessionId),
      turnId: String((entry && entry.turnId) || ''),
      startedAt: Number((entry && entry.startedAt) || Date.now()),
      updatedAt: Date.now(),
    });
    const tmpPath = `${lockPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, payload, 'utf8');
    let renamed = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fs.renameSync(tmpPath, lockPath);
        renamed = true;
        break;
      } catch {}
    }
    if (!renamed) {
      try {
        fs.writeFileSync(lockPath, payload, 'utf8');
      } finally {
        try { fs.unlinkSync(tmpPath); } catch {}
      }
    }
  } catch {}
}
