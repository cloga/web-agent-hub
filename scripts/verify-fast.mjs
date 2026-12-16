#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { quoteFixture } from './lib/local-ci-api-audit.mjs';
import { apiGraphInputs, apiPathKey, apiTestFile, isApiGraphChange, selectApiGraphTests } from './lib/local-ci-api-loader.mjs';
import { apiGitStatus, apiPlanStamp, assertApiGitStable, hasGitScopeOverride, isCi, readApiPlanInputs } from './lib/local-ci-api-receipt.mjs';
import { scanTextForFindings } from './export-opensource-repo.mjs';

const script = fileURLToPath(import.meta.url);
const runner = path.join(path.dirname(script), 'verify-ci-local.mjs');
const root = path.dirname(path.dirname(script));
const checks = {
  api: 'Stage 1 API unit tests',
  'api-web-contracts': 'Stage 1 targeted tests for Web assets',
  'api-page-context': 'Stage 1 page-context adapter contract',
  adapters: 'Stages 2–4 DSH build/contract and both adapter unit suites',
  web: 'Stage 5 Web static checks + Stage 6 Web unit tests',
  browser: 'Stage 1 browser case, Stage 5 real viewport/Playwright probes, and Stage 6 browser suites',
  'browser-probes': 'Stage 5 real viewport/Playwright probes',
  'browser-auth': 'Stage 6 GitHub auth browser suite',
  'browser-suites': 'Stage 1 browser case and Stage 6 remaining browser suites',
  guardrails: 'Stage 6 repository guardrails and harness unit tests',
  'repo-contract': 'Stage 6 adapter version and release integrity checks',
  'web-api-contracts': 'Stage 6 targeted tests for API/Web contracts',
};
const core = ['api', 'adapters', 'web', 'guardrails'];
const browserShards = ['browser-probes', 'browser-auth', 'browser-suites'];
const browserModes = new Set(['auto', 'probes', 'auth', 'suites', 'all']);
const webContracts = new Set(['web/app.js', 'web/queue-manager.js', 'web/qr.js', 'web/staticwebapp.config.json']);
const apiContracts = new Set(['api/src/lib/supermaster.js', 'api/src/lib/gameengine.js', 'api/src/lib/workorderinbox.js']);
const apiPlannerPaths = new Set([
  'scripts/verify-fast.mjs',
  'scripts/verify-ci-local.mjs',
  'scripts/lib/local-ci-api-audit.mjs',
  'scripts/lib/local-ci-api-loader.mjs',
  'scripts/lib/local-ci-api-opaque.mjs',
  'scripts/lib/local-ci-api-receipt.mjs',
  'scripts/lib/local-ci-lock.mjs',
]);
const isApiPlannerPath = (file) => apiPlannerPaths.has(file) || file.startsWith('scripts/lib/vendor/acorn/');
const guardrailPaths = new Set([
  'config/human-approval-paths.json',
  'scripts/agent-risk-tier.mjs',
  'scripts/verify-repo-guardrails.mjs',
]);
const webProbeScripts = new Set([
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
  'scripts/verify-favorites-ui.mjs',
]);
const webAndGuardrailPaths = new Set([
  '.github/workflows/ci.yml',
  '.github/workflows/deploy-swa.yml',
  'scripts/verify-ci-local.mjs',
  ...webProbeScripts,
]);
const browserAuthPaths = new Set([
  'web/github-auth.js',
  'web/copilot-auth.js',
  'web/mcp-settings.js',
  'scripts/test/github-auth-ui.test.mjs',
]);
const browserProbePaths = new Set([
  'web/styles.css', 'web/game-room.css', 'web/mcp-settings.css', 'web/super-master.css', 'web/index.html', ...webProbeScripts,
]);
const browserSuitePaths = new Set([
  'web/decision-inbox.js',
  'web/game-room.js',
  'web/game-room.css',
  'web/mcp-settings.js',
  'web/pr-metrics.js',
  'web/pr-metrics.css',
  'web/tool-telemetry.js',
  'web/tool-telemetry.css',
  'scripts/test/decision-inbox-cleanup-ui.test.mjs',
  'scripts/test/pr-metrics-browser.test.mjs',
  'scripts/test/tool-telemetry-browser.test.mjs',
  'scripts/test/super-master-memory-ui.test.mjs',
  'scripts/test/super-master-reasoning-ui.test.mjs',
  'scripts/test/sandbox-rpg-browser.test.mjs',
  'scripts/test/sidebar-navigation-browser.test.mjs',
  'scripts/test/post-deploy-ux-probe.test.mjs',
  'api/test/chat-rendering.test.js',
]);
const browserSkip = 'Stage 5 Playwright browser checks skipped locally (enforced by GitHub Actions PR CI); pass --browser=auto (affected shard only) or --with-browser to run locally';
const contractTests = new Set(['chat-rendering', 'page-context', 'passkey', 'queue-manager']
  .map((name) => `api/test/${name}.test.js`));

