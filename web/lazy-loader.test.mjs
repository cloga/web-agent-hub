import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { readWebAssetReferences, stampWebAssetHashes } from '../scripts/configure-swa-deployment.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const lazyLoaderSrc = fs.readFileSync(path.join(ROOT, 'web', 'lazy-loader.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');

function createHarness({ styles = [], scripts = [], onAppend }) {
  const appended = [];
  const removed = [];
  const fakeWindow = {};
  const fakeDoc = {
    querySelectorAll(selector) {
      if (selector.startsWith('link[rel="x-lazy-stylesheet"]')) {
        return styles.map((href) => ({ getAttribute: (attr) => (attr === 'href' ? href : null) }));
      }
      if (selector.startsWith('script[type="text/x-lazy-script"]')) {
        return scripts.map((src) => ({ getAttribute: (attr) => (attr === 'src' ? src : null) }));
      }
      return [];
    },
    createElement(tag) {
      const listeners = {};
      const el = {
        tagName: String(tag).toUpperCase(),
        rel: '',
        href: '',
        src: '',
        async: true,
        addEventListener(type, fn) { listeners[type] = fn; },
        remove() { removed.push(el); },
        _fire(type) { listeners[type]?.(); },
      };
      return el;
    },
    head: {
      appendChild(el) {
        appended.push(el);
        onAppend?.(el, appended);
      },
    },
  };
  vm.runInNewContext(lazyLoaderSrc, { window: fakeWindow, document: fakeDoc });
  return { loader: fakeWindow.HubLazyLoader, appended, removed };
}

test('HubLazyLoader deduplicates concurrent loadGroup calls and loads scripts strictly sequentially', async () => {
  const events = [];
  let pendingScriptResolve = null;

  const { loader, appended } = createHarness({
    styles: ['/styles-game-play.css?v=aaaaaaaaaaaa'],
    scripts: ['/a.js?v=111111111111', '/b.js?v=222222222222', '/c.js?v=333333333333'],
    onAppend(el) {
      if (el.tagName === 'LINK') {
        assert.equal(el.rel, 'stylesheet');
        events.push(`css:${el.href}`);
        queueMicrotask(() => el._fire('load'));
        return;
      }
      assert.equal(el.async, false);
      events.push(`start:${el.src}`);
      pendingScriptResolve = () => {
        events.push(`done:${el.src}`);
        el._fire('load');
      };
    },
  });

  const p1 = loader.loadGroup('game-room');
  const p2 = loader.loadGroup('game-room');
  assert.strictEqual(p1, p2, 'concurrent calls must share the same Promise');

  // Only the stylesheet and the first script should be appended so far.
  assert.equal(appended.filter((el) => el.tagName === 'SCRIPT').length, 1);

  for (let i = 0; i < 3; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(pendingScriptResolve, `script ${i + 1} should be pending`);
    const finish = pendingScriptResolve;
    pendingScriptResolve = null;
    finish();
  }

  await p1;
  assert.equal(loader.isGroupLoaded('game-room'), true);
  assert.deepEqual(events.filter((e) => !e.startsWith('css:')), [
    'start:/a.js?v=111111111111',
    'done:/a.js?v=111111111111',
    'start:/b.js?v=222222222222',
    'done:/b.js?v=222222222222',
    'start:/c.js?v=333333333333',
    'done:/c.js?v=333333333333',
  ]);

  // Subsequent calls are no-ops.
  const countBefore = appended.length;
  await loader.loadGroup('game-room');
  assert.equal(appended.length, countBefore);
});

