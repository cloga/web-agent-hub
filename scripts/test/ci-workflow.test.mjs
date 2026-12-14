import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { isDocsDiff } from '../ci-docs-only.mjs';

const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const workflow = read('.github/workflows/ci.yml');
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
const browserGate = "steps.docs.outputs.only != 'true'";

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
    const browser = name.startsWith('browser-');
    const depth = browser ? "${{ github.event_name == 'pull_request' && '0' || '1' }}" : name === 'api-unit' ? '1' : '0';
    assert.match(config, /^ {4}runs-on: ubuntu-24\.04$/m, name);
    assert.ok(config.includes(`uses: actions/checkout@v7\n        with:\n          fetch-depth: ${depth}\n          persist-credentials: false\n`), name);
    const setupGate = browser ? `        if: ${browserGate}\n` : '';
    assert.ok(config.includes(`      - uses: actions/setup-node@v7\n${setupGate}        with:\n          node-version: '22'\n`), name);
    assert.match(config, /^          HUB_LOCAL_CI_NO_LOCK: '1'$/m, name);
  }
  const guardrails = jobs.get('adapters-guardrails');
  assert.match(guardrails, /^          fetch-depth: 0$/m);
  assert.ok(guardrails.includes('      REPO_GUARDRAILS_BASE: ${{ github.event.pull_request.base.sha || github.event.before }}'));
});

test('only PR classification can short-circuit browser work, without skipping any job', () => {
  const probes = jobs.get('browser-ux-probes');
  const classifier = probes.match(/^      - &classify-docs\n([\s\S]+?)(?=^      - )/m)?.[1];
  assert.ok(classifier);
  assert.match(classifier, /^        id: docs\n        if: github\.event_name == 'pull_request'\n        shell: bash$/m);
  assert.ok(classifier.includes('if git show "$PR_BASE_SHA:scripts/ci-docs-only.mjs" | node --input-type=module; then\n'
    + '            echo \'only=true\' >> "$GITHUB_OUTPUT"\n'));
  for (const [name] of browserJobs) {
    const [, checkout, gate, ...browserSteps] = jobs.get(name).split(/^      - /m);
    assert.match(checkout, /^uses: actions\/checkout@v7\n/, name);
    assert.ok(gate.startsWith(name === 'browser-ux-probes' ? '&classify-docs\n' : '*classify-docs\n'), name);
    assert.ok(browserSteps.length > 0, name);
    for (const step of browserSteps) {
      const condition = step.match(/^        if: (.+)$/m)?.[1];
      assert.equal(condition?.split(' && ')[0], browserGate, `${name}: ${step.split('\n')[0]}`);
    }
  }
  for (const name of ['api-unit', 'adapters-guardrails']) {
    assert.doesNotMatch(jobs.get(name), /^        if:/m, name);
  }
});

test('instructions, templates, and operational docs cannot short-circuit browser work', () => {
  const paths = [
    'GEMINI.md', 'docs/nested/GeMiNi.Md', 'COPILOT.md', 'docs/Copilot-Instructions.md',
    'SETUP_BY_AGENT.md', 'foo.instructions.md', 'docs/Feature.PROMPT.MD',
    'docs/review.agent.md', 'tools/Plan.ChatMode.Md',
    'pull_request_template.md', 'docs/pull_request_template.md', 'docs/PULL_REQUEST_TEMPLATE/review.md',
    'tools/pull_request_template/review.md', 'ISSUE_TEMPLATE.md', 'docs/ISSUE_TEMPLATE/bug.md',
    'docs/nested/Issue_Template/bug.rst', 'README.md', 'docs/agent-onboarding.md', 'docs/Deployment.MD',
  ];
  const add = (file) => `:000000 100644 ${'0'.repeat(40)} ${'a'.repeat(40)} A\0${file}\0`;
  assert.deepEqual(paths.filter((file) => isDocsDiff(add(file))), [], 'automation-only changes');
  assert.deepEqual(paths.filter((file) => isDocsDiff(add('docs/guide.md') + add(file))), [], 'mixed changes');
});

