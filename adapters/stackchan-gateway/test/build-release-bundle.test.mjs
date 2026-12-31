import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

import {
  buildGatewayBundle,
  discoverGatewayBundleFiles,
  GATEWAY_BUNDLE_FILES,
} from '../scripts/build-release.mjs';
import { unpackGatewayBundle } from '../src/supervisor.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GATEWAY_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function walkSrcMjsFiles(srcDir, relPrefix = 'src') {
  const results = [];
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'test') continue;
      results.push(...walkSrcMjsFiles(path.join(srcDir, entry.name), `${relPrefix}/${entry.name}`));
    } else if (entry.isFile() && entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs')) {
      results.push(`${relPrefix}/${entry.name}`);
    }
  }
  return results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

test('GATEWAY_BUNDLE_FILES and buildGatewayBundle auto-discover every src/**/*.mjs deterministically', () => {
  const expected = ['package.json', ...walkSrcMjsFiles(path.join(GATEWAY_DIR, 'src'))];
  assert.ok(Object.isFrozen(GATEWAY_BUNDLE_FILES));
  assert.deepEqual([...GATEWAY_BUNDLE_FILES], expected);
  assert.ok(GATEWAY_BUNDLE_FILES.every((p) => !p.includes('\\')));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/gatewayAudioRuntime.mjs'));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/gatewayDeviceSession.mjs'));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/visionWatch.mjs'));

  const bundle = buildGatewayBundle(REPO_ROOT);
  const payload = JSON.parse(zlib.gunzipSync(bundle.buffer).toString('utf8'));
  assert.equal(bundle.fileCount, expected.length);
  assert.deepEqual(Object.keys(payload.files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), expected);
  assert.match(payload.files['src/photoPose.mjs'] || '', /export const PHOTO_POSE_CATALOG/);
  assert.match(payload.files['src/voiceprintDiarization.mjs'] || '', /export async function extractVoiceprintSegments/);
  assert.match(payload.files['src/gameCompanion.mjs'] || '', /export function createGameCompanion/);
});

test('discoverGatewayBundleFiles strictly excludes test/ directories, *.test.mjs, and non-mjs files', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-discover-'));
  try {
    fs.mkdirSync(path.join(tmpRoot, 'src', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'src', 'test'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'test'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'package.json'), '{"version":"1.2.3"}\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'src', 'index.mjs'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'src', 'nested', 'helper.mjs'), 'export const n = 1;\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'src', 'index.test.mjs'), 'throw new Error("excluded");\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'src', 'nested', 'helper.test.mjs'), 'throw new Error("excluded");\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'src', 'test', 'fixture.mjs'), 'throw new Error("excluded");\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'test', 'root.test.mjs'), 'throw new Error("excluded");\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'src', 'notes.txt'), 'ignored\n', 'utf8');

    const files = discoverGatewayBundleFiles(tmpRoot);
    assert.deepEqual(files, [
      'package.json',
      'src/index.mjs',
      'src/nested/helper.mjs',
    ]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('unpacked built gateway bundle cleanly imports src/index.mjs without ERR_MODULE_NOT_FOUND', async () => {
  const bundle = buildGatewayBundle(REPO_ROOT);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-bundle-import-'));
  try {
    const unpacked = unpackGatewayBundle(bundle.buffer, tmpRoot);
    assert.equal(unpacked.fileCount, GATEWAY_BUNDLE_FILES.length);
    const entryUrl = pathToFileURL(path.join(tmpRoot, 'src', 'index.mjs')).href;
    const mod = await import(entryUrl);
    assert.equal(typeof mod.runCli, 'function');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
