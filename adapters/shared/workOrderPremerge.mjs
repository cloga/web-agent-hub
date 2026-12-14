import { execFile } from 'node:child_process';
import { lstat, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { headlessGitEnvironment, resolveGhExecutable, resolveGitExecutable } from './gitExec.mjs';
import { githubChildEnvironment, sanitizeGitHubLogin, validateGitHubProfileId } from './githubAuth.mjs';

const REPO = 'cloga/web-agent-hub';
const SHA = /^[a-f0-9]{40}$/;
const CLASSIFIER = 'scripts/agent-risk-tier.mjs';
const GITHUB_ACTIONS_APP = 15368;
const REQUIRED_JOBS = ['api-unit', 'adapters-guardrails', 'browser-ux-probes', 'browser-ux-auth', 'browser-ux-suites'];
const PENDING_RUN_STATUSES = new Set(['queued', 'in_progress', 'requested', 'waiting', 'pending']);
const FAST_CHECK_TIMEOUT_MS = 12 * 60_000;
const exec = promisify(execFile);
const normalized = (dir) => process.platform === 'win32' ? dir.toLowerCase() : dir;
const validId = id => Number.isSafeInteger(id) && id > 0;
const validTier = tier => ['L1', 'L2', 'L3'].includes(tier);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function identityOk(identity) {
  return identity?.repo === REPO && Number.isSafeInteger(identity.prNumber) && identity.prNumber > 0
    && identity.prUrl === `https://github.com/${REPO}/pull/${identity.prNumber}`
    && SHA.test(identity.headSha) && SHA.test(identity.baseSha) && identity.headSha !== identity.baseSha;
}

function assertCurrentPr(identity, pr, main) {
  const { prNumber, prUrl, headSha, baseSha } = identity;
  assert(identityOk(identity) && pr?.number === prNumber && pr.html_url === prUrl && pr.head?.sha === headSha
    && typeof pr.head.ref === 'string' && pr.head.ref.length > 0
    && pr.head?.repo?.full_name?.toLowerCase() === REPO && pr.base?.repo?.full_name?.toLowerCase() === REPO
    && pr.base?.ref === 'main' && pr.state === 'open' && pr.draft === false && pr.merged === false
    && main?.commit?.sha === baseSha && pr.base.sha === baseSha, 'Expected the exact open, non-draft same-repository PR targeting current main.');
}

async function successfulChecks(read, identity, headBranch, { allowPending = false } = {}) {
  const { prNumber, headSha, baseSha } = identity;
  const listing = await read(`/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${headSha}&per_page=30`);
  assert(Array.isArray(listing?.workflow_runs) && listing.total_count === listing.workflow_runs.length,
    'Incomplete GitHub Actions workflow runs.');
  const exactRuns = listing.workflow_runs.filter(run => run?.event === 'pull_request' && run.path === '.github/workflows/ci.yml'
    && run.head_sha === headSha && run.head_branch === headBranch && run.head_repository?.full_name?.toLowerCase() === REPO
    && Array.isArray(run.pull_requests) && run.pull_requests.some(pr => pr.number === prNumber && pr.head?.sha === headSha
      && pr.base?.ref === 'main' && pr.base?.sha === baseSha));
  const [run] = exactRuns;
  assert(exactRuns.length === 1 && validId(run.id) && validId(run.run_attempt), 'Missing or ambiguous exact PR CI run.');
  if (allowPending && PENDING_RUN_STATUSES.has(run.status) && run.conclusion === null) return 'in_flight';
  assert(run.status === 'completed' && run.conclusion === 'success', 'Exact PR CI attempt is not successful.');
  const [attempt, page] = await Promise.all([
    read(`/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=30`),
    read(`/commits/${headSha}/check-runs?per_page=100&filter=latest`),
  ]);
  assert(Array.isArray(attempt?.jobs) && attempt.jobs.length === REQUIRED_JOBS.length
    && attempt.total_count === REQUIRED_JOBS.length, 'Incomplete or unexpected exact-attempt job set.');
  assert(Array.isArray(page?.check_runs) && page.total_count === page.check_runs.length, 'Incomplete GitHub check runs.');
  const ids = REQUIRED_JOBS.map(name => {
    const jobs = attempt.jobs.filter(job => job?.name === name);
    const [job] = jobs;
    assert(jobs.length === 1 && validId(job.id) && job.head_sha === headSha && job.run_id === run.id
      && job.run_attempt === run.run_attempt && job.status === 'completed' && job.conclusion === 'success',
    `Missing, ambiguous or unsuccessful exact-attempt job: ${name}.`);
    const matches = page.check_runs.filter(run => run?.name === name && run.app?.id === GITHUB_ACTIONS_APP);
    const [check] = matches;
    assert(matches.length === 1 && check.id === job.id && check.head_sha === headSha
      && check.status === 'completed' && check.conclusion === 'success', `Unsuccessful or non-current Actions check: ${name}.`);
    return check.id;
  });
  assert(new Set(ids).size === REQUIRED_JOBS.length, 'Duplicate GitHub check IDs.');
  return { ids, runId: run.id, runAttempt: run.run_attempt };
}

export async function executePremerge({ identity, read, classify, claim, squash }) {
  assert(identityOk(identity), 'Invalid premerge identity.');
  const { prNumber, headSha, reviewRunId, review, approvedHeadSha, riskTier, tests, ciCheckIds } = identity;
  assert(typeof reviewRunId === 'string' && reviewRunId.length > 0 && review?.runId === reviewRunId
    && review.headSha === headSha && review.independentReadonly === true && review.verdict === 'PASS',
  'Missing independent read-only PASS for the exact head.');
  assert(tests?.command === 'npm run verify:fast' && tests.passed === true, 'Missing exact-head local fast checks.');
  const readPrAndMain = () => Promise.all([read(`/pulls/${prNumber}`), read('/branches/main')]);
  const [pr, main] = await readPrAndMain();
  assertCurrentPr(identity, pr, main);
  const localTier = await classify();
  assert(localTier === riskTier && validTier(localTier)
    && (localTier !== 'L3' || approvedHeadSha === headSha), 'Risk tier or exact-head approval mismatch.');
  const ci = await successfulChecks(read, identity, pr.head.ref, { allowPending: true });
  if (ci === 'in_flight') return 'in_flight';
  assert(ci.runId === identity.runId && ci.runAttempt === identity.runAttempt
    && Array.isArray(ciCheckIds) && ciCheckIds.length === ci.ids.length && ci.ids.every(id => ciCheckIds.includes(id)),
    'GitHub checks changed since the approved delivery.');
  const authorization = await claim();
  if (authorization === 'in_flight') return 'in_flight';
  assert(authorization === true, 'Current Hub merge authorization could not be claimed.');
  // Like L1/L2 Autopilot, this uses the host's gh identity, not separate merge credentials.
  // GitHub locks only the head during the write; re-read the base after the Hub claim.
  assertCurrentPr(identity, ...await readPrAndMain());
  await squash(prNumber, headSha);
}

function createCommands({ workspaceDir, githubContext, signal, runProcess = exec }) {
  assert(workspaceDir && githubContext?.configDir && validateGitHubProfileId(githubContext.profileId)
    && sanitizeGitHubLogin(githubContext.login), 'Bound workspace and authenticated GitHub profile required.');
  const env = githubChildEnvironment(githubContext.configDir);
  for (const key of Object.keys(env)) {
    if (/^(?:GIT_|NODE_OPTIONS$)/i.test(key)) delete env[key];
  }
  const gitBin = resolveGitExecutable({ env });
  const ghBin = resolveGhExecutable({ env });
  assert(ghBin?.command, 'GitHub CLI is not available.');
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH';
  env[pathKey] = `${path.dirname(gitBin)}${path.delimiter}${env[pathKey] || ''}`;
  const run = async (file, args, cwd, timeout = 20_000, childEnv = env) => {
    try {
      return (await runProcess(file, args, { cwd, env: childEnv, signal, timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })).stdout;
    } catch (error) {
      const code = typeof error.code === 'number' ? `exit ${error.code}` : (error.code || error.name);
      throw new Error(`${path.basename(file)} ${args[0]} failed (${code}).`);
    }
  };
  const git = (cwd, ...args) => run(gitBin, args, cwd);
  const gh = (...args) => run(ghBin.command, [...ghBin.prefix, ...args], os.tmpdir());
  const read = async (suffix) => JSON.parse(await gh('api', '--hostname', 'github.com', `repos/${REPO}${suffix}`));
  const verifyLogin = async () => {
    const login = sanitizeGitHubLogin(JSON.parse(await gh('api', '--hostname', 'github.com', 'user')).login).toLowerCase();
    assert(login && login === githubContext.login.toLowerCase(), 'GitHub profile identity mismatch.');
    return login;
  };
  async function classify({ headSha, baseSha }, requestedPath, runFast = false) {
    assert(SHA.test(headSha) && SHA.test(baseSha), 'Invalid verification commit range.');
    const root = await realpath((await git(workspaceDir, 'rev-parse', '--show-toplevel')).trim());
    const candidates = (await git(root, 'worktree', 'list', '--porcelain', '-z')).split('\0\0').map(row => row.split('\0'))
      .filter(row => row[0]?.startsWith('worktree ') && row.includes(`HEAD ${headSha}`));
    const requested = requestedPath && normalized(await realpath(requestedPath));
    const matching = [];
    for (const row of candidates) {
      const cwd = await realpath(row[0].slice('worktree '.length));
      if (normalized(cwd) !== normalized(root) && (!requested || requested === normalized(cwd))) matching.push(cwd);
    }
    assert(matching.length === 1, 'Expected one isolated worktree at the exact PR head.');
    const [cwd] = matching;
    const [origin, head, base, clean, ancestor] = await Promise.all([
      git(cwd, 'remote', 'get-url', 'origin'), git(cwd, 'rev-parse', 'HEAD'),
      git(cwd, 'rev-parse', 'refs/remotes/origin/main'), git(cwd, 'status', '--porcelain'),
      git(cwd, 'merge-base', baseSha, headSha),
    ]);
    assert(/^(?:https:\/\/github\.com\/|git@github\.com:)cloga\/web-agent-hub(?:\.git)?$/i.test(origin.trim())
      && head.trim() === headSha && base.trim() === baseSha && ancestor.trim() === baseSha && !clean.trim(),
    'Worktree is dirty, unaligned, or belongs to the wrong repository.');
    const trustedScript = await git(cwd, 'show', `${baseSha}:${CLASSIFIER}`);
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'wah-premerge-'));
    let result;
    try {
      const script = path.join(tmp, 'risk.mjs');
      await writeFile(script, trustedScript, { flag: 'wx' });
      result = JSON.parse(await run(process.execPath, [script, '--base', baseSha, '--json'], cwd, 20_000,
        headlessGitEnvironment(env)));
    } finally {
      await rm(path.join(tmp, 'risk.mjs'), { force: true });
      await rmdir(tmp);
    }
    assert(validTier(result.tier)
      && result.requiresHumanApproval === (result.tier === 'L3'), 'Classifier did not return valid approval evidence.');
    if (runFast) {
      const scriptPath = path.join(cwd, 'scripts', 'verify-fast.mjs');
      const packageJson = JSON.parse(await readFile(path.join(cwd, 'package.json'), 'utf8'));
      assert((await lstat(scriptPath)).isFile() && packageJson.scripts?.['verify:fast'] === 'node scripts/verify-fast.mjs',
        'The repository fast-check command is missing or changed.');
      const testEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
        /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|LANG|CI)$/i.test(key)));
      // The audited fast runner manages its own Git scope; a help override forces all core stages.
      await run(process.execPath, [scriptPath], cwd, FAST_CHECK_TIMEOUT_MS, testEnv);
    }
    const [after, status] = await Promise.all([git(cwd, 'rev-parse', 'HEAD'), git(cwd, 'status', '--porcelain')]);
    assert(after.trim() === headSha && !status.trim(), 'Worktree changed during local verification.');
    return result.tier;
  }
  return { read, gh, classify, verifyLogin };
}

