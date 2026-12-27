import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const picker = require('../../web/model-picker.js');

test('isNonChatModel flags 3D, image, video, embedding, and audio models while preserving chat models', () => {
  for (const id of [
    'volcengine/doubao-seed3d-2-0-260328',
    'volcengine/hitem3d-2-0-251223',
    'volcengine/hyper3d-gen2-260112',
    'openai/text-embedding-3-large',
    'openai/dall-e-3',
    'openai/whisper-1',
    'volcengine/doubao-seedream-3-0-t2i-250415',
  ]) {
    assert.equal(picker.isNonChatModel(id), true, `expected non-chat: ${id}`);
  }
  for (const id of [
    'github-copilot/gemini-4-neon',
    'github-copilot/gpt-6.1-sol',
    'volcengine/doubao-seed-2-1-pro-260628',
    'volcengine/qwen3-32b-20250429',
    'volcengine/deepseek-v4-1-flash-261214',
  ]) {
    assert.equal(picker.isNonChatModel(id), false, `expected chat model: ${id}`);
  }
});

test('classifyModels folds older dated snapshots within the same provider without cross-provider dedup', () => {
  const models = [
    { id: 'volcengine/doubao-seed-character-260628', label: 'doubao-seed-character-260628', group: 'volcengine' },
    { id: 'volcengine/doubao-seed-character-251128', label: 'doubao-seed-character-251128', group: 'volcengine' },
    { id: 'volcengine/doubao-seed-2-0-pro-260215', label: 'doubao-seed-2-0-pro-260215', group: 'volcengine' },
    { id: 'volcengine/doubao-seed-2-0-pro-260501', label: 'doubao-seed-2-0-pro-260501', group: 'volcengine' },
    { id: 'volcengine/hitem3d-2-0-251223', label: 'hitem3d-2-0-251223', group: 'volcengine' },
    // Same model name under two different providers must NEVER be deduplicated across providers
    { id: 'volcengine/deepseek-v4-1-flash-261214', label: 'deepseek-v4-1-flash-261214', group: 'volcengine' },
    { id: 'deepseek/deepseek-v4-1-flash-261214', label: 'deepseek-v4-1-flash-261214', group: 'deepseek' },
    { id: 'deepseek/deepseek-v4-1-flash-251001', label: 'deepseek-v4-1-flash-251001', group: 'deepseek' },
  ];

  const classified = picker.classifyModels(models, { selectedId: 'volcengine/doubao-seed-2-0-pro-260215' });
  const byId = new Map(classified.map((m) => [m.id, m]));

  assert.equal(byId.get('volcengine/doubao-seed-character-260628').hiddenByDefault, false);
  assert.equal(byId.get('volcengine/doubao-seed-character-251128').staleSnapshot, true);
  assert.equal(byId.get('volcengine/doubao-seed-character-251128').hiddenByDefault, true);

  // Currently selected stale snapshot stays visible by default
  assert.equal(byId.get('volcengine/doubao-seed-2-0-pro-260215').staleSnapshot, true);
  assert.equal(byId.get('volcengine/doubao-seed-2-0-pro-260215').hiddenByDefault, false);
  assert.equal(byId.get('volcengine/doubao-seed-2-0-pro-260501').hiddenByDefault, false);

  // Non-chat hidden by default
  assert.equal(byId.get('volcengine/hitem3d-2-0-251223').nonChat, true);
  assert.equal(byId.get('volcengine/hitem3d-2-0-251223').hiddenByDefault, true);

  // Cross-provider entries both remain visible while older snapshot inside deepseek folds
  assert.equal(byId.get('volcengine/deepseek-v4-1-flash-261214').hiddenByDefault, false);
  assert.equal(byId.get('deepseek/deepseek-v4-1-flash-261214').hiddenByDefault, false);
  assert.equal(byId.get('deepseek/deepseek-v4-1-flash-251001').staleSnapshot, true);
  assert.equal(byId.get('deepseek/deepseek-v4-1-flash-251001').hiddenByDefault, true);
});

test('matchesSearch supports multi-token matching across provider and model name', () => {
  const item = { id: 'volcengine/doubao-seed-2-1-pro-260628', label: 'doubao-seed-2-1-pro-260628', group: 'volcengine' };
  assert.equal(picker.matchesSearch(item, ''), true);
  assert.equal(picker.matchesSearch(item, 'volc pro'), true);
  assert.equal(picker.matchesSearch(item, '2-1 260628'), true);
  assert.equal(picker.matchesSearch(item, 'volc lite'), false);
});

test('recordRecentModel and toggleFavoriteModel persist deduplicated bounded lists', () => {
  const map = new Map();
  const storage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };

  for (const id of ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm2']) {
    picker.recordRecentModel(storage, id);
  }
  assert.deepEqual(JSON.parse(map.get(picker.RECENTS_KEY)), ['m2', 'm6', 'm5', 'm4', 'm3']);

  assert.deepEqual(picker.toggleFavoriteModel(storage, 'm1'), ['m1']);
  assert.deepEqual(picker.toggleFavoriteModel(storage, 'm2'), ['m2', 'm1']);
  assert.deepEqual(picker.toggleFavoriteModel(storage, 'm1'), ['m2']);
});

test('web/index.html loads model-picker assets cleanly without ?v= and model-picker.js has zero HTML sinks', () => {
  const html = fs.readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('<link rel="stylesheet" href="/model-picker.css" />'));
  assert.ok(html.includes('<script src="/model-picker.js" defer></script>'));
  const js = fs.readFileSync(new URL('../../web/model-picker.js', import.meta.url), 'utf8');
  assert.doesNotMatch(js, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
});
