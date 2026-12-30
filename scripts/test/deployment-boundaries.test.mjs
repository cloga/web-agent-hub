import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { configureDeployment } from '../configure-swa-deployment.mjs';
import { scanSourceText } from '../source-sanitization.mjs';
import { stageDeployedDshRelease } from '../stage-deployed-dsh-release.mjs';
import { buildDshPluginRelease } from '../../adapters/dsh-plugin/scripts/build-release.mjs';
import { buildCopilotWorkerRelease } from '../../adapters/copilot-worker/scripts/build-release.mjs';

const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
const { normalizeGitRepoSpec, normalizeToolkits } = createRequire(import.meta.url)('../../api/src/lib/groupChat.js');
const gitRepoInput = read('web/git-repo-input.js');

test('deployment adds only exact origins to the intended directives', () => {
  const baseline = JSON.parse(read('web/staticwebapp.config.json'));
  const csp = (headers) => headers['Content-Security-Policy'];
  const env = {
    HUB_DEPLOY_URL: 'https://hub.example.test/',
    HUB_DEPLOY_CONNECT_ORIGINS_JSON: '["https://files.example.test"]',
    HUB_DEPLOY_FRAME_ANCESTORS_JSON: '["https://portal.example.test"]',
  };
  const { config, url } = configureDeployment(baseline, env);
  assert.equal(url, 'https://hub.example.test');
  assert.match(csp(config.globalHeaders), /connect-src [^;]* https:\/\/files\.example\.test;/);
  assert.match(csp(config.globalHeaders), /frame-ancestors 'none'$/);
  assert.doesNotMatch(csp(config.globalHeaders), /portal\.example\.test/);
  for (const route of ['/embed', '/embed.html']) {
    const headers = config.routes.find((entry) => entry.route === route).headers;
    assert.match(csp(headers), /frame-ancestors 'self' https:\/\/portal\.example\.test$/);
  }
  assert.doesNotMatch(JSON.stringify(baseline), /(?:portal|files)\.example\.test/);
  for (const value of ['*', 'https://*.example.test', 'https://example.test/route', 'https://example.test; script-src *']) {
    assert.throws(() => configureDeployment(baseline, {
      ...env, HUB_DEPLOY_FRAME_ANCESTORS_JSON: JSON.stringify([value]),
    }), /explicit HTTPS origins/);
  }
});

test('production preflight rejects absent, empty, or malformed deployment variables', () => {
  const baseline = JSON.parse(read('web/staticwebapp.config.json'));
  const valid = {
    HUB_DEPLOY_URL: 'https://hub.example.test',
    HUB_DEPLOY_CONNECT_ORIGINS_JSON: '["https://files.example.test"]',
    HUB_DEPLOY_FRAME_ANCESTORS_JSON: '["https://portal.example.test"]',
  };
  const keys = Object.keys(valid);
  assert.throws(() => configureDeployment(baseline, {}), {
    message: `Missing required deployment variables: ${keys.join(', ')}.`,
  });
  for (const key of keys) {
    assert.throws(() => configureDeployment(baseline, { ...valid, [key]: '  ' }), {
      message: `Missing required deployment variables: ${key}.`,
    });
    for (const value of key === 'HUB_DEPLOY_URL' ? ['https://example.test:99999', 'http://example.test'] : ['[]', 'null', '[']) {
      assert.throws(() => configureDeployment(baseline, { ...valid, [key]: value }), {
        message: new RegExp(`^${key} `),
      });
    }
  }
  const deploy = read('.github/workflows/deploy-swa.yml');
  for (const key of keys) assert.ok(deploy.includes(`${key}: \${{ vars.${key} }}`));
  assert.match(deploy, /id: config[\s\S]*?run: node scripts\/configure-swa-deployment\.mjs[ \t]*\r?$/m);
  assert.match(deploy, /if: \$\{\{ success\(\) && steps\.config\.outcome == 'success' && steps\.dsh_assets\.outcome == 'success' \}\}[\s\S]*?npx .* deploy /);
});

