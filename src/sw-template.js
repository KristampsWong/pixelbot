// 离线缓存（打包时由 vite.config.ts 填入版本号和文件列表，输出为 sw.js）。
// 策略：先用缓存里的立即打开（断网也能玩），联网时在后台更新缓存；新版本在下次打开时生效。
const VERSION = '__VERSION__';
const CACHE = `pixelbot-${VERSION}`;
const URLS = __URLS__;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(URLS.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('pixelbot-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    // 忽略查询参数，例如 game.html?x
    const hit = await cache.match(req, { ignoreSearch: true });
    const fresh = fetch(req).then((res) => {
      if (res.ok && res.type === 'basic') cache.put(req, res.clone());
      return res;
    }).catch(() => null);
    if (hit) {
      event.waitUntil(fresh);
      return hit;
    }
    const res = await fresh;
    return res ?? new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
  })());
});
