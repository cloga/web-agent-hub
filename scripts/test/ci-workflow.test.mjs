import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  evaluateCiBrowserScope,
  isBrowserSkipAllowedPath,
  isNonUiDiff,
  isPureAdaptersDiff,
} from '../ci-browser-scope.mjs';

const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const workflow = read('.github/workflows/ci.yml');
const setupBrowserAction = read('.github/actions/setup-browser-ux/action.yml');
const runner = read('scripts/verify-ci-local.mjs');
const [header, jobBody] = workflow.split(/^jobs:\n/m);
const jobs = new Map([...jobBody.matchAll(/^ {2}([\w-]+):\n([\s\S]*?)(?=^ {2}[\w-]+:|(?![\s\S]))/gm)]
  .map(([, name, config]) => [name, config]));
const runLine = /^        run: node scripts\/verify-ci-local\.mjs --fast-stages=([\w,-]+)$/gm;
const guardrailStages = ['adapters', 'web', 'guardrails', 'repo-contract', 'web-api-contracts'];
const browserJobs = [
  ['browser-ux-probes', 'browser-probes'],
  ['browser-ux-auth', 'browser-auth'],
  ['browser-ux-suites', 'browser-suites'],
];

test('CI retains its workflow identity and has five independent hosted jobs', () => {
  assert.equal(header.trimEnd(), [
    'name: CI', '', 'on:', '  push:', '    branches: [main]', '  pull_request:', '',
    'permissions:', '  contents: read', '', 'concurrency:',
    '  group: ${{ github.workflow }}-${{ github.ref }}',
    "  cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}",
  ].join('\n'));
  assert.deepEqual([...jobs.keys()].sort(), ['adapters-guardrails', 'api-unit', 'browser-ux-auth', 'browser-ux-probes', 'browser-ux-suites']);
  assert.doesNotMatch(jobBody, /\b(?:pull_request_target|secrets)\b|^ {4}(?:needs|if|permissions|continue-on-error):/m);
  for (const [name, config] of jobs) {
    assert.match(config, /^ {4}runs-on: ubuntu-24\.04$/m, name);
    assert.match(config, /uses: actions\/checkout@v7\n        with:\n          fetch-depth: [01]\n          persist-credentials: false\n/, name);
    assert.match(config, /^          HUB_LOCAL_CI_NO_LOCK: '1'$/m, name);
    if (name.startsWith('browser-ux-')) {
      assert.match(config, /id: browser-setup\n        uses: \.\/\.github\/actions\/setup-browser-ux\n/, name);
    } else {
      assert.match(config, /^      - uses: actions\/setup-node@v7\n        with:\n          node-version: '22'$/m, name);
    }
  }
  const guardrails = jobs.get('adapters-guardrails');
  assert.match(guardrails, /^          fetch-depth: 0$/m);
  assert.ok(guardrails.includes('      REPO_GUARDRAILS_BASE: ${{ github.event.pull_request.base.sha || github.event.before }}'));
});

