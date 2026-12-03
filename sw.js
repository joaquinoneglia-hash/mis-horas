// Permite instalar "Mis Horas" como app. Siempre busca la versión nueva en internet;
// si no hay conexión, muestra la última página guardada.
const C = 'mis-horas-v53';
self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(caches.open(C).then(c => c.addAll(['./', 'index.html', 'icon.svg']))); });
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then(r => { const copy = r.clone(); caches.open(C).then(c => c.put(e.request, copy)); return r; }).catch(() => caches.match(e.request)));
});

// Avisos de los eventos (1 hora antes y a la hora): llegan del servidor aunque la app esté cerrada
self.addEventListener('push', e => {
  let d = {}; try{ d = e.data ? e.data.json() : {}; }catch{ d = {title: e.data && e.data.text()}; }
  e.waitUntil(self.registration.showNotification(d.title || 'Mis Horas', {
    body: d.body || '', tag: d.tag, icon: 'icon-192.png', badge: 'icon-192.png', vibrate: [200, 100, 200], renotify: true
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({type: 'window', includeUncontrolled: true}).then(l => l.length ? l[0].focus() : self.clients.openWindow('./')));
});
