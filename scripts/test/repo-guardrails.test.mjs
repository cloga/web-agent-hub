import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { before, test as nodeTest } from 'node:test';
import * as hotspotSize from '../lib/hotspot-size.mjs';
import {
  PUBLIC_ROOT_COMMIT,
  collectRuntimeModules,
  readReleaseIncludeFiles,
  verifyAdapterVersions,
  verifyAdapterVersionBumps,
  verifyCacheBusting,
  verifyHumanApprovalPolicy,
  verifyPublicRootCommit,
  verifyReleaseBuild,
  verifyReleaseIncludes,
  verifyRepoGuardrails,
} from '../verify-repo-guardrails.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKER = 'adapters/copilot-worker/src/index.mjs';
const SUPERVISOR = 'adapters/copilot-worker/src/supervisor.mjs';
const BUILDER = 'adapters/copilot-worker/scripts/build-release.mjs';
const BRIDGE = 'adapters/shared/bridge.mjs';
const HOSTS = 'api/src/functions/hosts.js';

let fixtureHome;
let supportsRefFormat;
before((t) => {
  const initHelp = spawnSync('git', ['init', '-h'], { encoding: 'utf8' });
  if (initHelp.error) throw initHelp.error;
  supportsRefFormat = `${initHelp.stdout}\n${initHelp.stderr}`.includes('--ref-format');
  fixtureHome = fixture(t);
  fs.writeFileSync(path.join(fixtureHome, '.gitconfig'), `
[user]
  name = Guardrail Test
  email = test@example.invalid
[commit]
  gpgsign = false
[core]
  autocrlf = false
`);
});

function test(name, fn) {
  return nodeTest(name, async (t) => {
    // Isolate fixture Git commands, including subprocesses started by the guardrails.
    const inherited = Object.entries(process.env).filter(([key]) => /^(?:GIT_|HOME$|XDG_CONFIG_HOME$)/i.test(key));
    for (const [key] of inherited) delete process.env[key];
    process.env.HOME = fixtureHome;
    process.env.XDG_CONFIG_HOME = fixtureHome;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    try {
      await fn(t);
    } finally {
      delete process.env.GIT_CONFIG_NOSYSTEM;
      delete process.env.HOME;
      delete process.env.XDG_CONFIG_HOME;
      for (const [key, value] of inherited) process.env[key] = value;
    }
  });
}

test('approval guardrail checks the canonical protected paths and rejects invalid policy files', (t) => {
  const root = fixture(t);
  const file = 'config/human-approval-paths.json';
  const policy = JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
  assert.throws(() => verifyHumanApprovalPolicy(root), /human-approval-paths/);
  write(root, file, '{');
  assert.throws(() => verifyHumanApprovalPolicy(root), /human-approval-paths/);
  write(root, file, JSON.stringify(policy));
  assert.throws(() => verifyHumanApprovalPolicy(root), /missing/i);
  for (const name of policy.groups.approval_policy_self.exact_paths.filter((name) => name !== file)) write(root, name, '');
  assert.equal(verifyHumanApprovalPolicy(root).policy, 'opt-in');
  policy.groups.approval_policy_self.exact_paths.pop();
  write(root, file, JSON.stringify(policy));
  assert.throws(() => verifyHumanApprovalPolicy(root), /self.protect/i);
  policy.policy = 'opt-out';
  write(root, file, JSON.stringify(policy));
  assert.throws(() => verifyHumanApprovalPolicy(root), /opt-in/i);
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-guardrails-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, file, source) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, source);
}

function writeVersions(root, { worker = '1.2.3', bridge = '4.5.6', recommendedWorker = worker, recommendedDsh = bridge } = {}) {
  write(root, 'adapters/copilot-worker/package.json', '{"version":"1.2.3"}');
  write(root, 'adapters/dsh-plugin/package.json', '{"version":"4.5.6"}');
  write(root, WORKER, `function readWorkerPackageVersion() {\n  return '${worker}';\n}\n`);
  write(root, BRIDGE, `class Bridge { constructor({ version = '${bridge}' } = {}) {} }\n`);
  write(root, HOSTS, `const RECOMMENDED_ADAPTER_VERSIONS = Object.freeze({ dsh: '${recommendedDsh}', 'copilot-cli': '${recommendedWorker}' });\n`);
}

function html({ css = '1', queue = '1', azure = '1', github = '1', inbox = '1', markdown = '1', app = '1', qr = '1' } = {}) {
  return `<link href="/styles.css?v=${css}"><script src="/queue-manager.js?v=${queue}"></script><script src="/azure-auth.js?v=${azure}"></script><script src="/github-auth.js?v=${github}"></script><script src="/decision-inbox.js?v=${inbox}"></script><script src="/markdown-table.js?v=${markdown}"></script><script src="/app.js?v=${app}"></script><script src="/qr.js?v=${qr}"></script>`;
}

const assets = ['styles.css', 'queue-manager.js', 'azure-auth.js', 'github-auth.js', 'decision-inbox.js', 'markdown-table.js', 'app.js', 'qr.js'];

