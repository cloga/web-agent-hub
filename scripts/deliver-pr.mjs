#!/usr/bin/env node
// Deterministic PR delivery blueprint (inspired by Stripe Minions Blueprints).
// Runs only when explicitly invoked (`npm run deliver:pr`), with zero impact on ordinary chats.
// Steps:
//   1. Verify isolated worktree & non-main branch (+ clean tree unless --allow-dirty)
//   2. Fetch & rebase onto origin/main (unless --skip-rebase)
//   3. Run `verify:fast` (auto-enables `--browser=auto` only when web/ or browser probes changed)
//   4. Classify risk tier via `scripts/agent-risk-tier.mjs --base origin/main --json` (blocks L3 unless --ack-l3)
//   5. Optional `--push` (pushes current branch with --force-with-lease)

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_BASE = 'origin/main';
const WEB_PROBE_PREFIXES = ['web/'];
const WEB_PROBE_FILES = new Set([
  'scripts/verify-web-mobile.mjs',
  'scripts/verify-live-turn-timers.mjs',
  'scripts/verify-experience-ui.mjs',
  'scripts/verify-post-deploy-ux.mjs',
  'scripts/measure-sidebar-layout.mjs',
  'scripts/verify-queue-ui.mjs',
  'scripts/verify-azure-ui.mjs',
  'scripts/verify-embed-mode.mjs',
  'scripts/verify-decision-inbox-ui.mjs',
  'scripts/verify-dispatch-ownership-ui.mjs',
  'scripts/verify-super-master-ui.mjs',
]);

