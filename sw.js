/* Film Craft web: service worker. One cache per build (the build hash below changes whenever any file
   changes). A new version is fetched in the background while the app is open and takes over at once,
   but pages already open keep running what they loaded: the new version shows on the next open.
   Old caches are deleted when the new version activates. All paths are relative to this file, so the
   site works at the domain root or under a sub-path such as /film-craft/. */
const BUILD = 'dd02508b420f';
const CACHE = 'film-craft-' + BUILD;
const ASSETS = ["./", "index.html", "config.js", "craft.html", "export-old.html", "icons/apple-touch-icon.png", "icons/favicon-32.png", "icons/icon-192.png", "icons/icon-512.png", "icons/maskable-512.png", "manifest.webmanifest", "shell.css", "shell.js", "studio.html", "sync.js"];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('film-craft-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', e => { if (e.data === 'skipWaiting') self.skipWaiting(); });

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; /* Google sign-in and Drive go straight to the network */
  const scope = new URL(self.registration.scope);
  if (!url.pathname.startsWith(scope.pathname)) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    /* craft.html?embed (Studio's print preview) is the same file */
    let hit = await cache.match(req, { ignoreSearch: true });
    if (!hit && req.mode === 'navigate' && url.pathname === scope.pathname) hit = await cache.match('./');
    if (hit) return hit;
    try {
      return await fetch(req);
    } catch (err) {
      if (req.mode === 'navigate') { const shell = await cache.match('index.html'); if (shell) return shell; }
      throw err;
    }
  })());
});