test('release dependency scan follows both entry points, multiline re-exports, side effects, shared modules and cycles without executing code', (t) => {
  const root = fixture(t);
  write(root, WORKER, `
    import { bridge } from '../../shared/bridge.mjs';
    import './side-effect.mjs';
    export {
      value
    } from './exported.mjs';
    export * as shared from '../../shared/deep.mjs';
    // import './not-a-dependency.mjs';
    const example = "import './also-not-a-dependency.mjs'";
    throw new Error('Adapters must not execute during scanning');
  `);
  write(root, SUPERVISOR, "import './supervisor-only.mjs';");
  write(root, BRIDGE, "export { bridge } from './deep.mjs';");
  write(root, 'adapters/shared/deep.mjs', "import './bridge.mjs'; export const bridge = 1;");
  for (const name of ['side-effect', 'exported', 'supervisor-only']) {
    write(root, `adapters/copilot-worker/src/${name}.mjs`, 'export const value = 1;');
  }
  assert.deepEqual(collectRuntimeModules(root), [
    WORKER, 'adapters/copilot-worker/src/side-effect.mjs', SUPERVISOR,
    'adapters/copilot-worker/src/supervisor-only.mjs', 'adapters/copilot-worker/src/exported.mjs',
    BRIDGE, 'adapters/shared/deep.mjs',
  ].sort());
});

test('release dependency gate lists every missing INCLUDE_FILES entry, including supervisor and recursive shared imports', (t) => {
  const root = fixture(t);
  write(root, WORKER, "import '../../shared/bridge.mjs';");
  write(root, SUPERVISOR, "import './supervisor-only.mjs';");
  write(root, 'adapters/copilot-worker/src/supervisor-only.mjs', '');
  write(root, BRIDGE, "export * from './deep.mjs';");
  write(root, 'adapters/shared/deep.mjs', '');
  write(root, BUILDER, `const INCLUDE_FILES = ['${WORKER}', '${SUPERVISOR}', '${BRIDGE}'];`);
  assert.throws(() => verifyReleaseIncludes(root), (error) => {
    assert.match(error.message, /runtime files missing from INCLUDE_FILES/);
    assert.ok(error.message.includes('adapters/shared/deep.mjs'));
    assert.ok(error.message.includes('adapters/copilot-worker/src/supervisor-only.mjs'));
    return true;
  });
});

test('release include parser rejects computed lists instead of silently omitting dependencies', (t) => {
  const root = fixture(t);
  write(root, BUILDER, `const INCLUDE_FILES = ['${WORKER}', ...otherFiles];`);
  assert.throws(() => readReleaseIncludeFiles(root), /literal relative file paths/);
});

test('adapter version gate accepts matching versions and reports all mismatched files and values', (t) => {
  const root = fixture(t);
  writeVersions(root);
  assert.deepEqual(verifyAdapterVersions(root), { 'copilot-cli': '1.2.3', dsh: '4.5.6' });
  writeVersions(root, { worker: '1.2.4', recommendedDsh: '4.5.7' });
  assert.throws(() => verifyAdapterVersions(root), (error) => {
    for (const evidence of [WORKER, BRIDGE, HOSTS, 'adapters/copilot-worker/package.json', 'adapters/dsh-plugin/package.json', '1.2.3', '1.2.4', '4.5.6', '4.5.7']) {
      assert.ok(error.message.includes(evidence), evidence);
    }
    return true;
  });
});

test('adapter version gate fails closed when a runtime fallback is no longer readable', (t) => {
  const root = fixture(t);
  writeVersions(root);
  write(root, WORKER, 'function readWorkerPackageVersion() { return computedVersion; }\n');
  assert.throws(() => verifyAdapterVersions(root), /index\.mjs fallback: cannot read version literal/);
});

for (const fail of [false, true]) {
  test(`temporary release directory is removed after ${fail ? 'failed' : 'successful'} packaging`, async (t) => {
    const root = fixture(t);
    write(root, BUILDER, `
      import fs from 'node:fs';
      import path from 'node:path';
      export let observedOutDir;
      export function buildCopilotWorkerRelease({ outDir }) {
        observedOutDir = outDir;
        fs.writeFileSync(path.join(outDir, 'bundle.bin'), 'bundle');
        ${fail ? "throw new Error('fixture packaging failure');" : `
          fs.writeFileSync(path.join(outDir, 'manifest.json'), '{}');
          return { sizeBytes: 6 };
        `}
      }
    `);
    if (fail) await assert.rejects(verifyReleaseBuild(root), /fixture packaging failure/);
    else assert.equal((await verifyReleaseBuild(root)).sizeBytes, 6);
    const { observedOutDir } = await import(pathToFileURL(path.join(root, BUILDER)));
    assert.ok(observedOutDir);
    assert.equal(fs.existsSync(observedOutDir), false);
  });
}

test('cache gate validates tracked asset URLs even without Git metadata', (t) => {
  const root = fixture(t);
  write(root, 'web/index.html', html());
  assert.equal(verifyCacheBusting({ repoRoot: root, baseRef: '' }).mode, 'static');
  for (const asset of assets) {
    write(root, 'web/index.html', html().replace(`${asset}?v=1`, asset));
    assert.throws(() => verifyCacheBusting({ repoRoot: root, baseRef: '' }), /valid cache-busting/);
  }
  write(root, 'web/index.html', html({ qr: '' }));
  assert.throws(() => verifyCacheBusting({ repoRoot: root, baseRef: '' }), /qr\.js/);
});

