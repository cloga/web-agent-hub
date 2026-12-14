'use strict';

const PREMERGE = 'hub_unified_premerge';
const REPO = 'cloga/web-agent-hub';
const REQUIRED_JOBS = Object.freeze(['api-unit', 'adapters-guardrails', 'browser-ux-probes', 'browser-ux-auth', 'browser-ux-suites']);
const GITHUB_ACTIONS_APP = 15368;
const SHA = /^[a-f0-9]{40}$/;
const PENDING = new Set(['queued', 'in_progress', 'requested', 'waiting', 'pending']);
const prFields = ['repo', 'prNumber', 'prUrl', 'headSha', 'baseSha'];
const samePr = (a, b) => Boolean(a && b && prFields.every(key => a[key] === b[key]));
const tier = value => ['L1', 'L2', 'L3'].includes(value);
const validId = id => Number.isSafeInteger(id) && id > 0;
const validCheckIds = ids => Array.isArray(ids) && ids.length === REQUIRED_JOBS.length
  && ids.every(validId) && new Set(ids).size === REQUIRED_JOBS.length;
const sameCheckIds = (left, right) => validCheckIds(left) && validCheckIds(right) && left.every(id => right.includes(id));
const { deliveryAppends } = require('./workOrders');
const { isValidProfileId, safeLogin } = require('./githubAuth');
const keyOf = order => `${Number(order.batchAttempt || 1)}:${deliveryAppends(order.appends).length}`;
const sameGitHubBinding = (a, b) => a.githubProfileId === b.githubProfileId && a.githubLogin === b.githubLogin;

function selectVerificationStrategy({ repo, taskType, executionMode, dispatcher, parallelVerification, hosts }) {
  return repo === REPO && ['implementation', 'refactor'].includes(taskType) && executionMode === 'autopilot'
    && dispatcher && parallelVerification === true && hosts?.length === 1 && hosts[0]?.workOrderPremergeVersion === 2
    ? PREMERGE : 'legacy_dual';
}

function normalizePrProof(input) {
  const { repo, prNumber, prUrl, headSha, baseSha, riskTier, tests, ciCheckIds, githubProfileId, githubLogin } = input || {};
  if (repo !== REPO || !Number.isSafeInteger(prNumber) || prNumber < 1
    || prUrl !== `https://github.com/${repo}/pull/${prNumber}` || !SHA.test(headSha) || !SHA.test(baseSha)
    || baseSha === headSha || !tier(riskTier)
    || tests?.command !== 'npm run verify:fast' || tests.passed !== true || !validCheckIds(ciCheckIds)
    || !(githubProfileId === 'default' || isValidProfileId(githubProfileId)) || !safeLogin(githubLogin)) return null;
  return { repo, prNumber, prUrl, headSha, baseSha, riskTier, tests: { command: tests.command, passed: true }, ciCheckIds,
    githubProfileId, githubLogin: githubLogin.toLowerCase() };
}

function currentProof(order, { allowStale = false } = {}) {
  const hostId = order.targetHostIds?.length === 1 ? order.targetHostIds[0] : '';
  const proof = order.premergeDelivery;
  const append = deliveryAppends(order.appends).at(-1);
  const turn = append?.turnId || order.nodes?.[hostId]?.turnId;
  return hostId && proof?.state === 'pr_ready' && turn && proof.turnId === turn && proof.deliveryKey === keyOf(order)
    && Number.isFinite(Date.parse(proof.recordedAt)) && (allowStale || Date.now() - Date.parse(proof.recordedAt) < 90 * 60_000)
    && normalizePrProof(proof) ? proof : null;
}

function createGitHubReader(repo, fetchImpl = fetch) {
  if (repo !== REPO) throw new Error('Unsupported premerge repository.');
  const signal = AbortSignal.timeout(9000);
  return async (path, { requireComplete = true } = {}) => {
    const response = await fetchImpl(`https://api.github.com/repos/${repo}${path}`, {
      redirect: 'error', signal,
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    });
    if (!response.ok) throw new Error(`GitHub premerge evidence unavailable (HTTP ${response.status}).`);
    if (requireComplete && /;\s*rel="next"/.test(response.headers.get('link') || '')) {
      throw new Error('GitHub premerge evidence is incomplete.');
    }
    return response.json();
  };
}

