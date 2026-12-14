import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executePremerge, preparePremerge } from '../../shared/workOrderPremerge.mjs';

const repo = 'cloga/web-agent-hub';
const headSha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const prUrl = `https://github.com/${repo}/pull/42`;
const jobs = ['api-unit', 'adapters-guardrails', 'browser-ux-probes', 'browser-ux-auth', 'browser-ux-suites'];
const checks = jobs.map((name, i) => ({
  id: i + 1, name, app: { id: 15368 }, head_sha: headSha, status: 'completed', conclusion: 'success',
}));
const pr = {
  number: 42, html_url: prUrl, state: 'open', draft: false, merged: false,
  head: { ref: 'feature', sha: headSha, repo: { full_name: repo } }, base: { ref: 'main', sha: baseSha, repo: { full_name: repo } },
};
const run = {
  id: 401, run_attempt: 2, event: 'pull_request', path: '.github/workflows/ci.yml', head_sha: headSha,
  head_branch: pr.head.ref, head_repository: pr.head.repo, status: 'completed', conclusion: 'success',
  pull_requests: [{ number: pr.number, head: pr.head, base: pr.base }],
};
const attemptJobs = checks.map(({ id, name, head_sha, status, conclusion }) => ({
  id, name, head_sha, status, conclusion, run_id: run.id, run_attempt: run.run_attempt,
}));
const tests = { command: 'npm run verify:fast', passed: true };
const review = { runId: 'sm_verify_r1', headSha, independentReadonly: true, verdict: 'PASS' };
const githubContext = { profileId: 'work', login: 'test-owner', configDir: os.tmpdir() };

function fixture(overrides = {}) {
  const { approvedHeadSha, riskTier = 'L2', mainSha = baseSha, claimed = true, checkRuns = checks } = overrides;
  const writes = [];
  let claims = 0;
  return {
    writes,
    claims: () => claims,
    args: {
      identity: {
        repo, prNumber: 42, prUrl, headSha, baseSha, reviewRunId: review.runId, review, riskTier, approvedHeadSha,
        tests, runId: run.id, runAttempt: run.run_attempt, ciCheckIds: checks.map(check => check.id), ...overrides.identity,
      },
      read: async (route) => {
        if (route === '/branches/main') return { protected: false,
          commit: { sha: claims && overrides.baseAfterClaim ? overrides.baseAfterClaim : mainSha } };
        if (route === `/commits/${headSha}/check-runs?per_page=100&filter=latest`) {
          return { check_runs: checkRuns, total_count: overrides.totalCount ?? checkRuns.length };
        }
        if (route === `/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${headSha}&per_page=30`) {
          const workflow_runs = overrides.runs ?? [run];
          return { workflow_runs, total_count: workflow_runs.length };
        }
        if (route === `/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=30`) {
          const jobs = overrides.attemptJobs ?? attemptJobs;
          return { jobs, total_count: jobs.length };
        }
        assert.equal(route, '/pulls/42');
        return { ...pr, ...overrides.pr };
      },
      classify: async () => overrides.localTier ?? riskTier,
      claim: async () => { claims++; return claimed; },
      squash: async (...args) => { writes.push(args); },
    },
  };
}

test('host prepares a non-draft same-repo PR with five exact-head checks even on unprotected main', async () => {
  const { args } = fixture();
  const worktreePath = os.tmpdir();
  const commands = { read: args.read, verifyLogin: async () => githubContext.login, classify: async (identity, cwd, runFast) => {
    assert.equal(identity.headSha, headSha);
    assert.equal(identity.baseSha, baseSha);
    assert.equal(cwd, worktreePath);
    assert.equal(runFast, true);
    return 'L2';
  } };
  const prepared = await preparePremerge({ prNumber: 42, worktreePath, githubContext }, commands);
  assert.deepEqual(prepared.ciCheckIds, [1, 2, 3, 4, 5]);
  assert.equal(prepared.githubProfileId, 'work');
  assert.equal(prepared.githubLogin, 'test-owner');
  for (const change of [{ pr: { draft: true } }, { checkRuns: checks.slice(1) }, { mainSha: 'c'.repeat(40) }]) {
    await assert.rejects(preparePremerge({ prNumber: 42, worktreePath, githubContext }, { ...commands, read: fixture(change).args.read }));
  }
});

test('both host stages reject exact-head green jobs that are not from one exact PR CI attempt', async () => {
  for (const change of [
    { runs: [{ ...run, pull_requests: [{ ...run.pull_requests[0], base: { ...pr.base, sha: headSha } }] }] },
    { runs: [{ ...run, pull_requests: [{ ...run.pull_requests[0], number: 43 }] }] },
    { attemptJobs: [{ ...attemptJobs[0], run_attempt: 1 }, ...attemptJobs.slice(1)] },
    { attemptJobs: [{ ...attemptJobs[0], run_id: 402 }, ...attemptJobs.slice(1)] },
    { attemptJobs: [{ ...attemptJobs[0], id: 200 }, ...attemptJobs.slice(1)] },
  ]) {
    const unsafe = fixture(change);
    await assert.rejects(preparePremerge({ prNumber: 42, worktreePath: os.tmpdir(), githubContext }, {
      read: unsafe.args.read, verifyLogin: async () => githubContext.login, classify: unsafe.args.classify,
    }));
    await assert.rejects(executePremerge(unsafe.args));
    assert.equal(unsafe.claims(), 0);
    assert.deepEqual(unsafe.writes, []);
  }
});