test('PR CI is hosted and has no deployment trust', () => {
  const ci = read('.github/workflows/ci.yml');
  const runners = [...ci.matchAll(/^\s+runs-on:\s*(.+)$/gm)].map(([, runner]) => runner.trim());
  assert.ok(runners.length > 0);
  assert.ok(runners.every((runner) => ['ubuntu-24.04', 'windows-latest'].includes(runner)));
  assert.match(ci, /^\s+pull_request:$/m);
  assert.doesNotMatch(ci, /\b(?:pull_request_target|secrets|self-hosted|id-token|write)\b/);
  assert.doesNotMatch(ci, /^ {0,6}\S.*\brunner\./m, 'runner context is only available to steps');
  assert.match(ci, /node scripts\/verify-ci-local\.mjs/);
  for (const workflow of ['deploy-swa.yml', 'release-dsh-plugin.yml']) {
    assert.doesNotMatch(read(`.github/workflows/${workflow}`), /pull_request/);
  }
});

test('public engine deploy-swa workflow is workflow_dispatch-only with private repository gate', () => {
  const deploy = read('.github/workflows/deploy-swa.yml');
  const onBlockMatch = deploy.match(/^on:\r?\n([\s\S]*?)(?=^\S)/m);
  assert.ok(onBlockMatch, 'expected top-level on: block in deploy-swa.yml');
  const triggerLines = onBlockMatch[1]
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, '').trimEnd())
    .filter((line) => line.trim().length > 0);
  assert.deepEqual(triggerLines, ['  workflow_dispatch:']);
  assert.doesNotMatch(onBlockMatch[1], /^\s*(?:push|pull_request(?:_target)?)\s*:/m);
  assert.match(deploy, /^\s+if:\s*github\.ref == 'refs\/heads\/main' && github\.event\.repository\.private\s*$/m);
});

test('the private workflow installs the locked minifier and runs it before hashing upload assets', () => {
  const deploy = read('.github/workflows/deploy-swa.yml');
  assert.match(deploy, /run: npm ci\b[\s\S]*?run: node scripts\/minify-web\.mjs --web-dir web\r?\n[\s\S]*?run: node scripts\/configure-swa-deployment\.mjs\r?\n/);
});

test('dispatch-deploy workflow restricts workflow_run to base-repo main pushes with least-privilege permissions', () => {
  const dispatch = read('.github/workflows/dispatch-deploy.yml');
  assert.match(dispatch, /^permissions:\s*\{\}\s*$/m);
  assert.match(dispatch, /github\.repository == 'cloga\/web-agent-hub'/);
  assert.match(dispatch, /github\.event\.workflow_run\.event == 'push'/);
  assert.match(dispatch, /github\.event\.workflow_run\.head_repository\.full_name == 'cloga\/web-agent-hub'/);
  assert.match(dispatch, /github\.event\.workflow_run\.conclusion == 'success'/);
  assert.match(dispatch, /github\.event\.workflow_run\.head_branch == 'main'/);
  assert.doesNotMatch(dispatch, /pull_request/);
});

