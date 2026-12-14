import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { isDocsDiff } from '../ci-docs-only.mjs';
import { detectChanges, runFast, selectChecks } from '../verify-fast.mjs';
import { shouldExcludeRelPath, transformExportedFile } from '../export-opensource-repo.mjs';
import { hasUnresolvedApiLoader } from '../lib/local-ci-api-loader.mjs';
import { apiGitStatus, apiPlanSnapshot, apiPlanStamp, readApiPlanInputs } from '../lib/local-ci-api-receipt.mjs';

const core = ['api', 'adapters', 'web', 'guardrails'];

test('only known documentation paths and regular non-executable additions or edits qualify', () => {
  const zero = '0'.repeat(40);
  const oid = 'a'.repeat(40);
  const add = (file) => `:000000 100644 ${zero} ${oid} A\0${file}\0`;
  const docs = ['SECURITY.MD', 'docs/with space.md', 'docs/format.adoc', 'web/README.md'];
  assert.deepEqual(selectChecks(docs, { browser: 'auto' }), [], 'cloud docs must also be local docs');
  assert.equal(isDocsDiff(docs.map(add).join('')), true);
  for (const file of [
    'web/app.js', '.github/workflows/ci.yml', 'package-lock.json', '.copilot/settings.txt', 'scripts/test/README.md',
    'scripts/ux-probe/README.md', '.github/copilot-instructions.md', '.copilot/skills/example/SKILL.md',
    '.agents/skills/review/SKILL.md', '.claude/skills/review/SKILL.md', 'docs/.tool/profile.md',
    'AGENTS.md', 'docs/nested/Agents.MD', 'CLAUDE.md', 'scripts/review/SKILL.md',
    ...['run.sh', 'runtime.mjs', 'page.html', 'theme.css', 'config.json', 'config.yaml', 'tool.toml', 'unknown']
      .map((name) => `docs/${name}`),
  ]) {
    assert.equal(isDocsDiff(add(file)), false, file);
    assert.equal(isDocsDiff(add(docs[0]) + add(file)), false, `mixed: ${file}`);
  }
  for (const raw of [
    null, '', add(docs[0]).slice(0, -1), 'unrecognized\0docs/old.md\0',
    `:100644 000000 ${oid} ${zero} D\0docs/old.md\0`, // Also covers one side of a rename.
    `:100644 100755 ${oid} ${oid} M\0docs/executable.md\0`,
    `:000000 120000 ${zero} ${oid} A\0docs/symlink.md\0`,
  ]) {
    assert.equal(isDocsDiff(raw), false, JSON.stringify(raw));
  }
});

