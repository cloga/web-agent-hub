'use strict';

const CACHE_NAME = 'manifest-pwa-v1';
const PRECACHE_URLS = [
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon.svg',
];
const BYPASS_PREFIXES = ['/api/', '/.auth/', '/releases/'];
const BYPASS_EXACT = new Set(['/sw.js', '/embed', '/embed.html']);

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
      event.respondWith(
        fetch(event.request).catch(() => createOfflineResponse()),
      );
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
}

if (typeof globalThis !== 'undefined') {
  globalThis.__HubPwaSw = {
    CACHE_NAME,
    PRECACHE_URLS,
    shouldHandleRequest,
    createOfflineResponse,
  };
}
