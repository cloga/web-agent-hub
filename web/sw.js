'use strict';

const CACHE_NAME = 'manifest-pwa-v2';
const SHELL_URL = '/index.html';
const NAV_TIMEOUT_MS = 4000;
const PRECACHE_URLS = [
  SHELL_URL,
  '/theme-init.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon.svg',
];
const BYPASS_PREFIXES = ['/api/', '/.auth/', '/releases/'];
const BYPASS_EXACT = new Set(['/sw.js', '/embed', '/embed.html', '/preview-sandbox.html']);

const OFFLINE_HTML = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />'
  + '<meta name="viewport" content="width=device-width,initial-scale=1" />'
  + '<title>Manifest · 离线</title></head><body>'
  + '<main><h1>当前网络已断开</h1>'
  + '<p>请恢复网络连接后重新打开 Manifest。</p>'
  + '<p><a href="/">重试连接</a></p>'
  + '</main></body></html>';

function shouldHandleRequest(request, scopeOrigin) {
  if (!request || request.method !== 'GET') return false;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  if (url.origin !== scopeOrigin) return false;
  if (BYPASS_EXACT.has(url.pathname)) return false;
  if (BYPASS_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) return false;
  return request.mode === 'navigate'
    || url.pathname === '/theme-init.js'
    || url.pathname === '/manifest.webmanifest'
    || url.pathname.startsWith('/icons/');
}

function createOfflineResponse() {
  return new Response(OFFLINE_HTML, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

async function handleNavigationRequest(request, {
  fetchImpl = (req) => fetch(req),
  cachesApi = typeof caches !== 'undefined' ? caches : null,
  timeoutMs = NAV_TIMEOUT_MS,
} = {}) {
  let cache = null;
  try {
    if (cachesApi && typeof cachesApi.open === 'function') {
      cache = await cachesApi.open(CACHE_NAME);
    }
  } catch {
    cache = null;
  }

  let timer = null;
  const networkPromise = Promise.resolve()
    .then(() => fetchImpl(request))
    .then((res) => {
      if (res && res.ok && cache && (res.headers?.get?.('content-type') || '').includes('text/html')) {
        cache.put(SHELL_URL, res.clone()).catch(() => {});
      }
      return res;
    });
  // Prevent unhandled rejections if timeout wins the race and network rejects later.
  networkPromise.catch(() => {});

  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(1, Number(timeoutMs) || NAV_TIMEOUT_MS));
  });

  try {
    const raced = await Promise.race([networkPromise, timeoutPromise]);
    if (raced) return raced;
  } catch {
    // Fall through to cached shell or offline fallback.
  } finally {
    if (timer !== null) clearTimeout(timer);
  }

  if (cache && typeof cache.match === 'function') {
    try {
      const cachedShell = await cache.match(SHELL_URL);
      if (cachedShell) return cachedShell;
    } catch {
      // Ignore cache read error.
    }
  }
  return createOfflineResponse();
}

async function handleShellAssetRequest(request, {
  fetchImpl = (req) => fetch(req),
  cachesApi = typeof caches !== 'undefined' ? caches : null,
  timeoutMs = NAV_TIMEOUT_MS,
} = {}) {
  let cache = null;
  let canonicalKey = '';
  try {
    canonicalKey = new URL(request.url).pathname;
  } catch {
    canonicalKey = '';
  }
  try {
    if (cachesApi && typeof cachesApi.open === 'function') {
      cache = await cachesApi.open(CACHE_NAME);
    }
  } catch {
    cache = null;
  }

  let timer = null;
  const networkPromise = Promise.resolve()
    .then(() => fetchImpl(request))
    .then((res) => {
      if (res && res.ok && res.type === 'basic' && cache) {
        cache.put(canonicalKey || request, res.clone()).catch(() => {});
      }
      return res;
    });
  networkPromise.catch(() => {});

  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(1, Number(timeoutMs) || NAV_TIMEOUT_MS));
  });

  try {
    const raced = await Promise.race([networkPromise, timeoutPromise]);
    if (raced) return raced;
  } catch {
    // Fall through to cached copy.
  } finally {
    if (timer !== null) clearTimeout(timer);
  }

  if (cache && typeof cache.match === 'function') {
    try {
      const hit = (canonicalKey ? await cache.match(canonicalKey) : null)
        || await cache.match(request, { ignoreSearch: true });
      if (hit) return hit;
    } catch {
      // Ignore cache read error.
    }
  }
  return Response.error();
}

function parsePushPayload(data) {
  if (!data) return {};
  if (typeof data.json === 'function') {
    try {
      const parsed = data.json();
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // Fall back to plain text payload.
    }
  }
  if (typeof data.text === 'function') {
    try {
      const text = String(data.text() || '').trim();
      return text ? { body: text } : {};
    } catch {
      return {};
    }
  }
  return typeof data === 'object' ? data : {};
}