test('all documented first deployments use the guarded bootstrap instead of a raw production upload', () => {
  const azd = read('azure.yaml');
  for (const hook of ['preup', 'predeploy']) {
    const block = azd.split(`\n  ${hook}:`)[1]?.split(/\n  \w+:/)[0];
    assert.match(block, /\bexit 1\b[\s\S]+\bexit 1\b/);
  }
  for (const file of ['docs/deployment.md', 'SETUP_BY_AGENT.md', 'README.md', 'scripts/provision-azure.ps1']) {
    const guide = read(file);
    assert.doesNotMatch(guide, /\bazd (?:up|deploy) --no-prompt|swa-cli deploy \.\//, file);
    assert.match(guide, /bootstrap-swa\.ps1/, file);
  }
});

test('retrying staged CSP generation removes origins dropped from the variables', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wah-csp-retry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, 'staticwebapp.config.json');
  const original = read('web/staticwebapp.config.json');
  const originalHtml = read('web/index.html');
  for (const host of ['previous.example.test', 'current.example.test']) {
    const origins = JSON.stringify([`https://${host}`]);
    const result = spawnSync(process.execPath, ['scripts/configure-swa-deployment.mjs', '--out', output], {
      cwd: new URL('../../', import.meta.url),
      encoding: 'utf8',
      env: {
        ...process.env, GITHUB_OUTPUT: '',
        HUB_DEPLOY_URL: 'https://hub.example.test',
        HUB_DEPLOY_CONNECT_ORIGINS_JSON: origins,
        HUB_DEPLOY_FRAME_ANCESTORS_JSON: origins,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const staged = await readFile(output, 'utf8');
    assert.ok(staged.includes(`https://${host}`));
    if (host.startsWith('current')) assert.doesNotMatch(staged, /previous\.example\.test/);
  }
  assert.equal(read('web/staticwebapp.config.json'), original);
  assert.equal(read('web/index.html'), originalHtml);
  const bootstrap = read('scripts/bootstrap-swa.ps1');
  assert.match(bootstrap, /Join-Path \$web 'staticwebapp\.config\.json'/);
  assert.match(bootstrap, /configure-swa-deployment\.mjs --out \$config --html-out \$html/);
  assert.match(bootstrap, /static-web-apps-cli deploy \$web --swa-config-location \$web/);
  assert.match(read('.github/workflows/deploy-swa.yml'), /static-web-apps-cli deploy \.\/web --swa-config-location \.\/web/);
});

test('deployment CLI stamps default and explicit staged HTML without rewriting custom-output source', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wah-asset-stamp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, 'scripts', 'configure-swa-deployment.mjs');
  const web = join(dir, 'web');
  await mkdir(join(dir, 'scripts'));
  await mkdir(join(web, 'nested'), { recursive: true });
  await copyFile(new URL('../configure-swa-deployment.mjs', import.meta.url), script);
  const baseline = read('web/staticwebapp.config.json');
  const config = join(web, 'staticwebapp.config.json');
  const index = join(web, 'index.html');
  const stagedConfig = join(dir, 'config.json');
  const stagedHtml = join(dir, 'index.html');
  const externalScript = 'https://cdn.example.test/remote.js';
  const html = [
    `<LINK href='/nested/theme.css' media="screen > print" rel="stylesheet">`,
    `<script data-src="/ignored.js" defer src=/app.js?v=manual></script>`,
    `<script src="${externalScript}"></script>`,
    `<link rel="stylesheet" href="http://cdn.example.test/remote.css">`,
    `<script src="${externalScript.slice('https:'.length)}"></script>`,
    `<!-- <script src="/comment.js"></script> -->`,
    `<div data-example='<script src="/example.js"></script>'></div>`,
  ].join('\n');
  const app = Buffer.from([0xff, 0x0d, 0x0a, 0x00]);
  const appHash = createHash('sha256').update(app).digest('hex').slice(0, 12);
  const expected = html.replace('/nested/theme.css', '/nested/theme.css?v=ba7816bf8f01')
    .replace('/app.js?v=manual', `"/app.js?v=${appHash}"`);
  await writeFile(index, html);
  await writeFile(config, baseline);
  await writeFile(join(web, 'nested', 'theme.css'), 'abc');
  await writeFile(join(web, 'app.js'), app);
  const run = (...args) => {
    const htmlOnly = args.includes('--html-only');
    return spawnSync(process.execPath, [script, ...args], {
      cwd: dir, encoding: 'utf8',
      env: {
        ...process.env, GITHUB_OUTPUT: '',
        HUB_DEPLOY_URL: htmlOnly ? '' : 'https://hub.example.test',
        HUB_DEPLOY_CONNECT_ORIGINS_JSON: htmlOnly ? '' : '["https://connect.example.test"]',
        HUB_DEPLOY_FRAME_ANCESTORS_JSON: htmlOnly ? '' : '["https://embed.example.test"]',
      },
    });
  };
  const succeeds = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
  };
  succeeds('--out', stagedConfig);
  assert.equal(await readFile(index, 'utf8'), html);
  assert.equal(await readFile(config, 'utf8'), baseline);
  succeeds('--out', stagedConfig, '--html-out', stagedHtml);
  assert.equal(await readFile(stagedHtml, 'utf8'), expected);
  assert.equal(await readFile(index, 'utf8'), html);
  succeeds('--html-only');
  assert.equal(await readFile(index, 'utf8'), expected);
  assert.equal(await readFile(config, 'utf8'), baseline, 'export stamping retains the checked-in CSP');
  await writeFile(index, html);
  succeeds();
  assert.equal(await readFile(index, 'utf8'), expected);
  succeeds();
  assert.equal(await readFile(index, 'utf8'), expected, 'rerunning the same deployment is idempotent');

  const missing = html.replace('/app.js', '/missing.js');
  await writeFile(index, missing);
  await writeFile(config, baseline);
  const result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /missing\.js/);
  assert.equal(await readFile(index, 'utf8'), missing);
  assert.equal(await readFile(config, 'utf8'), baseline, 'validate all assets before writing either output');
});

