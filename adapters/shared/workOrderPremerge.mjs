import { execFile } from 'node:child_process';
import { lstat, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { headlessGitEnvironment, resolveGhExecutable, resolveGitExecutable } from './gitExec.mjs';
import { githubChildEnvironment } from './githubAuth.mjs';

const REPO = 'cloga/web-agent-hub';
const SHA = /^[a-f0-9]{40}$/;
const CLASSIFIER = 'scripts/agent-risk-tier.mjs';
const GITHUB_ACTIONS_APP = 15368;
const REQUIRED_JOBS = ['api-unit', 'adapters-guardrails', 'browser-ux-probes', 'browser-ux-auth', 'browser-ux-suites'];
const exec = promisify(execFile);
const normalized = (dir) => process.platform === 'win32' ? dir.toLowerCase() : dir;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function identityOk(identity) {
  return identity?.repo === REPO && Number.isSafeInteger(identity.prNumber) && identity.prNumber > 0
    && identity.prUrl === `https://github.com/${REPO}/pull/${identity.prNumber}`
    && SHA.test(identity.headSha) && SHA.test(identity.baseSha);
}

export function strictPremergeProtection(protection) {
  const checks = protection?.required_status_checks;
  return checks?.strict === true && Array.isArray(checks.checks)
    && REQUIRED_JOBS.every(name => checks.checks.some(c => c.context === name && c.app_id === GITHUB_ACTIONS_APP))
    && protection.enforce_admins?.enabled === true && protection.allow_force_pushes?.enabled === false
    && protection.allow_deletions?.enabled === false;
}

export async function executePremerge({ identity, read, classify, claim, squash }) {
  assert(identityOk(identity), 'Invalid premerge identity.');
  const { prNumber, prUrl, headSha, baseSha, reviewRunId, approvedHeadSha, riskTier } = identity;
  assert(typeof reviewRunId === 'string' && reviewRunId.length > 0, 'Missing independent review.');
  const [pr, main, protection] = await Promise.all([
    read(`/pulls/${prNumber}`), read('/branches/main'), read('/branches/main/protection'),
  ]);
  assert(pr?.number === prNumber && pr.html_url === prUrl && pr.head?.sha === headSha
    && pr.head?.repo?.full_name?.toLowerCase() === REPO && pr.base?.repo?.full_name?.toLowerCase() === REPO
    && pr.base?.ref === 'main' && pr.state === 'open' && pr.draft === false && pr.merged === false
    && main?.commit?.sha === baseSha && pr.base.sha === baseSha, 'PR head or base changed.');
  assert(strictPremergeProtection(protection), 'Strict GitHub branch protection and required checks cannot be verified.');
  const localTier = await classify();
  assert(localTier === riskTier && ['L1', 'L2', 'L3'].includes(localTier)
    && (localTier !== 'L3' || approvedHeadSha === headSha), 'Risk tier or exact-head approval mismatch.');
  // The host claim re-observes GitHub CI and checks the current order immediately before the write.
  assert(await claim(), 'Current Hub merge authorization could not be claimed.');
  await squash(prNumber, headSha);
}

function createCommands({ workspaceDir, githubContext, signal }) {
  assert(workspaceDir && githubContext?.configDir && githubContext?.login, 'Bound workspace and authenticated GitHub profile required.');
  const env = githubChildEnvironment(githubContext.configDir);
  for (const key of Object.keys(env)) {
    if (/^(?:GIT_|NODE_OPTIONS$)/i.test(key)) delete env[key];
  }
  const gitBin = resolveGitExecutable({ env });
  const ghBin = resolveGhExecutable({ env });
  assert(ghBin, 'GitHub CLI is not available.');
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH';
  env[pathKey] = `${path.dirname(gitBin)}${path.delimiter}${env[pathKey] || ''}`;
  const run = async (file, args, cwd, timeout = 20_000, childEnv = env) => {
    try {
      return (await exec(file, args, { cwd, env: childEnv, signal, timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })).stdout;
    } catch (error) {
      const code = typeof error.code === 'number' ? `exit ${error.code}` : (error.code || error.name);
      throw new Error(`${path.basename(file)} ${args[0]} failed (${code}).`);
    }
  };
  const git = (cwd, ...args) => run(gitBin, args, cwd);
  const gh = (...args) => run(ghBin, args, os.tmpdir());
  const read = async (suffix) => JSON.parse(await gh('api', `repos/${REPO}${suffix}`));
  const verifyLogin = async () => {
    const login = JSON.parse(await gh('api', 'user')).login;
    assert(typeof login === 'string' && login.toLowerCase() === githubContext.login.toLowerCase(), 'GitHub profile identity mismatch.');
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
    assert(['L1', 'L2', 'L3'].includes(result.tier)
      && result.requiresHumanApproval === (result.tier === 'L3'), 'Classifier did not return valid approval evidence.');
    if (runFast) {
      const scriptPath = path.join(cwd, 'scripts', 'verify-fast.mjs');
      const packageJson = JSON.parse(await readFile(path.join(cwd, 'package.json'), 'utf8'));
      assert((await lstat(scriptPath)).isFile() && packageJson.scripts?.['verify:fast'] === 'node scripts/verify-fast.mjs',
        'The repository fast-check command is missing or changed.');
      const testEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
        /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|LANG|CI)$/i.test(key)));
      await run(process.execPath, [scriptPath], cwd, 240_000, headlessGitEnvironment(testEnv));
    }
    const [after, status] = await Promise.all([git(cwd, 'rev-parse', 'HEAD'), git(cwd, 'status', '--porcelain')]);
    assert(after.trim() === headSha && !status.trim(), 'Worktree changed during local verification.');
    return result.tier;
  }
  return { read, gh, classify, verifyLogin };
}

