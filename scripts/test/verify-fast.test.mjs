import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { detectChanges, runFast, selectChecks } from '../verify-fast.mjs';
import { shouldExcludeRelPath, transformExportedFile } from '../export-opensource-repo.mjs';

const core = ['api', 'adapters', 'web', 'guardrails'];

test('routes changed paths, deduplicating in execution order', () => {
  for (const [files, expected] of [
    [[], []],
    [['AGENTS.md', 'docs/example.svg', '.copilot/instructions.txt'], []],
    [['api/test/example.test.js'], ['api']],
    [['adapters/shared/bridge.mjs'], ['adapters', 'repo-contract']],
    [['adapters/copilot-worker/src/supervisor.mjs'], ['adapters', 'repo-contract']],
    [['adapters/copilot-worker/src/sanitize.mjs', 'api/index.js'], ['api', 'adapters', 'repo-contract']],
    [['api/src/functions/hosts.js'], ['api', 'repo-contract']],
    [['.\\WeB\\styles.css'], ['web', 'guardrails']],
    [['web/queue-manager.js'], ['api-web-contracts', 'web']],
    [['api/src/functions/sessions.js'], ['api', 'guardrails']],
    [['api/src/lib/store.js'], ['api', 'guardrails']],
    [['api/src/functions/superMaster.js'], ['api', 'guardrails']],
    [['api/src/lib/superMaster.js'], ['api', 'guardrails', 'web-api-contracts']],
    [['web/app.js', 'API\\index.js', 'api/test/example.test.js'], ['api', 'web', 'guardrails']],
    [['scripts/ux-probe/browser.mjs'], ['web', 'guardrails']],
    [['scripts/verify-web-mobile.mjs'], ['web', 'guardrails']],
    [['scripts/verify-live-turn-timers.mjs'], ['web', 'guardrails']],
    [['scripts/verify-post-deploy-ux.mjs'], ['web', 'guardrails']],
    [['scripts/measure-sidebar-layout.mjs'], ['web', 'guardrails']],
    [['scripts/verify-queue-ui.mjs'], ['web', 'guardrails']],
    [['scripts/verify-azure-ui.mjs'], ['web', 'guardrails']],
    [['scripts/verify-embed-mode.mjs'], ['web', 'guardrails']],
    [['scripts/verify-decision-inbox-ui.mjs'], ['web', 'guardrails']],
    [['scripts/verify-ci-local.mjs'], ['web', 'guardrails']],
    [['.github/workflows/ci.yml'], ['web', 'guardrails']],
    [['.github/workflows/deploy-swa.yml'], ['web', 'guardrails']],
    [['config/human-approval-paths.json'], ['guardrails']],
    [['scripts/agent-risk-tier.mjs'], ['guardrails']],
    [['scripts/verify-repo-guardrails.mjs'], ['guardrails']],
    [['scripts/verify-fast.mjs'], ['guardrails']],
    [['scripts/lib/local-ci-lock.mjs'], ['guardrails']],
    [['scripts/lib/hotspot-size.mjs'], ['guardrails']],
    [['scripts/test/example.test.mjs'], ['guardrails']],
    [['package.json'], core],
    [['package-lock.json'], core],
    [['shared/protocol.js'], core],
    [['unknown/file.txt'], core],
  ]) {
    assert.deepEqual(selectChecks(files), expected, files.join(', '));
  }
});