test('managed production preflight stamps the exact checkout, adapter versions and deterministic published digests', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wah-release-stamp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const put = async (file, contents) => {
    const target = join(dir, ...file.split('/'));
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, contents);
  };
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-qm', 'Fixture checkout');
  await put('scripts/configure-swa-deployment.mjs', read('scripts/configure-swa-deployment.mjs'));
  await put('web/staticwebapp.config.json', read('web/staticwebapp.config.json'));
  await put('web/index.html', '<title>Fixture</title>');
  await cp(new URL('../../adapters/', import.meta.url), join(dir, 'adapters'), {
    recursive: true, filter: (file) => !/[\\/](?:node_modules|lib|test)$/.test(file),
  });
  await put('adapters/dsh-plugin/package.json', '{"version":"0.2.100"}');
  await put('adapters/copilot-worker/package.json', '{"version":"0.2.104"}');
  await put('api/src/lib/adoGit.cjs', read('api/src/lib/adoGit.cjs'));
  const run = () => spawnSync(process.execPath, [join(dir, 'scripts', 'configure-swa-deployment.mjs')], {
    cwd: dir, encoding: 'utf8',
    env: {
      ...process.env, GITHUB_OUTPUT: '', HUB_DEPLOY_URL: 'https://ai.cloga.cc',
      HUB_DEPLOY_CONNECT_ORIGINS_JSON: '["https://connect.example.test"]',
      HUB_DEPLOY_FRAME_ANCESTORS_JSON: '["https://embed.example.test"]',
    },
  });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const stamp = JSON.parse(await readFile(join(dir, 'api', 'production-release.json'), 'utf8'));
  assert.equal(stamp.sha, git('rev-parse', 'HEAD'));
  assert.deepEqual(stamp.versions, { dsh: '0.2.100', 'copilot-cli': '0.2.104' });
  for (const [adapter, build] of Object.entries({ dsh: buildDshPluginRelease, 'copilot-cli': buildCopilotWorkerRelease })) {
    const outDir = join(dir, 'releases', adapter);
    assert.equal(build({ repoRoot: dir, outDir }).sha256, stamp.adapterDigests[adapter]);
    assert.equal(createHash('sha256').update(await readFile(join(outDir, 'bundle.bin'))).digest('hex'), stamp.adapterDigests[adapter]);
  }
  const source = 'adapters/shared/bridge.mjs';
  await put(source, read(source).replace(/\r?\n/g, '\r\n'));
  assert.equal(run().status, 0);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'api', 'production-release.json'), 'utf8')).adapterDigests, stamp.adapterDigests);
  await put(source, `${read(source)}\nexport const releaseDigestFixture = true;\n`);
  assert.equal(run().status, 0);
  const changed = JSON.parse(await readFile(join(dir, 'api', 'production-release.json'), 'utf8'));
  assert.deepEqual(changed.versions, stamp.versions);
  for (const adapter of ['dsh', 'copilot-cli']) assert.notEqual(changed.adapterDigests[adapter], stamp.adapterDigests[adapter]);
});

