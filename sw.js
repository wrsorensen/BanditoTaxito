// Bandito Taxito service worker (v1.1.0).
// Only job: make the app installable and let the app screen open when offline.
// It never touches calls to Google Apps Script, so saves work exactly as before.
const CACHE = 'bandito-shell-v2';

self.addEventListener('install', function (event) {
  event.waitUntil(caches.open(CACHE).then(function (c) { return c.add('./'); }));
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

// Page loads: always try the network first (so updates show right away),
// fall back to the last saved copy only when offline.
self.addEventListener('fetch', function (event) {
  if (event.request.mode !== 'navigate') return;
  const path = new URL(event.request.url).pathname;
  // Sign-in, files and exports always go straight to the network.
  if (path === '/api' || path.indexOf('/api/') === 0) return;
  const isAppPage = path === '/' || path === '/index.html' || /\/$/.test(path);
  event.respondWith(
    fetch(event.request).then(function (res) {
      if (isAppPage && res && res.ok && res.type === 'basic') {
        const copy = res.clone();
        caches.open(CACHE).then(function (c) { c.put('./', copy); });
      }
      return res;
    }).catch(function () { return caches.match('./'); })
  );
});