test('cloud docs fast path requires a complete, docs-only PR diff', (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'wah-cloud-docs-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const classifier = readFileSync(new URL('../ci-docs-only.mjs', import.meta.url), 'utf8');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
  const write = (name, value = name) => writeFileSync(path.join(cwd, name), value);
  const commit = (message) => {
    git('commit', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-b', 'main');
  for (const dir of ['docs', 'web']) mkdirSync(path.join(cwd, dir));
  write('docs/old.md');
  write('web/app.js');
  git('add', '.');
  const base = commit('base');
  const classifyCheckout = (head, prBase, overrides = {}) => {
    const result = spawnSync(process.execPath, ['--input-type=module'], {
      cwd, encoding: 'utf8', input: classifier,
      env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', PR_BASE_SHA: prBase, PR_HEAD_SHA: head, ...overrides },
    });
    assert.ifError(result.error);
    return result;
  };
  const classify = (head, prBase) => {
    git('switch', '--quiet', '--detach', git('commit-tree', `${head}^{tree}`, '-p', prBase, '-p', head, '-m', 'test merge'));
    return (overrides) => classifyCheckout(head, prBase, overrides);
  };
  write('SECURITY.MD');
  write('docs/old.md', 'updated documentation');
  git('add', '.');
  const docHead = commit('add and edit docs');
  const classifyDocs = classify(docHead, base);
  const positive = classifyDocs();
  assert.equal(positive.status, 0, positive.stderr);
  assert.match(positive.stdout, /Docs-only PR/);
  for (const overrides of [
    { GITHUB_EVENT_NAME: 'push' },
    { GITHUB_EVENT_NAME: 'workflow_dispatch' },
    { PR_BASE_SHA: '' },
    { PR_BASE_SHA: '0'.repeat(40) },
    { PR_HEAD_SHA: base },
  ]) {
    const result = classifyDocs(overrides);
    assert.equal(result.status, 1, JSON.stringify(overrides));
    assert.match(result.stdout, /Running browser shards/);
  }

  const unrelated = git('commit-tree', `${base}^{tree}`, '-m', 'unrelated PR base');
  const unreadable = classify(docHead, unrelated)();
  assert.equal(unreadable.status, 1);
  assert.match(unreadable.stdout, /could not read a complete PR diff/);

  git('switch', '--quiet', '--detach', docHead);
  git('mv', 'docs/old.md', 'docs/new.md');
  const rename = classify(commit('rename docs'), docHead)();
  assert.equal(rename.status, 1);
  assert.match(rename.stdout, /Running browser shards/);

  git('switch', '--quiet', '--detach', base);
  mkdirSync(path.join(cwd, '.github'));
  git('mv', 'docs/old.md', '.github/copilot-instructions.md');
  const movedBase = commit('base moves guide to Copilot instructions');
  git('merge', '--no-ff', '--no-edit', docHead);
  assert.match(git('diff', '--name-only', `${movedBase}...${docHead}`), /^docs\/old\.md$/m);
  assert.match(git('diff', '--name-only', movedBase, 'HEAD'), /^\.github\/copilot-instructions\.md$/m);
  const mergeChangesInstructions = classifyCheckout(docHead, movedBase);
  assert.equal(mergeChangesInstructions.status, 1);
  assert.match(mergeChangesInstructions.stdout, /merged checkout diff/);

  git('switch', '--quiet', '--detach', base);
  write('web/app.js', 'parallel code change');
  git('add', '.');
  const advancedBase = commit('base changes code');
  git('merge', '--no-ff', '--no-edit', docHead);
  assert.equal(classifyCheckout(docHead, advancedBase).status, 0, 'unrelated base-only code does not disable the docs path');

  git('switch', '--quiet', '--detach', base);
  write('web/app.js', 'parallel code change');
  write('docs/parallel.md');
  git('add', '.');
  const divergent = classify(commit('PR changes the same code plus docs'), advancedBase)();
  assert.equal(divergent.status, 1, 'a direct base-to-head comparison would miss the PR code change');
  assert.match(divergent.stdout, /Running browser shards/);
});

test('routes changed paths, deduplicating in execution order', () => {
  for (const [files, expected] of [
    [[], []],
    [['AGENTS.md', 'docs/example.svg', '.copilot/instructions.txt'], []],
    [['api/test/example.test.js'], ['api']],
    [['adapters/shared/bridge.mjs'], ['adapters', 'repo-contract']],
    [['adapters/copilot-worker/src/supervisor.mjs'], ['adapters', 'repo-contract']],
    [['adapters/copilot-worker/src/sanitize.mjs', 'api/index.js'], ['api', 'adapters', 'repo-contract']],
    [['api/src/functions/hosts.js'], ['api', 'repo-contract']],
    [['.\\WeB\\styles.css'], ['web']],
    [['web/queue-manager.js'], ['api-web-contracts', 'web']],
    [['api/src/lib/superMaster.js'], ['api', 'web-api-contracts']],
    [['web/app.js', 'API\\index.js', 'api/test/example.test.js'], ['api', 'web']],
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
    [['scripts/lib/local-ci-api-loader.mjs'], ['guardrails']],
    [['scripts/lib/local-ci-lock.mjs'], ['guardrails']],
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
    [['web/styles.css'], ['web', 'browser-probes']],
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
    [['web/app.js'], ['api-web-contracts', 'web', 'browser-probes']],
    [['web/azure-auth.js'], ['web', 'browser-probes']],
    [['web/app.js', 'web/github-auth.js', 'web/decision-inbox.js'], ['api-web-contracts', 'web', 'browser-probes', 'browser-auth', 'browser-suites']],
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
  for (const env of [
    { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.ignoreStat', GIT_CONFIG_VALUE_0: 'true' },
    { GIT_GRAFT_FILE: 'override' }, { GIT_SHALLOW_FILE: 'override' },
  ]) {
    const { output, children, options } = harness({ env });
    assert.equal(runFast([], options), 0);
    assert.match(output.join('\n'), /Fallback: Git scope is overridden/);
    assert.match(children[0][1].at(-1), /api,adapters,web,guardrails$/);
  }
});

test('Git mode passes the selected merge base to cache checks and normalizes duplicate paths', () => {
  const head = 'a'.repeat(40);
  const ancestor = 'b'.repeat(40);
  const git = (_command, args) => ({
    status: 0,
    stdout: args[0] === 'rev-parse' ? head : args[0] === 'merge-base' ? ancestor
      : args[0] === 'ls-files' ? 'Web/styles.css\0'
        : args.includes('--cached') ? 'M\0web\\styles.css\0' : 'M\0web/styles.css\0',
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
  assert.match(children[0][1].at(-1), /=web$/);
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
  for (const file of ['verify-fast.mjs', 'verify-ci-local.mjs', 'export-opensource-repo.mjs', 'source-sanitization.mjs',
    'lib/local-ci-lock.mjs', 'lib/local-ci-api-loader.mjs', 'lib/local-ci-api-receipt.mjs', 'lib/local-ci-api-audit.mjs']) {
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

function apiFixture(t) {
  const location = mkdtempSync(path.join(tmpdir(), 'wah-api-fast-'));
  const cwd = path.join(location, 'repo');
  t.after(() => rmSync(location, { recursive: true, force: true }));
  const write = (name, data) => {
    const file = path.join(cwd, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, data);
  };
  const copy = (name) => {
    const url = new URL(`../../${name}`, import.meta.url);
    write(name, readFileSync(url));
  };
  for (const name of ['verify-fast.mjs', 'verify-ci-local.mjs', 'export-opensource-repo.mjs', 'source-sanitization.mjs', 'lib/local-ci-lock.mjs',
    'lib/local-ci-api-loader.mjs', 'lib/local-ci-api-receipt.mjs', 'lib/local-ci-api-audit.mjs']) {
    copy(`scripts/${name}`);
  }
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(path|systemroot|windir|comspec|temp|tmp|tmpdir|localappdata)$/i.test(name)));
  Object.assign(env, { HOME: location, USERPROFILE: location, GIT_CONFIG_NOSYSTEM: '1', HUB_LOCAL_CI_NO_LOCK: '1' });
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const commit = () => {
    git('add', '--all');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '-qm', 'API fast fixture');
  };
  const cli = (args = [], options = {}, checkout = cwd) => {
    const result = spawnSync(process.execPath, [path.join(checkout, 'scripts', 'verify-fast.mjs'), ...args],
      { cwd: checkout, env: { ...env, ...options }, encoding: 'utf8' });
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const concurrentCli = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(cwd, 'scripts', 'verify-fast.mjs')], { cwd, env });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, output }));
  });
  git('init', '-qb', 'topic');
  write('api/test/unrelated.test.js', "console.log('UNRELATED_API_RAN');\n");
  return { cwd, location, env, write, git, commit, cli, concurrentCli };
}

test('API slice rejects a plan captured before HEAD moved or after a dirty file is resaved', (t) => {
  const { cwd, env, write, git, commit } = apiFixture(t);
  commit();
  const head = git('rev-parse', 'HEAD');
  const inputs = ['api/test/unrelated.test.js'];
  const plan = {
    head, baseline: head, baselineRef: head, mergeBase: head,
    stamp: apiPlanStamp(apiGitStatus(cwd, env)),
    inputs, inputsDigest: readApiPlanInputs(cwd, inputs).inputsDigest,
  };
  assert.doesNotThrow(() => apiPlanSnapshot(cwd, env, plan));

  // Already-dirty (M) file saved a second time keeps git status porcelain identical,
  // but the bound byte digest catches the TOCTOU drift before execution.
  write('api/test/unrelated.test.js', "console.log('DIRTY_FIRST_SAVE');\n");
  const dirtyStatus = apiGitStatus(cwd, env);
  const dirtyPlan = {
    head, baseline: head, baselineRef: head, mergeBase: head,
    stamp: apiPlanStamp(dirtyStatus),
    inputs, inputsDigest: readApiPlanInputs(cwd, inputs).inputsDigest,
    args: [], receipt: false, force: false,
  };
  assert.doesNotThrow(() => apiPlanSnapshot(cwd, env, dirtyPlan));
  write('api/test/unrelated.test.js', "console.log('DIRTY_SECOND_SAVE');\n");
  assert.equal(apiGitStatus(cwd, env), dirtyStatus, 'git status porcelain stays identical on second save');
  assert.throws(() => apiPlanSnapshot(cwd, env, dirtyPlan), /API verification plan is stale/);
  const child = spawnSync(process.execPath, [
    path.join(cwd, 'scripts', 'verify-ci-local.mjs'),
    '--fast-stages=api',
    '--local-api-files=unrelated.test.js',
    `--local-api-plan=${JSON.stringify(dirtyPlan)}`,
  ], { cwd, env, encoding: 'utf8' });
  assert.notEqual(child.status, 0, child.stdout + child.stderr);
  assert.match(child.stdout + child.stderr, /API verification plan is stale/);
  assert.doesNotMatch(child.stdout + child.stderr, /DIRTY_SECOND_SAVE/);

  git('restore', '--worktree', 'api/test/unrelated.test.js');
  write('api/new-input.js', 'module.exports = true;\n');
  commit();
  assert.throws(() => apiPlanSnapshot(cwd, env, plan), /API verification plan is stale/);
});

test('JS loader scanner allows static single-literal loaders and fails closed on dynamic or aliased forms', () => {
  for (const safe of [
    "const p = require('node:path');\n",
    "const s = require.resolve('../src/functions/sessions');\n",
    "async function f() { return await import('./helper.mjs'); }\n",
    "const orig = Module._load; Module._load = function (req) { return orig.apply(this, arguments); };\n",
    "// require(x) process.getBuiltinModule(x) globalThis['require']\n/* import(y) */\nconst msg = \"require(x)\";\n",
    "const re = /require\\(x\\)/; const ok = require('node:fs');\n",
  ]) {
    assert.equal(hasUnresolvedApiLoader(safe).unresolved, false, safe);
  }
  for (const unsafe of [
    "const r = require; r('node:path');\n",
    "const load = module.require; load('node:path');\n",
    "const { require: r } = module; r('node:path');\n",
    "globalThis['require']('node:path');\n",
    "globalThis['\\u0072equire']('node:path');\n",
    "require/*c*/(x);\n",
    "import/*c*/(x);\n",
    "require('a'.concat(x));\n",
    "import('a'.concat(x));\n",
    "require.resolve(x);\n",
    "process.getBuiltinModule('node:fs');\n",
    "const { createRequire } = require('node:module');\n",
    "Module._load(x);\n",
    "require(`node:${'path'}`);\n",
    "const unclosed = 'broken\n",
  ]) {
    assert.equal(hasUnresolvedApiLoader(unsafe).unresolved, true, unsafe);
  }
});

test('API slice runs changed tests and Werewolf consumers, not unrelated API files', (t) => {
  const { write, git, commit, cli } = apiFixture(t);
  const testFiles = ['games', 'prompt-golden-evals', 'sandbox-rpg-api', 'sandbox-rpg', 'werewolf'];
  const engine = 'api/src/lib/gameWerewolf.js';
  write(engine, 'module.exports = () => 1;\n');
  for (const name of testFiles) {
    write(`api/test/${name}.test.js`, `require('../src/lib/gameWerewolf'); console.log('SLICE_${name}');\n`);
  }
  commit();
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  write(engine, 'module.exports = () => 1;\n// Engine change\n');
  git('add', engine);
  const source = cli();
  assert.equal(source.status, 0, source.output);
  for (const name of testFiles) assert.match(source.output, new RegExp(`SLICE_${name}`));
  assert.doesNotMatch(source.output, /UNRELATED_API_RAN/);

  write('api/test/werewolf.test.js', "console.log('MIXED_API_RAN');\n");
  const mixed = cli();
  assert.equal(mixed.status, 0, mixed.output);
  assert.match(mixed.output, /API fallback: mixed source and test inputs/);
  assert.match(mixed.output, /UNRELATED_API_RAN/);

  git('restore', '--staged', '--worktree', engine);
  write('api/test/werewolf.test.js', "require('node:assert/strict').fail('visible slice failure');\n");
  const negative = cli();
  assert.notEqual(negative.status, 0, negative.output);
  assert.match(negative.output, /visible slice failure/);
  assert.doesNotMatch(negative.output, /UNRELATED_API_RAN/);

  git('restore', '--worktree', 'api/test/werewolf.test.js');
  write(engine, "module.exports = () => 1;\nrequire(process.env.UNKNOWN_LOADER || 'node:path');\n");
  const dynamic = cli();
  assert.equal(dynamic.status, 0, dynamic.output);
  assert.match(dynamic.output, /API fallback:.*load/i);
  assert.match(dynamic.output, /UNRELATED_API_RAN/);

  git('restore', '--worktree', engine);
  for (const snippet of [
    "require(`node:${'path'}`);\n",
    "const r = require; r('node:path');\n",
    "const load = module.require; load('node:path');\n",
    "void globalThis['require'];\n",
    "const target = 'node:path'; require/*c*/(target);\n",
    "const part = 'path'; require('node:'.concat(part));\n",
    "const target = 'node:path'; require.resolve(target);\n",
    "process.getBuiltinModule('node:fs');\n",
  ]) {
    write('api/test/werewolf.test.js', snippet);
    const computed = cli();
    assert.equal(computed.status, 0, `${snippet}\n${computed.output}`);
    assert.match(computed.output, /API fallback: unresolved API loaders/, snippet);
    assert.match(computed.output, /UNRELATED_API_RAN/, snippet);
  }
  git('restore', '--worktree', 'api/test/werewolf.test.js');
  git('mv', 'api/test/werewolf.test.js', 'api/test/moved.test.js');
  const rename = cli();
  assert.equal(rename.status, 0, rename.output);
  assert.match(rename.output, /UNRELATED_API_RAN/);
});

test('API receipt skips a real clean repeat and rejects invalid or ineligible evidence', async (t) => {
  const { cwd, location, write, git, commit, cli, concurrentCli } = apiFixture(t);
  const quotes = 'api/test/work-order-quotes.test.js';
  const quoteFixture = 'api/test/fixtures/work-order-quotes.json';
  const input = 'api/src/lib/quote-fixture.js';
  const inputCode = "module.exports = 'a bounded quote';\n";
  const quoteCode = `require('node:test')('quote fixture actually executed', () => {
    require('node:assert/strict').equal(require('../src/lib/quote-fixture'), 'a bounded quote');
    require('node:assert/strict').ok(require('./fixtures/work-order-quotes.json').attachment);
    if (process.env.MUTATE_FIXTURE) {
      const fs = require('node:fs');
      const file = require.resolve('../src/lib/quote-fixture');
      const bytes = fs.readFileSync(file);
      fs.appendFileSync(file, '// Concurrent edit');
      fs.writeFileSync(file, bytes);
    }
  });\n`;
  const audited = [quotes, input].map((file, index) =>
    [file, createHash('sha256').update([quoteCode, inputCode][index]).digest('hex')]);
  write('package.json', '{}\n');
  write('api/package.json', '{}\n');
  write(input, inputCode);
  write('scripts/lib/local-ci-api-audit.mjs', `export const receiptTest = 'work-order-quotes.test.js';
    export const quoteFixture = '${quoteFixture}';
    export const audited = new Map(${JSON.stringify(audited)});\n`);
  write(quotes, quoteCode);
  write(quoteFixture, '{"attachment":"previous.txt"}\n');
  commit();
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  write(quoteFixture, '{"attachment":"next.txt"}\n');
  commit();
  const expectRun = (result) => {
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /API test files: ran=1 reused=0/);
  };
  const expectHit = (result) => {
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /API test files: ran=0 reused=1/);
    assert.doesNotMatch(result.output, /quote fixture actually executed/);
  };
  expectRun(cli());
  expectHit(cli());
  const exportFailure = cli([], { HUB_EXPORT_EXTRA_FORBIDDEN_TERMS: '["next.txt"]' });
  assert.equal(exportFailure.status, 1, exportFailure.output);
  assert.match(exportFailure.output, /API export guard failed:.*instance-term/);
  assert.doesNotMatch(exportFailure.output, /reused=1|CHECKS PASSED/);
  expectHit(cli([], { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false' }));
  assert.doesNotMatch(cli(['--dry-run']).output, /API test files:|CHECKS PASSED/);
  assert.doesNotMatch(cli(['--files', quotes]).output, /reused=1/);
  assert.doesNotMatch(cli([], { CI: 'true' }).output, /reused=1/);
  expectHit(cli());
  expectRun(cli(['--no-reuse']));
  const simultaneous = await Promise.all([concurrentCli(), concurrentCli()]);
  simultaneous.sort((a, b) => Number(a.output.includes('reused=1')) - Number(b.output.includes('reused=1')));
  expectRun(simultaneous[0]);
  expectHit(simultaneous[1]);
  const receipt = path.join(cwd, '.git', 'wah-api-fast', 'receipt');
  const peer = path.join(location, 'peer');
  git('worktree', 'add', '--quiet', '--detach', peer);
  const peerCache = path.join(git('-C', peer, 'rev-parse', '--absolute-git-dir'), 'wah-api-fast');
  mkdirSync(peerCache, { mode: 0o700 });
  copyFileSync(receipt, path.join(peerCache, 'receipt'));
  expectRun(cli([], {}, peer));
  git('worktree', 'remove', peer);

  const [, key] = readFileSync(receipt, 'utf8').split(' ');
  const expired = String(Date.now() - 31 * 60 * 1000);
  const integrity = createHash('sha256').update(JSON.stringify([expired, key])).digest('hex');
  writeFileSync(receipt, `${expired} ${key} ${integrity}`);
  expectRun(cli());
  writeFileSync(receipt, 'invalid receipt');
  expectRun(cli());
  expectRun(cli([], { TZ: 'UTC' }));
  expectHit(cli([], { TZ: 'UTC' }));

  const unstable = cli([], { TZ: 'Etc/GMT+1', MUTATE_FIXTURE: '1' });
  assert.notEqual(unstable.status, 0, unstable.output);
  assert.match(unstable.output, /API inputs changed during execution/);
  assert.doesNotMatch(unstable.output, /reused=1|CHECKS PASSED/);
  const forcedUnstable = cli(['--no-reuse'], { MUTATE_FIXTURE: '1' });
  assert.notEqual(forcedUnstable.status, 0, forcedUnstable.output);
  assert.match(forcedUnstable.output, /API inputs changed during execution/);
  expectRun(cli([], { TZ: 'Etc/GMT+1' }));

  write(quotes, "require('node:assert/strict').fail('failed receipt candidate');\n");
  for (let attempt = 0; attempt < 2; attempt++) {
    const failed = cli();
    assert.notEqual(failed.status, 0, failed.output);
    assert.match(failed.output, /failed receipt candidate/);
    assert.doesNotMatch(failed.output, /reused=1|CHECKS PASSED/);
    if (attempt === 0) commit();
  }
});
