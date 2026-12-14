#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { audited, quoteFixture, receiptTest } from './lib/local-ci-api-audit.mjs';
import { scanApiLoaders } from './lib/local-ci-api-loader.mjs';
import { apiGitStatus, apiPlanStamp, hasGitScopeOverride, isCi, readApiPlanInputs } from './lib/local-ci-api-receipt.mjs';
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
const guardrailPaths = new Set([
  'config/human-approval-paths.json',
  'scripts/agent-risk-tier.mjs',
  'scripts/verify-repo-guardrails.mjs',
  'scripts/verify-fast.mjs',
  'scripts/lib/local-ci-api-audit.mjs',
  'scripts/lib/local-ci-api-loader.mjs',
  'scripts/lib/local-ci-api-receipt.mjs',
  'scripts/lib/local-ci-lock.mjs',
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
  'scripts/verify-super-master-ui.mjs',
  'scripts/verify-favorites-ui.mjs',
]);
const webAndGuardrailPaths = new Set([
  '.github/workflows/ci.yml',
  '.github/workflows/deploy-swa.yml',
  'scripts/verify-ci-local.mjs',
  ...webProbeScripts,
]);
const browserAuthPaths = new Set(['web/github-auth.js', 'scripts/test/github-auth-ui.test.mjs']);
const browserProbePaths = new Set(['web/styles.css', 'web/index.html', ...webProbeScripts]);
const browserSuitePaths = new Set([
  'web/decision-inbox.js',
  'scripts/test/decision-inbox-cleanup-ui.test.mjs',
  'scripts/test/super-master-memory-ui.test.mjs',
  'scripts/test/super-master-reasoning-ui.test.mjs',
  'scripts/test/sandbox-rpg-browser.test.mjs',
  'scripts/test/post-deploy-ux-probe.test.mjs',
  'api/test/chat-rendering.test.js',
]);
const browserSkip = 'Stage 5 Playwright browser checks skipped locally (enforced by GitHub Actions PR CI); pass --browser=auto (affected shard only) or --with-browser to run locally';
const werewolfEngine = 'api/src/lib/gameWerewolf.js';
const werewolfTests = ['games', 'prompt-golden-evals', 'sandbox-rpg-api', 'sandbox-rpg', 'werewolf']
  .map((name) => `api/test/${name}.test.js`);
const werewolfConsumers = new Set([
  ...werewolfTests, 'api/src/functions/games.js', 'api/src/lib/gameRegistry.js', werewolfEngine,
]);
const contractTests = new Set(['chat-rendering', 'page-context', 'passkey', 'queue-manager']
  .map((name) => `api/test/${name}.test.js`));
const apiTestFile = /^api\/test\/[\w-]+\.test\.js$/;
const loaderLine = /^[+-](?![+-]).*\b(?:require|import|exports|module|eval|Function|process|globalThis|fetch)\b/im;
const knownDynamicApiTests = new Set(['api/test/export-opensource.test.js', 'api/test/opensource-readiness.test.js']);

function normalize(file) {
  return file.replaceAll('\\', '/').replace(/^\.\/+/, '');
}

