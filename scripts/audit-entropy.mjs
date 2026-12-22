#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseWorktreeListPorcelain, resolveGitExecutable } from './gc-worktrees.mjs';
import { findBrokenDocPaths } from './lib/doc-path-guardrails.mjs';

const scriptPath = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(scriptPath), '..');
const SOURCE_ROOTS = ['api/src', 'adapters', 'web', 'scripts'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'test', 'vendor', '.release-build']);
const PROTECTED_BRANCHES = new Set(['main', 'master']);

export function findNearRatchetFiles(repoRoot = ROOT, { warnPct = 95 } = {}) {
  const cfgPath = path.join(repoRoot, 'config', 'file-size-ratchet.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const maxDefault = Number(cfg.maxDefaultLines) || 800;
  const ratchet = cfg.ratchet && typeof cfg.ratchet === 'object' ? cfg.ratchet : {};
  const threshold = Number.isFinite(Number(warnPct)) ? Number(warnPct) : 95;
  const items = [];
  let checked = 0;

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        if (path.relative(repoRoot, full).replace(/\\/g, '/') === 'adapters/dsh-plugin/lib') continue;
        walk(full);
      } else if (/\.(?:js|mjs|css)$/.test(ent.name) && !/\.(?:test|spec)\.(?:js|mjs)$/.test(ent.name)) {
        checked += 1;
        const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
        const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/).length;
        const ceiling = Object.hasOwn(ratchet, rel) ? Number(ratchet[rel]) : maxDefault;
        const pct = Number(((lines / ceiling) * 100).toFixed(1));
        if (pct >= threshold) {
          items.push({ file: rel, lines, ceiling, pct, overCeiling: lines > ceiling });
        }
      }
    }
  }

  for (const relRoot of SOURCE_ROOTS) walk(path.join(repoRoot, relRoot));
  items.sort((a, b) => b.pct - a.pct || a.file.localeCompare(b.file));
  return { checked, warnPct: threshold, items };
}

