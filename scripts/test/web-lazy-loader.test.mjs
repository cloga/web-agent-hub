import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const lazyLoaderSrc = fs.readFileSync(path.join(ROOT, 'web', 'lazy-loader.js'), 'utf8');
const codeHighlightSrc = fs.readFileSync(path.join(ROOT, 'web', 'code-highlight.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');

test('web/index.html declares game-room scripts as lazy-loaded in dependency order', () => {
  const lazyMatches = [...indexHtml.matchAll(/<script\s+type="text\/x-lazy-script"\s+data-lazy-group="game-room"\s+src="([^"]+)"><\/script>/g)]
    .map((m) => m[1]);
  assert.deepEqual(lazyMatches, [
    '/game-characters.js',
    '/game-audio-controls.js',
    '/werewolf-audio.js',
    '/werewolf-stage.js',
    '/werewolf.js',
    '/sandbox-rpg.js',
    '/cabin-auction.js',
    '/game-room.js',
  ]);
});

test('GameCharacters resolves existing transparent PNG character sprites for Werewolf and personas', () => {
  const src = fs.readFileSync(path.join(ROOT, 'web', 'game-characters.js'), 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(src, sandbox);
  const { resolveSpriteUrl, PERSONA_SPRITES, WEREWOLF_ROLE_SPRITES } = sandbox.window.GameCharacters;
  const allUrls = new Set([
    ...Object.values(PERSONA_SPRITES),
    ...Object.values(WEREWOLF_ROLE_SPRITES),
    resolveSpriteUrl({ gameType: 'werewolf' }),
  ]);
  assert.equal(allUrls.size, 12);
  for (const url of allUrls) {
    const filePath = path.join(ROOT, 'web', url.replace(/^\//, ''));
    const bytes = fs.readFileSync(filePath);
    assert.equal(bytes.subarray(0, 4).toString('hex'), '89504e47', `${url} must be a valid PNG`);
  }
  assert.equal(resolveSpriteUrl({ gameType: 'werewolf', role: 'wolf' }), '/assets/characters/ww-wolf.png');
  assert.equal(resolveSpriteUrl({ gameType: 'werewolf', role: '' }), '/assets/characters/ww-mystery.png');
  assert.equal(resolveSpriteUrl({ personaKey: '逻辑派' }), '/assets/characters/persona-logic.png');
});

test('HubLazyLoader loads scripts sequentially, caches success, and clears cache on failure', async () => {
  const appended = [];
  let failNext = false;
  const fakeWindow = {};
  const fakeDoc = {
    querySelectorAll(selector) {
      if (!selector.includes('game-room')) return [];
      return [
        { getAttribute: () => '/a.js?v=111111111111' },
        { getAttribute: () => '/b.js?v=222222222222' },
      ];
    },
    createElement() {
      const listeners = {};
      return {
        src: '',
        async: true,
        addEventListener(type, fn) { listeners[type] = fn; },
        _listeners: listeners,
      };
    },
    head: {
      appendChild(el) {
        appended.push(el.src);
        queueMicrotask(() => {
          if (failNext) {
            failNext = false;
            el._listeners.error?.();
          } else {
            el._listeners.load?.();
          }
        });
      },
    },
  };

  vm.runInNewContext(lazyLoaderSrc, { window: fakeWindow, document: fakeDoc });

  // First attempt fails -> cache is cleared so retry works
  failNext = true;
  await assert.rejects(() => fakeWindow.HubLazyLoader.loadGroup('game-room'), /Failed to load script/);
  assert.equal(fakeWindow.HubLazyLoader.isGroupLoaded('game-room'), false);

  // Retry succeeds and loads in exact sequential order
  appended.length = 0;
  await fakeWindow.HubLazyLoader.loadGroup('game-room');
  assert.deepEqual(appended, ['/a.js?v=111111111111', '/b.js?v=222222222222']);
  assert.equal(fakeWindow.HubLazyLoader.isGroupLoaded('game-room'), true);

  // Subsequent call uses cache without re-appending scripts
  await fakeWindow.HubLazyLoader.loadGroup('game-room');
  assert.equal(appended.length, 2);
});

test('HubCodeHighlight formats language labels cleanly', () => {
  const fakeWindow = {};
  vm.runInNewContext(codeHighlightSrc, { window: fakeWindow, document: {} });
  assert.equal(fakeWindow.HubCodeHighlight.formatCodeLangLabel('js'), 'JavaScript');
  assert.equal(fakeWindow.HubCodeHighlight.formatCodeLangLabel('ps1'), 'PowerShell');
  assert.equal(fakeWindow.HubCodeHighlight.formatCodeLangLabel(''), 'TEXT');
});
