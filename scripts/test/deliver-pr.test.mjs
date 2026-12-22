import test from 'node:test';
import assert from 'node:assert/strict';
import { hasWebOrProbeChanges, planDeliverSteps, runDeliverPr } from '../deliver-pr.mjs';

test('deliver-pr: detects web/ and browser probe changes accurately', () => {
  assert.equal(hasWebOrProbeChanges(['adapters/shared/toolGuards.mjs', 'scripts/deliver-pr.mjs']), false);
  assert.equal(hasWebOrProbeChanges(['web/favorites.js']), true);
  assert.equal(hasWebOrProbeChanges(['scripts/verify-web-mobile.mjs']), true);
});

test('deliver-pr: planDeliverSteps selects --browser=auto only when UI/probe files changed', () => {
  const nonUi = planDeliverSteps({ changedFiles: ['api/src/lib/hostUpdates.js'], push: false });
  assert.equal(nonUi.browserAuto, false);
  assert.deepEqual(nonUi.steps.map((s) => s.id), ['fetch-rebase', 'verify-fast', 'risk-tier']);
  assert.deepEqual(nonUi.steps[1].args, ['scripts/verify-fast.mjs']);

  const ui = planDeliverSteps({ changedFiles: ['web/styles.css'], skipRebase: true, push: true, branch: 'fix/ui' });
  assert.equal(ui.browserAuto, true);
  assert.deepEqual(ui.steps.map((s) => s.id), ['verify-fast', 'risk-tier', 'push']);
  assert.deepEqual(ui.steps[0].args, ['scripts/verify-fast.mjs', '--browser=auto']);
});

test('deliver-pr: blocks protected main branch and dirty working tree', () => {
  const onMain = runDeliverPr({}, {
    git: 'git',
    runCmd: (cmd, args) => {
      if (args[0] === 'rev-parse') return { status: 0, stdout: 'main\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(onMain.ok, false);
  assert.equal(onMain.stage, 'branch-guard');

  const dirty = runDeliverPr({}, {
    git: 'git',
    runCmd: (cmd, args) => {
      if (args[0] === 'rev-parse') return { status: 0, stdout: 'feat/test\n', stderr: '' };
      if (args[0] === 'status') return { status: 0, stdout: ' M adapters/shared/toolGuards.mjs\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(dirty.ok, false);
  assert.equal(dirty.stage, 'dirty-tree');
});

test('deliver-pr: enforces L3 stop-gate unless --ack-l3 is passed, and supports dry-run', () => {
  const makeRunner = (tier) => (cmd, args) => {
    if (args[0] === 'rev-parse') return { status: 0, stdout: 'feat/guard\n', stderr: '' };
    if (args[0] === 'status') return { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'diff') return { status: 0, stdout: 'adapters/shared/toolGuards.mjs\n', stderr: '' };
    if (args[0] === 'scripts/agent-risk-tier.mjs') {
      return { status: 0, stdout: JSON.stringify({ tier, files: ['adapters/shared/toolGuards.mjs'] }), stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };

  const dry = runDeliverPr({ dryRun: true }, { git: 'git', runCmd: makeRunner('L2') });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.browserAuto, false);

  const l3Blocked = runDeliverPr({ skipRebase: true }, { git: 'git', runCmd: makeRunner('L3') });
  assert.equal(l3Blocked.ok, false);
  assert.equal(l3Blocked.stage, 'l3-gate');
  assert.equal(l3Blocked.tier, 'L3');

  const l3Acked = runDeliverPr({ skipRebase: true, ackL3: true, push: true }, { git: 'git', runCmd: makeRunner('L3') });
  assert.equal(l3Acked.ok, true);
  assert.equal(l3Acked.tier, 'L3');
  assert.equal(l3Acked.pushed, true);

  const unknownBlocked = runDeliverPr({ skipRebase: true, ackL3: true }, { git: 'git', runCmd: makeRunner('') });
  assert.equal(unknownBlocked.ok, false);
  assert.equal(unknownBlocked.stage, 'risk-tier-unknown');

  const seenEnvs = [];
  const withCustomGit = runDeliverPr({ skipRebase: true }, {
    git: '/opt/custom-git/bin/git',
    env: { PATH: '/usr/bin' },
    runCmd: (cmd, args, opts) => {
      if (args[0] === 'scripts/verify-fast.mjs' || args[0] === 'scripts/agent-risk-tier.mjs') {
        seenEnvs.push(opts?.env?.PATH || '');
      }
      return makeRunner('L2')(cmd, args);
    },
  });
  assert.equal(withCustomGit.ok, true);
  assert.equal(seenEnvs.length, 2);
  assert.ok(seenEnvs.every((p) => p.startsWith('/opt/custom-git/bin')));
});
