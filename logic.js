// Учёт ремонта шин — правила движения шины (версия 1.4, 15.12.2026).
// Этот файл один и тот же в телефоне (logic.js) и на сервере (вставлен в Code.gs).
// Телефон применяет действие сразу (работает без интернета), сервер — когда действие до него дошло.
// 1.1: отгрузка менеджером / кладовщиком (самовывоз или ТК, можно без оплаты), исправление данных карточки,
//      партия шин (одна приёмка — несколько карточек с общим номером П-…; действия над партией = действия над каждой шиной).
// 1.4: этап 2 «Склад» (концепция п. 4, 5, 5б): задание со склада — ходовой размер («склад») или шина под клиента;
//      «Не могу найти» → нашлась / нет на складе; дела кладовщика «обновить 1С» (поле todo1c).
// 1.4.4: сколько клиент уже внёс (paidSum): выросла сумма после оплаты — «предоплата» и доплата, а не «оплачено».
var L = (function () {
  var S = {
    NEW: 'Принята — ждёт осмотра',
    AGREE: 'Осмотрена — ждёт согласования',
    UTIL: 'Утиль — сообщить клиенту',
    QUEUE: 'Согласовано — в очереди',
    REPAIR: 'В ремонте',
    CHECK: 'На проверке',
    PAY: 'Готова — ждёт оплаты',
    ISSUE: 'К выдаче',
    DONE: 'Выдана',
    UTILIZED: 'Утилизирована',
    SENT: 'Отправлена в ТК',
    // 1.4 — шины со склада
    TASK: 'Задание — ждёт осмотра',
    WQUEUE: 'Осмотрена — в очереди на ремонт',
    LOST: 'Не найдена — ждёт проверки',
    READY1C: 'Готова — обновить 1С',
    UTIL1C: 'Утиль — обновить 1С',
    WO1C: 'Нет на складе — списать в 1С',
    DECIDE: 'Замена или возврат — решить с клиентом',
    SALE: 'В продаже',
    SCRAP: 'Утиль (реал.)',
    WRITTEN: 'Списана',
    CLOSED: 'Закрыта — замена или возврат'
  };
  var FINAL = [S.DONE, S.UTILIZED, S.SENT, S.SALE, S.SCRAP, S.WRITTEN, S.CLOSED];
  // Вид шины: клиентская (приёмка от клиента), склад (ходовой размер), под клиента (со склада, продана клиенту).
  var K = { C: 'клиентская', W: 'склад', U: 'под клиента' };
  function kindOf(c) { return c && (c.kind === K.W || c.kind === K.U) ? c.kind : K.C; }
  // Что кладовщик делает в 1С (todo1c).
  var TODO1C = { 'готова': 'шина готова к продаже — на склад готовой продукции', 'утиль': 'поставить «Утиль (реал.)»', 'списать': 'списать — шины нет на складе' };
  var EDITORS = ['Менеджер', 'Мастер', 'Кладовщик', 'Руководитель', 'Администратор'];
  // Поля карточки, которые можно исправить, и как они называются в истории.
  var EDIT_FIELDS = { size: 'Размер', group: 'Группа прайса', tire: 'Шина', serial: 'Серийный №', disk: 'На диске',
    wait: 'Машина ждёт', approx: 'Примерная цена', note: 'Заметка', art: 'Артикул', code: 'Что сделано (код 1С)' };
  var ROLES = ['Менеджер', 'Мастер', 'Шиномонтажник', 'Кладовщик', 'Руководитель', 'Администратор'];
  var PAY = ['не оплачено', 'предоплата', 'оплачено', 'без оплаты'];
  var METHODS = ['наличные', 'перевод', 'безнал'];

  function has(p, role) { return !!p && (p.roles || []).indexOf(role) >= 0; }
  function anyRole(p, roles) { for (var i = 0; i < roles.length; i++) if (has(p, roles[i])) return true; return false; }
  function num(x) { var n = Number(String(x == null ? '' : x).replace(',', '.').replace(/\s/g, '')); return isFinite(n) ? n : 0; }
  // Скидка 50% на 2-й и следующие ремонты одной шины (галочка disc, решение владельца 05.12.2026).
  // Ремонт — только работы вида «ремонт» (горячая вулканизация, восстановление сектора); химка и шиномонтаж — по полной цене.
  // Самый дорогой ремонт — по полной цене, остальные (и лишние штуки при «шт 2+») — за полцены.
  function discOf(ws, disc) {
    if (!disc) return 0;
    var units = [];
    (ws || []).forEach(function (w) { if (w.kind === 'ремонт') for (var i = 0; i < (Math.round(num(w.qty)) || 1); i++) units.push(num(w.price)); });
    if (units.length < 2) return 0;
    units.sort(function (a, b) { return b - a; });
    var d = 0;
    for (var j = 1; j < units.length; j++) d += units[j] / 2;
    return Math.round(d);
  }
  function sumWorks(ws, disc) { var s = 0; (ws || []).forEach(function (w) { s += num(w.price) * (num(w.qty) || 1); }); return s - discOf(ws, disc); }
  function montSum(ws) { return sumWorks((ws || []).filter(function (w) { return w.kind === 'шиномонтаж'; })); }
  function toPay(c) { return c.toPay != null ? num(c.toPay) : sumWorks(c.works, c.disc); }
  function discText(c) { var d = discOf(c.works, c.disc); return d ? ' (скидка 50% на 2-й и след. ремонты: −' + d + ' ₽)' : ''; }
  function paidOk(c) { return c.pay === 'оплачено' || c.pay === 'без оплаты'; }
  // 1.4.4: сколько клиент уже внёс. У карточек до 1.4.4 поля paidSum нет — сумма берётся из отметки «Оплата: оплачено …» в истории.
  function paidOf(c) {
    if (c.paidSum != null) return num(c.paidSum);
    if (c.pay !== 'оплачено') return 0;
    var h = c.hist || [];
    for (var i = h.length - 1; i >= 0; i--) {
      var m = /^Оплата: оплачено.*сумма (\d+(?:\.\d+)?) ₽/.exec(String(h[i].what));
      if (m && num(m[1]) > 0) return num(m[1]);
    }
    return toPay(c);
  }
  function due(c) { return c.pay === 'без оплаты' ? 0 : Math.max(0, toPay(c) - paidOf(c)); }                    // осталось доплатить
  function overpaid(c) { return kindOf(c) === K.C ? Math.max(0, paidOf(c) - toPay(c)) : 0; }                    // вернуть клиенту
  function isFinal(c) { return FINAL.indexOf(c.status) >= 0; }
  function cleanWorks(ws) {
    return (ws || []).map(function (w) {
      return { id: String(w.id || ''), name: String(w.name || ''), kind: String(w.kind || ''),
        qty: Math.max(1, Math.round(num(w.qty) || 1)), price: Math.max(0, num(w.price)), wedge: !!w.wedge };
    }).filter(function (w) { return w.name; });
  }
  function str(x, max) { return String(x == null ? '' : x).trim().slice(0, max || 300); }

  // Кто какие действия может делать и из какого статуса.
  var RULES = {
    client: { roles: ['Менеджер', 'Мастер', 'Шиномонтажник', 'Кладовщик', 'Руководитель', 'Администратор'] },
    create: { roles: ['Мастер', 'Менеджер', 'Руководитель'] },
    task: { roles: ['Мастер', 'Менеджер', 'Руководитель'] },
    inspect: { roles: ['Мастер'], from: [S.NEW, S.TASK] },
    lost: { roles: ['Мастер'], from: [S.TASK] },
    found: { roles: ['Кладовщик', 'Менеджер', 'Руководитель'], from: [S.LOST] },
    nostock: { roles: ['Кладовщик', 'Менеджер', 'Руководитель'], from: [S.LOST] },
    agree: { roles: ['Менеджер', 'Руководитель'], from: [S.AGREE] },
    util: { roles: ['Менеджер', 'Руководитель'], from: [S.UTIL] },
    decide: { roles: ['Менеджер', 'Руководитель'], from: [S.DECIDE] },
    start: { roles: ['Мастер'], from: [S.QUEUE, S.WQUEUE] },
    hidden: { roles: ['Мастер'], from: [S.REPAIR], kinds: [K.C] },
    done: { roles: ['Мастер'], from: [S.REPAIR] },
    check: { roles: ['Мастер'], from: [S.CHECK] },
    pay: { roles: ['Менеджер', 'Руководитель'], kinds: [K.C, K.U] },
    issue: { roles: ['Мастер', 'Менеджер', 'Кладовщик', 'Руководитель'], from: [S.ISSUE, S.PAY], kinds: [K.C, K.U] },
    c1: { roles: ['Кладовщик', 'Руководитель'] },
    reassign: { roles: ['Руководитель'] },
    edit: { roles: EDITORS },
    comment: { roles: ROLES }
  };
  var NAMES = {
    client: 'Клиент', create: 'Приёмка', task: 'Задание со склада', inspect: 'Осмотр', agree: 'Согласование', util: 'Утиль — решение клиента',
    start: 'Начат ремонт', hidden: 'Скрытое повреждение', done: 'Ремонт закончен', check: 'Проверка',
    pay: 'Оплата', issue: 'Выдача / отгрузка', reassign: 'Передана другому менеджеру', edit: 'Исправление карточки',
    comment: 'Комментарий', lost: 'Не может найти на складе', found: 'Шина нашлась', nostock: 'Нет на складе',
    decide: 'Замена или возврат', c1: 'Обновлено в 1С'
  };
  var HOW = ['самовывоз', 'ТК'];
  function canShip(c) { return c.outcome !== 'утиль — оставляет'; }  // шина остаётся у нас — отгружать нечего
  function show(v) { return v === true ? 'да' : v === false ? 'нет' : (v === '' || v == null ? '—' : String(v)); }
  function worksText(ws) { return (ws || []).map(function (w) { return w.name + (w.qty > 1 ? ' ×' + w.qty : ''); }).join(', ') || '—'; }

  function setStatus(c, st, a, who) {
    c.status = st; c.since = a.t; c.statusBy = who.name;
  }
  function log(c, a, who, what) {
    c.hist = c.hist || [];
    c.hist.push({ t: a.t, by: who.name, what: what });
  }
  function todo(c, a, what) { c.todo1c = what; c.todoT = a.t; }
  function afterPayCheck(c, a, who) {
    if (c.status === S.PAY && paidOk(c)) setStatus(c, c.outcome === 'утиль — оставляет' ? S.UTILIZED : S.ISSUE, a, who);
  }

  // 1.4.4: сумма изменилась, когда клиент уже платил. Стала больше — нужна доплата, меньше — вернуть разницу.
  function rePay(c, a, who) {
    if (kindOf(c) !== K.C || (c.pay !== 'оплачено' && !(c.pay === 'предоплата' && c.paidSum != null))) return;
    var was = paidOf(c), now = toPay(c);
    if (now > was) {
      c.pay = 'предоплата';
      c.paidSum = was || null;
      log(c, a, who, was ? 'Сумма стала ' + now + ' ₽, внесено ' + was + ' ₽: нужна доплата ' + (now - was) + ' ₽'
        : 'Оплату отметили раньше, чем согласовали сумму (' + now + ' ₽): проверьте и отметьте оплату ещё раз');
    } else {
      c.pay = 'оплачено';
      if (now < was) log(c, a, who, 'Внесено ' + was + ' ₽, а к оплате ' + now + ' ₽: вернуть клиенту ' + (was - now) + ' ₽');
    }
  }

  // state = { people: {id: человек}, clients: {id: клиент}, cards: {uid: шина} }
  // a = { aid, t (время нажатия), by (id человека), type, uid, p (данные) }
  // Возвращает '' если принято, иначе текст причины. state меняется на месте.
  function apply(state, a) {
    var who = state.people[a.by];
    if (!who || who.active === false) return 'Человек не найден или ссылка отключена';
    var rule = RULES[a.type];
    if (!rule) return 'Неизвестное действие';
    if (!anyRole(who, rule.roles)) return 'Нет прав: «' + NAMES[a.type] + '» делает ' + rule.roles.join(' / ');
    var p = a.p || {};

    if (a.type === 'client') {
      var id = str(p.id, 60);
      if (!id || !str(p.name)) return 'У клиента нет названия';
      var old = state.clients[id];
      var mgr = state.people[p.mgr] ? p.mgr : (old ? old.mgr : '');
      state.clients[id] = { id: id, name: str(p.name, 200), phone: str(p.phone, 100), mgr: mgr,
        created: old ? old.created : a.t, by: old ? old.by : who.name };
      return '';
    }

    if (a.type === 'create') {
      if (!a.uid) return 'Нет номера карточки';
      if (state.cards[a.uid]) return '';  // уже есть (повторная отправка)
      var cl = state.clients[p.client];
      if (!cl) return 'Клиент не найден';
      var c = {
        uid: a.uid, num: '', batch: str(p.batch, 60), batchNum: '', kind: 'клиентская', client: cl.id, mgr: cl.mgr || (has(who, 'Менеджер') ? who.id : ''),
        size: str(p.size, 80), group: str(p.group, 200), tire: str(p.tire, 200), serial: str(p.serial, 80),
        disk: !!p.disk, wait: !!p.wait, approx: str(p.approx, 40), note: str(p.note, 1000),
        works: [], toPay: null, pay: 'не оплачено', method: '', outcome: '', again: false,
        created: a.t, people: { accepted: who.name }, photos: [], hist: []
      };
      state.cards[a.uid] = c;
      setStatus(c, S.NEW, a, who);
      log(c, a, who, 'Приёмка' + (c.batch ? ' в партии' + (num(p.of) > 1 ? ' из ' + num(p.of) + ' шин' : '') : '') + (c.disk ? ', на диске' : '') + (c.wait ? ', машина ждёт' : '') + (c.approx ? ', примерно ' + c.approx : ''));
      return '';
    }

    // 1.4: задание со склада — ходовой размер (менеджер, руководитель или мастер сам) или под клиента (менеджер, руководитель).
    if (a.type === 'task') {
      if (!a.uid) return 'Нет номера карточки';
      if (state.cards[a.uid]) return '';  // уже есть (повторная отправка)
      var tk = p.kind === K.U ? K.U : K.W;
      if (tk === K.U && !anyRole(who, ['Менеджер', 'Руководитель'])) return 'Задание под клиента даёт менеджер или руководитель';
      var art = str(p.art, 40);
      if (!art) return 'Нет артикула';
      if (!str(p.size, 80)) return 'Нет размера';
      var tcl = null;
      if (tk === K.U) { tcl = state.clients[p.client]; if (!tcl) return 'Клиент не найден'; }
      // Менеджер шины под клиента — тот, кто дал задание (концепция п. 2); руководитель даёт — менеджер клиента.
      var tmgr = has(who, 'Менеджер') ? who.id : (tcl ? tcl.mgr || '' : '');
      var w = {
        uid: a.uid, num: '', batch: str(p.batch, 60), batchNum: '', kind: tk, client: tcl ? tcl.id : '', mgr: tmgr,
        art: art, store: str(p.store, 60), depth: str(p.depth, 20), code0: str(p.code0, 100), code: '',
        foto: /^[A-Za-z0-9_-]{20,80}$/.test(str(p.foto, 80)) ? str(p.foto, 80) : '',  // 1.4.3: id фото 1С на Google Диске
        size: str(p.size, 80), group: str(p.group, 200), tire: str(p.tire, 200), serial: '',
        disk: false, wait: false, approx: '', note: str(p.note, 1000),
        works: [], toPay: null, pay: tk === K.U ? (PAY.indexOf(p.pay) >= 0 ? p.pay : 'оплачено') : 'без оплаты', method: '', outcome: '', again: false,
        todo1c: '', created: a.t, people: { accepted: who.name }, photos: [], hist: []
      };
      state.cards[a.uid] = w;
      setStatus(w, S.TASK, a, who);
      log(w, a, who, (tk === K.U ? 'Задание под клиента' : 'Задание со склада') + ': арт. ' + art +
        (w.batch && num(p.of) > 1 ? ', в партии из ' + num(p.of) + ' шин' : '') + (tk === K.U ? ', оплата: ' + w.pay : '') +
        (w.note ? ' — ' + w.note : ''));
      return '';
    }

    var card = state.cards[a.uid];
    if (!card) return 'Шина не найдена';
    var kd = kindOf(card);
    if (rule.kinds && rule.kinds.indexOf(kd) < 0) return '«' + NAMES[a.type] + '» — не для складской шины';
    if (rule.from && rule.from.indexOf(card.status) < 0) {
      return 'Уже «' + card.status + '»' + (card.statusBy ? ' — сделал(а) ' + card.statusBy : '');
    }
    if (isFinal(card)) {
      // Закрытую шину: комментарий — всем; оплата — если отгрузили без оплаты; исправление — только руководитель;
      // «Обновлено в 1С» — если у кладовщика осталось дело по этой шине.
      if (a.type === 'edit' && !has(who, 'Руководитель')) return 'Закрытую шину исправляет только руководитель';
      if (a.type === 'pay' && !card.unpaid) return 'Шина уже закрыта: «' + card.status + '»';
      if (['comment', 'edit', 'pay', 'c1'].indexOf(a.type) < 0) return 'Шина уже закрыта: «' + card.status + '»';
    }
    var ppl = card.people = card.people || {};
    if (kd === K.C && card.paidSum == null && card.pay === 'оплачено') card.paidSum = paidOf(card);  // запомнить, пока сумма не изменилась

    switch (a.type) {
      case 'inspect':
        card.works = kd === K.C ? cleanWorks(p.works) : [];
        card.disc = kd === K.C ? !!p.disc : false;
        card.toPay = null;
        ppl.inspected = who.name;
        if (kd !== K.C) {
          // Склад и под клиента: согласования нет, работ с ценами нет (решение владельца 15.12) —
          // мастер решает сам (ремонт / годна / утиль) и пишет «Что сделано» кодом 1С.
          if ('code' in p) card.code = str(p.code, 100);
          var ct = card.code ? ', что сделано: ' + card.code : '';
          var nt = str(p.note) ? ' — ' + str(p.note) : '';
          if (p.decision === 'утиль') {
            todo(card, a, 'утиль');
            setStatus(card, kd === K.W ? S.UTIL1C : S.DECIDE, a, who);
            log(card, a, who, 'Осмотр: утиль' + ct + (kd === K.U ? ' — менеджеру: замена или возврат денег' : '') + nt);
          } else if (p.decision === 'годна') {
            if (kd === K.W) { todo(card, a, 'готова'); setStatus(card, S.READY1C, a, who); }
            else setStatus(card, paidOk(card) ? S.ISSUE : S.PAY, a, who);
            log(card, a, who, 'Осмотр: годна без ремонта' + ct + nt);
          } else {
            if (!card.code) return 'Отметьте, что нужно сделать';
            setStatus(card, S.WQUEUE, a, who);
            log(card, a, who, 'Осмотр: ремонт' + ct + nt);
          }
          return '';
        }
        if (p.decision === 'утиль') {
          setStatus(card, S.UTIL, a, who);
          log(card, a, who, 'Осмотр: утиль' + (str(p.note) ? ' — ' + str(p.note) : ''));
        } else {
          setStatus(card, S.AGREE, a, who);
          log(card, a, who, 'Осмотр: ремонт на ' + sumWorks(card.works, card.disc) + ' ₽' + discText(card) + (str(p.note) ? ' — ' + str(p.note) : ''));
        }
        return '';
      case 'agree':
        if (p.yes) {
          if (p.works) card.works = cleanWorks(p.works);
          if ('disc' in p) card.disc = !!p.disc;
          card.toPay = null; card.outcome = '';
          ppl.agreed = who.name;
          setStatus(card, S.QUEUE, a, who);
          log(card, a, who, 'Клиент согласен: ' + sumWorks(card.works, card.disc) + ' ₽' + discText(card));
          rePay(card, a, who);
        } else {
          card.outcome = 'отказ';
          card.toPay = Math.max(0, num(p.sum));
          rePay(card, a, who);
          if (card.toPay === 0) card.pay = 'без оплаты'; else if (card.pay === 'без оплаты') card.pay = 'не оплачено';
          setStatus(card, card.toPay === 0 || paidOk(card) ? S.ISSUE : S.PAY, a, who);
          log(card, a, who, 'Клиент отказался от ремонта' + (card.toPay ? ', к оплате ' + card.toPay + ' ₽' : ', без оплаты'));
        }
        return '';
      case 'util':
        card.toPay = Math.max(0, num(p.sum));
        rePay(card, a, who);
        if (p.leave) {
          card.outcome = 'утиль — оставляет';
          if (card.toPay === 0) card.pay = 'без оплаты';
          setStatus(card, card.toPay === 0 ? S.UTILIZED : S.PAY, a, who);
          log(card, a, who, 'Клиент оставляет шину в утиль' + (card.toPay ? ', платит ' + card.toPay + ' ₽' : ''));
        } else {
          card.outcome = 'утиль — забирает';
          if (card.toPay === 0) card.pay = 'без оплаты';
          setStatus(card, card.toPay === 0 || paidOk(card) ? S.ISSUE : S.PAY, a, who);
          log(card, a, who, 'Клиент забирает шину (утиль)' + (card.toPay ? ', к оплате ' + card.toPay + ' ₽' : ', бесплатно'));
        }
        afterPayCheck(card, a, who);
        return '';
      case 'start':
        ppl.repaired = who.name;
        setStatus(card, S.REPAIR, a, who);
        log(card, a, who, 'Начат ремонт');
        return '';
      case 'hidden':
        var add = cleanWorks(p.works);
        card.works = (card.works || []).concat(add);
        card.again = true;
        setStatus(card, S.AGREE, a, who);
        log(card, a, who, 'Скрытое повреждение: +' + sumWorks(add) + ' ₽, нужно новое согласование' + (str(p.note) ? ' — ' + str(p.note) : ''));
        return '';
      case 'done':
        ppl.repaired = who.name;
        setStatus(card, S.CHECK, a, who);
        log(card, a, who, 'Ремонт закончен — на проверку');
        return '';
      case 'check':
        ppl.checked = who.name;
        if (p.ok && kd !== K.C && 'code' in p) card.code = str(p.code, 100);
        if (p.ok && kd === K.W) {
          todo(card, a, 'готова');
          setStatus(card, S.READY1C, a, who);
          log(card, a, who, 'Проверка пройдена — кладовщику обновить 1С' + (card.code ? ' (что сделано: ' + card.code + ')' : ''));
        } else if (p.ok) {
          setStatus(card, paidOk(card) ? S.ISSUE : S.PAY, a, who);
          log(card, a, who, 'Проверка пройдена — шина готова' + (kd === K.U && card.code ? ' (что сделано: ' + card.code + ')' : ''));
        } else {
          setStatus(card, S.REPAIR, a, who);
          log(card, a, who, 'Проверка не пройдена — обратно в ремонт' + (str(p.note) ? ' — ' + str(p.note) : ''));
        }
        return '';
      case 'pay':
        if (PAY.indexOf(p.pay) < 0) return 'Неизвестная отметка оплаты';
        var had = paidOf(card), full = toPay(card);
        card.pay = p.pay;
        if (kd === K.C) {
          if (p.pay === 'оплачено') card.paidSum = full;
          else if (p.pay === 'предоплата') { if (had >= full || !had) card.paidSum = null; }
          else card.paidSum = 0;
        }
        card.method = METHODS.indexOf(p.method) >= 0 ? p.method : '';
        ppl.paid = who.name;
        log(card, a, who, 'Оплата: ' + p.pay + (card.method ? ' (' + card.method + ')' : '') + (kd === K.C ? ', сумма ' + full + ' ₽' + (p.pay === 'оплачено' && had && had < full ? ', доплата ' + (full - had) + ' ₽' : '') : ''));
        if (card.unpaid && paidOk(card)) { card.unpaid = false; log(card, a, who, 'Долг за отгруженную шину закрыт'); }
        afterPayCheck(card, a, who);
        return '';
      case 'issue':
        if (!canShip(card)) return 'Шина остаётся в утиль — отгружать нечего';
        var how = HOW.indexOf(p.how) >= 0 ? p.how : 'самовывоз';
        var tk = str(p.tk, 200);
        if (how === 'ТК' && !tk) return 'Впишите транспортную компанию';
        card.ship = how === 'ТК' ? 'ТК: ' + tk : 'самовывоз';
        if (card.pay === 'оплачено' && kd === K.C && due(card) > 0) card.pay = 'предоплата';  // оплатили до 1.4.4, потом сумма выросла
        card.unpaid = !paidOk(card);
        ppl.issued = who.name;
        setStatus(card, how === 'ТК' ? S.SENT : S.DONE, a, who);
        log(card, a, who, (how === 'ТК' ? 'Отправлена в ТК: ' + tk : 'Выдана клиенту (самовывоз)') +
          (card.unpaid ? ' — БЕЗ ОПЛАТЫ' + (kd === K.C ? ', долг ' + due(card) + ' ₽' : '') + ' (' + card.pay + ')' : '') +
          (str(p.note) ? ' — ' + str(p.note) : ''));
        return '';
      case 'edit':
        var ch = [], sum0 = toPay(card);
        Object.keys(EDIT_FIELDS).forEach(function (f) {
          if (!(f in p)) return;
          var nv = (f === 'disk' || f === 'wait') ? !!p[f] : str(p[f], f === 'note' ? 1000 : f === 'approx' ? 40 : 200);
          if (nv === card[f] || (nv === '' && card[f] == null)) return;
          ch.push(EDIT_FIELDS[f] + ': ' + show(card[f]) + ' → ' + show(nv));
          card[f] = nv;
        });
        if ('client' in p && p.client !== card.client) {
          var ncl = state.clients[p.client];
          if (!ncl) return 'Клиент не найден';
          ch.push('Клиент: ' + ((state.clients[card.client] || {}).name || '—') + ' → ' + ncl.name);
          card.client = ncl.id;
          if (ncl.mgr && ncl.mgr !== card.mgr) {
            ch.push('Менеджер: ' + ((state.people[card.mgr] || {}).name || '—') + ' → ' + ((state.people[ncl.mgr] || {}).name || '—'));
            card.mgr = ncl.mgr;
          }
        }
        if ('works' in p) {
          var nw = cleanWorks(p.works);
          if (JSON.stringify(nw) !== JSON.stringify(cleanWorks(card.works))) {
            ch.push('Работы: ' + worksText(card.works) + ' (' + sumWorks(card.works, card.disc) + ' ₽) → ' + worksText(nw) + ' (' + sumWorks(nw, 'disc' in p ? !!p.disc : card.disc) + ' ₽)');
            card.works = nw;
          }
        }
        if ('disc' in p && !!p.disc !== !!card.disc) {
          ch.push('Скидка 50% на 2-й и след. ремонты: ' + (card.disc ? 'да' : 'нет') + ' → ' + (p.disc ? 'да' : 'нет'));
          card.disc = !!p.disc;
        }
        if ('toPay' in p && card.toPay != null && num(p.toPay) !== num(card.toPay)) {
          var tp = Math.max(0, num(p.toPay));
          ch.push('К оплате: ' + num(card.toPay) + ' → ' + tp + ' ₽');
          card.toPay = tp;
        }
        if (!ch.length) return 'Ничего не изменилось';
        log(card, a, who, '✏ Исправлено: ' + ch.join('; ') + (str(p.why) ? ' — ' + str(p.why) : ''));
        if (toPay(card) !== sum0 && !isFinal(card)) {
          rePay(card, a, who);
          if (kd === K.C && card.status === S.ISSUE && !paidOk(card)) setStatus(card, S.PAY, a, who);
          else afterPayCheck(card, a, who);
        }
        return '';
      // 1.4: шина не найдена на складе (концепция п. 5б)
      case 'lost':
        card.lostFrom = card.status;
        ppl.lost = who.name;
        setStatus(card, S.LOST, a, who);
        log(card, a, who, 'Не могу найти шину на складе (арт. ' + (card.art || '—') + ')');
        return '';
      case 'found':
        setStatus(card, card.lostFrom && card.lostFrom !== S.LOST ? card.lostFrom : S.TASK, a, who);
        card.lostFrom = '';
        log(card, a, who, 'Шина нашлась — задание снова у мастера');
        return '';
      case 'nostock':
        todo(card, a, 'списать');
        setStatus(card, kd === K.U ? S.DECIDE : S.WO1C, a, who);
        log(card, a, who, 'Подтверждено: шины нет на складе — кладовщику списать в 1С' + (kd === K.U ? '; менеджеру: замена или возврат денег' : ''));
        return '';
      case 'decide':
        var hw = p.how === 'замена' ? 'замена' : p.how === 'возврат' ? 'возврат' : '';
        if (!hw) return 'Выберите: замена или возврат денег';
        card.outcome = hw === 'замена' ? 'замена — новое задание' : 'возврат денег';
        setStatus(card, S.CLOSED, a, who);
        log(card, a, who, (hw === 'замена' ? 'Клиенту — замена (новое задание с другим артикулом)' : 'Клиенту — возврат денег') + (str(p.note) ? ' — ' + str(p.note) : ''));
        return '';
      case 'c1':
        if (!card.todo1c) return 'В 1С по этой шине делать нечего';
        var was = card.todo1c;
        card.todo1c = ''; card.todoT = 0;
        ppl.c1 = who.name;
        if (kd === K.W) {
          if (card.status === S.READY1C) setStatus(card, S.SALE, a, who);
          else if (card.status === S.UTIL1C) setStatus(card, S.SCRAP, a, who);
          else if (card.status === S.WO1C) setStatus(card, S.WRITTEN, a, who);
        }
        log(card, a, who, was === 'готова' ? 'В 1С обновлено — шина в продаже' + (card.code ? ' (код ' + card.code + ')' : '')
          : was === 'утиль' ? 'В 1С поставлено «Утиль (реал.)»' : 'Списана в 1С');
        return '';
      case 'reassign':
        if (!state.people[p.mgr]) return 'Менеджер не найден';
        card.mgr = p.mgr;
        log(card, a, who, 'Передана менеджеру ' + state.people[p.mgr].name);
        return '';
      case 'comment':
        if (!str(p.text)) return 'Пустой комментарий';
        log(card, a, who, '💬 ' + str(p.text, 1000));
        return '';
    }
    return 'Неизвестное действие';
  }

  // Какие кнопки показать человеку для этой шины.
  function actionsFor(p, c) {
    var out = [];
    Object.keys(RULES).forEach(function (t) {
      var r = RULES[t];
      if (t === 'client' || t === 'create' || t === 'task' || t === 'comment') return;
      if (!anyRole(p, r.roles)) return;
      if (r.kinds && r.kinds.indexOf(kindOf(c)) < 0) return;
      if (t === 'c1') { if (c.todo1c) out.push(t); return; }
      if (isFinal(c)) {
        if (t === 'pay' && c.unpaid) out.push(t);
        if (t === 'edit' && has(p, 'Руководитель')) out.push(t);
        return;
      }
      if (r.from && r.from.indexOf(c.status) < 0) return;
      if (t === 'issue' && !canShip(c)) return;
      out.push(t);
    });
    return out;
  }

  // Разбор цены из прайса: точная / «от N» / «A–B» / бесплатно / «-» (нет такой работы) / пусто (вручную).
  function parsePrice(s) {
    s = String(s == null ? '' : s).trim();
    if (s === '-' || s === '—') return { none: true };
    if (!s) return { manual: true, min: 0, price: 0, text: 'цена вручную' };
    if (/бесплатно/i.test(s)) return { fixed: true, price: 0, text: 'бесплатно' };
    var m = s.match(/^от\s*(\d[\d\s]*)/i);
    if (m) { var v = num(m[1]); return { min: v, price: v, text: 'от ' + v }; }
    m = s.match(/(\d[\d\s]*)\s*[-–]\s*(\d[\d\s]*)/);
    if (m) return { min: num(m[1]), max: num(m[2]), price: num(m[1]), text: num(m[1]) + '–' + num(m[2]) };
    m = s.match(/^(\d[\d\s]*)$/);
    if (m) return { fixed: true, price: num(m[1]), text: String(num(m[1])) };
    m = s.match(/(\d[\d\s]*)/);
    if (m) return { min: num(m[1]), price: num(m[1]), text: s };
    return { manual: true, min: 0, price: 0, text: s };
  }

  // Подсказка группы прайса по размеру (выбирает всё равно человек).
  function guessGroup(size, groups) {
    var s = String(size || '').toUpperCase().replace(/\s/g, '').replace(',', '.');
    var pick = function (re) { for (var i = 0; i < groups.length; i++) if (re.test(groups[i])) return groups[i]; return ''; };
    if (!s) return '';
    if (/R3[35]|-3[35]$|18\.00-25/.test(s)) return /^(18|21|24)\.00/.test(s) || /R35/.test(s) ? pick(/R35/) : pick(/R33.*камерн/i);
    if (/^29\.5R29/.test(s)) return pick(/29\.5R29/);
    if (/R25|-25$/.test(s)) {
      if (/^(23\.5|18\.00)/.test(s)) return pick(/23\.5R25/);
      if (/^(17\.5|20\.5)/.test(s)) return pick(/17\.5/);
      if (/^(26\.5|29\.5|600|750|875)/.test(s)) return pick(/26\.5/);
      return pick(/Дорожн.*R25/i);
    }
    if (/^(21\.3|12\.00)R24/.test(s)) return pick(/Вездеход/i);
    if (/R2[468]|R30|-2[468]$|-30$/.test(s)) return pick(/задние/i);
    if (/R19\.5|R22\.5|-19\.5|-22\.5/.test(s)) return pick(/R19\.5/);
    if (/530|533/.test(s)) return pick(/Вездеход/i);
    if (/R18|-18$/.test(s)) return pick(/передние/i);
    if (/R2[01]|-2[01]$/.test(s)) return pick(/^Грузовые R20/);
    return '';
  }

  return { S: S, FINAL: FINAL, K: K, kindOf: kindOf, TODO1C: TODO1C, ROLES: ROLES, PAY: PAY, METHODS: METHODS, RULES: RULES, NAMES: NAMES,
    EDITORS: EDITORS, EDIT_FIELDS: EDIT_FIELDS, HOW: HOW, canShip: canShip,
    has: has, anyRole: anyRole, num: num, sumWorks: sumWorks, discOf: discOf, montSum: montSum, toPay: toPay, paidOk: paidOk, paidOf: paidOf, due: due, overpaid: overpaid,
    isFinal: isFinal, apply: apply, actionsFor: actionsFor, parsePrice: parsePrice, guessGroup: guessGroup };
})();
