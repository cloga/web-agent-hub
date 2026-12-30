import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const WEB_DIR = path.dirname(fileURLToPath(import.meta.url));
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.ok(buf.length >= 24, `${filePath} must be at least 24 bytes`);
  assert.deepEqual(buf.subarray(0, 8), PNG_SIG, `${filePath} must have a valid PNG signature`);
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', `${filePath} must start with IHDR chunk`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function loadScriptInSandbox(fileName, extraGlobals = {}) {
  const src = fs.readFileSync(path.join(WEB_DIR, fileName), 'utf8');
  const sandbox = {
    URL,
    Response,
    Promise,
    Set,
    Map,
    ...extraGlobals,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox, { filename: fileName });
  return sandbox;
}

function createFakeEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    dispatch(type, event = {}) {
      for (const fn of (listeners.get(type) || []).slice()) fn(event);
    },
  };
}

function createFakeButton() {
  const classes = new Set(['footer-icon-btn', 'hidden']);
  const target = createFakeEventTarget();
  return {
    disabled: true,
    classList: {
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
      },
    },
    addEventListener: target.addEventListener,
    click: () => target.dispatch('click'),
  };
}

test('manifest.webmanifest defines full PWA installability metadata and valid icon assets', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.id, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.ok(String(manifest.start_url).startsWith('/'));
  assert.ok(Array.isArray(manifest.launch_handler?.client_mode));
  assert.ok(manifest.launch_handler.client_mode.includes('focus-existing'));
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 4);

  const hasIcon = (sizes, purpose) => manifest.icons.some(
    (icon) => icon.sizes === sizes && icon.purpose === purpose && icon.type === 'image/png',
  );
  assert.ok(hasIcon('192x192', 'any'), 'manifest must include 192x192 any PNG icon');
  assert.ok(hasIcon('512x512', 'any'), 'manifest must include 512x512 any PNG icon');
  assert.ok(hasIcon('192x192', 'maskable'), 'manifest must include 192x192 maskable PNG icon');
  assert.ok(hasIcon('512x512', 'maskable'), 'manifest must include 512x512 maskable PNG icon');

  for (const icon of manifest.icons) {
    const rel = String(icon.src || '').replace(/^\/+/, '');
    const full = path.join(WEB_DIR, rel);
    assert.ok(fs.existsSync(full), `missing icon asset: ${icon.src}`);
    if (icon.type === 'image/png') {
      const [w, h] = icon.sizes.split('x').map(Number);
      assert.deepEqual(readPngDimensions(full), { width: w, height: h }, `PNG dimensions mismatch for ${icon.src}`);
    }
  }

  const appleIcon = path.join(WEB_DIR, 'icons', 'apple-touch-icon.png');
  assert.deepEqual(readPngDimensions(appleIcon), { width: 180, height: 180 });
});

test('staticwebapp.config.json serves /sw.js with no-cache, configures /preview-sandbox.html isolated CSP, and excludes PWA/sandbox assets from SPA fallback', () => {
  const config = JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'staticwebapp.config.json'), 'utf8'));
  const swRoute = config.routes.find((r) => r.route === '/sw.js');
  assert.equal(swRoute?.headers?.['Cache-Control'], 'no-cache');
  const sandboxRoute = config.routes.find((r) => r.route === '/preview-sandbox.html');
  assert.ok(sandboxRoute, 'must configure dedicated route headers for /preview-sandbox.html');
  assert.equal(sandboxRoute.headers?.['X-Frame-Options'], '');
  assert.equal(sandboxRoute.headers?.['Referrer-Policy'], 'no-referrer');
  assert.match(sandboxRoute.headers?.['Content-Security-Policy'] || '', /connect-src 'none'/);
  assert.match(sandboxRoute.headers?.['Content-Security-Policy'] || '', /form-action 'none'/);
  assert.match(sandboxRoute.headers?.['Content-Security-Policy'] || '', /frame-ancestors 'self'/);
  const exclude = config.navigationFallback?.exclude || [];
  assert.ok(exclude.includes('/sw.js'), 'navigationFallback.exclude must include /sw.js');
  assert.ok(exclude.includes('/preview-sandbox.html'), 'navigationFallback.exclude must include /preview-sandbox.html');
  assert.ok(exclude.includes('/icons/*'), 'navigationFallback.exclude must include /icons/*');
  assert.equal(config.mimeTypes?.['.png'], 'image/png');
  assert.equal(config.mimeTypes?.['.svg'], 'image/svg+xml');
});