export async function preparePremerge({ prNumber, worktreePath, ...context }, commands) {
  assert(Number.isSafeInteger(prNumber) && prNumber > 0 && typeof worktreePath === 'string'
    && path.isAbsolute(worktreePath), 'A PR number and absolute isolated worktree path are required.');
  const { read, classify, verifyLogin } = commands ?? createCommands(context);
  const githubLogin = await verifyLogin();
  const readPrAndMain = () => Promise.all([read(`/pulls/${prNumber}`), read('/branches/main')]);
  const [pr, main] = await readPrAndMain();
  const identity = { repo: REPO, prNumber, prUrl: pr?.html_url, headSha: pr?.head?.sha, baseSha: main?.commit?.sha };
  assertCurrentPr(identity, pr, main);
  const riskTier = await classify(identity, worktreePath, true);
  const { ids: ciCheckIds } = await successfulChecks(read, identity, pr.head.ref);
  assertCurrentPr(identity, ...await readPrAndMain());
  return { ...identity, riskTier, tests: { command: 'npm run verify:fast', passed: true }, ciCheckIds,
    githubProfileId: context.githubContext.profileId, githubLogin };
}

export async function mergePremerge({ identity, claim, ...context }) {
  assert(identity?.githubProfileId === context.githubContext?.profileId
    && sanitizeGitHubLogin(identity?.githubLogin) && identity.githubLogin === context.githubContext?.login?.toLowerCase(),
  'Merge GitHub profile does not match the prepared delivery.');
  const { read, classify, gh, verifyLogin } = createCommands(context);
  await verifyLogin();
  return executePremerge({
    identity, read, classify: () => classify(identity), claim: async () => {
      await verifyLogin();
      return claim();
    },
    squash: (number, sha) => gh('pr', 'merge', String(number), '--repo', `github.com/${REPO}`, '--squash', '--match-head-commit', sha),
  });
}