function sanitizeNotificationUrl(rawUrl, sessionId, scopeOrigin) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  const fallback = sid ? `/?session=${encodeURIComponent(sid)}` : '/';
  if (typeof rawUrl !== 'string') return fallback;
  const trimmed = rawUrl.trim();
  if (!trimmed) return fallback;
  if (
    trimmed.startsWith('//')
    || trimmed.startsWith('/\\')
    || trimmed.includes('\\')
    || /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return fallback;
  }
  let base;
  try {
    base = new URL(typeof scopeOrigin === 'string' && scopeOrigin.trim() ? scopeOrigin.trim() : 'https://hub.invalid');
  } catch {
    return fallback;
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') return fallback;

  let parsed;
  try {
    parsed = new URL(trimmed, base.origin);
  } catch {
    return fallback;
  }
  if (parsed.protocol !== base.protocol || parsed.origin !== base.origin) return fallback;
  if (!parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) return fallback;

  const lowerPath = (parsed.pathname.replace(/\/+$/, '') || '/').toLowerCase();
  if (lowerPath === '/embed' || lowerPath === '/embed.html' || lowerPath.startsWith('/embed/')) return fallback;

  const candidate = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  if (!candidate.startsWith('/') || candidate.startsWith('//')) return fallback;
  try {
    const reparsed = new URL(candidate, base.origin);
    if (reparsed.origin !== base.origin || reparsed.protocol !== base.protocol) return fallback;
  } catch {
    return fallback;
  }
  return candidate;
}

function buildPushNotification(payload, scopeOrigin = '') {
  const data = payload && typeof payload === 'object' ? payload : {};
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  const kind = typeof data.kind === 'string' && data.kind.trim() ? data.kind.trim() : 'alert';
  const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : 'Manifest';
  const body = typeof data.body === 'string' ? data.body : '';
  const tag = typeof data.tag === 'string' && data.tag.trim()
    ? data.tag.trim()
    : (sessionId ? `wah:${kind}:${sessionId}` : `wah:${kind}`);
  const url = sanitizeNotificationUrl(data.url, sessionId, scopeOrigin);
  return {
    title,
    options: {
      body,
      tag,
      renotify: true,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { sessionId, kind, url },
    },
  };
}

async function handleNotificationClick(event, clientsApi, scopeOrigin) {
  const notification = event && event.notification;
  if (notification && typeof notification.close === 'function') {
    notification.close();
  }
  const data = (notification && notification.data && typeof notification.data === 'object') ? notification.data : {};
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  const targetUrl = sanitizeNotificationUrl(data.url, sessionId, scopeOrigin);
  if (!clientsApi || typeof clientsApi.matchAll !== 'function') return { action: 'noop', sessionId };

  const allClients = await clientsApi.matchAll({ type: 'window', includeUncontrolled: true });
  const existing = (Array.isArray(allClients) ? allClients : []).find((client) => {
    if (!client || typeof client.url !== 'string') return false;
    try {
      const u = new URL(client.url);
      if (scopeOrigin && u.origin !== scopeOrigin) return false;
      return u.pathname !== '/embed' && u.pathname !== '/embed.html';
    } catch {
      return false;
    }
  });

  if (existing) {
    if (typeof existing.focus === 'function') await existing.focus();
    if (typeof existing.postMessage === 'function') {
      existing.postMessage({ type: 'HUB_FOCUS_SESSION', sessionId });
    }
    return { action: 'focused', sessionId };
  }

  if (typeof clientsApi.openWindow === 'function') {
    await clientsApi.openWindow(targetUrl);
    return { action: 'opened', sessionId, url: targetUrl };
  }
  return { action: 'noop', sessionId };
}

if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  self.addEventListener('install', (event) => {
    event.waitUntil((async () => {
      try {
        const cache = await caches.open(CACHE_NAME);
        await Promise.allSettled(PRECACHE_URLS.map((url) => cache.add(url)));
      } catch {
        // Ignore precache failures so installation never blocks.
      }
      await self.skipWaiting();
    })());
  });

  self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
      try {
        const keys = await caches.keys();
        await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
      } catch {
        // Ignore cache cleanup errors.
      }
      await self.clients.claim();
    })());
  });

  self.addEventListener('fetch', (event) => {
    const scopeOrigin = self.location?.origin || '';
    if (!shouldHandleRequest(event.request, scopeOrigin)) return;

    if (event.request.mode === 'navigate') {
      event.respondWith(handleNavigationRequest(event.request));
      return;
    }

    let reqPath = '';
    try { reqPath = new URL(event.request.url).pathname; } catch { reqPath = ''; }
    if (reqPath === '/theme-init.js') {
      event.respondWith(handleShellAssetRequest(event.request));
      return;
    }

    event.respondWith((async () => {
      try {
        const response = await fetch(event.request);
        if (response && response.ok && response.type === 'basic') {
          const cache = await caches.open(CACHE_NAME);
          cache.put(event.request, response.clone()).catch(() => {});
        }
        return response;
      } catch {
        const cached = await caches.match(event.request);
        return cached || Response.error();
      }
    })());
  });

  self.addEventListener('push', (event) => {
    const scopeOrigin = self.location?.origin || '';
    const payload = parsePushPayload(event && event.data);
    const { title, options } = buildPushNotification(payload, scopeOrigin);
    if (self.registration && typeof self.registration.showNotification === 'function') {
      event.waitUntil(self.registration.showNotification(title, options));
    }
  });

  self.addEventListener('notificationclick', (event) => {
    const scopeOrigin = self.location?.origin || '';
    event.waitUntil(handleNotificationClick(event, self.clients, scopeOrigin));
  });
}

if (typeof globalThis !== 'undefined') {
  globalThis.__HubPwaSw = {
    CACHE_NAME,
    SHELL_URL,
    NAV_TIMEOUT_MS,
    PRECACHE_URLS,
    shouldHandleRequest,
    createOfflineResponse,
    handleNavigationRequest,
    handleShellAssetRequest,
    parsePushPayload,
    sanitizeNotificationUrl,
    buildPushNotification,
    handleNotificationClick,
  };
}