function runGit(gitExe, cwd, args, timeout = 15_000) {
  return spawnSync(gitExe, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function filterMergedLocalBranches(rawLines, { currentBranch = '' } = {}) {
  const branches = [];
  for (const raw of rawLines) {
    const name = String(raw || '').trim().replace(/^refs\/heads\//, '');
    if (!name || PROTECTED_BRANCHES.has(name) || name === currentBranch) continue;
    branches.push(name);
  }
  return [...new Set(branches)].sort();
}

export function findMergedLocalBranches(repoRoot = ROOT, { baseRef = 'origin/main', gitExe = null } = {}) {
  const git = gitExe || resolveGitExecutable();
  const headRes = runGit(git, repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const currentBranch = headRes.status === 0 ? headRes.stdout.trim() : '';
  const mergedRes = runGit(git, repoRoot, ['branch', '--merged', baseRef, '--format=%(refname:short)']);
  if (mergedRes.status !== 0) {
    return { baseRef, branches: [], warning: mergedRes.stderr.trim() || `git branch --merged ${baseRef} failed` };
  }
  const branches = filterMergedLocalBranches(mergedRes.stdout.split(/\r?\n/), { currentBranch });
  return { baseRef, branches, warning: '' };
}

export function inspectResidualWorktrees(repoRoot = ROOT, { gitExe = null } = {}) {
  const git = gitExe || resolveGitExecutable();
  const listRes = runGit(git, repoRoot, ['worktree', 'list', '--porcelain']);
  if (listRes.status !== 0) {
    return { total: 0, extra: [], warning: listRes.stderr.trim() || 'git worktree list failed' };
  }
  const entries = parseWorktreeListPorcelain(listRes.stdout);
  if (entries.length === 0) return { total: 0, extra: [], warning: '' };
  const mainNorm = path.resolve(entries[0].path).replace(/\\/g, '/').toLowerCase();
  const extra = [];
  for (const entry of entries.slice(1)) {
    const entryNorm = path.resolve(entry.path).replace(/\\/g, '/').toLowerCase();
    if (entryNorm === mainNorm) continue;
    const exists = fs.existsSync(entry.path);
    extra.push({
      path: entry.path,
      branch: entry.branch.replace(/^refs\/heads\//, ''),
      detached: entry.detached,
      prunable: entry.prunable || !exists,
      locked: entry.locked,
    });
  }
  return { total: entries.length, extra, warning: '' };
}

export function runEntropyAudit({
  repoRoot = ROOT,
  baseRef = 'origin/main',
  warnPct = 95,
  gitExe = null,
} = {}) {
  let resolvedGit = gitExe;
  let gitWarning = '';
  if (!resolvedGit) {
    try {
      resolvedGit = resolveGitExecutable();
    } catch (error) {
      gitWarning = error.message;
    }
  }

  const nearRatchet = findNearRatchetFiles(repoRoot, { warnPct });
  const brokenDocPaths = findBrokenDocPaths(repoRoot);
  const worktrees = resolvedGit
    ? inspectResidualWorktrees(repoRoot, { gitExe: resolvedGit })
    : { total: 0, extra: [], warning: gitWarning };
  const mergedBranches = resolvedGit
    ? findMergedLocalBranches(repoRoot, { baseRef, gitExe: resolvedGit })
    : { baseRef, branches: [], warning: gitWarning };

  const issueCount = worktrees.extra.length
    + mergedBranches.branches.length
    + nearRatchet.items.length
    + brokenDocPaths.missing.length;

  return {
    ok: issueCount === 0,
    issueCount,
    worktrees,
    mergedBranches,
    nearRatchet,
    brokenDocPaths,
  };
}

export function formatEntropyReport(report) {
  const lines = ['[audit-entropy] Zero-token deterministic repository entropy report:'];

  if (report.worktrees.warning) {
    lines.push(`- Worktrees: skipped (${report.worktrees.warning})`);
  } else if (report.worktrees.extra.length === 0) {
    lines.push(`- Worktrees: OK (0 residual non-main worktrees)`);
  } else {
    lines.push(`- Worktrees: ${report.worktrees.extra.length} non-main worktree(s) found (run \`npm run gc:worktrees\` to inspect/clean):`);
    for (const wt of report.worktrees.extra.slice(0, 15)) {
      const tag = wt.prunable ? 'prunable/missing' : wt.branch || 'detached';
      lines.push(`    * ${wt.path} [${tag}]`);
    }
    if (report.worktrees.extra.length > 15) {
      lines.push(`    ... and ${report.worktrees.extra.length - 15} more (pass --json for full list)`);
    }
  }

  if (report.mergedBranches.warning) {
    lines.push(`- Merged local branches: skipped (${report.mergedBranches.warning})`);
  } else if (report.mergedBranches.branches.length === 0) {
    lines.push(`- Merged local branches (${report.mergedBranches.baseRef}): OK (0 stale branches)`);
  } else {
    lines.push(`- Merged local branches (${report.mergedBranches.baseRef}): ${report.mergedBranches.branches.length} deletable branch(es):`);
    for (const b of report.mergedBranches.branches) {
      lines.push(`    * ${b}  (git branch -d ${b})`);
    }
  }

  if (report.nearRatchet.items.length === 0) {
    lines.push(`- Line-count ratchet (>=${report.nearRatchet.warnPct}%): OK (${report.nearRatchet.checked} files checked)`);
  } else {
    lines.push(`- Line-count ratchet (>=${report.nearRatchet.warnPct}%): ${report.nearRatchet.items.length} file(s) near or over ceiling:`);
    for (const item of report.nearRatchet.items.slice(0, 15)) {
      const flag = item.overCeiling ? ' OVER' : '';
      lines.push(`    * ${item.file}: ${item.lines}/${item.ceiling} lines (${item.pct}%)${flag}`);
    }
    if (report.nearRatchet.items.length > 15) {
      lines.push(`    ... and ${report.nearRatchet.items.length - 15} more (pass --json for full list)`);
    }
  }

  if (report.brokenDocPaths.missing.length === 0) {
    lines.push(`- Doc path references: OK (${report.brokenDocPaths.checkedPaths} paths across ${report.brokenDocPaths.checkedDocs} docs)`);
  } else {
    lines.push(`- Doc path references: ${report.brokenDocPaths.missing.length} broken reference(s):`);
    for (const item of report.brokenDocPaths.missing) {
      lines.push(`    * ${item.doc}: ${item.ref} (${item.reason})`);
    }
  }

  return lines.join('\n');
}

function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      json: { type: 'boolean', default: false },
      strict: { type: 'boolean', default: false },
      base: { type: 'string', default: 'origin/main' },
      'warn-pct': { type: 'string', default: '95' },
    },
    strict: true,
  });
  const warnPct = Number(values['warn-pct']);
  if (!Number.isFinite(warnPct) || warnPct <= 0 || warnPct > 100) {
    throw new Error(`Invalid --warn-pct value: ${values['warn-pct']} (expected 1-100)`);
  }
  const report = runEntropyAudit({ repoRoot: ROOT, baseRef: values.base, warnPct });
  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatEntropyReport(report));
  }
  if (values.strict && !report.ok) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  try {
    main();
  } catch (error) {
    console.error(`[audit-entropy] FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