test('shared setup-browser-ux composite action and npm/Chromium caches preserve pinned installs and fail-closed shared libs', () => {
  const api = jobs.get('api-unit');
  assert.match(api, /^          cache: 'npm'$/m);
  assert.match(api, /npm --prefix api ci --no-audit --no-fund/);
  assert.match(api, /^          cache-dependency-path: api\/package-lock\.json$/m);

  // Verify the shared composite action consolidates Node, scope, cache, npm ci, and Chromium setup.
  assert.match(setupBrowserAction, /^  using: composite$/m);
  assert.match(setupBrowserAction, /uses: actions\/setup-node@v7\n      with:\n        node-version: '22'\n        cache: 'npm'\n        cache-dependency-path: scripts\/ux-probe\/package-lock\.json\n/);
  assert.doesNotMatch(setupBrowserAction, /api\/package-lock\.json/);
  assert.doesNotMatch(setupBrowserAction, /npm --prefix api ci/);
  assert.match(setupBrowserAction, /npm --prefix scripts\/ux-probe ci --no-audit --no-fund/);
  assert.ok(setupBrowserAction.includes([
    '      id: scope',
    '      shell: bash',
    '      env:',
    '        CI_EVENT_NAME: ${{ github.event_name }}',
    '        CI_DIFF_BASE_SHA: ${{ github.event.pull_request.base.sha }}',
    '      run: node scripts/ci-browser-scope.mjs',
  ].join('\n')));
  assert.ok(setupBrowserAction.includes('echo "PLAYWRIGHT_BROWSERS_PATH=${{ runner.temp }}/wah-ux-browsers" >> "$GITHUB_ENV"'));
  assert.ok(setupBrowserAction.includes([
    "      if: steps.scope.outputs.run_browser == 'true'",
    '      id: playwright-cache',
    '      uses: actions/cache@v4',
    '      with:',
    '        path: ${{ runner.temp }}/wah-ux-browsers',
    "        key: playwright-${{ runner.os }}-ubuntu-24.04-${{ hashFiles('scripts/ux-probe/package-lock.json') }}",
    '',
  ].join('\n')));
  assert.doesNotMatch(setupBrowserAction, /^\s+restore-keys:/m);

  const browserPath = '        PLAYWRIGHT_BROWSERS_PATH: ${{ runner.temp }}/wah-ux-browsers';
  const cli = 'node scripts/ux-probe/node_modules/playwright/cli.js';
  assert.ok(setupBrowserAction.includes([
    "      if: steps.scope.outputs.run_browser == 'true' && steps.playwright-cache.outputs.cache-hit != 'true'",
    '      shell: bash',
    '      env:', browserPath, `      run: ${cli} install chromium --only-shell --with-deps`,
  ].join('\n')));
  assert.ok(setupBrowserAction.includes([
    '    - name: Verify or install system dependencies for cached Chromium',
    "      if: steps.scope.outputs.run_browser == 'true' && steps.playwright-cache.outputs.cache-hit == 'true'",
    '      shell: bash',
    '      env:',
    browserPath,
    '      run: |',
    '        set -euo pipefail',
  ].join('\n')));
  assert.match(setupBrowserAction, /findExecutable\('chromium-headless-shell'\)\.executablePath\(\)/);
  assert.match(setupBrowserAction, /\[ ! -f "\$CHROME_BIN" \] \|\| \[ ! -x "\$CHROME_BIN" \]; then[\s\S]*?mv -- "\$SHELL_DIR"[\s\S]*?install chromium --only-shell --with-deps\n {8}elif/);
  assert.match(setupBrowserAction, /elif ! LDD_OUT="\$\(ldd "\$CHROME_BIN" 2>&1\)" \|\| \[ -z "\$LDD_OUT" \] \|\| \[\[ "\$LDD_OUT" == \*'not found'\* \]\]; then/);
  assert.match(setupBrowserAction, /node scripts\/ux-probe\/node_modules\/playwright\/cli\.js install-deps chromium/);

  // Each browser job must delegate setup to the composite action without duplicating Playwright steps.
  for (const [name, stage] of browserJobs) {
    const browser = jobs.get(name);
    assert.doesNotMatch(browser, /actions\/cache@/, name);
    assert.doesNotMatch(browser, /npm --prefix scripts\/ux-probe ci/, name);
    assert.doesNotMatch(browser, /playwright\/cli\.js/, name);
    assert.ok(browser.includes([
      "        if: steps.browser-setup.outputs.run_browser == 'true'",
      '        env:',
      "          HUB_LOCAL_CI_NO_LOCK: '1'",
      `        run: node scripts/verify-ci-local.mjs --fast-stages=${stage}`,
    ].join('\n')), name);
  }
});