test('bootstrap refuses a used, ambiguous or mismatched Azure target before touching upload credentials', () => {
  const harness = `
    function az {
      if ($args[0] -ne 'rest') { throw 'Unexpected token request' }
      $global:LASTEXITCODE = 0
      if ($args -match '/builds\\?') {
        switch ($env:BOOTSTRAP_FIXTURE) {
          used { '{"value":[{"name":"default"}]}' }
          paginated { '{"value":[],"nextLink":"https://management.azure.com/next"}' }
          malformed { '{"value":{}}' }
          denied { $global:LASTEXITCODE = 1 }
          default { '{"value":[]}' }
        }
      } else {
        '{"properties":{"defaultHostname":"new-site.azurestaticapps.net"}}'
      }
    }
    function node { throw 'SHARED_PREFLIGHT_REACHED' }
    function npx { throw 'Unexpected upload' }
    & ./scripts/bootstrap-swa.ps1 -SubscriptionId 00000000-0000-0000-0000-000000000001 -ResourceGroup rg -Name new-site
  `;
  for (const [fixture, error] of [
    ['used', /verified empty Azure build list/],
    ['paginated', /verified empty Azure build list/],
    ['malformed', /verified empty Azure build list/],
    ['denied', /Cannot verify the Azure bootstrap target/],
    ['wrong-site', /must match the Azure default hostname/],
    ['empty', /SHARED_PREFLIGHT_REACHED/],
  ]) {
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', harness], {
      cwd: new URL('../../', import.meta.url),
      encoding: 'utf8',
      env: {
        ...process.env,
        BOOTSTRAP_FIXTURE: fixture,
        HUB_DEPLOY_URL: `https://${fixture === 'wrong-site' ? 'other-site' : 'new-site'}.azurestaticapps.net`,
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, fixture);
    assert.match(result.stderr, error, fixture);
    assert.doesNotMatch(result.stderr, /Unexpected token request|Unexpected upload/, fixture);
  }
});

test('DSH fixture edits do not publish releases or overwrite existing assets', () => {
  const release = read('.github/workflows/release-dsh-plugin.yml');
  const triggers = release.slice(0, release.indexOf('workflow_dispatch:'));
  assert.match(triggers, /adapters\/dsh-plugin\/package\.json/);
  assert.doesNotMatch(triggers, /adapters\/dsh-plugin\/(?:\*\*|test\/)/);
  assert.match(release, /gh release view[\s\S]+already exists; leaving it unchanged\.[\s\S]+exit 0[\s\S]+gh release create/);
  assert.doesNotMatch(release, /gh release (?:upload|edit)/);
});

