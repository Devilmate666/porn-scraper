/*
 * Porn Archives service worker.
 *
 * Only the app shell is cached. API calls are never intercepted (they are POSTs and/or
 * cross-origin), so data stays live. Navigations are network-first with an offline fallback.
 * 4K assets (high-res thumbnails, poster images) get a dedicated, longer-lived cache so
 * 4K displays are served crisp assets even offline.
 */
const CACHE = 'porn-archives-shell-v8';
const FOURK_CACHE = 'porn-archives-4k-v2';   // v2: drops the old cache that had API responses (cam thumbnails) stored in it
const FOURK_TTL = 30 * 24 * 60 * 60 * 1000;   // 30 days for 4K assets
const SHELL = [
  '/',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.all(SHELL.map((url) => cache.add(url).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE && key !== FOURK_CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

function isFourKAsset(url) {
  const p = url.pathname.toLowerCase();
  return /(4k|uhd|2160|@2x|retina|poster|thumb)/i.test(p) ||
         /\.(?:webp|avif|jpe?g|png)$/i.test(p);
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Same-origin only; media and API hosts are left alone.
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/sw.js') return;
  // Data is never cached here. In the local app the API is SAME-origin, and paths like /api/cam-thumb or /api/fsv-4k matched
  // the "4K asset" test below (cache-first, 30 days): live thumbnails froze and every refreshed URL was stored forever.
  if (url.pathname.startsWith('/api/')) return;

  // 4K assets: cache-first with a dedicated long-lived cache, background refresh.
  if (isFourKAsset(url)) {
    event.respondWith(
      caches.open(FOURK_CACHE).then((cache) =>
        cache.match(request).then((cached) => {
          const now = Date.now();
          const ageOk = cached && cached.headers &&
            now - Number(cached.headers.get('sw-cached-at') || 0) < FOURK_TTL;
          if (ageOk) return cached;
          const network = fetch(request)
            .then((response) => {
              if (response && response.ok) {
                const copy = response.clone();
                const headers = new Headers(copy.headers);
                headers.set('sw-cached-at', String(now));
                cache.put(request, new Response(copy.body, {
                  status: copy.status,
                  statusText: copy.statusText,
                  headers
                })).catch(() => {});
              }
              return response;
            })
            .catch(() => cached);
          return cached || network;
        })
      )
    );
    return;
  }

  // The manifest decides the installed window's display mode (minimal-ui gives the
  // native Back + Reload buttons in the title bar). It must never be served stale.
  if (url.pathname === '/manifest.webmanifest') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() =>
          caches.match(request).then((cached) => cached || new Response('', {
            status: 504,
            statusText: 'Manifest unavailable'
          }))
        )
    );
    return;
  }

  // Pages: always try the network first so new deploys show up immediately.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put('/', copy)).catch(() => {});
          }
          return response;
        })
        .catch(() =>
          caches.match('/')
            .then((cached) => cached || caches.match('/index.html'))
            .then((cached) => cached || new Response(
              '<!doctype html><meta charset="utf-8"><title>Offline</title>' +
              '<body style="background:#0a0c10;color:#e2e8f0;font-family:system-ui;padding:2rem">' +
              '<h1>You are offline</h1><p>Reconnect and reload to continue.</p></body>',
              { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
            ))
        )
    );
    return;
  }

  // Static shell assets: serve from cache, refresh in the background.
  if (/\.(?:png|jpe?g|svg|ico|webmanifest|css|js|woff2?)$/i.test(url.pathname)) {
    event.respondWith(
      caches.open(CACHE).then((cache) =>
        cache.match(request).then((cached) => {
          const network = fetch(request)
            .then((response) => {
              if (response && response.ok) cache.put(request, response.clone()).catch(() => {});
              return response;
            })
            .catch(() => cached);
          return cached || network;
        })
      )
    );
  }
});