async function verifyPullRequest(input, read) {
  const proof = normalizePrProof(input);
  const unavailable = reason => ({ state: 'fallback', reason });
  if (!proof) return unavailable('missing_pr_ready_evidence');
  const { repo, prNumber, prUrl, headSha, baseSha } = proof;
  const runsPath = `/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${headSha}&per_page=30`;
  try {
    read ||= createGitHubReader(repo);
    const [pr, main, ancestry, listing] = await Promise.all([
      read(`/pulls/${prNumber}`), read('/branches/main'), read(`/compare/${baseSha}...${headSha}`, { requireComplete: false }), read(runsPath),
    ]);
    if (pr?.number !== prNumber || pr.html_url !== prUrl || pr.state !== 'open' || pr.draft !== false
      || pr.merged !== false || pr.base?.repo?.full_name?.toLowerCase() !== repo || pr.base.ref !== 'main'
      || pr.head?.repo?.full_name?.toLowerCase() !== repo || pr.head.sha !== headSha
      || pr.base.sha !== baseSha || main?.commit?.sha !== baseSha
      || ancestry?.status !== 'ahead' || ancestry.merge_base_commit?.sha !== baseSha) return unavailable('stale_pr_or_base');
    const runs = listing?.workflow_runs;
    if (!Array.isArray(runs) || runs.length !== listing.total_count) return unavailable('incomplete_ci_runs');
    const matched = runs.filter(r => r?.event === 'pull_request' && r.path === '.github/workflows/ci.yml'
      && r.head_sha === headSha && r.head_branch === pr.head.ref && r.head_repository?.full_name?.toLowerCase() === repo
      && r.pull_requests?.some(bound => bound.number === prNumber && bound.head?.sha === headSha
        && bound.base?.ref === 'main' && bound.base?.sha === baseSha));
    if (matched.length === 0 && Date.now() - Date.parse(input.recordedAt) < 120_000) {
      return { state: 'in_flight' };
    }
    if (matched.length !== 1) return unavailable('missing_or_ambiguous_ci_run');
    const run = matched[0];
    if (!Number.isSafeInteger(run.id) || run.id < 1 || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) {
      return unavailable('invalid_ci_run');
    }
    if (PENDING.has(run.status) && run.conclusion == null) return { state: 'in_flight', runId: run.id };
    if (run.status !== 'completed' || run.conclusion !== 'success') return unavailable('ci_not_successful');
    const [jobPage, checkPage] = await Promise.all([
      read(`/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=30`),
      read(`/commits/${headSha}/check-runs?per_page=100&filter=latest`),
    ]);
    const jobs = jobPage?.jobs;
    if (!Array.isArray(jobs) || jobPage.total_count !== REQUIRED_JOBS.length || jobs.length !== REQUIRED_JOBS.length
      || !REQUIRED_JOBS.every(name => jobs.filter(job => job?.name === name).length === 1)
      || !jobs.every(job => Number.isSafeInteger(job.id) && job.id > 0 && job.run_id === run.id
        && job.run_attempt === run.run_attempt && job.head_sha === headSha
        && job.status === 'completed' && job.conclusion === 'success')) return unavailable('required_ci_jobs_not_successful');
    const checks = checkPage?.check_runs;
    if (!Array.isArray(checks) || checks.length !== checkPage.total_count
      || !sameCheckIds(proof.ciCheckIds, jobs.map(job => job.id))
      || !jobs.every(job => {
        const matching = checks.filter(check => check?.name === job.name && check.app?.id === GITHUB_ACTIONS_APP);
        const [check] = matching;
        return matching.length === 1 && check.id === job.id && check.head_sha === headSha
          && check.status === 'completed' && check.conclusion === 'success';
      })) return unavailable('required_check_runs_not_current');
    return {
      state: 'ready', ...proof, runId: run.id, runAttempt: run.run_attempt,
      runUrl: `https://github.com/${repo}/actions/runs/${run.id}`,
      checkRuns: jobs.map(({ id, name, status, conclusion }) => ({ id, name, status, conclusion, headSha, appId: GITHUB_ACTIONS_APP })),
    };
  } catch (error) {
    console.warn('[work-order-premerge] GitHub PR/CI observation failed:', error.name);
    return unavailable('github_evidence_unavailable');
  }
}