test('selectChecks routes targeted browser shards and auto mode accurately', () => {
  assert.deepEqual(selectChecks(['api/index.js'], { browser: true }), ['api', 'browser']);
  assert.deepEqual(selectChecks(['api/index.js'], { browser: 'all' }), ['api', 'browser']);
  assert.deepEqual(selectChecks(['api/index.js'], { browser: 'probes' }), ['api', 'browser-probes']);
  assert.deepEqual(selectChecks(['api/index.js'], { browser: 'auth' }), ['api', 'browser-auth']);
  assert.deepEqual(selectChecks(['api/index.js'], { browser: 'suites' }), ['api', 'browser-suites']);

  for (const [files, expected] of [
    [['web/github-auth.js'], ['web', 'browser-auth']],
    [['scripts/test/github-auth-ui.test.mjs'], ['browser-auth', 'guardrails']],
    [['web/styles.css'], ['web', 'browser-probes', 'guardrails']],
    [['web/index.html'], ['web', 'browser-probes']],
    [['scripts/verify-web-mobile.mjs'], ['web', 'browser-probes', 'guardrails']],
    [['scripts/verify-live-turn-timers.mjs'], ['web', 'browser-probes', 'guardrails']],
    [['scripts/verify-post-deploy-ux.mjs'], ['web', 'browser-probes', 'guardrails']],
    [['scripts/measure-sidebar-layout.mjs'], ['web', 'browser-probes', 'guardrails']],
    [['scripts/verify-queue-ui.mjs'], ['web', 'browser-probes', 'guardrails']],
    [['scripts/verify-azure-ui.mjs'], ['web', 'browser-probes', 'guardrails']],
    [['scripts/verify-embed-mode.mjs'], ['web', 'browser-probes', 'guardrails']],
    [['scripts/verify-decision-inbox-ui.mjs'], ['web', 'browser-probes', 'guardrails']],
    [['scripts/ux-probe/browser.mjs'], ['web', 'browser-probes', 'guardrails']],
    [['web/decision-inbox.js'], ['web', 'browser-suites']],
    [['scripts/test/decision-inbox-cleanup-ui.test.mjs'], ['browser-suites', 'guardrails']],
    [['scripts/test/super-master-memory-ui.test.mjs'], ['browser-suites', 'guardrails']],
    [['scripts/test/sandbox-rpg-browser.test.mjs'], ['browser-suites', 'guardrails']],
    [['scripts/test/post-deploy-ux-probe.test.mjs'], ['browser-suites', 'guardrails']],
    [['api/test/chat-rendering.test.js'], ['api', 'browser-suites']],
    [['web/app.js'], ['api-web-contracts', 'web', 'browser-probes', 'guardrails']],
    [['web/azure-auth.js'], ['web', 'browser-probes']],
    [['web/app.js', 'web/github-auth.js', 'web/decision-inbox.js'], ['api-web-contracts', 'web', 'browser-probes', 'browser-auth', 'browser-suites', 'guardrails']],
    [['api/index.js', 'adapters/shared/bridge.mjs', 'scripts/verify-repo-guardrails.mjs', 'AGENTS.md', 'web/README.md'], ['api', 'adapters', 'guardrails']],
  ]) {
    assert.deepEqual(selectChecks(files, { browser: 'auto' }), expected, files.join(', '));
  }
  assert.deepEqual(selectChecks([], { fallback: true, browser: 'auto' }), ['api', 'adapters', 'web', 'browser', 'guardrails']);
});

test('Git combines committed, staged, unstaged and untracked paths, including both ends of a rename', (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'wah-fast-git-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const write = (name, value = name) => writeFileSync(path.join(cwd, name), value);
  git('init', '-b', 'topic');
  for (const dir of ['api', 'web', 'docs', 'adapters']) mkdirSync(path.join(cwd, dir));
  write('api/source.js');
  write('web/staged.js');
  write('web/unstaged.js');
  git('add', '.');
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
  commit();
  assert.ok(detectChanges({ cwd }).reason, 'no base available on the first commit');
  git('mv', 'api/source.js', 'docs/moved.js');
  commit();
  write('web/staged.js', 'staged edit');
  git('add', 'web/staged.js');
  write('web/unstaged.js', 'unstaged edit');
  write('adapters/未追踪 file.mjs');
  const expected = ['adapters/未追踪 file.mjs', 'api/source.js', 'docs/moved.js', 'web/staged.js', 'web/unstaged.js'];
  assert.deepEqual(detectChanges({ cwd }).files.sort(), expected);
  assert.match(detectChanges({ cwd }).reason, /HEAD~1 covers only the latest commit/);
  git('branch', 'main', 'HEAD~1');
  assert.deepEqual(detectChanges({ cwd }).files.sort(), expected);
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  assert.deepEqual(detectChanges({ cwd }).files.sort(), expected.filter((name) => !['api/source.js', 'docs/moved.js'].includes(name)));
  const tree = git('rev-parse', 'HEAD^{tree}');
  const unrelated = git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'unrelated root');
  git('update-ref', 'refs/remotes/origin/main', unrelated);
  assert.deepEqual(detectChanges({ cwd }).files.sort(), expected, 'unrelated origin/main falls back to local main');
  assert.match(detectChanges({ cwd, base: 'origin/main' }).reason, /merge base/);
  git('update-ref', 'refs/heads/main', unrelated);
  assert.match(detectChanges({ cwd }).reason, /HEAD~1 covers only the latest commit/);
  assert.deepEqual(detectChanges({ cwd, base: 'HEAD~1' }).files.sort(), expected);
  assert.equal(detectChanges({ cwd, base: 'HEAD~1' }).mergeBase, git('rev-parse', 'HEAD~1'));
  assert.match(detectChanges({ cwd, base: 'missing' }).reason, /missing/);
  git('clone', '--depth=1', pathToFileURL(cwd).href, 'shallow');
  assert.match(detectChanges({ cwd: path.join(cwd, 'shallow') }).reason, /cannot resolve Git baseline/);
});

