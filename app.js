// Учёт ремонта шин — телефон (версия 1.3, 11.12.2026). Этап 1: клиентские шины.
// 1.1: отгрузка менеджером / кладовщиком (самовывоз или ТК, можно без оплаты), кнопка «Исправить данные».
// 1.3: пуш-уведомления — кнопка «Включить уведомления», нажатие на уведомление открывает шину.
// 1.4: этап 2 «Склад» — «Задание со склада» (ходовой размер или под клиента) с подсказками артикулов из остатков 1С,
//      «Не могу найти», вкладка кладовщика «Склад» (обновить / списать в 1С), код состояния 1С при осмотре.
// 1.4.2: в «Задании со склада» под клиента можно завести нового клиента (как в приёмке), 21.12.2026.
// 1.4.3: фото шины из 1С (Google Диск) в «Задании со склада» — в подсказках, в форме после выбора и в карточке, 21.12.2026.
// 1.4.4: исправления — двойное нажатие, вопрос при «Назад» и черновик приёмки, комментарий не стирается, отправка без ожидания,
//      внесено / доплата в карточке, 28.12.2026.
const APP_VERSION = '1.4.4';
// Всё хранится в телефоне; действия копятся в очереди и уходят на сервер сами, когда есть интернет.
(function () {
  'use strict';
  const S = L.S;
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uuid = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID() : 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2));
  const clone = o => JSON.parse(JSON.stringify(o));
  const rub = n => L.num(n).toLocaleString('ru-RU') + ' ₽';
  const hm = t => new Date(t).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  const dt = t => t ? new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
  function age(t) {
    if (!t) return '';
    const h = (Date.now() - t) / 3600000;
    if (h < 1) return 'меньше часа';
    if (h < 24) return Math.floor(h) + ' ч';
    return Math.floor(h / 24) + ' дн';
  }
  function toast(msg) {
    const t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toast.k); toast.k = setTimeout(() => { t.hidden = true; }, 2600);
  }

  // ---------- личная ссылка (адрес сервера и код) ----------
  let cfg = {};
  try { cfg = JSON.parse(localStorage.getItem('remont-cfg') || '{}'); } catch (e) {}
  let relinked = false;
  (function () {
    const h = new URLSearchParams(location.hash.slice(1));
    if (h.get('api') && h.get('t')) {
      relinked = !!cfg.t && cfg.t !== h.get('t');
      cfg = { api: h.get('api'), t: h.get('t') };
      try { localStorage.setItem('remont-cfg', JSON.stringify(cfg)); } catch (e) {}
      history.replaceState(null, '', location.pathname + location.search);
    }
  })();

  async function api(action, data) {
    if (!cfg.api || !cfg.t) throw new Error('откройте свою личную ссылку');
    let r;
    try {
      r = await fetch(cfg.api, { method: 'POST', body: JSON.stringify(Object.assign({ action: action, t: cfg.t }, data || {})) });
    } catch (e) { throw new Error('нет интернета'); }
    let j;
    try { j = await r.json(); } catch (e) { throw new Error('сервер ответил непонятно (код ' + r.status + ')'); }
    if (!j.ok) { const er = new Error(j.error); er.server = true; throw er; }
    return j.data;
  }

  // ---------- хранилище в телефоне (IndexedDB) ----------
  const dbp = new Promise((res, rej) => {
    const q = indexedDB.open('remont', 1);
    q.onupgradeneeded = () => { const d = q.result; d.createObjectStore('kv'); d.createObjectStore('photos', { keyPath: 'pid' }); };
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
  function tx(store, mode, fn) {
    return dbp.then(d => new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      const out = fn(t.objectStore(store));
      t.oncomplete = () => res(out && out.result !== undefined ? out.result : undefined);
      t.onerror = () => rej(t.error);
    }));
  }
  const kvGet = k => tx('kv', 'readonly', s => s.get(k));
  const kvSet = (k, v) => tx('kv', 'readwrite', s => s.put(v, k));
  const photoAll = () => tx('photos', 'readonly', s => s.getAll());
  const photoPut = o => tx('photos', 'readwrite', s => s.put(o));
  const photoDel = k => tx('photos', 'readwrite', s => s.delete(k));

  // ---------- состояние ----------
  let snap = null;      // последнее, что прислал сервер
  let queue = [];       // действия, которые ещё не дошли до сервера
  let rejects = [];     // что сервер не принял (показать человеку)
  let pend = [];        // фото, которые ещё не отправлены
  let st = null;        // snap + действия из очереди = то, что видит человек
  let lastSync = 0, busy = false, netErr = '', srvErr = '';

  function rebuild() {
    st = snap ? clone(snap) : null;
    if (st) queue.forEach(a => { try { L.apply(st, a); } catch (e) {} });
  }
  function me() { return st && st.people[snap.me]; }
  async function saveAll() {
    await kvSet('snap', snap); await kvSet('queue', queue); await kvSet('rejects', rejects); await kvSet('lastSync', lastSync);
  }

  // quiet — не показывать окно ошибки, вернуть её текст (для действий над партией).
  function act(type, uid, p, quiet) {
    const a = { aid: uuid(), t: Date.now(), by: snap.me, type: type, uid: uid || '', p: p || {} };
    let err;
    try { err = L.apply(st, a); } catch (e) { err = e.message; }
    if (err) { if (quiet) return err; alert('Не получилось: ' + err); return false; }
    queue.push(a);
    kvSet('queue', queue);
    return quiet ? '' : true;
  }
  // Одно действие для нескольких шин. Возвращает true, если хоть одно прошло; про непрошедшие — одно окно.
  function actMany(type, list, pFn) {
    const bad = [];
    let okN = 0;
    list.forEach(c => { const e = act(type, c.uid, pFn(c), true); if (e) bad.push((c.num || c.size) + ': ' + e); else okN++; });
    if (bad.length) alert('Сделано: ' + okN + ' из ' + list.length + '.\nНе получилось:\n' + bad.join('\n'));
    return okN > 0;
  }
  const shin = n => n + ' ' + (n % 10 === 1 && n % 100 !== 11 ? 'шина' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'шины' : 'шин');

  // ---------- отправка на сервер ----------
  // 1.4.4: отправка идёт одна за раз. Нажали кнопку, пока она идёт, — сразу после неё уйдёт ещё одна (раньше ждали до минуты).
  let again = false, flight = Promise.resolve();
  function sync() {
    if (!cfg.t) return Promise.resolve();
    if (busy) { again = true; return flight; }
    busy = true; bar();
    flight = (async () => {
      try {
        let ok;
        do {
          again = false;
          ok = await syncActions();
          if (ok && !again) await uploadPhotos();
        } while (ok && again);
      } catch (e) { netErr = e.message; }
      busy = false; bar();
      stockLoad();
    })();
    return flight;
  }
  async function syncActions() {
    try {
      const sent = queue.slice();
      const d = await api('sync', { actions: sent });
      const ids = new Set(sent.map(a => a.aid));
      sent.forEach(a => {
        const e = d.results && d.results[a.aid];
        if (e) {
          const c = (d.cards && d.cards[a.uid]) || (st && st.cards[a.uid]) || {};
          rejects.push({ t: a.t, what: L.NAMES[a.type] || a.type, num: c.num || '', size: c.size || '', err: e });
        }
      });
      queue = queue.filter(a => !ids.has(a.aid));
      delete d.results;
      snap = d; lastSync = Date.now(); netErr = ''; srvErr = '';
      await saveAll();
      rebuild();
      refresh();
      if (openLater) { const o = openLater; openLater = null; if (me() && ((o.uid && st.cards[o.uid]) || (o.b && cards().some(c => c.batch === o.b)))) openFrom(o); }
      pushCheck();
      return true;
    } catch (e) {
      if (e.server) srvErr = e.message; else netErr = e.message;
      return false;
    }
  }
  async function uploadPhotos() {
    let done = 0;
    for (const p of pend.slice().sort((a, b) => a.t - b.t)) {
      if (again) break;  // нажали кнопку — сначала отправить её, потом остальные фото
      const c = snap && snap.cards[p.uid];
      if (!c || !c.num) continue;  // шина ещё не дошла до сервера
      try {
        const r = await api('photo', { uid: p.uid, kind: p.kind, pid: p.pid, b64: p.data.split(',')[1] });
        c.photos = c.photos || [];
        if (!c.photos.some(x => x.pid === r.pid)) c.photos.push(r);
        await photoDel(p.pid);
        pend = pend.filter(x => x.pid !== p.pid);
        done++; bar();
      } catch (e) {
        if (e.server) srvErr = e.message; else netErr = e.message;
        break;
      }
    }
    if (done) { await kvSet('snap', snap); rebuild(); refresh(); }
  }

  // ---------- остатки 1С для подсказок артикулов (1.4) ----------
  // Хранятся в телефоне (работают без интернета); скачиваются заново, только когда на сервере новый отчёт.
  // Строка: [артикул, размер, модель, склад, протектор мм, состояние, заказ клиента]
  let stock = null, stockBusy = false;  // stock = { at, rows }
  const canTask = p => L.anyRole(p, ['Мастер', 'Менеджер', 'Руководитель']);
  async function stockLoad() {
    const p = me(), info = snap && snap.stock;
    if (!p || !canTask(p) || !info || !info.at || (stock && stock.at === info.at) || stockBusy) return;
    stockBusy = true;
    try {
      const d = await api('stock');
      if (d && d.rows && d.rows.length) { stock = { at: d.at, rows: d.rows }; stockIdx = null; await kvSet('stock', stock); }
    } catch (e) {}  // не страшно: подсказки — по старому списку, артикул можно вписать руками
    stockBusy = false;
  }
  // 1.4.3: фото из 1С. В остатках 8-я колонка — id файла на Google Диске; показываем превью Диска
  // (обычная картинка, без скачивания в приложение). Нажатие — крупно. Без интернета — надпись вместо фото.
  const fotoSrc = (id, w) => 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(id) + '&sz=w' + (w || 800);
  function fotoOfArt(art) {
    if (!stock || !art) return '';
    const a = String(art).trim().toLowerCase();
    const r = stock.rows.find(x => String(x[0]).toLowerCase() === a);
    return (r && r[7]) || '';
  }
  function fotoHtml(id, small) {
    if (!id) return '';
    return '<a class="f1c' + (small ? ' sm' : '') + '" href="' + esc(fotoSrc(id, 1600)) + '" target="_blank" rel="noopener noreferrer">' +
      '<img src="' + esc(fotoSrc(id, small ? 160 : 800)) + '" alt="" referrerpolicy="no-referrer" onerror="this.parentNode.classList.add(\'bad\')"></a>';
  }
  let stockIdx = null;
  const normSz = s => String(s || '').toLowerCase().replace(/,/g, '.').replace(/\s+/g, '').replace(/[хx×*]/g, 'x');
  function stockFind(q) {
    if (!stock || !q) return [];
    if (!stockIdx) stockIdx = stock.rows.map(r => ({ r: r, a: String(r[0]).toLowerCase(), s: normSz(r[1]), m: String(r[2]).toLowerCase() }));
    const ql = q.trim().toLowerCase(), qs = normSz(q);
    if (ql.length < 2) return [];
    const out = [], seen = new Set();
    const push = x => { if (!seen.has(x.r[0]) && out.length < 10) { seen.add(x.r[0]); out.push(x.r); } };
    stockIdx.forEach(x => { if (x.a === ql) push(x); });                       // артикул целиком
    stockIdx.forEach(x => { if (x.a.indexOf(ql) === 0) push(x); });            // начало артикула
    stockIdx.forEach(x => { if (qs.length >= 3 && x.s.indexOf(qs) === 0) push(x); });  // размер
    stockIdx.forEach(x => { if (ql.length >= 3 && (x.a.indexOf(ql) > 0 || x.m.indexOf(ql) >= 0)) push(x); });
    return out;
  }
  // Есть ли уже открытая карточка с этим артикулом (чтобы не дать задание дважды).
  const artBusy = art => cards().filter(c => c.art && c.art.toLowerCase() === String(art).trim().toLowerCase() && !L.isFinal(c));

  // ---------- пуш-уведомления (1.3, концепция п. 9а) ----------
  // Подписка телефона хранится на сервере (лист «Пуш-подписки»); отправляет уведомления remeka-server.
  // Кому приходят уведомления о шинах (концепция п. 9а). Кнопку видят все (1.3.1, просьба владельца 12.12.2026):
  // руководителю и администратору пока приходит только «Проверка».
  const PUSH_ROLES = ['Менеджер', 'Мастер', 'Шиномонтажник', 'Кладовщик'];  // 1.4: кладовщику — его дела (решение 15.12.2026)
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = () => (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  const pushCan = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;
  let pushInfo = { on: false };  // on, ep (адрес подписки), key (ключ сервера), sent (когда сообщили серверу), t (чья ссылка)
  try { pushInfo = JSON.parse(localStorage.getItem('remont-push') || '{"on":false}'); } catch (e) {}
  function savePush() { try { localStorage.setItem('remont-push', JSON.stringify(pushInfo)); } catch (e) {} }
  function b64u(s) {
    const b = atob((s + '='.repeat((4 - s.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(b, ch => ch.charCodeAt(0));
  }
  // none — не нужно (роль или сервер без пушей); ios-home — iPhone, открыто не со значка; unsupported; denied; off; on
  function pushState(p) {
    if (!snap || !snap.push || !p) return 'none';
    if (!pushCan()) return isIOS && !standalone() ? 'ios-home' : 'unsupported';
    if (Notification.permission === 'denied') return 'denied';
    return pushInfo.on && Notification.permission === 'granted' ? 'on' : 'off';
  }
  async function pushRegister(force) {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (sub && pushInfo.key && pushInfo.key !== snap.push) { await sub.unsubscribe().catch(() => {}); sub = null; }  // сервер сменил ключ
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64u(snap.push) });
    const j = sub.toJSON();
    if (force || j.endpoint !== pushInfo.ep || pushInfo.t !== cfg.t || Date.now() - (pushInfo.sent || 0) > 86400000) {
      await api('pushSub', { sub: j, dev: isIOS ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Android' : 'Компьютер', lang: (window.I18N && I18N.lang) || 'ru' });
      pushInfo.sent = Date.now(); pushInfo.t = cfg.t;
    }
    pushInfo.on = true; pushInfo.ep = j.endpoint; pushInfo.key = snap.push;
    savePush();
  }
  async function pushOn() {
    try {
      const perm = await Notification.requestPermission();  // спросить можно только по нажатию — поэтому первым делом
      if (perm !== 'granted') {
        pushInfo.on = false; savePush(); render();
        return alert(perm === 'denied' ? 'Уведомления запрещены. Разрешите их в настройках телефона для этого приложения.' : 'Уведомления не включены.');
      }
      await pushRegister(true);
      toast('🔔 Уведомления включены');
    } catch (e) { alert('Не получилось включить уведомления: ' + e.message); }
    render();
  }
  async function pushOff() {
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) { await api('pushUnsub', { endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe(); }
    } catch (e) {}
    pushInfo = { on: false }; savePush();
    toast('Уведомления выключены'); render();
  }
  async function pushTest() {
    try { await pushRegister(false); await api('pushTest'); toast('Отправлено — уведомление придёт в течение минуты'); }
    catch (e) { alert('Не получилось: ' + e.message); }
  }
  // После каждой связи с сервером: подписка жива и сервер о ней знает (раз в сутки напоминаем).
  function pushCheck() {
    const p = me();
    if (!p || !pushInfo.on || !pushCan()) return;
    if (Notification.permission !== 'granted') { pushInfo.on = false; savePush(); return; }
    if (pushState(p) === 'on') pushRegister(false).catch(() => {});
  }
  function pushTop(p) {
    const s = pushState(p);
    if (s === 'off') return '<div class="pushbox"><button class="btn" data-push="on">🔔 Включить уведомления</button>' +
      '<div class="hint">' + (L.anyRole(p, PUSH_ROLES) ? 'Новые шины и дела будут приходить на телефон, даже когда приложение закрыто.'
        : 'Для ваших ролей уведомлений о шинах пока нет — можно включить и проверить, что телефон их принимает.') + '</div></div>';
    if (s === 'ios-home') return '<div class="pushbox hint">🔔 Чтобы на iPhone приходили уведомления: откройте приложение в Safari → «Поделиться» → «На экран «Домой»» и дальше открывайте со значка.</div>';
    return '';
  }
  function pushBottom(p) {
    const s = pushState(p);
    if (s === 'on') return '<div class="muted small pushline">🔔 Уведомления включены · <button class="lnk" data-push="test">Проверить</button> · <button class="lnk" data-push="off">Выключить</button></div>';
    if (s === 'denied') return '<div class="muted small pushline">🔕 Уведомления запрещены в настройках телефона</div>';
    if (s === 'unsupported') return '<div class="muted small pushline">🔕 Этот телефон не умеет уведомления (на iPhone нужна iOS 16.4 или новее)</div>';
    return '';
  }
  // Цифра на значке (1.3.3): приложение открыли — все уведомления считаются прочитанными.
  function badgeClear() {
    if (document.visibilityState !== 'visible') return;
    if (window.caches) caches.open('remont-badge').then(c => c.put('./badge-n', new Response('0'))).catch(() => {});
    if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
  }
  // Открыть то, на что нажали в уведомлении: шину, партию или вкладку.
  let openLater = null;  // шина ещё не пришла с сервера — открыть после обновления
  function openFrom(o) {
    if (!o) return;
    if (leaving || (formDirty() && !confirm(stack[stack.length - 1].ask))) return;
    if (!st || (o.uid && !st.cards[o.uid]) || (o.b && !cards().some(c => c.batch === o.b))) { openLater = o; if (!st) return; }
    if (o.tab) { tab = o.tab; try { localStorage.setItem('remont-tab', tab); } catch (e) {} }
    stack = [{ v: 'home' }];
    if (o.uid && st.cards[o.uid]) stack.push({ v: 'card', uid: o.uid });
    else if (o.b && cards().some(c => c.batch === o.b)) stack.push({ v: 'batch', b: o.b });
    if (stack.length > 1) history.pushState({ d: stack.length }, '');
    render(); window.scrollTo(0, 0);
  }

  // ---------- верхняя строка ----------
  function bar() {
    const n = queue.length, ph = pend.length;
    let t, cls = 'ok';
    if (busy) { t = 'Отправка…'; cls = 'wait'; }
    else if (srvErr) { t = '⚠ ' + srvErr; cls = 'err'; }
    else if (n || ph) {
      t = (netErr ? 'Нет сети · ' : '') + [n ? n + ' действ. ждут отправки' : '', ph ? ph + ' фото ждут отправки' : ''].filter(Boolean).join(', ');
      cls = netErr ? 'off' : 'wait';
    } else if (netErr) { t = 'Нет сети · всё сохранено в телефоне' + (lastSync ? ' · обновлено ' + hm(lastSync) : ''); cls = 'off'; }
    else t = 'Всё отправлено' + (lastSync ? ' · ' + hm(lastSync) : '');
    $('bar').textContent = t;
    $('bar').className = 'bar ' + cls;
    $('notice').hidden = !rejects.length;
    $('notice').textContent = rejects.length ? '⚠ Не принято действий: ' + rejects.length + ' — нажмите, чтобы посмотреть' : '';
  }

  // ---------- переходы между экранами ----------
  let stack = [{ v: 'home' }];
  let tab = '';
  try { tab = localStorage.getItem('remont-tab') || ''; } catch (e) {}
  function go(v, prm) {
    stack.push(Object.assign({ v: v }, prm || {}));
    history.pushState({ d: stack.length }, '');
    render(); window.scrollTo(0, 0);
  }
  // 1.4.4: dirty — в форме уже что-то ввели (текст, фото, работы): при «Назад» спросить, а не стирать молча.
  const ASK = 'Выйти без сохранения? То, что вы ввели, пропадёт.';
  const formDirty = () => { const top = stack[stack.length - 1]; return top.v === 'form' && top.dirty; };
  function touch(box) { const top = stack[stack.length - 1]; if (top.v === 'form' && (!box || $('main').contains(box))) { top.dirty = true; if (top.onTouch) top.onTouch(); } }
  document.addEventListener('input', e => {
    const x = e.target;
    if (x.closest && x.closest('#fbody') && (x.tagName === 'TEXTAREA' || (x.tagName === 'INPUT' && ['radio', 'checkbox', 'file'].indexOf(x.type) < 0))) touch();
  });
  function openForm(title, build) {
    stack.push({ v: 'form', dirty: false, ask: ASK });
    drawn = '';
    history.pushState({ d: stack.length }, '');
    const m = $('main');
    m.innerHTML = '<div class="top"><button class="back" data-back>‹ Назад</button><h2>' + esc(title) + '</h2></div><div id="fbody"></div>';
    window.scrollTo(0, 0);
    build($('fbody'));
  }
  function back() { history.back(); }
  // 1.4.4: выйти из формы после сохранения. Пока выходим (и пока сохраняем) — нажатия не действуют: второе нажатие не создаст вторую шину.
  let leaving = false, leaveT = 0, after = null;
  function lock(on) { leaving = on; clearTimeout(leaveT); }
  function leave(then) {
    lock(true); after = then || null;
    leaveT = setTimeout(() => { leaving = false; }, 2000);  // на всякий случай: приложение не должно «застыть»
    history.back();
  }
  document.addEventListener('click', e => { if (leaving) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);
  window.addEventListener('popstate', () => {
    const saved = leaving, f = after;
    if (!saved && formDirty() && !confirm(stack[stack.length - 1].ask)) { history.pushState({ d: stack.length }, ''); return; }
    lock(false); after = null;
    if (stack.length > 1) stack.pop();
    render();
    if (f) f();
  });
  // 1.4.4: пока человек пишет комментарий или ищет, экран не перерисовываем — обновится, когда закончит (или через 2 минуты без ввода).
  let later = false, typedAt = 0;
  ['focusin', 'input'].forEach(ev => document.addEventListener(ev, () => { typedAt = Date.now(); }));
  document.addEventListener('focusout', () => setTimeout(() => { if (later) refresh(); }, 500));
  function typing() {
    const x = document.activeElement;
    return !!x && $('main').contains(x) && Date.now() - typedAt < 120000 &&
      (x.tagName === 'SELECT' || x.tagName === 'TEXTAREA' || (x.tagName === 'INPUT' && x.type !== 'checkbox' && x.type !== 'radio'));
  }
  function refresh() {
    const top = stack[stack.length - 1];
    if (top.v === 'form') return bar();
    if (typing()) { later = true; return bar(); }
    if (top.v === 'home' && tab === 'people' && $('people') && $('people').dataset.ok) return bar();  // список людей не перезагружать под рукой
    render();
  }

  // 1.4.4: тот же экран рисуется заново — вернуть набранный текст и раскрытые списки.
  let drawn = '';
  const viewKey = () => { const top = stack[stack.length - 1]; return top.v + '|' + (top.uid || top.b || tab); };
  function render() {
    const m = $('main'), keep = drawn && drawn === viewKey() && {
      txt: ['cmt', 'fq'].filter(id => $(id)).map(id => [id, $(id).value]),
      open: Array.from(m.querySelectorAll('details')).map(x => x.open)
    };
    later = false;
    draw(m);
    if (stack[stack.length - 1].v === 'form') return;
    drawn = viewKey();
    if (!keep || keep === true) return;
    keep.txt.forEach(x => { if ($(x[0])) $(x[0]).value = x[1]; });
    m.querySelectorAll('details').forEach((x, i) => { if (keep.open[i]) x.open = true; });
  }
  function draw(m) {
    bar();
    const top = stack[stack.length - 1];
    if (top.v === 'form') return;
    if (!cfg.t) {
      // На iPhone значок на экране «Домой» не видит то, что было открыто в Safari, — ссылку вставляют сюда.
      m.innerHTML = '<div class="empty"><h2>Учёт ремонта шин</h2><p>Вставьте сюда <b>свою личную ссылку</b> — её даёт администратор.</p>' +
        '<textarea id="lnk" rows="4" placeholder="https://airus010100-rem.github.io/remont-shin/#api=…"></textarea>' +
        '<button class="btn big" data-link>Войти</button></div>';
      return;
    }
    if (!st) {
      m.innerHTML = '<div class="empty"><p>Первая загрузка — нужен интернет один раз.</p>' +
        (srvErr ? '<p class="bad">' + esc(srvErr) + '</p>' : netErr ? '<p class="bad">Сейчас: ' + esc(netErr) + '</p>' : '') +
        '<button class="btn" data-sync>Повторить</button></div>';
      return;
    }
    if (!me()) { m.innerHTML = '<div class="empty"><p class="bad">Вас нет в списке людей. Обратитесь к администратору.</p></div>'; return; }
    if (top.v === 'card') return cardView(m, top.uid);
    if (top.v === 'batch') return batchView(m, top.b);
    home(m);
  }

  // ---------- главный экран ----------
  function tabsFor(p) {
    const t = [];
    if (L.has(p, 'Мастер')) t.push(['ceh', 'Цех']);
    if (L.has(p, 'Менеджер')) { t.push(['dela', 'Мои дела']); t.push(['my', 'Мои шины']); }
    if (L.has(p, 'Кладовщик')) t.push(['sklad', 'Склад']);
    if (L.has(p, 'Руководитель')) t.push(['all', 'Все шины']);
    if (L.has(p, 'Администратор')) t.push(['people', 'Люди']);
    if (!t.length) t.push(['none', 'Дела']);
    return t;
  }
  const canAccept = p => L.anyRole(p, ['Мастер', 'Менеджер', 'Руководитель']);
  const cards = () => Object.keys(st.cards).map(k => st.cards[k]);
  const canOrder = p => L.anyRole(p, ['Менеджер', 'Руководитель']);
  // 1.2.1 (09.12.2026): «Подобрать аналог» — только у Натальи; открывает бота «Помощник РЕМЭКА» с поиском по размеру
  const canAnalog = p => !!p && /^Наталья(\s|$)/.test(String(p.name || '').trim());
  const analogUrl = size => 'https://t.me/remeka_pomoshnik_bot?start=p_' +
    btoa(unescape(encodeURIComponent(String(size).trim()))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const byNum = (a, b) => (Number(String(a.num).replace(/\D/g, '')) || 1e9) - (Number(String(b.num).replace(/\D/g, '')) || 1e9) || (a.created - b.created);
  // Очередь цеха (концепция п. 6): «машина ждёт» → клиентские (и под клиента) → склад; внутри — кто дольше ждёт.
  const isW = c => L.kindOf(c) === L.K.W;
  const sortQ = (a, b) => (Number(!!b.wait) - Number(!!a.wait)) || (Number(isW(a)) - Number(isW(b))) || ((a.since || 0) - (b.since || 0));
  const STATUSES = Object.keys(S).map(k => S[k]);
  const stCls = s => 'st st' + STATUSES.indexOf(s);
  const KIND_LBL = { 'склад': 'склад', 'под клиента': 'со склада под клиента' };

  function rowHtml(c) {
    const cl = st.clients[c.client] || {};
    const pn = queue.filter(a => a.uid === c.uid).length + pend.filter(x => x.uid === c.uid).length;
    const kd = L.kindOf(c);
    const who = kd === L.K.W ? '<span class="kw">🏬 склад · арт. ' + esc(c.art || '—') + '</span>'
      : '<span class="cl">' + esc(cl.name || '') + '</span>' + (kd === L.K.U ? ' <small class="kw">со склада · арт. ' + esc(c.art || '—') + '</small>' : '');
    return '<div class="row" data-uid="' + esc(c.uid) + '">' +
      '<div class="r1"><b>' + esc(c.num || 'новая') + '</b> ' + esc(c.size) + ' ' + who +
      (c.batch ? ' <small class="bt">' + esc(c.batchNum || 'партия') + '</small>' : '') + '</div>' +
      '<div class="r2"><span class="' + stCls(c.status) + '">' + esc(c.status) + '</span> · ' + age(c.since) +
      (c.wait && !L.isFinal(c) ? ' · <span class="warn">🚗 машина ждёт</span>' : '') +
      (c.again && c.status === S.AGREE ? ' · <span class="warn">повторно</span>' : '') +
      (c.todo1c && [S.READY1C, S.UTIL1C, S.WO1C].indexOf(c.status) < 0 ? ' · <span class="warn">📝 1С: ' + esc(L.TODO1C[c.todo1c] || c.todo1c) + '</span>' : '') +
      (c.unpaid ? ' · <span class="warn">не оплачена' + (kd === L.K.C ? ', долг ' + rub(L.due(c)) : '') + '</span>'
        : kd === L.K.C && L.paidOf(c) && L.due(c) ? ' · <span class="warn">доплата ' + rub(L.due(c)) + '</span>' : '') +
      (pn ? ' · <span class="pend">⏳ не отправлено</span>' : '') + '</div></div>';
  }
  function section(title, list, hint) {
    if (!list.length) return '';
    return '<h3>' + esc(title) + ' <span class="cnt">' + list.length + '</span></h3>' + (hint ? '<div class="hint">' + esc(hint) + '</div>' : '') +
      list.map(rowHtml).join('');
  }

  function home(m) {
    const p = me();
    const tabs = tabsFor(p);
    if (!tabs.some(t => t[0] === tab)) tab = tabs[0][0];
    let h = '<div class="who">' + esc(p.name) + ' <small>' + esc(p.roles.join(', ')) + '</small></div>' + pushTop(p);
    if (tabs.length > 1) h += '<div class="tabs">' + tabs.map(t => '<button data-tab="' + t[0] + '" class="' + (t[0] === tab ? 'on' : '') + '">' + t[1] + '</button>').join('') + '</div>';
    if (tab !== 'people' && (canAccept(p) || canTask(p))) {
      h += '<div class="pbtns">' + (canAccept(p) ? '<button class="btn big" data-accept>＋ Приёмка шины</button>' : '') +
        (canTask(p) ? '<button class="btn big" data-task>＋ Задание со склада</button>' : '') + '</div>';
    }
    const all = cards();
    let body = '';
    if (tab === 'ceh') {
      const q = s => all.filter(c => c.status === s).sort(sortQ);
      body = section('Осмотреть', q(S.NEW)) +
        section('Задания со склада — найти и осмотреть', q(S.TASK), 'Сначала под клиента, потом на склад. Нет на месте — «Не могу найти» в карточке') +
        section('Начать ремонт', all.filter(c => c.status === S.QUEUE || c.status === S.WQUEUE).sort(sortQ)) + section('В ремонте', q(S.REPAIR)) +
        section('Проверить', q(S.CHECK)) + section('Выдать клиенту', q(S.ISSUE), 'Оплачено или без оплаты');
      const wait = all.filter(c => [S.AGREE, S.UTIL, S.PAY, S.LOST, S.DECIDE, S.READY1C, S.UTIL1C, S.WO1C].indexOf(c.status) >= 0).sort(sortQ);
      if (wait.length) body += '<details class="more"><summary>Ждут менеджера или кладовщика (' + wait.length + ')</summary>' + wait.map(rowHtml).join('') + '</details>';
      if (!body) body = '<div class="empty">Дел нет. Новые шины появятся здесь.</div>';
    } else if (tab === 'dela') {
      const mine = all.filter(c => c.mgr === p.id);
      const q = s => mine.filter(c => c.status === s).sort(sortQ);
      const nomgr = all.filter(c => !c.mgr && !L.isFinal(c) && !isW(c)).sort(sortQ);
      body = section('Согласовать с клиентом', q(S.AGREE), 'Позвоните клиенту: цена ремонта') +
        section('Шина не найдена на складе — нашлась или нет?', q(S.LOST), 'Мастер не нашёл шину по заданию. Ответит кладовщик или вы — кто первый') +
        section('Под клиента: замена или возврат денег', q(S.DECIDE), 'Шины нет на складе или она в утиль — решите с клиентом') +
        section('Утиль — сообщить клиенту', q(S.UTIL), 'Забирает или оставляет (платит за утиль)') +
        section('Готова — сообщить клиенту и отметить оплату', q(S.PAY), 'Можно отгрузить и без оплаты — кнопка в карточке') +
        section('К выдаче — отгрузить клиенту', q(S.ISSUE), 'Самовывоз или отправка в ТК') +
        section('Отгружены без оплаты — ждём деньги', mine.filter(c => c.unpaid).sort((a, b) => a.since - b.since)) +
        section('Без менеджера', nomgr, 'У клиента не выбран менеджер — руководитель может передать');
      if (!body) body = '<div class="empty">Дел нет 👍</div>';
    } else if (tab === 'sklad') {
      const q = s => all.filter(c => c.status === s && L.canShip(c)).sort(sortQ);
      const t1c = what => all.filter(c => c.todo1c === what).sort((a, b) => (a.todoT || 0) - (b.todoT || 0));
      body = section('Обновить 1С — шина готова к продаже', t1c('готова'), 'Перенесите код состояния из карточки в 1С и нажмите «Обновил в 1С»') +
        section('Поставить в 1С «Утиль (реал.)»', t1c('утиль')) +
        section('Списать в 1С — шины нет на складе', t1c('списать')) +
        section('Шина не найдена — проверьте на складе', all.filter(c => c.status === S.LOST).sort(sortQ), 'Мастер не нашёл. Нашлась — «Нашлась», нет — «Нет на складе»') +
        section('К выдаче — оплачено или без оплаты', q(S.ISSUE)) +
        section('Готовы, но не оплачены', q(S.PAY), 'Отгрузка без оплаты — только если менеджер разрешил') +
        section('Отгружены без оплаты', all.filter(c => c.unpaid).sort((a, b) => a.since - b.since));
      if (!body) body = '<div class="empty">Дел нет 👍</div>';
    } else if (tab === 'my') {
      const mine = all.filter(c => c.mgr === p.id);
      const open = mine.filter(c => !L.isFinal(c)).sort((a, b) => (a.since || 0) - (b.since || 0));
      const closed = mine.filter(c => L.isFinal(c)).sort((a, b) => b.since - a.since);
      body = section('В работе', open) + (closed.length ? '<details class="more"><summary>Закрытые за 30 дней (' + closed.length + ')</summary>' + closed.map(rowHtml).join('') + '</details>' : '');
      if (!body) body = '<div class="empty">Ваших шин пока нет.</div>';
    } else if (tab === 'all') {
      body = allView(all);
    } else if (tab === 'people') {
      body = '<div id="people"><div class="muted">Загрузка… (нужен интернет)</div></div>';
    } else {
      body = '<div class="empty">Для ваших ролей (' + esc(p.roles.join(', ')) + ') дела появятся на следующих этапах.</div>';
    }
    const pb = pushBottom(p);
    m.innerHTML = h + body + pb + '<div class="muted small ver' + (pb ? ' wp' : '') + '">Версия ' + APP_VERSION + '</div>';
    if (tab === 'people') peopleView();
    if (tab === 'all') bindAllFilters();
  }

  // ---------- руководитель: все шины ----------
  let flt = { st: '', mgr: '', q: '', closed: false, kind: '' };
  function allView(all) {
    const mgrs = Object.keys(st.people).map(k => st.people[k]).filter(x => L.has(x, 'Менеджер'));
    let list = all.filter(c => flt.closed ? true : !L.isFinal(c) || c.todo1c || c.unpaid);  // 1.4.4: долги видны всегда
    if (flt.st) list = list.filter(c => c.status === flt.st);
    if (flt.mgr) list = list.filter(c => (c.mgr || '-') === flt.mgr);
    if (flt.kind) list = list.filter(c => flt.kind === 'клиентские' ? !isW(c) : L.kindOf(c) !== L.K.C);
    if (flt.q) {
      const q = flt.q.toLowerCase();
      list = list.filter(c => ((c.num || '') + ' ' + c.size + ' ' + c.tire + ' ' + (c.serial || '') + ' ' + (c.art || '') + ' ' + ((st.clients[c.client] || {}).name || '')).toLowerCase().indexOf(q) >= 0);
    }
    list.sort((a, b) => (a.since || 0) - (b.since || 0));
    return '<div class="flt">' +
      '<input id="fq" placeholder="Поиск: Р-номер, размер, клиент, артикул" value="' + esc(flt.q) + '">' +
      '<select id="fkd"><option value="">Клиентские и склад</option>' + ['клиентские', 'со склада'].map(k => '<option value="' + k + '"' + (flt.kind === k ? ' selected' : '') + '>' +
        (k === 'клиентские' ? 'Клиентские (и под клиента)' : 'Со склада (на склад и под клиента)') + '</option>').join('') + '</select>' +
      '<select id="fst"><option value="">Все статусы</option>' + STATUSES.map(s => '<option value="' + esc(s) + '"' + (flt.st === s ? ' selected' : '') + '>' + esc(s) + '</option>').join('') + '</select>' +
      '<select id="fmgr"><option value="">Все менеджеры</option><option value="-"' + (flt.mgr === '-' ? ' selected' : '') + '>Без менеджера</option>' +
      mgrs.map(x => '<option value="' + esc(x.id) + '"' + (flt.mgr === x.id ? ' selected' : '') + '>' + esc(x.name) + '</option>').join('') + '</select>' +
      '<label class="chk"><input type="checkbox" id="fcl"' + (flt.closed ? ' checked' : '') + '> показать закрытые</label></div>' +
      '<div class="hint">Сверху — те, что дольше всех на своём этапе. Найдено: ' + list.length + '</div>' +
      (list.length ? list.map(rowHtml).join('') : '<div class="empty">Ничего не найдено</div>');
  }
  function bindAllFilters() {
    const upd = () => { flt = { q: $('fq').value.trim(), st: $('fst').value, mgr: $('fmgr').value, closed: $('fcl').checked, kind: $('fkd').value }; render(); };
    $('fst').onchange = upd; $('fmgr').onchange = upd; $('fcl').onchange = upd; $('fkd').onchange = upd;
    $('fq').onchange = upd;
  }

  // ---------- администратор: люди и ссылки ----------
  async function peopleView() {
    const box = $('people');
    let list;
    try { list = await api('adminList'); } catch (e) { box.innerHTML = '<div class="bad">Не загрузилось: ' + esc(e.message) + '. Экран «Люди» работает только при интернете.</div>'; return; }
    drawPeople(list);
  }
  function drawPeople(list) {
    const box = $('people');
    if (!box) return;
    box.dataset.ok = '1';
    // 1.4: состояние остатков 1С (концепция п. 8: «когда пришли остатки из 1С»; больше 3 ч — тревога).
    const si = (snap && snap.stock) || {};
    const old = !si.at || Date.now() - si.at > 3 * 3600000;
    const stockLine = '<div class="card' + (old ? ' warn' : '') + '">Остатки 1С для подсказок: ' +
      (si.at ? 'отчёт от ' + dt(si.at) + ', ' + si.n + ' шин' + (old ? ' — ⚠ старше 3 часов: проверьте рассылку 1С и remeka-server' : ' ✅') : '⚠ ещё не приходили') + '</div>';
    box.innerHTML = stockLine + '<button class="btn" data-padd>＋ Добавить человека</button>' + list.map(x =>
      '<div class="person' + (x.active ? '' : ' off') + '"><div><b>' + esc(x.name) + '</b> ' + (x.active ? '' : '<span class="bad">отключён</span>') +
      '<br><small>' + esc(x.roles.join(', ')) + '</small></div><div class="pbtn">' +
      (x.active ? '<button data-pcopy="' + esc(x.id) + '">Ссылка</button>' : '') +
      '<button data-pedit="' + esc(x.id) + '">Изменить</button>' +
      '<button data-pnew="' + esc(x.id) + '">Новая ссылка</button>' +
      '<button data-poff="' + esc(x.id) + '">' + (x.active ? 'Отключить' : 'Включить') + '</button></div></div>').join('');
    box.onclick = async e => {
      const b = e.target.closest('button');
      if (!b) return;
      const find = id => list.find(x => x.id === id);
      try {
        if (b.dataset.padd != null) return personForm(null, l => { list = l; });
        if (b.dataset.pedit) return personForm(find(b.dataset.pedit), l => { list = l; });
        if (b.dataset.pcopy) return shareLink(find(b.dataset.pcopy));
        if (b.dataset.pnew) {
          const x = find(b.dataset.pnew);
          if (!confirm('Выдать ' + x.name + ' новую ссылку? Старая сразу перестанет работать.')) return;
          list = await api('adminLink', { id: x.id }); drawPeople(list);
          shareLink(list.find(y => y.id === x.id));
          return;
        }
        if (b.dataset.poff) {
          const x = find(b.dataset.poff);
          if (x.active && !confirm('Отключить ' + x.name + '? Его ссылка сразу перестанет работать. История останется с его именем.')) return;
          list = await api('adminSave', { id: x.id, name: x.name, roles: x.roles, active: !x.active }); drawPeople(list);
          toast(x.active ? 'Отключён' : 'Включён');
        }
      } catch (er) { alert('Не получилось: ' + er.message); }
    };
  }
  async function shareLink(x) {
    if (!x) return;
    const text = 'Учёт ремонта шин — личная ссылка для ' + x.name + ' (никому не пересылать): ' + x.link;
    if (navigator.share) { try { await navigator.share({ title: 'Учёт ремонта шин', text: text }); return; } catch (e) {} }
    try { await navigator.clipboard.writeText(x.link); toast('Ссылка скопирована'); } catch (e) { prompt('Скопируйте ссылку:', x.link); }
  }
  function personForm(x, onList) {
    openForm(x ? 'Изменить: ' + x.name : 'Новый человек', f => {
      f.innerHTML = '<label>Имя<input id="pn" value="' + esc(x ? x.name : '') + '"></label><div class="lbl">Роли</div>' +
        L.ROLES.map(r => '<label class="chk"><input type="checkbox" value="' + esc(r) + '"' + (x && x.roles.indexOf(r) >= 0 ? ' checked' : '') + '> ' + esc(r) + '</label>').join('') +
        '<button class="btn big" id="psave">Сохранить</button>';
      $('psave').onclick = async () => {
        const bt = $('psave');
        bt.disabled = true;
        const roles = Array.from(f.querySelectorAll('input[type=checkbox]:checked')).map(i => i.value);
        try {
          const l = await api('adminSave', { id: x ? x.id : '', name: $('pn').value.trim(), roles: roles, active: x ? x.active : true });
          onList(l); toast('Сохранено'); leave();
          if (!x) { const nx = l[l.length - 1]; setTimeout(() => shareLink(nx), 400); }
        } catch (e) { bt.disabled = false; alert('Не получилось: ' + e.message); }
      };
    });
  }

  // ---------- карточка шины ----------
  const ACT_LABEL = {
    inspect: '🔍 Осмотр', agree: '📞 Согласование с клиентом', util: '📞 Утиль — решение клиента', start: '🔧 Начать ремонт',
    hidden: '⚠ Скрытое повреждение', done: '✅ Ремонт закончен', check: '🔎 Проверка', pay: '💳 Отметить оплату',
    issue: '📦 Выдать / отгрузить', reassign: '👤 Передать другому менеджеру', edit: '✏ Исправить данные',
    lost: '❓ Не могу найти на складе', found: '✅ Нашлась', nostock: '❌ Нет на складе', decide: '📞 Замена или возврат денег',
    c1: '📝 Обновил в 1С'
  };
  const thumb = id => 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(id) + '&sz=w400';
  function photosOf(c, kind) {
    const a = (c.photos || []).filter(x => x.kind === kind).map(x => ({ src: thumb(x.id), big: 'https://drive.google.com/file/d/' + x.id + '/view' }));
    return a.concat(pend.filter(x => x.uid === c.uid && x.kind === kind).map(x => ({ src: x.data, big: '', local: true })));
  }
  function photoStrip(c, kind) {
    const a = photosOf(c, kind);
    if (!a.length) return '';
    return '<div class="lbl">Фото «' + kind + '»</div><div class="ph">' + a.map(x =>
      (x.big ? '<a href="' + esc(x.big) + '" target="_blank" rel="noopener">' : '<span>') + '<img src="' + esc(x.src) + '" alt="">' +
      (x.local ? '<i>⏳</i>' : '') + (x.big ? '</a>' : '</span>')).join('') + '</div>';
  }
  function worksTable(c) {
    if (!(c.works || []).length) return '';
    const d = L.discOf(c.works, c.disc);
    return '<div class="lbl">Работы</div><table class="wt">' + c.works.map(w => '<tr><td>' + esc(w.name) + (w.wedge ? ' <small>(клинья)</small>' : '') +
      (w.qty > 1 ? ' ×' + w.qty : '') + '</td><td>' + rub(L.num(w.price) * (w.qty || 1)) + '</td></tr>').join('') +
      (d ? '<tr><td>Скидка 50% на 2-й и след. ремонты</td><td>−' + rub(d) + '</td></tr>' : '') +
      '<tr class="tot"><td>Итого по работам</td><td>' + rub(L.sumWorks(c.works, c.disc)) + '</td></tr></table>';
  }

  // 1.4.4: «внесено 5 000 ₽, осталось доплатить 3 000 ₽» — когда сумма выросла после оплаты.
  function paidNote(list) {
    const got = list.reduce((s, c) => s + (c.pay === 'без оплаты' ? 0 : Math.min(L.paidOf(c), L.toPay(c))), 0), due = list.reduce((s, c) => s + L.due(c), 0);
    return got && due ? 'внесено ' + rub(got) + ', осталось доплатить ' + rub(due) : '';
  }
  function cardView(m, uid) {
    const c = st.cards[uid];
    if (!c) { m.innerHTML = '<div class="top"><button class="back" data-back>‹ Назад</button></div><div class="empty">Шина не найдена</div>'; return; }
    const p = me();
    const cl = st.clients[c.client] || {};
    const mg = st.people[c.mgr];
    const acts = L.actionsFor(p, c);
    const pp = c.people || {};
    const tel = cl.phone ? '<a href="tel:' + esc(cl.phone.replace(/[^\d+]/g, '')) + '">' + esc(cl.phone) + '</a>' : '';
    const kd = L.kindOf(c);
    let h = '<div class="top"><button class="back" data-back>‹ Назад</button><h2>' + esc(c.num || 'Новая шина') + ' · ' + esc(c.size) + '</h2></div>';
    if (!c.num) h += '<div class="hint">Номер Р-… появится, когда карточка дойдёт до сервера.</div>';
    h += '<div class="card"><div class="' + stCls(c.status) + ' stbig">' + esc(c.status) + '</div>' +
      '<div class="muted">' + age(c.since) + ' на этапе · ' + esc(c.statusBy || '') + ', ' + dt(c.since) + '</div>' +
      (c.wait && !L.isFinal(c) ? '<div class="warn">🚗 Машина ждёт — в первую очередь</div>' : '') +
      (c.again && c.status === S.AGREE ? '<div class="warn">Повторное согласование: скрытое повреждение</div>' : '') +
      (c.todo1c ? '<div class="warn">📝 Кладовщику в 1С: ' + esc(L.TODO1C[c.todo1c] || c.todo1c) + ' (арт. ' + esc(c.art || '—') + ')</div>' : '') +
      '<dl>' +
      (kd !== L.K.C ? '<dt>Откуда</dt><dd><b>' + (kd === L.K.W ? 'На склад' : 'Со склада под клиента') + '</b>' +
        '<br>Артикул <b>' + esc(c.art || '—') + '</b>' + (c.store ? ' · ' + esc(c.store) : '') + (c.depth ? ' · протектор ' + esc(c.depth) + ' мм' : '') +
        (c.code0 ? '<br>В 1С было: ' + esc(c.code0) : '') + '</dd>' : '') +
      (kd !== L.K.C && c.code ? '<dt>Что сделано</dt><dd><b>' + esc(c.code) + '</b></dd>' : '') +
      (kd !== L.K.W ? '<dt>Клиент</dt><dd>' + esc(cl.name || '—') + (tel ? '<br>' + tel : '') + '</dd>' : '') +
      (kd !== L.K.W || mg ? '<dt>Менеджер</dt><dd>' + esc(mg ? mg.name : 'не выбран') + '</dd>' : '') +
      '<dt>Шина</dt><dd>' + esc([c.size, c.tire].filter(Boolean).join(' · ')) + (c.serial ? '<br>Сер. № ' + esc(c.serial) : '') + '</dd>' +
      (kd === L.K.C ? '<dt>Группа прайса</dt><dd>' + esc(c.group || '—') + '</dd>' : '') +
      (c.disk ? '<dt>На диске</dt><dd>да</dd>' : '') +
      (c.approx ? '<dt>Примерная цена</dt><dd>' + esc(c.approx) + '</dd>' : '') +
      (c.note ? '<dt>Заметка</dt><dd class="notr">' + esc(c.note) + '</dd>' : '') +
      (kd === L.K.U ? '<dt>Оплата шины</dt><dd>' + esc(c.pay) + (c.method ? ' (' + esc(c.method) + ')' : '') + '</dd>' : '') +
      (kd === L.K.C ? '<dt>К оплате</dt><dd><b>' + rub(L.toPay(c)) + '</b> · ' + esc(c.pay) + (c.method ? ' (' + esc(c.method) + ')' : '') + (paidNote([c]) ? '<br><span class="warn">' + paidNote([c]) + '</span>' : '') +
        (L.overpaid(c) && !L.isFinal(c) ? '<br><span class="warn">Клиент внёс лишнее: ' + rub(L.overpaid(c)) + '</span><br><small>Когда вернёте, отметьте оплату ещё раз.</small>' : '') + '</dd>' : '') +
      (c.outcome ? '<dt>Итог</dt><dd>' + esc(c.outcome) + '</dd>' : '') +
      (c.ship ? '<dt>Отгрузка</dt><dd>' + esc(c.ship) + (pp.issued ? ' · ' + esc(pp.issued) : '') + '</dd>' : '') +
      '</dl>' + (kd !== L.K.C && (c.foto || fotoOfArt(c.art)) ? '<div class="lbl">Фото из 1С (нажмите — крупно)</div>' + fotoHtml(c.foto || fotoOfArt(c.art)) : '') +
      (c.unpaid ? '<div class="warn">⚠ Отгружена без оплаты' + (kd === L.K.C ? ' — долг ' + rub(L.due(c)) : '') + '</div>' : '') +
      worksTable(c) + photoStrip(c, 'до') + photoStrip(c, 'после') + '</div>';
    const main = acts.filter(t => t !== 'edit');
    if (main.length) h += '<div class="acts">' + main.map(t => '<button class="btn big" data-act="' + t + '">' + ACT_LABEL[t] + '</button>').join('') + '</div>';
    else if (!L.isFinal(c)) h += '<div class="hint">Сейчас шаг за другим человеком.</div>';
    const small = [];
    if (acts.indexOf('edit') >= 0) small.push('<button class="btn" data-act="edit">' + ACT_LABEL.edit + '</button>');
    if (canOrder(p) && kd === L.K.C) small.push('<button class="btn" data-order="' + esc(c.uid) + '">📄 Заказ-наряд PDF</button>');
    if (kd !== L.K.C && !L.isFinal(c)) small.push('<button class="btn" data-pic="' + esc(c.uid) + '">🖼 Картинка для мастера</button>');
    if (canAnalog(p) && c.size) small.push('<a class="btn" href="' + esc(analogUrl(c.size)) + '" target="_blank" rel="noopener">🔎 Подобрать аналог со склада</a>');
    if (small.length) h += '<div class="acts">' + small.join('') + '</div>';
    if (c.batch) {
      const sib = cards().filter(x => x.batch === c.batch).sort(byNum);
      h += '<div class="card"><div class="lbl">Партия ' + esc(c.batchNum || '(номер после отправки)') + ' · ' + shin(sib.length) + '</div>' +
        sib.filter(x => x.uid !== c.uid).map(rowHtml).join('') +
        '<button class="btn" data-batch="' + esc(c.batch) + '">' + (kd === L.K.W ? '📦 Вся партия' : '📦 Вся партия: согласование, оплата, отгрузка') + '</button></div>';
    }
    h += '<div class="card"><div class="lbl">История</div><ul class="hist notr">' + (c.hist || []).slice().reverse().map(x =>
      '<li><span>' + dt(x.t) + '</span> <b>' + esc(x.by) + '</b>: ' + esc(x.what) + '</li>').join('') + '</ul>' +
      '<div class="cm"><input id="cmt" placeholder="Комментарий"><button class="btn" data-cmt>Добавить</button></div>' +
      '<div class="muted small">' + (kd === L.K.C ? 'Принял: ' : 'Задание дал: ') + esc(pp.accepted || '—') + ' · Осмотр: ' + esc(pp.inspected || '—') + ' · Ремонт: ' + esc(pp.repaired || '—') +
      ' · Проверка: ' + esc(pp.checked || '—') + (kd === L.K.W ? ' · 1С: ' + esc(pp.c1 || '—') : ' · Выдал: ' + esc(pp.issued || '—')) + '</div></div>';
    m.innerHTML = h;
  }

  function doAct(type, uid, p) {
    if (!act(type, uid, p)) return false;
    saveAll(); render(); sync();
    return true;
  }
  function submitForm(type, uid, p) {
    if (!act(type, uid, p)) return false;
    saveAll(); leave(); sync();
    return true;
  }

  // ---------- выбор работ по прайсу ----------
  const WEDGE_RE = /^(Снятие колеса|Установка колеса|Разбортовка|Забортовка)/i;
  function worksEditor(box, groupName, init, opts) {
    opts = opts || {};
    const P = snap.price || { groups: [], works: [], wedge: [] };
    const gi = P.groups.indexOf(groupName);
    const items = P.works.map(w => ({ w: w, pr: gi >= 0 ? L.parsePrice(w.prices[gi]) : { manual: true, min: 0, price: 0, text: 'цена вручную' } }))
      .filter(x => !x.pr.none);
    const wp = gi >= 0 && P.wedge && P.wedge.length ? L.parsePrice(P.wedge[gi]) : { none: true };
    let rows = (init || []).map(w => Object.assign({}, w));
    let wedge = rows.some(w => w.wedge);
    let disc = !!opts.disc;
    const prOf = id => { const x = items.find(i => i.w.id === id); return x ? x.pr : { manual: true, min: 0, price: 0 }; };
    const locked = r => !opts.editAll && (r.wedge || prOf(r.id).fixed);
    const full = () => rows.reduce((s, r) => s + L.num(r.price) * (L.num(r.qty) || 1), 0);
    const cut = () => opts.noDisc ? 0 : L.discOf(rows.map(r => ({ kind: r.kind, qty: r.qty, price: r.price })), disc);
    const total = () => full() - cut();
    const totalText = () => cut() ? rub(total()) + ' <small>(без скидки ' + rub(full()) + ', скидка −' + rub(cut()) + ')</small>' : rub(total());
    function hint(r) {
      const pr = prOf(r.id);
      if (r.wedge) return ' · клинья';
      if (pr.max) return ' · ' + pr.min + '–' + pr.max;
      if (pr.min && !pr.fixed) return ' · не меньше ' + pr.min;
      if (pr.manual) return ' · цена вручную';
      return '';
    }
    function draw() {
      box.innerHTML = (wp.none ? '' : '<label class="chk"><input type="checkbox" data-wedge' + (wedge ? ' checked' : '') + '> Диск под клинья (футорки): снятие, установка, разбортовка, забортовка — по ' + wp.price + ' ₽</label>') +
        '<div class="wrows">' + (rows.length ? rows.map((r, i) =>
          '<div class="wrow"><div class="wn">' + esc(r.name) + '<small>' + esc(r.kind) + esc(hint(r)) + '</small></div>' +
          '<div class="wq"><label>шт<input type="number" inputmode="numeric" min="1" value="' + r.qty + '" data-i="' + i + '" data-f="qty"></label>' +
          '<label>₽ за шт<input type="number" inputmode="numeric" min="0" value="' + r.price + '" data-i="' + i + '" data-f="price"' + (locked(r) ? ' readonly' : '') + '></label>' +
          '<button class="x" data-del="' + i + '">✕</button></div></div>').join('') : '<div class="muted">Работы не выбраны</div>') + '</div>' +
        (opts.noDisc ? '' : '<label class="chk"><input type="checkbox" data-disc' + (disc ? ' checked' : '') + '> Скидка 50% на 2-й и следующие ремонты (вулканизация; самый дорогой — по полной цене)</label>') +
        '<div class="sum">Итого: <b data-total>' + totalText() + '</b></div>' +
        '<details class="pick"' + (rows.length ? '' : ' open') + '><summary>＋ Добавить работу</summary>' +
        (gi < 0 ? '<div class="muted">Группа прайса не выбрана — цены вводятся вручную</div>' : '') +
        items.map((x, k) => '<button class="pw" data-add="' + k + '"><span>' + esc(x.w.name) + '</span><b>' + esc(x.pr.text) + '</b></button>').join('') + '</details>';
    }
    box.oninput = e => {
      const i = e.target.dataset.i;
      if (i == null) return;
      rows[i][e.target.dataset.f] = e.target.value;
      box.querySelector('[data-total]').innerHTML = totalText();
    };
    box.onclick = e => {
      const b = e.target.closest('[data-add],[data-del],[data-wedge],[data-disc]');
      if (!b) return;
      if (b.dataset.add != null) {
        e.preventDefault();
        const x = items[b.dataset.add];
        const isW = wedge && WEDGE_RE.test(x.w.name);
        rows.push({ id: x.w.id, name: x.w.name, kind: x.w.kind, qty: 1, price: isW ? wp.price : (x.pr.price || 0), wedge: isW });
        draw(); touch(box); toast('Добавлено: ' + x.w.name);
      } else if (b.dataset.del != null) {
        rows.splice(Number(b.dataset.del), 1); draw(); touch(box);
      } else if (b.dataset.wedge != null) {
        wedge = b.checked;
        rows.forEach(r => {
          if (!WEDGE_RE.test(r.name)) return;
          r.wedge = wedge; r.price = wedge ? wp.price : (prOf(r.id).price || 0);
        });
        draw();
      } else if (b.dataset.disc != null) {
        disc = b.checked;
        box.querySelector('[data-total]').innerHTML = totalText();
      }
    };
    draw();
    return {
      get() {
        rows.forEach(r => {
          const pr = prOf(r.id);
          if (!opts.editAll && !r.wedge && pr.min && L.num(r.price) < pr.min) throw new Error('«' + r.name + '»: цена не меньше ' + pr.min + ' ₽');
          if (L.num(r.qty) < 1) throw new Error('«' + r.name + '»: количество не меньше 1');
        });
        return rows.map(r => ({ id: r.id, name: r.name, kind: r.kind, qty: Math.round(L.num(r.qty)) || 1, price: L.num(r.price), wedge: !!r.wedge }));
      },
      disc: () => disc,
      rows: () => rows
    };
  }

  // ---------- фото ----------
  function compress(file) {
    return new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => {
        const M = 1400, k = Math.min(1, M / Math.max(img.width, img.height));
        const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(img.src);
        res(c.toDataURL('image/jpeg', 0.75));
      };
      img.onerror = () => rej(new Error('не удалось открыть фото'));
      img.src = URL.createObjectURL(file);
    });
  }
  // Поле фото: arr — новые фото (dataURL), already — сколько уже есть у шины.
  function photoPicker(box, arr, already, max) {
    function draw() {
      const n = already + arr.length;
      box.innerHTML = '<div class="ph">' + arr.map((d, i) => '<span><img src="' + d + '" alt=""><button class="x" data-pdel="' + i + '">✕</button></span>').join('') + '</div>' +
        '<div class="muted">Фото: ' + n + ' из ' + max + (already ? ' (уже было ' + already + ')' : '') + '</div>' +
        (n < max ? '<div class="pbtns"><label class="btn">📷 Снять<input type="file" accept="image/*" capture="environment" hidden></label>' +
          '<label class="btn">🖼 Из галереи<input type="file" accept="image/*" multiple hidden></label></div>' : '');
      box.querySelectorAll('input[type=file]').forEach(inp => {
        inp.onchange = async () => {
          const files = Array.from(inp.files || []);  // сначала забрать файлы, потом очищать поле
          inp.value = '';
          box.dataset.busy = '1';
          for (const f of files) {
            if (already + arr.length >= max) { toast('Не больше ' + max + ' фото'); break; }
            try { arr.push(await compress(f)); } catch (e) { alert(e.message); }
          }
          delete box.dataset.busy;
          draw(); touch(box);
        };
      });
    }
    box.onclick = e => { const b = e.target.closest('[data-pdel]'); if (b) { arr.splice(Number(b.dataset.pdel), 1); draw(); touch(box); } };
    draw();
  }
  async function savePhotos(uid, kind, arr) {
    let t = Date.now();
    for (const d of arr) {
      const o = { pid: uuid(), uid: uid, kind: kind, data: d, t: t++ };
      await photoPut(o);
      pend.push(o);
    }
  }

  // ---------- справочник размеров и брендов (из приложения приёма шин) ----------
  let SPR = { size: [], brand: [] };
  fetch('spravochnik.json').then(r => r.json()).then(j => { SPR = j; }).catch(() => {});
  const dl = (id, arr) => '<datalist id="' + id + '">' + (arr || []).map(v => '<option value="' + esc(v) + '">').join('') + '</datalist>';

  // ---------- черновик приёмки (1.4.4) ----------
  // Пока приёмка не сохранена, она лежит в памяти телефона: случайно вышли или телефон закрыл приложение во время съёмки — можно продолжить.
  // Фото лежат отдельно от текста, чтобы не переписывать их на каждую букву.
  const dropDraft = () => Promise.all([kvSet('draft', null), kvSet('draftPh', null)]).catch(() => {});

  // ---------- приёмка ----------
  function formAccept() {
    openForm('Приёмка шины', f => {
      const p = me();
      const P = snap.price || { groups: [] };
      const mgrs = Object.keys(st.people).map(k => st.people[k]).filter(x => x.active !== false && L.has(x, 'Менеджер'));
      let client = null;
      f.innerHTML =
        '<div class="lbl">Клиент</div><div id="csel"></div>' +
        '<div id="cfind"><input id="cq" placeholder="Название или телефон клиента" autocomplete="off"><div id="cres"></div>' +
        '<button class="btn" id="cnew">＋ Новый клиент</button></div>' +
        '<div id="cnewbox" hidden class="card"><label>Название / имя<input id="cn"></label><label>Телефон<input id="cp" type="tel"></label>' +
        '<label>Менеджер клиента<select id="cm"><option value="">— выберите —</option>' + mgrs.map(x => '<option value="' + esc(x.id) + '"' + (x.id === p.id ? ' selected' : '') + '>' + esc(x.name) + '</option>').join('') + '</select></label></div>' +
        '<label class="chk"><input type="checkbox" id="wt"> Машина ждёт (клиент на месте)</label>' +
        dl('dlsz', SPR.size) + dl('dlbr', SPR.brand) +
        '<div id="tires"></div>' +
        '<div class="hint">Клиент привёз несколько шин — добавьте их сюда же: будет одна партия, у каждой шины своя карточка.</div>' +
        '<div class="pbtns"><button class="btn" id="addsame">＋ Ещё такая же шина</button><button class="btn" id="addnew">＋ Другая шина</button></div>' +
        '<button class="btn big" id="save">Принять шину</button>';
      // Каждая шина — свой блок: размер, группа, марка, серийный №, фото.
      const tires = [];
      const gOpts = '<option value="">— выберите —</option>' + P.groups.map(g => '<option value="' + esc(g) + '">' + esc(g) + '</option>').join('');
      function renum() {
        tires.forEach((t, i) => {
          t.q('.tno').textContent = tires.length > 1 ? 'Шина ' + (i + 1) + ' из ' + tires.length : 'Шина';
          t.q('.tdel').hidden = tires.length < 2;
        });
        $('save').textContent = tires.length > 1 ? 'Принять ' + shin(tires.length) + ' (партия)' : 'Принять шину';
      }
      function addTire(from, photos) {
        const box = document.createElement('div');
        box.className = 'card tire';
        box.innerHTML = '<div class="thead"><b class="tno"></b><button class="link tdel">убрать</button></div>' +
          '<label>Размер<input class="sz" list="dlsz" placeholder="например 315/80R22.5" autocomplete="off"></label>' +
          '<label>Группа прайса<select class="gr">' + gOpts + '</select></label>' +
          '<label>Шина: бренд, модель<input class="tr" list="dlbr" autocomplete="off"></label>' +
          '<label>Серийный номер (если есть)<input class="sn"></label>' +
          '<label class="chk"><input type="checkbox" class="dk"> На диске</label>' +
          '<label>Примерная цена, если называли клиенту<input class="ap" inputmode="numeric"></label>' +
          '<label>Заметка<textarea class="nt" rows="2"></textarea></label>' +
          '<div class="lbl">Фото «до» (1–5, обязательно)</div><div class="phs"></div>';
        $('tires').appendChild(box);
        const t = { box: box, photos: [], touched: false, q: s => box.querySelector(s) };
        if (from) {
          ['.sz', '.gr', '.tr', '.ap'].forEach(s => { t.q(s).value = from.q(s).value; });
          t.q('.dk').checked = from.q('.dk').checked;
          t.touched = from.touched;
        }
        t.q('.sz').oninput = () => { if (!t.touched) t.q('.gr').value = L.guessGroup(t.q('.sz').value, P.groups); };
        t.q('.gr').onchange = () => { t.touched = true; touch(); };
        t.q('.tdel').onclick = e => {
          e.preventDefault();
          if ((t.photos.length || t.q('.sz').value) && !confirm('Убрать эту шину из приёмки?')) return;
          box.remove(); tires.splice(tires.indexOf(t), 1); renum(); touch();
        };
        if (photos) t.photos.push.apply(t.photos, photos);
        photoPicker(t.q('.phs'), t.photos, 0, 5);
        tires.push(t); renum();
        return t;
      }
      addTire();
      $('addsame').onclick = () => { const t = addTire(tires[tires.length - 1]); t.q('.sn').focus(); t.box.scrollIntoView({ block: 'start' }); };
      $('addnew').onclick = () => { const t = addTire(); t.q('.sz').focus(); t.box.scrollIntoView({ block: 'start' }); };
      const allClients = () => Object.keys(st.clients).map(k => st.clients[k]);
      function showSel() {
        $('csel').innerHTML = client ? '<div class="card sel"><b>' + esc(client.name) + '</b> ' + esc(client.phone || '') + '<br><small>Менеджер: ' +
          esc((st.people[client.mgr] || {}).name || 'не выбран') + '</small> <button class="link" id="cchg">изменить</button></div>' : '';
        $('cfind').hidden = !!client;
        if (client) { $('cnewbox').hidden = true; $('cchg').onclick = () => { client = null; showSel(); }; }
      }
      $('cq').oninput = () => {
        const q = $('cq').value.trim().toLowerCase();
        const res = q ? allClients().filter(c => (c.name + ' ' + c.phone).toLowerCase().indexOf(q) >= 0).slice(0, 8) : [];
        $('cres').innerHTML = res.map(c => '<button class="pw" data-cid="' + esc(c.id) + '"><span>' + esc(c.name) + '</span><b>' + esc(c.phone || '') + '</b></button>').join('');
      };
      $('cres').onclick = e => { const b = e.target.closest('[data-cid]'); if (b) { client = st.clients[b.dataset.cid]; showSel(); touch(); } };
      $('cnew').onclick = () => { $('cnewbox').hidden = false; $('cn').value = $('cq').value; $('cn').focus(); };
      $('save').onclick = async () => {
        let newClient = null;
        if (!client) {
          if ($('cnewbox').hidden) return alert('Выберите клиента или нажмите «Новый клиент»');
          const name = $('cn').value.trim();
          if (!name) return alert('Впишите название клиента');
          if (!$('cm').value) return alert('Выберите менеджера клиента');
          newClient = { id: 'c-' + uuid(), name: name, phone: $('cp').value.trim(), mgr: $('cm').value };
        }
        for (let i = 0; i < tires.length; i++) {
          const t = tires[i], no = tires.length > 1 ? 'Шина ' + (i + 1) + ': ' : '';
          const why = !t.q('.sz').value.trim() ? 'впишите размер' : !t.q('.gr').value ? 'выберите группу прайса' : !t.photos.length ? 'нужно хотя бы одно фото «до»' : '';
          if (why) { t.box.scrollIntoView({ block: 'start' }); return alert(no + why); }
        }
        if (f.querySelector('[data-busy]')) return toast('Фото ещё готовится, подождите секунду');
        lock(true); saved = true;  // дальше нажатия не действуют, черновик не пишется
        if (newClient && !act('client', '', newClient)) { saved = false; return lock(false); }
        const n = tires.length;
        const batch = n > 1 ? 'b-' + uuid() : '';
        const uids = [];
        for (const t of tires) {
          const uid = 'k-' + uuid();
          const ok = act('create', uid, {
            client: newClient ? newClient.id : client.id, size: t.q('.sz').value.trim(), group: t.q('.gr').value, tire: t.q('.tr').value.trim(),
            serial: t.q('.sn').value.trim(), disk: t.q('.dk').checked, wait: $('wt').checked, approx: t.q('.ap').value.trim(),
            note: t.q('.nt').value.trim(), batch: batch, of: n
          });
          if (!ok) break;
          uids.push(uid);
          try { await savePhotos(uid, 'до', t.photos); } catch (e) { alert('Фото не записались в память телефона: ' + e.message); }
        }
        await saveAll().catch(() => {});
        if (!uids.length) { saved = false; return lock(false); }
        await dropDraft();
        toast(n > 1 ? 'Принято ' + shin(uids.length) + ' — партия' : 'Шина принята');
        leave(() => batch ? go('batch', { b: batch }) : go('card', { uid: uids[0] }));
        sync();
      };
      showSel();
      // 1.4.4: черновик
      const top = stack[stack.length - 1];
      top.ask = 'Выйти из приёмки? Черновик останется в телефоне: откройте приёмку ещё раз, чтобы продолжить.';
      let saved = false, ready = false, timer = 0, phKey = '';
      const phSig = () => tires.map(t => t.photos.map(d => d.length).join(',')).join('|');
      function saveDraft() {
        clearTimeout(timer); timer = 0;
        if (saved || !ready || !top.dirty) return;
        const d = { t: Date.now(), client: client ? client.id : '', isNew: !client && !$('cnewbox').hidden, cn: $('cn').value, cp: $('cp').value, cm: $('cm').value, wait: $('wt').checked,
          tires: tires.map(t => ({ v: ['.sz', '.gr', '.tr', '.sn', '.ap', '.nt'].map(s => t.q(s).value), dk: t.q('.dk').checked, touched: t.touched })) };
        const sig = phSig();
        const ph = sig === phKey ? Promise.resolve() : kvSet('draftPh', tires.map(t => t.photos.slice()));
        phKey = sig;
        return ph.then(() => saved ? 0 : kvSet('draft', d)).catch(() => {});
      }
      top.onTouch = () => { clearTimeout(timer); timer = setTimeout(saveDraft, 700); };
      top.flush = saveDraft;
      f.addEventListener('change', e => { if (e.target.type === 'checkbox' && top.dirty) top.onTouch(); });
      (async () => {
        let d = null, ph = null;
        try { d = await kvGet('draft'); ph = d && await kvGet('draftPh'); } catch (e) {}
        if (!f.isConnected) return;
        if (d && d.tires && d.tires.length && !top.dirty) {
          const nPh = (ph || []).reduce((s, x) => s + x.length, 0);
          if (confirm('Есть незаконченная приёмка от ' + dt(d.t) + ': ' + shin(d.tires.length) + ', фото: ' + nPh + '.\nПродолжить её? Если нажать «Отмена», начнётся новая, а черновик сотрётся.')) {
            tires.splice(0).forEach(t => t.box.remove());
            d.tires.forEach((x, i) => {
              const t = addTire(null, (ph || [])[i]);
              ['.sz', '.gr', '.tr', '.sn', '.ap', '.nt'].forEach((s, k) => { t.q(s).value = x.v[k]; });
              t.q('.dk').checked = x.dk; t.touched = x.touched;
            });
            client = st.clients[d.client] || null;
            $('cnewbox').hidden = !d.isNew; $('cn').value = d.cn; $('cp').value = d.cp; if (d.isNew) $('cm').value = d.cm;
            $('wt').checked = d.wait;
            showSel();
            phKey = phSig(); top.dirty = true;
          } else await dropDraft();
        }
        ready = true;
        if (top.dirty && !d) top.onTouch();
      })();
    });
  }

  // ---------- код состояния для 1С (1.4): кнопки частых кодов + поле, решение владельца 15.12.2026 ----------
  // Формат 1С: «1р-бок», «1р,1к-бок», «хим», «нарезка», «подкова», «-» (без ремонтов). Кнопка дописывает код через запятую.
  const CODES = ['1р-бок', '2р-бок', '1р-бег', '2р-бег', '1р-плечо', '1к-бок', '1к-бег', 'хим', 'нарезка', 'подкова', '-'];
  // Старое значение из 1С подставляем в поле, только если это код («1р-бок», «-», «хим»…), а не слово вроде «Проверка».
  const codeInit = c => c.code || (/^\s*(-\s*$|\d+\s*[ркх]|хим|нарез|подков)/i.test(c.code0 || '') ? c.code0 : '');
  function codeBox(box, init, was, title) {
    box.innerHTML = '<label>' + esc(title || 'Что сделано') + '<input class="cd notr" autocomplete="off" value="' + esc(init || '') + '" placeholder="например 1р-бок"></label>' +
      (was ? '<div class="hint">В 1С было: <b class="notr">' + esc(was) + '</b></div>' : '') +
      '<div class="chips">' + CODES.map(k => '<button class="chip notr" data-code="' + esc(k) + '">' + esc(k === '-' ? '− без ремонтов' : k) + '</button>').join('') +
      '<button class="chip" data-code="">✕ очистить</button></div>';
    const inp = box.querySelector('.cd');
    box.onclick = e => {
      const b = e.target.closest('[data-code]');
      if (!b) return;
      e.preventDefault();
      const k = b.dataset.code, v = inp.value.trim();
      inp.value = !k ? '' : k === '-' || !v || v === '-' ? k : v + ', ' + k;
    };
    return () => inp.value.trim();
  }

  // ---------- формы шагов ----------
  function formInspect(c) {
    if (L.kindOf(c) !== L.K.C) return formInspectStock(c);
    openForm('Осмотр · ' + (c.num || c.size), f => {
      f.innerHTML = '<div class="seg"><label><input type="radio" name="dec" value="ремонт" checked> Ремонт возможен</label>' +
        '<label><input type="radio" name="dec" value="утиль"> Утиль</label></div>' +
        '<div class="hint" id="dh">Выберите работы — сумма уйдёт менеджеру на согласование.</div><div id="we"></div>' +
        '<label>Заметка (что нашли)<textarea id="nt" rows="2"></textarea></label><button class="btn big" id="save">Сохранить осмотр</button>';
      const ed = worksEditor($('we'), c.group, c.works, { disc: c.disc });
      f.querySelectorAll('input[name=dec]').forEach(r => r.onchange = () => {
        $('dh').textContent = r.value === 'утиль' && r.checked ? 'Утиль: добавьте только уже сделанный шиномонтаж (если был) — его клиент оплатит.' : 'Выберите работы — сумма уйдёт менеджеру на согласование.';
      });
      $('save').onclick = () => {
        const dec = f.querySelector('input[name=dec]:checked').value;
        let works;
        try { works = ed.get(); } catch (e) { return alert(e.message); }
        if (dec === 'ремонт' && !works.length) return alert('Выберите хотя бы одну работу');
        submitForm('inspect', c.uid, { decision: dec, works: works, disc: ed.disc(), note: $('nt').value.trim() });
      };
    });
  }
  // Осмотр шины со склада: без согласования. Склад — мастер решает сам: ремонт / годна без ремонта / утиль, и пишет код 1С.
  function formInspectStock(c) {
    const w = L.kindOf(c) === L.K.W;
    openForm('Осмотр со склада · ' + (c.num || c.size), f => {
      const d0 = 'ремонт';
      const opt = (v, t) => '<label><input type="radio" name="dec" value="' + v + '"' + (v === d0 ? ' checked' : '') + '> ' + t + '</label>';
      f.innerHTML = '<div class="card">Артикул <b>' + esc(c.art || '—') + '</b> · ' + esc([c.size, c.tire].filter(Boolean).join(' · ')) +
        (w ? '' : '<br>Под клиента: <b>' + esc((st.clients[c.client] || {}).name || '') + '</b>') + '</div>' +
        '<div class="seg">' + opt('ремонт', 'Нужен ремонт') + opt('годна', 'Годна без ремонта') + opt('утиль', 'Утиль') + '</div>' +
        '<div class="hint" id="dh"></div><div id="cb"></div>' +
        '<label>Заметка (что нашли)<textarea id="nt" rows="2"></textarea></label><button class="btn big" id="save">Сохранить осмотр</button>';
      // 1.4: у шин со склада работ с ценами нет — только «Что сделано» кодом 1С (решение владельца 15.12).
      const code = codeBox($('cb'), codeInit(c), c.code0, 'Что сделать (код для 1С)');
      const hints = {
        'ремонт': 'Отметьте кнопками, что нужно сделать — согласование не нужно, шина встанет в очередь на ремонт. После ремонта на проверке можно поправить.',
        'годна': w ? 'Шина уйдёт кладовщику: обновить в 1С и в продажу.' : 'Ремонт не нужен — шина сразу готова к выдаче клиенту.',
        'утиль': w ? 'Кладовщик поставит в 1С «Утиль (реал.)».' : 'Менеджер решит с клиентом: замена или возврат денег; кладовщик поставит «Утиль (реал.)».'
      };
      const upd = () => {
        const v = f.querySelector('input[name=dec]:checked').value;
        $('dh').textContent = hints[v];
        $('cb').hidden = v === 'утиль';
        $('cb').querySelector('label').firstChild.textContent = v === 'ремонт' ? 'Что сделать (код для 1С)' : 'Что сделано (код для 1С)';
      };
      f.querySelectorAll('input[name=dec]').forEach(r => r.onchange = upd);
      upd();
      $('save').onclick = () => {
        const dec = f.querySelector('input[name=dec]:checked').value;
        if (dec === 'ремонт' && (!code() || code() === '-')) return alert('Отметьте кнопками, что нужно сделать');
        if (dec === 'годна' && !code()) return alert('Отметьте, что сделано (или нажмите «− без ремонтов»)');
        const p = { decision: dec, note: $('nt').value.trim() };
        if (dec !== 'утиль') p.code = code();
        submitForm('inspect', c.uid, p);
      };
    });
  }
  function formHidden(c) {
    openForm('Скрытое повреждение · ' + (c.num || ''), f => {
      f.innerHTML = '<div class="hint">' + (L.kindOf(c) === L.K.C ? 'Добавьте новые работы. Шина уйдёт менеджеру на повторное согласование.' : 'Добавьте новые работы. Шина со склада — согласование не нужно, ремонт продолжается.') + '</div><div id="we"></div>' +
        '<label>Что нашли<textarea id="nt" rows="2"></textarea></label><button class="btn big" id="save">Отправить на согласование</button>';
      const ed = worksEditor($('we'), c.group, [], { noDisc: true });
      $('save').onclick = () => {
        let works;
        try { works = ed.get(); } catch (e) { return alert(e.message); }
        if (!works.length) return alert('Добавьте работы');
        submitForm('hidden', c.uid, { works: works, note: $('nt').value.trim() });
      };
    });
  }
  function clientLine(c) {
    const cl = st.clients[c.client] || {};
    return '<div class="card"><b>' + esc(cl.name || '') + '</b>' + (cl.phone ? ' · <a href="tel:' + esc(cl.phone.replace(/[^\d+]/g, '')) + '">' + esc(cl.phone) + '</a>' : '') + '</div>';
  }
  function formAgree(c) {
    openForm('Согласование · ' + (c.num || ''), f => {
      f.innerHTML = clientLine(c) + (c.again ? '<div class="warn">Повторное согласование: скрытое повреждение</div>' : '') +
        (L.paidOf(c) ? '<div class="warn">Клиент уже внёс: ' + rub(L.paidOf(c)) + '</div>' : '') +
        '<div class="hint">Можно поправить цены, если договорились с клиентом иначе.</div><div id="we"></div>' +
        '<button class="btn big ok" id="yes">✅ Клиент согласен</button>' +
        '<button class="btn big no" id="no">❌ Клиент отказался</button>' +
        '<div id="nobox" hidden class="card"><label>Сколько платит клиент (уже сделанный шиномонтаж), ₽<input id="sum" inputmode="numeric" value="' + L.montSum(c.works) + '"></label>' +
        '<div class="hint">0 — выдача бесплатно.</div><button class="btn big" id="nook">Подтвердить отказ</button></div>';
      const ed = worksEditor($('we'), c.group, c.works, { editAll: true, disc: c.disc });
      $('yes').onclick = () => {
        let works;
        try { works = ed.get(); } catch (e) { return alert(e.message); }
        if (!works.length) return alert('Нет работ');
        submitForm('agree', c.uid, { yes: true, works: works, disc: ed.disc() });
      };
      $('no').onclick = () => { $('nobox').hidden = false; $('sum').focus(); };
      $('nook').onclick = () => submitForm('agree', c.uid, { yes: false, sum: L.num($('sum').value) });
    });
  }
  function formUtil(c) {
    openForm('Утиль · ' + (c.num || ''), f => {
      const ms = L.montSum(c.works);
      f.innerHTML = clientLine(c) + '<div class="hint">Сообщите клиенту, что шина в утиль. Что решил клиент?</div>' +
        '<div class="card"><b>Забирает шину</b><label>К оплате (шиномонтаж, если был), ₽<input id="s1" inputmode="numeric" value="' + ms + '"></label>' +
        '<button class="btn big" id="take">Забирает</button></div>' +
        '<div class="card"><b>Оставляет — платит за утиль</b><label>Сумма за утиль (вместе с шиномонтажем), ₽<input id="s2" inputmode="numeric" value="' + ms + '"></label>' +
        '<button class="btn big" id="leave">Оставляет в утиль</button></div>';
      $('take').onclick = () => submitForm('util', c.uid, { leave: false, sum: L.num($('s1').value) });
      $('leave').onclick = () => submitForm('util', c.uid, { leave: true, sum: L.num($('s2').value) });
    });
  }
  function formDone(c) {
    openForm('Ремонт закончен · ' + (c.num || ''), f => {
      const already = photosOf(c, 'после').length;
      const photos = [];
      f.innerHTML = '<div class="lbl">Фото «после» (1–5, обязательно)</div><div id="phs"></div><button class="btn big" id="save">На проверку</button>';
      photoPicker($('phs'), photos, already, 5);
      $('save').onclick = async () => {
        if (!already && !photos.length) return alert('Нужно хотя бы одно фото «после»');
        if (f.querySelector('[data-busy]')) return toast('Фото ещё готовится, подождите секунду');
        if (!act('done', c.uid, {})) return;
        lock(true);
        try { await savePhotos(c.uid, 'после', photos); } catch (e) { alert('Фото не записались в память телефона: ' + e.message); }
        await saveAll().catch(() => {}); leave(); sync();
      };
    });
  }
  function formCheck(c) {
    openForm('Проверка · ' + (c.num || ''), f => {
      const w = L.kindOf(c) !== L.K.C;  // склад и под клиента: «Что сделано» кодом 1С
      f.innerHTML = photoStrip(c, 'после') + (w ? '<div class="hint">Шина со склада: проверьте «Что сделано» — кладовщик перенесёт в 1С как есть.</div><div id="cb"></div>' : '') +
        '<button class="btn big ok" id="ok">✅ Проверка пройдена</button>' +
        '<button class="btn big no" id="bad">↩ Не прошла — обратно в ремонт</button>' +
        '<div id="badbox" hidden class="card"><label>Что не так<textarea id="nt" rows="2"></textarea></label><button class="btn big" id="badok">Вернуть в ремонт</button></div>';
      const code = w ? codeBox($('cb'), codeInit(c), c.code0) : null;
      $('ok').onclick = () => {
        if (!w) return submitForm('check', c.uid, { ok: true });
        if (!code()) return alert('Отметьте, что сделано');
        submitForm('check', c.uid, { ok: true, code: code() });
      };
      $('bad').onclick = () => { $('badbox').hidden = false; };
      $('badok').onclick = () => submitForm('check', c.uid, { ok: false, note: $('nt').value.trim() });
    });
  }
  function formPay(cs) {
    if (!Array.isArray(cs)) cs = [cs];
    const c = cs[0], many = cs.length > 1;
    const pay0 = many ? 'оплачено' : c.pay, mt0 = many ? '' : c.method;
    openForm('Оплата · ' + (many ? shin(cs.length) : (c.num || '')), f => {
      const stk = L.kindOf(c) !== L.K.C;  // шина со склада под клиента: сумма — в 1С, здесь только отметка
      f.innerHTML = clientLine(c) + (stk ? '<div class="card">Шина со склада — отметьте оплату шины (сумма — в 1С)' : '<div class="card">К оплате: <b>' + rub(cs.reduce((s, x) => s + L.toPay(x), 0)) + '</b>') +
        (many && !stk ? '<br><small>' + cs.map(x => esc(x.num || x.size) + ' — ' + rub(L.toPay(x))).join(', ') + '</small>' : '') + (!stk && paidNote(cs) ? '<br><span class="warn">' + paidNote(cs) + '</span>' : '') + '</div><div class="lbl">Отметка</div>' +
        L.PAY.map(x => '<label class="chk"><input type="radio" name="pay" value="' + esc(x) + '"' + (pay0 === x ? ' checked' : '') + '> ' + esc(x) + '</label>').join('') +
        '<div class="lbl">Способ (если оплачено)</div>' +
        '<label class="chk"><input type="radio" name="mt" value=""' + (!mt0 ? ' checked' : '') + '> не указан</label>' +
        L.METHODS.map(x => '<label class="chk"><input type="radio" name="mt" value="' + esc(x) + '"' + (mt0 === x ? ' checked' : '') + '> ' + esc(x) + '</label>').join('') +
        '<button class="btn big" id="save">Сохранить</button>';
      $('save').onclick = () => {
        const p = { pay: f.querySelector('input[name=pay]:checked').value, method: f.querySelector('input[name=mt]:checked').value };
        if (!many) return submitForm('pay', c.uid, p);
        if (actMany('pay', cs, () => p)) { saveAll(); leave(); sync(); toast('Оплата отмечена'); }
      };
    });
  }
  function formReassign(c) {
    openForm('Передать шину · ' + (c.num || ''), f => {
      const mgrs = Object.keys(st.people).map(k => st.people[k]).filter(x => x.active !== false && L.has(x, 'Менеджер'));
      f.innerHTML = '<label>Новый менеджер<select id="mg">' + mgrs.map(x => '<option value="' + esc(x.id) + '"' + (x.id === c.mgr ? ' selected' : '') + '>' + esc(x.name) + '</option>').join('') + '</select></label>' +
        '<button class="btn big" id="save">Передать</button>';
      $('save').onclick = () => submitForm('reassign', c.uid, { mgr: $('mg').value });
    });
  }
  // ---------- партия: все шины одной приёмки ----------
  const bsel = {};  // какие шины партии отмечены (по умолчанию — все)
  function batchView(m, b) {
    const list = cards().filter(c => c.batch === b).sort(byNum);
    let h = '<div class="top"><button class="back" data-back>‹ Назад</button><h2>Партия ' + esc((list[0] || {}).batchNum || '') + '</h2></div>';
    if (!list.length) { m.innerHTML = h + '<div class="empty">Партия не найдена</div>'; return; }
    const p = me();
    const sel = bsel[b] = bsel[b] || new Set(list.map(c => c.uid));
    const chosen = list.filter(c => sel.has(c.uid));
    const can = t => chosen.filter(c => L.actionsFor(p, c).indexOf(t) >= 0);
    const sum = arr => arr.reduce((s, c) => s + L.toPay(c), 0);
    const cnt = {};
    list.forEach(c => { cnt[c.status] = (cnt[c.status] || 0) + 1; });
    const wb = L.kindOf(list[0]) !== L.K.C;  // 1.4: партия шин со склада — без сумм и заказ-наряда
    h += (isW(list[0]) ? '<div class="card">🏬 На склад</div>' : clientLine(list[0])) + '<div class="hint">' + shin(list.length) + ': ' + Object.keys(cnt).map(s => s + ' — ' + cnt[s]).join(', ') + '</div>' +
      '<div class="hint">Снимите галочку с шины, если действие её не касается. Отмечено: ' + chosen.length + (wb ? '' : ' · сумма ' + rub(sum(chosen))) + '</div>' +
      '<label class="chk"><input type="checkbox" data-ball' + (chosen.length === list.length ? ' checked' : '') + '> выбрать все</label>' +
      list.map(c => '<div class="brow"><input type="checkbox" data-bsel="' + esc(c.uid) + '"' + (sel.has(c.uid) ? ' checked' : '') + '>' + rowHtml(c) +
        (wb ? '' : '<div class="bsum">' + rub(L.toPay(c)) + '</div>') + '</div>').join('');
    const btn = (t, label, arr, extra) => arr.length ? '<button class="btn big" data-bact="' + t + '">' + label + ' — ' + shin(arr.length) + (extra || '') + '</button>' : '';
    const ag = can('agree'), pa = can('pay'), is = can('issue');
    h += '<div class="acts">' +
      btn('agree', '✅ Клиент согласен', ag, ' на ' + rub(sum(ag))) +
      btn('pay', '💳 Отметить оплату', pa, wb ? '' : ' на ' + rub(sum(pa))) +
      btn('issue', '📦 Выдать / отгрузить', is) +
      (canOrder(p) && chosen.length && !wb ? '<button class="btn" data-bact="order">📄 Заказ-наряд PDF — ' + shin(chosen.length) + '</button>' : '') +
      (wb && chosen.length ? '<button class="btn" data-bact="pic">🖼 Картинка для мастера — ' + shin(chosen.length) + '</button>' : '') +
      '</div>';
    if (ag.length) h += '<div class="hint">Отказ клиента от ремонта — в карточке конкретной шины.</div>';
    m.innerHTML = h;
    m.onchange = e => {
      const x = e.target;
      if (x.dataset.bsel) { if (x.checked) sel.add(x.dataset.bsel); else sel.delete(x.dataset.bsel); render(); }
      else if (x.dataset.ball != null) { list.forEach(c => x.checked ? sel.add(c.uid) : sel.delete(c.uid)); render(); }
    };
    m.querySelectorAll('[data-bact]').forEach(bt => bt.onclick = () => {
      const t = bt.dataset.bact;
      if (t === 'agree') {
        if (!confirm('Клиент согласен на ремонт ' + shin(ag.length) + ' на ' + rub(sum(ag)) + '?')) return;
        if (actMany('agree', ag, () => ({ yes: true }))) { saveAll(); render(); sync(); toast('Согласовано'); }
      } else if (t === 'pay') formPay(pa);
      else if (t === 'issue') formIssue(is);
      else if (t === 'order') makeOrder(chosen);
      else if (t === 'pic') picView(chosen);
    });
  }

  // ---------- заказ-наряд PDF (собирает сервер, нужен интернет) ----------
  // Телефон разрешает «Поделиться» только сразу после нажатия, а сервер собирает PDF несколько секунд —
  // поэтому готовый заказ-наряд открывается отдельным экраном, где человек нажимает «Отправить» сам.
  let orderBusy = false;
  async function makeOrder(list) {
    if (orderBusy) return toast('Заказ-наряд уже собирается, подождите…');
    orderBusy = true;
    try {
      if (queue.some(a => list.some(c => c.uid === a.uid)) || list.some(c => !c.num)) await sync();
      if (queue.some(a => list.some(c => c.uid === a.uid)) || list.some(c => !(st.cards[c.uid] || {}).num)) {
        return alert('Сначала изменения должны дойти до сервера — нужен интернет. Попробуйте ещё раз, когда вверху будет «Всё отправлено».');
      }
      const t = $('toast'); t.textContent = '⏳ Собираю заказ-наряд… (10–20 секунд)'; t.hidden = false; clearTimeout(toast.k);
      let r;
      try { r = await api('order', { uids: list.map(c => c.uid) }); } catch (e) { t.hidden = true; return alert('Не получилось: ' + e.message); }
      t.hidden = true;
      orderReady(r, list);
    } finally { orderBusy = false; }
  }
  function orderReady(r, list) {
    openForm('Заказ-наряд готов', f => {
      const cl = st.clients[list[0].client] || {};
      const msg = 'Заказ-наряд ' + r.name.replace(/\.pdf$/, '') + ': ' + r.url;
      f.innerHTML = '<div class="card"><b>' + esc(r.name) + '</b><br>' + esc(cl.name || '') + ' · ' + shin(r.count) + ' · ' + rub(r.total) + '</div>' +
        (navigator.share ? '<button class="btn big ok" id="osh">📤 Отправить клиенту</button>' : '') +
        '<a class="btn big" href="' + esc(r.url) + '" target="_blank" rel="noopener">📄 Открыть PDF</a>' +
        '<button class="btn big" id="ocp">📋 Скопировать ссылку</button>' +
        '<div class="hint">Файл лежит на Google Диске в папке «Ремонт шин / Заказ-наряды», открыть может любой, у кого есть ссылка.</div>';
      if ($('osh')) $('osh').onclick = async () => { try { await navigator.share({ title: r.name, text: msg }); } catch (e) { if (!e || e.name !== 'AbortError') alert('Не получилось отправить: ' + (e && e.message)); } };
      $('ocp').onclick = async () => { try { await navigator.clipboard.writeText(msg); toast('Ссылка скопирована'); } catch (e) { prompt('Скопируйте ссылку:', r.url); } };
    });
  }

  // ---------- 1.4: картинка для мастера — какие шины найти на складе (решение владельца 15.12: без фото) ----------
  // JPEG рисует сам телефон (работает и без интернета). «Поделиться» — отдельной кнопкой по свежему нажатию (урок 1.1.1).
  function picBlob(list) {
    const W = 1080, PAD = 48, HEAD = 150, ROW = 190;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = HEAD + ROW * list.length + 70;
    const g = cv.getContext('2d');
    const font = (px, b) => (b ? 'bold ' : '') + px + 'px Arial, "Helvetica Neue", sans-serif';
    const fit = (txt, px, b, maxW) => { let s = px; g.font = font(s, b); while (s > 24 && g.measureText(txt).width > maxW) { s -= 2; g.font = font(s, b); } return s; };
    g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height);
    g.fillStyle = '#16a34a'; g.fillRect(0, 0, W, HEAD - 30);
    g.fillStyle = '#fff'; g.textBaseline = 'middle';
    const c0 = list[0];
    const head = 'Найти на складе' + (list.length > 1 ? ' · ' + list.length + ' шт' : '');
    const num = (list.length === 1 ? c0.num : c0.batchNum) || '';
    g.font = font(54, true); g.fillText(head, PAD, (HEAD - 30) / 2);
    if (num) { g.font = font(40, false); const w = g.measureText(num).width; g.fillText(num, W - PAD - w, (HEAD - 30) / 2); }
    list.forEach((c, i) => {
      const y = HEAD + i * ROW;
      if (i) { g.fillStyle = '#d4d4d4'; g.fillRect(PAD, y - 2, W - 2 * PAD, 3); }
      g.fillStyle = '#111';
      const art = 'Арт. ' + (c.art || '—');
      fit(art, 76, true, W - 2 * PAD); g.fillText(art, PAD, y + 62);
      g.fillStyle = '#333';
      const line = [c.size, c.tire].filter(Boolean).join(' · ') || '—';
      fit(line, 46, false, W - 2 * PAD); g.fillText(line, PAD, y + 140);
    });
    g.fillStyle = '#888'; g.font = font(30, false);
    g.fillText('РЕМЭКА · ' + new Date().toLocaleDateString('ru-RU'), PAD, cv.height - 40);
    return new Promise(res => cv.toBlob(res, 'image/jpeg', 0.9));
  }
  async function picView(list) {
    list = list.filter(Boolean).sort(byNum);
    if (!list.length) return;
    const blob = await picBlob(list);
    if (!blob) return alert('Не получилось нарисовать картинку');
    const name = 'Найти на складе ' + ((list.length === 1 ? list[0].num : list[0].batchNum) || '') + '.jpg';
    const file = new File([blob], name.replace(/\s+\.jpg$/, '.jpg'), { type: 'image/jpeg' });
    const url = URL.createObjectURL(blob);
    openForm('Картинка для мастера', f => {
      const canFile = navigator.canShare && navigator.canShare({ files: [file] });
      f.innerHTML = '<img src="' + url + '" alt="" style="width:100%;border:1px solid #ddd;border-radius:8px">' +
        (canFile ? '<button class="btn big ok" id="psh">📤 Поделиться</button>' : '') +
        '<a class="btn big" id="pdl" href="' + url + '" download="' + esc(file.name) + '">💾 Сохранить картинку</a>' +
        '<div class="hint">Отправьте картинку мастеру в WhatsApp, Telegram или MAX.</div>';
      if ($('psh')) $('psh').onclick = async () => {
        try { await navigator.share({ files: [file], title: file.name }); }
        catch (e) { if (!e || e.name !== 'AbortError') alert('Не получилось отправить: ' + (e && e.message)); }
      };
    });
  }

  // ---------- выдача / отгрузка (мастер, менеджер, кладовщик, руководитель) ----------
  function formIssue(cs) {
    if (!Array.isArray(cs)) cs = [cs];
    const c = cs[0];
    openForm('Выдача / отгрузка · ' + (cs.length > 1 ? shin(cs.length) : (c.num || '')), f => {
      const unpaid = cs.filter(x => !L.paidOk(x) || L.due(x) > 0);
      const paid = !unpaid.length;
      f.innerHTML = clientLine(c) +
        cs.map(x => '<div class="card"><b>' + esc(x.num || '') + '</b> ' + esc([x.size, x.tire].filter(Boolean).join(' · ')) + (L.kindOf(x) === L.K.C ? '<br>К оплате: <b>' + rub(L.toPay(x)) + '</b> · ' : '<br>Оплата шины: ') + esc(x.pay) + (L.kindOf(x) === L.K.C && paidNote([x]) ? '<br><span class="warn">' + paidNote([x]) + '</span>' : '') + '</div>').join('') +
        (paid ? '' : '<div class="warn">⚠ Не оплачено: ' + shin(unpaid.length) + (L.kindOf(c) !== L.K.C ? '' : ' на ' + rub(unpaid.reduce((s, x) => s + L.due(x), 0))) + '. Отгрузка без оплаты будет отмечена в карточке, долг останется за клиентом.</div>' +
          '<label class="chk"><input type="checkbox" id="nopay"> Отгружаю без оплаты — согласовано с менеджером / руководителем</label>') +
        '<div class="lbl">Как отгружаем</div>' +
        '<div class="seg"><label><input type="radio" name="how" value="самовывоз" checked> Самовывоз (клиент забрал)</label>' +
        '<label><input type="radio" name="how" value="ТК"> Отправлена в ТК</label></div>' +
        '<div id="tkbox" hidden><label>Транспортная компания, № накладной<input id="tk" placeholder="например: ПЭК, накладная 123456"></label></div>' +
        '<label>Заметка (кто забрал, номер машины и т. п.)<input id="nt"></label>' +
        '<button class="btn big ok" id="save">📦 Отгрузить</button>';
      f.querySelectorAll('input[name=how]').forEach(r => r.onchange = () => { $('tkbox').hidden = f.querySelector('input[name=how]:checked').value !== 'ТК'; });
      $('save').onclick = () => {
        const how = f.querySelector('input[name=how]:checked').value;
        if (!paid && !$('nopay').checked) return alert('Шина не оплачена. Отметьте галочку «Отгружаю без оплаты» или сначала отметьте оплату.');
        if (how === 'ТК' && !$('tk').value.trim()) return alert('Впишите транспортную компанию');
        const p = { how: how, tk: $('tk').value.trim(), note: $('nt').value.trim() };
        if (cs.length === 1) return submitForm('issue', c.uid, p);
        if (actMany('issue', cs, () => p)) { saveAll(); leave(); sync(); toast('Отгружено'); }
      };
    });
  }

  // ---------- исправление данных карточки ----------
  function formEdit(c) {
    openForm('Исправить · ' + (c.num || c.size), f => {
      const P = snap.price || { groups: [] };
      const cl0 = st.clients[c.client] || {};
      let client = cl0;
      const showWorks = L.kindOf(c) === L.K.C && ((c.works || []).length || c.status !== S.NEW);
      const groups = P.groups.indexOf(c.group) >= 0 || !c.group ? P.groups : [c.group].concat(P.groups);
      const kd = L.kindOf(c);
      f.innerHTML = '<div class="hint">Исправьте то, что занесли с ошибкой. В истории шины запишется «было → стало» и кто исправил.</div>' +
        (L.isFinal(c) ? '<div class="warn">Шина уже закрыта («' + esc(c.status) + '») — исправляет руководитель.</div>' : '') +
        '<div' + (kd === L.K.W ? ' hidden' : '') + '><div class="lbl">Клиент</div><div id="csel"></div>' +
        '<div id="cfind" hidden><input id="cq" placeholder="Название или телефон клиента" autocomplete="off"><div id="cres"></div></div>' +
        '<details class="more"><summary>Ошибка в названии или телефоне клиента</summary><div class="card">' +
        '<div class="hint">Исправится у этого клиента во всех его шинах.</div>' +
        '<label>Название / имя<input id="cn" value="' + esc(cl0.name || '') + '"></label>' +
        '<label>Телефон<input id="cp" type="tel" value="' + esc(cl0.phone || '') + '"></label></div></details></div>' +
        (kd !== L.K.C ? '<label>Артикул<input id="ar" class="notr" value="' + esc(c.art || '') + '"></label>' : '') +
        (kd !== L.K.C ? '<label>Что сделано (код 1С)<input id="cd" class="notr" value="' + esc(c.code || '') + '"></label>' : '') +
        '<label>Размер<input id="sz" list="dlsz" autocomplete="off" value="' + esc(c.size) + '"></label>' + dl('dlsz', SPR.size) +
        '<label' + (kd !== L.K.C ? ' hidden' : '') + '>Группа прайса<select id="gr"><option value="">— выберите —</option>' + groups.map(g => '<option value="' + esc(g) + '"' + (g === c.group ? ' selected' : '') + '>' + esc(g) + '</option>').join('') + '</select></label>' +
        '<label>Шина: бренд, модель<input id="tr" list="dlbr" autocomplete="off" value="' + esc(c.tire) + '"></label>' + dl('dlbr', SPR.brand) +
        '<label>Серийный номер<input id="sn" value="' + esc(c.serial) + '"></label>' +
        '<label class="chk"><input type="checkbox" id="dk"' + (c.disk ? ' checked' : '') + '> На диске</label>' +
        '<label class="chk"><input type="checkbox" id="wt"' + (c.wait ? ' checked' : '') + '> Машина ждёт</label>' +
        '<label>Примерная цена<input id="ap" inputmode="numeric" value="' + esc(c.approx) + '"></label>' +
        '<label>Заметка<textarea id="nt" rows="2">' + esc(c.note) + '</textarea></label>' +
        (showWorks ? '<div class="lbl">Работы</div><div id="we"></div>' : '') +
        (c.toPay != null ? '<label>Сумма к оплате, ₽<input id="tp" inputmode="numeric" value="' + esc(L.num(c.toPay)) + '"></label>' : '') +
        '<label>Что исправили и почему (необязательно)<input id="why"></label>' +
        '<button class="btn big" id="save">Сохранить исправления</button>';
      const ed = showWorks ? worksEditor($('we'), c.group, c.works, { editAll: true, disc: c.disc, noDisc: kd !== L.K.C }) : null;
      const allClients = () => Object.keys(st.clients).map(k => st.clients[k]);
      function showSel() {
        $('csel').innerHTML = '<div class="card sel"><b>' + esc(client.name || '—') + '</b> ' + esc(client.phone || '') +
          (client.id !== cl0.id ? ' <span class="warn">(было: ' + esc(cl0.name || '—') + ')</span>' : '') +
          ' <button class="link" id="cchg">другой клиент</button></div>';
        $('cchg').onclick = () => { $('cfind').hidden = false; $('cq').focus(); };
      }
      $('cq').oninput = () => {
        const q = $('cq').value.trim().toLowerCase();
        const res = q ? allClients().filter(x => (x.name + ' ' + x.phone).toLowerCase().indexOf(q) >= 0).slice(0, 8) : [];
        $('cres').innerHTML = res.map(x => '<button class="pw" data-cid="' + esc(x.id) + '"><span>' + esc(x.name) + '</span><b>' + esc(x.phone || '') + '</b></button>').join('');
      };
      $('cres').onclick = e => { const b = e.target.closest('[data-cid]'); if (b) { client = st.clients[b.dataset.cid]; $('cfind').hidden = true; showSel(); } };
      showSel();
      $('save').onclick = () => {
        if (!$('sz').value.trim()) return alert('Размер не может быть пустым');
        // Отправляем только то, что поменяли: правки двух людей без интернета не затрут друг друга.
        const p = {};
        const now = { size: $('sz').value.trim(), group: $('gr').value, tire: $('tr').value.trim(), serial: $('sn').value.trim(),
          disk: $('dk').checked, wait: $('wt').checked, approx: $('ap').value.trim(), note: $('nt').value.trim() };
        if ($('ar')) { if (!$('ar').value.trim()) return alert('Артикул не может быть пустым'); now.art = $('ar').value.trim(); }
        if ($('cd')) now.code = $('cd').value.trim();
        Object.keys(now).forEach(k => {
          const old = (k === 'disk' || k === 'wait') ? !!c[k] : String(c[k] == null ? '' : c[k]).trim();
          if (now[k] !== old) p[k] = now[k];
        });
        if (client.id !== cl0.id) p.client = client.id;
        if (ed) {
          let works;
          try { works = ed.get(); } catch (e) { return alert(e.message); }
          if (JSON.stringify(works) !== JSON.stringify(ed0)) p.works = works;
          if (ed.disc() !== !!c.disc) p.disc = ed.disc();
        }
        if (c.toPay != null && L.num($('tp').value) !== L.num(c.toPay)) p.toPay = L.num($('tp').value);
        const cn = $('cn').value.trim(), cp = $('cp').value.trim();
        const clientFix = cl0.id && (cn !== (cl0.name || '') || cp !== (cl0.phone || ''));
        if (clientFix && !cn) return alert('Название клиента не может быть пустым');
        if (!Object.keys(p).length && !clientFix) return alert('Вы ничего не поменяли');
        if (clientFix && !act('client', '', { id: cl0.id, name: cn, phone: cp, mgr: cl0.mgr })) return;
        if (clientFix) act('comment', c.uid, { text: '✏ Клиент исправлен: ' + (cl0.name || '') + ' ' + (cl0.phone || '') + ' → ' + cn + ' ' + cp });
        if (Object.keys(p).length) {
          p.why = $('why').value.trim();
          if (!act('edit', c.uid, p)) return;
        }
        saveAll(); toast('Исправлено'); leave(); sync();
      };
      const ed0 = ed ? ed.get() : null;
    });
  }

  // ---------- задание со склада (1.4) ----------
  // Ходовой размер (менеджер, руководитель, мастер сам) или шина под клиента (менеджер, руководитель).
  // pre — заполнить заранее (замена для клиента: { kind, client, pay }).
  function formTask(pre) {
    pre = pre || {};
    openForm(pre.client ? 'Замена — новое задание под клиента' : 'Задание со склада', f => {
      const p = me();
      const P = snap.price || { groups: [] };
      const canU = L.anyRole(p, ['Менеджер', 'Руководитель']);
      const mgrs = Object.keys(st.people).map(k => st.people[k]).filter(x => x.active !== false && L.has(x, 'Менеджер'));
      let kind = pre.kind === L.K.U && canU ? L.K.U : L.K.W;
      let client = pre.client ? st.clients[pre.client] || null : null;
      const si = (snap && snap.stock) || {};
      f.innerHTML =
        (canU ? '<div class="seg"><label><input type="radio" name="kind" value="склад"' + (kind === L.K.W ? ' checked' : '') + '> На склад</label>' +
          '<label><input type="radio" name="kind" value="под клиента"' + (kind === L.K.U ? ' checked' : '') + '> Под клиента (продана)</label></div>' : '') +
        '<div id="ubox"><div class="lbl">Клиент</div><div id="csel"></div>' +
        '<div id="cfind"><input id="cq" placeholder="Название или телефон клиента" autocomplete="off"><div id="cres"></div>' +
        '<button class="btn" id="cnew">＋ Новый клиент</button></div>' +
        '<div id="cnewbox" hidden class="card"><label>Название / имя<input id="cn"></label><label>Телефон<input id="cp" type="tel"></label>' +
        '<label>Менеджер клиента<select id="cm"><option value="">— выберите —</option>' + mgrs.map(x => '<option value="' + esc(x.id) + '"' + (x.id === p.id ? ' selected' : '') + '>' + esc(x.name) + '</option>').join('') + '</select></label></div>' +
        '<div class="lbl">Оплата</div>' + ['оплачено', 'предоплата', 'не оплачено'].map(x => '<label class="chk"><input type="radio" name="pay" value="' + x + '"' +
          ((pre.pay || 'оплачено') === x ? ' checked' : '') + '> ' + x + '</label>').join('') + '</div>' +
        '<div class="hint">' + (stock ? 'Подсказки — остатки 1С' + (si.at ? ' от ' + dt(stock.at) : '') + '. Начните вводить артикул или размер. Можно вписать и артикул, которого нет в списке.'
          : 'Списка остатков 1С в телефоне пока нет (нужен интернет один раз) — впишите артикул и размер руками.') + '</div>' +
        dl('dlsz', SPR.size) + dl('dlbr', SPR.brand) +
        '<div id="tires"></div><button class="btn" id="addart">＋ Ещё артикул (будет партия)</button>' +
        '<label>Заметка для мастера<textarea id="nt" rows="2"></textarea></label>' +
        '<button class="btn big" id="save">Дать задание</button>';
      const tires = [];
      function renum() {
        tires.forEach((t, i) => { t.q('.tno').textContent = tires.length > 1 ? 'Шина ' + (i + 1) + ' из ' + tires.length : 'Шина'; t.q('.tdel').hidden = tires.length < 2; });
        $('save').textContent = tires.length > 1 ? 'Дать задание — ' + shin(tires.length) + ' (партия)' : 'Дать задание';
      }
      function addTire() {
        const box = document.createElement('div');
        box.className = 'card tire';
        box.innerHTML = '<div class="thead"><b class="tno"></b><button class="link tdel">убрать</button></div>' +
          '<label>Артикул<input class="ar notr" autocomplete="off" placeholder="артикул или размер"></label><div class="sug"></div><div class="arw"></div><div class="tfoto"></div>' +
          '<label>Размер<input class="sz" list="dlsz" autocomplete="off"></label>' +
          '<label>Шина: бренд, модель<input class="tr" list="dlbr" autocomplete="off"></label>';
        $('tires').appendChild(box);
        const t = { box: box, q: s => box.querySelector(s), extra: {} };
        const busyNote = () => {
          const b = artBusy(t.q('.ar').value);
          t.q('.arw').innerHTML = b.length ? '<div class="warn">⚠ Этот артикул уже в работе: ' + b.map(x => esc((x.num || 'новая') + ' — ' + x.status)).join(', ') + '</div>' : '';
        };
        t.q('.ar').oninput = () => {
          t.extra = {};
          t.q('.tfoto').innerHTML = '';
          const res = stockFind(t.q('.ar').value);
          t.q('.sug').innerHTML = res.map((r, i) => '<button class="pw" data-si="' + i + '">' + (r[7] ? '<img class="sth" src="' + esc(fotoSrc(r[7], 160)) + '" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">' : '') + '<span class="notr"><b>' + esc(r[0]) + '</b> · ' + esc(r[1]) + ' ' + esc(r[2]) + '</span><b class="notr">' +
            esc([r[3], r[4] ? r[4] + ' мм' : '', r[5]].filter(Boolean).join(' · ')) + (r[6] ? ' · в заказе ' + esc(r[6]) : '') + '</b></button>').join('');
          t.res = res;
          busyNote();
        };
        t.q('.sug').onclick = e => {
          const b = e.target.closest('[data-si]');
          if (!b) return;
          e.preventDefault();
          const r = t.res[Number(b.dataset.si)];
          t.q('.ar').value = r[0]; t.q('.sz').value = r[1]; t.q('.tr').value = r[2];
          t.extra = { store: r[3], depth: r[4], code0: r[5], foto: r[7] || '' };
          touch();
          t.q('.sug').innerHTML = '';
          t.q('.tfoto').innerHTML = r[7] ? '<div class="lbl">Фото из 1С — та ли шина?</div>' + fotoHtml(r[7]) : '<div class="hint">У этой шины в 1С нет фото.</div>';
          if (r[6]) toast('Внимание: шина в заказе клиента ' + r[6]);
          busyNote();
        };
        t.q('.tdel').onclick = e => { e.preventDefault(); box.remove(); tires.splice(tires.indexOf(t), 1); renum(); };
        tires.push(t); renum();
        return t;
      }
      addTire();
      $('addart').onclick = () => { const t = addTire(); t.q('.ar').focus(); t.box.scrollIntoView({ block: 'start' }); };
      const allClients = () => Object.keys(st.clients).map(k => st.clients[k]);
      function showSel() {
        $('csel').innerHTML = client ? '<div class="card sel"><b>' + esc(client.name) + '</b> ' + esc(client.phone || '') + ' <button class="link" id="cchg">изменить</button></div>' : '';
        $('cfind').hidden = !!client;
        if (client) { $('cnewbox').hidden = true; $('cchg').onclick = () => { client = null; showSel(); }; }
      }
      $('cnew').onclick = e => { e.preventDefault(); $('cnewbox').hidden = false; $('cn').value = $('cq').value; $('cn').focus(); };
      $('cq').oninput = () => {
        const q = $('cq').value.trim().toLowerCase();
        const res = q ? allClients().filter(c => (c.name + ' ' + c.phone).toLowerCase().indexOf(q) >= 0).slice(0, 8) : [];
        $('cres').innerHTML = res.map(c => '<button class="pw" data-cid="' + esc(c.id) + '"><span>' + esc(c.name) + '</span><b>' + esc(c.phone || '') + '</b></button>').join('');
      };
      $('cres').onclick = e => { const b = e.target.closest('[data-cid]'); if (b) { e.preventDefault(); client = st.clients[b.dataset.cid]; showSel(); } };
      const showKind = () => { $('ubox').hidden = kind !== L.K.U; };
      f.querySelectorAll('input[name=kind]').forEach(r => r.onchange = () => { kind = f.querySelector('input[name=kind]:checked').value; showKind(); });
      showKind(); showSel();
      $('save').onclick = async () => {
        let newClient = null;
        if (kind === L.K.U && !client) {
          if ($('cnewbox').hidden) return alert('Выберите клиента или нажмите «Новый клиент»');
          const name = $('cn').value.trim();
          if (!name) return alert('Впишите название клиента');
          if (!$('cm').value) return alert('Выберите менеджера клиента');
          newClient = { id: 'c-' + uuid(), name: name, phone: $('cp').value.trim(), mgr: $('cm').value };
        }
        for (let i = 0; i < tires.length; i++) {
          const t = tires[i], no = tires.length > 1 ? 'Шина ' + (i + 1) + ': ' : '';
          const why = !t.q('.ar').value.trim() ? 'впишите артикул' : !t.q('.sz').value.trim() ? 'впишите размер' : '';
          if (why) { t.box.scrollIntoView({ block: 'start' }); return alert(no + why); }
          if (artBusy(t.q('.ar').value).length && !confirm(no + 'артикул ' + t.q('.ar').value.trim() + ' уже в работе. Всё равно дать задание?')) return;
        }
        lock(true);
        if (newClient && !act('client', '', newClient)) return lock(false);
        const cid = newClient ? newClient.id : client ? client.id : '';
        const n = tires.length, batch = n > 1 ? 'b-' + uuid() : '', uids = [];
        const payEl = f.querySelector('input[name=pay]:checked');
        for (const t of tires) {
          const uid = 'k-' + uuid();
          const ok = act('task', uid, Object.assign({
            kind: kind, art: t.q('.ar').value.trim(), size: t.q('.sz').value.trim(), tire: t.q('.tr').value.trim(),
            client: kind === L.K.U ? cid : '',
            pay: payEl ? payEl.value : '', note: $('nt').value.trim(), batch: batch, of: n
          }, t.extra));
          if (!ok) break;
          uids.push(uid);
        }
        await saveAll().catch(() => {});
        if (!uids.length) return lock(false);
        toast(n > 1 ? 'Задание: ' + shin(uids.length) + ' — партия' : 'Задание дано');
        leave(() => batch ? go('batch', { b: batch }) : go('card', { uid: uids[0] }));
        sync();
      };
    });
  }
  // Шина под клиента: нет на складе или утиль — менеджер решил с клиентом.
  function formDecide(c) {
    openForm('Замена или возврат · ' + (c.num || ''), f => {
      f.innerHTML = clientLine(c) + '<div class="card">Арт. <b>' + esc(c.art || '—') + '</b> · ' + esc(c.size) + '<br>' +
        (c.todo1c === 'списать' || (c.hist || []).some(x => /нет на складе/i.test(x.what)) ? 'Шины нет на складе.' : 'Шина в утиль.') + ' Что решили с клиентом?</div>' +
        '<button class="btn big ok" id="rep">🔁 Замена — дать новое задание с другим артикулом</button>' +
        '<button class="btn big" id="ref">💸 Возврат денег</button>' +
        '<label>Заметка (необязательно)<input id="nt"></label>';
      $('rep').onclick = () => {
        if (!act('decide', c.uid, { how: 'замена', note: $('nt').value.trim() })) return;
        saveAll(); sync();
        leave(() => formTask({ kind: L.K.U, client: c.client, pay: c.pay }));
      };
      $('ref').onclick = () => { if (confirm('Клиенту — возврат денег? Задание закроется.')) submitForm('decide', c.uid, { how: 'возврат', note: $('nt').value.trim() }); };
    });
  }
  // Кладовщик: что поменять в 1С по этой шине.
  function formC1(c) {
    openForm('1С · арт. ' + (c.art || ''), f => {
      const what = c.todo1c;
      // Готовая шина (решение владельца 15.12): состояние не изменилось — только перевести
      // со склада полуфабрикатов на склад готовой продукции; изменилось — ещё и поменять состояние.
      const norm = s => String(s || '').toLowerCase().replace(/\s+/g, '');
      const changed = !!c.code && norm(c.code) !== norm(c.code0);
      const pf = /полуфаб/i.test(c.store || '');
      const steps = [];
      if (changed) steps.push('Поменять состояние: <span class="notr">' + esc(c.code0 || '—') + '</span> → <b class="notr">' + esc(c.code) + '</b>');
      if (pf) steps.push('Перевести со «Склада полуфабрикатов» на <b>склад готовой продукции</b>');
      else if (!c.store) steps.push('Если шина на складе полуфабрикатов — перевести на <b>склад готовой продукции</b>');
      if (!steps.length) steps.push('Ничего менять не нужно: состояние то же (<span class="notr">' + esc(c.code0 || c.code || '—') + '</span>), шина уже на «' + esc(c.store) + '»');
      const lines = what === 'готова'
        ? '<dt>Что сделать в 1С</dt><dd>' + (steps.length > 1 ? steps.map((s, i) => (i + 1) + '. ' + s).join('<br>') : steps[0]) + '</dd>'
        : what === 'утиль' ? '<dt>Результат осмотра</dt><dd><b>Утиль (реал.)</b></dd>'
        : '<dt>Что сделать</dt><dd><b>Списать</b> — шины нет на складе (подтверждено)</dd>';
      f.innerHTML = '<div class="card"><dl><dt>Артикул</dt><dd><b class="notr">' + esc(c.art || '—') + '</b></dd><dt>Шина</dt><dd>' + esc([c.size, c.tire].filter(Boolean).join(' · ')) + '</dd>' +
        lines + '</dl></div><div class="hint">Сделайте это в 1С, потом нажмите кнопку — дело пропадёт из списка.</div>' +
        '<button class="btn big ok" id="ok">📝 Обновил в 1С</button>';
      $('ok').onclick = () => submitForm('c1', c.uid, {});
    });
  }

  const HANDLERS = {
    inspect: formInspect, agree: formAgree, util: formUtil, hidden: formHidden, done: formDone, check: formCheck,
    pay: formPay, reassign: formReassign, issue: formIssue, edit: formEdit, decide: formDecide, c1: formC1,
    start: c => { if (confirm('Начать ремонт ' + (c.num || c.size) + '?')) doAct('start', c.uid, {}); },
    lost: c => { if (confirm('Не можете найти шину арт. ' + (c.art || '') + '? Кладовщик и менеджер получат сообщение, а вы берите следующую шину.')) doAct('lost', c.uid, {}); },
    found: c => { if (confirm('Шина арт. ' + (c.art || '') + ' нашлась? Задание вернётся мастеру.')) doAct('found', c.uid, {}); },
    nostock: c => {
      if (confirm('Подтверждаете: шины арт. ' + (c.art || '') + ' нет на складе?\nКладовщику — списать в 1С' + (L.kindOf(c) === L.K.U ? ', менеджеру — замена или возврат денег.' : '.'))) doAct('nostock', c.uid, {});
    }
  };

  function rejectsView() {
    openForm('Не принято сервером', f => {
      f.innerHTML = '<div class="hint">Обычно это значит, что шаг уже сделал другой человек, пока у вас не было интернета.</div>' +
        rejects.map(r => '<div class="card"><b>' + esc(r.what) + '</b> · ' + esc(r.num || r.size || '') + ' · ' + dt(r.t) + '<br><span class="bad">' + esc(r.err) + '</span></div>').join('') +
        '<button class="btn big" id="ok">Понятно</button>';
      $('ok').onclick = async () => { rejects = []; lock(true); await saveAll().catch(() => {}); leave(); };
    });
  }

  // ---------- нажатия ----------
  document.addEventListener('click', e => {
    if (e.target.closest('[data-bsel],[data-ball]')) return;  // галочки партии обрабатывает экран партии
    const t = e.target.closest('[data-uid],[data-tab],[data-accept],[data-task],[data-act],[data-back],[data-sync],[data-cmt],[data-link],[data-batch],[data-order],[data-pic],[data-push],#notice,#bar');
    if (!t) return;
    if (t.dataset.pic) return picView([st.cards[t.dataset.pic]]);
    if (t.dataset.push) return t.dataset.push === 'on' ? pushOn() : t.dataset.push === 'off' ? pushOff() : pushTest();
    if (t.dataset.batch) return go('batch', { b: t.dataset.batch });
    if (t.dataset.order) { const oc = st.cards[t.dataset.order]; return oc && makeOrder([oc]); }
    if (t.dataset.link != null) {
      const s = $('lnk').value.trim();
      const h = new URLSearchParams((s.split('#')[1] || ''));
      if (!h.get('api') || !h.get('t')) return alert('Это не похоже на личную ссылку. Скопируйте её целиком из сообщения.');
      cfg = { api: h.get('api'), t: h.get('t') };
      try { localStorage.setItem('remont-cfg', JSON.stringify(cfg)); } catch (er) {}
      snap = null; rebuild(); render(); sync();
      return;
    }
    if (t.id === 'notice') return rejectsView();
    if (t.id === 'bar') return sync();
    if (t.dataset.back != null) return back();
    if (t.dataset.sync != null) return sync();
    if (t.dataset.tab) { tab = t.dataset.tab; try { localStorage.setItem('remont-tab', tab); } catch (er) {} return render(); }
    if (t.dataset.accept != null) return formAccept();
    if (t.dataset.task != null) return formTask();
    if (t.dataset.uid) return go('card', { uid: t.dataset.uid });
    const top = stack[stack.length - 1];
    const c = top.uid && st.cards[top.uid];
    if (t.dataset.act && c) return HANDLERS[t.dataset.act](c);
    if (t.dataset.cmt != null && c) {
      const inp = $('cmt'), v = inp.value.trim();
      if (!v) return;
      inp.value = '';  // иначе перерисовка вернёт уже отправленный текст
      if (!doAct('comment', c.uid, { text: v })) inp.value = v;
    }
  });

  // ---------- запуск ----------
  (async function init() {
    try {
      snap = await kvGet('snap') || null;
      queue = await kvGet('queue') || [];
      rejects = await kvGet('rejects') || [];
      lastSync = await kvGet('lastSync') || 0;
      pend = await photoAll() || [];
      stock = await kvGet('stock') || null;
    } catch (e) { alert('Память телефона недоступна: ' + e.message); }
    if (relinked) snap = null;  // открыли другую личную ссылку — загрузить заново
    rebuild();
    render();
    badgeClear();
    document.addEventListener('visibilitychange', badgeClear);
    // Открыли нажатием на уведомление: ?open_uid=… / ?open_b=… / ?open_tab=…
    const q = new URLSearchParams(location.search), o = {};
    ['uid', 'b', 'tab'].forEach(k => { if (q.get('open_' + k)) o[k] = q.get('open_' + k); });
    if (Object.keys(o).length) { history.replaceState(null, '', location.pathname); openFrom(o); }
    // Приложение уже было открыто — уведомление присылает, что показать; заодно обновляем данные.
    if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', e => {
      if (e.data && e.data.open) { openFrom(e.data.open); sync(); }
    });
    sync();
    setInterval(() => { if (document.visibilityState === 'visible' && !busy) sync(); }, 60000);
    // Свернули приложение (в том числе открылась камера) — записать черновик приёмки сразу.
    document.addEventListener('visibilitychange', () => { const top = stack[stack.length - 1]; if (document.visibilityState === 'hidden' && top.flush) top.flush(); });
    window.addEventListener('online', sync);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync(); });
    if ('serviceWorker' in navigator && window.isSecureContext) {
      // 1.3.2: при каждом открытии проверяем новую версию; пришла — перезагружаемся на неё сами
      // (но не посреди заполнения формы: тогда — как только человек выйдет из формы).
      const hadCtrl = !!navigator.serviceWorker.controller;  // первая установка — перезагружать не нужно
      let reloading = false, lastCheck = 0;
      navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
        const check = () => { if (Date.now() - lastCheck > 60000) { lastCheck = Date.now(); reg.update().catch(() => {}); } };
        check();
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
      }).catch(() => {});
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadCtrl || reloading) return;
        reloading = true;
        const go = () => {
          if (stack[stack.length - 1].v === 'form' || busy) return setTimeout(go, 2000);
          toast('Обновление приложения…');
          setTimeout(() => location.reload(), 600);
        };
        go();
      });
    }
  })();
})();
