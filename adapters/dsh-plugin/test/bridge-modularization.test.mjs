import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as bridge from '../../shared/bridge.mjs';

test('shared bridge keeps the same public exports', () => {
  assert.deepEqual(Object.keys(bridge), [
    'WebAgentHubBridge',
    'buildPeerMessagePrompt',
    'resolveTurnQueueKey',
  ]);
  for (const binding of Object.values(bridge)) assert.equal(typeof binding, 'function');
});

test('shared bridge stays below the post-extraction line ceiling', () => {
  const maxLines = 4_000;
  const source = readFileSync(new URL('../../shared/bridge.mjs', import.meta.url), 'utf8');
  const lines = source.replace(/\r?\n$/, '').split(/\r?\n/).length;
  assert.ok(lines <= maxLines, `shared/bridge.mjs has ${lines} lines (max ${maxLines}); keep domain code in shared/bridge/`);
});
