// Хранит файлы приложения в телефоне, чтобы оно открывалось без интернета.
// После правки файлов на GitHub поменяйте номер версии ниже (remont-v2, remont-v3 …).
const C = 'remont-v15';  // 1.4.4 — 28.12.2026: исправления; 1.4.3 (v14) — 21.12.2026: фото из 1С в «Задании со склада»; 1.4.2 — 21.12.2026: новый клиент в «Задании со склада»; 1.4 — 15.12.2026: этап 2 «Склад»; 1.3.3 — 12.12.2026: цифра непрочитанных уведомлений на значке; 1.3.2 (v10) — само обновляется при открытии; 1.3.1 (v9) — кнопка уведомлений у всех ролей; 1.3 (v8) — 11.12.2026: пуш-уведомления; 1.2.1 — 09.12.2026 (v7); 1.2 — 05.12.2026 (v6); v5 — 1.1.1, v4 — 1.1
const FILES = ['./', './index.html', './app.js', './logic.js', './i18n.js', './manifest.webmanifest', './icon-192.png', './icon-512.png', './spravochnik.json'];

self.addEventListener('install', e => {
  // cache: 'reload' — брать файлы прямо с GitHub, а не из кэша браузера (иначе новая версия могла получить старый app.js).
  e.waitUntil(caches.open(C).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x !== C && x !== BADGE).map(x => caches.delete(x)))));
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
// Цифра на значке (1.3.3, решение владельца 12.12.2026): сколько уведомлений пришло с последнего открытия приложения.
// Счётчик — в отдельном хранилище BADGE (его не стирает смена версии); приложение обнуляет его, когда его открывают.
const BADGE = 'remont-badge';
async function badgeAdd() {
  const c = await caches.open(BADGE);
  const r = await c.match('./badge-n');
  const n = (r ? Number(await r.text()) || 0 : 0) + 1;
  await c.put('./badge-n', new Response(String(n)));
  try { if (self.navigator.setAppBadge) await self.navigator.setAppBadge(n); } catch (er) {}
}
async function onPush(d) {
  const open = d.open || {};
  // Приложение сейчас открыто и на экране — человек и так видит, цифру не прибавляем.
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const seen = wins.some(w => w.visibilityState === 'visible');
  await Promise.all([
    self.registration.showNotification(d.title || 'Ремонт шин', {
      body: d.body || '',
      icon: 'icon-192.png',
      badge: 'icon-192.png',
      tag: d.id || undefined,
      data: { open: open }
    }),
    seen ? null : badgeAdd()
  ]);
}
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (er) { d = { title: 'Ремонт шин', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(onPush(d));
});
// Только для проверки на стенде (localhost): изобразить приход пуша.
self.addEventListener('message', e => {
  if (location.hostname === 'localhost' && e.data && e.data.testPush) e.waitUntil(onPush(e.data.testPush));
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
