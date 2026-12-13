import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const workflow = read('.github/workflows/ci.yml');
const runner = read('scripts/verify-ci-local.mjs');
const [header, jobBody] = workflow.split(/^jobs:\n/m);
const jobs = new Map([...jobBody.matchAll(/^ {2}([\w-]+):\n([\s\S]*?)(?=^ {2}[\w-]+:|(?![\s\S]))/gm)]
  .map(([, name, config]) => [name, config]));
const runLine = /^        run: node scripts\/verify-ci-local\.mjs --fast-stages=([\w,-]+)$/gm;
const guardrailStages = ['adapters', 'web', 'guardrails', 'repo-contract', 'web-api-contracts'];

test('CI retains its workflow identity and has three independent hosted jobs', () => {
  assert.equal(header.trimEnd(), [
    'name: CI', '', 'on:', '  push:', '    branches: [main]', '  pull_request:', '',
    'permissions:', '  contents: read', '', 'concurrency:',
    '  group: ${{ github.workflow }}-${{ github.ref }}',
    "  cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}",
  ].join('\n'));
  assert.deepEqual([...jobs.keys()].sort(), ['adapters-guardrails', 'api-unit', 'browser-ux']);
  assert.doesNotMatch(jobBody, /\b(?:pull_request_target|secrets)\b|^ {4}(?:needs|if|permissions|continue-on-error):/m);
  for (const [name, config] of jobs) {
    assert.match(config, /^ {4}runs-on: ubuntu-24\.04$/m, name);
    assert.match(config, /uses: actions\/checkout@v7\n        with:\n          fetch-depth: [01]\n          persist-credentials: false\n/, name);
    assert.match(config, /^      - uses: actions\/setup-node@v7\n        with:\n          node-version: '22'$/m, name);
    assert.match(config, /^          HUB_LOCAL_CI_NO_LOCK: '1'$/m, name);
  }
  const guardrails = jobs.get('adapters-guardrails');
  assert.match(guardrails, /^          fetch-depth: 0$/m);
  assert.ok(guardrails.includes('      REPO_GUARDRAILS_BASE: ${{ github.event.pull_request.base.sha || github.event.before }}'));
});

test('npm and Chromium caches preserve pinned installs and system dependencies', () => {
  const api = jobs.get('api-unit');
  const browser = jobs.get('browser-ux');
  for (const config of [api, browser]) {
    assert.match(config, /^          cache: 'npm'$/m);
    assert.match(config, /npm --prefix api ci --no-audit --no-fund/);
  }
  assert.match(api, /^          cache-dependency-path: api\/package-lock\.json$/m);
  assert.match(browser, /cache-dependency-path: \|\n            api\/package-lock\.json\n            scripts\/ux-probe\/package-lock\.json\n/);
  assert.match(browser, /npm --prefix scripts\/ux-probe ci --no-audit --no-fund/);
  assert.ok(browser.includes([
    '',
    '        id: playwright-cache',
    '        uses: actions/cache@v4',
    '        with:',
    '          path: ${{ runner.temp }}/wah-ux-browsers',
    "          key: playwright-${{ runner.os }}-ubuntu-24.04-${{ hashFiles('scripts/ux-probe/package-lock.json') }}",
    '',
  ].join('\n')));
  assert.doesNotMatch(browser, /^\s+restore-keys:/m);
  const browserPath = '          PLAYWRIGHT_BROWSERS_PATH: ${{ runner.temp }}/wah-ux-browsers';
  const cli = '        run: node scripts/ux-probe/node_modules/playwright/cli.js';
  assert.ok(browser.includes([
    "        if: steps.playwright-cache.outputs.cache-hit != 'true'",
    '        env:', browserPath, `${cli} install chromium --only-shell --with-deps`,
  ].join('\n')));
  assert.ok(browser.includes([
    "        if: steps.playwright-cache.outputs.cache-hit == 'true'",
    `${cli} install-deps chromium`,
  ].join('\n')));
  assert.ok(browser.includes([
    '        env:', browserPath, "          HUB_LOCAL_CI_NO_LOCK: '1'",
    '        run: node scripts/verify-ci-local.mjs --fast-stages=browser',
  ].join('\n')));
});

test('the shards preserve all six stages and the single API browser test file', () => {
  const selectors = new Map([...jobs].map(([name, config]) => {
    const commands = [...config.matchAll(runLine)];
    assert.equal(commands.length, 1, name);
    return [name, commands[0][1].split(',')];
  }));
  assert.deepEqual(selectors.get('api-unit'), ['api']);
  assert.deepEqual(selectors.get('adapters-guardrails'), guardrailStages);
  assert.deepEqual(selectors.get('browser-ux'), ['browser']);

  assert.deepEqual([...runner.matchAll(/await stage\((\d), /g)].map(([, n]) => n), ['1', '2', '3', '4', '5', '6']);
  assert.match(runner, /const apiBrowserTest = 'chat-rendering\.test\.js';/);
  assert.match(runner, /const browserPrefix = 'real browser:';/);
  assert.match(runner, /--test-name-pattern=\^\$\{browserPrefix\}[\s\S]*?--test-skip-pattern=\^\$\{browserPrefix\}/);
  assert.match(runner, /if \(wants\('api'\)\) files\.push\(\.\.\.listTests\('api\/test', '\.test\.js'\)\)/);
  assert.match(runner, /if \(wants\('browser'\)\) names\.add\(apiBrowserTest\)/);
  const apiTests = readdirSync(new URL('../../api/test/', import.meta.url)).filter((file) => file.endsWith('.test.js'));
  assert.deepEqual(apiTests.filter((file) => read(`api/test/${file}`).includes('real browser:')), ['chat-rendering.test.js']);

  for (const stage of [2, 3, 4]) {
    assert.ok(runner.includes(`if (wants('adapters')) await stage(${stage},`));
  }
  assert.match(runner, /wants\('web', 'browser'\)\) await stage\(5,/);
  assert.match(runner, /'verify-web-mobile\.mjs'\), \.\.\.\(!wants\('browser'\) \? \['--static-only'\] : \[\]\)/);
  assert.match(runner, /if \(wants\('browser'\)\) await runNode\(\[path\.join\(root, 'scripts', 'verify-post-deploy-ux\.mjs'\)\]\)/);
  const stage6 = runner.match(/^  if \(wants\('web', 'guardrails', 'browser', 'repo-contract', 'web-api-contracts'\)\) await stage\(6,[\s\S]*?^  \}\);$/m)?.[0];
  assert.ok(stage6, 'Stage 6 must run on both the browser and guardrails shards');
  assert.match(stage6, /listTests\('scripts\/test', '\.test\.mjs'\)\.filter/);
  assert.match(stage6, /if \(browserTests\.has\(name\)\) return wants\('browser'\)/);
  assert.match(stage6, /if \(harnessTests\.has\(name\)\) return wants\('guardrails'\)/);
  assert.match(stage6, /return wants\('web'\) \|\| \(wants\('web-api-contracts'\) && webApiContracts\.has\(name\)\)/);
  assert.match(stage6, /if \(wants\('web'\)\) tests\.push\(\.\.\.listTests\('web', '\.test\.mjs'\)\)/);
  assert.match(stage6, /^    if \(tests\.length\) await runNode\(\[\.\.\.testArgs, \.\.\.tests\]\);$/m);
  assert.match(stage6, /if \(wants\('guardrails', 'repo-contract'\)\) await runNode\(\[path\.join\(root, 'scripts', 'verify-repo-guardrails\.mjs'\)\]\)/);
});