test('HubLazyLoader retries cleanly after partial failure without re-executing loaded assets', async () => {
  let failSecondScript = true;
  let failFirstStyle = true;

  const { loader, appended, removed } = createHarness({
    styles: ['/styles-game-play.css?v=aaaaaaaaaaaa', '/styles-werewolf-stage.css?v=bbbbbbbbbbbb'],
    scripts: ['/a.js?v=111111111111', '/b.js?v=222222222222', '/c.js?v=333333333333'],
    onAppend(el) {
      queueMicrotask(() => {
        if (el.tagName === 'LINK' && el.href.startsWith('/styles-game-play.css') && failFirstStyle) {
          failFirstStyle = false;
          el._fire('error');
          return;
        }
        if (el.tagName === 'SCRIPT' && el.src.startsWith('/b.js') && failSecondScript) {
          failSecondScript = false;
          el._fire('error');
          return;
        }
        el._fire('load');
      });
    },
  });

  await assert.rejects(() => loader.loadGroup('game-room'), /Failed to load (?:script|stylesheet)/);
  assert.equal(loader.isGroupLoaded('game-room'), false);
  assert.ok(removed.length >= 1, 'failed element should be removed from head');

  const appendedBeforeRetry = appended.length;
  await loader.loadGroup('game-room');
  assert.equal(loader.isGroupLoaded('game-room'), true);

  const retried = appended.slice(appendedBeforeRetry);
  const retriedSrcs = retried.map((el) => (el.tagName === 'LINK' ? el.href : el.src));
  assert.ok(!retriedSrcs.includes('/a.js?v=111111111111'), 'already-loaded script /a.js must not be re-executed on retry');
  assert.ok(!retriedSrcs.includes('/styles-werewolf-stage.css?v=bbbbbbbbbbbb'), 'already-loaded stylesheet must not be re-appended on retry');
  assert.ok(retriedSrcs.includes('/styles-game-play.css?v=aaaaaaaaaaaa'), 'failed stylesheet must be retried');
  assert.ok(retriedSrcs.includes('/b.js?v=222222222222'), 'failed script /b.js must be retried');
  assert.ok(retriedSrcs.includes('/c.js?v=333333333333'), 'remaining script /c.js must load after retry');
});

test('web/index.html defers Game Room scripts & stage stylesheets out of eager boot while preserving deploy-time asset hashing', () => {
  const lazyScripts = [
    'game-characters.js',
    'game-audio-controls.js',
    'werewolf-audio.js',
    'werewolf-stage.js',
    'werewolf.js',
    'sandbox-rpg.js',
    'cabin-auction.js',
    'game-room.js',
  ];
  const lazyStyles = [
    'styles-game-play.css',
    'styles-werewolf-stage.css',
    'styles-cabin-auction.css',
  ];

  for (const script of lazyScripts) {
    assert.doesNotMatch(
      indexHtml,
      new RegExp(`<script\\s+src="/${script.replace('.', '\\.')}"`),
      `${script} must not be eagerly loaded via <script src=...>`,
    );
    assert.match(
      indexHtml,
      new RegExp(`<script\\s+type="text/x-lazy-script"\\s+data-lazy-group="game-room"\\s+src="/${script.replace('.', '\\.')}"></script>`),
      `${script} must be declared in the game-room lazy group`,
    );
  }

  for (const css of lazyStyles) {
    assert.doesNotMatch(
      indexHtml,
      new RegExp(`<link\\s+rel="stylesheet"\\s+href="/${css.replace('.', '\\.')}"`),
      `${css} must not be eagerly loaded as render-blocking stylesheet`,
    );
    assert.match(
      indexHtml,
      new RegExp(`<link\\s+rel="x-lazy-stylesheet"\\s+data-lazy-group="game-room"\\s+href="/${css.replace('.', '\\.')}"\\s*/>`),
      `${css} must be declared in the game-room lazy stylesheet group`,
    );
  }

  const stamped = stampWebAssetHashes(indexHtml, (asset) => fs.readFileSync(path.join(ROOT, 'web', asset)));
  const refs = readWebAssetReferences(stamped);
  for (const asset of [...lazyScripts, ...lazyStyles]) {
    const match = refs.find((r) => r.asset === asset);
    assert.ok(match, `${asset} must still be discovered by readWebAssetReferences`);
    assert.match(match.url.searchParams.get('v') || '', /^[0-9a-f]{12}$/, `${asset} must receive a 12-hex deploy-time hash`);
  }
});
