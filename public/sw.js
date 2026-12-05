/* 看电视 PWA Service Worker：静态资源走网络优先，失败才用缓存 */
const CACHE = 'kan-tv-v2';
const PRECACHE = ['/', '/index.html', '/login.html', '/style.css', '/app.js', '/manifest.json', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE).catch(() => {})).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

// 缓存键忽略 ?v= 这类查询参数，否则版本号一变就命中不到缓存
function cacheKey(u) {
  return new Request(u.origin + u.pathname);
}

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
          caches.open(CACHE).then((c) => c.put(cacheKey(u), copy)).catch(() => {});
        }
        return res;
      })
      .catch(() =>
        caches.match(cacheKey(u)).then((hit) => {
          if (hit) return hit;
          // 只有页面导航才回退首页，脚本/样式/图片绝不返回 HTML
          if (req.mode === 'navigate') return caches.match('/index.html');
          return Response.error();
        })
      )
  );
});
