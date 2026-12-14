'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  PREMERGE, REQUIRED_JOBS, selectVerificationStrategy, verifyPullRequest,
  bindCriticReview, mergeAuthorization, claimPremerge, githubConfirmedMergeBase,
} = require('../src/lib/workOrderPremerge');

const repo = 'cloga/web-agent-hub';
const headSha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const prUrl = `https://github.com/${repo}/pull/42`;
const pr = { repo, prNumber: 42, prUrl, headSha, baseSha };
const proof = {
  ...pr, state: 'pr_ready', riskTier: 'L2', tests: { command: 'npm run verify:fast', passed: true },
  ciCheckIds: [1, 2, 3, 4, 5], githubProfileId: 'work', githubLogin: 'test-owner',
  turnId: 't_new', deliveryKey: '1:0', recordedAt: new Date().toISOString(),
};
const run = {
  id: 123, event: 'pull_request', path: '.github/workflows/ci.yml', head_sha: headSha,
  head_branch: 'work/example', head_repository: { full_name: repo }, run_attempt: 1,
  pull_requests: [{ number: 42, head: { sha: headSha }, base: { ref: 'main', sha: baseSha } }],
  status: 'completed', conclusion: 'success',
};
const jobs = REQUIRED_JOBS.map((name, i) => ({
  id: i + 1, name, head_sha: headSha, run_id: 123, run_attempt: 1, status: 'completed', conclusion: 'success',
}));
const checks = jobs.map(({ id, name, head_sha, status, conclusion }) => ({
  id, name, head_sha, status, conclusion, app: { id: 15368 },
}));
const openPr = {
  number: 42, html_url: prUrl, state: 'open', draft: false, merged: false,
  head: { sha: headSha, ref: 'work/example', repo: { full_name: repo } },
  base: { sha: baseSha, ref: 'main', repo: { full_name: repo } },
};

function reader(overrides = {}) {
  return async (path) => {
    if (path === '/pulls/42') return overrides.pr || openPr;
    if (path === '/branches/main') return { protected: false, commit: { sha: overrides.baseSha || baseSha } };
    if (path === `/compare/${baseSha}...${headSha}`) return { status: 'ahead', merge_base_commit: { sha: baseSha } };
    if (path.startsWith('/actions/workflows/ci.yml/runs?')) {
      return { total_count: 1, workflow_runs: [overrides.run || run] };
    }
    if (path === '/actions/runs/123/attempts/1/jobs?per_page=30') {
      const result = overrides.jobs || jobs;
      return { total_count: result.length, jobs: result };
    }
    if (path === `/commits/${headSha}/check-runs?per_page=100&filter=latest`) {
      const result = overrides.checks || checks;
      return { total_count: overrides.totalCount ?? result.length, check_runs: result };
    }
    throw new Error(`Unexpected read: ${path}`);
  };
}

test('negotiation is confined to capable, single-host Super Master orders', () => {
  const input = {
    repo, taskType: 'implementation', executionMode: 'autopilot', dispatcher: 'sm',
    parallelVerification: true, hosts: [{ workOrderPremergeVersion: 2 }],
  };
  assert.equal(selectVerificationStrategy(input), PREMERGE);
  for (const change of [{ dispatcher: '' }, { hosts: [{}] }, { taskType: 'review' },
    { hosts: [{ capabilities: { unifiedPremerge: true, unifiedPremergeContractVersion: 1 } }] },
    { executionMode: 'hitl' }, { parallelVerification: false }, { repo: 'other/repo' }]) {
    assert.equal(selectVerificationStrategy({ ...input, ...change }), 'legacy_dual');
  }
});

test('only the current bound isolated session can supply the critic verdict and P0/P1 override PASS', () => {
  const order = {
    verifierSessionId: 'verifier-session', verifierHostId: 'reviewer', verificationRunId: 'r1',
    targetHostIds: ['worker'], nodes: { worker: { turnId: 't_new' } }, premergeDelivery: proof,
    premergeVerification: proof,
  };
  const verifier = { sessionId: 'verifier-session', hostId: 'reviewer', verificationRunId: 'r1' };
  const verdict = { headSha, verdict: 'PASS', findingSeverities: ['P2'] };
  assert.equal(bindCriticReview(order, verdict, verifier).verdict, 'PASS');
  for (const severity of ['P0', 'P1']) {
    assert.equal(bindCriticReview(order, { ...verdict, findingSeverities: [severity] }, verifier).verdict, 'BLOCK');
  }
  assert.equal(bindCriticReview(order, verdict, { ...verifier, hostId: 'worker' }), null);
  assert.equal(bindCriticReview(order, { ...verdict, headSha: baseSha }, verifier), null);
  assert.equal(bindCriticReview(order, { ...verdict, findingSeverities: undefined }, verifier), null);
});

