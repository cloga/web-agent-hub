'use strict';

const { normalizeRepo, premergeReadTokenForRepo } = require('./githubAuth');
const { isExemptFileChange } = require('./liveE2e');
const { POLICY_PATH, parseApprovalPolicy, matchApprovalPolicy } = require('./premergeApproval');

const MAX_EVIDENCE_PRS = 4;
const ISSUE_PATROL_LABELS = Object.freeze(['p0', 'delivery-tracked']);
const DEPLOYMENT_LIMIT = 4;
const MAX_SNAPSHOT_PRS = 30;
const MAX_SNAPSHOT_CHECKED_PRS = 15;
const COMPARE_TIMEOUT_MS = 3000;
const MAX_INCREMENTAL_COMMITS = 25;
const MAX_PR_FILES = 100;
const COMPARE_FILE_CAP = 300;
const TREE_ENTRY_LIMIT = 10000;
const API = 'https://api.github.com/repos';
const WEB = 'https://github.com';
const PREMERGE_REQUIRED_CHECKS = Object.freeze([
  'api-unit', 'adapters-guardrails', 'browser-ux-probes', 'browser-ux-auth', 'browser-ux-suites',
]);
const GITHUB_ACTIONS_APP_ID = 15368;
const PENDING_CHECK_STATES = ['queued', 'in_progress', 'pending', 'requested', 'waiting'];
const FAILED_CHECK_CONCLUSIONS = ['failure', 'timed_out', 'startup_failure', 'action_required', 'cancelled'];
const commitSha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
const date = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const matchesUrl = (value, expected) => typeof value === 'string' && value.toLowerCase() === expected;
const hasCompleteMergeReceipt = (pr) => commitSha(pr.merge_commit_sha) && !/^0+$/.test(pr.merge_commit_sha)
  && date(pr.merged_at);

function validGitPath(path) {
  return typeof path === 'string' && !/[\\\0]/.test(path)
    && path.split('/').every((part) => part && part !== '.' && part !== '..');
}

function diffPaths(files) {
  if (!Array.isArray(files)) return null;
  const paths = new Set();
  const filenames = new Set();
  for (const file of files) {
    if (!validGitPath(file?.filename) || filenames.has(file.filename)
      || (Object.hasOwn(file, 'previous_filename') || ['renamed', 'copied'].includes(file.status))
        && !validGitPath(file.previous_filename)) return null;
    filenames.add(file.filename);
    paths.add(file.filename);
    if (file.previous_filename) paths.add(file.previous_filename);
  }
  return [...paths];
}

const foldedPath = (path) => path.normalize('NFC').toLowerCase();

function unknownPullRequest(number) {
  return {
    number,
    ci: { status: 'unknown', source: 'github_check_runs' },
    merge: { status: 'unknown', source: 'github_pull_request' },
    deployments: { status: 'unknown', source: 'github_deployments', records: [] },
  };
}

