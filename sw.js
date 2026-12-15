// Fuel me — service worker.
// Seul endroit où la version est écrite : changer VERSION suffit à publier une mise à jour.
// Ne met en cache que le code public et les illustrations. Aucune réponse Supabase ni photo privée.
const VERSION = '7.2.0';
const SHELL = `fuel-shell-${VERSION}`;
const IMAGES = 'fuel-images-v1';
const FILES = [
  './',
  './index.html',
  './style.css',
  './dark.css',
  './app.js',
  './icons.js',
  './format.js',
  './today.js',
  './delight.js',
  './pantry-logic.js',
  './barcode.js',
  './engine.js',
  './planner-tools.js',
  './portions-journal.js',
  './daily-review.js',
  './data.js',
  './config.js',
  './vendor/supabase.js',
  './manifest.webmanifest',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './fonts/dm-sans-latin.woff2',
  './fonts/dm-sans-latin-ext.woff2',
  './fonts/manrope-latin.woff2',
  './fonts/manrope-latin-ext.woff2'
];

self.addEventListener('install', e =>
  e.waitUntil(
    caches
      .open(SHELL)
      .then(c => c.addAll(FILES.map(f => new Request(f, {cache: 'reload'}))))
      .then(() => self.skipWaiting())
  )
);

self.addEventListener('activate', e =>
  e.waitUntil(
    caches
      .keys()
      .then(keys =>
        Promise.all(keys.filter(k => k.startsWith('fuel-shell-') && k !== SHELL).map(k => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  )
);

self.addEventListener('fetch', e => {
  const req = e.request,
    url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  const path = url.pathname.slice(new URL(self.registration.scope).pathname.length);
  // Illustrations : d’abord le cache, rafraîchi en arrière-plan.
  if (path.startsWith('images/')) {
    e.respondWith(
      caches.open(IMAGES).then(async cache => {
        const hit = await cache.match(req);
        const fresh = fetch(req).then(r => {
          if (r.ok) cache.put(req, r.clone());
          return r;
        });
        return hit || fresh;
      })
    );
    return;
  }
  const known =
    path === '' || FILES.some(f => f.slice(2) === path) || path.startsWith('vendor/') || path.startsWith('fonts/');
  if (!known) return;
  // Code : toujours revalidé auprès du serveur, le cache ne sert que hors ligne.
  e.respondWith(
    fetch(req, {cache: 'no-cache'})
      .then(r => {
        if (r.ok) {
          const copy = r.clone();
          caches.open(SHELL).then(c => c.put(req, copy));
        }
        return r;
      })
      .catch(() => caches.match(req, {ignoreSearch: true}))
  );
});

// Rappels envoyés par la fonction Supabase « fuel-reminders ».
self.addEventListener('push', e => {
  let data = {};
  try {
    data = e.data?.json() || {};
  } catch {
    data = {body: e.data?.text()};
  }
  e.waitUntil(
    self.registration.showNotification(data.title || 'Fuel me', {
      body: data.body || 'Un repas t’attend dans ton planning.',
      icon: './icon-192.png',
      badge: './icon-192.png',
      tag: data.tag || 'fuel-reminder',
      data: {url: data.url || './'}
    })
  );
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({type: 'window', includeUncontrolled: true}).then(list => {
      const open = list.find(c => c.url.startsWith(self.registration.scope));
      return open ? open.focus() : self.clients.openWindow(e.notification.data?.url || './');
    })
  );
});