test('SWA stages byte-identical DSH assets or stops before uploading', async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), 'wah-dsh-stage-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const version = '1.2.3';
  const prefix = '/releases/dsh-plugin/';
  const tarball = `dsh-web-agent-hub-${version}.tgz`;
  const bundle = Buffer.from('known bundle');
  const shell = Buffer.from('known shell');
  const manifest = JSON.stringify({
    format: 'web-agent-hub-dsh-plugin-manifest-v1', version, minShellVersion: '1.0.0',
    bundlePath: `${prefix}bundle.bin`, sizeBytes: bundle.length, sha256: sha(bundle),
    shellTarballPath: `${prefix}${tarball}`, shellTarballSizeBytes: shell.length, shellTarballSha256: sha(shell),
    shellLatestTarballPath: `${prefix}dsh-web-agent-hub-latest.tgz`,
  });
  const latest = 'dsh-web-agent-hub-latest.tgz';
  const files = new Map([['manifest.json', manifest], ['bundle.bin', bundle], [tarball, shell], [latest, shell]]);
  const origin = 'https://hub.example.test';
  const fetchImpl = async (url) => {
    assert.ok(url.startsWith(`${origin}${prefix}`));
    const content = files.get(url.slice(`${origin}${prefix}`.length));
    return content ? new Response(content) : new Response(null, { status: 404 });
  };
  const options = { origin, version, minShellVersion: '1.0.0', sha256: sha(bundle), outDir, fetchImpl };
  assert.equal(await stageDeployedDshRelease({ ...options, version: '1.2.4' }), false);
  await assert.rejects(stageDeployedDshRelease({ ...options, version: '1.2.2' }), /older DSH/);
  assert.equal(await stageDeployedDshRelease({ ...options, sha256: sha('changed runtime source') }), false);
  assert.equal(await stageDeployedDshRelease({ ...options, minShellVersion: '1.1.0' }), false);
  files.delete(tarball);
  await assert.rejects(stageDeployedDshRelease(options), /HTTP 404/);
  files.set(tarball, Buffer.from('wrong shell'));
  await assert.rejects(stageDeployedDshRelease(options), /does not match/);
  assert.deepEqual(await readdir(outDir), []);
  files.set(tarball, shell);
  assert.equal(await stageDeployedDshRelease(options), true);
  assert.equal(await readFile(join(outDir, 'manifest.json'), 'utf8'), manifest);
  assert.deepEqual(await readFile(join(outDir, 'bundle.bin')), bundle);
  for (const file of [tarball, latest]) {
    assert.deepEqual(await readFile(join(outDir, file)), shell);
  }
  const commit = 'e'.repeat(40);
  assert.equal(await stageDeployedDshRelease({ ...options, commit }), true);
  assert.deepEqual(JSON.parse(await readFile(join(outDir, 'manifest.json'), 'utf8')), { ...JSON.parse(manifest), commit });

  // Transient network timeouts and 5xx responses retry up to maxAttempts; deterministic 404 does not.
  let transientCalls = 0;
  const flakyFetch = async (url) => {
    const name = url.slice(`${origin}${prefix}`.length);
    if (name === 'manifest.json' && transientCalls < 2) {
      transientCalls++;
      if (transientCalls === 1) throw new TypeError('fetch failed');
      return new Response(null, { status: 503 });
    }
    const content = files.get(name);
    return content ? new Response(content) : new Response(null, { status: 404 });
  };
  assert.equal(await stageDeployedDshRelease({ ...options, fetchImpl: flakyFetch, retryDelayMs: 0 }), true);
  assert.equal(transientCalls, 2);

  let notFoundCalls = 0;
  const missingFetch = async () => { notFoundCalls++; return new Response(null, { status: 404 }); };
  await assert.rejects(
    stageDeployedDshRelease({ ...options, fetchImpl: missingFetch, retryDelayMs: 0 }),
    /HTTP 404/,
  );
  assert.equal(notFoundCalls, 1);

  // Signed DSH staging verifies upstream manifest.sig, re-signs with bumped seq on commit update, and fails closed without key
  const { generateEd25519Keypair, signManifestBytes, verifyManifestSignature, resolveTrustedPublicKeys } = await import('../../adapters/shared/releaseSignature.mjs');
  const kp = generateEd25519Keypair();
  const signedManifestObj = { ...JSON.parse(manifest), seq: 100 };
  const signedManifestRaw = `${JSON.stringify(signedManifestObj, null, 2)}\n`;
  const signedSig = signManifestBytes(Buffer.from(signedManifestRaw, 'utf8'), kp.privateKeyPem).sigText;
  const signedFiles = new Map([
    ['manifest.json', signedManifestRaw],
    ['manifest.sig', signedSig],
    ['bundle.bin', bundle],
    [tarball, shell],
    [latest, shell],
  ]);
  const signedFetch = async (url) => {
    const content = signedFiles.get(url.slice(`${origin}${prefix}`.length));
    return content ? new Response(content) : new Response(null, { status: 404 });
  };
  const outSigned = await mkdtemp(join(tmpdir(), 'wah-dsh-stage-signed-'));
  t.after(() => rm(outSigned, { recursive: true, force: true }));
  const trusted = resolveTrustedPublicKeys({ pinnedKeys: [kp.publicKeyBase64], env: {} });
  // 1. Re-sign when commit updates with signing key -> monotonic seq > 100 and valid manifest.sig
  assert.equal(await stageDeployedDshRelease({
    ...options,
    outDir: outSigned,
    fetchImpl: signedFetch,
    commit,
    trustedPublicKeys: [kp.publicKeyBase64],
    signingKeyPem: kp.privateKeyPem,
    requireSignature: true,
    env: {},
  }), true);
  const stagedRaw = await readFile(join(outSigned, 'manifest.json'));
  const stagedSig = await readFile(join(outSigned, 'manifest.sig'), 'utf8');
  assert.ok(JSON.parse(stagedRaw.toString('utf8')).seq > 100);
  assert.equal(verifyManifestSignature(stagedRaw, stagedSig, trusted).ok, true);
  // 2. Fails closed when requireSignature=true, commit changes, and no signing key provided
  await assert.rejects(
    stageDeployedDshRelease({
      ...options,
      outDir: outSigned,
      fetchImpl: signedFetch,
      commit: 'f'.repeat(40),
      trustedPublicKeys: [kp.publicKeyBase64],
      requireSignature: true,
      env: {},
    }),
    /requires an Ed25519 signing key/,
  );
  // 3. Rejects tampered upstream manifest.sig when trustedPublicKeys configured
  signedFiles.set('manifest.sig', 'tampered');
  await assert.rejects(
    stageDeployedDshRelease({
      ...options,
      outDir: outSigned,
      fetchImpl: signedFetch,
      trustedPublicKeys: [kp.publicKeyBase64],
      env: {},
    }),
    /signature invalid/i,
  );
});