function parseIssueRef(input) {
  const match = typeof input === 'string' && input.length <= 170 && /^([^#]+)#([0-9]+)$/.exec(input.trim());
  if (!match) return null;
  const repo = normalizeRepo(match[1]);
  const number = Number(match[2]);
  return repo && Number.isSafeInteger(number) && number > 0 ? { repo, number, key: `${repo}#${number}` } : null;
}

function createGitHubIssueReader(rawRepo, {
  signal = AbortSignal.timeout(8500), env = process.env, token, fetchImpl,
} = {}) {
  const repo = normalizeRepo(rawRepo);
  if (!repo) throw new TypeError('Expected a GitHub owner/repo.');
  const prefix = `${API}/${repo}`;
  const web = `${WEB}/${repo}`;
  const repoReadToken = () => token ?? premergeReadTokenForRepo(repo, env);
  async function read(path, accessToken = '', requestSignal = signal) {
    try {
      const response = await (fetchImpl ?? globalThis.fetch)(`${prefix}${path}`, {
        method: 'GET', redirect: 'manual', signal: requestSignal,
        headers: {
          Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
      });
      if (response.status === 404 || (response.status >= 300 && response.status < 400)) {
        return { missing: true, httpStatus: response.status };
      }
      if (!response.ok) {
        const rateLimited = response.status === 429 || (response.status === 403
          && (response.headers?.get('x-ratelimit-remaining') === '0' || Boolean(response.headers?.get('retry-after'))
            || /(?:secondary rate limit|api rate limit exceeded|abuse detection mechanism)/i.test(await response.text())));
        return { unavailable: true, httpStatus: response.status, rateLimited };
      }
      return { value: await response.json(), hasNext: /;\s*rel="next"/.test(response.headers.get('link') || '') };
    } catch (error) {
      if (error instanceof TypeError || error instanceof SyntaxError || ['AbortError', 'TimeoutError'].includes(error.name)) {
        return { unavailable: true };
      }
      throw error;
    }
  }

  async function getIssueRecord(number, accessToken = '') {
    const url = `${web}/issues/${number}`;
    const { value, unavailable } = await read(`/issues/${number}`, accessToken);
    if (unavailable) return { unavailable: true };
    if (!value || Object.hasOwn(value, 'pull_request') || value.number !== number || !matchesUrl(value.html_url, url)) {
      return { missing: true };
    }
    return { value, url };
  }

  const labelNames = (value) => (Array.isArray(value.labels) ? value.labels : [])
    .map((label) => typeof label === 'string' ? label : label?.name)
    .map((name) => typeof name === 'string' ? name.trim().toLowerCase() : '');
  const readableLabels = (value) => Array.isArray(value.labels) && labelNames(value).every(Boolean);

  function projectIssue(issue, value, url) {
    const priorities = new Set(labelNames(value).filter((name) => /^p[0-3]$/.test(name)));
    return {
      ...issue, url,
      state: ['open', 'closed'].includes(value.state) ? value.state : 'unknown',
      priority: { status: priorities.size === 1 ? [...priorities][0].toUpperCase() : 'unknown', source: 'github_issue_labels', url },
    };
  }

  async function getIssue(issue) {
    const { value, url, unavailable } = await getIssueRecord(issue.number);
    if (!value) return unavailable ? { unavailable: true } : { missing: true };
    return { issue: projectIssue(issue, value, url) };
  }

  function patrolIssue(value, issue, url) {
    const projected = projectIssue(issue, value, url);
    const labels = labelNames(value);
    return { ...projected, tracked: labels.includes('delivery-tracked') || projected.priority.status === 'P0',
      ambiguousPriority: labels.includes('p0') && projected.priority.status === 'unknown' };
  }

  async function readPatrolIssue(number) {
    const ref = parseIssueRef(`${repo}#${number}`);
    const { value, url } = await getIssueRecord(number);
    return ref && value && readableLabels(value) && ['open', 'closed'].includes(value.state)
      ? patrolIssue(value, ref, url) : null;
  }

  async function listPatrolIssues(label, page) {
    if (!ISSUE_PATROL_LABELS.includes(label) || !Number.isSafeInteger(page) || page < 1) {
      throw new TypeError('Expected a patrol label and positive page.');
    }
    const pageSize = 10;
    const result = await read(`/issues?state=open&labels=${label}&sort=created&direction=asc&per_page=${pageSize}&page=${page}`);
    if (!Array.isArray(result.value) || result.value.length > pageSize) return null;
    const issues = [];
    for (const value of result.value) {
      if (value && Object.hasOwn(value, 'pull_request')) continue;
      const ref = Number.isSafeInteger(value?.number) && parseIssueRef(`${repo}#${value.number}`);
      const url = ref && `${web}/issues/${ref.number}`;
      if (!ref || value.state !== 'open' || !matchesUrl(value.html_url, url)
        || !readableLabels(value) || !labelNames(value).includes(label)) return null;
      issues.push(patrolIssue(value, ref, url));
    }
    return { issues, nextPage: result.hasNext ? page + 1 : 1 };
  }

  async function getPullRequest(number, accessToken = '') {
    const url = `${web}/pull/${number}`;
    const page = await read(`/pulls/${number}`, accessToken);
    const { value, unavailable, httpStatus } = page;
    if (unavailable) return page;
    if (httpStatus === 404) return { missing: true, httpStatus };
    if (!value || value.number !== number || !matchesUrl(value.html_url, url)
      || normalizeRepo(value.base?.repo?.full_name) !== repo) return { missing: true };
    return { value, url };
  }

  async function readPullRequestState(prNumber) {
    if (!Number.isSafeInteger(prNumber) || prNumber < 1) return null;
    const { value: pr } = await getPullRequest(prNumber, repoReadToken());
    if (!['open', 'closed'].includes(pr?.state) || !commitSha(pr.head?.sha)) return null;
    return { state: pr.state, headSha: pr.head.sha.toLowerCase() };
  }

  function pullRequestBase(pr) {
    const ref = pr?.base?.ref;
    const sha = pr?.base?.sha;
    return typeof ref === 'string' && ref && ref.length <= 255 && commitSha(sha)
      ? { repo, prNumber: pr.number, ref, sha: sha.toLowerCase() } : null;
  }

  async function readBaseBranchSha(ref, token) {
    const encoded = ref.split('/').map(encodeURIComponent).join('/');
    const { value } = await read(`/git/ref/heads/${encoded}`, token);
    return value?.ref === `refs/heads/${ref}` && value.object?.type === 'commit' && commitSha(value.object.sha)
      ? value.object.sha.toLowerCase() : null;
  }

  async function readPullRequestBase(prNumber, headSha, { allowMerged = false, liveBaseRef } = {}) {
    if (!Number.isSafeInteger(prNumber) || prNumber < 1 || !commitSha(headSha)) return { status: 'unavailable' };
    const accessToken = repoReadToken();
    const { value: pr, httpStatus, rateLimited } = await getPullRequest(prNumber, accessToken);
    if (httpStatus === 404 || ([401, 403].includes(httpStatus) && !rateLimited)) {
      return { status: 'inaccessible', httpStatus, hasToken: Boolean(accessToken) };
    }
    const base = pullRequestBase(pr);
    if (!base || !commitSha(pr.head?.sha) || typeof pr.draft !== 'boolean' || !['open', 'closed'].includes(pr.state)) {
      return { status: 'unavailable' };
    }
    const reviewable = (pr.state === 'open' || (allowMerged && pr.state === 'closed' && pr.merged === true)) && pr.draft === false;
    if (pr.head?.sha !== headSha || !reviewable) return { status: 'changed' };
    if (pr.state === 'open' && base.ref === liveBaseRef) {
      base.sha = await readBaseBranchSha(base.ref, accessToken);
      if (!base.sha) return { status: 'unavailable' };
    }
    const merged = pr.state === 'closed' && pr.merged === true
      && hasCompleteMergeReceipt(pr) && Date.parse(pr.merged_at) <= Date.now();
    return {
      status: 'confirmed', base,
      ...(merged ? { githubMergeReceipt: {
        repo, prNumber, headSha, mergeCommitSha: pr.merge_commit_sha, mergedAt: pr.merged_at,
      } } : {}),
    };
  }

  async function readCompare(baseSha, headSha, limit) {
    if (!commitSha(baseSha) || !commitSha(headSha)) return {};
    return read(`/compare/${baseSha}...${headSha}?per_page=${limit}`, repoReadToken(),
      AbortSignal.any([signal, AbortSignal.timeout(COMPARE_TIMEOUT_MS)]));
  }

  async function readMergeBase(baseSha, headSha) {
    const { value } = await readCompare(baseSha, headSha, 1);
    const sha = value?.merge_base_commit?.sha;
    return commitSha(sha) ? sha.toLowerCase() : null;
  }

  async function checkBaseDriftZeroOverlap({ oldBaseSha, newBaseSha, prNumber, baseRef, headSha, reviewedHeadSha = headSha }) {
    const unavailable = { status: 'unavailable' };
    if (![oldBaseSha, newBaseSha, headSha, reviewedHeadSha].every(commitSha)
      || !Number.isSafeInteger(prNumber) || prNumber < 1 || !baseRef) return unavailable;
    const token = repoReadToken();
    const bound = (pr) => pr?.state === 'open' && pr.draft === false && pr.head?.sha === headSha && pr.base?.ref === baseRef;
    const { value: pr } = await getPullRequest(prNumber, token);
    if (!bound(pr) || !Number.isSafeInteger(pr.changed_files) || pr.changed_files < 1 || pr.changed_files > MAX_PR_FILES) {
      return unavailable;
    }
    const [baseDiff, reviewedDiff, prDiff] = await Promise.all([
      readCompare(oldBaseSha, newBaseSha, MAX_INCREMENTAL_COMMITS),
      readCompare(oldBaseSha, reviewedHeadSha, MAX_INCREMENTAL_COMMITS),
      read(`/pulls/${prNumber}/files?per_page=${MAX_PR_FILES}`, token),
    ]);
    function comparePaths(page) {
      const { value } = page;
      return !page.hasNext && value?.truncated !== true && Array.isArray(value?.commits)
        && value.total_commits === value.commits.length && value.commits.length <= MAX_INCREMENTAL_COMMITS
        && Array.isArray(value.files) && value.files.length < COMPARE_FILE_CAP ? diffPaths(value.files) : null;
    }
    const baseFiles = comparePaths(baseDiff);
    const reviewedFiles = comparePaths(reviewedDiff);
    const prFiles = diffPaths(prDiff.value);
    if (!baseFiles || !reviewedFiles?.length || !prFiles || prDiff.hasNext || prDiff.value.length !== pr.changed_files
      || !['ahead', 'identical'].includes(baseDiff.value.status) || baseDiff.value.behind_by !== 0
      || baseDiff.value.merge_base_commit?.sha !== oldBaseSha
      || (oldBaseSha !== newBaseSha && (baseDiff.value.status !== 'ahead' || baseDiff.value.commits.at(-1)?.sha !== newBaseSha))) {
      return unavailable;
    }
    const [{ value: current }, liveBaseSha] = await Promise.all([
      getPullRequest(prNumber, token), readBaseBranchSha(baseRef, token),
    ]);
    if (!bound(current) || current.changed_files !== pr.changed_files || liveBaseSha !== newBaseSha) return unavailable;
    // The policy can change the protection of unrelated PR paths.
    if (baseFiles.includes(POLICY_PATH)) return { status: 'overlap', overlappingFiles: [POLICY_PATH] };
    // Include the immutable reviewed diff: the live diff alone can shrink when
    // the base takes a PR change. Include directory/file collisions as overlap.
    const candidatePaths = [...new Set([...reviewedFiles, ...prFiles].map(foldedPath))];
    const overlappingFiles = baseFiles.filter((file) => {
      const path = foldedPath(file);
      return candidatePaths.some((other) => path === other || path.startsWith(`${other}/`) || other.startsWith(`${path}/`));
    });
    return overlappingFiles.length ? { status: 'overlap', overlappingFiles }
      : { status: 'zero_overlap', baseFiles, prFiles };
  }

  async function readCommitObject(sha) {
    if (!commitSha(sha)) return null;
    const { value } = await read(`/git/commits/${sha}`, repoReadToken());
    if (value?.sha !== sha || !commitSha(value.tree?.sha) || !Array.isArray(value.parents)
      || !value.parents.every((parent) => commitSha(parent?.sha))) return null;
    return { treeSha: value.tree.sha, parents: value.parents.map((parent) => parent.sha) };
  }

  async function readLeafTree(treeSha) {
    const { value } = await read(`/git/trees/${treeSha}?recursive=1`, repoReadToken());
    if (value?.sha !== treeSha || value.truncated !== false || !Array.isArray(value.tree)
      || value.tree.length > TREE_ENTRY_LIMIT) return null;
    const entries = new Map();
    for (const entry of value.tree) {
      if (!validGitPath(entry?.path) || !commitSha(entry.sha) || entries.has(entry.path)) return null;
      if (entry.type === 'tree' && entry.mode === '040000') continue;
      if (!(entry.type === 'blob' && ['100644', '100755', '120000'].includes(entry.mode))
        && !(entry.type === 'commit' && entry.mode === '160000')) return null;
      entries.set(entry.path, `${entry.mode}:${entry.sha}`);
    }
    return entries;
  }

  async function verifyBranchUpdate({ reviewedHeadSha, syncedHeadSha, newBaseSha, baseFiles }) {
    const [synced, previous, base] = await Promise.all([syncedHeadSha, reviewedHeadSha, newBaseSha].map(readCommitObject));
    if (!synced || !previous || !base) return { status: 'unavailable' };
    if (synced.parents.length !== 2 || synced.parents[0] !== reviewedHeadSha || synced.parents[1] !== newBaseSha) {
      return { status: 'unexpected_parents' };
    }
    const [actual, expected, baseTree] = await Promise.all([synced, previous, base].map(({ treeSha }) => readLeafTree(treeSha)));
    if (!actual || !expected || !baseTree) return { status: 'unavailable' };
    // Parent IDs alone do not rule out extra edits in a merge commit.
    for (const path of baseFiles) {
      if (baseTree.has(path)) expected.set(path, baseTree.get(path));
      else expected.delete(path);
    }
    return actual.size === expected.size && [...expected].every(([path, value]) => actual.get(path) === value)
      ? { status: 'confirmed' } : { status: 'unexpected_tree' };
  }

  async function checkCommitAncestry(priorSha, headSha) {
    const { value, hasNext } = await readCompare(priorSha, headSha, MAX_INCREMENTAL_COMMITS);
    const { status, behind_by: behindBy, total_commits: total, commits } = value || {};
    if (status === 'diverged' || status === 'behind' || (Number.isSafeInteger(behindBy) && behindBy > 0)) {
      return { verified: true, isAncestor: false };
    }
    if (behindBy !== 0 || !['ahead', 'identical'].includes(status)) return { verified: false };
    if (status === 'identical' && priorSha.toLowerCase() === headSha.toLowerCase()) return { verified: true, isAncestor: true };
    if (status !== 'ahead' || hasNext || !Array.isArray(commits)
      || commits.length < 1 || commits.length > MAX_INCREMENTAL_COMMITS || commits.length !== total) return { verified: false };
    let parent = priorSha.toLowerCase();
    for (const commit of commits) {
      if (!commitSha(commit?.sha) || !Array.isArray(commit.parents) || !commit.parents.every((p) => commitSha(p?.sha))) {
        return { verified: false };
      }
      if (commit.parents.length !== 1 || commit.parents[0].sha.toLowerCase() !== parent) {
        return { verified: true, isAncestor: true, linear: false };
      }
      parent = commit.sha.toLowerCase();
    }
    return parent === headSha.toLowerCase() ? { verified: true, isAncestor: true } : { verified: false };
  }

  async function readMergeReceipt({ prNumber, headSha, dispatchedAt, expectedBaseRef }, nowMs, { allowLegacyBinding = false } = {}) {
    if (!Number.isSafeInteger(prNumber) || prNumber < 1 || !date(dispatchedAt)
      || (!commitSha(headSha) && !(allowLegacyBinding && headSha === ''))) {
      return { reason: 'invalid_merge_binding' };
    }
    const { value: pr, unavailable } = await getPullRequest(prNumber, repoReadToken());
    if (!pr) return { reason: unavailable ? 'github_unavailable' : 'pr_not_confirmed' };
    if (!commitSha(pr.head?.sha) || (headSha && pr.head.sha !== headSha)) return { reason: 'head_mismatch' };
    if (expectedBaseRef && pr.base?.ref !== expectedBaseRef) return { reason: 'base_mismatch' };
    // GitHub can return a test merge SHA for an open PR. It is not a receipt.
    if (pr.state !== 'closed' || pr.merged !== true || pr.draft !== false) return { reason: 'merge_not_confirmed' };
    if (!hasCompleteMergeReceipt(pr)) {
      return { reason: 'incomplete_merge' };
    }
    const mergedAt = Date.parse(pr.merged_at);
    const earliest = Math.floor(Date.parse(dispatchedAt) / 1000) * 1000;
    if (!(mergedAt >= earliest && mergedAt <= nowMs)) return { reason: 'outside_dispatch_window' };
    return {
      mergeCommitSha: pr.merge_commit_sha, mergedAt: pr.merged_at,
      ...(allowLegacyBinding ? { headSha: pr.head.sha.toLowerCase() } : {}),
    };
  }

  function snapshotFailure(page, resource) {
    if (page.rateLimited) {
      return { ok: false, repo, status: 'unavailable', error: `GitHub rate limited the ${resource} request. Try again later.` };
    }
    if (page.httpStatus === 401 || page.httpStatus === 403) {
      return { ok: false, repo, status: 'auth_required', error: `GitHub denied the ${resource} request. Use a host with GitHub read access if the repository is private.` };
    }
    if (page.httpStatus === 404) {
      return { ok: false, repo, status: 'not_found', error: `GitHub did not expose ${resource} (not found or private). Use a host with GitHub read access.` };
    }
    return { ok: false, repo, status: 'unavailable', error: `GitHub ${resource} are unavailable, incomplete, or timed out.` };
  }

  async function snapshotChecks(sha, token) {
    const page = await read(`/commits/${sha}/check-runs?per_page=30&filter=latest`, token);
    const runs = page.value?.check_runs;
    const total = page.value?.total_count;
    if (!Array.isArray(runs) || runs.length > 30 || !Number.isSafeInteger(total) || total < runs.length
      || runs.some((run) => run?.head_sha !== sha || typeof run.status !== 'string')) {
      return snapshotFailure(page, 'check runs');
    }
    const ciSummary = { total, passed: 0, pending: 0, failed: 0, unknown: 0, truncated: page.hasNext || runs.length < total };
    for (const { status, conclusion } of runs) {
      const state = FAILED_CHECK_CONCLUSIONS.includes(conclusion) ? 'failed'
        : PENDING_CHECK_STATES.includes(status) ? 'pending'
          : status === 'completed' && conclusion === 'success' ? 'passed' : 'unknown';
      ciSummary[state] += 1;
    }
    const ciStatus = ciSummary.failed ? 'failed' : ciSummary.pending ? 'pending'
      : total > 0 && ciSummary.passed === total && !ciSummary.truncated ? 'passed' : 'unknown';
    return { ciStatus, ciSummary };
  }

  async function listPullRequests({ state = 'open', limit = 20, includeChecks = true } = {}) {
    if (!['open', 'closed', 'all'].includes(state) || !Number.isSafeInteger(limit) || limit < 1
      || typeof includeChecks !== 'boolean') {
      return { ok: false, repo, status: 'invalid_request', error: 'Expected state open, closed, or all; a positive integer limit; and a boolean includeChecks.' };
    }
    const perPage = Math.min(limit, MAX_SNAPSHOT_PRS);
    const token = repoReadToken();
    const page = await read(`/pulls?state=${state}&sort=updated&direction=desc&per_page=${perPage}`, token);
    if (!Array.isArray(page.value)) return snapshotFailure(page, 'pull requests');
    const prs = [];
    for (const pr of page.value.slice(0, perPage)) {
      const number = pr?.number;
      const url = `${web}/pull/${number}`;
      if (!Number.isSafeInteger(number) || number < 1 || !matchesUrl(pr.html_url, url)
        || normalizeRepo(pr.base?.repo?.full_name) !== repo || !['open', 'closed'].includes(pr.state)
        || (state !== 'all' && pr.state !== state) || !date(pr.updated_at) || !commitSha(pr.head?.sha)
        || typeof pr.title !== 'string' || typeof pr.draft !== 'boolean'
        || typeof pr.head.ref !== 'string' || typeof pr.base.ref !== 'string') {
        return snapshotFailure(page, 'pull requests');
      }
      prs.push({
        number, title: pr.title, state: pr.state, isDraft: pr.draft,
        author: typeof pr.user?.login === 'string' ? pr.user.login : null,
        headRef: pr.head.ref, baseRef: pr.base.ref, headSha: pr.head.sha, updatedAt: pr.updated_at, url,
        ciStatus: 'unknown', ciSummary: null,
      });
    }
    if (includeChecks) {
      const checked = prs.slice(0, MAX_SNAPSHOT_CHECKED_PRS);
      const bySha = new Map([...new Set(checked.map((pr) => pr.headSha))]
        .map((sha) => [sha, snapshotChecks(sha, token)]));
      const results = await Promise.all(checked.map((pr) => bySha.get(pr.headSha)));
      const failure = results.find((result) => result.ok === false);
      if (failure) return failure;
      checked.forEach((pr, index) => Object.assign(pr, results[index]));
    }
    return { ok: true, repo, fetchedAt: new Date().toISOString(), truncated: page.hasNext || page.value.length > perPage, prs };
  }

  async function verifyOperation(candidate) {
    const blocked = (reason) => ({ ...candidate, status: 'blocked', reason });
    // GitHub timestamps have second precision; the dispatch clock also records milliseconds.
    const notBefore = Math.floor(Date.parse(candidate.notBefore) / 1000) * 1000;
    const isRecent = (value) => date(value) && Date.parse(value) >= notBefore;
    if (candidate.repo !== repo || !Number.isFinite(notBefore)) return blocked('Invalid GitHub operation binding.');
    const validNumber = (number) => Number.isSafeInteger(number) && number > 0;
    const accessToken = repoReadToken();
    if (candidate.state === 'issue_created' && validNumber(candidate.issueNumber) && candidate.title) {
      const publicIssue = await getIssueRecord(candidate.issueNumber);
      const { value, unavailable } = !publicIssue.value && accessToken
        ? await getIssueRecord(candidate.issueNumber, accessToken) : publicIssue;
      if (unavailable) return blocked('GitHub issue data is unavailable or rate-limited.');
      if (value?.title === candidate.title && isRecent(value.created_at)) return { ...candidate, status: 'passed' };
      return blocked('GitHub does not confirm creation of the requested issue during the order.');
    }
    if (candidate.state === 'pr_merged' && validNumber(candidate.prNumber) && commitSha(candidate.headSha) && commitSha(candidate.mergeSha)) {
      const { value, unavailable } = await getPullRequest(candidate.prNumber, accessToken);
      if (unavailable) return blocked('GitHub PR data is unavailable or rate-limited.');
      if (value?.merged === true && isRecent(value.merged_at) && value.head?.sha === candidate.headSha
        && value.merge_commit_sha === candidate.mergeSha) return { ...candidate, status: 'passed' };
      return blocked('GitHub does not confirm the requested PR head and merge commit during the order.');
    }
    return blocked('Invalid GitHub operation receipt.');
  }

  async function readFileAt(path, sha, token) {
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    const { value } = await read(`/contents/${encoded}?ref=${sha}`, token);
    return value?.type === 'file' && value.path === path && value.encoding === 'base64' && typeof value.content === 'string'
      ? Buffer.from(value.content, 'base64').toString('utf8') : null;
  }

  async function readApprovalPolicy({ base, pr, headSha, accessToken }) {
    const unavailable = (reason) => ({ status: 'unavailable', reason });
    if (!base) return unavailable('The GitHub PR base for approval policy verification is unavailable.');
    // Compare immutable commits, not a mutable /pulls/:number/files snapshot.
    // GitHub returns the file list only on the first page, capped at 300.
    const { value: diff } = await readCompare(base.sha, headSha, 1);
    const { files, merge_base_commit: mergeBase } = diff || {};
    if (!commitSha(mergeBase?.sha) || !diffPaths(files) || diff.truncated === true
      || files.length !== pr.changed_files || files.length >= COMPARE_FILE_CAP
      || !files.every(({ status }) => ['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged'].includes(status))) {
      return unavailable('GitHub PR changed-file data is unavailable or incomplete.');
    }
    const policies = await Promise.all([...new Set([base.sha, mergeBase.sha.toLowerCase()])].map(async (sha) => {
      const text = await readFileAt(POLICY_PATH, sha, accessToken);
      return text === null ? null : parseApprovalPolicy(text);
    }));
    if (policies.some((policy) => !policy)) return unavailable(`Could not verify ${POLICY_PATH} at the GitHub base commits.`);
    return matchApprovalPolicy(files, policies, async (sha) => {
      if (!commitSha(sha)) return null;
      const { value } = await read(`/git/blobs/${sha}`, accessToken);
      return value?.sha === sha && value.encoding === 'base64' && typeof value.content === 'string'
        ? Buffer.from(value.content, 'base64').toString('utf8') : null;
    });
  }

  async function verifyPremerge({ prNumber, headSha, live_e2e, awaitingBranchUpdateCi = false, verifyApprovalPolicy = false }) {
    const binding = { repo, prNumber, headSha };
    const blocked = (reason, page) => ({
      ...binding, status: 'blocked', reason,
      ...(page && (page.httpStatus === 404 || page.rateLimited || (page.unavailable
        && (!page.httpStatus || page.httpStatus === 408 || page.httpStatus >= 500))) ? { retryable: true } : {}),
    });
    if (!Number.isSafeInteger(prNumber) || prNumber < 1 || !commitSha(headSha)) {
      return blocked('Invalid PR number or head SHA.');
    }
    const accessToken = repoReadToken();
    const prPage = await getPullRequest(prNumber, accessToken);
    const { value: pr, unavailable, httpStatus } = prPage;
    if (httpStatus === 404 && !accessToken) {
      return blocked('GitHub returned 404 without Hub cloud read credentials for this repository. The repository may be private, or the PR may not exist.', prPage);
    }
    if (!pr) return blocked(unavailable ? 'GitHub PR data is unavailable or rate-limited.' : 'PR was not found in the bound repository.', prPage);
    if (pr.state !== 'open' || pr.draft !== false) return blocked('GitHub PR is not open and non-draft.');
    if (pr.head?.sha !== headSha) return blocked('GitHub PR head SHA does not match the delivery.');

    const workflowPage = await read(
      `/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${headSha}&per_page=100`, accessToken,
    );
    const { value: workflows, hasNext } = workflowPage;
    if (hasNext || !Array.isArray(workflows?.workflow_runs) || workflows.total_count !== workflows.workflow_runs.length) {
      return blocked('GitHub CI workflow data is unavailable or incomplete.', workflowPage);
    }
    const run = workflows.workflow_runs.filter((item) => item?.path === '.github/workflows/ci.yml'
      && item.event === 'pull_request' && item.head_sha === headSha
      && Array.isArray(item.pull_requests) && item.pull_requests.some((pull) => pull?.number === prNumber
        && pull.head?.sha === headSha))
      .sort((a, b) => b.id - a.id)[0];
    if (!Number.isSafeInteger(run?.id) || run.id < 1 || !Number.isSafeInteger(run.check_suite_id) || run.check_suite_id < 1) {
      if (awaitingBranchUpdateCi && !workflows.workflow_runs.length) return { ...binding, status: 'pending' };
      return blocked('No GitHub CI workflow run is bound to this PR and exact head SHA.');
    }
    if (PENDING_CHECK_STATES.includes(run.status)) {
      return { ...binding, status: 'pending', runId: run.id };
    }
    if (run.status !== 'completed' || run.conclusion !== 'success') {
      return blocked('The latest GitHub CI workflow run did not complete successfully.');
    }

    const checks = await read(`/check-suites/${run.check_suite_id}/check-runs?per_page=100&filter=latest`, accessToken);
    const runs = checks.value?.check_runs;
    if (checks.hasNext || !Array.isArray(runs) || checks.value.total_count !== runs.length) {
      return blocked('GitHub CI check runs are unavailable or incomplete.', checks);
    }
    const requiredRuns = [];
    for (const name of PREMERGE_REQUIRED_CHECKS) {
      const matches = runs.filter((check) => check?.name === name);
      if (matches.length !== 1 || matches[0].head_sha !== headSha || matches[0].app?.id !== GITHUB_ACTIONS_APP_ID
        || matches[0].status !== 'completed' || matches[0].conclusion !== 'success') {
        return blocked(`Required GitHub CI check ${name} is not completed/success for the exact head SHA.`);
      }
      requiredRuns.push({ name, headSha, status: matches[0].status, conclusion: matches[0].conclusion });
    }
    const exempt = live_e2e?.track === 'exempt';
    if (exempt) {
      if (!commitSha(pr.base.sha) || !Number.isSafeInteger(pr.changed_files) || pr.changed_files < 1 || pr.changed_files > MAX_PR_FILES) {
        return blocked('live_e2e exempt requires a complete nonempty diff (up to 100 files); select a live track otherwise.');
      }
      const page = await read(`/pulls/${prNumber}/files?per_page=${MAX_PR_FILES}`, accessToken);
      if (page.hasNext || !Array.isArray(page.value) || page.value.length !== pr.changed_files
        || !page.value.every(isExemptFileChange) || new Set(page.value.map(file => file.filename)).size !== pr.changed_files) {
        return blocked('live_e2e exempt requires independently verified docs/test-only paths, including rename origins.', page);
      }
    }
    const currentPage = await getPullRequest(prNumber, accessToken);
    const { value: current } = currentPage;
    if (current?.head?.sha !== headSha || current.state !== 'open' || current.draft !== false) {
      return blocked('GitHub PR changed or became unavailable while verifying CI.', currentPage);
    }
    if (exempt && (current.base?.sha !== pr.base.sha || current.changed_files !== pr.changed_files)) {
      return blocked('GitHub PR diff changed while verifying live_e2e exempt.');
    }
    const base = pullRequestBase(current);
    if (base) {
      // GitHub may retain the PR's prior base SHA after its target branch advances.
      base.sha = await readBaseBranchSha(base.ref, accessToken);
      if (!base.sha) return blocked('The current PR base branch tip could not be verified.', { unavailable: true });
    }
    return { ...binding, status: 'passed', runId: run.id, checkRuns: requiredRuns, ...(base ? { base } : {}),
      ...(exempt ? { docsTestsOnly: true } : {}),
      ...(verifyApprovalPolicy ? { approvalPolicy: await readApprovalPolicy({ base, pr: current, headSha, accessToken }) } : {}) };
  }

  async function checks(sha) {
    const source = 'github_check_runs';
    if (!commitSha(sha)) return { status: 'unknown', source };
    const url = `${web}/commit/${sha}/checks`;
    const { value, hasNext } = await read(`/commits/${sha}/check-runs?per_page=30&filter=latest`);
    const runs = value?.check_runs;
    const complete = Array.isArray(runs) && runs.length > 0 && runs.length === value.total_count && !hasNext;
    let status = 'unknown';
    if (complete && runs.every((run) => typeof run?.status === 'string')) {
      if (runs.some(({ conclusion }) => FAILED_CHECK_CONCLUSIONS.includes(conclusion))) {
        status = 'failed';
      } else if (runs.some(({ status: state }) => PENDING_CHECK_STATES.includes(state))) {
        status = 'pending';
      } else if (runs.every(({ status: state, conclusion }) => state === 'completed' && conclusion === 'success')) {
        status = 'passed';
      }
    }
    return { status, source, url, sha };
  }

  const deploymentStates = new Set(['error', 'failure', 'inactive', 'pending', 'success', 'queued', 'in_progress']);
  async function deployments(sha) {
    const source = 'github_deployments';
    if (!commitSha(sha)) return { status: 'unknown', source, records: [] };
    const path = `/deployments?sha=${sha}&per_page=${DEPLOYMENT_LIMIT}`;
    const url = `${prefix}${path}`;
    const { value, hasNext } = await read(path);
    if (!Array.isArray(value) || value.some((row) => row?.sha !== sha || !Number.isSafeInteger(row.id) || row.id <= 0)) {
      return { status: 'unknown', source, url, records: [] };
    }
    if (!value.length && !hasNext) return { status: 'not_observed', source, url, records: [] };
    const unique = new Map(value.slice(0, DEPLOYMENT_LIMIT).map((row) => [row.id, row]));
    const records = await Promise.all([...unique.values()].map(async (row) => {
      const statusPath = `/deployments/${row.id}/statuses`;
      const page = await read(`${statusPath}?per_page=30`);
      const statuses = page.value;
      const latest = !page.hasNext && Array.isArray(statuses) && statuses.every((item) => date(item?.created_at))
        ? [...statuses].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || (b.id || 0) - (a.id || 0))[0] : null;
      const status = deploymentStates.has(latest?.state) ? latest.state : 'unknown';
      return {
        id: row.id, status, sha, url: `${prefix}${statusPath}`,
        environment: typeof row.environment === 'string' ? row.environment.slice(0, 100) : '',
        ...(status !== 'unknown' ? { observedAt: latest.created_at } : {}),
      };
    }));
    return { status: hasNext || records.some((record) => record.status === 'unknown') ? 'unknown' : 'recorded', source, url, records };
  }

  async function pullRequestEvidence(number) {
    const { value, url } = await getPullRequest(number);
    if (!value) return unknownPullRequest(number);
    const merged = value.state === 'closed' && value.merged === true && hasCompleteMergeReceipt(value);
    const merge = {
      status: merged ? 'merged' : value.merged === false ? 'not_merged' : 'unknown',
      source: 'github_pull_request', url,
      ...(merged ? { sha: value.merge_commit_sha, observedAt: value.merged_at } : {}),
    };
    const [ci, deploy] = await Promise.all([checks(value.head?.sha), deployments(merge.sha)]);
    return { number, url, ci, merge, deployments: deploy };
  }

  return { getIssue, readPatrolIssue, listPatrolIssues, getPullRequest, readPullRequestState, readPullRequestBase, readMergeBase, checkCommitAncestry, readMergeReceipt,
    listPullRequests, pullRequestEvidence, verifyPremerge, verifyOperation, checkBaseDriftZeroOverlap, verifyBranchUpdate };
}

module.exports = { parseIssueRef, createGitHubIssueReader, unknownPullRequest, ISSUE_PATROL_LABELS, MAX_EVIDENCE_PRS, PREMERGE_REQUIRED_CHECKS };