function harness(overrides = {}) {
  const output = [];
  const children = [];
  const options = {
    log: (line) => output.push(line),
    env: { PATH: 'example path', COPILOT_WORKER_REPO_ROOT: 'host root', copilot_worker_extra: 'host extra' },
    run: (...args) => { children.push(args); return { status: 0 }; },
    ...overrides,
  };
  return { output, children, options };
}

test('dry-run reports selected and skipped checks without spawning the test runner', () => {
  const { output, children, options } = harness();
  assert.equal(runFast(['--files', 'web/styles.css', '--dry-run'], options), 0);
  assert.match(output.join('\n'), /Stage 5 Playwright browser checks skipped locally/);
  assert.match(output.join('\n'), /--browser=auto/);
  assert.match(output.join('\n'), /--with-browser/);
  assert.match(output.join('\n'), /Run: .*Web/);
  assert.match(output.join('\n'), /Skip: .*API/);
  assert.deepEqual(children, []);
});

test('--browser flag supports auto, explicit shards, precedence, and rejects invalid values with exit 2', () => {
  {
    const { output, children, options } = harness();
    assert.equal(runFast(['--files', 'api/index.js', '--browser=auto'], options), 0);
    assert.match(children[0][1].at(-1), /=api$/);
    assert.match(output.join('\n'), /Browser checks skipped \(--browser=auto matched no UI\/browser paths/);
  }
  {
    const { output, children, options } = harness();
    assert.equal(runFast(['--files', 'web/github-auth.js', '--browser=auto'], options), 0);
    assert.match(children[0][1].at(-1), /=web,browser-auth$/);
    assert.doesNotMatch(output.join('\n'), /browser checks skipped/i);
  }
  {
    const { children, options } = harness();
    assert.equal(runFast(['--files', 'api/index.js', '--browser=probes'], options), 0);
    assert.match(children[0][1].at(-1), /=api,browser-probes$/);
  }
  {
    const { children, options } = harness();
    assert.equal(runFast(['--files', 'api/index.js', '--browser=auth'], options), 0);
    assert.match(children[0][1].at(-1), /=api,browser-auth$/);
  }
  {
    const { children, options } = harness();
    assert.equal(runFast(['--files', 'api/index.js', '--browser=suites'], options), 0);
    assert.match(children[0][1].at(-1), /=api,browser-suites$/);
  }
  {
    const { children, options } = harness();
    assert.equal(runFast(['--files', 'api/index.js', '--browser=all'], options), 0);
    assert.match(children[0][1].at(-1), /=api,browser$/);
  }
  {
    const { children, options } = harness();
    assert.equal(runFast(['--files', 'api/index.js', '--with-browser', '--browser=probes'], options), 0);
    assert.match(children[0][1].at(-1), /=api,browser$/);
  }
  {
    const { children, options } = harness();
    assert.equal(runFast(['--full', '--browser=probes'], options), 0);
    assert.deepEqual(children[0][1].map((arg) => path.basename(arg)), ['verify-ci-local.mjs']);
  }
  for (const invalidArgs of [['--browser=bogus'], ['--browser='], ['--browser']]) {
    const { children, options } = harness();
    assert.equal(runFast(invalidArgs, options), 2, invalidArgs.join(' '));
    assert.deepEqual(children, []);
  }
});

test('docs and empty diffs do not run tests; --with-browser opts in regardless of selection', () => {
  const { output, children, options } = harness();
  assert.equal(runFast(['--files', 'docs/intro.md'], options), 0);
  assert.equal(runFast(['--files', ''], options), 0);
  assert.deepEqual(children, []);
  assert.match(output.join('\n'), /docs-only fast check passed/);
  assert.match(output.join('\n'), /No changed files/);
  assert.equal(runFast(['--files', 'api/index.js', '--with-browser'], options), 0);
  assert.match(children[0][1].at(-1), /api,browser$/);
});

test('full delegates without selection, supports dry-run, and sanitizes inherited env', () => {
  const { output, children, options } = harness();
  assert.equal(runFast(['--full', '--dry-run'], options), 0);
  assert.match(output.join('\n'), /Full.*6 stages/);
  assert.deepEqual(children, []);
  assert.equal(runFast(['--full'], options), 0);
  assert.deepEqual(children[0][1].map((arg) => path.basename(arg)), ['verify-ci-local.mjs']);
  assert.deepEqual(children[0][2].env, { PATH: 'example path' });
  assert.equal(options.env.COPILOT_WORKER_REPO_ROOT, 'host root');
});

test('missing Git or an unusable merge base falls back to all non-browser checks', () => {
  for (const git of [
    () => ({ error: Object.assign(new Error('not found'), { code: 'ENOENT' }) }),
    (_command, args) => args[0] === 'rev-parse' ? { status: 0, stdout: 'a'.repeat(40) } : { status: 128 },
  ]) {
    const { output, children, options } = harness({ git });
    assert.equal(runFast([], options), 0);
    assert.match(output.join('\n'), /Fallback:/);
    assert.match(children[0][1].at(-1), /api,adapters,web,guardrails$/);
    assert.deepEqual(children[0][2].env, { PATH: 'example path' });
  }
});

test('Git mode passes the selected merge base to cache checks and normalizes duplicate paths', () => {
  const head = 'a'.repeat(40);
  const ancestor = 'b'.repeat(40);
  const git = (_command, args) => ({
    status: 0,
    stdout: args[0] === 'rev-parse' ? head : args[0] === 'merge-base' ? ancestor
      : args.includes('--cached') ? 'web\\styles.css\0' : 'web/styles.css\0Web/styles.css\0',
  });
  const { output, children, options } = harness({ git });
  assert.equal(runFast(['--base', 'release'], options), 0);
  assert.equal(children[0][2].env.REPO_GUARDRAILS_BASE, ancestor);
  assert.match(output.join('\n'), new RegExp(`${process.platform === 'win32' ? 1 : 2} changed file`));
});

test('--files overrides only discovery when an explicit --base sets the cache baseline', () => {
  const ancestor = 'c'.repeat(40);
  const git = (_command, args) => {
    assert.ok(['rev-parse', 'merge-base'].includes(args[0]), `unexpected discovery: ${args.join(' ')}`);
    return { status: 0, stdout: args[0] === 'merge-base' ? ancestor : 'a'.repeat(40) };
  };
  const { children, options } = harness({ git });
  assert.equal(runFast(['--files', 'web/styles.css', '--base', 'HEAD~2'], options), 0);
  assert.equal(children[0][2].env.REPO_GUARDRAILS_BASE, ancestor);
  assert.equal(children[0][1].at(-1), '--fast-stages=web,guardrails');
});

test('failed child status is returned to the caller, with no success message', () => {
  const { output, options } = harness({ run: () => ({ status: 23 }) });
  assert.equal(runFast(['--files', 'api/index.js'], options), 23);
  assert.match(output.join('\n'), /Failed.*23/);
  assert.doesNotMatch(output.join('\n'), /passed/i);
});

test('open-source export does not advertise an unsupported fast runner', () => {
  const exported = (name) => transformExportedFile(name, readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8'));
  const { scripts } = JSON.parse(exported('package.json'));
  assert.equal(scripts['verify:fast'], undefined);
  assert.match(scripts['test:ci'], /verify-ci-local/);
  for (const name of ['scripts/verify-fast.mjs', 'scripts/test/verify-fast.test.mjs']) {
    assert.ok(shouldExcludeRelPath(name));
  }
  for (const name of ['README.md', 'AGENTS.md']) {
    assert.doesNotMatch(exported(name), /verify:fast|--with-browser|--browser=/);
    assert.match(exported(name), /npm run test:ci/);
  }
});

test('real CLI keeps browser tests out of the web-only path and stops on a failed stage', (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'wah-fast-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ['scripts/lib', 'scripts/test', 'api/test', 'web', 'home']) mkdirSync(path.join(cwd, dir), { recursive: true });
  for (const file of ['verify-fast.mjs', 'verify-ci-local.mjs', 'lib/local-ci-lock.mjs', 'lib/hotspot-size.mjs']) {
    copyFileSync(new URL(`../${file}`, import.meta.url), path.join(cwd, 'scripts', file));
  }
  const file = (name, source) => writeFileSync(path.join(cwd, 'scripts', name), source);
  file('verify-web-mobile.mjs', `
    if (process.env.COPILOT_WORKER_FAST_TEST) process.exit(24);
    console.log('STATIC_RAN');
    if (!process.argv.includes('--static-only')) console.log('VIEWPORT_RAN');
  `);
  writeFileSync(path.join(cwd, 'api/test/chat-rendering.test.js'), `
    const test = require('node:test');
    test('API unit case', () => console.log('API_UNIT_RAN'));
    test('real browser: API rendering', () => console.log('API_BROWSER_RAN'));
  `);
  writeFileSync(path.join(cwd, 'api/test/passkey.test.js'), "console.log('PASSKEY_CONTRACT_RAN');");
  writeFileSync(path.join(cwd, 'api/test/queue-manager.test.js'), "console.log('QUEUE_CONTRACT_RAN');");
  writeFileSync(path.join(cwd, 'api/test/page-context.test.js'), "console.log('PAGE_CONTEXT_CONTRACT_RAN');");
  for (const dir of ['adapters/dsh-plugin/scripts', 'adapters/dsh-plugin/test', 'adapters/copilot-worker/test']) {
    mkdirSync(path.join(cwd, dir), { recursive: true });
  }
  for (const name of ['adapters/dsh-plugin/scripts/build.mjs', 'adapters/dsh-plugin/scripts/verify-dsh-contract.mjs',
    'adapters/dsh-plugin/test/fixture.test.mjs', 'adapters/copilot-worker/test/fixture.test.mjs']) {
    writeFileSync(path.join(cwd, name), '');
  }
  file('verify-post-deploy-ux.mjs', "console.log('PROBE_RAN');");
  file('verify-repo-guardrails.mjs', "console.log('REPO_CONTRACT_RAN');");
  file('test/github-auth-ui.test.mjs', "console.log('AUTH_BROWSER_RAN');");
  file('test/post-deploy-ux-probe.test.mjs', "console.log('BROWSER_SUITE_RAN');");
  file('test/web-experience.test.mjs', "console.log('WEB_SUITE_RAN');");
  file('test/decision-inbox.test.mjs', "console.log('DECISION_CONTRACT_RAN');");
  const home = path.join(cwd, 'home');
  const env = { ...process.env, HOME: home, USERPROFILE: home, COPILOT_WORKER_FAST_TEST: 'must not leak' };
  delete env.NODE_TEST_CONTEXT;
  const cli = (...args) => spawnSync(process.execPath, [path.join(cwd, 'scripts', 'verify-fast.mjs'), ...args],
    { cwd, env, encoding: 'utf8' });
  const api = cli('--files', 'api/test/example.test.js');
  assert.equal(api.status, 0, api.stderr);
  assert.match(api.stdout, /API_UNIT_RAN/);
  assert.doesNotMatch(api.stdout, /API_BROWSER_RAN|STATIC_RAN|BROWSER_SUITE_RAN/);
  const hosts = cli('--files', 'api/src/functions/hosts.js');
  assert.equal(hosts.status, 0, hosts.stderr);
  assert.match(hosts.stdout, /API_UNIT_RAN[\s\S]+REPO_CONTRACT_RAN/);
  const web = cli('--files', 'web/styles.css');
  assert.equal(web.status, 0, web.stderr);
  assert.match(web.stdout, /STATIC_RAN[\s\S]+WEB_SUITE_RAN[\s\S]+Stage timings:/);
  assert.match(web.stdout, /REPO_CONTRACT_RAN/);
  assert.doesNotMatch(web.stdout, /API_UNIT_RAN|API_BROWSER_RAN|VIEWPORT_RAN|PROBE_RAN|BROWSER_SUITE_RAN/);
  const webContracts = cli('--files', 'web/queue-manager.js');
  assert.equal(webContracts.status, 0, webContracts.stderr);
  assert.match(webContracts.stdout, /QUEUE_CONTRACT_RAN[\s\S]+STATIC_RAN/);
  assert.doesNotMatch(webContracts.stdout, /API_BROWSER_RAN/);
  const apiContracts = cli('--files', 'api/src/lib/workOrderInbox.js');
  assert.equal(apiContracts.status, 0, apiContracts.stderr);
  assert.match(apiContracts.stdout, /API_UNIT_RAN[\s\S]+DECISION_CONTRACT_RAN/);
  assert.doesNotMatch(apiContracts.stdout, /WEB_SUITE_RAN|BROWSER_SUITE_RAN/);
  const adapterContracts = cli('--files', 'adapters/copilot-worker/src/sanitize.mjs');
  assert.equal(adapterContracts.status, 0, adapterContracts.stderr);
  assert.match(adapterContracts.stdout, /PAGE_CONTEXT_CONTRACT_RAN/);
  assert.doesNotMatch(adapterContracts.stdout, /API_UNIT_RAN|QUEUE_CONTRACT_RAN|WEB_SUITE_RAN/);
  const browser = cli('--files', 'web/styles.css', '--with-browser');
  assert.equal(browser.status, 0, browser.stderr);
  assert.match(browser.stdout, /API_BROWSER_RAN[\s\S]+VIEWPORT_RAN[\s\S]+PROBE_RAN[\s\S]+AUTH_BROWSER_RAN[\s\S]+BROWSER_SUITE_RAN/);
  assert.doesNotMatch(browser.stdout, /API_UNIT_RAN/);
  const browserAutoAuth = cli('--files', 'web/github-auth.js', '--browser=auto');
  assert.equal(browserAutoAuth.status, 0, browserAutoAuth.stderr);
  assert.match(browserAutoAuth.stdout, /STATIC_RAN[\s\S]+AUTH_BROWSER_RAN[\s\S]+WEB_SUITE_RAN/);
  assert.doesNotMatch(browserAutoAuth.stdout, /API_BROWSER_RAN|VIEWPORT_RAN|PROBE_RAN|BROWSER_SUITE_RAN/);
  const browserAutoProbes = cli('--files', 'web/styles.css', '--browser=auto');
  assert.equal(browserAutoProbes.status, 0, browserAutoProbes.stderr);
  assert.match(browserAutoProbes.stdout, /VIEWPORT_RAN[\s\S]+PROBE_RAN[\s\S]+WEB_SUITE_RAN/);
  assert.doesNotMatch(browserAutoProbes.stdout, /API_BROWSER_RAN|AUTH_BROWSER_RAN|BROWSER_SUITE_RAN/);
  const browserAutoSuites = cli('--files', 'web/decision-inbox.js', '--browser=auto');
  assert.equal(browserAutoSuites.status, 0, browserAutoSuites.stderr);
  assert.match(browserAutoSuites.stdout, /API_BROWSER_RAN[\s\S]+STATIC_RAN[\s\S]+BROWSER_SUITE_RAN/);
  assert.doesNotMatch(browserAutoSuites.stdout, /VIEWPORT_RAN|PROBE_RAN|AUTH_BROWSER_RAN/);
  const browserAutoNonUi = cli('--files', 'api/index.js', '--browser=auto');
  assert.equal(browserAutoNonUi.status, 0, browserAutoNonUi.stderr);
  assert.match(browserAutoNonUi.stdout, /API_UNIT_RAN/);
  assert.doesNotMatch(browserAutoNonUi.stdout, /API_BROWSER_RAN|VIEWPORT_RAN|PROBE_RAN|AUTH_BROWSER_RAN|BROWSER_SUITE_RAN/);
  const browserExplicitAuth = cli('--files', 'web/styles.css', '--browser=auth');
  assert.equal(browserExplicitAuth.status, 0, browserExplicitAuth.stderr);
  assert.match(browserExplicitAuth.stdout, /STATIC_RAN[\s\S]+AUTH_BROWSER_RAN/);
  assert.doesNotMatch(browserExplicitAuth.stdout, /VIEWPORT_RAN|PROBE_RAN|API_BROWSER_RAN|BROWSER_SUITE_RAN/);
  file('verify-web-mobile.mjs', 'process.exit(23);');
  const failed = cli('--files', 'web/app.js', '--with-browser');
  assert.equal(failed.status, 23, failed.stderr);
  assert.doesNotMatch(failed.stdout, /PROBE_RAN|WEB_SUITE_RAN|CHECKS PASSED/);
  const invalid = cli('--base', '--dry-run');
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /--base/);
  const invalidBrowser = cli('--browser=invalid');
  assert.equal(invalidBrowser.status, 2);
  assert.match(invalidBrowser.stderr, /--browser/);
  const emptyBrowser = cli('--browser=');
  assert.equal(emptyBrowser.status, 2);
  assert.match(emptyBrowser.stderr, /--browser/);
});