test('host fast-check subprocess uses the normal diff plan and budgets for a bounded full fallback', async (t) => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'wah-premerge-test-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const worktreePath = path.join(tmp, 'topic');
  await mkdir(path.join(worktreePath, 'scripts'), { recursive: true });
  await writeFile(path.join(worktreePath, 'scripts', 'verify-fast.mjs'), '');
  await writeFile(path.join(worktreePath, 'package.json'), '{"scripts":{"verify:fast":"node scripts/verify-fast.mjs"}}');
  const { args } = fixture();
  const fastChecks = [];
  await preparePremerge({
    prNumber: 42, worktreePath, workspaceDir: tmp, githubContext,
    runProcess: async (_file, argv, options) => {
      const [command, subcommand] = argv;
      if (command === 'api') {
        const endpoint = argv.at(-1);
        const data = endpoint === 'user' ? { login: githubContext.login }
          : await args.read(endpoint.slice(`repos/${repo}`.length));
        return { stdout: JSON.stringify(data) };
      }
      if (command.endsWith('risk.mjs')) return { stdout: '{"tier":"L2","requiresHumanApproval":false}' };
      if (command.endsWith('verify-fast.mjs')) {
        fastChecks.push(options);
        return { stdout: '' };
      }
      if (command === 'worktree') return { stdout: `worktree ${worktreePath}\0HEAD ${headSha}\0\0` };
      if (command === 'rev-parse') {
        return { stdout: subcommand === '--show-toplevel' ? tmp : subcommand === 'HEAD' ? headSha : baseSha };
      }
      if (command === 'remote') return { stdout: `https://github.com/${repo}.git` };
      if (command === 'status' || command === 'show') return { stdout: '' };
      assert.equal(command, 'merge-base');
      return { stdout: baseSha };
    },
  });
  assert.equal(fastChecks.length, 1);
  const [{ timeout, env }] = fastChecks;
  assert.equal(Object.keys(env).some(name => /^GIT_CONFIG_/i.test(name)), false);
  assert.ok(timeout >= 600_000 && timeout <= 900_000, 'bounded budget must cover the measured 521-second fallback');
});

test('real command wiring invokes GitHub CLI in the prepared profile and refuses a different login', async () => {
  const workspaceDir = os.tmpdir();
  const invocations = [];
  await assert.rejects(preparePremerge({
    prNumber: 42, worktreePath: workspaceDir, workspaceDir, githubContext,
    runProcess: async (file, args, { env }) => {
      invocations.push({ file, args, configDir: env.GH_CONFIG_DIR });
      return { stdout: '{"login":"different-account"}' };
    },
  }), /GitHub profile identity mismatch/);
  assert.equal(invocations.length, 1);
  assert.match(invocations[0].file, /(?:^|[\\/])gh(?:\.exe)?$/i);
  assert.deepEqual(invocations[0].args, ['api', '--hostname', 'github.com', 'user']);
  assert.equal(invocations[0].configDir, githubContext.configDir);
});

test('host performs one exact-head squash only after live Actions checks and a successful claim on unprotected main', async () => {
  const { args, writes } = fixture();
  await executePremerge(args);
  assert.deepEqual(writes, [[42, headSha]]);
  const approved = fixture({ riskTier: 'L3', approvedHeadSha: headSha });
  await executePremerge(approved.args);
  assert.deepEqual(approved.writes, [[42, headSha]]);
  const pending = fixture({ claimed: 'in_flight' });
  assert.equal(await executePremerge(pending.args), 'in_flight');
  assert.deepEqual(pending.writes, []);
});

test('host keeps exact-head CI reruns in flight and never claims or merges while pending', async () => {
  const checkRuns = [{ ...checks[0], id: 9, status: 'in_progress', conclusion: null }, ...checks.slice(1)];
  const pending = fixture({ checkRuns, runs: [{ ...run, status: 'in_progress', conclusion: null }] });
  assert.equal(await executePremerge(pending.args), 'in_flight');
  assert.equal(pending.claims(), 0);
  assert.deepEqual(pending.writes, []);
  const failed = fixture({ checkRuns: [...checkRuns.slice(0, -1), { ...checks.at(-1), conclusion: 'failure' }] });
  await assert.rejects(executePremerge(failed.args));
  assert.equal(failed.claims(), 0);
});

test('host will not squash with missing, ambiguous or stale GitHub, Critic, local or Hub evidence', async () => {
  const badCheck = patch => [{ ...checks[0], ...patch }, ...checks.slice(1)];
  for (const change of [
    { mainSha: 'c'.repeat(40) }, { baseAfterClaim: 'c'.repeat(40) }, { claimed: false },
    { pr: { draft: true } }, { pr: { head: { ...pr.head, sha: baseSha } } },
    { pr: { head: { ...pr.head, repo: { full_name: 'someone/fork' } } } },
    { checkRuns: checks.slice(1) }, { checkRuns: [...checks, { ...checks[0], id: 9 }] }, { totalCount: 6 },
    { checkRuns: badCheck({ id: 9 }) }, { checkRuns: badCheck({ app: { id: 9 } }) },
    { checkRuns: badCheck({ head_sha: baseSha }) }, { checkRuns: badCheck({ conclusion: 'failure' }) },
    { checkRuns: badCheck({ status: 'in_progress', conclusion: 'failure' }) },
    { identity: { runAttempt: 1 } }, { identity: { runId: 402 } },
    { identity: { review: undefined } }, { identity: { reviewRunId: 'old_run' } },
    { identity: { review: { ...review, headSha: baseSha } } },
    { identity: { review: { ...review, independentReadonly: false } } },
    { identity: { tests: undefined } }, { localTier: 'L1' },
    { riskTier: 'L3' }, { riskTier: 'L3', approvedHeadSha: baseSha },
  ]) {
    const unsafe = fixture(change);
    await assert.rejects(executePremerge(unsafe.args));
    assert.deepEqual(unsafe.writes, []);
    assert.equal(unsafe.claims(), change.claimed === false || change.baseAfterClaim ? 1 : 0);
  }
});