test('sw.js races navigation fetch against 4000ms timeout and falls back to cached app shell on slow/offline networks', async () => {
  const sandbox = loadScriptInSandbox('sw.js', { setTimeout, clearTimeout });
  const { NAV_TIMEOUT_MS, SHELL_URL, PRECACHE_URLS, handleNavigationRequest } = sandbox.__HubPwaSw;
  assert.equal(NAV_TIMEOUT_MS, 4000);
  assert.equal(SHELL_URL, '/index.html');
  assert.ok(PRECACHE_URLS.includes('/index.html'), 'PRECACHE_URLS must include /index.html shell');
  assert.ok(PRECACHE_URLS.includes('/theme-init.js'), 'PRECACHE_URLS must include /theme-init.js');

  const store = new Map();
  const fakeCaches = {
    async open() {
      return {
        async put(k, v) { store.set(typeof k === 'string' ? k : k.url, v); },
        async match(k) {
          const hit = store.get(typeof k === 'string' ? k : k.url);
          return hit ? hit.clone() : undefined;
        },
      };
    },
  };

  // 1. Fast network response wins and refreshes cached shell
  const freshHtml = new Response('<!doctype html><html><body>fresh</body></html>', {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
  const res1 = await handleNavigationRequest({ url: 'https://manifest.example/', mode: 'navigate' }, {
    fetchImpl: async () => freshHtml.clone(),
    cachesApi: fakeCaches,
    timeoutMs: 80,
  });
  assert.equal(res1.status, 200);
  assert.match(await res1.text(), /fresh/);
  assert.ok(store.has('/index.html'), 'successful HTML navigation must update cached shell');

  // 2. Stalled network past timeout immediately returns cached app shell (does not hang)
  let releaseSlow;
  const slowFetch = () => new Promise((resolve) => { releaseSlow = resolve; });
  const started = Date.now();
  const res2 = await handleNavigationRequest({ url: 'https://manifest.example/?session=s1', mode: 'navigate' }, {
    fetchImpl: slowFetch,
    cachesApi: fakeCaches,
    timeoutMs: 40,
  });
  const elapsed = Date.now() - started;
  assert.equal(res2.status, 200);
  assert.match(await res2.text(), /fresh/);
  assert.ok(elapsed < 2000, `expected fast fallback to cached shell, took ${elapsed}ms`);
  releaseSlow?.(new Response('late', { status: 200, headers: { 'Content-Type': 'text/html' } }));

  // 3. Offline with empty cache returns 503 offline HTML
  const emptyCaches = { async open() { return { async put() {}, async match() { return undefined; } }; } };
  const res3 = await handleNavigationRequest({ url: 'https://manifest.example/', mode: 'navigate' }, {
    fetchImpl: async () => { throw new TypeError('Failed to fetch'); },
    cachesApi: emptyCaches,
    timeoutMs: 40,
  });
  assert.equal(res3.status, 503);
  assert.match(await res3.text(), /当前网络已断开/);

  // 4. Regression (P1 #2): Stalled network + empty cache MUST return 503 immediately at timeout (never hang)
  const stalledStart = Date.now();
  const res4 = await handleNavigationRequest({ url: 'https://manifest.example/', mode: 'navigate' }, {
    fetchImpl: () => new Promise(() => {}),
    cachesApi: emptyCaches,
    timeoutMs: 35,
  });
  const stalledElapsed = Date.now() - stalledStart;
  assert.equal(res4.status, 503);
  assert.ok(stalledElapsed < 2000, `stalled navigation with empty cache must not hang (took ${stalledElapsed}ms)`);

  // 5. Regression (P1 #3): /theme-init.js?v=<hash> is handled by SW and falls back to cached /theme-init.js on stall
  const { shouldHandleRequest, handleShellAssetRequest } = sandbox.__HubPwaSw;
  assert.equal(shouldHandleRequest({ method: 'GET', url: 'https://manifest.example/theme-init.js?v=0123456789ab', mode: 'no-cors' }, 'https://manifest.example'), true);
  const assetStore = new Map([['/theme-init.js', new Response('/* cached theme-init */', { status: 200, headers: { 'Content-Type': 'text/javascript' } })]]);
  const assetCaches = {
    async open() {
      return {
        async put(k, v) { assetStore.set(typeof k === 'string' ? k : k.url, v); },
        async match(k) {
          const hit = assetStore.get(typeof k === 'string' ? k : k.url);
          return hit ? hit.clone() : undefined;
        },
      };
    },
  };
  const assetRes = await handleShellAssetRequest({ url: 'https://manifest.example/theme-init.js?v=0123456789ab' }, {
    fetchImpl: () => new Promise(() => {}),
    cachesApi: assetCaches,
    timeoutMs: 30,
  });
  assert.equal(assetRes.status, 200);
  assert.match(await assetRes.text(), /cached theme-init/);
});

test('theme-init.js synchronously applies saved dark/light theme and meta theme-color before first paint', () => {
  const indexHtml = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  const themeScriptIdx = indexHtml.indexOf('<script src="/theme-init.js"></script>');
  const stylesLinkIdx = indexHtml.indexOf('<link rel="stylesheet" href="/styles.css"');
  assert.ok(themeScriptIdx > 0, 'web/index.html must include synchronous <script src="/theme-init.js"></script>');
  assert.ok(themeScriptIdx < stylesLinkIdx, 'theme-init.js must execute before /styles.css to prevent dark-mode flash');

  const runThemeInit = ({ savedTheme = null, prefersDark = false } = {}) => {
    const htmlAttrs = {};
    const metaAttrs = { content: '#F6F7F9' };
    const doc = {
      documentElement: {
        setAttribute(k, v) { htmlAttrs[k] = String(v); },
        getAttribute(k) { return htmlAttrs[k] ?? null; },
      },
      querySelector(sel) {
        return sel.includes('theme-color') ? {
          setAttribute(k, v) { metaAttrs[k] = String(v); },
          getAttribute(k) { return metaAttrs[k] ?? null; },
        } : null;
      },
    };
    const sandbox = loadScriptInSandbox('theme-init.js', {
      document: doc,
      localStorage: { getItem: (k) => (k === 'hub_last_theme_v1' ? savedTheme : null) },
      matchMedia: () => ({ matches: prefersDark }),
      window: {},
    });
    return { htmlAttrs, metaAttrs, api: sandbox.window.HubThemeInit };
  };

  const darkSaved = runThemeInit({ savedTheme: 'tech', prefersDark: false });
  assert.equal(darkSaved.htmlAttrs['data-theme'], 'tech');
  assert.equal(darkSaved.htmlAttrs['data-color-mode'], 'dark');
  assert.equal(darkSaved.metaAttrs.content, '#141517');

  const playfulSaved = runThemeInit({ savedTheme: 'playful', prefersDark: true });
  assert.equal(playfulSaved.htmlAttrs['data-theme'], 'playful');
  assert.equal(playfulSaved.htmlAttrs['data-color-mode'], 'light');
  assert.equal(playfulSaved.metaAttrs.content, '#FAF7F2');

  const osDarkFirstVisit = runThemeInit({ savedTheme: null, prefersDark: true });
  assert.equal(osDarkFirstVisit.htmlAttrs['data-theme'], undefined, 'first visit without saved theme preserves CSS media fallback & role default');
  assert.equal(osDarkFirstVisit.htmlAttrs['data-color-mode'], 'dark');
  assert.equal(osDarkFirstVisit.metaAttrs.content, '#141517');
});

test('sw.js bypasses API, auth, releases, embed, non-GET, and cross-origin requests', () => {
  const sandbox = loadScriptInSandbox('sw.js');
  const { shouldHandleRequest, createOfflineResponse } = sandbox.__HubPwaSw;
  const origin = 'https://manifest.example';

  assert.equal(shouldHandleRequest({ method: 'GET', url: `${origin}/`, mode: 'navigate' }, origin), true);
  assert.equal(shouldHandleRequest({ method: 'GET', url: `${origin}/manifest.webmanifest`, mode: 'cors' }, origin), true);
  assert.equal(shouldHandleRequest({ method: 'GET', url: `${origin}/icons/icon-192.png`, mode: 'no-cors' }, origin), true);

  assert.equal(shouldHandleRequest({ method: 'GET', url: `${origin}/api/sessions`, mode: 'cors' }, origin), false);
  assert.equal(shouldHandleRequest({ method: 'GET', url: `${origin}/.auth/login/github`, mode: 'navigate' }, origin), false);
  assert.equal(shouldHandleRequest({ method: 'GET', url: `${origin}/releases/dsh-plugin/manifest.json`, mode: 'cors' }, origin), false);
  assert.equal(shouldHandleRequest({ method: 'GET', url: `${origin}/embed`, mode: 'navigate' }, origin), false);
  assert.equal(shouldHandleRequest({ method: 'GET', url: `${origin}/embed.html`, mode: 'navigate' }, origin), false);
  assert.equal(shouldHandleRequest({ method: 'GET', url: `${origin}/sw.js`, mode: 'same-origin' }, origin), false);
  assert.equal(shouldHandleRequest({ method: 'POST', url: `${origin}/`, mode: 'navigate' }, origin), false);
  assert.equal(shouldHandleRequest({ method: 'GET', url: 'https://other.example/icons/icon-192.png', mode: 'no-cors' }, origin), false);

  const offline = createOfflineResponse();
  assert.equal(offline.status, 503);
  assert.match(offline.headers.get('content-type') || '', /text\/html/);
});

test('pwa.js registers /sw.js, wires beforeinstallprompt/appinstalled, and skips embed or standalone modes', async () => {
  const sandbox = loadScriptInSandbox('pwa.js');
  const { initPwa } = sandbox.HubPwa;

  // Normal web mode: registers SW and toggles install button on beforeinstallprompt
  const winEvents = createFakeEventTarget();
  const registrations = [];
  const win = {
    location: { pathname: '/' },
    navigator: {
      serviceWorker: {
        register: async (url, opts) => { registrations.push({ url, opts }); },
      },
    },
    matchMedia: () => ({ matches: false }),
    addEventListener: winEvents.addEventListener,
  };
  const button = createFakeButton();
  const doc = { readyState: 'complete', getElementById: (id) => (id === 'pwa-install-btn' ? button : null) };
  const ctrl = initPwa({ win, doc });

  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].url, '/sw.js');
  assert.equal(registrations[0].opts.updateViaCache, 'none');
  assert.equal(button.classList.contains('hidden'), true);

  let prevented = false;
  let prompted = false;
  winEvents.dispatch('beforeinstallprompt', {
    preventDefault: () => { prevented = true; },
    prompt: async () => { prompted = true; },
    userChoice: Promise.resolve({ outcome: 'accepted' }),
  });
  assert.equal(prevented, true);
  assert.equal(ctrl.canInstall(), true);
  assert.equal(button.classList.contains('hidden'), false);
  assert.equal(button.disabled, false);

  const accepted = await ctrl.promptInstall();
  assert.equal(prompted, true);
  assert.equal(accepted, true);
  assert.equal(button.classList.contains('hidden'), true);
  assert.equal(button.disabled, true);

  // Embed mode: never registers SW and never shows install button
  const embedEvents = createFakeEventTarget();
  const embedRegs = [];
  const embedBtn = createFakeButton();
  initPwa({
    win: {
      location: { pathname: '/embed' },
      navigator: { serviceWorker: { register: async (url) => { embedRegs.push(url); } } },
      matchMedia: () => ({ matches: false }),
      addEventListener: embedEvents.addEventListener,
    },
    doc: { readyState: 'complete', getElementById: () => embedBtn },
  });
  assert.equal(embedRegs.length, 0);
  assert.equal(embedBtn.classList.contains('hidden'), true);

  // Standalone mode: keeps install button hidden even if beforeinstallprompt fires
  const standaloneEvents = createFakeEventTarget();
  const standaloneBtn = createFakeButton();
  initPwa({
    win: {
      location: { pathname: '/' },
      navigator: { standalone: true },
      matchMedia: () => ({ matches: true }),
      addEventListener: standaloneEvents.addEventListener,
    },
    doc: { readyState: 'complete', getElementById: () => standaloneBtn },
  });
  standaloneEvents.dispatch('beforeinstallprompt', {
    preventDefault: () => {},
    prompt: async () => {},
    userChoice: Promise.resolve({ outcome: 'dismissed' }),
  });
  assert.equal(standaloneBtn.classList.contains('hidden'), true);
});
