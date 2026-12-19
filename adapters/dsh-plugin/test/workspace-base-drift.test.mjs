import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectWorkspaceTree } from '../src/runtime.mjs';
import { inspectGitWorkspace } from '../../shared/gitRepo.mjs';

test('DSH reports workspace drift against the local origin default branch, not the current branch', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-base-drift-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe', encoding: 'utf8' }).trim();
  git('init', '-b', 'worker');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('commit', '--allow-empty', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-m', 'next');
  git('update-ref', 'refs/remotes/origin/release/stable', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release/stable');
  git('checkout', '--detach', base);
  const context = { workspaceRegistry: { list: () => [{ id: 'ws', path: dir }] } };
  const options = { inspectGit: (dirPath) => inspectGitWorkspace(dirPath, { timeoutMs: 4000, cacheTtlMs: 0 }) };
  let [workspace] = await collectWorkspaceTree(context, options);
  assert.equal(workspace.git.behindBase, 1);
  assert.equal(workspace.git.baseBranch, 'release/stable');
  assert.ok(Number.isFinite(Date.parse(workspace.git.baseDriftCheckedAt)));

  git('symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
  [workspace] = await collectWorkspaceTree(context, options);
  assert.equal(Object.hasOwn(workspace.git, 'behindBase'), false);
});
