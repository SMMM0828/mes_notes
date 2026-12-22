/* Mode hors ligne : garde une copie des fichiers de l’app (jamais des notes).
   À chaque mise en ligne d’une nouvelle version, changer le numéro ci-dessous. */
const VERSION = 'mes-notes-1';
const FICHIERS = ['./', 'style.css', 'app.js', 'manifest.webmanifest', 'icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(FICHIERS.map(f => new Request(f, { cache: 'reload' })))));
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const nom of await caches.keys()) if (nom.startsWith('mes-notes-') && nom !== VERSION) await caches.delete(nom);
    await self.clients.claim();
  })());
});

self.addEventListener('message', e => { if (e.data === 'activer') self.skipWaiting(); });

self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET' || new URL(r.url).origin !== self.location.origin) return;
  e.respondWith((async () => {
    const c = await caches.open(VERSION);
    return await c.match(r.mode === 'navigate' ? './' : r, { ignoreSearch: true }) || fetch(r);
  })());
});