test('cache gate compares per-asset versions across unstaged, staged and committed changes, with explicit and automatic baselines', (t) => {
  const root = fixture(t);
  const git = (...args) => runGit(root, ...args);
  git('init', '--quiet');
  write(root, 'web/index.html', html());
  for (const asset of assets) write(root, `web/${asset}`, 'original');
  git('add', '.');
  git('commit', '--quiet', '-m', 'baseline');
  const baseRef = git('rev-parse', 'HEAD');
  for (const length of [40, 64]) {
    assert.equal(verifyCacheBusting({ repoRoot: root, baseRef: '0'.repeat(length) }).reason, 'no comparable base commit');
  }
  git('update-ref', 'refs/remotes/origin/main', baseRef);
  const check = (options = {}) => verifyCacheBusting({ repoRoot: root, baseRef, ...options });
  assert.deepEqual(check().checkedAssets, []);

  for (const asset of assets) write(root, `web/${asset}`, 'changed');
  assert.throws(() => check(), (error) => {
    for (const asset of assets) assert.ok(error.message.includes(`web/${asset}`));
    return true;
  });
  write(root, 'web/index.html', `${html()}\n<!-- unrelated HTML edit -->`);
  assert.throws(() => check(), /update each changed asset/);
  write(root, 'web/index.html', html({ css: '2', app: '2' }));
  assert.throws(() => check(), /web\/qr\.js/);
  write(root, 'web/index.html', html({ css: '2', app: '2', qr: '2' }));
  assert.throws(() => check(), /web\/queue-manager\.js/);
  write(root, 'web/index.html', html({ css: '2', queue: '2', app: '2', qr: '2' }));
  assert.throws(() => check(), /web\/azure-auth\.js/);
  write(root, 'web/index.html', html({ css: '2', queue: '2', azure: '2', app: '2', qr: '2' }));
  assert.throws(() => check(), /web\/decision-inbox\.js/);
  write(root, 'web/index.html', html({ css: '2', queue: '2', azure: '2', inbox: '2', app: '2', qr: '2' }));
  assert.throws(() => check(), /web\/github-auth\.js/);
  write(root, 'web/index.html', html({ css: '2', queue: '2', azure: '2', github: '2', inbox: '2', markdown: '2', app: '2', qr: '2' }));
  assert.equal(check().checkedAssets.length, assets.length);
  git('add', '.');
  assert.equal(check().checkedAssets.length, assets.length);
  git('commit', '--quiet', '-m', 'update assets');
  assert.equal(check().checkedAssets.length, assets.length);
  assert.equal(check({ baseRef: '' }).baseRef, baseRef);
  assert.equal(check({ baseRef: '0'.repeat(40) }).baseRef, baseRef);
  assert.throws(() => check({ baseRef: 'not-a-commit' }), /baseline is not a commit/);
  assert.equal(check({ git: path.join(root, 'nonexistent-git') }).reason, 'Git executable unavailable');
  git('update-ref', '-d', 'refs/remotes/origin/main');
  assert.equal(check({ baseRef: '' }).baseRef, baseRef);
});

test('cache gate degrades to static validation when a repository has no comparable commits', (t) => {
  const root = fixture(t);
  runGit(root, 'init', '--quiet');
  write(root, 'web/index.html', html());
  assert.equal(verifyCacheBusting({ repoRoot: root, baseRef: '' }).reason, 'no comparable HEAD commit');
});

function runGit(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).replace(/\r?\n$/, '');
}

function commit(root, message) {
  runGit(root, 'commit', '--quiet', '--allow-empty', '-m', message);
  return runGit(root, 'rev-parse', 'HEAD');
}

function historyFixture(t, { root = fixture(t), refFormat = 'files' } = {}) {
  runGit(root, 'init', '--quiet', ...(supportsRefFormat ? [`--ref-format=${refFormat}`] : []));
  runGit(root, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const expectedRoot = commit(root, 'public root');
  commit(root, 'public tip');
  return { repoRoot: root, expectedRoot };
}

test('public root gate verifies the only root, not the current tip', (t) => {
  const options = historyFixture(t);
  const verified = {
    mode: 'verified', expectedRoot: options.expectedRoot, roots: [options.expectedRoot],
  };
  assert.deepEqual(verifyPublicRootCommit(options), verified);
  assert.deepEqual(verifyPublicRootCommit({ ...options, expectedRoot: options.expectedRoot.toUpperCase() }), verified);
});

test('public root gate resolves Git metadata without the Git 2.31 path-format option', (t) => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'verify-repo-guardrails.mjs'), 'utf8');
  assert.doesNotMatch(source, /--path-format\b/);
  const options = historyFixture(t);
  const { repoRoot } = options;
  assert.equal(runGit(repoRoot, 'rev-parse', '--git-dir'), '.git');
  assert.equal(runGit(repoRoot, 'rev-parse', '--git-common-dir'), '.git');
  assert.equal(verifyPublicRootCommit(options).mode, 'verified');
  write(repoRoot, '.git/info/grafts', '');
  assert.throws(() => verifyPublicRootCommit(options), /Public root.*grafts/i);
});

test('public root gate preserves trailing Unicode whitespace in a valid branch name', (t) => {
  const options = historyFixture(t);
  runGit(options.repoRoot, 'switch', '--quiet', '-c', 'trailing-nbsp\u00a0');
  assert.deepEqual(verifyPublicRootCommit(options), {
    mode: 'verified', expectedRoot: options.expectedRoot, roots: [options.expectedRoot],
  });
});

test('public root gate preserves trailing Unicode whitespace in the checkout path', (t) => {
  const root = path.join(fixture(t), 'trailing-nbsp\u00a0');
  fs.mkdirSync(root);
  const options = historyFixture(t, { root });
  assert.equal(verifyPublicRootCommit(options).mode, 'verified');
});

