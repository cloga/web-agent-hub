import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { classifyRiskTier, loadHumanApprovalPolicy } from '../agent-risk-tier.mjs';

const cli = fileURLToPath(new URL('../agent-risk-tier.mjs', import.meta.url));

test('owner-protected control-plane paths override ordinary docs, tests and source classification', () => {
  const policy = loadHumanApprovalPolicy();
  for (const file of [
    'AGENTS.md',
    'api/src/lib/humanBoundaryGate.js',
    'api/src/lib/superMaster.js',
    'api/src/lib/superMasterCadence.js',
    'api/src/lib/superMasterThroughputWake.js',
    'api/src/lib/superMasterVerifier.js',
  ]) {
    const { tier, requiresHumanApproval, matchedPaths, matchedGroups } = classifyRiskTier({ files: [file], policy });
    assert.deepEqual({ tier, requiresHumanApproval, matchedPaths, matchedGroups },
      { tier: 'L3', requiresHumanApproval: true, matchedPaths: [file], matchedGroups: ['owner_protected'] }, file);
  }
  for (const [file, expected] of [
    ['README.md', 'L1'],
    ['docs/research/2026-12-17-risk-tier-autonomy-formula.md', 'L1'],
    ['scripts/test/agent-risk-tier.test.mjs', 'L1'],
    ['api/test/factory-metamonitor.test.js', 'L1'],
    ['api/src/lib/factoryMetamonitor.js', 'L2'],
  ]) {
    const { tier, requiresHumanApproval, matchedGroups } = classifyRiskTier({ files: [file], policy });
    assert.deepEqual({ tier, requiresHumanApproval, matchedGroups },
      { tier: expected, requiresHumanApproval: false, matchedGroups: [] }, file);
  }
});

test('classifies low-risk changes, normalizes paths and gives explicit protection precedence', () => {
  const policy = loadHumanApprovalPolicy();
  policy.groups.owner_protected.prefixes.push('docs/internal/');
  const classify = (files, addedLinesByPath) => classifyRiskTier({ files, policy, addedLinesByPath });
  assert.equal(classify(['README.md', 'docs/diagram.svg', 'api/test/example.test.js']).tier, 'L1');
  assert.equal(classify(['scripts/test/fixtures/local-ci-lock-worker.mjs']).tier, 'L1');
  assert.equal(classify(['web/example.test.mjs']).tier, 'L1');
  assert.equal(classify(['.github/dependabot.test.yml']).tier, 'L2');
  assert.equal(classify(['api/src/index.js', 'README.md']).tier, 'L2');
  assert.equal(classify(['docs/internal-old/file.md']).tier, 'L1');
  assert.deepEqual(classify(['.\\docs\\internal\\manual.md', 'scripts/agent-risk-tier.mjs',
    'docs/internal/manual.md']), {
    tier: 'L3', requiresHumanApproval: true,
    reasons: ['Matched Opt-In approval paths.'],
    matchedPaths: ['docs/internal/manual.md', 'scripts/agent-risk-tier.mjs'],
    matchedGroups: ['approval_policy_self', 'owner_protected'], dynamicTriggers: [],
  });
  assert.equal(classify(['api/src/index.js'], {
    'api/src/index.js': ['// Clarify the behavior', '/* Explain why */'],
  }).tier, 'L2', 'added comments cannot prove that executable lines were not deleted');
  assert.throws(() => classify(['docs/../api/index.js']), /path/i);
});

test('workflow classification scans added lines and fails closed if they are unknown', () => {
  const workflow = '.github/workflows/topic.yml';
  const classify = (addedLinesByPath) => classifyRiskTier({ files: [workflow], addedLinesByPath });
  assert.equal(classify({ [workflow]: [] }).tier, 'L2');
  assert.equal(classifyRiskTier({ files: ['.github/workflows/topic.test.yml'],
    addedLinesByPath: { '.github/workflows/topic.test.yml': [] } }).tier, 'L2');
  assert.throws(() => classify(), /diff/i);
  assert.deepEqual(classify({ [workflow]: ['permissions: read-all', 'secrets.ONE', 'secrets.TWO'] }).dynamicTriggers,
    [{ path: workflow, keyword: 'permissions:' }, { path: workflow, keyword: 'secrets.' }]);
});

test('CLI detects both ends of a rename, treats workflow removals as non-triggers, and fails closed', (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'wah-risk-tier-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  const run = (...args) => spawnSync(process.execPath, [cli, ...args, '--json'], { cwd, encoding: 'utf8' });
  git('init');
  mkdirSync(path.join(cwd, 'config'));
  mkdirSync(path.join(cwd, '.github', 'workflows'), { recursive: true });
  writeFileSync(path.join(cwd, 'config', 'human-approval-paths.json'), JSON.stringify(loadHumanApprovalPolicy()));
  const workflow = '.github/workflows/topic.yml';
  writeFileSync(path.join(cwd, workflow), 'permissions: read-all\nname: original\n');
  writeFileSync(path.join(cwd, 'owner-note.md'), 'protected\n');
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
  };
  commit();
  const base = git('rev-parse', 'HEAD').toString().trim();
  writeFileSync(path.join(cwd, workflow), 'name: updated\n');
  commit();
  assert.equal(JSON.parse(run('--base', base).stdout).tier, 'L2');
  writeFileSync(path.join(cwd, workflow), 'name: updated\non: pull_request_target\n');
  commit();
  writeFileSync(path.join(cwd, workflow), 'permissions: read-all\nname: original\n');
  assert.equal(JSON.parse(run('--base', base).stdout).tier, 'L3', 'A dirty tree cannot hide a committed L3 change');
  writeFileSync(path.join(cwd, workflow), 'name: updated\n');
  git('mv', 'owner-note.md', 'moved.md');
  const policy = loadHumanApprovalPolicy(cwd);
  policy.groups.owner_protected.exact_paths.push('owner-note.md');
  writeFileSync(path.join(cwd, 'config', 'human-approval-paths.json'), JSON.stringify(policy));
  commit();
  assert.deepEqual(JSON.parse(run('--base', base).stdout).matchedPaths,
    ['config/human-approval-paths.json', 'owner-note.md']);
  const protectedBase = git('rev-parse', 'HEAD').toString().trim();
  policy.groups.owner_protected.exact_paths = [];
  writeFileSync(path.join(cwd, 'config', 'human-approval-paths.json'), JSON.stringify(policy));
  writeFileSync(path.join(cwd, 'owner-note.md'), 'new owner note\n');
  commit();
  assert.deepEqual(JSON.parse(run('--base', protectedBase).stdout).matchedPaths,
    ['config/human-approval-paths.json', 'owner-note.md'], 'A change cannot remove its base protection');
  assert.notEqual(run('--base', '--bad-ref').status, 0);
  assert.notEqual(run('--files', 'a,,b').status, 0);
  rmSync(path.join(cwd, 'config', 'human-approval-paths.json'));
  assert.notEqual(run('--files', 'README.md').status, 0);
});
