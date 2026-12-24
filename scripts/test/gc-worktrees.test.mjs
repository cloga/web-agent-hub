import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseWorktreeListPorcelain, classifyWorktree, parseWorktreeGcArgs } from '../gc-worktrees.mjs';
import { verifyScheduledPatrolGuards } from '../verify-repo-guardrails.mjs';

test('parseWorktreeListPorcelain parses branches, detached HEAD, locked, and prunable entries', () => {
  const raw = [
    'worktree /repo',
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/main',
    '',
    'worktree /repo/.worktrees/merged-feat',
    'HEAD 2222222222222222222222222222222222222222',
    'branch refs/heads/feat/merged',
    '',
    'worktree /repo/.worktrees/detached-old',
    'HEAD 3333333333333333333333333333333333333333',
    'detached',
    'locked reason',
    '',
    'worktree /repo/.worktrees/gone',
    'HEAD 4444444444444444444444444444444444444444',
    'detached',
    'prunable gitdir file points to non-existent location',
    '',
  ].join('\n');

  const entries = parseWorktreeListPorcelain(raw);
  assert.equal(entries.length, 4);
  assert.equal(entries[0].branch, 'refs/heads/main');
  assert.equal(entries[1].branch, 'refs/heads/feat/merged');
  assert.equal(entries[2].detached, true);
  assert.equal(entries[2].locked, true);
  assert.equal(entries[3].prunable, true);
});

test('classifyWorktree keeps main, cwd, dirty, locked, unmerged, and default upstream-gone worktrees', () => {
  const mainPath = '/repo';
  const cwdPath = '/repo/.worktrees/active';

  assert.equal(
    classifyWorktree({ path: mainPath, branch: 'refs/heads/main', detached: false, locked: false, prunable: false },
      { mainPath, cwdPath, isDirty: false, isMergedIntoBase: true }).action,
    'keep',
  );
  assert.equal(
    classifyWorktree({ path: cwdPath, branch: 'refs/heads/feat/active', detached: false, locked: false, prunable: false },
      { mainPath, cwdPath, isDirty: false, isMergedIntoBase: true }).reason,
    'current_cwd',
  );
  assert.equal(
    classifyWorktree({ path: '/repo/.worktrees/dirty', branch: 'refs/heads/feat/x', detached: false, locked: false, prunable: false },
      { mainPath, cwdPath, isDirty: true, isMergedIntoBase: true }).reason,
    'dirty',
  );
  assert.equal(
    classifyWorktree({ path: '/repo/.worktrees/wip', branch: 'refs/heads/feat/wip', detached: false, locked: false, prunable: false },
      { mainPath, cwdPath, isDirty: false, isMergedIntoBase: false }).reason,
    'unmerged',
  );
  assert.equal(
    classifyWorktree({ path: '/repo/.worktrees/locked', branch: 'refs/heads/feat/l', detached: false, locked: true, prunable: false },
      { mainPath, cwdPath, isDirty: false, isMergedIntoBase: true }).reason,
    'locked',
  );
  assert.equal(
    classifyWorktree({ path: '/repo/.worktrees/missing', branch: '', detached: true, locked: false, prunable: true },
      { mainPath, cwdPath, isDirty: false, isMergedIntoBase: false, exists: false }).action,
    'prune',
  );

  const removable = classifyWorktree(
    { path: '/repo/.worktrees/done', branch: 'refs/heads/feat/done', detached: false, locked: false, prunable: false },
    { mainPath, cwdPath, isDirty: false, isMergedIntoBase: true },
  );
  assert.equal(removable.action, 'remove');
  assert.equal(removable.reason, 'clean_merged_branch');
  assert.equal(removable.branchName, 'feat/done');

  // Upstream [gone] is kept by default to prevent deleting unmerged local commits.
  const goneDefault = classifyWorktree(
    { path: '/repo/.worktrees/squashed', branch: 'refs/heads/feat/squashed', detached: false, locked: false, prunable: false },
    { mainPath, cwdPath, isDirty: false, isMergedIntoBase: false, isUpstreamGone: true },
  );
  assert.equal(goneDefault.action, 'keep');
  assert.equal(goneDefault.reason, 'upstream_gone_opt_in');

  const goneOptIn = classifyWorktree(
    { path: '/repo/.worktrees/squashed', branch: 'refs/heads/feat/squashed', detached: false, locked: false, prunable: false },
    { mainPath, cwdPath, isDirty: false, isMergedIntoBase: false, isUpstreamGone: true, includeGone: true },
  );
  assert.equal(goneOptIn.action, 'remove');
  assert.equal(goneOptIn.reason, 'clean_upstream_gone');
  assert.equal(goneOptIn.branchName, 'feat/squashed');
});

test('parseWorktreeGcArgs accepts both --include-gone and --delete-gone plus --apply and --base', () => {
  assert.deepEqual(parseWorktreeGcArgs([]), { apply: false, includeGone: false, baseRef: 'origin/main' });
  assert.deepEqual(parseWorktreeGcArgs(['--apply', '--include-gone']), { apply: true, includeGone: true, baseRef: 'origin/main' });
  assert.deepEqual(parseWorktreeGcArgs(['--delete-gone', '--base', 'upstream/main']), { apply: false, includeGone: true, baseRef: 'upstream/main' });
  assert.deepEqual(parseWorktreeGcArgs(['--apply', '--base=origin/release']), { apply: true, includeGone: false, baseRef: 'origin/release' });
});

test('verifyScheduledPatrolGuards rejects unguarded app.timer even when followed by a guarded timer', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'patrol-guard-'));
  try {
    const fnDir = path.join(tmp, 'api', 'src', 'functions');
    fs.mkdirSync(fnDir, { recursive: true });
    fs.writeFileSync(path.join(fnDir, 'badTimer.js'), `
      app.timer('sneakyPatrol', {
        schedule: '0 */5 * * * *',
        handler: async () => { await runExpensivePatrol(); },
      });
      app.timer('guardedPatrol', {
        schedule: '0 */15 * * * *',
        handler: async () => {
          if (!isScheduledPatrolsEnabled()) return;
          await runOtherPatrol();
        },
      });
    `);
    assert.throws(() => verifyScheduledPatrolGuards(tmp), /sneakyPatrol/);

    fs.writeFileSync(path.join(fnDir, 'badTimer.js'), `
      app.timer('guardedPatrol', {
        schedule: '0 */5 * * * *',
        handler: async () => {
          if (!isScheduledPatrolsEnabled()) return;
          await runExpensivePatrol();
        },
      });
    `);
    const result = verifyScheduledPatrolGuards(tmp);
    assert.equal(result.timersChecked, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
