import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  extractRepoPathReferences,
  findBrokenDocPaths,
  verifyDocPathReferences,
} from '../lib/doc-path-guardrails.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-doc-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(root, rel, content) {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

test('extractRepoPathReferences extracts repo files/dirs and ignores URLs, globs, and placeholders', () => {
  const md = [
    'See [formula](docs/research/example.md#section) and [external](https://example.com/web/app.js).',
    'Run `node scripts/agent-risk-tier.mjs --json` or inspect `adapters/shared/` and `AGENTS.md`.',
    'Ignore globs like `web/**`, placeholders like `docs/YYYY-topic.md`, `<hub-url>/web/app.js`, and `/web/index.html`.',
    '```js',
    'const ignored = `scripts/does-not-exist.mjs`;',
    '```',
  ].join('\n');

  assert.deepEqual(extractRepoPathReferences(md), [
    'AGENTS.md',
    'adapters/shared/',
    'docs/research/example.md',
    'scripts/agent-risk-tier.mjs',
  ]);
});

test('verifyDocPathReferences passes when all referenced paths exist and fails with Fix guidance when drifted', (t) => {
  const root = makeFixture(t);
  writeFile(root, 'AGENTS.md', 'Check `api/src/lib/hostUpdates.js` and `adapters/shared/`.\n');
  writeFile(root, 'docs/architecture.md', 'See `scripts/audit-entropy.mjs`.\n');
  writeFile(root, '.github/instructions/web.instructions.md', 'Edit `web/index.html`.\n');
  writeFile(root, 'api/src/lib/hostUpdates.js', '// ok\n');
  writeFile(root, 'adapters/shared/bridge.mjs', '// ok\n');
  writeFile(root, 'scripts/audit-entropy.mjs', '// ok\n');
  writeFile(root, 'web/index.html', '<!doctype html>\n');

  const ok = verifyDocPathReferences(root);
  assert.equal(ok.checkedDocs, 3);
  assert.equal(ok.checkedPaths, 4);
  assert.equal(ok.missing.length, 0);

  writeFile(root, 'docs/architecture.md', 'See `scripts/removed-helper.mjs`.\n');
  const report = findBrokenDocPaths(root);
  assert.deepEqual(report.missing, [
    { doc: 'docs/architecture.md', ref: 'scripts/removed-helper.mjs', reason: 'not_found' },
  ]);

  assert.throws(() => verifyDocPathReferences(root), (err) => {
    assert.match(err.message, /scripts\/removed-helper\.mjs/);
    assert.match(err.message, /Fix:/);
    return true;
  });
});

test('real repository guarded docs have zero broken path references', () => {
  const res = verifyDocPathReferences(ROOT);
  assert.ok(res.checkedDocs >= 4, `expected at least 4 guarded docs, got ${res.checkedDocs}`);
  assert.ok(res.checkedPaths >= 15, `expected at least 15 checked paths, got ${res.checkedPaths}`);
});