function bindCriticReview(order, result, verifier) {
  const current = currentProof(order);
  const witness = order.premergeVerification;
  if (!witness || !current || !samePr(witness, current)
    || verifier?.sessionId !== order.verifierSessionId || verifier?.hostId !== order.verifierHostId
    || verifier.verificationRunId !== order.verificationRunId
    || result?.headSha !== current.headSha || !['PASS', 'BLOCK'].includes(result.verdict)
    || !Array.isArray(result.findingSeverities) || result.findingSeverities.length > 30
    || !result.findingSeverities.every(level => ['P0', 'P1', 'P2'].includes(level))) return null;
  const verdict = result.findingSeverities.some(level => level === 'P0' || level === 'P1') ? 'BLOCK' : result.verdict;
  return {
    ...Object.fromEntries(prFields.map(key => [key, current[key]])),
    runId: order.verificationRunId, verifierSessionId: verifier.sessionId, verifierHostId: verifier.hostId,
    independentReadonly: true, verdict, findingSeverities: result.findingSeverities,
  };
}

function premergeFallback(reason) {
  return {
    verificationStatus: 'pending_verification', verificationDeliveryKey: '', premergeVerification: null, premergeReview: null,
    premergeMerge: null, premergeFallbackReason: reason, stage1ShortCircuited: false,
    pendingHumanApproval: false, pendingApproval: false, humanApprovedAt: '', approvedHeadSha: '',
    verificationAlertPending: false, verificationAncestry: null, escalationTier: '', escalationMeta: null,
  };
}

function needsLegacyPremergeRecovery(order) {
  if (order?.verificationStrategy !== PREMERGE || order.verificationStatus !== 'verified'
    || order.premergeReview || order.premergeFallbackReason) return false;
  const merged = order.releaseStatus?.merged;
  const state = order.mergeState;
  const accepted = order.acceptedDelivery;
  return !(state?.status === 'merged' && SHA.test(order.headSha) && state.headSha === order.headSha
    && accepted?.deliveryKey === keyOf(order) && accepted.headSha === order.headSha
    && validId(state.prNumber) && merged?.status === 'confirmed' && merged.prNumber === state.prNumber
    && SHA.test(state.mergeCommitSha) && merged.sha === state.mergeCommitSha && Number.isFinite(Date.parse(merged.verifiedAt)));
}

function awaitingPremergeApproval(order) {
  return order.verificationStrategy === PREMERGE && order.verificationStatus === 'escalated'
    && order.pendingHumanApproval === true && order.escalationMeta?.blockerCategory === 'l3_human_approval'
    && order.premergeReview?.verdict === 'PASS';
}

async function observeReviewAncestry(order, observation) {
  const prior = order.verificationHistory?.findLast(entry => entry.verdict === 'rejected' && entry.isolatedVerifier === true
    && entry.stage1ShortCircuit !== true && entry.evidence && SHA.test(entry.reviewedSha));
  if (!prior || prior.reviewedSha === observation.headSha) return null;
  const priorSha = prior.reviewedSha;
  const headSha = observation.headSha;
  try {
    const comparison = await createGitHubReader(REPO)(`/compare/${priorSha}...${headSha}?per_page=1`, { requireComplete: false });
    return { priorSha, headSha, verified: true, isAncestor: comparison?.status === 'ahead'
      && comparison.merge_base_commit?.sha === priorSha };
  } catch (error) {
    console.warn('[work-order-premerge] Previous review ancestry unavailable:', error.name);
    return null;
  }
}

