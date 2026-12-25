'use strict';
// Installable app (PWA) for the public storefront — ordered by the
// owner 2026-12-19. The site itself becomes the app: a web app manifest
// plus a service worker, served from /manifest.webmanifest and /sw.js.
//
// HARD RULE (owner's design rule, accepted 2026-12-19): signal and
// price data must NEVER be served from the service-worker cache. HTML
// pages and every /api/* request are network-first / network-only and
// are never stored, so an installed app can never show a stale signal
// or a stale price. Only static shell assets (CSS, JS, images, icons,
// the manifest itself) are cached, under a versioned cache name.
// Offline navigations get a plain "you are offline" page — never a
// cached copy of a real page.

const THEME_COLOR = '#0b1220'; // --bg in public/style.css

const MANIFEST = {
  name: 'Forex Pulse',
  short_name: '4xPulse',
  description: 'Live forex prices and daily D1 signals — $20 per signal.',
  id: '/',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  orientation: 'portrait',
  background_color: THEME_COLOR,
  theme_color: THEME_COLOR,
  icons: [
    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
};

// Bump STATIC_CACHE_VERSION whenever a cached static asset changes, so
// installed apps pick up the new shell on the next visit.
const STATIC_CACHE_VERSION = '4xpulse-static-v20';

const SERVICE_WORKER_SOURCE = `'use strict';
/* 4xPulse service worker (${STATIC_CACHE_VERSION}).
   Pages and /api/* are NETWORK-FIRST / network-only and are NEVER
   cached — live prices and signals always come from the server.
   Only static shell assets are cached. Owner pages, checkout and
   download responses are never stored (they are pages or API calls,
   so the rules below never cache them). */
var CACHE_NAME = '${STATIC_CACHE_VERSION}';
var OFFLINE_URL = '/offline.html';
var PRECACHE_URLS = [
  '/offline.html',
  '/style.css',
  '/app.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(function (cache) { return cache.addAll(PRECACHE_URLS); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        return key === CACHE_NAME ? null : caches.delete(key);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

function isStaticAsset(url) {
  return url.pathname === '/manifest.webmanifest'
    || /\\.(css|js|png|jpg|jpeg|gif|svg|webp|ico|woff2?)$/.test(url.pathname);
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  var url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // API calls (prices, checkout, agent, stats...): network only.
  // Never cached, never answered from a cache.
  if (url.pathname.indexOf('/api/') === 0) return;

  // Pages: network-first. The response is never stored; when the
  // network is unreachable the visitor gets the offline page instead
  // of any cached page, so stale signals can never appear.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(function () {
        return caches.match(OFFLINE_URL).then(function (offline) {
          return offline || new Response('You are offline.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
        });
      })
    );
    return;
  }

  // Static shell assets only: cache-first, then network (and the
  // fresh copy is stored for next time).
  if (isStaticAsset(url)) {
    event.respondWith(
      caches.match(request).then(function (hit) {
        if (hit) return hit;
        return fetch(request).then(function (res) {
          if (res && res.ok) {
            var copy = res.clone();
            caches.open(CACHE_NAME).then(function (cache) { cache.put(request, copy); });
          }
          return res;
        });
      })
    );
  }
});
`;

module.exports = { MANIFEST, SERVICE_WORKER_SOURCE, THEME_COLOR, STATIC_CACHE_VERSION };