test('public root gate verifies reftable branch and detached HEAD, and rejects non-branch first hops', (t) => {
  if (!supportsRefFormat) return t.skip('Installed Git does not support reftable');
  const options = historyFixture(t, { refFormat: 'reftable' });
  const git = (...args) => runGit(options.repoRoot, ...args);
  git('switch', '--quiet', '-c', 'trailing-nbsp\u00a0');
  assert.deepEqual(verifyPublicRootCommit(options), {
    mode: 'verified', expectedRoot: options.expectedRoot, roots: [options.expectedRoot],
  });
  git('switch', '--quiet', '--detach', 'HEAD');
  assert.equal(verifyPublicRootCommit(options).mode, 'verified');
  git('symbolic-ref', 'refs/tags/alias', 'refs/heads/main');
  git('symbolic-ref', 'refs/heads/alias', 'refs/tags/alias');
  for (const ref of ['refs/tags/alias', 'refs/heads/alias', 'refs/tags/missing']) {
    git('symbolic-ref', 'HEAD', ref);
    assert.throws(() => verifyPublicRootCommit(options), /public root.*HEAD.*unreadable/i);
  }
});

test('public root gate rejects a reftable HEAD with a missing commit object', (t) => {
  if (!supportsRefFormat) return t.skip('Installed Git does not support reftable');
  const options = historyFixture(t, { refFormat: 'reftable' });
  const { repoRoot } = options;
  const tip = runGit(repoRoot, 'rev-parse', 'HEAD');
  const object = path.join(repoRoot, '.git', 'objects', tip.slice(0, 2), tip.slice(2));
  fs.renameSync(object, path.join(repoRoot, 'missing-commit'));
  assert.throws(() => verifyPublicRootCommit(options), /public root.*HEAD.*unreadable/i);
});

test('public root gate rejects a missing HEAD branch when the repository has commits', (t) => {
  const options = historyFixture(t);
  runGit(options.repoRoot, 'symbolic-ref', 'HEAD', 'refs/heads/missing');
  runGit(options.repoRoot, 'update-ref', '-d', 'refs/heads/main');
  assert.throws(() => verifyPublicRootCommit(options), /public root.*HEAD.*unreadable/i);
});

test('public root gate reads the HEAD of a linked worktree through its gitfile', (t) => {
  const { repoRoot, expectedRoot } = historyFixture(t);
  const worktree = fixture(t);
  runGit(repoRoot, 'worktree', 'add', '--quiet', '--detach', worktree, 'HEAD');
  assert.equal(verifyPublicRootCommit({ repoRoot: worktree, expectedRoot }).mode, 'verified');
  runGit(worktree, 'switch', '--quiet', '--orphan', 'worktree-root');
  const actualRoot = commit(worktree, 'worktree root');
  assert.throws(() => verifyPublicRootCommit({ repoRoot: worktree, expectedRoot }), /Public root mismatch/);
  assert.deepEqual(verifyPublicRootCommit({ repoRoot: worktree, expectedRoot: actualRoot }), {
    mode: 'verified', expectedRoot: actualRoot, roots: [actualRoot],
  });
});

test('public root gate rejects a different root and reports both commits', async (t) => {
  const { repoRoot, expectedRoot: actualRoot } = historyFixture(t);
  const expectedRoot = runGit(repoRoot, 'rev-parse', 'HEAD');
  const mismatch = {
    message: new RegExp(`expected.*${expectedRoot}.*found.*${actualRoot}`),
  };
  assert.throws(() => verifyPublicRootCommit({ repoRoot, expectedRoot }), mismatch);
  await assert.rejects(verifyRepoGuardrails({ repoRoot, expectedRoot }), mismatch);
});

test('public root gate rejects unrelated orphan history merged into HEAD', (t) => {
  const options = historyFixture(t);
  const { repoRoot, expectedRoot } = options;
  runGit(repoRoot, 'switch', '--quiet', '--orphan', 'unrelated');
  const unrelatedRoot = commit(repoRoot, 'unrelated root');
  runGit(repoRoot, 'switch', '--quiet', 'main');
  runGit(repoRoot, 'merge', '--quiet', '--allow-unrelated-histories', '-m', 'merge unrelated history', 'unrelated');
  assert.throws(() => verifyPublicRootCommit(options), (error) => {
    assert.match(error.message, new RegExp(`expected.*${expectedRoot}.*found`));
    const detected = error.message.split('found')[1];
    assert.ok(detected.includes(expectedRoot) && detected.includes(unrelatedRoot));
    return true;
  });
});

test('public root gate rejects grafts that rewrite the commit graph', (t) => {
  const { repoRoot } = historyFixture(t);
  const tip = runGit(repoRoot, 'rev-parse', 'HEAD');
  write(repoRoot, '.git/info/grafts', `${tip}\n`);
  assert.throws(() => verifyPublicRootCommit({ repoRoot, expectedRoot: tip }), /Public root.*grafts/i);
});

test('public root gate explicitly skips a depth-one clone', (t) => {
  const { repoRoot, expectedRoot } = historyFixture(t);
  const shallow = fixture(t);
  runGit(shallow, 'clone', '--quiet', '--depth=1', pathToFileURL(repoRoot).href, '.');
  assert.deepEqual(verifyPublicRootCommit({ repoRoot: shallow, expectedRoot }), {
    mode: 'shallow', reason: 'shallow repository cannot verify full root history', roots: [],
  });
  write(shallow, '.git/info/grafts', `${runGit(shallow, 'rev-parse', 'HEAD')}\n`);
  assert.throws(() => verifyPublicRootCommit({ repoRoot: shallow, expectedRoot }), /Public root.*grafts/i);
});