function uniquePaths(files) {
  const found = new Map();
  for (const file of files.map(normalize)) {
    const key = process.platform === 'win32' ? file.toLowerCase() : file;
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
    if (browserAuthPaths.has(name)) shards.add('browser-auth');
    else if (browserProbePaths.has(name) || name.startsWith('scripts/ux-probe/')) shards.add('browser-probes');
    else if (browserSuitePaths.has(name)) shards.add('browser-suites');
    else if (name.startsWith('web/') && !name.endsWith('.md')) shards.add('browser-probes');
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
    if (name.endsWith('.md') || /^(docs|\.copilot)\//.test(name)) continue;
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
  const run = (args) => git('git', args, { cwd, env: gitEnv, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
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

  const diff = ['diff', '--name-status', '--no-renames', '-z'];
  const sources = [
    ['committed changes (merge base may be missing)', [...diff, mergeBase, head.stdout.trim(), '--']],
    ['staged changes', [...diff, '--cached', '--']],
    ['unstaged changes', [...diff, '--']],
    ['untracked files', ['ls-files', '-z', '--others', '--exclude-standard', '--']],
  ];
  const files = [];
  const structural = new Set();
  for (const [label, args] of sources) {
    const result = run(args);
    if (result.error || result.status !== 0) {
      return fallback(`cannot read ${label}: ${result.error?.message || result.stderr?.trim() || `Git status ${result.status}`}`);
    }
    const fields = result.stdout ? result.stdout.slice(0, -1).split('\0') : [];
    if (args[0] === 'ls-files') {
      files.push(...fields);
      fields.forEach((file) => structural.add(normalize(file)));
      continue;
    }
    if (fields.length % 2 !== 0 || !fields.every((field, index) => index % 2 || /^[ADMTUXB]$/.test(field))) {
      return fallback(`cannot interpret ${label}`);
    }
    for (let index = 0; index < fields.length; index += 2) {
      const [status, file] = [fields[index], fields[index + 1]];
      files.push(file);
      if (status !== 'M') structural.add(normalize(file));
    }
  }
  if (base === undefined && baselineRef === 'HEAD~1') {
    return { files: uniquePaths(files), reason: 'main refs unavailable; HEAD~1 covers only the latest commit' };
  }
  return { files: uniquePaths(files), structural, mergeBase, baseline, baselineRef, head: head.stdout.trim() };
}

function selectApiFiles(change, env, git = spawnSync) {
  const fallback = (reason) => ({ reason });
  const { files, structural, mergeBase } = change;
  const relevant = files.filter((file) => !/^(?:docs\/|README\.md$)/.test(file));
  if (!mergeBase || !structural || !relevant.length ||
      relevant.some((file) => file !== werewolfEngine && file !== quoteFixture &&
        (!apiTestFile.test(file) || contractTests.has(file)))) {
    return fallback('change is outside the audited API slices');
  }
  if (structural.size) return fallback('added, deleted, renamed or untracked inputs');
  if (relevant.includes(werewolfEngine) && relevant.length !== 1) return fallback('mixed source and test inputs');
  const gitEnv = { ...env, GIT_NO_REPLACE_OBJECTS: '1' };
  const run = (args) => git('git', args, { cwd: root, env: gitEnv, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  const index = run(['ls-files', '-v', '-z']);
  if (index.status !== 0 || index.stdout.split('\0').some((entry) => entry && !entry.startsWith('H '))) {
    return fallback('Git index contains hidden or unreadable inputs');
  }
  const grep = (flags, patterns) => run(['grep', '-i', '-l', '-z', flags, ...patterns.flatMap((name) => ['-e', name]), '--',
    'api', 'web', 'adapters', 'scripts/test', ':(exclude)scripts/test/verify-fast.test.mjs']);
  const references = (result) => result.status === 1 ? [] : result.status === 0 ? result.stdout.split('\0').filter(Boolean) : null;
  const selected = new Set(relevant.filter((file) => apiTestFile.test(file)));
  if (relevant.includes(quoteFixture)) selected.add(`api/test/${receiptTest}`);
  const dynamic = scanApiLoaders(root);
  if (!dynamic || dynamic.some((file) => !knownDynamicApiTests.has(file) || selected.has(file))) {
    return fallback('unresolved API loaders');
  }
  if (selected.size) {
    const patterns = [...selected].map((file) => path.posix.basename(file, '.js'));
    if (relevant.includes(quoteFixture)) patterns.push(path.posix.basename(quoteFixture));
    const found = references(grep('-F', patterns));
    if (!found || found.some((file) => !selected.has(file))) return fallback('test file has unknown consumers');
  }
  if (relevant.includes(werewolfEngine)) {
    // Check both the changed loader surface and the audited reverse consumers.
    const patch = run(['diff', '--no-ext-diff', '--no-textconv', '--unified=0', mergeBase, '--', werewolfEngine]);
    const staged = run(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--unified=0', '--', werewolfEngine]);
    const found = references(grep('-E', ['gameWerewolf|gameRegistry|functions/games']));
    if ([patch, staged].some((result) => result.status !== 0 || loaderLine.test(result.stdout)) ||
        !found || found.some((file) => !werewolfConsumers.has(file))) {
      return fallback('Werewolf loader or consumer graph is not audited');
    }
    for (const file of werewolfTests) selected.add(file);
  }
  const apiFiles = [...selected].sort();
  for (const file of apiFiles) {
    try {
      if (!lstatSync(path.join(root, file)).isFile()) return fallback('selected API test is not a regular file');
    } catch (error) {
      return fallback(`selected API test is unreadable (${error.code ?? 'unknown error'})`);
    }
  }
  const context = { head: change.head, baseline: change.baseline, baselineRef: change.baselineRef, mergeBase };
  try {
    const status = apiGitStatus(root, env);
    if (status.split('\0').some((entry) => entry && !files.includes(normalize(entry.slice(3))))) {
      return fallback('Git changes appeared after selection');
    }
    return { apiFiles, relevant, context: { ...context, stamp: apiPlanStamp(status) } };
  } catch (error) {
    return fallback(`could not confirm the Git plan (${error.message})`);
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
  const api = !flags.full && !explicitFiles && !reason && !isCi(env) && selected.length === 1 && selected[0] === 'api'
    ? selectApiFiles(change, childEnv, git) : {};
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
    if (api.apiFiles) {
      runnerArgs.push(`--local-api-files=${api.apiFiles.map((file) => path.posix.basename(file)).join(',')}`);
      const receipt = api.apiFiles.length === 1 && api.apiFiles[0] === `api/test/${receiptTest}`;
      const inputs = [...new Set([...api.relevant, ...api.apiFiles, ...(receipt ? [...audited.keys(), quoteFixture] : [])])];
      let scanned;
      let scannedFile = 'API inputs';
      try {
        scanned = readApiPlanInputs(root, inputs);
        for (const file of api.relevant) {
          scannedFile = file;
          const findings = scanTextForFindings(file, scanned.entries.get(file).bytes.toString('utf8'), childEnv);
          if (findings.length) throw new Error([...new Set(findings.map(({ ruleId }) => ruleId))].join(', '));
        }
      } catch (error) {
        log(`[verify-fast] API export guard failed: ${scannedFile} (${error.code ?? error.message})`);
        return 1;
      }
      runnerArgs.push(`--local-api-plan=${JSON.stringify({
        ...api.context, inputs, inputsDigest: scanned.inputsDigest,
        args, receipt, force: Boolean(flags['no-reuse']),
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
