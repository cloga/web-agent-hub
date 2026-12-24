#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(scriptPath), '..');

export function resolveGitExecutable(env = process.env) {
  const direct = spawnSync('git', ['--version'], { encoding: 'utf8', stdio: 'ignore' });
  if (direct.status === 0) return 'git';
  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    try {
      const candidates = fs.readdirSync(env.LOCALAPPDATA, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith('github-copilot-git-'))
        .map((d) => path.join(env.LOCALAPPDATA, d.name, 'cmd', 'git.exe'))
        .filter((p) => fs.existsSync(p))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      if (candidates.length > 0) return candidates[0];
    } catch {
      // Fall through to default error.
    }
  }
  throw new Error('git executable not found in PATH or LOCALAPPDATA\\github-copilot-git-*');
}

export function parseWorktreeListPorcelain(output) {
  const entries = [];
  let current = null;
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = {
        path: line.slice('worktree '.length).trim(),
        head: '',
        branch: '',
        detached: false,
        locked: false,
        prunable: false,
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length).trim();
    else if (line.startsWith('branch ')) current.branch = line.slice('branch '.length).trim();
    else if (line === 'detached') current.detached = true;
    else if (line === 'locked' || line.startsWith('locked ')) current.locked = true;
    else if (line === 'prunable' || line.startsWith('prunable ')) current.prunable = true;
  }
  if (current) entries.push(current);
  return entries;
}

const normPath = (p) => path.resolve(p).replace(/\\/g, '/').toLowerCase();

export function classifyWorktree(entry, {
  mainPath,
  cwdPath,
  isDirty,
  isMergedIntoBase,
  isUpstreamGone = false,
  includeGone = false,
  exists = true,
}) {
  const entryNorm = normPath(entry.path);
  if (entryNorm === normPath(mainPath)) return { action: 'keep', reason: 'main_worktree' };
  if (cwdPath && (entryNorm === normPath(cwdPath) || normPath(cwdPath).startsWith(`${entryNorm}/`))) {
    return { action: 'keep', reason: 'current_cwd' };
  }
  if (entry.locked) return { action: 'keep', reason: 'locked' };
  if (entry.prunable || !exists) return { action: 'prune', reason: 'missing_dir' };
  if (isDirty) return { action: 'keep', reason: 'dirty' };
  const allowGone = includeGone && isUpstreamGone;
  if (!isMergedIntoBase && !allowGone) return { action: 'keep', reason: isUpstreamGone ? 'upstream_gone_opt_in' : 'unmerged' };
  const reason = isMergedIntoBase
    ? (entry.detached ? 'clean_merged_detached' : 'clean_merged_branch')
    : 'clean_upstream_gone';
  return {
    action: 'remove',
    reason,
    branchName: entry.branch.startsWith('refs/heads/') ? entry.branch.slice('refs/heads/'.length) : '',
  };
}

