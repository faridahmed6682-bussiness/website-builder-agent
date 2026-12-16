/* Photo Enhance + Photo Studio service worker — offline, cache-first for
   icons, stale-while-revalidate for html/js/css/manifest so updates land
   without a hard refresh. Only this app's own cache + static assets. */
const CACHE = 'photo-enhance-v4';
const AI_CACHE = 'photo-enhance-ai-v1'; /* AI model + CDN library, cache-first */
const AI_HOSTS = new Set(['cdn.jsdelivr.net', 'staticimgly.com']);
const CACHE_PREFIX = 'photo-enhance-';
const ASSETS = [
  './',
  'index.html',
  'style.css',
  'app.js',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-192.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png'
];
/* Absolute pathnames of this app's own static assets (runtime-cache scope). */
const ASSET_PATHS = new Set(
  ASSETS.map((asset) => new URL(asset, self.location.href).pathname)
);
const SWR_PATHS = new Set(
  ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest']
    .map((asset) => new URL(asset, self.location.href).pathname)
);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      /* Delete ONLY this app's older caches — never another app's. */
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE && k !== AI_CACHE)
            .map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  /* AI model/library from CDN: cache-first so repeat use is offline.
     Only these two hosts, only GET (checked above). */
  if (AI_HOSTS.has(url.hostname)) {
    event.respondWith(
      caches.open(AI_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        const fresh = await fetch(request);
        if (fresh && (fresh.ok || fresh.type === 'opaque')) {
          cache.put(request, fresh.clone());
        }
        return fresh;
      })
    );
    return;
  }
  /* Runtime caching is restricted to this app's own static assets. */
  if (url.origin !== self.location.origin || !ASSET_PATHS.has(url.pathname)) return;

  const isSWR = request.mode === 'navigate' || SWR_PATHS.has(url.pathname);
  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      /* Match only inside this app's own cache, never the global pool. */
      const cached = await cache.match(request, { ignoreSearch: true });
      if (cached && !isSWR) return cached; /* icons etc.: cache-first */
      const network = fetch(request)
        .then((response) => {
          if (response && response.ok) cache.put(request, response.clone());
          return response;
        })
        .catch(() => null);

      if (isSWR) {
        /* Stale-while-revalidate: serve cache now, refresh in background. */
        if (cached) {
          event.waitUntil(network.catch(() => {}));
          return cached;
        }
        const fresh = await network;
        if (fresh) return fresh;
        if (request.mode === 'navigate') {
          const shell = await cache.match('index.html');
          if (shell) return shell;
        }
        return Response.error();
      }
      const fresh = await network;
      return fresh || Response.error();
    })
  );
});
