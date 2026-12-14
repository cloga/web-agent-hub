import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAskReadScope } from '../../shared/ask-read-scope.mjs';

test('ask tools expose only the requested workspace paths', async (t) => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'ask-scope-'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const root = path.join(fixture, 'repo');
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.mkdir(path.join(root, 'other-repo'));
  await fs.mkdir(path.join(fixture, 'peer'));
  await fs.writeFile(path.join(root, 'src', 'index.txt'), 'synthetic');
  await fs.writeFile(path.join(root, 'other-repo', 'private.txt'), 'synthetic peer');
  await fs.symlink(path.join(fixture, 'peer'), path.join(root, 'src', 'link'), 'junction');
  const scope = await createAskReadScope(root, ['src'], [path.join(root, 'other-repo')]);
  assert.equal((await scope.read('src/index.txt')).text, 'synthetic');
  assert.deepEqual((await scope.list('src')).entries, ['index.txt']);
  for (const value of ['../peer', 'src/../other-repo/private.txt', 'src/link', 'src/index.txt:stream', root, 'other-repo/private.txt']) {
    await assert.rejects(scope.read(value), /scope/i);
  }
  const whole = await createAskReadScope(root, ['.'], [path.join(root, 'other-repo')]);
  await assert.rejects(whole.read('other-repo/private.txt'), /scope/i);
  assert.deepEqual((await whole.list('.')).entries, ['src']);
});