function runGit(gitExe, cwd, args, timeout = 10_000) {
  return spawnSync(gitExe, args, { cwd, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
}

export function runWorktreeGc({
  repoRoot = ROOT,
  baseRef = 'origin/main',
  apply = false,
  includeGone = false,
  cwd = process.cwd(),
  log = console.log,
} = {}) {
  const gitExe = resolveGitExecutable();
  const listRes = runGit(gitExe, repoRoot, ['worktree', 'list', '--porcelain']);
  if (listRes.status !== 0) {
    throw new Error(`git worktree list failed: ${listRes.stderr.trim()}`);
  }
  const entries = parseWorktreeListPorcelain(listRes.stdout);
  if (entries.length === 0) return { total: 0, removable: [], pruned: 0, kept: [], errors: [] };

  const mergedBranchesRes = runGit(gitExe, repoRoot, ['branch', '--merged', baseRef, '--format=%(refname)'], 15_000);
  const mergedBranches = new Set(
    mergedBranchesRes.status === 0
      ? mergedBranchesRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      : [],
  );
  const upstreamRes = runGit(gitExe, repoRoot, ['for-each-ref', '--format=%(refname)|%(upstream:track)', 'refs/heads'], 15_000);
  const goneBranches = new Set();
  if (upstreamRes.status === 0) {
    for (const line of upstreamRes.stdout.split(/\r?\n/)) {
      const [ref, track] = line.split('|');
      if (ref && track?.trim() === '[gone]') goneBranches.add(ref.trim());
    }
  }

  const mainPath = entries[0].path;
  const removable = [];
  const prunable = [];
  const kept = [];
  const errors = [];

  for (const entry of entries) {
    const exists = fs.existsSync(entry.path);
    let isDirty = false;
    let isMergedIntoBase = false;
    let isUpstreamGone = false;
    if (exists && !entry.locked && !entry.prunable && normPath(entry.path) !== normPath(mainPath)) {
      if (entry.branch) {
        isMergedIntoBase = mergedBranches.has(entry.branch);
        isUpstreamGone = goneBranches.has(entry.branch);
      } else if (entry.head) {
        const ancestor = runGit(gitExe, repoRoot, ['merge-base', '--is-ancestor', entry.head, baseRef]);
        isMergedIntoBase = ancestor.status === 0;
      }
      if (isMergedIntoBase || (includeGone && isUpstreamGone)) {
        const status = runGit(gitExe, entry.path, ['status', '--porcelain'], 5_000);
        isDirty = status.status !== 0 || status.stdout.trim().length > 0;
      }
    }
    const decision = classifyWorktree(entry, { mainPath, cwdPath: cwd, isDirty, isMergedIntoBase, isUpstreamGone, includeGone, exists });
    if (decision.action === 'remove') removable.push({ ...entry, ...decision });
    else if (decision.action === 'prune') prunable.push({ ...entry, ...decision });
    else kept.push({ ...entry, ...decision });
  }

  log(`[gc-worktrees] total=${entries.length} removable=${removable.length} prunable=${prunable.length} kept=${kept.length} mode=${apply ? 'APPLY' : 'DRY-RUN'} base=${baseRef}`);
  for (const item of removable) {
    log(`  [remove:${item.reason}] ${item.path}${item.branchName ? ` (${item.branchName})` : ''}`);
  }
  for (const item of prunable) {
    log(`  [prune:${item.reason}] ${item.path}`);
  }

  let removedCount = 0;
  let prunedCount = 0;
  if (apply) {
    for (const item of removable) {
      const rm = runGit(gitExe, repoRoot, ['worktree', 'remove', item.path]);
      if (rm.status !== 0) {
        errors.push({ path: item.path, error: rm.stderr.trim() || 'git worktree remove failed' });
        continue;
      }
      removedCount += 1;
      if (item.branchName && item.branchName !== 'main') {
        const flag = item.reason === 'clean_upstream_gone' ? '-D' : '-d';
        runGit(gitExe, repoRoot, ['branch', flag, item.branchName]);
      }
    }
    if (prunable.length > 0) {
      const pr = runGit(gitExe, repoRoot, ['worktree', 'prune']);
      if (pr.status === 0) prunedCount = prunable.length;
    }
    log(`[gc-worktrees] applied: removed=${removedCount} pruned=${prunedCount} errors=${errors.length}`);
  }
  return { total: entries.length, removable, prunable, kept, removedCount, prunedCount, errors };
}

export function parseWorktreeGcArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  let apply = false;
  let includeGone = false;
  let baseRef = 'origin/main';
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--apply') {
      apply = true;
    } else if (arg === '--delete-gone' || arg === '--include-gone') {
      includeGone = true;
    } else if (arg === '--base' && args[i + 1]) {
      baseRef = args[i + 1];
      i += 1;
    } else if (typeof arg === 'string' && arg.startsWith('--base=') && arg.length > '--base='.length) {
      baseRef = arg.slice('--base='.length);
    }
  }
  return { apply, includeGone, baseRef };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(scriptPath)) {
  runWorktreeGc(parseWorktreeGcArgs(process.argv.slice(2)));
}
