import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { isAllowedWorktreePath, parseWorktreePorcelain } from '../prune-stale-worktrees.mjs';

const cli = fileURLToPath(new URL('../prune-stale-worktrees.mjs', import.meta.url));

function canon(p) {
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    // Path may have been removed.
  }
  const normalized = resolved.replaceAll('\\', '/').replace(/\/+$/, '') || '/';
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function setupFixture(t) {
  const sandbox = fs.mkdtempSync(path.join(tmpdir(), 'wah-prune-wt-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

  const originDir = path.join(sandbox, 'origin.git');
  const mainDir = path.join(sandbox, 'main');
  const allowedTmp = path.join(sandbox, 'allowed-tmp');
  const outsideDir = path.join(sandbox, 'outside-sibling');
  fs.mkdirSync(allowedTmp, { recursive: true });

  const git = (cwd, ...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      { cwd, encoding: 'utf8', stdio: 'pipe', windowsHide: true },
    ).trim();

  fs.mkdirSync(originDir, { recursive: true });
  git(originDir, 'init', '--bare', '--initial-branch=main');
  git(sandbox, 'clone', originDir, mainDir);
  fs.writeFileSync(path.join(mainDir, 'README.md'), 'hello\n');
  git(mainDir, 'add', '.');
  git(mainDir, 'commit', '-m', 'init');
  git(mainDir, 'push', '-u', 'origin', 'main');

  const runCli = (args, { cwd = mainDir } = {}) => {
    const res = spawnSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, TEMP: allowedTmp, TMP: allowedTmp, TMPDIR: allowedTmp },
    });
    return {
      status: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      json: res.stdout.trim().startsWith('{') ? JSON.parse(res.stdout) : null,
    };
  };

  return { sandbox, originDir, mainDir, allowedTmp, outsideDir, git, runCli };
}

test('parseWorktreePorcelain and isAllowedWorktreePath handle attributes and path allowlist', () => {
  const sample = [
    'worktree /repo/main',
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/main',
    '',
    'worktree /tmp/wt-locked',
    'HEAD 2222222222222222222222222222222222222222',
    'branch refs/heads/feat/locked',
    'locked in active use',
    '',
    'worktree /tmp/wt-gone',
    'HEAD 3333333333333333333333333333333333333333',
    'detached',
    'prunable gitdir file points to non-existent location',
    '',
  ].join('\n');

  const parsed = parseWorktreePorcelain(sample);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].branch, 'main');
  assert.equal(parsed[1].locked, true);
  assert.equal(parsed[1].lockReason, 'in active use');
  assert.equal(parsed[2].detached, true);
  assert.equal(parsed[2].prunable, true);

  const fakeTmp = [canon(path.join(tmpdir(), 'custom-temp-root'))];
  assert.equal(isAllowedWorktreePath(path.join(tmpdir(), 'custom-temp-root', 'wt-a'), fakeTmp), true);
  assert.equal(isAllowedWorktreePath('/work/repo/.worktrees/wt-b', fakeTmp), true);
  assert.equal(isAllowedWorktreePath('/work/repo/.git/worktrees-dev/wt-c', fakeTmp), true);
  assert.equal(isAllowedWorktreePath('/work/copilot-worktrees/wt-d', fakeTmp), true);
  assert.equal(isAllowedWorktreePath('/work/my-manual-checkout', fakeTmp), false);
});