test('ci-browser-scope skips Playwright only for allowlisted non-UI PRs and runs browser shards otherwise', () => {
  const baseSha = 'a'.repeat(40);
  const seenArgs = [];
  const gitWith = (files, status = 0) => (_cmd, args) => {
    seenArgs.push(args);
    return { status, stdout: files.join('\0') };
  };

  assert.equal(isPureAdaptersDiff(['adapters/copilot-worker/src/runner.mjs', 'adapters/dsh-plugin/test/a.test.mjs']), true);
  assert.equal(isPureAdaptersDiff(['adapters/copilot-worker/src/runner.mjs', 'api/src/functions/hosts.js']), false);
  assert.equal(isPureAdaptersDiff([]), false);
  assert.equal(isPureAdaptersDiff(['adapters/../web/app.js']), false);

  const allowlistedNonUi = [
    'adapters/copilot-worker/src/runner.mjs',
    'docs/architecture.md',
    'README.md',
    'AGENTS.md',
    'LICENSE',
    '.gitignore',
    'api/src/lib/hostUpdates.js',
    'api/test/hostUpdates.test.js',
    'scripts/gc-worktrees.mjs',
    'scripts/audit-entropy.mjs',
  ];
  for (const file of allowlistedNonUi) {
    assert.equal(isBrowserSkipAllowedPath(file), true, `expected allowlisted: ${file}`);
  }
  assert.equal(isNonUiDiff(allowlistedNonUi), true);
  assert.equal(isNonUiDiff([]), false);
  for (const file of [
    'web/app.js',
    'api/src/functions/hosts.js',
    '.github/workflows/ci.yml',
    '.github/actions/setup-browser-ux/action.yml',
    'scripts/verify-ci-local.mjs',
    'docs/../web/app.js',
    './README.md',
    'unknown-root-file.txt',
  ]) {
    assert.equal(isBrowserSkipAllowedPath(file), false, `expected NOT allowlisted: ${file}`);
  }

  const pure = evaluateCiBrowserScope({
    eventName: 'pull_request',
    baseSha,
    git: gitWith(['adapters/copilot-worker/src/runner.mjs', 'adapters/shared/bridge.mjs']),
  });
  assert.equal(pure.runBrowser, false);
  assert.equal(pure.reason, 'pure_adapters_pr');
  assert.ok(seenArgs[0].includes('--no-renames'));
  assert.ok(seenArgs[0].includes('--no-ext-diff'));
  assert.ok(seenArgs[0].includes('--no-textconv'));
  assert.ok(seenArgs[0].includes('--ignore-submodules=none'));

  for (const [label, files] of [
    ['pure docs PR skips browser shards', ['docs/guide.md', 'README.md', 'AGENTS.md']],
    ['repo meta + hostUpdates + maintenance scripts skip browser shards', [
      'LICENSE', '.gitignore', 'api/src/lib/hostUpdates.js', 'api/test/hostUpdates.test.js',
      'scripts/gc-worktrees.mjs', 'scripts/audit-entropy.mjs',
    ]],
    ['mixed adapters + docs PR skips browser shards', ['adapters/dsh-plugin/src/index.mjs', 'docs/notes.md']],
  ]) {
    const res = evaluateCiBrowserScope({ eventName: 'pull_request', baseSha, git: gitWith(files) });
    assert.equal(res.runBrowser, false, label);
    assert.equal(res.reason, 'non_ui_pr', label);
  }

  for (const [label, opts] of [
    ['push to main always runs browser shards', { eventName: 'push', baseSha, git: gitWith(['adapters/dsh-plugin/src/index.mjs']) }],
    ['push to main with docs always runs browser shards', { eventName: 'push', baseSha, git: gitWith(['README.md']) }],
    ['mixed adapters + api runs browser shards', { eventName: 'pull_request', baseSha, git: gitWith(['adapters/copilot-worker/package.json', 'api/src/functions/hosts.js']) }],
    ['web change runs browser shards', { eventName: 'pull_request', baseSha, git: gitWith(['web/app.js']) }],
    ['.github workflow change runs browser shards', { eventName: 'pull_request', baseSha, git: gitWith(['.github/workflows/ci.yml']) }],
    ['.github composite action change runs browser shards', { eventName: 'pull_request', baseSha, git: gitWith(['.github/actions/setup-browser-ux/action.yml']) }],
    ['unknown path runs browser shards', { eventName: 'pull_request', baseSha, git: gitWith(['docs/a.md', 'some-new-dir/file.js']) }],
    ['missing base SHA fails open to running browser shards', { eventName: 'pull_request', baseSha: '', git: gitWith(['adapters/a.mjs']) }],
    ['all-zero base SHA fails open to running browser shards', { eventName: 'pull_request', baseSha: '0'.repeat(40), git: gitWith(['adapters/a.mjs']) }],
    ['git diff failure fails open to running browser shards', { eventName: 'pull_request', baseSha, git: gitWith([], 128) }],
    ['empty diff fails open to running browser shards', { eventName: 'pull_request', baseSha, git: gitWith([]) }],
  ]) {
    const res = evaluateCiBrowserScope(opts);
    assert.equal(res.runBrowser, true, label);
  }

  // Real git check: renaming a file from web/ into adapters/ must NOT be treated as non-UI.
  const repo = mkdtempSync(path.join(tmpdir(), 'wah-ci-scope-'));
  try {
    const runGit = (...args) => {
      const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    runGit('init', '-q', '-b', 'main');
    runGit('config', 'user.name', 'test');
    runGit('config', 'user.email', 'test@example.test');
    mkdirSync(path.join(repo, 'web'), { recursive: true });
    mkdirSync(path.join(repo, 'adapters'), { recursive: true });
    writeFileSync(path.join(repo, 'web', 'moved.js'), 'export const x = 1;\n');
    runGit('add', '.');
    runGit('commit', '-qm', 'base');
    const base = runGit('rev-parse', 'HEAD');
    runGit('mv', 'web/moved.js', 'adapters/moved.js');
    runGit('commit', '-qm', 'rename into adapters');
    const renamed = evaluateCiBrowserScope({ eventName: 'pull_request', baseSha: base, cwd: repo });
    assert.equal(renamed.runBrowser, true);
    assert.equal(renamed.reason, 'non_allowlisted_paths_changed');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('the shards preserve all six stages, parallel local runner invariants, and harness test coverage', () => {
  const selectors = new Map([...jobs].map(([name, config]) => {
    const commands = [...config.matchAll(runLine)];
    assert.equal(commands.length, 1, name);
    return [name, commands[0][1].split(',')];
  }));
  assert.deepEqual(selectors.get('api-unit'), ['api']);
  assert.deepEqual(selectors.get('adapters-guardrails'), guardrailStages);
  for (const [name, stage] of browserJobs) {
    assert.deepEqual(selectors.get(name), [stage]);
  }

  assert.deepEqual([...runner.matchAll(/await stage\((\d), /g)].map(([, n]) => n), ['1', '2', '3', '4', '5', '6']);
  assert.match(runner, /const apiBrowserTest = 'chat-rendering\.test\.js';/);
  assert.match(runner, /const browserAuthTests = new Set\(\[/);
  assert.match(runner, /const browserPrefix = 'real browser:';/);
  assert.match(runner, /const wantsBrowser = wants\('browser', 'browser-probes', 'browser-auth', 'browser-suites'\);/);
  assert.match(runner, /const isFastNonBrowser = Boolean\(selection && !wantsBrowser\);/);
  assert.match(runner, /const runParallel = isFastNonBrowser && ciEnv\.HUB_LOCAL_CI_SERIAL !== '1';/);
  assert.match(runner, /--test-name-pattern=\^\$\{browserPrefix\}[\s\S]*?--test-skip-pattern=\^\$\{browserPrefix\}/);
  assert.match(runner, /if \(wants\('api'\)\) files\.push\(\.\.\.listTests\('api\/test', '\.test\.js'\)\)/);
  assert.match(runner, /const apiBrowser = wants\('browser', 'browser-suites'\);/);
  assert.match(runner, /if \(apiBrowser\) names\.add\(apiBrowserTest\)/);
  const apiTests = readdirSync(new URL('../../api/test/', import.meta.url)).filter((file) => file.endsWith('.test.js'));
  assert.deepEqual(apiTests.filter((file) => read(`api/test/${file}`).includes('real browser:')), ['chat-rendering.test.js']);

  const harnessSetMatch = runner.match(/const harnessTests = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(harnessSetMatch, 'harnessTests set must exist');
  assert.match(harnessSetMatch[1], /'ci-workflow\.test\.mjs'/);
  assert.match(harnessSetMatch[1], /'verify-ci-local-parallel\.test\.mjs'/);

  assert.match(runner, /if \(wants\('adapters'\)\) \{[\s\S]*?stages: \[2, 3\][\s\S]*?stages: \[4\]/);
  assert.match(runner, /adapters\/stackchan-gateway\/test/, 'CI adapters stage must execute stackchan-gateway unit tests');
  assert.match(runner, /adapters\/camera-device\/test/, 'CI adapters stage must execute camera-device unit tests');
  assert.match(runner, /const browserProbes = wants\('browser', 'browser-probes'\);/);
  assert.match(runner, /if \(wants\('web'\) \|\| browserProbes\) lanes\.push\(\{ stages: \[5\], run: runStage5 \}\);/);
  assert.match(runner, /'verify-web-mobile\.mjs'\), \.\.\.\(!browserProbes \? \['--static-only'\] : \[\]\)/);
  assert.match(runner, /if \(browserProbes\) await runNode\(\[path\.join\(root, 'scripts', 'verify-post-deploy-ux\.mjs'\)\], ciEnv, 5\);/);

  const stage6 = runner.match(/const runStage6 = async \(\) => \{[\s\S]*?^  \};$/m)?.[0];
  assert.ok(stage6, 'Stage 6 must exist');
  assert.match(stage6, /listTests\('scripts\/test', '\.test\.mjs'\)\.filter/);
  assert.match(stage6, /if \(browserTests\.has\(name\)\) return browserAuthTests\.has\(name\) \? browserAuth : browserSuites/);
  assert.match(stage6, /if \(harnessTests\.has\(name\)\) return wants\('guardrails'\)/);
  assert.match(stage6, /return wants\('web'\) \|\| \(wants\('web-api-contracts'\) && webApiContracts\.has\(name\)\)/);
  assert.match(stage6, /if \(wants\('web'\)\) tests\.push\(\.\.\.listTests\('web', '\.test\.mjs'\)\)/);
  assert.match(stage6, /await runNode\(\[\.\.\.testArgs, \.\.\.tests\], testEnv, 6\);/);
  assert.match(stage6, /if \(wants\('guardrails', 'repo-contract'\)\) \{[\s\S]*?verify-repo-guardrails\.mjs/);
});

test('the three browser sub-shards form an exact disjoint union of --fast-stages=browser', (t) => {
  const authSetMatch = runner.match(/const browserAuthTests = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(authSetMatch, 'browserAuthTests set must exist');
  const declaredAuthTests = [...authSetMatch[1].matchAll(/'([^']+\.test\.mjs)'/g)].map(([, file]) => file).sort();
  assert.deepEqual(declaredAuthTests, [
    'github-auth-ui.test.mjs',
    'sidebar-navigation-browser.test.mjs',
    'super-master-memory-ui.test.mjs',
    'super-master-reasoning-ui.test.mjs',
  ]);

  const browserSetMatch = runner.match(/const browserTests = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(browserSetMatch, 'browserTests set must exist');
  const scriptTests = new Set(readdirSync(new URL('./', import.meta.url)).filter((f) => f.endsWith('.test.mjs')));
  const declaredBrowserTests = [
    ...[...browserSetMatch[1].matchAll(/'([^']+\.test\.mjs)'/g)].map(([, file]) => file),
    ...(browserSetMatch[1].includes('...browserAuthTests') ? declaredAuthTests : []),
  ].sort();
  for (const file of declaredAuthTests) {
    assert.ok(declaredBrowserTests.includes(file), `browserAuthTests entry must be in browserTests: ${file}`);
  }
  for (const file of declaredBrowserTests) {
    assert.ok(scriptTests.has(file), `browserTests entry missing on disk: ${file}`);
  }

  const cwd = mkdtempSync(path.join(tmpdir(), 'wah-ci-browser-split-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ['scripts/lib', 'scripts/test', 'api/test', 'web', 'home']) {
    mkdirSync(path.join(cwd, dir), { recursive: true });
  }
  for (const file of ['verify-ci-local.mjs', 'lib/local-ci-lock.mjs']) {
    copyFileSync(new URL(`../${file}`, import.meta.url), path.join(cwd, 'scripts', file));
  }
  writeFileSync(path.join(cwd, 'api/test/chat-rendering.test.js'), [
    "const test = require('node:test');",
    "test('API unit case', () => console.log('MARKER:api-unit'));",
    "test('real browser: API rendering', () => console.log('MARKER:api-browser'));",
  ].join('\n'));
  writeFileSync(path.join(cwd, 'scripts/verify-web-mobile.mjs'),
    "console.log(process.argv.includes('--static-only') ? 'MARKER:web-mobile-static' : 'MARKER:web-mobile-browser');");
  writeFileSync(path.join(cwd, 'scripts/verify-post-deploy-ux.mjs'), "console.log('MARKER:post-deploy-ux');");
  for (const file of declaredBrowserTests) {
    writeFileSync(path.join(cwd, 'scripts/test', file), `console.log('MARKER:suite:${file}');`);
  }
  writeFileSync(path.join(cwd, 'scripts/test/web-experience.test.mjs'), "console.log('MARKER:web-unit');");

  const home = path.join(cwd, 'home');
  const env = { ...process.env, HOME: home, USERPROFILE: home, HUB_LOCAL_CI_NO_LOCK: '1' };
  delete env.NODE_TEST_CONTEXT;
  const runStage = (stage) => {
    const res = spawnSync(process.execPath, [path.join(cwd, 'scripts/verify-ci-local.mjs'), `--fast-stages=${stage}`],
      { cwd, env, encoding: 'utf8' });
    assert.equal(res.status, 0, `${stage} failed: ${res.stderr}`);
    return [...res.stdout.matchAll(/^(?:# )?MARKER:(.+)$/gm)].map(([, marker]) => marker).sort();
  };

  const probes = runStage('browser-probes');
  const auth = runStage('browser-auth');
  const suites = runStage('browser-suites');
  const fullBrowser = runStage('browser');
  const webOnly = runStage('web');

  const authSet = new Set(declaredAuthTests);
  assert.deepEqual(probes, ['post-deploy-ux', 'web-mobile-browser']);
  assert.deepEqual(auth, declaredAuthTests.map((f) => `suite:${f}`).sort());
  assert.deepEqual(suites, [
    'api-browser',
    ...declaredBrowserTests.filter((f) => !authSet.has(f)).map((f) => `suite:${f}`),
  ].sort());
  const combined = [...probes, ...auth, ...suites];
  assert.equal(new Set(combined).size, combined.length, 'browser sub-shards must be pairwise disjoint');
  assert.deepEqual(combined.sort(), fullBrowser, 'union of browser sub-shards must equal --fast-stages=browser');
  assert.deepEqual(webOnly, ['web-mobile-static', 'web-unit']);
});

test('build-stackchan-firmware workflow isolates release write permission and publishes binaries before manifest', () => {
  const fwWorkflow = read('.github/workflows/build-stackchan-firmware.yml');
  const [fwHeader, fwJobBody] = fwWorkflow.split(/^jobs:\n/m);
  const fwJobs = new Map([...fwJobBody.matchAll(/^ {2}([\w-]+):\n([\s\S]*?)(?=^ {2}[\w-]+:|(?![\s\S]))/gm)]
    .map(([, name, config]) => [name, config]));

  assert.deepEqual([...fwJobs.keys()], ['build-firmware', 'publish-release']);
  assert.match(fwHeader, /^permissions:\n {2}contents: read$/m);
  assert.match(fwHeader, /cancel-in-progress: \$\{\{ github\.ref != 'refs\/heads\/main' \}\}/);

  const buildJob = fwJobs.get('build-firmware');
  assert.doesNotMatch(buildJob, /^ {4}permissions:/m, 'build-firmware container job must remain read-only');

  const publishJob = fwJobs.get('publish-release');
  assert.match(publishJob, /^ {4}needs: build-firmware$/m);
  assert.match(publishJob, /^ {4}permissions:\n {6}contents: write$/m);
  assert.match(publishJob, /github\.ref == 'refs\/heads\/main'/);
  assert.match(publishJob, /github\.event_name == 'push' \|\| \(github\.event_name == 'workflow_dispatch' && inputs\.publish_release == true\)/);
  assert.match(publishJob, /!inputs\.ota_url/);
  assert.match(publishJob, /ESP32_IMAGE_MAGIC = 0xE9/);
  assert.match(publishJob, /Refusing to downgrade/);

  const updateBranch = publishJob.split(/^\s+else$/m)[1] || '';
  const binUploadIdx = updateBranch.indexOf('dist-firmware/stackchan-app.bin');
  const manifestUploadIdx = updateBranch.indexOf('dist-firmware/firmware-manifest.json');
  assert.ok(binUploadIdx >= 0 && manifestUploadIdx > binUploadIdx,
    'update path must upload firmware binaries before firmware-manifest.json');

  const createBranch = publishJob.split(/if \[ "\$ACTION" = "create" \]; then/)[1]?.split(/^\s+else$/m)[0] || '';
  const createBinIdx = createBranch.indexOf('dist-firmware/stackchan-app.bin');
  const createManifestIdx = createBranch.indexOf('dist-firmware/firmware-manifest.json');
  assert.ok(createBinIdx >= 0 && createManifestIdx > createBinIdx,
    'create path must upload firmware binaries before firmware-manifest.json');
});