test('public root gate rejects grafts in either Git directory of a linked worktree', (t) => {
  const { repoRoot, expectedRoot } = historyFixture(t);
  const worktree = fixture(t);
  runGit(repoRoot, 'worktree', 'add', '--quiet', '--detach', worktree, 'HEAD');
  const gitDir = runGit(worktree, 'rev-parse', '--absolute-git-dir');
  const gitCommonDir = path.resolve(worktree, runGit(worktree, 'rev-parse', '--git-common-dir'));
  for (const dir of [gitDir, gitCommonDir]) {
    write(dir, 'info/grafts', `${runGit(worktree, 'rev-parse', 'HEAD')}\n`);
    assert.throws(() => verifyPublicRootCommit({ repoRoot: worktree, expectedRoot }), /Public root.*grafts/i);
    fs.unlinkSync(path.join(dir, 'info/grafts'));
  }
});

test('public root gate degrades to static without Git metadata, Git, or a HEAD commit', (t) => {
  const repoRoot = fixture(t);
  const check = (options = {}) => verifyPublicRootCommit({ repoRoot, ...options });
  assert.deepEqual(check(), { mode: 'static', reason: 'no Git metadata', roots: [] });
  runGit(repoRoot, 'init', '--quiet');
  assert.deepEqual(check({ git: path.join(repoRoot, 'nonexistent-git') }), {
    mode: 'static', reason: 'Git executable unavailable', roots: [],
  });
  assert.deepEqual(check(), { mode: 'static', reason: 'no comparable HEAD commit', roots: [] });
});

test('public root gate does not treat a dangling packed HEAD branch as an empty repository', (t) => {
  const repoRoot = fixture(t);
  runGit(repoRoot, 'init', '--quiet');
  const ref = runGit(repoRoot, 'symbolic-ref', 'HEAD');
  write(repoRoot, '.git/packed-refs', `${'a'.repeat(40)} ${ref}\n`);
  assert.throws(() => verifyPublicRootCommit({ repoRoot }), /public root.*HEAD.*unreadable/i);
});

test('public root gate rejects invalid expected SHAs and broken Git metadata', (t) => {
  const repoRoot = fixture(t);
  for (const expectedRoot of [null, 'a'.repeat(39), 'a'.repeat(65), 'z'.repeat(40)]) {
    assert.throws(() => verifyPublicRootCommit({ repoRoot, expectedRoot }), /expectedRoot.*hexadecimal/);
  }
  write(repoRoot, '.git', 'gitdir: nonexistent\n');
  assert.throws(() => verifyPublicRootCommit({ repoRoot }), /--is-shallow-repository.*failed/);
});

test('public root gate rejects empty nested Git metadata instead of using the enclosing repository', (t) => {
  const { repoRoot, expectedRoot } = historyFixture(t);
  const nested = path.join(repoRoot, 'nested');
  fs.mkdirSync(path.join(nested, '.git'), { recursive: true });
  assert.throws(() => verifyPublicRootCommit({ repoRoot: nested, expectedRoot }), /--is-shallow-repository.*failed/);
});