test('dry-run vs apply enforces all fail-closed invariants on real isolated git repo', (t) => {
  const { mainDir, allowedTmp, outsideDir, git, runCli } = setupFixture(t);

  const wtDirtyModified = path.join(allowedTmp, 'wt-dirty-modified');
  const wtDirtyUntracked = path.join(allowedTmp, 'wt-dirty-untracked');
  const wtUnmerged = path.join(allowedTmp, 'wt-unmerged');
  const wtLocked = path.join(allowedTmp, 'wt-locked');
  const wtCleanMerged = path.join(allowedTmp, 'wt-clean-merged');
  const wtTooNew = path.join(allowedTmp, 'wt-too-new');
  const wtPrunable = path.join(allowedTmp, 'wt-prunable');
  const wtOutside = path.join(outsideDir, 'wt-outside');

  // 1. Dirty (modified tracked file)
  git(mainDir, 'worktree', 'add', '-b', 'feat/dirty-mod', wtDirtyModified, 'origin/main');
  fs.writeFileSync(path.join(wtDirtyModified, 'README.md'), 'modified\n');

  // 2. Dirty (untracked file)
  git(mainDir, 'worktree', 'add', '-b', 'feat/dirty-untracked', wtDirtyUntracked, 'origin/main');
  fs.writeFileSync(path.join(wtDirtyUntracked, 'scratch.txt'), 'untracked\n');

  // 3. Unmerged commit
  git(mainDir, 'worktree', 'add', '-b', 'feat/unmerged', wtUnmerged, 'origin/main');
  fs.writeFileSync(path.join(wtUnmerged, 'wip.txt'), 'wip\n');
  git(wtUnmerged, 'add', '.');
  git(wtUnmerged, 'commit', '-m', 'unmerged commit');

  // 4. Locked clean merged worktree
  git(mainDir, 'worktree', 'add', '-b', 'feat/locked', wtLocked, 'origin/main');
  git(mainDir, 'worktree', 'lock', wtLocked, '--reason', 'do not prune');

  // 5. Clean merged worktree aged > 1 hour (candidate under default --min-age-hours 1)
  git(mainDir, 'worktree', 'add', '-b', 'feat/clean-merged', wtCleanMerged, 'origin/main');
  const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000);
  fs.utimesSync(path.join(wtCleanMerged, '.git'), twoHoursAgo, twoHoursAgo);
  fs.utimesSync(wtCleanMerged, twoHoursAgo, twoHoursAgo);

  // 6. Brand-new clean merged worktree (skipped as too-new under default --min-age-hours 1)
  git(mainDir, 'worktree', 'add', '-b', 'feat/too-new', wtTooNew, 'origin/main');

  // 7. Missing / prunable directory under allowed temp root (candidate)
  git(mainDir, 'worktree', 'add', '-b', 'feat/prunable', wtPrunable, 'origin/main');
  fs.rmSync(wtPrunable, { recursive: true, force: true });

  // 8. Non-temp path outside allowlist
  fs.mkdirSync(outsideDir, { recursive: true });
  git(mainDir, 'worktree', 'add', '-b', 'feat/outside', wtOutside, 'origin/main');

  // Default dry-run (min-age-hours=1) reports candidates without deleting anything
  const dry = runCli(['--json']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.json.dryRun, true);
  assert.equal(dry.json.baseRef, 'origin/main');
  assert.deepEqual(dry.json.removed, []);
  assert.deepEqual(dry.json.errors, []);

  const skipByPath = new Map(dry.json.skipped.map((s) => [canon(s.path), s.reason]));
  assert.equal(skipByPath.get(canon(mainDir)), 'primary');
  assert.equal(skipByPath.get(canon(wtDirtyModified)), 'dirty');
  assert.equal(skipByPath.get(canon(wtDirtyUntracked)), 'dirty');
  assert.equal(skipByPath.get(canon(wtUnmerged)), 'unmerged');
  assert.equal(skipByPath.get(canon(wtLocked)), 'locked');
  assert.equal(skipByPath.get(canon(wtTooNew)), 'too-new');
  assert.equal(skipByPath.get(canon(wtOutside)), 'outside-allowlist');

  const candByPath = new Map(dry.json.candidates.map((c) => [canon(c.path), c.reason]));
  assert.equal(candByPath.get(canon(wtCleanMerged)), 'stale-merged');
  assert.equal(candByPath.get(canon(wtPrunable)), 'prunable');
  assert.equal(fs.existsSync(wtCleanMerged), true, 'dry-run must never delete worktree');

  // Apply with --delete-merged-branches removes only eligible worktrees and deletes merged branch
  const applied = runCli(['--apply', '--delete-merged-branches', '--json']);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(applied.json.dryRun, false);
  assert.deepEqual(applied.json.errors, []);

  const removedMap = new Map(applied.json.removed.map((r) => [canon(r.path), r]));
  assert.equal(removedMap.has(canon(wtCleanMerged)), true);
  assert.equal(removedMap.get(canon(wtCleanMerged)).branchDeleted, true);
  assert.equal(removedMap.has(canon(wtPrunable)), true);
  assert.equal(fs.existsSync(wtCleanMerged), false, 'clean merged worktree should be removed');

  // Protected worktrees must all remain intact
  assert.equal(fs.existsSync(mainDir), true);
  assert.equal(fs.existsSync(wtDirtyModified), true);
  assert.equal(fs.existsSync(wtDirtyUntracked), true);
  assert.equal(fs.existsSync(wtUnmerged), true);
  assert.equal(fs.existsSync(wtLocked), true);
  assert.equal(fs.existsSync(wtTooNew), true);
  assert.equal(fs.existsSync(wtOutside), true);

  // Verify feat/clean-merged branch deleted, while protected/other branches remain
  const branches = git(mainDir, 'branch', '--format=%(refname:short)').split(/\r?\n/).filter(Boolean);
  assert.equal(branches.includes('feat/clean-merged'), false);
  assert.equal(branches.includes('main'), true);
  assert.equal(branches.includes('feat/unmerged'), true);
  assert.equal(branches.includes('feat/locked'), true);
  assert.equal(branches.includes('feat/too-new'), true);
  assert.equal(branches.includes('feat/outside'), true);

  // Running from inside a worktree must never prune current cwd even with --include-all-paths
  const fromInside = runCli(['--include-all-paths', '--min-age-hours', '0', '--json'], { cwd: wtOutside });
  assert.equal(fromInside.status, 0, fromInside.stderr);
  const insideSkip = new Map(fromInside.json.skipped.map((s) => [canon(s.path), s.reason]));
  assert.equal(insideSkip.get(canon(wtOutside)), 'current-cwd');

  // Conflicting flags or invalid base ref fail closed with non-zero exit
  assert.notEqual(runCli(['--apply', '--dry-run']).status, 0);
  assert.notEqual(runCli(['--base', 'refs/heads/does-not-exist']).status, 0);
});
