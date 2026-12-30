#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const PROTECTED_BRANCHES = new Set(['main', 'master']);

function canonicalPath(targetPath) {
  let resolved = path.resolve(targetPath);
  try {
    resolved = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch { /* Path may not exist (e.g. prunable worktree). */ }
  const normalized = resolved.replaceAll('\\', '/').replace(/\/+$/, '') || '/';
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isSameOrParent(parentPath, childPath) {
  const parent = canonicalPath(parentPath);
  const child = canonicalPath(childPath);
  return child === parent || child.startsWith(`${parent}/`);
}

function getTempRoots() {
  const roots = new Set([canonicalPath(os.tmpdir())]);
  for (const key of ['TMPDIR', 'TEMP', 'TMP']) {
    if (process.env[key]) roots.add(canonicalPath(process.env[key]));
  }
  return [...roots];
}

export function isAllowedWorktreePath(worktreePath, tempRoots = getTempRoots()) {
  const canon = canonicalPath(worktreePath);
  if (tempRoots.some((root) => canon === root || canon.startsWith(`${root}/`))) return true;
  return /(?:^|\/)(?:\.worktrees|\.git\/worktrees-dev|copilot-worktrees)(?:\/|$)/.test(canon);
}

export function parseWorktreePorcelain(output) {
  const entries = [];
  for (const block of String(output || '').trim().split(/\r?\n\r?\n+/)) {
    const lines = block.split(/\r?\n/).filter(Boolean);
    if (!lines.length) continue;
    const entry = {
      path: '', head: '', branch: null, detached: false, bare: false,
      locked: false, lockReason: '', prunable: false, prunableReason: '',
    };
    for (const line of lines) {
      if (line.startsWith('worktree ')) entry.path = line.slice(9).trim();
      else if (line.startsWith('HEAD ')) entry.head = line.slice(5).trim();
      else if (line.startsWith('branch ')) {
        const ref = line.slice(7).trim();
        entry.branch = ref.startsWith('refs/heads/') ? ref.slice(11) : ref;
      } else if (line === 'detached') entry.detached = true;
      else if (line === 'bare') entry.bare = true;
      else if (line === 'locked' || line.startsWith('locked ')) {
        entry.locked = true;
        entry.lockReason = line.slice(6).trim();
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        entry.prunable = true;
        entry.prunableReason = line.slice(8).trim();
      }
    }
    if (entry.path) entries.push(entry);
  }
  return entries;
}

function runGit(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
}

function getWorktreeMtimeMs(worktreePath) {
  let latest = fs.statSync(worktreePath).mtimeMs;
  try { latest = Math.max(latest, fs.statSync(path.join(worktreePath, '.git')).mtimeMs); } catch { /* ignore */ }
  return latest;
}

function evalWorktree(wt, index, ctx) {
  const meta = { path: wt.path, branch: wt.branch, head: wt.head || null, prunable: wt.prunable };
  const skip = (reason) => ({ ok: false, item: { ...meta, reason } });
  const cand = (reason) => ({ ok: true, item: { ...meta, reason } });

  if (index === 0 || wt.bare || canonicalPath(wt.path) === ctx.primaryCanon) return skip('primary');
  if (isSameOrParent(wt.path, ctx.cwd)) return skip('current-cwd');
  if (wt.locked) return skip('locked');
  if (!ctx.includeAllPaths && !isAllowedWorktreePath(wt.path, ctx.tempRoots)) return skip('outside-allowlist');
  if (wt.prunable) return cand('prunable');
  if (!fs.existsSync(wt.path)) return skip('missing-not-prunable');

  const status = runGit(['status', '--porcelain=v1', '--untracked-files=all'], wt.path);
  if (status.error || status.status !== 0) return skip('status-error');
  if (status.stdout.trim().length > 0) return skip('dirty');

  if (!wt.head) return skip('unmerged');
  const ancestor = runGit(['merge-base', '--is-ancestor', wt.head, ctx.baseSha], ctx.repoRoot);
  if (ancestor.error || (ancestor.status !== 0 && ancestor.status !== 1)) return skip('merge-check-error');
  if (ancestor.status !== 0) return skip('unmerged');

  if (ctx.minAgeMs > 0) {
    try {
      if (ctx.nowMs - getWorktreeMtimeMs(wt.path) < ctx.minAgeMs) return skip('too-new');
    } catch { return skip('stat-error'); }
  }
  return cand('stale-merged');
}

export function pruneStaleWorktrees(options = {}) {
  const {
    repo = process.cwd(), cwd = process.cwd(), baseRef = 'origin/main',
    apply = false, includeAllPaths = false, deleteMergedBranches = false,
    minAgeHours = 1, nowMs = Date.now(),
  } = options;

  if (!Number.isFinite(minAgeHours) || minAgeHours < 0) {
    throw new Error(`Invalid --min-age-hours value: ${minAgeHours}`);
  }
  const top = runGit(['rev-parse', '--show-toplevel'], repo);
  if (top.error || top.status !== 0) {
    throw new Error(`Not a git repository: ${top.error?.message || top.stderr?.trim() || repo}`);
  }
  const repoRoot = top.stdout.trim();
  const baseCheck = runGit(['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`], repoRoot);
  if (baseCheck.error || baseCheck.status !== 0) {
    throw new Error(`Cannot resolve base ref "${baseRef}": ${baseCheck.error?.message || baseCheck.stderr?.trim()}`);
  }
  const baseSha = baseCheck.stdout.trim();
  const list = runGit(['worktree', 'list', '--porcelain'], repoRoot);
  if (list.error || list.status !== 0) {
    throw new Error(`Failed to list worktrees: ${list.error?.message || list.stderr?.trim()}`);
  }

  const entries = parseWorktreePorcelain(list.stdout);
  const primaryBranch = entries[0]?.branch || null;
  const ctx = {
    repoRoot, cwd, baseSha, includeAllPaths, nowMs,
    primaryCanon: canonicalPath(entries[0]?.path || repoRoot),
    tempRoots: getTempRoots(),
    minAgeMs: minAgeHours * 3600 * 1000,
  };

  const candidates = [];
  const skipped = [];
  const removed = [];
  const errors = [];

  for (let i = 0; i < entries.length; i += 1) {
    const res = evalWorktree(entries[i], i, ctx);
    (res.ok ? candidates : skipped).push(res.item);
  }

  const dryRun = !apply;
  if (!dryRun) {
    let needsPrune = false;
    for (const item of candidates) {
      if (item.prunable) { needsPrune = true; continue; }
      const rm = runGit(['worktree', 'remove', '--', item.path], repoRoot);
      if (rm.error || rm.status !== 0) {
        errors.push({ path: item.path, action: 'remove', error: rm.error?.message || rm.stderr?.trim() || 'failed' });
        continue;
      }
      let branchDeleted = false;
      if (deleteMergedBranches && item.branch && !PROTECTED_BRANCHES.has(item.branch) && item.branch !== primaryBranch) {
        const merged = runGit(['merge-base', '--is-ancestor', `refs/heads/${item.branch}`, baseSha], repoRoot);
        if (!merged.error && merged.status === 0) {
          let del = runGit(['branch', '-d', '--', item.branch], repoRoot);
          if (del.status !== 0) del = runGit(['branch', '-D', '--', item.branch], repoRoot);
          if (!del.error && del.status === 0) branchDeleted = true;
          else errors.push({ path: item.path, branch: item.branch, action: 'delete-branch', error: del.stderr?.trim() || 'failed' });
        }
      }
      removed.push({ path: item.path, branch: item.branch, prunable: false, branchDeleted });
    }
    if (needsPrune) {
      if (skipped.some((s) => s.prunable && s.reason !== 'locked')) {
        errors.push({ action: 'prune', error: 'Skipped git worktree prune because non-candidate prunable worktrees exist' });
      } else {
        const pr = runGit(['worktree', 'prune'], repoRoot);
        if (pr.error || pr.status !== 0) errors.push({ action: 'prune', error: pr.error?.message || pr.stderr?.trim() || 'failed' });
        else {
          for (const item of candidates.filter((c) => c.prunable)) {
            removed.push({ path: item.path, branch: item.branch, prunable: true, branchDeleted: false });
          }
        }
      }
    }
  }
  return { baseRef, dryRun, candidates, skipped, removed, errors };
}

function printHuman(result) {
  console.log(`[prune-stale-worktrees] mode=${result.dryRun ? 'DRY-RUN (read-only)' : 'APPLY'} base=${result.baseRef}`);
  console.log(`  candidates: ${result.candidates.length}, skipped: ${result.skipped.length}, removed: ${result.removed.length}, errors: ${result.errors.length}`);
  for (const c of result.candidates) console.log(`  [candidate:${c.reason}] ${c.path}${c.branch ? ` (${c.branch})` : ''}`);
  for (const s of result.skipped) console.log(`  [skip:${s.reason}] ${s.path}${s.branch ? ` (${s.branch})` : ''}`);
  for (const r of result.removed) console.log(`  [removed] ${r.path}${r.branchDeleted ? ` (deleted branch ${r.branch})` : ''}`);
  for (const e of result.errors) console.error(`  [error:${e.action}] ${e.path || ''} ${e.error}`);
}

function main() {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      apply: { type: 'boolean', default: false },
      base: { type: 'string', default: 'origin/main' },
      'min-age-hours': { type: 'string', default: '1' },
      'include-all-paths': { type: 'boolean', default: false },
      'delete-merged-branches': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      repo: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  });
  if (values.help) {
    console.log('Usage: node scripts/prune-stale-worktrees.mjs [--dry-run|--apply] [--base <ref>] [--min-age-hours <N>] [--include-all-paths] [--delete-merged-branches] [--json] [--repo <path>]');
    return;
  }
  if (values.apply && values['dry-run']) throw new Error('Cannot pass both --apply and --dry-run');
  const result = pruneStaleWorktrees({
    repo: values.repo || process.cwd(),
    baseRef: values.base,
    apply: values.apply,
    includeAllPaths: values['include-all-paths'],
    deleteMergedBranches: values['delete-merged-branches'],
    minAgeHours: Number(values['min-age-hours']),
  });
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else printHuman(result);
  if (result.errors.length > 0) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`[prune-stale-worktrees] ${error.message}`);
    process.exit(2);
  }
}
