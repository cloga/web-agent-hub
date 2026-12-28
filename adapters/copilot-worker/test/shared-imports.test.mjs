import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCopilotWorkerRelease } from '../scripts/build-release.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SHARED_DIR = path.join(REPO_ROOT, 'adapters', 'shared');
const COPILOT_DIR = path.join(REPO_ROOT, 'adapters', 'copilot-worker');

const EXPECTED_SHARED_MODULES = [
  'attachments.mjs',
  'azureAuth.mjs',
  'azureProcess.mjs',
  'bridge.mjs',
  'capabilityPacks.mjs',
  'deltaBatcher.mjs',
  'gitRepo.mjs',
  'policy.mjs',
  'rearview.mjs',
  'runawayGuard.mjs',
  'sleepInhibitor.mjs',
  'stepTelemetry.mjs',
  'toolGuards.mjs',
  'toolchains.mjs',
  'winEnv.mjs',
];

test('adapters/shared: all shared modules exist and import cleanly', async () => {
  for (const modName of EXPECTED_SHARED_MODULES) {
    const abs = path.join(SHARED_DIR, modName);
    assert.ok(fs.existsSync(abs), `Missing shared module: adapters/shared/${modName}`);
    const mod = await import(`../../shared/${modName}`);
    assert.ok(Object.keys(mod).length > 0, `Expected exports from adapters/shared/${modName}`);
  }
});

test('adapters/copilot-worker: all cross-adapter imports target adapters/shared only', () => {
  const dirsToCheck = ['src', 'scripts', 'test'];
  const violations = [];
  const crossImportRx = /(?:from\s+['"]|import\(\s*['"])(\.\.\/\.\.\/[^'"]+)['"]/g;
  const adapterPathRx = /['"](adapters\/(?!copilot-worker\/|shared\/)[a-zA-Z0-9._-]+\/[^'"]+)['"]/g;

  for (const sub of dirsToCheck) {
    const dir = path.join(COPILOT_DIR, sub);
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.mjs') && !file.endsWith('.js')) continue;
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      for (const m of text.matchAll(crossImportRx)) {
        if (!m[1].startsWith('../../shared/')) {
          violations.push(`adapters/copilot-worker/${sub}/${file}: ${m[1]}`);
        }
      }
      for (const m of text.matchAll(adapterPathRx)) {
        violations.push(`adapters/copilot-worker/${sub}/${file}: ${m[1]}`);
      }
    }
  }
  assert.deepEqual(violations, [], `Found disallowed cross-adapter references: ${violations.join(', ')}`);
});

test('buildCopilotWorkerRelease: packages adapters/shared modules cleanly', () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-cop-rel-'));
  try {
    const manifest = buildCopilotWorkerRelease({ repoRoot: REPO_ROOT, outDir: tmpOut });
    assert.equal(manifest.format, 'web-agent-hub-copilot-worker-manifest-v1');
    assert.ok(fs.existsSync(path.join(tmpOut, 'bundle.bin')));
    assert.ok(fs.existsSync(path.join(tmpOut, 'manifest.json')));
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});
