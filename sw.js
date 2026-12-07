'use strict';

const CACHE = 'retailflow-pos-shell-v1';

function localStatic(url) {
  return url.origin === self.location.origin && /^\/(?:assets\/|src\/(?!server\/)|app\.js$|styles\.css$|favicon\.ico$)/.test(url.pathname);
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const shell = await fetch('/', { cache: 'reload' });
    if (!shell.ok) throw new Error('Không thể tải giao diện POS.');
    const html = await shell.clone().text();
    const assets = new Set(['/assets/vendor/zxing.min.js']);
    for (const match of html.matchAll(/(?:src|href)="([^"#]+)"/g)) {
      const url = new URL(match[1], self.location.origin);
      if (localStatic(url)) assets.add(url.pathname);
    }
    const styles = await fetch('/styles.css', { cache: 'reload' });
    for (const match of (await styles.text()).matchAll(/@import\s+url\(['"]?([^'"\s)]+)['"]?\)/g)) {
      const url = new URL(match[1], self.location.origin);
      if (localStatic(url)) assets.add(url.pathname);
    }
    await cache.addAll([...assets].map((path) => new Request(path, { cache: 'reload' })));
    await cache.put('/', shell);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('retailflow-pos-shell-') && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  const shell = request.mode === 'navigate' && ['/', '/index.html'].includes(url.pathname);
  if (!shell && !localStatic(url)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const key = shell ? '/' : request;
    try {
      const response = await fetch(request);
      if (response.ok) {
        await cache.put(key, response.clone());
        return response;
      }
      return response.status >= 500 ? (await cache.match(key)) || response : response;
    } catch (error) {
      const cached = await cache.match(key);
      if (cached) return cached;
      throw error;
    }
  })());
});
