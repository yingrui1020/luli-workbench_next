// Static resources only. Data and authorization always pass through the application.
const build = new URL(self.location.href).searchParams.get('v');
const prefix = 'luli-public-shell-';
const name = prefix + build;
self.addEventListener('install', event =>
  event.waitUntil(
    (async () => {
      const response = await fetch('/?shell=' + encodeURIComponent(build), { cache: 'no-store' });
      const html = await response.clone().text();
      if (!response.ok || !html.includes('/core/app.mjs?v=' + build)) throw Error('版本已变化');
      const cache = await caches.open(name);
      await cache.put('/', response);
      const initial = [
        ...html.matchAll(/(?:src|href)="(\/[^"]+\.(?:mjs|css)(?:\?v=[\w-]+)?)"/g),
      ].map(match => match[1]);
      const upgrading = !!self.registration.active;
      await cache.addAll(
        initial.map(
          path =>
            new Request(path, {
              cache: upgrading && !path.includes('?') ? 'no-cache' : 'force-cache',
              priority: 'low',
            })
        )
      );
      await self.skipWaiting();
    })()
  )
);
self.addEventListener('activate', event =>
  event.waitUntil(
    (async () => {
      for (const existing of await caches.keys())
        if (existing.startsWith(prefix) && existing !== name) await caches.delete(existing);
      await self.clients.claim();
    })()
  )
);
self.addEventListener('fetch', event => {
  const { request } = event,
    url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  const path = url.pathname;
  const shell = path === '/' && !url.search;
  const code =
    /^\/(core|access|home|ontology|agents|styles|people|projects|materials|vendor|src)\/[\w/-]+\.(mjs|css)$/.test(
      path
    ) &&
    !path.includes('/api/') &&
    path !== '/access/worker.mjs';
  if (!shell && (!code || (url.search && url.search !== '?v=' + build))) return;
  event.respondWith(
    (async () => {
      const cache = await caches.open(name);
      const hit = await cache.match(request);
      if (hit && request.cache !== 'reload') return hit;
      const response = await fetch(request, { cache: 'no-cache' });
      if (
        !shell &&
        response.ok &&
        /^(text\/javascript|text\/css|application\/javascript)/.test(
          response.headers.get('Content-Type') || ''
        )
      ) {
        try {
          await cache.put(request, response.clone());
        } catch {
          /* Online fallback when disk storage is full. */
        }
      }
      return response;
    })()
  );
});