function normalize(file) {
  return file.replaceAll('\\', '/').replace(/^\.\/+/, '');
}

function uniquePaths(files) {
  const found = new Map();
  for (const file of files.map(normalize)) {
    const key = apiPathKey(file);
    if (!found.has(key)) found.set(key, file);
  }
  return [...found.values()];
}

function selectBrowserShards(normalizedNames, { fallback, browser }) {
  if (!browser) return [];
  if (browser === true || browser === 'all') return ['browser'];
  if (browser === 'probes') return ['browser-probes'];
  if (browser === 'auth') return ['browser-auth'];
  if (browser === 'suites') return ['browser-suites'];
  if (browser !== 'auto') throw new Error(`Invalid browser mode: ${browser}`);
  if (fallback) return ['browser'];
  const shards = new Set();
  for (const name of normalizedNames) {
    let matched = false;
    if (browserAuthPaths.has(name)) { shards.add('browser-auth'); matched = true; }
    if (browserProbePaths.has(name) || name.startsWith('scripts/ux-probe/')) { shards.add('browser-probes'); matched = true; }
    if (browserSuitePaths.has(name)) { shards.add('browser-suites'); matched = true; }
    if (!matched && name.startsWith('web/') && !name.endsWith('.md')) shards.add('browser-probes');
  }
  return browserShards.filter((shard) => shards.has(shard));
}

