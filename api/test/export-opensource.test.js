'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const EXPORT_SCRIPT_URL = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'export-opensource-repo.mjs')).href;

test('export-opensource-repo: path exclusion rules filter private, DSH, research, and local artifacts', async () => {
  const mod = await import(EXPORT_SCRIPT_URL);

  const shouldExclude = [
    '.git/config',
    'api/node_modules/@azure/functions/index.js',
    '.azure/my-env/.env',
    'adapters/dsh-plugin/src/index.mjs',
    '.github/workflows/release-dsh-plugin.yml',
    'docs/research/2026-12-group-chat-benchmarks.md',
    'web/releases/copilot-worker/bundle.bin',
    '.env',
    '.env.local',
    '.env.prod.local',
    'local.settings.json',
    'dsh-web-agent-hub-0.2.32.tgz',
    'scripts/export-opensource-repo.mjs',
  ];
  for (const rel of shouldExclude) {
    assert.equal(mod.shouldExcludeRelPath(rel), true, `Expected excluded: ${rel}`);
  }

  const shouldKeep = [
    'README.md',
    'SETUP_BY_AGENT.md',
    'package.json',
    'infra/main.bicep',
    'infra/resources.bicep',
    'adapters/shared/bridge.mjs',
    'adapters/copilot-worker/src/index.mjs',
    '.github/workflows/ci.yml',
    '.github/workflows/deploy-swa.yml',
    'web/staticwebapp.config.json',
    'docs/deployment.md',
  ];
  for (const rel of shouldKeep) {
    assert.equal(mod.shouldExcludeRelPath(rel), false, `Expected included: ${rel}`);
  }
});

test('export-opensource-repo: transforms open-source workflows and scripts without rewriting configured origins', async () => {
  const mod = await import(EXPORT_SCRIPT_URL);

  const ciYml = mod.transformExportedFile('.github/workflows/ci.yml', 'runs-on: [self-hosted]');
  assert.match(ciYml, /runs-on:\s*ubuntu-latest/);
  assert.doesNotMatch(ciYml, /self-hosted/i);
  assert.doesNotMatch(ciYml, /dsh-plugin/i);

  const deployYml = mod.transformExportedFile('.github/workflows/deploy-swa.yml', 'runs-on: [self-hosted]');
  assert.match(deployYml, /runs-on:\s*ubuntu-latest/);
  assert.match(deployYml, /adapters\/shared\/\*\*/);
  assert.match(deployYml, /run: node scripts\/configure-swa-deployment\.mjs --html-only\r?\n[\s\S]*?\bdeploy \.\/web\b/);
  assert.doesNotMatch(deployYml, /self-hosted/i);
  assert.doesNotMatch(deployYml, /dsh-plugin/i);

  const pkgOut = JSON.parse(
    mod.transformExportedFile(
      'package.json',
      JSON.stringify({
        name: 'web-agent-hub',
        scripts: {
          'test:api': 'node --test api/test/*.test.js',
          'test:dsh': 'pnpm --dir adapters/dsh-plugin test',
          'build:dsh': 'pnpm --dir adapters/dsh-plugin build',
          'test:copilot': 'node --test adapters/copilot-worker/test/*.test.mjs',
          'test:web': 'node scripts/verify-web-mobile.mjs',
          test: 'npm run test:api && npm run test:dsh && npm run test:copilot && npm run test:web',
        },
      }),
    ),
  );
  assert.equal(pkgOut.scripts['test:dsh'], undefined);
  assert.equal(pkgOut.scripts['build:dsh'], undefined);
  assert.doesNotMatch(pkgOut.scripts.test, /dsh/);

  const swaCfg = JSON.stringify({
    globalHeaders: { 'Content-Security-Policy': "connect-src 'self' https://files.example.test" },
  });
  assert.equal(mod.transformExportedFile('web/staticwebapp.config.json', swaCfg), swaCfg);
  const findings = mod.scanTextForFindings('web/staticwebapp.config.json', swaCfg, {
    HUB_EXPORT_EXTRA_FORBIDDEN_TERMS: '["files.example.test"]',
  });
  assert.deepEqual(findings.map(({ ruleId }) => ruleId), ['instance-term']);
});

test('export-opensource-repo: scanner detects subscription IDs, credentials, and DSH-only references', async () => {
  const mod = await import(EXPORT_SCRIPT_URL);

  const subHits = mod.scanTextForFindings(
    'infra/note.txt',
    '/subscriptions/' + '11111111-2222-3333-4444-555555555555/resourceGroups/example-group',
  );
  assert.ok(subHits.some((f) => f.ruleId === 'azure-subscription-id'));

  const keyHits = mod.scanTextForFindings(
    'secrets.txt',
    ['-----BEGIN RSA ' + 'PRIVATE KEY-----', 'ghp_' + 'X'.repeat(36), 'AccountKey=' + 'A'.repeat(44)].join('\n'),
  );
  assert.ok(keyHits.some((f) => f.ruleId === 'private-key'));
  assert.ok(keyHits.some((f) => f.ruleId === 'github-token'));
  assert.ok(keyHits.some((f) => f.ruleId === 'azure-account-key'));

  const dshHits = mod.scanTextForFindings(
    'adapters/copilot-worker/src/index.mjs',
    "import { x } from '../../dsh-plugin/src/bridge.mjs';",
  );
  assert.ok(dshHits.some((f) => f.ruleId === 'dsh-plugin-reference'));

  const cleanHits = mod.scanTextForFindings(
    'adapters/copilot-worker/src/index.mjs',
    "import { WebAgentHubBridge } from '../../shared/bridge.mjs';\nconst url = 'https://hub.example.com';",
  );
  assert.deepEqual(cleanHits, []);
});

