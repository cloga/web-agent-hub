import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  filterMergedLocalBranches,
  findNearRatchetFiles,
  formatEntropyReport,
} from '../audit-entropy.mjs';

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-entropy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(root, rel, content) {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

test('findNearRatchetFiles flags files at or above warnPct and sorts by utilization descending', (t) => {
  const root = makeFixture(t);
  writeFile(root, 'config/file-size-ratchet.json', JSON.stringify({
    maxDefaultLines: 100,
    ratchet: { 'scripts/big.mjs': 200 },
  }));
  writeFile(root, 'scripts/safe.mjs', 'a\n'.repeat(50));
  writeFile(root, 'scripts/near.mjs', 'a\n'.repeat(95));
  writeFile(root, 'scripts/big.mjs', 'a\n'.repeat(205));

  const res = findNearRatchetFiles(root, { warnPct: 95 });
  assert.equal(res.checked, 3);
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].file, 'scripts/big.mjs');
  assert.equal(res.items[0].overCeiling, true);
  assert.equal(res.items[1].file, 'scripts/near.mjs');
  assert.equal(res.items[1].overCeiling, false);
});

test('filterMergedLocalBranches excludes main, master, and current branch', () => {
  const result = filterMergedLocalBranches(
    ['main', 'master', 'feat/current', 'feat/old-pr', 'refs/heads/fix/done', 'feat/old-pr'],
    { currentBranch: 'feat/current' },
  );
  assert.deepEqual(result, ['feat/old-pr', 'fix/done']);
});

test('formatEntropyReport renders concise summary for clean and dirty reports', () => {
  const clean = formatEntropyReport({
    ok: true,
    issueCount: 0,
    worktrees: { total: 1, extra: [], warning: '' },
    mergedBranches: { baseRef: 'origin/main', branches: [], warning: '' },
    nearRatchet: { checked: 10, warnPct: 95, items: [] },
    brokenDocPaths: { checkedDocs: 4, checkedPaths: 20, missing: [] },
  });
  assert.match(clean, /Worktrees: OK/);
  assert.match(clean, /Doc path references: OK/);

  const dirty = formatEntropyReport({
    ok: false,
    issueCount: 2,
    worktrees: { total: 2, extra: [{ path: '/tmp/wt', branch: 'feat/old', prunable: false }], warning: '' },
    mergedBranches: { baseRef: 'origin/main', branches: ['feat/old'], warning: '' },
    nearRatchet: { checked: 10, warnPct: 95, items: [] },
    brokenDocPaths: { checkedDocs: 4, checkedPaths: 20, missing: [] },
  });
  assert.match(dirty, /npm run gc:worktrees/);
  assert.match(dirty, /git branch -d feat\/old/);
});