test('room toolkit drafts preserve unchanged refs and honor a new origin or transport', () => {
  const app = read('web/app.js');
  const methods = app.slice(app.indexOf('  function getDraftRoomProjectRepo('),
    app.indexOf('  function updateRoomToolkitsCountBadge('));
  const saved = { id: 'kit', repo: 'git.example.test/org/kit', url: 'https://git.example.test/org/kit.git', ref: 'stable' };
  const draft = (value, options = new Map()) => runInNewContext(`${gitRepoInput}\n${methods}\ngetDraftRoomToolkits()`, {
    URL, window: {}, roomExistingToolkits: [saved], roomToolkitOptions: options,
    els: { roomToolkitCustomInput: { value } },
  });
  const result = draft(`${saved.url}, git@git.other.test:org/kit.git`);
  assert.equal(result.length, 2);
  assert.equal(result[0].ref, 'stable');
  assert.equal(result[1].repo, 'git.other.test/org/kit');
  assert.equal(draft('git@git.example.test:org/kit.git')[0].url, 'git@git.example.test:org/kit.git');
  const overridden = draft('git@git.example.test:org/kit.git', new Map([[{ checked: true }, saved]]));
  assert.equal(overridden.length, 1);
  assert.equal(overridden[0].url, 'git@git.example.test:org/kit.git');
});

test('room repo drafts use the same Azure DevOps identity as the API', () => {
  const parse = runInNewContext(`${gitRepoInput}\nwindow.HubGitRepoInput.normalize`, { URL, window: {} });
  for (const address of [
    'https://team@dev.azure.com/Team/O365%20Core/_git/Flight%20Review.git',
    'https://Team.visualstudio.com/O365%20Core/_git/Flight%20Review',
    'https://Team.visualstudio.com/DefaultCollection/O365%20Core/_git/Flight%20Review',
    'git@ssh.dev.azure.com:v3/Team/O365%20Core/Flight%20Review',
    'team@vs-ssh.visualstudio.com:v3/Team/O365%20Core/Flight%20Review',
    'dev.azure.com/team/o365%20core/flight%20review',
    'Acme/Flight',
  ]) assert.equal(parse(address).repo, normalizeGitRepoSpec(address).repo);
  for (const address of [
    'https://dev.azure.com/team/O365%20Core/_git/Flight%3b',
    'https://team.visualstudio.com/DefaultCollection/%2e%2e/O365%20Core/_git/Flight',
    'https://dev.azure.com.evil.example/team/project/_git/repo',
    'git@ssh.dev.azure.com:v3/team/project/--repo',
  ]) {
    assert.ok(parse(address).error, address);
    assert.throws(() => normalizeGitRepoSpec(address));
  }
});

test('creating and editing a room saves checked presets with an empty custom field', async () => {
  const app = read('web/app.js');
  const drafts = app.slice(app.indexOf('  function getDraftRoomProjectRepo('),
    app.indexOf('  function updateRoomToolkitsCountBadge('));
  const submitStart = app.indexOf('  if (els.roomSaveBtn) {');
  const submit = app.slice(submitStart, app.indexOf("  els.promptInput.addEventListener('keydown'", submitStart));
  const kits = [
    { id: 'one', repo: 'org/one', url: 'git@github.com:org/one.git', ref: 'stable' },
    { id: 'two', repo: 'org/two', url: 'https://github.com/org/two.git' },
    { id: 'off', repo: 'org/off', url: 'https://github.com/org/off.git' },
  ];
  for (const editingRoomId of ['', 'existing-room']) {
    const calls = [];
    let save;
    const customField = { value: '' };
    runInNewContext(`${gitRepoInput}\n${drafts}\n${submit}`, {
      URL, window: {},
      roomExistingToolkits: [],
      roomToolkitOptions: new Map(kits.map((kit) => [{ checked: kit.id !== 'off' }, kit])),
      state: { editingRoomId, sessions: [] },
      els: {
        roomAgentsChecks: { querySelectorAll: () => [{ value: 'agent-1' }] },
        roomToolkitCustomInput: customField,
        roomSaveBtn: { addEventListener: (_, callback) => { save = callback; } },
      },
      api: async (path, { method, body }) => { calls.push({ path, method, toolkits: JSON.parse(body).toolkits }); return {}; },
      closeRoomModal() {},
      renderHosts() {},
    });
    await save();
    assert.deepEqual(calls, [{
      path: editingRoomId ? '/api/sessions/existing-room' : '/api/sessions',
      method: editingRoomId ? 'PATCH' : 'POST',
      toolkits: kits.slice(0, 2),
    }]);
    customField.value = 'Org/One';
    await save();
    assert.equal(calls[1].toolkits[0], 'Org/One');
    const env = { HUB_PRESET_TOOLKITS_JSON: JSON.stringify(kits) };
    const [normalized] = normalizeToolkits(calls[1].toolkits, env);
    assert.equal(normalized.url, kits[0].url);
    assert.equal(normalized.ref, kits[0].ref);
  }
});

