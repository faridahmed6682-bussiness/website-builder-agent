// Nexus Live Canvas fallback Service Worker (A20 H31) — real offline
// support for the committed fallback preview page (/projects/index.html).
// The old file was 0 bytes: it registered successfully but cached
// nothing, while the page claimed "Offline Ready". This worker
// precaches the fallback page + manifest and serves them offline
// (network-first for documents, cache-first for the rest).
const CACHE_NAME = 'nexus-fallback-pwa-v1';
const PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.json',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(PRECACHE_URLS).catch((err) => {
        console.warn('Fallback pre-caching:', err);
      });
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  // Cache Storage is origin-wide, not scoped to this worker: only delete
  // caches this worker owns (prefix `nexus-fallback-pwa-`). A bare
  // `key !== CACHE_NAME` sweep would wipe the main app's Workbox
  // precache/runtime caches created by vite-plugin-pwa.
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME && key.startsWith('nexus-fallback-pwa-')) {
            return caches.delete(key);
          }
          return undefined;
        })
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  if (event.request.destination === 'document') {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response && response.status === 200) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((c) => c.put(event.request, copy));
          }
          return response;
        })
        .catch(() => caches.match(event.request).then((res) => res || caches.match('./index.html')))
    );
  } else {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((c) => c.put(event.request, copy));
          }
          return response;
        }).catch(() => null);
      })
    );
  }
});
