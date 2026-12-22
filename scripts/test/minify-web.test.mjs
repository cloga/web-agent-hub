import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { stampWebAssetHashes } from '../configure-swa-deployment.mjs';

const script = fileURLToPath(new URL('../minify-web.mjs', import.meta.url));
const source = new URL('../../web/app.js', import.meta.url);
const skip = (() => {
  try {
    createRequire(import.meta.url).resolve('esbuild');
    return false;
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return 'Run npm ci and npm run test:minify-web for the deployment-only dependency.';
  }
})();

async function stage(t, original) {
  const dir = await mkdtemp(join('node_modules', '.test-minify-web-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = join(dir, 'app.js');
  await writeFile(app, original);
  return { dir, app };
}

function minify(dir) {
  const { status, stderr } = spawnSync(process.execPath, [script, '--web-dir', dir], { encoding: 'utf8' });
  assert.equal(status, 0, stderr);
}

test('minifying never defaults to the source checkout', () => {
  const { status, stderr } = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.notEqual(status, 0);
  assert.match(stderr, /Usage: .* --web-dir /);
});

test('minifies staged app.js deterministically and fingerprints its smaller deployment bytes', { skip }, async (t) => {
  const original = await readFile(source);
  const { dir, app } = await stage(t, original);
  const html = '<script src="/app.js" defer></script>';
  const index = join(dir, 'index.html');
  await writeFile(index, html);
  minify(dir);
  const minified = await readFile(app);
  const { dir: repeatedDir, app: repeatedApp } = await stage(t, original);
  minify(repeatedDir);
  assert.deepEqual(await readFile(repeatedApp), minified);
  assert.deepEqual(await readFile(source), original);
  assert.equal(await readFile(index, 'utf8'), html);
  new Script(minified.toString('utf8'), { filename: 'app.js' });

  const raw = [original.length, minified.length];
  const gzip = [gzipSync(original).length, gzipSync(minified).length];
  t.diagnostic(`Decoded: ${raw.join(' → ')} bytes; gzip: ${gzip.join(' → ')} bytes`);
  assert.ok(raw[1] <= raw[0] * 0.75, 'decoded app.js should shrink by at least 25%');
  assert.ok(gzip[1] <= gzip[0], 'gzipped app.js should not grow');

  const hash = createHash('sha256').update(minified).digest('hex').slice(0, 12);
  assert.equal(stampWebAssetHashes(html, () => minified), `<script src="/app.js?v=${hash}" defer></script>`);
});

test('deployment output preserves top-level classic-script bindings and legal comments', { skip }, async (t) => {
  const original = '/*! @license Fixture */\nvar publicValue = 41;\nfunction publicFunction() { return publicValue + 1; }\n';
  const { dir, app } = await stage(t, original);
  minify(dir);
  const output = await readFile(app, 'utf8');
  assert.match(output, /\/\*! @license Fixture \*\//);
  const globals = {};
  new Script(output).runInNewContext(globals);
  assert.equal(globals.publicFunction(), 42);
});
