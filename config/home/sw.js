// Installable shell only. No family messages, photos, pairing state or API responses in CacheStorage.
const cacheName = 'kairos-home-v16'
const shell = ['/', '/home.css', '/home.js', '/timeline.js', '/services.js', '/study.js', '/feishu.js', '/scene.svg', '/icon.png', '/chat-profile.png', '/icon-192.png', '/icon-512.png', '/app.webmanifest']
self.addEventListener('install', e => e.waitUntil(caches.open(cacheName).then(cache => cache.addAll(shell)).then(() => self.skipWaiting())))
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(keys=>Promise.all(
  keys.filter(key=>/^kairos-home-v\d+$/.test(key) && key!==cacheName).map(key=>caches.delete(key))
)).then(() => self.clients.claim())))
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url)
  if (e.request.method !== 'GET' || u.origin !== location.origin || !shell.includes(u.pathname) || u.search) return
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request)))
})
