// Safe local Copilot session directory pruner for `~/.copilot/session-state/<id>/`.
// Unified policy for Web Agent Hub, Copilot CLI, and Desktop App sessions:
//   - Empty/tiny remnants (<4KB and no substantive user/assistant messages): >7 days inactive
//   - Regular inactive sessions: >30 days inactive
// Strict exemptions:
//   - Active/queued sessions on the host or Hub
//   - Hub Favorites (dshSessionId / native binding IDs)
//   - Live-PID lockfiles (`inuse.<pid>.lock`)
//   - Symlinks or paths outside the resolved session-state root

import fs from 'node:fs';
import path from 'node:path';
import { defaultSessionStateRoot, isPidAlive } from './sessions.mjs';

export const DEFAULT_EMPTY_MAX_AGE_DAYS = 7;
export const DEFAULT_STALE_MAX_AGE_DAYS = 30;
export const DEFAULT_EMPTY_MAX_BYTES = 4096;
export const DEFAULT_MAX_DELETE_PER_RUN = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOCK_RE = /^inuse\.(\d+)\.lock$/;
const SUBSTANTIVE_EVENT_RE = /"(?:user\.message|assistant\.message)"/;

const countCache = new Map();

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function invalidateLocalSessionCountCache(root = defaultSessionStateRoot()) {
  countCache.delete(path.resolve(root));
}

export async function countLocalSessionDirs(root = defaultSessionStateRoot(), { cacheTtlMs = 60_000, nowMs = Date.now() } = {}) {
  const resolvedRoot = path.resolve(root);
  const cached = countCache.get(resolvedRoot);
  if (cached && cacheTtlMs > 0 && nowMs - cached.ts < cacheTtlMs) {
    return cached.count;
  }
  let entries;
  try {
    entries = await fs.promises.readdir(resolvedRoot, { withFileTypes: true });
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      countCache.set(resolvedRoot, { count: 0, ts: nowMs });
      return 0;
    }
    return cached ? cached.count : null;
  }
  let count = 0;
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.isSymbolicLink()) count += 1;
  }
  countCache.set(resolvedRoot, { count, ts: nowMs });
  return count;
}

async function hasLiveLockFile(dirPath) {
  let names;
  try {
    names = await fs.promises.readdir(dirPath);
  } catch {
    return true; // Fail closed if directory cannot be inspected.
  }
  for (const name of names) {
    const match = LOCK_RE.exec(name);
    if (match && isPidAlive(Number(match[1]))) return true;
  }
  return false;
}

async function latestActivityMs(dirPath) {
  let best = 0;
  const targets = [
    dirPath,
    path.join(dirPath, 'events.jsonl'),
    path.join(dirPath, 'workspace.yaml'),
    path.join(dirPath, 'checkpoints'),
  ];
  for (const target of targets) {
    try {
      const st = await fs.promises.lstat(target);
      if (st.mtimeMs > best) best = st.mtimeMs;
    } catch {
      // Ignore missing optional files.
    }
  }
  return best;
}

async function computeDirSizeBytes(dirPath, stopAboveBytes = Infinity) {
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          const st = await fs.promises.lstat(full);
          total += st.size;
          if (total >= stopAboveBytes) return total;
        } catch {
          // Ignore transient file errors.
        }
      }
    }
  }
  return total;
}

async function hasSubstantiveMessages(dirPath, emptyMaxBytes) {
  const eventsPath = path.join(dirPath, 'events.jsonl');
  try {
    const st = await fs.promises.lstat(eventsPath);
    if (!st.isFile() || st.size === 0) return false;
    if (st.size >= emptyMaxBytes) return true;
    const text = await fs.promises.readFile(eventsPath, 'utf8');
    return SUBSTANTIVE_EVENT_RE.test(text);
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    return true; // Fail closed on unreadable events.jsonl.
  }
}

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