test('npm and Chromium caches preserve pinned installs, skip redundant api ci, and fail-closed on shared libs', () => {
  const api = jobs.get('api-unit');
  assert.match(api, /^          cache: 'npm'$/m);
  assert.match(api, /npm --prefix api ci --no-audit --no-fund/);
  assert.match(api, /^          cache-dependency-path: api\/package-lock\.json$/m);

  const browserPath = '          PLAYWRIGHT_BROWSERS_PATH: ${{ runner.temp }}/wah-ux-browsers';
  const cli = 'node scripts/ux-probe/node_modules/playwright/cli.js';
  for (const [name, stage] of browserJobs) {
    const browser = jobs.get(name);
    assert.match(browser, /^          cache: 'npm'$/m, name);
    assert.match(browser, /^          cache-dependency-path: scripts\/ux-probe\/package-lock\.json$/m, name);
    assert.doesNotMatch(browser, /api\/package-lock\.json/, name);
    assert.doesNotMatch(browser, /npm --prefix api ci/, name);
    assert.match(browser, /npm --prefix scripts\/ux-probe ci --no-audit --no-fund/, name);
    assert.ok(browser.includes([
      '',
      '        id: playwright-cache',
      `        if: ${browserGate}`,
      '        uses: actions/cache@v4',
      '        with:',
      '          path: ${{ runner.temp }}/wah-ux-browsers',
      "          key: playwright-${{ runner.os }}-ubuntu-24.04-${{ hashFiles('scripts/ux-probe/package-lock.json') }}",
      '',
    ].join('\n')), name);
    assert.doesNotMatch(browser, /^\s+restore-keys:/m, name);
    assert.ok(browser.includes([
      `        if: ${browserGate} && steps.playwright-cache.outputs.cache-hit != 'true'`,
      '        env:', browserPath, `        run: ${cli} install chromium --only-shell --with-deps`,
    ].join('\n')), name);
    // Cache-hit step must verify shared libraries via ldd and fail-closed to install-deps chromium.
    assert.ok(browser.includes([
      '      - name: Verify or install system dependencies for cached Chromium',
      `        if: ${browserGate} && steps.playwright-cache.outputs.cache-hit == 'true'`,
      '        env:',
      browserPath,
      '        run: |',
      '          set -euo pipefail',
    ].join('\n')), name);
    assert.match(browser, /findExecutable\('chromium-headless-shell'\)\.executablePath\(\)/, name);
    assert.match(browser, /\[ ! -f "\$CHROME_BIN" \] \|\| \[ ! -x "\$CHROME_BIN" \]; then[\s\S]*?mv -- "\$SHELL_DIR"[\s\S]*?install chromium --only-shell --with-deps\n {10}elif/, name);
    assert.match(browser, /elif ! LDD_OUT="\$\(ldd "\$CHROME_BIN" 2>&1\)" \|\| \[ -z "\$LDD_OUT" \] \|\| \[\[ "\$LDD_OUT" == \*'not found'\* \]\]; then/, name);
    assert.match(browser, /node scripts\/ux-probe\/node_modules\/playwright\/cli\.js install-deps chromium/, name);
    assert.ok(browser.includes([
      '        env:', browserPath, "          HUB_LOCAL_CI_NO_LOCK: '1'",
      `        run: node scripts/verify-ci-local.mjs --fast-stages=${stage}`,
    ].join('\n')), name);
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
  assert.match(runner, /const authBrowserTest = 'github-auth-ui\.test\.mjs';/);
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
  assert.match(runner, /const browserProbes = wants\('browser', 'browser-probes'\);/);
  assert.match(runner, /if \(wants\('web'\) \|\| browserProbes\) lanes\.push\(\{ stages: \[5\], run: runStage5 \}\);/);
  assert.match(runner, /'verify-web-mobile\.mjs'\), \.\.\.\(!browserProbes \? \['--static-only'\] : \[\]\)/);
  assert.match(runner, /if \(browserProbes\) await runNode\(\[path\.join\(root, 'scripts', 'verify-post-deploy-ux\.mjs'\)\], ciEnv, 5\);/);

  const stage6 = runner.match(/const runStage6 = async \(\) => \{[\s\S]*?^  \};$/m)?.[0];
  assert.ok(stage6, 'Stage 6 must exist');
  assert.match(stage6, /listTests\('scripts\/test', '\.test\.mjs'\)\.filter/);
  assert.match(stage6, /if \(browserTests\.has\(name\)\) return name === authBrowserTest \? browserAuth : browserSuites/);
  assert.match(stage6, /if \(harnessTests\.has\(name\)\) return wants\('guardrails'\)/);
  assert.match(stage6, /return wants\('web'\) \|\| \(wants\('web-api-contracts'\) && webApiContracts\.has\(name\)\)/);
  assert.match(stage6, /if \(wants\('web'\)\) tests\.push\(\.\.\.listTests\('web', '\.test\.mjs'\)\)/);
  assert.match(stage6, /await runNode\(\[\.\.\.testArgs, \.\.\.tests\], testEnv, 6\);/);
  assert.match(stage6, /if \(wants\('guardrails', 'repo-contract'\)\) \{[\s\S]*?verify-repo-guardrails\.mjs/);
});

test('the three browser sub-shards form an exact disjoint union of --fast-stages=browser', (t) => {
  const browserSetMatch = runner.match(/const browserTests = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(browserSetMatch, 'browserTests set must exist');
  const scriptTests = new Set(readdirSync(new URL('./', import.meta.url)).filter((f) => f.endsWith('.test.mjs')));
  const declaredBrowserTests = [
    ...[...browserSetMatch[1].matchAll(/'([^']+\.test\.mjs)'/g)].map(([, file]) => file),
    ...(browserSetMatch[1].includes('authBrowserTest') ? ['github-auth-ui.test.mjs'] : []),
  ].sort();
  assert.ok(declaredBrowserTests.includes('github-auth-ui.test.mjs'), 'authBrowserTest must be in browserTests');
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

  assert.deepEqual(probes, ['post-deploy-ux', 'web-mobile-browser']);
  assert.deepEqual(auth, ['suite:github-auth-ui.test.mjs']);
  assert.deepEqual(suites, [
    'api-browser',
    ...declaredBrowserTests.filter((f) => f !== 'github-auth-ui.test.mjs').map((f) => `suite:${f}`),
  ].sort());
  const combined = [...probes, ...auth, ...suites];
  assert.equal(new Set(combined).size, combined.length, 'browser sub-shards must be pairwise disjoint');
  assert.deepEqual(combined.sort(), fullBrowser, 'union of browser sub-shards must equal --fast-stages=browser');
  assert.deepEqual(webOnly, ['web-mobile-static', 'web-unit']);
});