export function resolveGitExecutable(env = process.env) {
  const probe = spawnSync('git', ['--version'], { stdio: 'ignore' });
  if (probe.status === 0) return 'git';
  const localAppData = env?.LOCALAPPDATA;
  if (process.platform === 'win32' && localAppData && fs.existsSync(localAppData)) {
    try {
      const dirs = fs.readdirSync(localAppData)
        .filter((name) => name.startsWith('github-copilot-git-'))
        .map((name) => {
          const candidate = path.join(localAppData, name, 'cmd', 'git.exe');
          try {
            return { candidate, mtime: fs.statSync(candidate).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime);
      if (dirs[0]) return dirs[0].candidate;
    } catch {
      // fall through
    }
  }
  return 'git';
}

export function hasWebOrProbeChanges(files = []) {
  return files.some((file) => {
    const norm = String(file || '').replaceAll('\\', '/');
    return WEB_PROBE_PREFIXES.some((prefix) => norm.startsWith(prefix)) || WEB_PROBE_FILES.has(norm);
  });
}

export function planDeliverSteps({ base = DEFAULT_BASE, changedFiles = [], skipRebase = false, push = false, branch = '' } = {}) {
  const browserAuto = hasWebOrProbeChanges(changedFiles);
  const steps = [];
  if (!skipRebase) {
    steps.push({ id: 'fetch-rebase', label: `Fetch & rebase onto ${base}`, args: ['fetch', 'origin', 'main', '--quiet'] });
  }
  steps.push({
    id: 'verify-fast',
    label: browserAuto ? 'Run verify:fast --browser=auto' : 'Run verify:fast',
    cmd: process.execPath,
    args: browserAuto
      ? ['scripts/verify-fast.mjs', '--browser=auto']
      : ['scripts/verify-fast.mjs'],
  });
  steps.push({
    id: 'risk-tier',
    label: `Classify risk tier against ${base}`,
    cmd: process.execPath,
    args: ['scripts/agent-risk-tier.mjs', '--base', base, '--json'],
  });
  if (push) {
    steps.push({
      id: 'push',
      label: `Push branch ${branch || 'HEAD'} with --force-with-lease`,
      args: ['push', '--force-with-lease', '-u', 'origin', branch || 'HEAD'],
    });
  }
  return { browserAuto, steps };
}

function runCmd(cmd, args, { cwd, capture = false, env = process.env } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null,
  };
}

export function runDeliverPr(options = {}, deps = {}) {
  const cwd = options.cwd || process.cwd();
  const base = options.base || DEFAULT_BASE;
  const dryRun = Boolean(options.dryRun);
  const skipRebase = Boolean(options.skipRebase);
  const allowDirty = Boolean(options.allowDirty);
  const push = Boolean(options.push);
  const ackL3 = Boolean(options.ackL3);
  const exec = deps.runCmd || runCmd;
  const git = deps.git || resolveGitExecutable();
  const baseEnv = deps.env || process.env;
  const childEnv = git !== 'git'
    ? { ...baseEnv, PATH: `${path.dirname(git)}${path.delimiter}${baseEnv.PATH || ''}` }
    : baseEnv;

  const branchRes = exec(git, ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, capture: true });
  if (branchRes.status !== 0) {
    return { ok: false, stage: 'git-branch', error: branchRes.stderr.trim() || 'Unable to read current git branch.' };
  }
  const branch = branchRes.stdout.trim();
  if (!branch || branch === 'main' || branch === 'master' || branch === 'HEAD') {
    return { ok: false, stage: 'branch-guard', error: `Refusing to deliver from protected/detached branch "${branch}". Use an isolated worktree branch.` };
  }

  if (!allowDirty) {
    const statusRes = exec(git, ['status', '--porcelain'], { cwd, capture: true });
    if (statusRes.status !== 0) {
      return { ok: false, stage: 'git-status', error: statusRes.stderr.trim() || 'git status failed.' };
    }
    if (statusRes.stdout.trim()) {
      return { ok: false, stage: 'dirty-tree', error: 'Working tree has uncommitted changes. Commit/stash first or pass --allow-dirty.' };
    }
  }

  const diffRes = exec(git, ['diff', '--name-only', `${base}...HEAD`], { cwd, capture: true });
  const changedFiles = diffRes.status === 0
    ? diffRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];
  const plan = planDeliverSteps({ base, changedFiles, skipRebase, push, branch });

  if (dryRun) {
    return { ok: true, dryRun: true, branch, base, changedFiles, ...plan };
  }

  if (!skipRebase) {
    const fetchRes = exec(git, ['fetch', 'origin', 'main', '--quiet'], { cwd });
    if (fetchRes.status !== 0) return { ok: false, stage: 'fetch', error: 'git fetch origin main failed.' };
    const rebaseRes = exec(git, ['rebase', base], { cwd });
    if (rebaseRes.status !== 0) return { ok: false, stage: 'rebase', error: `git rebase ${base} failed.` };
  }

  const verifyArgs = plan.browserAuto
    ? ['scripts/verify-fast.mjs', '--browser=auto']
    : ['scripts/verify-fast.mjs'];
  const verifyRes = exec(process.execPath, verifyArgs, { cwd, env: childEnv });
  if (verifyRes.status !== 0) {
    return { ok: false, stage: 'verify-fast', error: `verify:fast failed (exit ${verifyRes.status}).` };
  }

  const riskRes = exec(process.execPath, ['scripts/agent-risk-tier.mjs', '--base', base, '--json'], { cwd, capture: true, env: childEnv });
  if (riskRes.status !== 0) {
    return { ok: false, stage: 'risk-tier', error: riskRes.stderr.trim() || 'agent-risk-tier classifier failed.' };
  }
  let risk = null;
  try {
    risk = JSON.parse(riskRes.stdout);
  } catch (err) {
    return { ok: false, stage: 'risk-tier-parse', error: `Invalid risk-tier JSON: ${err.message}` };
  }

  const tier = String(risk?.tier || '').toUpperCase();
  const requiresHumanApproval = risk?.requiresHumanApproval === true;
  if (tier !== 'L1' && tier !== 'L2' && tier !== 'L3') {
    return {
      ok: false,
      stage: 'risk-tier-unknown',
      tier: tier || 'UNKNOWN',
      risk,
      error: `Classifier returned unrecognized risk tier "${tier || '(empty)'}". Failing closed.`,
    };
  }
  if ((tier === 'L3' || requiresHumanApproval) && !(tier === 'L3' && ackL3)) {
    return {
      ok: false,
      stage: 'l3-gate',
      tier,
      risk,
      error: 'Change requires explicit owner approval (L3 / requiresHumanApproval). Re-run with --ack-l3 only after human confirmation.',
    };
  }

  if (push) {
    const pushRes = exec(git, ['push', '--force-with-lease', '-u', 'origin', branch], { cwd });
    if (pushRes.status !== 0) {
      return { ok: false, stage: 'push', tier, risk, error: `git push failed (exit ${pushRes.status}).` };
    }
  }

  return { ok: true, branch, base, browserAuto: plan.browserAuto, tier, risk, pushed: push };
}

function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string', default: DEFAULT_BASE },
      'dry-run': { type: 'boolean', default: false },
      'skip-rebase': { type: 'boolean', default: false },
      'allow-dirty': { type: 'boolean', default: false },
      push: { type: 'boolean', default: false },
      'ack-l3': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });

  const result = runDeliverPr({
    base: values.base,
    dryRun: values['dry-run'],
    skipRebase: values['skip-rebase'],
    allowDirty: values['allow-dirty'],
    push: values.push,
    ackL3: values['ack-l3'],
  });

  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    const mode = result.dryRun ? '[dry-run] ' : '';
    console.log(`${mode}deliver:pr PASS — branch=${result.branch} browserAuto=${result.browserAuto} tier=${result.tier || 'n/a'} pushed=${Boolean(result.pushed)}`);
    if (result.dryRun && result.steps) {
      for (const step of result.steps) console.log(`  - ${step.id}: ${step.label}`);
    }
  } else {
    console.error(`deliver:pr BLOCKED at [${result.stage}]: ${result.error}`);
  }
  process.exit(result.ok ? 0 : 1);
}

const entry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === entry) main();