export async function pruneLocalSessions({
  root = defaultSessionStateRoot(),
  dryRun = true,
  activeSessionIds = [],
  exemptSessionIds = [],
  nowMs = Date.now(),
  emptyMaxAgeDays = DEFAULT_EMPTY_MAX_AGE_DAYS,
  maxAgeDays = DEFAULT_STALE_MAX_AGE_DAYS,
  emptyMaxBytes = DEFAULT_EMPTY_MAX_BYTES,
  maxDelete = DEFAULT_MAX_DELETE_PER_RUN,
} = {}) {
  const resolvedRoot = path.resolve(root);
  const emptyDays = clampInt(emptyMaxAgeDays, DEFAULT_EMPTY_MAX_AGE_DAYS, 1, 365);
  const staleDays = Math.max(emptyDays, clampInt(maxAgeDays, DEFAULT_STALE_MAX_AGE_DAYS, 1, 3650));
  const emptyBytesLimit = clampInt(emptyMaxBytes, DEFAULT_EMPTY_MAX_BYTES, 256, 1024 * 1024);
  const deleteCap = clampInt(maxDelete, DEFAULT_MAX_DELETE_PER_RUN, 1, 5000);
  const emptyCutoffMs = nowMs - emptyDays * DAY_MS;
  const staleCutoffMs = nowMs - staleDays * DAY_MS;

  const protectedSet = new Set();
  for (const id of activeSessionIds || []) {
    const s = String(id || '').trim();
    if (s) protectedSet.add(s);
  }
  for (const id of exemptSessionIds || []) {
    const s = String(id || '').trim();
    if (s) protectedSet.add(s);
  }

  let entries;
  try {
    entries = await fs.promises.readdir(resolvedRoot, { withFileTypes: true });
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return {
        supported: true,
        dryRun: Boolean(dryRun),
        emptyMaxAgeDays: emptyDays,
        maxAgeDays: staleDays,
        totalCount: 0,
        candidateCount: 0,
        emptyCount: 0,
        staleCount: 0,
        exemptCount: 0,
        reclaimableBytes: 0,
        deletedCount: 0,
        freedBytes: 0,
        failedCount: 0,
        remainingCandidates: 0,
        remainingTotalCount: 0,
        batchLimit: deleteCap,
        truncated: false,
      };
    }
    throw err;
  }

  const dirs = entries.filter((e) => e.isDirectory() && !e.isSymbolicLink());
  const totalCount = dirs.length;
  let exemptCount = 0;
  let emptyCount = 0;
  let staleCount = 0;
  let reclaimableBytes = 0;
  const candidates = [];

  for (let i = 0; i < dirs.length; i += 1) {
    if (i > 0 && i % 200 === 0) await yieldEventLoop();
    const id = dirs[i].name;
    const dirPath = path.join(resolvedRoot, id);
    if (path.dirname(dirPath) !== resolvedRoot) {
      exemptCount += 1;
      continue;
    }
    if (protectedSet.has(id)) {
      exemptCount += 1;
      continue;
    }
    const mtimeMs = await latestActivityMs(dirPath);
    if (!mtimeMs || mtimeMs >= emptyCutoffMs) {
      exemptCount += 1;
      continue;
    }
    if (await hasLiveLockFile(dirPath)) {
      exemptCount += 1;
      continue;
    }

    const isStale = mtimeMs < staleCutoffMs;
    if (isStale) {
      const bytes = await computeDirSizeBytes(dirPath);
      const isEmpty = bytes < emptyBytesLimit && !(await hasSubstantiveMessages(dirPath, emptyBytesLimit));
      const reason = isEmpty ? 'empty' : 'stale';
      if (isEmpty) emptyCount += 1;
      else staleCount += 1;
      reclaimableBytes += bytes;
      candidates.push({ id, dirPath, mtimeMs, bytes, reason });
    } else {
      // Between emptyMaxAgeDays and maxAgeDays: only prune tiny empty remnants.
      const bytes = await computeDirSizeBytes(dirPath, emptyBytesLimit);
      if (bytes < emptyBytesLimit && !(await hasSubstantiveMessages(dirPath, emptyBytesLimit))) {
        emptyCount += 1;
        reclaimableBytes += bytes;
        candidates.push({ id, dirPath, mtimeMs, bytes, reason: 'empty' });
      }
    }
  }

  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const candidateCount = candidates.length;

  if (dryRun) {
    return {
      supported: true,
      dryRun: true,
      emptyMaxAgeDays: emptyDays,
      maxAgeDays: staleDays,
      totalCount,
      candidateCount,
      emptyCount,
      staleCount,
      exemptCount,
      reclaimableBytes,
      deletedCount: 0,
      freedBytes: 0,
      failedCount: 0,
      remainingCandidates: candidateCount,
      remainingTotalCount: totalCount,
      batchLimit: deleteCap,
      truncated: candidateCount > deleteCap,
    };
  }

  const batch = candidates.slice(0, deleteCap);
  let deletedCount = 0;
  let deletedEmptyCount = 0;
  let deletedStaleCount = 0;
  let freedBytes = 0;
  let failedCount = 0;

  for (let i = 0; i < batch.length; i += 1) {
    if (i > 0 && i % 25 === 0) await yieldEventLoop();
    const item = batch[i];
    if (path.dirname(item.dirPath) !== resolvedRoot) {
      failedCount += 1;
      continue;
    }
    // Re-check lockfile immediately before deletion.
    if (await hasLiveLockFile(item.dirPath)) {
      exemptCount += 1;
      continue;
    }
    try {
      await fs.promises.rm(item.dirPath, { recursive: true, force: true });
      deletedCount += 1;
      freedBytes += item.bytes;
      if (item.reason === 'empty') deletedEmptyCount += 1;
      else deletedStaleCount += 1;
    } catch {
      failedCount += 1;
    }
  }

  invalidateLocalSessionCountCache(resolvedRoot);
  const remainingTotalCount = Math.max(0, totalCount - deletedCount);
  const remainingCandidates = Math.max(0, candidateCount - deletedCount);

  return {
    supported: true,
    dryRun: false,
    emptyMaxAgeDays: emptyDays,
    maxAgeDays: staleDays,
    totalCount,
    candidateCount,
    emptyCount,
    staleCount,
    exemptCount,
    reclaimableBytes,
    deletedCount,
    deletedEmptyCount,
    deletedStaleCount,
    freedBytes,
    failedCount,
    remainingCandidates,
    remainingTotalCount,
    batchLimit: deleteCap,
    truncated: candidateCount > deleteCap,
  };
}
