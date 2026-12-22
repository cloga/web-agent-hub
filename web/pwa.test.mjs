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

test('staticwebapp.config.json serves /sw.js with no-cache and excludes PWA assets from SPA fallback', () => {
  const config = JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'staticwebapp.config.json'), 'utf8'));
  const swRoute = config.routes.find((r) => r.route === '/sw.js');
  assert.equal(swRoute?.headers?.['Cache-Control'], 'no-cache');
  const exclude = config.navigationFallback?.exclude || [];
  assert.ok(exclude.includes('/sw.js'), 'navigationFallback.exclude must include /sw.js');
  assert.ok(exclude.includes('/icons/*'), 'navigationFallback.exclude must include /icons/*');
  assert.equal(config.mimeTypes?.['.png'], 'image/png');
  assert.equal(config.mimeTypes?.['.svg'], 'image/svg+xml');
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