function mergeAuthorization(order, ci) {
  const proof = currentProof(order);
  const review = order.premergeReview;
  if (!proof || order.verificationStrategy !== PREMERGE || order.verificationStatus !== 'premerge_reviewed'
    || order.status !== 'completed' || order.stoppedAt || order.supersededBy || order.humanResolvedAt
    || order.pendingHumanApproval || order.pendingApproval || ci?.state !== 'ready'
    || !samePr(proof, ci) || proof.riskTier !== ci.riskTier || order.headSha !== proof.headSha
    || !sameCheckIds(proof.ciCheckIds, ci.ciCheckIds) || !sameGitHubBinding(proof, ci)
    || !samePr(proof, review) || review.runId !== order.verificationRunId || !review.runId
    || review.independentReadonly !== true || review.verdict !== 'PASS') return null;
  if (!Number.isSafeInteger(ci.runId) || ci.runId < 1 || !Number.isSafeInteger(ci.runAttempt) || ci.runAttempt < 1
    || !Array.isArray(ci.checkRuns) || ci.checkRuns.length !== REQUIRED_JOBS.length
    || !sameCheckIds(proof.ciCheckIds, ci.checkRuns.map(job => job?.id))
    || !REQUIRED_JOBS.every(name => ci.checkRuns.filter(job => job?.name === name && job.headSha === proof.headSha && job.appId === GITHUB_ACTIONS_APP
      && job.status === 'completed' && job.conclusion === 'success').length === 1)) return null;
  const approved = proof.riskTier === 'L3' && Boolean(order.humanApprovedAt && order.approvedHeadSha === proof.headSha
    && order.humanDecisions?.some(decision => decision.action === 'approve' && decision.status === 'applied'
      && decision.headSha === proof.headSha && decision.verificationRunId === review.runId));
  if (proof.riskTier === 'L3' && !approved) return null;
  return {
    ...ci, reviewRunId: review.runId, review, hostId: order.targetHostIds[0], turnId: proof.turnId,
    ...(approved ? { approvedHeadSha: proof.headSha } : {}),
  };
}

function githubConfirmedMerge(pr, identity) {
  return pr?.number === identity.prNumber && pr.html_url === identity.prUrl
    && pr.base?.repo?.full_name?.toLowerCase() === identity.repo && pr.base.ref === 'main'
    && pr.head?.repo?.full_name?.toLowerCase() === identity.repo
    && pr.head.sha === identity.headSha && pr.state === 'closed' && pr.merged === true
    && SHA.test(pr.merge_commit_sha) && Number.isFinite(Date.parse(pr.merged_at))
    ? { mergeSha: pr.merge_commit_sha, mergedAt: pr.merged_at } : null;
}

function githubConfirmedMergeBase(commit, mergeSha, baseSha) {
  return commit?.sha === mergeSha && Array.isArray(commit.parents) && commit.parents.length === 1
    && commit.parents[0]?.sha === baseSha;
}

function sameAuthorization(a, b) {
  return samePr(a, b) && sameCheckIds(a.ciCheckIds, b.ciCheckIds) && sameGitHubBinding(a, b)
    && ['riskTier', 'hostId', 'turnId', 'reviewRunId', 'approvedHeadSha', 'runId', 'runAttempt'].every(key => a[key] === b[key]);
}

function claimPremerge(order, command, ci, attemptId, now = Date.now()) {
  const active = order.premergeMerge;
  if (active?.id !== command.id || active.status !== 'ready' || !(Date.parse(active.expiresAt) > now)
    || !sameAuthorization(active.identity, command.identity)
    || !sameAuthorization(mergeAuthorization(order, ci), command.identity)) return null;
  return { ...active, status: 'claimed', attemptId, expiresAt: new Date(now + 2 * 60_000).toISOString() };
}

module.exports = {
  PREMERGE, REPO, REQUIRED_JOBS, samePr, sameGitHubBinding, keyOf, createGitHubReader, selectVerificationStrategy, awaitingPremergeApproval,
  normalizePrProof, currentProof, verifyPullRequest, bindCriticReview, premergeFallback, needsLegacyPremergeRecovery, observeReviewAncestry,
  mergeAuthorization, githubConfirmedMerge, githubConfirmedMergeBase, claimPremerge,
};
