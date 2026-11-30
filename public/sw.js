/* 看电视 PWA Service Worker：缓存静态资源，接口请求不缓存 */
const CACHE = 'kan-tv-v1';
const PRECACHE = ['/', '/index.html', '/login.html', '/style.css', '/app.js', '/manifest.json', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE).catch(() => {})).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin !== location.origin) return;      // 跨域（片源/图片）不拦截
  if (u.pathname.startsWith('/api/')) return;    // 接口不缓存，保证实时性与鉴权
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && (req.destination === 'script' || req.destination === 'style' || req.destination === 'image')) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || caches.match('/index.html')))
  );
});
