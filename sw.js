// Хранит файлы приложения в телефоне, чтобы оно открывалось без интернета.
// После правки файлов на GitHub поменяйте номер версии ниже (remont-v2, remont-v3 …).
const C = 'remont-v10';  // 1.3.2 — 12.12.2026: само обновляется при открытии; 1.3.1 (v9) — кнопка уведомлений у всех ролей; 1.3 (v8) — 11.12.2026: пуш-уведомления; 1.2.1 — 09.12.2026 (v7); 1.2 — 05.12.2026 (v6); v5 — 1.1.1, v4 — 1.1
const FILES = ['./', './index.html', './app.js', './logic.js', './i18n.js', './manifest.webmanifest', './icon-192.png', './icon-512.png', './spravochnik.json'];

self.addEventListener('install', e => {
  // cache: 'reload' — брать файлы прямо с GitHub, а не из кэша браузера (иначе новая версия могла получить старый app.js).
  e.waitUntil(caches.open(C).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x !== C).map(x => caches.delete(x)))));
  self.clients.claim();
});
// Сначала из памяти телефона (быстро и без сети), заодно тихо обновляем из интернета.
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith(caches.open(C).then(async c => {
    const hit = await c.match(e.request, { ignoreSearch: true });
    const net = fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; }).catch(() => hit);
    return hit || net;
  }));
});

// ---------- пуш-уведомления (1.3) ----------
// Сервер присылает { title, body, open: { uid | b | tab }, id }. Показываем всегда (iPhone отключает подписку, если пуш пришёл без показа).
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (er) { d = { title: 'Ремонт шин', body: e.data ? e.data.text() : '' }; }
  const open = d.open || {};
  e.waitUntil(self.registration.showNotification(d.title || 'Ремонт шин', {
    body: d.body || '',
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    tag: d.id || undefined,
    data: { open: open }
  }));
});
// Нажали на уведомление — открыть приложение (уже открытое — показать нужную шину).
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const open = (e.notification.data && e.notification.data.open) || {};
  const q = new URLSearchParams();
  Object.keys(open).forEach(k => q.set('open_' + k, open[k]));
  const url = new URL('./' + (q.toString() ? '?' + q : ''), self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const w of list) {
      if (w.url.indexOf(self.registration.scope) === 0 && 'focus' in w) {
        w.postMessage({ open: open });
        return w.focus();
      }
    }
    return self.clients.openWindow(url);
  }));
});