test('public root gate ignores inherited Git metadata locations', (t) => {
  const { repoRoot, expectedRoot } = historyFixture(t);
  const other = fixture(t);
  runGit(other, 'init', '--quiet');
  commit(other, 'different repository root');
  const moduleUrl = new URL('../verify-repo-guardrails.mjs', import.meta.url).href;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { verifyPublicRootCommit } from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify(verifyPublicRootCommit(${JSON.stringify({ repoRoot, expectedRoot })})));
  `], { encoding: 'utf8', env: { ...process.env, GIT_COMMON_DIR: path.join(other, '.git') } });
  assert.deepEqual(JSON.parse(output), { mode: 'verified', expectedRoot, roots: [expectedRoot] });
});

test('public root gate rejects a HEAD ref whose commit object is missing', (t) => {
  const options = historyFixture(t);
  const { repoRoot } = options;
  const tip = runGit(repoRoot, 'rev-parse', 'HEAD');
  const looseObject = path.join(repoRoot, '.git', 'objects', tip.slice(0, 2), tip.slice(2));
  fs.renameSync(looseObject, path.join(repoRoot, 'missing-commit'));
  assert.throws(() => verifyPublicRootCommit(options), /public root.*HEAD.*unreadable/i);
});

test('public root gate does not mistake a malformed branch ref for unborn HEAD', (t) => {
  const options = historyFixture(t);
  const ref = runGit(options.repoRoot, 'symbolic-ref', 'HEAD');
  const refFile = runGit(options.repoRoot, 'rev-parse', '--git-path', ref);
  write(options.repoRoot, refFile, 'not a commit ID\n');
  assert.throws(() => verifyPublicRootCommit(options), /public root.*HEAD.*unreadable/i);
});

test('public root gate accepts a packed branch but rejects a loose override with trailing junk', (t) => {
  const options = historyFixture(t);
  const { repoRoot } = options;
  const tip = runGit(repoRoot, 'rev-parse', 'HEAD');
  runGit(repoRoot, 'pack-refs', '--all');
  assert.equal(verifyPublicRootCommit(options).mode, 'verified');
  write(repoRoot, '.git/refs/heads/main', `${tip} trailing-junk\n`);
  assert.throws(() => verifyPublicRootCommit(options), /public root.*HEAD.*unreadable/i);
});

test('public root gate rejects symbolic HEAD pointing to a tag, whether present or absent', (t) => {
  const options = historyFixture(t);
  write(options.repoRoot, '.git/HEAD', 'ref: refs/tags/missing\n');
  assert.throws(() => verifyPublicRootCommit(options), /public root.*HEAD.*unreadable/i);
  write(options.repoRoot, '.git/refs/tags/missing', `${options.expectedRoot}\n`);
  assert.throws(() => verifyPublicRootCommit(options), /public root.*HEAD.*unreadable/i);
});

test('public root gate rejects HEAD chains that resolve through a tag to a branch', (t) => {
  const options = historyFixture(t);
  const { repoRoot } = options;
  write(repoRoot, '.git/refs/tags/alias', 'ref: refs/heads/main\n');
  write(repoRoot, '.git/refs/heads/alias', 'ref: refs/tags/alias\n');
  for (const ref of ['refs/tags/alias', 'refs/heads/alias']) {
    write(repoRoot, '.git/HEAD', `ref: ${ref}\n`);
    assert.equal(runGit(repoRoot, 'symbolic-ref', 'HEAD'), 'refs/heads/main');
    assert.throws(() => verifyPublicRootCommit(options), /public root.*HEAD.*unreadable/i);
  }
});

test('public root gate rejects detached or branch HEAD at a tag object rather than a commit', (t) => {
  const options = historyFixture(t);
  const { repoRoot } = options;
  runGit(repoRoot, 'tag', '--annotate', '--no-sign', '-m', 'annotated tag', 'tag-object');
  const tag = runGit(repoRoot, 'rev-parse', 'refs/tags/tag-object');
  write(repoRoot, '.git/refs/heads/main', `${tag}\n`);
  assert.throws(() => verifyPublicRootCommit(options), /public root.*HEAD.*unreadable/i);
  write(repoRoot, '.git/HEAD', `${tag}\n`);
  assert.throws(() => verifyPublicRootCommit(options), /public root.*HEAD.*unreadable/i);
});

test('public root gate rejects filesystem HEAD symlinks to tag refs', (t) => {
  const options = historyFixture(t);
  const gitDir = path.join(options.repoRoot, '.git');
  const head = path.join(gitDir, 'HEAD');
  write(gitDir, 'refs/tags/lightweight', `${options.expectedRoot}\n`);
  try {
    fs.symlinkSync('refs/tags/lightweight', path.join(gitDir, 'head-link'), 'file');
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    t.skip('Windows host does not grant symlink creation');
    return;
  }
  fs.renameSync(path.join(gitDir, 'head-link'), head);
  assert.throws(() => verifyPublicRootCommit(options), /Public root HEAD commit is unreadable: HEAD must be a regular file/);
});

test('public root gate does not trust a commit graph whose root object is missing', (t) => {
  const options = historyFixture(t);
  const { repoRoot, expectedRoot } = options;
  runGit(repoRoot, 'commit-graph', 'write', '--reachable');
  const looseObject = path.join(repoRoot, '.git', 'objects', expectedRoot.slice(0, 2), expectedRoot.slice(2));
  fs.renameSync(looseObject, path.join(repoRoot, 'missing-root'));
  assert.throws(() => verifyPublicRootCommit(options), /Public root git rev-list failed/);
});

test('all six hotspot ceilings follow the base tree and reject growth after it shrinks', (t) => {
  const { repoRoot } = historyFixture(t);
  const { HOTSPOT_FILES: files, verifyHotspotSize } = hotspotSize;
  assert.equal(files.length, 6);
  for (const file of files) write(repoRoot, file, 'alpha\nbeta\ngamma\n');
  runGit(repoRoot, 'add', '.');
  runGit(repoRoot, 'commit', '-m', 'Initial hotspot sizes');
  const base = runGit(repoRoot, 'rev-parse', 'HEAD');
  for (const file of files) write(repoRoot, file, 'alpha\r\nbeta\r\ngamma\r\n');
  assert.equal(verifyHotspotSize({ repoRoot, base }).length, 6);

  for (const file of files) write(repoRoot, file, 'alpha\nbeta\ngamma\ndelta\n');
  assert.throws(() => verifyHotspotSize({ repoRoot, base }), (error) =>
    files.every((file) => error.message.includes(`${file}: 3 -> 4 lines`)));
  for (const file of files) write(repoRoot, file, 'alpha\nbeta\ngamma\n');
  write(repoRoot, files[0], 'alpha\nbeta\ngamma-expanded\n');
  assert.throws(() => verifyHotspotSize({ repoRoot, base }), /17 -> 26 bytes/);
  write(repoRoot, files[0], 'a\nb\nc\nd\n');
  assert.throws(() => verifyHotspotSize({ repoRoot, base }), /3 -> 4 lines/);

  for (const file of files) write(repoRoot, file, 'alpha\nbeta\n');
  assert.ok(verifyHotspotSize({ repoRoot, base }).every(({ lines, bytes }) => lines === 2 && bytes === 11));
  runGit(repoRoot, 'add', '.');
  runGit(repoRoot, 'commit', '-m', 'Reduced hotspot sizes');
  const reduced = runGit(repoRoot, 'rev-parse', 'HEAD');
  for (const file of files) write(repoRoot, file, 'alpha\nbeta\ngamma\n');
  assert.throws(() => verifyHotspotSize({ repoRoot, base: reduced }), (error) =>
    files.every((file) => error.message.includes(`${file}: 2 -> 3 lines`)));
  fs.unlinkSync(path.join(repoRoot, files[0]));
  assert.throws(() => verifyHotspotSize({ repoRoot, base: reduced }), /web\/app\.js/);
});

nodeTest('normal repository passes dependency, version, actual release build, cache and public root checks', async () => {
  const output = [];
  const result = await verifyRepoGuardrails({ repoRoot: ROOT, log: (line) => output.push(line) });
  assert.ok(result.runtimeFiles.includes(WORKER));
  assert.ok(result.runtimeFiles.includes(SUPERVISOR));
  assert.ok(result.runtimeFiles.includes(BRIDGE));
  assert.ok(result.release.sizeBytes > 0);
  assert.equal(result.release.version, result.versions['copilot-cli']);
  const root = verifyPublicRootCommit();
  assert.deepEqual(result.publicRoot, root);
  if (result.cache.mode === 'diff') {
    assert.equal(result.hotspots.length, 6);
  } else {
    assert.deepEqual(result.hotspots, []);
    assert.ok(output.some((line) => line.includes('Hotspot size check skipped (source archive has no Git metadata).')));
  }
  assert.equal(output.length, 8);
  assert.ok(output.some((line) => line.startsWith('[verify-repo-guardrails] OK: public root commit ')
    && line.includes(root.mode === 'verified' ? PUBLIC_ROOT_COMMIT : root.reason)));
  assert.ok(output.some((line) => line.startsWith('[verify-repo-guardrails] OK: adapter version bumps verified against ')));
});

function adapterBumpFixture(t, { workerVersion = '1.2.3', dshVersion = '4.5.6' } = {}) {
  const root = fixture(t);
  const git = (...args) => runGit(root, ...args);
  git('init', '--quiet');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  write(root, 'adapters/copilot-worker/package.json', JSON.stringify({ name: 'copilot-worker', version: workerVersion }, null, 2));
  write(root, 'adapters/dsh-plugin/package.json', JSON.stringify({ name: 'dsh-plugin', version: dshVersion }, null, 2));
  write(root, 'adapters/dsh-plugin/cordis.patch.yml', 'plugins:\n  - name: dsh-web-agent-hub\n');
  write(root, WORKER, `import '../../shared/bridge.mjs';\nimport './runner.mjs';\nfunction readWorkerPackageVersion() {\n  return '${workerVersion}';\n}\n`);
  write(root, 'adapters/copilot-worker/src/runner.mjs', 'export const runner = 1;\n');
  write(root, SUPERVISOR, 'export const supervisor = 1;\n');
  write(root, 'adapters/dsh-plugin/src/index.mjs', "import '../../shared/bridge.mjs';\nexport const index = 1;\n");
  write(root, 'adapters/dsh-plugin/src/runtime.mjs', "import '../../shared/bridge.mjs';\nexport const runtime = 1;\n");
  write(root, BRIDGE, `export class Bridge {\n  constructor({ version = '${dshVersion}' } = {}) {\n    this.version = version;\n  }\n}\n`);
  write(root, 'adapters/shared/helper.mjs', 'export const helper = 1;\n');
  write(root, BUILDER, `const INCLUDE_FILES = [\n  'adapters/copilot-worker/package.json',\n  '${WORKER}',\n  'adapters/copilot-worker/src/runner.mjs',\n  '${SUPERVISOR}',\n  '${BRIDGE}',\n  'adapters/shared/helper.mjs',\n];\n`);
  write(root, HOSTS, `const RECOMMENDED_ADAPTER_VERSIONS = Object.freeze({ dsh: '${dshVersion}', 'copilot-cli': '${workerVersion}' });\n`);
  git('add', '.');
  git('commit', '--quiet', '-m', 'baseline');
  const baseRef = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', baseRef);
  const setVersions = ({ worker = workerVersion, dsh = dshVersion } = {}) => {
    write(root, 'adapters/copilot-worker/package.json', JSON.stringify({ name: 'copilot-worker', version: worker }, null, 2));
    write(root, 'adapters/dsh-plugin/package.json', JSON.stringify({ name: 'dsh-plugin', version: dsh }, null, 2));
    const currentWorker = fs.readFileSync(path.join(root, WORKER), 'utf8')
      .replace(/return '[^']+';/, `return '${worker}';`);
    write(root, WORKER, currentWorker);
    const currentBridge = fs.readFileSync(path.join(root, BRIDGE), 'utf8')
      .replace(/version = '[^']+'/, `version = '${dsh}'`);
    write(root, BRIDGE, currentBridge);
    write(root, HOSTS, `const RECOMMENDED_ADAPTER_VERSIONS = Object.freeze({ dsh: '${dsh}', 'copilot-cli': '${worker}' });\n`);
  };
  return { root, git, baseRef, setVersions };
}

test('adapter version bump gate blocks PR #35 style missed bumps and single-side bumps on shared changes', (t) => {
  const { root, baseRef, setVersions } = adapterBumpFixture(t);
  write(root, BRIDGE, `export class Bridge {\n  constructor({ version = '4.5.6' } = {}) {\n    this.version = version;\n    this.telemetry = true;\n  }\n}\n`);
  assert.throws(() => verifyAdapterVersionBumps({ repoRoot: root, baseRef }), (error) => {
    assert.match(error.message, /copilot-cli/);
    assert.match(error.message, /dsh/);
    assert.match(error.message, /adapters\/shared\/bridge\.mjs/);
    return true;
  });

  setVersions({ worker: '1.2.4', dsh: '4.5.6' });
  assert.throws(() => verifyAdapterVersionBumps({ repoRoot: root, baseRef }), (error) => {
    assert.match(error.message, /dsh/);
    assert.doesNotMatch(error.message, /copilot-cli version bump required/);
    return true;
  });

  setVersions({ worker: '1.2.3', dsh: '4.5.7' });
  assert.throws(() => verifyAdapterVersionBumps({ repoRoot: root, baseRef }), /copilot-cli/);

  setVersions({ worker: '1.2.4', dsh: '4.5.7' });
  const result = verifyAdapterVersionBumps({ repoRoot: root, baseRef });
  assert.deepEqual(result.requiredAdapters.sort(), ['copilot-cli', 'dsh']);
  assert.equal(result.currentVersions['copilot-cli'], '1.2.4');
  assert.equal(result.currentVersions.dsh, '4.5.7');
});

test('adapter version bump gate enforces single-adapter changes without false positives on the other side', (t) => {
  const copilotCase = adapterBumpFixture(t);
  write(copilotCase.root, 'adapters/copilot-worker/src/runner.mjs', 'export const runner = 2;\n');
  assert.throws(() => verifyAdapterVersionBumps({ repoRoot: copilotCase.root, baseRef: copilotCase.baseRef }), /copilot-cli/);
  copilotCase.setVersions({ worker: '1.2.4', dsh: '4.5.6' });
  const copilotRes = verifyAdapterVersionBumps({ repoRoot: copilotCase.root, baseRef: copilotCase.baseRef });
  assert.deepEqual(copilotRes.requiredAdapters, ['copilot-cli']);

  const dshCase = adapterBumpFixture(t);
  write(dshCase.root, 'adapters/dsh-plugin/src/runtime.mjs', "import '../../shared/bridge.mjs';\nexport const runtime = 2;\n");
  assert.throws(() => verifyAdapterVersionBumps({ repoRoot: dshCase.root, baseRef: dshCase.baseRef }), /dsh/);
  dshCase.setVersions({ worker: '1.2.3', dsh: '4.5.7' });
  const dshRes = verifyAdapterVersionBumps({ repoRoot: dshCase.root, baseRef: dshCase.baseRef });
  assert.deepEqual(dshRes.requiredAdapters, ['dsh']);
});

test('adapter version bump gate rejects version downgrades even without source changes', (t) => {
  const { root, baseRef, setVersions } = adapterBumpFixture(t);
  setVersions({ worker: '1.2.2', dsh: '4.5.6' });
  assert.throws(() => verifyAdapterVersionBumps({ repoRoot: root, baseRef }), /downgrade|must not decrease|1\.2\.3.*1\.2\.2/i);
  setVersions({ worker: '1.2.3', dsh: '4.5.5' });
  assert.throws(() => verifyAdapterVersionBumps({ repoRoot: root, baseRef }), /downgrade|must not decrease|4\.5\.6.*4\.5\.5/i);
});

test('adapter version bump gate does not trigger on docs, tests, or version-metadata-only edits', (t) => {
  const { root, baseRef, setVersions } = adapterBumpFixture(t);
  write(root, 'docs/release-notes.md', '# Notes\n');
  write(root, 'adapters/dsh-plugin/test/sample.test.mjs', 'export const ok = true;\n');
  write(root, 'adapters/copilot-worker/test/sample.test.mjs', 'export const ok = true;\n');
  let result = verifyAdapterVersionBumps({ repoRoot: root, baseRef });
  assert.deepEqual(result.requiredAdapters, []);

  setVersions({ worker: '1.2.4', dsh: '4.5.7' });
  result = verifyAdapterVersionBumps({ repoRoot: root, baseRef });
  assert.deepEqual(result.requiredAdapters, []);
});

test('adapter version bump gate fails closed when the Git baseline is unavailable or invalid', (t) => {
  const noGit = fixture(t);
  writeVersions(noGit);
  assert.throws(() => verifyAdapterVersionBumps({ repoRoot: noGit }), /baseline|Git metadata/i);

  const emptyRepo = fixture(t);
  runGit(emptyRepo, 'init', '--quiet');
  writeVersions(emptyRepo);
  assert.throws(() => verifyAdapterVersionBumps({ repoRoot: emptyRepo }), /baseline|HEAD/i);

  const { root, baseRef } = adapterBumpFixture(t);
  assert.throws(() => verifyAdapterVersionBumps({ repoRoot: root, baseRef: 'not-a-commit' }), /baseline/i);
  assert.throws(() => verifyAdapterVersionBumps({ repoRoot: root, baseRef, git: path.join(root, 'missing-git') }), /Git executable/i);

  const single = fixture(t);
  runGit(single, 'init', '--quiet');
  write(single, 'adapters/copilot-worker/package.json', '{"version":"1.2.3"}');
  write(single, 'adapters/dsh-plugin/package.json', '{"version":"4.5.6"}');
  write(single, WORKER, "function readWorkerPackageVersion() {\n  return '1.2.3';\n}\n");
  write(single, SUPERVISOR, 'export const s = 1;\n');
  write(single, BRIDGE, "export class Bridge { constructor({ version = '4.5.6' } = {}) {} }\n");
  write(single, BUILDER, `const INCLUDE_FILES = ['adapters/copilot-worker/package.json', '${WORKER}', '${SUPERVISOR}', '${BRIDGE}'];\n`);
  write(single, HOSTS, "const RECOMMENDED_ADAPTER_VERSIONS = Object.freeze({ dsh: '4.5.6', 'copilot-cli': '1.2.3' });\n");
  runGit(single, 'add', '.');
  runGit(single, 'commit', '--quiet', '-m', 'only commit');
  assert.throws(() => verifyAdapterVersionBumps({ repoRoot: single, baseRef: '' }), /baseline/i);
});