export function selectChecks(files, { fallback = false, browser = false } = {}) {
  const selected = new Set(fallback ? core : []);
  const normalizedNames = files.map((file) => normalize(file).toLowerCase());
  for (const name of normalizedNames) {
    if (guardrailPaths.has(name) || name.startsWith('scripts/test/')) {
      selected.add('guardrails');
      continue;
    }
    if (isApiPlannerPath(name)) {
      selected.add('api');
      selected.add('guardrails');
      if (name === 'scripts/verify-ci-local.mjs') selected.add('web');
      continue;
    }
    if ((name.endsWith('.md') && !name.startsWith('api/')) || /^(docs|\.copilot)\//.test(name)) continue;
    if (webAndGuardrailPaths.has(name) || name.startsWith('scripts/ux-probe/')) {
      selected.add('web');
      selected.add('guardrails');
      continue;
    }
    if (name.startsWith('api/')) selected.add('api');
    else if (name.startsWith('adapters/')) {
      selected.add('adapters');
      selected.add('repo-contract');
      if (name.endsWith('/sanitize.mjs')) selected.add('api-page-context');
    }
    else if (name.startsWith('web/')) selected.add('web');
    else core.forEach((check) => selected.add(check));
    if (webContracts.has(name)) selected.add('api-web-contracts');
    if (apiContracts.has(name)) selected.add('web-api-contracts');
    if (name === 'api/src/functions/hosts.js') selected.add('repo-contract');
  }
  if (selected.has('api')) {
    selected.delete('api-web-contracts');
    selected.delete('api-page-context');
  }
  if (selected.has('web')) selected.delete('web-api-contracts');
  if (selected.has('guardrails')) selected.delete('repo-contract');
  for (const shard of selectBrowserShards(normalizedNames, { fallback, browser })) {
    selected.add(shard);
  }
  if (selected.has('browser')) {
    for (const shard of browserShards) selected.delete(shard);
  }
  return Object.keys(checks).filter((check) => selected.has(check));
}

export function detectChanges({ cwd = root, base, files: explicitFiles, env = process.env, git = spawnSync } = {}) {
  const gitEnv = { ...env, GIT_NO_REPLACE_OBJECTS: '1' };
  const run = (args) => git('git', args[0] === 'diff' || args[0] === 'ls-files'
    ? ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args] : args,
  { cwd, env: gitEnv, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  const fallback = (reason) => ({ files: explicitFiles ?? [], reason });
  const resolve = (ref) => run(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  const head = resolve('HEAD');
  if (head.error || head.status !== 0) return fallback(`cannot resolve Git HEAD: ${head.error?.message || head.stderr?.trim() || 'no commit'}`);
  let baseline, baselineRef, mergeBase, unusableRef;
  for (const ref of base === undefined ? ['origin/main', 'main', 'HEAD~1'] : [base]) {
    const result = resolve(ref);
    if (result.error) return fallback(`cannot read Git baseline: ${result.error.message}`);
    if (result.status === 0) {
      const ancestor = run(['merge-base', '--all', result.stdout.trim(), head.stdout.trim()]);
      if (ancestor.error) return fallback(`cannot read merge base for ${ref}: ${ancestor.error.message}`);
      if (ancestor.status !== 0 || !ancestor.stdout.trim()) {
        unusableRef ??= ref;
        continue;
      }
      baseline = result.stdout.trim();
      baselineRef = ref;
      mergeBase = ancestor.stdout.trim();
      if (mergeBase.includes('\n')) return fallback(`multiple merge bases for ${ref}`);
      break;
    }
  }
  if (!baseline) return fallback(unusableRef ? `cannot determine merge base for ${unusableRef}: no common ancestor`
    : `cannot resolve Git baseline (${base ?? 'origin/main, main or HEAD~1'})`);
  if (explicitFiles) return { files: explicitFiles, mergeBase };

  const diff = ['diff', '--name-status', '--no-renames', '--no-ext-diff', '--no-textconv', '-z'];
  const sources = [
    ['committed changes (merge base may be missing)', [...diff, mergeBase, head.stdout.trim(), '--']],
    ['staged changes', [...diff, '--cached', '--']],
    ['unstaged changes', [...diff, '--']],
    ['untracked files', ['ls-files', '-z', '--others', '--exclude-standard', '--']],
  ];
  const files = [];
  const structural = new Map();
  const record = (file, status) => {
    files.push(file);
    if (status === 'M') return;
    const key = apiPathKey(file);
    if (!structural.has(key) || status !== 'A') structural.set(key, status);
  };
  for (const [label, args] of sources) {
    const result = run(args);
    if (result.error || result.status !== 0) {
      return fallback(`cannot read ${label}: ${result.error?.message || result.stderr?.trim() || `Git status ${result.status}`}`);
    }
    if (typeof result.stdout !== 'string' || (result.stdout && !result.stdout.endsWith('\0'))) {
      return fallback(`cannot interpret ${label}`);
    }
    const fields = result.stdout ? result.stdout.slice(0, -1).split('\0') : [];
    if (args[0] === 'ls-files') {
      if (fields.some((file) => !file)) return fallback(`cannot interpret ${label}`);
      fields.forEach((file) => record(file, 'A'));
      continue;
    }
    if (fields.length % 2 !== 0 || !fields.every((field, index) => index % 2 ? Boolean(field) : /^[ADMTUXB]$/.test(field))) {
      return fallback(`cannot interpret ${label}`);
    }
    for (let index = 0; index < fields.length; index += 2) {
      record(fields[index + 1], fields[index]);
    }
  }
  if (base === undefined && baselineRef === 'HEAD~1') {
    return { files: uniquePaths(files), reason: 'main refs unavailable; HEAD~1 covers only the latest commit' };
  }
  return { files: uniquePaths(files), structural, mergeBase, baseline, baselineRef, head: head.stdout.trim() };
}

function selectApiFiles(change, env) {
  const fallback = (reason) => ({ reason });
  const { files, structural, mergeBase } = change;
  const relevant = files.filter((file) => !/^(?:docs\/|README\.md$)/.test(file));
  if (!mergeBase || !structural || !relevant.length) return fallback('no trusted API change baseline');
  if (Object.entries(env).some(([name, value]) => /^NODE_OPTIONS$/i.test(name) && value)) {
    return fallback('NODE_OPTIONS can alter module loading');
  }
  const removed = [...structural].find(([, status]) => status === 'D');
  if (removed) return fallback(`deleted or renamed input: ${removed[0]}`);
  for (const [file, status] of structural) {
    if (status !== 'A' || !apiTestFile.test(file)) return fallback(`unsupported structural change: ${file}`);
  }
  const unknown = relevant.find((file) => !isApiGraphChange(apiPathKey(file)));
  if (unknown) return fallback(`change is outside the audited API graph: ${unknown}`);
  const contract = relevant.find((file) => contractTests.has(apiPathKey(file)));
  if (contract) return fallback(`cross-suite contract changed: ${contract}`);
  const context = { head: change.head, baseline: change.baseline, baselineRef: change.baselineRef, mergeBase };
  try {
    assertApiGitStable(root, env);
    const status = apiGitStatus(root, env);
    const changedKeys = new Set(files.map((file) => apiPathKey(file)));
    if (status.split('\0').some((entry) => entry && (!changedKeys.has(apiPathKey(entry.slice(3))) ||
        !/^(?:[ AM?]{2}) /.test(entry)))) {
      return fallback('Git changes appeared after selection');
    }
    const inputs = apiGraphInputs(root);
    const scanned = readApiPlanInputs(root, inputs);
    const selection = selectApiGraphTests(scanned.entries, relevant);
    return { ...selection, scanned, context: { ...context, stamp: apiPlanStamp(status), graph: true,
      inputsDigest: scanned.inputsDigest } };
  } catch (error) {
    return fallback(error.message);
  }
}

export function runFast(args, { env = process.env, log = console.log, git, run = spawnSync } = {}) {
  const started = performance.now();
  let flags;
  try {
    ({ values: flags } = parseArgs({
      args, options: {
        base: { type: 'string' },
        files: { type: 'string' },
        'dry-run': { type: 'boolean' },
        'with-browser': { type: 'boolean' },
        browser: { type: 'string' },
        full: { type: 'boolean' },
        'no-reuse': { type: 'boolean' },
      },
    }));
    if (flags.base === '') throw new Error('--base requires a nonempty ref');
    if (flags.browser !== undefined && !browserModes.has(flags.browser)) {
      throw new Error(`--browser must be one of: ${[...browserModes].join(', ')}`);
    }
  } catch (error) {
    console.error(`[verify-fast] ${error.message}`);
    return 2;
  }

  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !/^COPILOT_WORKER_/i.test(name)));
  const explicitFiles = flags.files === undefined ? undefined
    : uniquePaths(flags.files.split(',').map((file) => file.trim()).filter(Boolean));
  const change = flags.full ? { files: [] } : explicitFiles && flags.base === undefined
    ? { files: explicitFiles } : !explicitFiles && hasGitScopeOverride(childEnv)
      ? { files: [], reason: 'Git scope is overridden by an unaudited environment setting' }
      : detectChanges({ base: flags.base, files: explicitFiles, env: childEnv, git });
  const { files, reason, mergeBase } = change;
  if (mergeBase) childEnv.REPO_GUARDRAILS_BASE = mergeBase;
  const browserMode = flags.full || flags['with-browser'] ? 'all' : (flags.browser ?? false);
  const selected = selectChecks(files, { fallback: Boolean(reason), browser: browserMode });
  const api = !flags.full && !reason && selected.includes('api')
    ? explicitFiles || isCi(env) ? { reason: 'slicing is local-only and requires Git discovery' }
      : flags.base === undefined && change.baselineRef !== 'origin/main' ? { reason: 'upstream main baseline unavailable' }
        : selected.length !== 1 ? { reason: 'change also requires checks outside the API unit stage' }
          : selectApiFiles(change, childEnv)
    : {};
  if (reason) log(`[verify-fast] Fallback: ${reason}. Running all non-browser core checks by default.`);
  else if (!flags.full) log(`[verify-fast] ${files.length} changed file(s).`);
  if (api.reason) log(`[verify-fast] API fallback: ${api.reason}; running the full API unit stage.`);
  log(`[verify-fast] Run: ${flags.full ? 'Full local CI (all 6 stages)' : selected.map((check) => checks[check]).join('; ') || 'none'}`);
  if (api.apiFiles) log(`[verify-fast] API slice: ${api.apiFiles.join(', ')}`);
  const covered = new Set(selected);
  if (covered.has('browser')) {
    for (const shard of browserShards) covered.add(shard);
  }
  const skipped = Object.keys(checks).filter((check) => !covered.has(check));
  log(`[verify-fast] Skip: ${flags.full ? 'none' : skipped.map((check) => checks[check]).join('; ') || 'none'}`);
  const hasBrowser = selected.includes('browser') || browserShards.some((shard) => selected.includes(shard));
  if (!hasBrowser) {
    if (browserMode === 'auto') {
      log('[verify-fast] Browser checks skipped (--browser=auto matched no UI/browser paths; enforced by GitHub Actions PR CI).');
    } else {
      log(`[verify-fast] ${browserSkip}`);
    }
  }
  if (flags['dry-run']) return 0;

  let status = 0;
  if (selected.length) {
    const runnerArgs = flags.full ? [runner] : [runner, `--fast-stages=${selected.join(',')}`];
    const exportInputs = api.relevant ?? (!explicitFiles && files.some((file) => apiPathKey(file) === quoteFixture) &&
      change.structural?.get(quoteFixture) !== 'D' ? [quoteFixture] : []);
    let scannedFile = 'API inputs';
    try {
      const scan = api.scanned ?? readApiPlanInputs(root, exportInputs);
      for (const file of exportInputs) {
        scannedFile = file;
        const findings = scanTextForFindings(file, scan.entries.get(file).bytes.toString('utf8'), childEnv);
        if (findings.length) throw new Error([...new Set(findings.map(({ ruleId }) => ruleId))].join(', '));
      }
    } catch (error) {
      log(`[verify-fast] API export guard failed: ${scannedFile} (${error.code ?? error.message})`);
      return 1;
    }
    if (api.apiFiles) {
      runnerArgs.push(`--local-api-files=${api.apiFiles.map((file) => path.posix.basename(file)).join(',')}`);
      runnerArgs.push(`--local-api-plan=${JSON.stringify({
        ...api.context, args, receipt: false, force: Boolean(flags['no-reuse']),
      })}`);
    }
    const result = run(process.execPath, runnerArgs, { cwd: root, env: childEnv, stdio: 'inherit', windowsHide: true });
    status = result.status ?? (result.signal === 'SIGINT' ? 130 : result.signal === 'SIGTERM' ? 143 : 1);
    if (status !== 0) log(`[verify-fast] Failed: ${result.error?.message || result.signal || status}`);
  } else {
    log(`[verify-fast] ${files.length ? 'docs-only fast check passed' : 'No changed files; nothing to check.'}`);
  }
  log(`[verify-fast] Total: ${((performance.now() - started) / 1000).toFixed(2)}s`);
  return status;
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  process.exitCode = runFast(process.argv.slice(2));
}