test('Hub requires five exact-head Actions checks from one PR CI attempt even on unprotected main', async () => {
  const ready = await verifyPullRequest(proof, reader());
  assert.equal(ready.state, 'ready');
  assert.equal(ready.checkRuns.length, 5);
  assert.equal(ready.runId, 123);
  assert.deepEqual(ready.checkRuns.map(({ id, appId }) => [id, appId]), proof.ciCheckIds.map(id => [id, 15368]));
  assert.equal((await verifyPullRequest({ ...proof, ciCheckIds: [] }, reader())).state, 'fallback');
  const badCheck = patch => [{ ...checks[0], ...patch }, ...checks.slice(1)];
  for (const change of [
    { baseSha: 'c'.repeat(40) }, { pr: { ...openPr, head: { ...openPr.head, sha: 'c'.repeat(40) } } },
    { jobs: jobs.slice(1) }, { jobs: [...jobs.slice(1), jobs[1]] },
    { jobs: [{ ...jobs[0], conclusion: 'skipped' }, ...jobs.slice(1)] },
    { run: { ...run, conclusion: 'failure' } },
    { jobs: [{ ...jobs[0], head_sha: 'c'.repeat(40) }, ...jobs.slice(1)] },
    { jobs: [{ ...jobs[0], run_attempt: 2 }, ...jobs.slice(1)] },
    { checks: checks.slice(1) }, { checks: [...checks, { ...checks[0], id: 9 }] }, { totalCount: 6 },
    { checks: badCheck({ id: 9 }) }, { checks: badCheck({ app: { id: 9 } }) },
    { checks: badCheck({ head_sha: baseSha }) }, { checks: badCheck({ conclusion: 'failure' }) },
  ]) {
    assert.notEqual((await verifyPullRequest(proof, reader(change))).state, 'ready');
  }
  assert.equal((await verifyPullRequest(proof, reader({
    run: { ...run, status: 'in_progress', conclusion: null },
  }))).state, 'in_flight');
});

test('merge authorization is bound to the current delivery and isolated PASS, including a separate exact L3 approval', async () => {
  const ci = await verifyPullRequest(proof, reader());
  const order = {
    status: 'completed', verificationStrategy: PREMERGE, verificationStatus: 'premerge_reviewed',
    verificationRunId: 'r1', targetHostIds: ['worker'], headSha, premergeDelivery: proof,
    nodes: { worker: { turnId: 't_new' } },
    premergeReview: { ...pr, runId: 'r1', independentReadonly: true, verdict: 'PASS' },
  };
  assert.ok(mergeAuthorization(order, ci));
  assert.equal(mergeAuthorization(order, { ...ci, checkRuns: undefined }), null);
  for (const change of [
    { verificationRunId: 'r2' }, { headSha: 'c'.repeat(40) }, { stoppedAt: 'now' },
    { premergeReview: { ...order.premergeReview, independentReadonly: false } },
    { premergeReview: { ...order.premergeReview, verdict: 'BLOCK' } }, { pendingHumanApproval: true },
  ]) {
    assert.equal(mergeAuthorization({ ...order, ...change }, ci), null);
  }
  const l3 = { ...order, premergeDelivery: { ...proof, riskTier: 'L3' } };
  const l3Ci = { ...ci, riskTier: 'L3' };
  assert.equal(mergeAuthorization(l3, l3Ci), null);
  const approval = { humanApprovedAt: 'now', approvedHeadSha: headSha, humanDecisions: [
    { action: 'approve', status: 'applied', headSha, verificationRunId: 'r1', memberId: 'owner' },
  ] };
  assert.ok(mergeAuthorization({ ...l3, ...approval }, l3Ci));
  assert.equal(mergeAuthorization({ ...l3, ...approval, approvedHeadSha: baseSha }, l3Ci), null);
  const command = {
    id: 'command', identity: mergeAuthorization(order, ci), status: 'ready',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const queued = { ...order, premergeMerge: command };
  const claimed = claimPremerge(queued, command, ci, 'first');
  assert.equal(claimed.attemptId, 'first');
  assert.equal(claimPremerge({ ...queued, premergeMerge: claimed }, command, ci, 'duplicate'), null);
  assert.equal(claimPremerge(queued, command, { ...ci, runAttempt: 2 }, 'second'), null);
  assert.equal(claimPremerge(queued, command, { ...ci, githubProfileId: 'other' }, 'different-profile'), null);
  assert.equal(claimPremerge(queued, command, { ...ci, githubLogin: 'different-account' }, 'different-login'), null);
  assert.equal(claimPremerge({ ...queued, premergeMerge: {
    ...command, identity: { ...command.identity, reviewRunId: 'old_run' },
  } }, command, ci, 'replaced-command'), null);
  assert.equal(claimPremerge({ ...queued, verificationRunId: 'r2', premergeReview: {
    ...order.premergeReview, runId: 'r2',
  } }, command, ci, 'different-review'), null);
  assert.equal(claimPremerge({ ...queued, batchAttempt: 2 }, command, ci, 'stale'), null);
});

test('a merge receipt only satisfies the reviewed base if the squash commit has that sole parent', () => {
  const mergeSha = 'c'.repeat(40);
  const commit = { sha: mergeSha, parents: [{ sha: baseSha }] };
  assert.equal(githubConfirmedMergeBase(commit, mergeSha, baseSha), true);
  assert.equal(githubConfirmedMergeBase({ ...commit, parents: [{ sha: headSha }] }, mergeSha, baseSha), false);
  assert.equal(githubConfirmedMergeBase({ ...commit, parents: [...commit.parents, { sha: headSha }] }, mergeSha, baseSha), false);
});
