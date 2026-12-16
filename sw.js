/* Offline cache for the phone app. Only this folder's own files are cached;
 * the app makes no other requests. Bump VERSION when any file changes. */
const VERSION = 'lor-health-v1.4.0';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'foods.json',
  'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', ev => {
  ev.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', ev => {
  ev.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', ev => {
  const url = new URL(ev.request.url);
  if (ev.request.method !== 'GET' || url.origin !== location.origin) return;
  ev.respondWith(caches.match(ev.request, { ignoreSearch: true }).then(hit =>
    hit || fetch(ev.request).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(ev.request, copy)); }
      return res;
    }).catch(() => caches.match('index.html'))));
});