test('only exact synthetic Windows paths are exempt from the tracked-tree guard', () => {
  const fixture = String.raw`C:\Example\Workspace`;
  const child = String.raw`${fixture}\internal-project`;
  const sibling = String.raw`${fixture} extension\internal-project`;
  const scan = (content) => scanSourceText('guide.md', `Example: "${content}"`, {});
  assert.deepEqual(scan(fixture), []);
  for (const candidate of [child, sibling, `${fixture};local`, `${fixture} (local)`, `${fixture}'local`,
    `file:///${child.replaceAll('\\', '/')}`, child.replaceAll('\\', '/'), child.replaceAll('\\', '\\\\')]) {
    assert.equal(scan(candidate)[0]?.ruleId, 'local-windows-path');
  }
  const unc = '\\\\' + ['example-server', 'private-share', 'guide.md'].join('\\');
  for (const text of [unc, unc.replaceAll('\\', '\\\\'), unc.replaceAll('\\', '/'),
    `file:${unc.replaceAll('\\', '/')}`, `\`${fixture}'local\``, `${fixture.replaceAll('\\', '/')}'local`,
    `'${fixture}\\'local'`, `"${fixture}/` + '${local}' + '"']) {
    assert.equal(scanSourceText('guide.md', text, {})[0]?.ruleId, 'local-windows-path');
  }
});

test('Windows namespace paths, four-slash UNC URLs and NTFS streams are not exempt', () => {
  const fixture = String.raw`C:\Example\Workspace`;
  const namespace = '\\\\' + '?\\';
  const device = '\\\\' + '.\\';
  const unc = ['example-server', 'private-share', 'guide.md'].join('\\');
  const unicodeUnc = '\\\\' + ['example-server', '\u793a\u4f8b', 'guide.md'].join('\\');
  for (const candidate of [
    namespace + 'UNC\\' + unc,
    (namespace + 'UNC\\' + unc).replaceAll('\\', '\\\\'),
    namespace + fixture,
    namespace + 'Volume{11111111-2222-3333-4444-555555555555}\\guide.md',
    `file:${'////'}${unc.replaceAll('\\', '/')}`,
    `${fixture}:notes:$DATA`,
    `${fixture.replaceAll('\\', '/')}:notes`,
    device + fixture,
    device + 'PhysicalDrive0',
    device + 'pipe\\example-pipe',
    (device + 'pipe\\example-pipe').replaceAll('\\', '\\\\'),
    namespace + 'PhysicalDrive0',
    unicodeUnc,
    unicodeUnc.replaceAll('\\', '\\\\'),
    `file:${unicodeUnc.replaceAll('\\', '/')}`,
    '\\\\' + 'example-server/private-share/guide.md',
    '//' + 'example-server\\private-share\\guide.md',
    'C:' + '\\',
  ]) {
    assert.equal(scanSourceText('guide.md', `"${candidate}"`, {})[0]?.ruleId, 'local-windows-path');
  }
  assert.deepEqual(scanSourceText('guide.md', '"file:///var/example/guide.md"', {}), []);
});

test('tracked files contain no deployment details or credential material', () => {
  const root = new URL('../../', import.meta.url);
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  assert.ok(files.length > 0, 'expected a Git checkout');
  const findings = files.flatMap((file) => {
    const bytes = readFileSync(new URL(file.split('/').map(encodeURIComponent).join('/'), root));
    return scanSourceText(file, bytes.includes(0) ? '' : bytes.toString('utf8'));
  });
  assert.deepEqual(findings, []);
});
