// Хранит файлы приложения в телефоне, чтобы оно открывалось без интернета.
// После правки файлов на GitHub поменяйте номер версии ниже (remont-v2, remont-v3 …).
const C = 'remont-v7';  // 1.2.1 — 09.12.2026: отступ между кнопками «Исправить данные» и «Заказ-наряд PDF»; 1.2 — 05.12.2026: скидка 50% на 2-й и след. ремонты (v5 — 1.1.1, v4 — 1.1)
const FILES = ['./', './index.html', './app.js', './logic.js', './i18n.js', './manifest.webmanifest', './icon-192.png', './icon-512.png', './spravochnik.json'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(C).then(c => c.addAll(FILES)));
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