test('export-opensource-repo: dry-run on current repository succeeds with 0 scan findings', async () => {
  const mod = await import(EXPORT_SCRIPT_URL);
  const res = mod.exportOpensourceRepo({ sourceRoot: REPO_ROOT, dryRun: true });
  assert.equal(res.dryRun, true);
  assert.ok(res.includedCount > 20);
  assert.ok(res.excludedCount > 0);
  assert.deepEqual(res.findings, []);
});

test('export scanner detects SAS signatures behind raw and escaped query separators', async () => {
  const { scanTextForFindings } = await import(EXPORT_SCRIPT_URL);
  const endpoint = 'https://storage.example.test/container/file';
  for (const separator of ['&', '&amp;', '&AMP;']) {
    for (const target of [endpoint, `${endpoint}'s.pdf`]) {
      const url = `"${target}?sv=2025-01-01${separator}sp=r${separator}sig=example%2Bsignature"`;
      const findings = scanTextForFindings('guide.md', url);
      assert.ok(findings.some(({ ruleId }) => ruleId === 'azure-sas-url'), separator);
      assert.doesNotMatch(JSON.stringify(findings), /example%2Bsignature/);
    }
  }
  assert.deepEqual(scanTextForFindings('guide.md', `${endpoint}?sv=2025-01-01&sp=r`), []);
});

test('export scanner takes literal, case-insensitive instance terms from configuration', async () => {
  const { scanTextForFindings } = await import(EXPORT_SCRIPT_URL);
  const env = { HUB_EXPORT_EXTRA_FORBIDDEN_TERMS: '["private.example.test","example-owner/internal-repo"]' };
  const scan = (content) => scanTextForFindings('guide.md', content, env);
  assert.equal(scan('PRIVATE.example.test')[0]?.ruleId, 'instance-term');
  assert.equal(scan('Example-Owner/Internal-Repo')[0]?.ruleId, 'instance-term');
  assert.deepEqual(scan('privateXexample.test'), []);
  const mixed = scanTextForFindings('adapters/shared/private.example.test.mjs', "import 'dsh-plugin';", env);
  assert.deepEqual(mixed.map(({ ruleId }) => ruleId), ['instance-term', 'dsh-plugin-reference']);
  assert.doesNotMatch(JSON.stringify(mixed), /private\.example\.test/i);
  assert.throws(() => scanTextForFindings('guide.md', '', {
    HUB_EXPORT_EXTRA_FORBIDDEN_TERMS: '[""]',
  }), /HUB_EXPORT_EXTRA_FORBIDDEN_TERMS/);
});

test('export refuses to create the output when a signed URL is found', async (t) => {
  const { exportOpensourceRepo } = await import(EXPORT_SCRIPT_URL);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-export-scan-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const sourceRoot = path.join(temp, 'source');
  const outDir = path.join(temp, 'export');
  fs.mkdirSync(sourceRoot);
  const signature = 'example-signature';
  const query = `se=2030-01-01&amp;sig=${signature}`;
  fs.writeFileSync(path.join(sourceRoot, 'guide.md'), `https://files.example.test/archive?${query}`);
  assert.throws(() => exportOpensourceRepo({ sourceRoot, outDir }), (error) => {
    assert.match(error.message, /\[azure-sas-url\] guide\.md:1/);
    assert.ok(!error.message.includes(signature));
    return true;
  });
  assert.equal(fs.existsSync(outDir), false);
});

test('export dry-run reports credential-shaped filenames without printing them', (t) => {
  const source = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-export-cli-'));
  t.after(() => fs.rmSync(source, { recursive: true, force: true }));
  const token = 'ghp_' + 'X'.repeat(36);
  fs.writeFileSync(path.join(source, `${token}.md`), 'ordinary text');
  const child = spawnSync(process.execPath, [fileURLToPath(EXPORT_SCRIPT_URL), '--dry-run', '--source', source], {
    encoding: 'utf8',
  });
  assert.ifError(child.error);
  assert.ok(!(child.stdout + child.stderr).includes(token));
  assert.equal(child.status, 1);
  assert.match(child.stderr, /\[github-token\] \[redacted path\]:0/);
});

test('export rejects invalid output paths without echoing their directory names', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-export-output-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const source = path.join(temp, 'source');
  const token = 'ghp_' + 'X'.repeat(36);
  const existing = path.join(temp, token);
  const regularFile = path.join(temp, 'regular-file');
  fs.mkdirSync(source);
  fs.mkdirSync(existing);
  fs.writeFileSync(path.join(existing, 'keep.txt'), 'keep');
  fs.writeFileSync(regularFile, 'keep');
  for (const [out, reason] of [
    [path.join(source, token), /Refusing to export inside source repository/],
    [existing, /Output directory is not empty/],
    [path.parse(temp).root, /Refusing to export to filesystem root/],
    [path.join(regularFile, token), /Could not create the output directory/],
  ]) {
    const child = spawnSync(process.execPath, [fileURLToPath(EXPORT_SCRIPT_URL), '--source', source, '--out', out], {
      encoding: 'utf8',
    });
    assert.ifError(child.error);
    assert.ok(!(child.stdout + child.stderr).includes(token));
    assert.equal(child.status, 1);
    assert.match(child.stderr, reason);
  }
  assert.equal(fs.readFileSync(path.join(existing, 'keep.txt'), 'utf8'), 'keep');
  const { exportOpensourceRepo } = await import(EXPORT_SCRIPT_URL);
  assert.throws(() => exportOpensourceRepo({ sourceRoot: source, outDir: path.join(existing, 'invalid\0name') }), (error) => {
    assert.match(error.message, /Could not create the output directory/);
    assert.ok(!error.message.includes(token));
    return true;
  });
});