export async function preparePremerge({ prNumber, worktreePath, ...context }) {
  assert(Number.isSafeInteger(prNumber) && prNumber > 0 && typeof worktreePath === 'string'
    && path.isAbsolute(worktreePath), 'A PR number and absolute isolated worktree path are required.');
  const { read, classify, verifyLogin } = createCommands(context);
  await verifyLogin();
  const [pr, main, protection] = await Promise.all([
    read(`/pulls/${prNumber}`), read('/branches/main'), read('/branches/main/protection'),
  ]);
  assert(strictPremergeProtection(protection), 'Strict GitHub branch protection and required checks cannot be verified.');
  const identity = { repo: REPO, prNumber, prUrl: pr.html_url, headSha: pr.head?.sha, baseSha: main?.commit?.sha };
  assert(identityOk(identity) && pr.number === prNumber && pr.state === 'open' && pr.draft === false && pr.merged === false
    && pr.base?.ref === 'main' && pr.base.repo?.full_name?.toLowerCase() === REPO
    && pr.head?.repo?.full_name?.toLowerCase() === REPO && pr.base.sha === identity.baseSha,
  'Expected a current non-draft same-repository PR targeting main.');
  const riskTier = await classify(identity, worktreePath, true);
  const checks = await read(`/commits/${identity.headSha}/check-runs?per_page=30&filter=latest`);
  const ciCheckIds = REQUIRED_JOBS.flatMap(name => {
    const matching = checks.check_runs?.filter(run => run.name === name && run.app?.id === GITHUB_ACTIONS_APP
      && run.head_sha === identity.headSha) || [];
    return matching.length === 1 && matching[0].status === 'completed' && matching[0].conclusion === 'success'
      ? [matching[0].id] : [];
  });
  return { ...identity, riskTier, tests: { command: 'npm run verify:fast', passed: true }, ciCheckIds };
}

export async function mergePremerge({ identity, claim, ...context }) {
  const { read, classify, gh, verifyLogin } = createCommands(context);
  await verifyLogin();
  return executePremerge({
    identity, read, classify: () => classify(identity), claim,
    squash: (number, sha) => gh('pr', 'merge', String(number), '--repo', REPO, '--squash', '--match-head-commit', sha),
  });
}
