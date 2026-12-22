const { Plugin, Modal, Notice, PluginSettingTab, Setting, normalizePath, setIcon, addIcon } = require('obsidian');

// To Do Lists — свои списки дел в Obsidian (замена Microsoft To Do).
// Один список = один .md файл в папке; порядок, группы, цвета и значки — lists.json там же.

function icon(el, names, fallback) {
  for (const n of [].concat(names)) {
    setIcon(el, n);
    if (el.querySelector('svg')) return el;
  }
  el.textContent = fallback || '•';
  return el;
}

// Значок — галочка, как у Microsoft To Do
const TODO_ICON_ID = 'ohd-todo';
const TODO_ICON_SVG = '<path d="M12 54 L38 80 L88 22" fill="none" stroke="currentColor" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/>';

// ===== TODO-CORE START =====
// «Мои списки» (замена Microsoft To Do): формат файлов, импорт CSV и интерфейс.
// Блок не зависит от Obsidian: приложение To Do копирует его отсюда (app/sync-core.js),
// поэтому правьте его только здесь.
//
// Один список = один .md файл в папке To Do. Порядок, группы, цвета и значки списков — в lists.json там же.
// Строка задачи совместима с плагином Tasks:
//   - [x] Название ⏫ 🔁 every week 📅 срок ⏰ 2026-12-14 09:00 ➕ создано ✅ выполнено 🆔 id
// ⏰ — своё напоминание (дата и время), не зависит от срока
//       - [ ] шаг
//       строка заметки
const TD_TASK_RE = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.*)$/;
const TD_FIELD_RE = /\s+(⏫️?|(📅|➕|✅️?) (\d{4}-\d{2}-\d{2})(?: (\d{2}:\d{2}))?|🆔 ([\w-]+)|🔁 every (weekday|day|week|month|year)(?: on the (\d{1,2})(?:st|nd|rd|th))?|⏰ (\d{4}-\d{2}-\d{2} \d{2}:\d{2}))\s*$/u;
// Повтор задачи: ключ (как в плагине Tasks: «🔁 every week») и название
const TD_REPEAT = [['', 'Не повторять'], ['day', 'Ежедневно'], ['weekday', 'По будням'], ['week', 'Еженедельно'], ['month', 'Ежемесячно'], ['year', 'Ежегодно']];
const TD_MSK = 3 * 3600e3; // Microsoft хранит даты в UTC, переводим в московские (UTC+3)

function tdIndent(line) { return line.match(/^[ \t]*/)[0].replace(/\t/g, '    ').length; }
function tdPlural(n, one, few, many) {
  const a = n % 10, b = n % 100;
  if (a === 1 && b !== 11) return one;
  if (a >= 2 && a <= 4 && (b < 12 || b > 14)) return few;
  return many;
}
function tdPad(n) { return String(n).padStart(2, '0'); }
function tdDate(d) { return `${d.getFullYear()}-${tdPad(d.getMonth() + 1)}-${tdPad(d.getDate())}`; }
function tdToday() { return tdDate(new Date()); }
function tdNewId() { return Math.random().toString(36).slice(2, 8); }
// «12 дек» или «12 дек 2025», если год не текущий
function tdShowDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  const opt = { day: 'numeric', month: 'short' };
  if (y !== new Date().getFullYear()) opt.year = 'numeric';
  return new Date(y, m - 1, d).toLocaleDateString('ru-RU', opt).replace(' г.', '');
}
// Символы, недопустимые в имени файла или ломающие ссылки Obsidian
function tdSafeName(name) { return String(name || '').replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim(); }

// Разбор строки задачи: поля снимаются с конца строки, остаток — название
function tdParseTask(text, mark) {
  const t = { id: '', title: '', done: mark.toLowerCase() === 'x', important: false, repeat: '', repeatDay: 0, due: '', dueTime: '', remind: '', created: '', doneDate: '', doneTime: '', steps: [], note: '' };
  let s = text, m;
  while ((m = s.match(TD_FIELD_RE))) {
    const f = m[2] ? m[2].replace('️', '') : m[1];
    if (f.startsWith('⏫')) t.important = true;
    else if (f === '📅') { t.due = m[3]; t.dueTime = m[4] || ''; }
    else if (f === '➕') t.created = m[3];
    else if (f === '✅') { t.doneDate = m[3]; t.doneTime = m[4] || ''; }
    else if (m[5]) t.id = m[5];
    else if (m[6]) { t.repeat = m[6]; t.repeatDay = Number(m[7]) || 0; }
    else if (m[8]) t.remind = m[8];
    s = s.slice(0, m.index);
  }
  t.title = s.trim();
  if (!t.id) t.id = tdNewId();
  return t;
}

// Текст файла → { head, tasks, tail }. Строки, которые не являются задачами,
// не теряются: до первой задачи — head, после — tail.
function tdParse(content) {
  const head = [], tail = [], tasks = [];
  let cur = null, note = [];
  const finish = () => { if (cur) cur.note = note.join('\n').trim(); note = []; };
  for (const line of content.replace(/\r\n/g, '\n').split('\n')) {
    const m = line.match(TD_TASK_RE);
    const ind = tdIndent(line);
    if (m && ind === 0) { finish(); cur = tdParseTask(m[2], m[1]); tasks.push(cur); continue; }
    if (cur && ind > 0) {
      if (m) cur.steps.push({ text: m[2].trim(), done: m[1] !== ' ' });
      else note.push(line.replace(/^(\t| {1,4})/, ''));
      continue;
    }
    if (!line.trim()) { if (!cur) head.push(line); continue; }
    (cur ? tail : head).push(line);
  }
  finish();
  while (head.length && !head[head.length - 1].trim()) head.pop();
  return { head, tasks, tail };
}

function tdSerialize(list) {
  const out = list.head.slice();
  if (out.length) out.push('');
  for (const t of list.tasks) {
    let s = `- [${t.done ? 'x' : ' '}] ${t.title.replace(/\s*\n\s*/g, ' ') || 'Без названия'}`;
    if (t.important) s += ' ⏫';
    if (t.repeat) s += ' 🔁 every ' + t.repeat + (t.repeatDay ? ` on the ${t.repeatDay}${tdOrd(t.repeatDay)}` : '');
    if (t.due) s += ' 📅 ' + t.due + (t.dueTime ? ' ' + t.dueTime : '');
    if (t.remind) s += ' ⏰ ' + t.remind;
    if (t.created) s += ' ➕ ' + t.created;
    if (t.done && t.doneDate) s += ' ✅ ' + t.doneDate + (t.doneTime ? ' ' + t.doneTime : '');
    out.push(s + ' 🆔 ' + t.id);
    for (const st of t.steps) out.push(`    - [${st.done ? 'x' : ' '}] ${st.text.replace(/\s*\n\s*/g, ' ')}`);
    if (t.note) for (const l of t.note.split('\n')) out.push('    ' + l);
  }
  if (list.tail.length) out.push('', ...list.tail);
  return out.join('\n') + '\n';
}

function tdOrd(n) { return n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'; }
function tdAddDays(s, n) { const [y, m, d] = s.split('-').map(Number); return tdDate(new Date(y, m - 1, d + n)); }
function tdDays(a, b) { // дней от a до b
  const p = s => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((p(b) - p(a)) / 864e5);
}
function tdNowStr() { const d = new Date(); return tdDate(d) + ' ' + tdPad(d.getHours()) + ':' + tdPad(d.getMinutes()); }
// «14 дек, 09:00»
// «20 дек» или «20 дек, 18:00»
function tdShowDT(d, time) { return tdShowDate(d) + (time ? ', ' + time : ''); }
function tdShowRemind(r) { return tdShowDate(r.slice(0, 10)) + ', ' + r.slice(11); }

// Следующая дата повтора. day — «родное» число месяца: у ежемесячной задачи на 31-е
// после 28 февраля следующая снова 31 марта, а не 28-е (хранится как «on the 31st»).
// Если в месяце нет такого числа — последний день месяца (31 → 30 апреля, 29 февраля → 28 февраля).
function tdStep(s, repeat, day) {
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  if (repeat === 'day') dt.setDate(d + 1);
  else if (repeat === 'weekday') do dt.setDate(dt.getDate() + 1); while (dt.getDay() === 0 || dt.getDay() === 6);
  else if (repeat === 'week') dt.setDate(d + 7);
  else {
    const add = repeat === 'year' ? 12 : 1;
    const last = new Date(y, m - 1 + add + 1, 0).getDate();
    return tdDate(new Date(y, m - 1 + add, Math.min(day || d, last)));
  }
  return tdDate(dt);
}
// Число месяца, которое нужно запомнить: только для ежемесячных и ежегодных задач на 29–31-е
function tdAnchor(t) {
  if (t.repeat !== 'month' && t.repeat !== 'year') return 0;
  const base = t.due || (t.remind || '').slice(0, 10);
  const d = base ? Number(base.slice(8, 10)) : 0;
  return d > 28 ? d : 0;
}
function tdNextDue(t) {
  const today = tdToday();
  let next = tdStep(t.due || today, t.repeat, t.repeatDay);
  while (next < today) next = tdStep(next, t.repeat, t.repeatDay);
  return next;
}
// Срок и напоминание следующей задачи. Напоминание сдвигается вместе со сроком
// (то же время и тот же отступ от срока); без срока — повторяется само по себе.
function tdNextRepeat(t) {
  const today = tdToday(), time = t.remind ? t.remind.slice(11) : '';
  if (t.due) {
    const due = tdNextDue(t);
    return { due, remind: t.remind ? tdAddDays(t.remind.slice(0, 10), tdDays(t.due, due)) + ' ' + time : '' };
  }
  if (t.remind) {
    let r = tdStep(t.remind.slice(0, 10), t.repeat, t.repeatDay);
    while (r < today) r = tdStep(r, t.repeat, t.repeatDay);
    return { due: '', remind: r + ' ' + time };
  }
  return { due: tdNextDue(t), remind: '' };
}

// Задачи со сроком на сегодня и просроченные — для ежедневного уведомления.
// Задачи со своим напоминанием на сегодня сюда не входят: о них придёт отдельное уведомление.
function tdDueDigest(lists) {
  const today = tdToday(), res = { today: [], overdue: [] };
  for (const l of lists) for (const t of l.tasks) {
    if (t.done || !t.due || t.due > today) continue;
    if (t.due === today && t.remind && t.remind.startsWith(today)) continue;
    (t.due === today ? res.today : res.overdue).push({ list: l.name, title: t.title, id: t.id });
  }
  return res;
}

// Сработавшие напоминания: время наступило, задача не выполнена, уведомления ещё не было.
// fired — { ключ: дата } уже показанных (ключ = id|время, поэтому новое время напомнит снова).
function tdDueReminders(lists, fired) {
  const now = tdNowStr(), res = [];
  for (const l of lists) for (const t of l.tasks) {
    if (t.done || !t.remind || t.remind > now) continue;
    const key = t.id + '|' + t.remind;
    if (!fired[key]) res.push({ key, list: l.name, title: t.title, id: t.id, remind: t.remind, due: t.due });
  }
  return res;
}
// Отметить показанные и забыть те, что старше месяца
function tdMarkFired(fired, items) {
  const old = tdAddDays(tdToday(), -31);
  for (const k of Object.keys(fired)) if (fired[k] < old) delete fired[k];
  for (const r of items) fired[r.key] = r.remind.slice(0, 10);
  return fired;
}

// Цвета списков: ключ, название, цвет (переменные темы Obsidian)
const TD_COLORS = [
  ['', 'Как в теме', 'var(--td-accent)'],
  ['red', 'Красный', 'var(--color-red)'], ['orange', 'Оранжевый', 'var(--color-orange)'],
  ['yellow', 'Жёлтый', 'var(--color-yellow)'], ['green', 'Зелёный', 'var(--color-green)'],
  ['cyan', 'Бирюзовый', 'var(--color-cyan)'], ['blue', 'Синий', 'var(--color-blue)'],
  ['purple', 'Фиолетовый', 'var(--color-purple)'], ['pink', 'Розовый', 'var(--color-pink)'],
  ['gray', 'Серый', 'var(--text-muted)']
];
// Значки списков — стандартные эмодзи Windows
const TD_EMOJI = ['📋', '📝', '✅', '📚', '🎓', '💼', '🏠', '🛒', '🎮', '🎬', '💡', '⭐', '💰', '✈️', '❤️'];

// lists.json → { tree, meta }.
// tree — порядок: имена списков и группы { group, open, lists: [имена] }; meta — { имя: { color, icon } }.
// Списки, которых нет в файле, добавляются в конец по алфавиту; удалённые — пропадают.
// Поле order — из первой версии (order.json), читается для совместимости.
function tdReadMeta(text, names) {
  let j = {};
  try { j = JSON.parse(text || '{}') || {}; } catch (e) { /* испорченный файл — по алфавиту */ }
  const items = Array.isArray(j.items) ? j.items : Array.isArray(j.order) ? j.order : [];
  const used = new Set(), tree = [];
  const take = n => typeof n === 'string' && names.includes(n) && !used.has(n) && used.add(n);
  for (const it of items) {
    if (typeof it === 'string') { if (take(it)) tree.push(it); }
    else if (it && typeof it.group === 'string') tree.push({ group: it.group, open: it.open !== false, lists: (it.lists || []).filter(take) });
  }
  names.filter(n => !used.has(n)).sort((a, b) => a.localeCompare(b, 'ru')).forEach(n => tree.push(n));
  return { tree, meta: j.meta && typeof j.meta === 'object' ? j.meta : {} };
}

// CSV-выгрузка Microsoft To Do. Разделитель (табуляция, ; или ,) определяется по заголовку.
function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  const first = text.slice(0, text.indexOf('\n'));
  const delim = ['\t', ';', ','].reduce((a, b) => first.split(b).length > first.split(a).length ? b : a);
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else q = false;
    } else if (c === '"' && field === '') q = true;
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const hdr = (rows.shift() || []).map(h => h.trim());
  return rows.filter(r => r.length > 1).map(r => Object.fromEntries(hdr.map((h, i) => [h, r[i] || ''])));
}

// Дата Microsoft («2026-11-25T21:00:00.0000000», UTC) → московская дата «2026-11-26»
function tdMsDate(v) {
  if (!v) return '';
  const t = Date.parse(v.replace(/(\.\d{3})\d*/, '$1') + (/z$/i.test(v) ? '' : 'Z'));
  return isNaN(t) ? '' : new Date(t + TD_MSK).toISOString().slice(0, 10);
}

// Строка выгрузки → задача. id выводится из id Microsoft, поэтому повторный импорт
// той же выгрузки не создаёт дублей.
function tdFromMs(r) {
  let h = 5381;
  for (const ch of r.id || r.title) h = ((h << 5) + h + ch.charCodeAt(0)) | 0;
  let steps = [];
  try { steps = JSON.parse(r.checklistItems || '[]'); } catch (e) { /* без шагов */ }
  const done = r.status === 'completed';
  return {
    id: 'ms' + (h >>> 0).toString(36),
    title: (r.title || '').replace(/\s+/g, ' ').trim(),
    done,
    important: r.importance === 'high',
    due: tdMsDate(r.dueDateTime_dateTime),
    created: tdMsDate(r.createdDateTime),
    doneDate: done ? (tdMsDate(r.completedDateTime_dateTime) || tdMsDate(r.lastModifiedDateTime)) : '',
    steps: steps.map(s => ({ text: String(s.displayName || '').trim(), done: !!s.isChecked })),
    note: (r.body_content || '').replace(/\r\n/g, '\n').trim()
  };
}

// Интерфейс «Моих списков». Одинаковый в плагине и в приложении, различаются только:
//   store — работа с файлами: load() → { lists: [{name, text}], conflicts: [{name}], metaText },
//           write(name, text), create(name), rename(old, new), remove(name), writeMeta(text) — lists.json,
//           onChange(cb(key, text)) — файл изменён извне (key = имя списка, 'meta' или '*' — перечитать всё),
//           openList(name), openConflict(fileName) — необязательные;
//   env   — icon(el, names, fallback), notice(text), prompt(title, value) → Promise<строка|null>,
//           confirm(text) → Promise<bool>, scroller() — элемент с прокруткой;
//   state — { listName, onState(state) } — что запомнить между запусками.
// Конфликтные копии, предупреждение о которых скрыли. Живёт до перезапуска программы.
const tdHiddenConflicts = new Set();

class TodoView {
  constructor(store, env, state) {
    this.store = store;
    this.env = env;
    this.state = state || {};
    this.lists = [];
    this.tree = [];              // порядок списков и группы (см. tdReadMeta)
    this.meta = {};              // цвет и значок списков
    this.conflicts = [];
    this.openId = null;          // задача, открытая в правой панели
    this.showDone = false;       // раскрыт ли блок «Выполненные»
    this.opt = k => (this.env.opts ? this.env.opts() : {})[k]; // настройки плагина/программы
    this.popFor = null;          // список, у которого открыто окошко «значок и цвет»
    this.written = new Map();    // что записали сами: имя списка или 'meta' → текст
    this.pending = new Map();    // отложенные сохранения: список → таймер
    this.rows = new Map();       // id задачи → строка в списке (для обновления без перерисовки)
    this.targets = new Map();    // элемент боковой панели → куда на него можно бросить
    store.onChange((key, text) => this.external(key, text));
  }

  // Открыть задачу (нажатие на уведомление)
  focus(listName, id) {
    this.remember({ listName });
    this.openId = id;
    const l = this.byName(listName), t = l && l.tasks.find(x => x.id === id);
    if (t && t.done) this.showDone = true;
    if (this.el && this.lists.length) this.draw();
  }

  remember(patch) {
    Object.assign(this.state, patch);
    if (this.state.onState) this.state.onState(this.state);
  }

  async mount(el) {
    this.el = el;
    if (!this.onDoc) {
      // Клик мимо окошка «значок и цвет» закрывает его
      this.onDoc = e => {
        if (!this.el.isConnected) return document.removeEventListener('mousedown', this.onDoc);
        if (this.popFor && !e.target.closest('.ohd-td-pop, .ohd-td-pop-btn')) {
          this.popFor = null;
          const p = this.el.querySelector('.ohd-td-pop');
          if (p) p.remove();
        }
      };
      document.addEventListener('mousedown', this.onDoc);
    }
    await this.reload();
  }

  async reload() {
    await this.flush();
    const d = await this.store.load();
    this.lists = d.lists.map(l => Object.assign(tdParse(l.text), { name: l.name }));
    Object.assign(this, tdReadMeta(d.metaText, this.lists.map(l => l.name)));
    this.conflicts = d.conflicts || [];
    this.draw();
  }

  byName(name) { return this.lists.find(l => l.name === name); }
  groups() { return this.tree.filter(it => typeof it === 'object'); }
  // Где лежит список: массив (верхний уровень или группа) и позиция в нём
  locate(name) {
    for (let i = 0; i < this.tree.length; i++) {
      const it = this.tree[i];
      if (it === name) return { arr: this.tree, i };
      if (typeof it === 'object' && it.lists.includes(name)) return { arr: it.lists, i: it.lists.indexOf(name) };
    }
    return null;
  }
  groupOf(name) { return this.groups().find(g => g.lists.includes(name)) || null; }
  // Списки в порядке боковой панели
  ordered() {
    const names = [];
    for (const it of this.tree) typeof it === 'string' ? names.push(it) : names.push(...it.lists);
    return names.map(n => this.byName(n)).filter(Boolean);
  }

  look(name) { return this.meta[name] || {}; }
  colorOf(name) { const c = TD_COLORS.find(x => x[0] === (this.look(name).color || '')); return c ? c[2] : ''; }
  paint(el, name) { if (this.look(name).color) el.style.setProperty('--td-color', this.colorOf(name)); }
  listIcon(span, name) {
    const em = this.look(name).icon;
    if (em) { span.addClass('is-emoji'); span.textContent = em; }
    else this.icon(span, ['list'], '☰');
  }

  // Файл изменила другая программа (плагин, приложение, Syncthing)
  external(key, text) {
    if (!this.el || !this.el.isConnected || this.pending.size) return; // идёт набор текста — не затираем
    if (key !== '*' && this.written.get(key) === text) return;         // это наше же сохранение
    this.reload();
  }

  // ----- Сохранение. Текст (название, шаги, заметка) пишется с задержкой, остальное — сразу -----
  async save(list) {
    clearTimeout(this.pending.get(list));
    this.pending.delete(list);
    const text = tdSerialize(list);
    this.written.set(list.name, text);
    try { await this.store.write(list.name, text); }
    catch (e) { this.env.notice('Не удалось сохранить список: ' + e.message); }
  }
  saveSoon(list) {
    clearTimeout(this.pending.get(list));
    this.pending.set(list, setTimeout(() => this.save(list), 500));
  }
  flush() { return Promise.all([...this.pending.keys()].map(l => this.save(l))); }
  // lists.json: порядок, группы, цвета и значки
  async saveMeta() {
    const meta = {};
    for (const l of this.lists) {
      const m = this.look(l.name);
      if (m.color || m.icon) meta[l.name] = { color: m.color || '', icon: m.icon || '' };
    }
    const text = JSON.stringify({ version: 1, items: this.tree, meta }, null, 2) + '\n';
    this.written.set('meta', text);
    try { await this.store.writeMeta(text); }
    catch (e) { this.env.notice('Не удалось сохранить порядок списков: ' + e.message); }
  }
  // Изменение, после которого всё перерисовывается и файл сразу сохраняется
  async change(list, fn, focus) {
    fn();
    this.focusKey = focus || null;
    this.draw();
    await this.save(list);
  }

  current() { return this.byName(this.state.listName) || this.ordered()[0] || null; }

  icon(el, names, fallback) { return this.env.icon(el, names, fallback); }
  btn(parent, names, fallback, title, onClick, cls) {
    const b = this.icon(parent.createDiv({ cls: 'ohd-icon-btn' + (cls ? ' ' + cls : '') }), names, fallback);
    b.title = title;
    b.addEventListener('click', e => { e.stopPropagation(); onClick(e); });
    return b;
  }

  draw() {
    const el = this.el;
    if (!el) return;
    const sc = this.env.scroller && this.env.scroller(), top = sc ? sc.scrollTop : 0;
    el.empty();
    this.rows.clear();
    this.targets.clear();
    const list = this.current();
    if (list && list.name !== this.state.listName) this.remember({ listName: list.name });
    const task = list && list.tasks.find(t => t.id === this.openId);
    if (!task) this.openId = null;

    const grid = el.createDiv({ cls: 'ohd-td' + (task ? ' has-detail' : '') });
    this.drawSide(grid, list);
    this.drawMain(grid.createDiv({ cls: 'ohd-panel ohd-td-main' }), list);
    if (task) this.drawDetail(grid.createDiv({ cls: 'ohd-panel ohd-td-detail' }), list, task);

    if (sc) sc.scrollTop = top;
    if (this.focusKey) {
      const f = el.querySelector(`[data-focus="${this.focusKey}"]`);
      if (f) f.focus();
      this.focusKey = null;
    }
  }

  // ----- Слева: списки и группы. Перетаскиванием меняется порядок и состав групп -----
  drawSide(grid, list) {
    const side = grid.createDiv({ cls: 'ohd-td-side' });
    const ul = side.createEl('ul', { cls: 'ohd-td-lists' });
    for (const it of this.tree) {
      if (typeof it === 'string') this.sideList(ul, it, list, null);
      else this.sideGroup(ul, it, list);
    }
    // Полоска под списками: сюда бросают, чтобы вынести список из группы в конец
    const end = side.createDiv({ cls: 'ohd-td-drop-end' });
    this.dropTarget(end, { kind: 'end' });

    const button = (names, fb, text, onClick, cls) => {
      const b = side.createEl('button', { cls: 'ohd-td-side-btn' + (cls ? ' ' + cls : '') });
      this.icon(b.createSpan(), names, fb);
      b.createSpan({ text });
      b.addEventListener('click', onClick);
      return b;
    };
    button(['plus'], '+', 'Новый список', () => this.newList());
    button(['folder-plus'], '+', 'Новая группа', () => this.newGroup(), 'is-muted');
    button(['download'], '⇩', 'Импорт из CSV', () => this.importCsv(), 'is-muted').title =
      'Выгрузка Microsoft To Do: один CSV-файл = один список. Задачи, которые уже есть, повторно не добавляются.';
  }

  sideList(ul, name, current, group) {
    const l = this.byName(name);
    if (!l) return;
    const li = ul.createEl('li', { cls: 'ohd-td-list' + (l === current ? ' is-active' : '') });
    this.paint(li, name);
    this.listIcon(li.createSpan({ cls: 'ohd-td-list-icon' }), name);
    li.createSpan({ cls: 'ohd-td-list-name', text: name });
    const n = l.tasks.filter(t => !t.done).length;
    if (n) li.createSpan({ cls: 'ohd-td-list-count', text: String(n) });
    this.icon(li.createSpan({ cls: 'ohd-td-grip' }), ['grip-vertical'], '⋮').title = 'Перетащите, чтобы поменять порядок или переложить в группу';
    li.addEventListener('click', () => { this.openId = null; this.popFor = null; this.remember({ listName: name }); this.draw(); });
    // Правый клик — значок и цвет
    li.addEventListener('contextmenu', e => { e.preventDefault(); this.openId = null; this.popFor = name; this.remember({ listName: name }); this.draw(); });
    this.dragSource(li, { kind: 'list', name });
    this.dropTarget(li, { kind: 'list', name });
  }

  sideGroup(ul, g, current) {
    const li = ul.createEl('li', { cls: 'ohd-td-group' + (g.open ? ' is-open' : '') });
    const head = li.createDiv({ cls: 'ohd-td-group-head' });
    this.icon(head.createSpan({ cls: 'ohd-td-group-chevron' }), [g.open ? 'chevron-down' : 'chevron-right'], g.open ? '▾' : '▸');
    this.icon(head.createSpan({ cls: 'ohd-td-list-icon' }), ['folder'], '📁');
    head.createSpan({ cls: 'ohd-td-list-name', text: g.group });
    const n = g.lists.reduce((a, name) => a + (this.byName(name) || { tasks: [] }).tasks.filter(t => !t.done).length, 0);
    if (n && !g.open) head.createSpan({ cls: 'ohd-td-list-count', text: String(n) });
    const tools = head.createSpan({ cls: 'ohd-td-group-tools' });
    this.btn(tools, ['pencil'], '✎', 'Переименовать группу', () => this.renameGroup(g));
    this.btn(tools, ['trash-2'], '🗑', 'Удалить группу (списки останутся)', () => this.deleteGroup(g));
    this.icon(head.createSpan({ cls: 'ohd-td-grip' }), ['grip-vertical'], '⋮').title = 'Перетащите, чтобы поменять порядок';
    head.addEventListener('click', () => { g.open = !g.open; this.draw(); this.saveMeta(); });
    this.dragSource(head, { kind: 'group', group: g });
    this.dropTarget(head, { kind: 'group', group: g });
    if (!g.open) return;
    const sub = li.createEl('ul', { cls: 'ohd-td-group-lists' });
    g.lists.forEach(name => this.sideList(sub, name, current, g));
    if (!g.lists.length) sub.createDiv({ cls: 'ohd-td-group-empty', text: 'Перетащите сюда списки' });
  }

  // ----- Перетаскивание -----
  // Сделано на событиях мыши, а не на встроенном drag & drop браузера: в Obsidian тот занят
  // перетаскиванием файлов и вкладок. Двигается только запись в lists.json — файлы остаются на месте.
  dragSource(el, src) {
    el.addEventListener('pointerdown', e => {
      if (e.button !== 0 || e.target.closest('.ohd-icon-btn, input')) return;     // кнопки и галочки в строке
      if (e.pointerType !== 'mouse' && !e.target.closest('.ohd-td-grip')) return; // пальцем — только за ручку
      this.dragStart(e, el, src);
    });
  }
  dropTarget(el, target) { el.dataset.drop = '1'; this.targets.set(el, target); }

  dragStart(e, el, src) {
    const x0 = e.clientX, y0 = e.clientY;
    let ghost = null, target = null, zone = null;
    const move = ev => {
      if (!ghost) {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 5) return; // пока это клик, а не перетаскивание
        this.drag = src;
        ghost = document.body.createDiv({ cls: 'ohd-td-ghost' });
        ghost.textContent = src.kind === 'task' ? '○  ' + src.t.title
          : (src.kind === 'list' ? (this.look(src.name).icon || '☰') : '📁') + '  ' + (src.name || src.group.group);
        el.addClass('is-dragging');
        this.el.addClass('is-drag');
        document.body.addClass('ohd-td-grabbing');
      }
      ev.preventDefault();
      ghost.style.transform = `translate(${ev.clientX + 14}px, ${ev.clientY + 10}px)`;
      this.clearDrop();
      const node = document.elementFromPoint(ev.clientX, ev.clientY);
      const hit = node && node.closest('[data-drop]');
      target = hit && this.el.contains(hit) ? this.targets.get(hit) : null;
      // задачу — только на задачу того же блока; список и группу — только в боковую панель
      if (target && (src.kind === 'task') !== (target.kind === 'task')) target = null;
      if (target && src.kind === 'task' && target.t.done !== src.t.done) target = null;
      if (target) { zone = this.dropZone(ev, hit, target); hit.addClass('drop-' + zone); }
    };
    const stop = cancel => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('keydown', esc, true);
      if (!ghost) return;
      ghost.remove();
      el.removeClass('is-dragging');
      this.el.removeClass('is-drag');
      document.body.removeClass('ohd-td-grabbing');
      this.clearDrop();
      this.drag = null;
      // клик после отпускания не должен открыть список или свернуть группу
      const eat = c => { c.stopPropagation(); c.preventDefault(); };
      window.addEventListener('click', eat, true);
      setTimeout(() => window.removeEventListener('click', eat, true), 0);
      if (!cancel && target) this.moveItem(src, target, zone);
    };
    const up = () => stop(false);
    const esc = ev => { if (ev.key === 'Escape') { ev.stopPropagation(); stop(true); } }; // Esc — отменить
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('keydown', esc, true);
  }
  // Куда бросают: выше, ниже или внутрь группы (средняя часть её заголовка)
  dropZone(e, el, target) {
    const r = el.getBoundingClientRect(), y = (e.clientY - r.top) / r.height;
    if (target.kind === 'end') return 'end';
    if (target.kind === 'group' && this.drag.kind === 'list') return y < .25 ? 'before' : y > .75 ? 'after' : 'into';
    return y < .5 ? 'before' : 'after';
  }
  clearDrop() {
    this.el.querySelectorAll('.drop-before, .drop-after, .drop-into, .drop-end')
      .forEach(x => x.classList.remove('drop-before', 'drop-after', 'drop-into', 'drop-end'));
  }
  moveItem(src, target, zone) {
    this.drag = null;
    if (src.kind === 'task') return this.moveTask(src, target, zone);
    const value = src.kind === 'list' ? src.name : src.group;
    if ((target.kind === 'list' && target.name === value) || (target.kind === 'group' && target.group === value)) return this.draw();
    // убрать с прежнего места
    if (src.kind === 'list') { const p = this.locate(src.name); p.arr.splice(p.i, 1); }
    else this.tree.splice(this.tree.indexOf(src.group), 1);
    // поставить на новое
    if (target.kind === 'end') this.tree.push(value);
    else if (target.kind === 'group') {
      if (zone === 'into') { target.group.lists.push(value); target.group.open = true; }
      else this.tree.splice(this.tree.indexOf(target.group) + (zone === 'after' ? 1 : 0), 0, value);
    } else {
      let p = this.locate(target.name);
      // группу нельзя вложить в группу — ставим рядом с той группой
      if (src.kind === 'group' && p.arr !== this.tree) p = { arr: this.tree, i: this.tree.indexOf(this.groupOf(target.name)) };
      p.arr.splice(p.i + (zone === 'after' ? 1 : 0), 0, value);
    }
    this.draw();
    this.saveMeta();
  }

  // ----- Списки -----
  async newList() {
    const name = tdSafeName(await this.env.prompt('Новый список', ''));
    if (!name) return;
    if (this.lists.some(l => l.name.toLowerCase() === name.toLowerCase())) return this.env.notice(`Список «${name}» уже есть`);
    try { await this.store.create(name); }
    catch (e) { return this.env.notice('Не удалось создать список: ' + e.message); }
    this.lists.push({ name, head: [], tasks: [], tail: [] });
    this.tree.push(name);
    this.written.set(name, '');
    this.openId = null;
    this.remember({ listName: name });
    this.focusKey = 'add';
    this.draw();
    await this.saveMeta();
  }

  async renameList(list) {
    const name = tdSafeName(await this.env.prompt('Переименовать список', list.name));
    if (!name || name === list.name) return;
    if (this.lists.some(l => l !== list && l.name.toLowerCase() === name.toLowerCase())) return this.env.notice(`Список «${name}» уже есть`);
    await this.flush();
    try { await this.store.rename(list.name, name); }
    catch (e) { return this.env.notice('Не удалось переименовать: ' + e.message); }
    const p = this.locate(list.name);
    if (p) p.arr[p.i] = name;
    if (this.meta[list.name]) { this.meta[name] = this.meta[list.name]; delete this.meta[list.name]; }
    this.written.set(name, this.written.get(list.name));
    list.name = name;
    this.remember({ listName: name });
    this.draw();
    await this.saveMeta();
  }

  async deleteList(list) {
    const n = list.tasks.length;
    if (!(await this.env.confirm(`Удалить список «${list.name}» (${n} ${tdPlural(n, 'задача', 'задачи', 'задач')})? Файл будет перемещён в корзину.`))) return;
    await this.flush();
    try { await this.store.remove(list.name); }
    catch (e) { return this.env.notice('Не удалось удалить: ' + e.message); }
    const p = this.locate(list.name);
    if (p) p.arr.splice(p.i, 1);
    delete this.meta[list.name];
    this.lists.splice(this.lists.indexOf(list), 1);
    this.openId = null;
    this.remember({ listName: null });
    this.draw();
    await this.saveMeta();
  }

  // ----- Группы -----
  async newGroup() {
    const name = String(await this.env.prompt('Новая группа', '') || '').replace(/\s+/g, ' ').trim();
    if (!name) return;
    if (this.groups().some(g => g.group.toLowerCase() === name.toLowerCase())) return this.env.notice(`Группа «${name}» уже есть`);
    this.tree.push({ group: name, open: true, lists: [] });
    this.draw();
    await this.saveMeta();
  }

  async renameGroup(g) {
    const name = String(await this.env.prompt('Переименовать группу', g.group) || '').replace(/\s+/g, ' ').trim();
    if (!name || name === g.group) return;
    if (this.groups().some(x => x !== g && x.group.toLowerCase() === name.toLowerCase())) return this.env.notice(`Группа «${name}» уже есть`);
    g.group = name;
    this.draw();
    await this.saveMeta();
  }

  // Группа удаляется, её списки остаются на её месте
  async deleteGroup(g) {
    if (g.lists.length && !(await this.env.confirm(`Удалить группу «${g.group}»? Списки из неё (${g.lists.length}) останутся.`))) return;
    this.tree.splice(this.tree.indexOf(g), 1, ...g.lists);
    this.draw();
    await this.saveMeta();
  }

  // ----- Значок и цвет списка -----
  drawPop(anchor, list) {
    const pop = anchor.createDiv({ cls: 'ohd-td-pop' });
    const m = this.look(list.name);
    pop.createDiv({ cls: 'ohd-td-pop-title', text: 'Значок' });
    const icons = pop.createDiv({ cls: 'ohd-td-pop-icons' });
    for (const em of [''].concat(TD_EMOJI)) {
      const b = icons.createDiv({ cls: 'ohd-td-pop-icon' + ((m.icon || '') === em ? ' is-on' : '') });
      if (em) b.textContent = em; else { this.icon(b, ['list'], '☰'); b.title = 'Без значка'; }
      b.addEventListener('click', () => this.setLook(list, { icon: em }));
    }
    pop.createDiv({ cls: 'ohd-td-pop-title', text: 'Цвет' });
    const colors = pop.createDiv({ cls: 'ohd-td-pop-colors' });
    for (const [key, title, value] of TD_COLORS) {
      const c = colors.createDiv({ cls: 'ohd-td-pop-color' + ((m.color || '') === key ? ' is-on' : '') });
      c.style.background = value;
      c.title = title;
      c.addEventListener('click', () => this.setLook(list, { color: key }));
    }
  }
  setLook(list, patch) {
    const m = Object.assign({}, this.look(list.name), patch);
    if (m.color || m.icon) this.meta[list.name] = m; else delete this.meta[list.name];
    this.draw();
    this.saveMeta();
  }

  // ----- В центре: задачи списка -----
  drawMain(main, list) {
    if (this.conflicts.some(c => !tdHiddenConflicts.has(c.name))) {
      const w = main.createDiv({ cls: 'ohd-td-warn' });
      w.createDiv({ text: 'Syncthing создал конфликтные копии: список меняли на двух устройствах до синхронизации. Откройте копию, перенесите нужные задачи в основной список и удалите копию.' });
      for (const c of this.conflicts) {
        const a = w.createDiv({ cls: 'ohd-source-link', text: c.name });
        if (this.store.openConflict) a.addEventListener('click', () => this.store.openConflict(c.name));
      }
      const hide = w.createEl('button', { cls: 'ohd-td-warn-close', text: '×', attr: { 'aria-label': 'Скрыть до перезапуска' } });
      hide.addEventListener('click', () => {
        for (const c of this.conflicts) tdHiddenConflicts.add(c.name);
        w.remove();
      });
    }
    if (!list) {
      main.createDiv({ cls: 'ohd-hint', text: 'Списков пока нет. Создайте новый список или импортируйте CSV из Microsoft To Do.' });
      return;
    }

    const open = list.tasks.filter(t => !t.done);
    // Избранные невыполненные — сверху (только на экране, порядок в файле не меняется). Выполненные сортируются как обычно
    if (this.opt('starTop')) open.sort((a, b) => b.important - a.important);
    const done = list.tasks.filter(t => t.done); // порядок как в файле: задачи можно перетаскивать
    this.tint(main, list);

    const h = main.createDiv({ cls: 'ohd-panel-header' });
    const title = h.createDiv({ cls: 'ohd-panel-title' });
    if (this.look(list.name).icon) title.createSpan({ cls: 'ohd-td-title-emoji', text: this.look(list.name).icon });
    title.createEl('h2', { text: list.name });
    title.createDiv({ cls: 'ohd-pill', text: String(open.length) });
    const tools = h.createDiv({ cls: 'ohd-cal-nav ohd-td-tools' });
    this.btn(tools, ['palette'], '🎨', 'Значок и цвет списка', () => {
      this.popFor = this.popFor === list.name ? null : list.name;
      this.draw();
    }, 'ohd-td-pop-btn');
    if (this.popFor === list.name) this.drawPop(tools, list);
    if (this.store.openList) this.btn(tools, ['file-text'], '📄', 'Открыть файл списка', () => this.store.openList(list.name));
    this.btn(tools, ['pencil'], '✎', 'Переименовать список', () => this.renameList(list));
    this.btn(tools, ['trash-2'], '🗑', 'Удалить список', () => this.deleteList(list));

    const add = main.createEl('input', { type: 'text', cls: 'ohd-td-add', placeholder: '+ Добавить задачу (Enter)' });
    add.dataset.focus = 'add';
    add.addEventListener('keydown', e => {
      const v = add.value.trim();
      if (e.key !== 'Enter' || !v) return;
      this.change(list, () => list.tasks.unshift(
        { id: tdNewId(), title: v, done: false, important: false, repeat: '', repeatDay: 0, due: '', dueTime: '', remind: '', created: tdToday(), doneDate: '', doneTime: '', steps: [], note: '' }), 'add');
    });

    if (open.length) {
      const ul = main.createEl('ul', { cls: 'ohd-task-list' });
      open.forEach(t => this.taskRow(ul, list, t));
    } else {
      main.createDiv({ cls: 'ohd-hint', text: done.length ? 'Все задачи выполнены!' : 'В списке пока нет задач.' });
    }

    if (done.length) {
      const dh = main.createDiv({ cls: 'ohd-td-done-head' });
      this.icon(dh.createSpan(), [this.showDone ? 'chevron-down' : 'chevron-right'], this.showDone ? '▾' : '▸');
      dh.createSpan({ text: `Выполненные · ${done.length}` });
      dh.addEventListener('click', () => { this.showDone = !this.showDone; this.draw(); });
      if (this.showDone) {
        const ul = main.createEl('ul', { cls: 'ohd-task-list' });
        done.forEach(t => this.taskRow(ul, list, t));
      }
    }
  }

  // Строка задачи, которую можно перетащить на место другой задачи того же блока (активные или выполненные)
  taskRow(ul, list, t) {
    const li = ul.createEl('li');
    this.fillRow(li, list, t);
    this.dragSource(li, { kind: 'task', list, t });
    this.dropTarget(li, { kind: 'task', t });
  }
  moveTask(src, target, zone) {
    const a = src.list.tasks;
    if (target.t === src.t) return this.draw();
    this.change(src.list, () => {
      a.splice(a.indexOf(src.t), 1);
      a.splice(a.indexOf(target.t) + (zone === 'after' ? 1 : 0), 0, src.t);
    });
  }

  // Цвет списка становится акцентом его задач (галочки, счётчик, заголовок)
  tint(el, list) {
    if (!this.look(list.name).color) return;
    el.style.setProperty('--td-color', this.colorOf(list.name));
    el.style.setProperty('--interactive-accent', this.colorOf(list.name));
    el.style.setProperty('--text-accent', this.colorOf(list.name));
    el.addClass('is-tinted');
  }

  chip(parent, names, text, cls) {
    const c = parent.createDiv({ cls: 'ohd-sub-count' + (cls ? ' ' + cls : '') });
    this.icon(c.createSpan(), names, '');
    c.createSpan({ text });
  }

  // Выполненная повторяющаяся задача порождает следующую — с новым сроком и снятыми галочками шагов.
  // Повтор переходит к новой задаче, поэтому снятие галочки со старой не создаст ещё одну копию.
  setDone(list, t, done, date) {
    if (done && !t.done && t.repeat) {
      const { due, remind } = tdNextRepeat(t);
      const next = {
        id: tdNewId(), title: t.title, done: false, important: t.important,
        repeat: t.repeat, repeatDay: t.repeatDay || tdAnchor(t),
        due, dueTime: t.dueTime, remind, created: tdToday(), doneDate: '', doneTime: '',
        steps: t.steps.map(s => ({ text: s.text, done: false })), note: t.note
      };
      list.tasks.splice(list.tasks.indexOf(t), 0, next);
      t.repeat = '';
      t.repeatDay = 0;
      this.env.notice(`Следующая задача «${t.title}» — ` + (due ? tdShowDate(due) : 'напоминание ' + tdShowRemind(remind)));
    }
    // Только что выполненная задача встаёт первой среди выполненных
    if (done && !t.done) {
      const a = list.tasks;
      a.splice(a.indexOf(t), 1);
      const i = a.findIndex(x => x.done);
      a.splice(i < 0 ? a.length : i, 0, t);
    }
    t.done = done;
    t.doneDate = done ? (date || tdToday()) : '';
    t.doneTime = done && !date ? tdNowStr().slice(11) : (done ? t.doneTime : '');
    if (done && this.openId === t.id) this.showDone = true; // открытая задача остаётся на виду
  }

  // Строка задачи. Заполняется заново при правке в правой панели, без перерисовки всего окна.
  fillRow(li, list, t) {
    li.empty();
    li.className = 'ohd-task-row ohd-td-row' + (this.openId === t.id ? ' is-selected' : '');
    this.rows.set(t.id, li);
    const row = li.createDiv({ cls: 'ohd-task-label' });
    const cb = row.createEl('input', { type: 'checkbox', cls: 'ohd-check' });
    cb.checked = t.done;
    cb.addEventListener('change', () => this.change(list, () => this.setDone(list, t, cb.checked)));

    const main = row.createDiv({ cls: 'ohd-task-main' });
    main.createDiv({ cls: 'ohd-task-text' + (t.done ? ' ohd-strike' : ''), text: t.title });
    const meta = main.createDiv({ cls: 'ohd-task-meta' });
    if (t.steps.length) {
      const d = t.steps.filter(s => s.done).length;
      this.chip(meta, ['list-checks'], `${d}/${t.steps.length}`, d === t.steps.length ? 'is-done' : '');
    }
    if (t.due) {
      const late = t.due < tdToday() || (t.due === tdToday() && t.dueTime && t.dueTime <= tdNowStr().slice(11));
      this.chip(meta, ['calendar'], 'Срок: ' + tdShowDT(t.due, t.dueTime), !t.done && late ? 'is-overdue' : '');
    }
    if (t.remind) this.chip(meta, ['bell'], tdShowRemind(t.remind), !t.done && t.remind <= tdNowStr() ? 'is-overdue' : '');
    if (t.repeat) this.chip(meta, ['repeat'], TD_REPEAT.find(r => r[0] === t.repeat)[1]);
    if (t.done && t.doneDate) this.chip(meta, ['circle-check'], 'Выполнено: ' + tdShowDT(t.doneDate, t.doneTime));
    if (t.note) this.chip(meta, ['sticky-note'], 'Заметка');
    if (!meta.childElementCount) meta.remove();
    // Панель справа открывается кликом по любому месту строки, кроме галочки и звёздочки
    row.addEventListener('click', () => { this.openId = this.openId === t.id ? null : t.id; this.draw(); });
    cb.addEventListener('click', e => e.stopPropagation());

    this.btn(row, ['star'], t.important ? '★' : '☆', t.important ? 'Убрать из важных' : 'Отметить как важное',
      () => this.change(list, () => { t.important = !t.important; }), 'ohd-td-star' + (t.important ? ' is-on' : ''));
  }
  refreshRow(list, t) { const li = this.rows.get(t.id); if (li) this.fillRow(li, list, t); }

  // ----- Справа: открытая задача, как в Microsoft To Do -----
  drawDetail(p, list, t) {
    const quiet = () => { this.refreshRow(list, t); this.saveSoon(list); }; // правка без перерисовки окна

    const top = p.createDiv({ cls: 'ohd-td-d-top' });
    this.tint(p, list);
    const cb = top.createEl('input', { type: 'checkbox', cls: 'ohd-check' });
    cb.checked = t.done;
    cb.addEventListener('change', () => this.change(list, () => this.setDone(list, t, cb.checked)));
    const title = top.createEl('textarea', { cls: 'ohd-td-d-title' + (t.done ? ' ohd-strike' : '') });
    title.rows = 1;
    title.value = t.title;
    const fit = () => { title.style.height = 'auto'; title.style.height = title.scrollHeight + 'px'; };
    setTimeout(fit);
    title.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); title.blur(); } });
    title.addEventListener('input', () => {
      fit();
      const v = title.value.replace(/\s+/g, ' ').trim();
      if (v) { t.title = v; quiet(); }
    });
    this.btn(top, ['star'], t.important ? '★' : '☆', t.important ? 'Убрать из важных' : 'Отметить как важное',
      () => this.change(list, () => { t.important = !t.important; }), 'ohd-td-star' + (t.important ? ' is-on' : ''));
    this.btn(top, ['x'], '×', 'Закрыть', () => { this.openId = null; this.draw(); });

    // Шаги. Текст переносится на следующие строки (textarea растёт по высоте)
    const grow = x => { x.style.height = 'auto'; x.style.height = x.scrollHeight + 'px'; };
    const stepRow = (done, text) => {
      const r = p.createDiv({ cls: 'ohd-td-d-step' });
      const c = r.createEl('input', { type: 'checkbox', cls: 'ohd-check is-small' });
      c.checked = done;
      const inp = r.createEl('textarea', { cls: 'ohd-td-d-steptext' + (done ? ' ohd-strike' : '') });
      inp.rows = 1;
      inp.value = text;
      setTimeout(() => grow(inp));
      inp.addEventListener('input', () => grow(inp));
      return { r, c, inp };
    };
    for (const s of t.steps) {
      const { r, c, inp } = stepRow(s.done, s.text);
      c.addEventListener('change', () => { s.done = c.checked; inp.toggleClass('ohd-strike', s.done); quiet(); });
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } });
      inp.addEventListener('input', () => { if (inp.value.trim()) { s.text = inp.value.replace(/\s+/g, ' ').trim(); quiet(); } });
      this.btn(r, ['x'], '×', 'Удалить шаг', () => this.change(list, () => t.steps.splice(t.steps.indexOf(s), 1)));
    }
    // После Enter сразу появляется новая пустая строка шага с галочкой — пишем следующий шаг в ней
    const addStep = v => this.change(list, () => { t.steps.push({ text: v, done: false }); this.stepDraft = t.id; }, 'step');
    if (this.stepDraft === t.id) {
      const { r, c, inp } = stepRow(false, '');
      c.disabled = true;
      inp.dataset.focus = 'step';
      inp.placeholder = 'Следующий шаг';
      inp.addEventListener('keydown', e => {
        if (e.key === 'Escape') { inp.value = ''; inp.blur(); return; }
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const v = inp.value.replace(/\s+/g, ' ').trim();
        inp.dataset.saved = '1'; // строку пересоздаст перерисовка — blur ниже уже не нужен
        if (v) addStep(v); else inp.blur();
      });
      // Ушли из строки: непустой текст сохраняется шагом, пустая строка исчезает
      inp.addEventListener('blur', () => {
        if (inp.dataset.saved || this.stepDraft !== t.id) { if (!inp.value.trim()) this.stepDraft = null; return; }
        this.stepDraft = null;
        const v = inp.value.replace(/\s+/g, ' ').trim();
        if (v) { t.steps.push({ text: v, done: false }); quiet(); c.disabled = false; inp.placeholder = ''; }
        else r.remove();
      });
    }
    const ns = p.createEl('input', { type: 'text', cls: 'ohd-td-d-newstep', placeholder: '+ Добавить шаг' });
    ns.addEventListener('keydown', e => {
      const v = ns.value.trim();
      if (e.key !== 'Enter') return;
      e.preventDefault(); // иначе этот же Enter попадёт в новую строку шага
      if (v) addStep(v);
    });

    p.createDiv({ cls: 'ohd-td-d-sep' });

    // Даты: строка с иконкой, подписью и полем. Поле сохраняет сразу, но окно не перерисовывает,
    // иначе при наборе даты с клавиатуры поле пересоздавалось бы после каждой цифры.
    // Год вводится по цифрам (0002 → 0020 → 0202 → 2026): пока дата не похожа на настоящую, ничего не сохраняем
    const okDate = v => /^\d{4}-\d\d-\d\d$/.test(v) && v >= '1900-01-01' && v <= '2100-12-31';
    const field = (names, label, value, set, hint, cls) => {
      const f = p.createEl('label', { cls: 'ohd-td-field' + (cls ? ' ' + cls : '') + (value ? ' has-value' : '') });
      if (hint) f.title = hint;
      this.icon(f.createSpan({ cls: 'ohd-td-field-icon' }), names, '•');
      f.createSpan({ cls: 'ohd-td-field-label', text: label });
      const d = f.createEl('input', { type: 'date', value });
      d.min = '1900-01-01'; d.max = '2100-12-31';
      const res = { f, d };
      const clear = this.btn(f, ['x'], '×', 'Очистить', e => { e.preventDefault(); d.value = ''; d.dispatchEvent(new Event('change')); }, 'ohd-td-clear');
      clear.toggleClass('is-hidden', !value);
      d.addEventListener('blur', () => { if (d.value && !okDate(d.value)) d.value = value; });
      d.addEventListener('change', () => {
        if (d.value && !okDate(d.value)) return;
        if (set(d.value)) return; // задача перерисована целиком
        f.toggleClass('has-value', !!d.value);
        clear.toggleClass('is-hidden', !d.value);
        if (res.onDate) res.onDate(d.value);
        quiet();
      });
      return res;
    };
    // Время к дате: «—» = без времени. Строка видна, только когда дата задана
    const step = this.opt('exactMinutes') ? 1 : 5;
    const timeRow = (fld, time, set) => {
      const w = p.createDiv({ cls: 'ohd-td-remind-time' });
      w.createSpan({ cls: 'ohd-td-field-label', text: 'Время' });
      const [h0, m0] = time ? time.split(':') : ['', '00'];
      const hs = w.createEl('select', { cls: 'dropdown' });
      hs.createEl('option', { text: '—', value: '' });
      for (let i = 0; i < 24; i++) hs.createEl('option', { text: tdPad(i), value: tdPad(i) });
      hs.value = h0;
      w.createSpan({ text: ':' });
      const ms = w.createEl('select', { cls: 'dropdown' });
      const mins = [];
      for (let i = 0; i < 60; i += step) mins.push(tdPad(i));
      if (!mins.includes(m0)) mins.push(m0), mins.sort();
      for (const v of mins) ms.createEl('option', { text: v, value: v });
      ms.value = m0;
      ms.disabled = !h0;
      const upd = () => { ms.disabled = !hs.value; set(hs.value ? hs.value + ':' + ms.value : ''); quiet(); };
      hs.addEventListener('change', upd);
      ms.addEventListener('change', upd);
      w.toggleClass('is-hidden', !fld.d.value);
      fld.onDate = v => { w.toggleClass('is-hidden', !v); if (!v) { hs.value = ''; ms.disabled = true; } };
      fld.f.after(w);
    };
    const doneF = field(['circle-check'], 'Выполнено', t.doneDate, v => {
      if (v && !t.done && t.repeat) return this.change(list, () => this.setDone(list, t, true, v)); // появится следующая
      t.doneDate = v;
      if (!v) t.doneTime = '';
      t.done = !!v;
      cb.checked = t.done;
      title.toggleClass('ohd-strike', t.done);
      if (v) this.showDone = true;
    }, 'Если забыли отметить задачу вовремя — поставьте настоящий день выполнения. Пустое поле — задача не выполнена.', 'is-done-field');
    timeRow(doneF, t.doneTime, v => { t.doneTime = v; });
    const dueF = field(['calendar'], 'Срок', t.due, v => { t.due = v; if (!v) t.dueTime = ''; t.repeatDay = tdAnchor(t); });
    timeRow(dueF, t.dueTime, v => { t.dueTime = v; });

    // Напоминание: своя дата и время, не зависит от срока. Время — списками (без прокрутки поля)
    const rm = p.createEl('div', { cls: 'ohd-td-remind' });
    const rTop = rm.createEl('div', { cls: 'ohd-td-field' + (t.remind ? ' has-value' : '') });
    rTop.title = 'В это время придёт уведомление. Не зависит от срока; у повторяющейся задачи переносится вместе с ней';
    this.icon(rTop.createSpan({ cls: 'ohd-td-field-icon' }), ['bell'], '⏰');
    rTop.createSpan({ cls: 'ohd-td-field-label', text: 'Напомнить' });
    const rd = rTop.createEl('input', { type: 'date', value: t.remind.slice(0, 10) });
    rd.min = '1900-01-01'; rd.max = '2100-12-31';
    const rWrap = rm.createDiv({ cls: 'ohd-td-remind-time' });
    rWrap.createSpan({ cls: 'ohd-td-field-label', text: 'Время' });
    const [rh0, rm0] = (t.remind.slice(11) || '09:00').split(':');
    const sel = (from, to, stepN, val) => {
      const x = rWrap.createEl('select', { cls: 'dropdown' });
      const vals = [];
      for (let i = from; i < to; i += stepN) vals.push(tdPad(i));
      if (!vals.includes(val)) vals.push(val), vals.sort();
      for (const v of vals) x.createEl('option', { text: v, value: v });
      x.value = val;
      return x;
    };
    const rhSel = sel(0, 24, 1, rh0);
    rWrap.createSpan({ text: ':' });
    const rmSel = sel(0, 60, this.opt('exactMinutes') ? 1 : 5, rm0);
    const rClear = this.btn(rTop, ['x'], '×', 'Убрать напоминание', e => { e.preventDefault(); rd.value = ''; upd(); }, 'ohd-td-clear');
    rClear.toggleClass('is-hidden', !t.remind);
    const upd = () => this.change(list, () => {
      t.remind = rd.value ? `${rd.value} ${rhSel.value}:${rmSel.value}` : '';
      t.repeatDay = tdAnchor(t);
    });
    rd.addEventListener('change', () => { if (rd.value && !okDate(rd.value)) return; if (rd.value || t.remind) upd(); });
    rd.addEventListener('blur', () => { if (rd.value && !okDate(rd.value)) rd.value = t.remind.slice(0, 10); });
    rhSel.addEventListener('change', () => { if (okDate(rd.value)) upd(); });
    rmSel.addEventListener('change', () => { if (okDate(rd.value)) upd(); });
    field(['clock'], 'Создано', t.created, v => { t.created = v; });

    // Повтор: при выполнении задачи появится следующая с новым сроком
    const rp = p.createEl('label', { cls: 'ohd-td-field' + (t.repeat ? ' has-value' : '') });
    rp.title = 'Когда задача будет выполнена, появится такая же со следующим сроком';
    this.icon(rp.createSpan({ cls: 'ohd-td-field-icon' }), ['repeat'], '🔁');
    rp.createSpan({ cls: 'ohd-td-field-label', text: 'Повтор' });
    const rs = rp.createEl('select', { cls: 'dropdown ohd-td-repeat' });
    for (const [k, text] of TD_REPEAT) rs.createEl('option', { text, value: k });
    rs.value = t.repeat;
    rs.addEventListener('change', () => this.change(list, () => {
      t.repeat = rs.value;
      // Повтор считается от срока или от напоминания; если нет ни того, ни другого — срок сегодня
      if (t.repeat && !t.due && !t.remind) t.due = tdToday();
      t.repeatDay = tdAnchor(t);
    }));

    p.createDiv({ cls: 'ohd-td-d-sep' });

    const note = p.createEl('textarea', { cls: 'ohd-td-d-note', placeholder: 'Добавить заметку' });
    note.value = t.note;
    note.addEventListener('input', () => { t.note = note.value.trim(); quiet(); });

    const foot = p.createDiv({ cls: 'ohd-td-d-foot' });
    if (this.lists.length > 1) {
      const sel = foot.createEl('select', { cls: 'dropdown' });
      sel.createEl('option', { text: 'Переместить в…', value: '' });
      for (const l of this.ordered()) if (l !== list) sel.createEl('option', { text: (this.look(l.name).icon ? this.look(l.name).icon + ' ' : '') + l.name, value: l.name });
      sel.addEventListener('change', async () => {
        const to = this.lists.find(l => l.name === sel.value);
        if (!to) return;
        list.tasks.splice(list.tasks.indexOf(t), 1);
        to.tasks.unshift(t);
        this.openId = null;
        this.draw();
        await this.save(list);
        await this.save(to);
        this.env.notice(`Задача перенесена в «${to.name}»`);
      });
    } else foot.createDiv({ cls: 'ohd-td-grow' });
    this.btn(foot, ['trash-2'], '🗑', 'Удалить задачу', async () => {
      if (await this.env.confirm(`Удалить задачу «${t.title}»?`))
        this.change(list, () => { list.tasks.splice(list.tasks.indexOf(t), 1); this.openId = null; });
    }, 'ohd-td-danger');
  }

  importCsv() {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.csv,text/csv';
    inp.multiple = true;
    inp.addEventListener('change', async () => {
      await this.flush();
      const msgs = [];
      for (const f of Array.from(inp.files)) {
        try {
          const rows = parseCsv(await f.text());
          if (!rows.length || !('title' in rows[0]) || !('status' in rows[0])) { msgs.push(`${f.name}: не похоже на выгрузку Microsoft To Do`); continue; }
          const name = tdSafeName(f.name.replace(/\.csv$/i, ''));
          let list = this.lists.find(l => l.name.toLowerCase() === name.toLowerCase());
          if (!list) {
            await this.store.create(name);
            list = { name, head: [], tasks: [], tail: [] };
            this.lists.push(list);
            this.tree.push(name);
          }
          const have = new Set(list.tasks.map(t => t.id));
          const fresh = rows.map(tdFromMs).filter(t => !have.has(t.id));
          list.tasks = fresh.concat(list.tasks);
          await this.save(list);
          msgs.push(`${list.name}: добавлено ${fresh.length}` + (rows.length > fresh.length ? `, уже были ${rows.length - fresh.length}` : ''));
          this.remember({ listName: list.name });
        } catch (e) {
          msgs.push(`${f.name}: ошибка — ${e.message}`);
        }
      }
      this.env.notice('Импорт CSV\n' + msgs.join('\n'));
      await this.saveMeta();
      this.draw();
    });
    inp.click();
  }
}
// ===== TODO-CORE END =====

// ===== TODO-OBSIDIAN START =====
// Часть «Моих списков», которая работает с Obsidian: окна ввода, файлы хранилища, уведомления, настройки.
// Общая для этого плагина и отдельного плагина To Do Lists (публичная версия собирается из этого блока и TODO-CORE).
// Наследник обязан иметь: settings, saveSoon(), openLists() — открыть окно «Мои списки», tdRefresh() — перерисовать его.
// Окна ввода названия и подтверждения. Возвращают Promise: строка/null и true/false.
class PromptModal extends Modal {
  constructor(app, title, value, done) { super(app); this.title = title; this.value = value; this.done = done; }
  onOpen() {
    this.modalEl.addClass('ohd-picker');
    this.contentEl.createEl('h2', { text: this.title });
    const inp = this.contentEl.createEl('input', { type: 'text', cls: 'ohd-search', value: this.value });
    const ok = () => { if (inp.value.trim()) { this.result = inp.value.trim(); this.close(); } };
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') ok(); });
    const bar = this.contentEl.createDiv({ cls: 'ohd-td-buttons' });
    bar.createEl('button', { text: 'Отмена' }).addEventListener('click', () => this.close());
    bar.createEl('button', { text: 'Сохранить', cls: 'mod-cta' }).addEventListener('click', ok);
    inp.focus(); inp.select();
  }
  onClose() { this.contentEl.empty(); this.done(this.result || null); }
}

class ConfirmModal extends Modal {
  constructor(app, text, done) { super(app); this.text = text; this.done = done; }
  onOpen() {
    this.modalEl.addClass('ohd-picker');
    this.contentEl.createEl('p', { text: this.text });
    const bar = this.contentEl.createDiv({ cls: 'ohd-td-buttons' });
    bar.createEl('button', { text: 'Отмена' }).addEventListener('click', () => this.close());
    bar.createEl('button', { text: 'Удалить', cls: 'mod-warning' }).addEventListener('click', () => { this.result = true; this.close(); });
  }
  onClose() { this.contentEl.empty(); this.done(!!this.result); }
}

const TD_DEFAULTS = {
  todoFolder: 'ToDo',    // один .md файл = один список
  todoList: null,        // последний открытый список
  tdNotify: true,        // уведомлять о задачах на сегодня
  tdNotifyTime: '09:00', // не раньше этого времени
  ribbonTodo: true,      // кнопка списков на боковой панели Obsidian
  tdNotified: '',        // день, когда уже уведомили
  tdFired: {},           // показанные напоминания: id|время → дата
  tdHideFolder: true,    // скрыть папку списков в проводнике Obsidian
  ribbonToday: true,     // кнопка «Задачи на сегодня» на боковой панели
  tdExactMinutes: false, // время уведомлений с точностью до минуты (иначе шаг 5 минут)
  tdToastAuto: true,     // уведомления скрываются сами
  tdToastSec: 5,         // через столько секунд
  tdStarTop: false,      // избранные невыполненные задачи — вверху списка
};

class TodoPlugin extends Plugin {
  // События хранилища и проверка сроков. Вызывать в onload().
  tdInit() {
    this.tdListener = null; // открытое окно «Мои списки» ждёт изменений файлов
    this.registerEvent(this.app.vault.on('modify', f => this.tdChanged(f)));
    this.registerEvent(this.app.vault.on('delete', f => this.tdChanged(f, true)));
    this.registerEvent(this.app.vault.on('rename', (f, old) => {
      this.tdChanged(f, true);
      if (old && old.startsWith(this.todoFolder() + '/')) this.tdChanged({ parent: { path: this.todoFolder() } }, true);
    }));
    this.addCommand({ id: 'show-due-today', name: 'Показать задачи на сегодня', callback: () => this.tdCheckDue(true) });
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(this.app.vault.on('create', f => this.tdChanged(f, true)));
      // Уведомление раз в день и напоминания: при запуске (когда хранилище уже прочитано), затем каждые 20 секунд
      this.tdTimer = window.setTimeout(() => this.tdTick(), 4000);
      this.registerInterval(window.setInterval(() => this.tdTick(), 20000));
    });
    this.tdRibbon('Today', 'calendar-check', 'Показать задачи на сегодня', () => this.tdCheckDue(true));
    this.tdHideStyle = document.head.createEl('style');
    this.register(() => this.tdHideStyle.remove());
    this.tdApplyHide();
  }

  // Скрыть папку списков в проводнике Obsidian (только отображение, в поиске и ссылках она остаётся)
  tdApplyHide() {
    if (!this.tdHideStyle) return;
    const p = JSON.stringify(this.todoFolder());
    this.tdHideStyle.textContent = this.settings.tdHideFolder
      ? `.nav-folder:has(> .nav-folder-title[data-path=${p}]){display:none}` : '';
  }

  async tdLists() {
    const lists = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (!f.parent || f.parent.path !== this.todoFolder() || /\.sync-conflict-/i.test(f.basename)) continue;
      lists.push(Object.assign(tdParse(await this.app.vault.cachedRead(f)), { name: f.basename }));
    }
    return lists;
  }

  async tdTick() {
    if (this.tdBusy) return;
    this.tdBusy = true;
    try {
      await this.tdCheckReminders();
      await this.tdCheckDue();
    } finally { this.tdBusy = false; }
  }

  // Свои напоминания задач (⏰): каждое — отдельное уведомление, независимо от срока
  async tdCheckReminders() {
    const s = this.settings;
    const items = tdDueReminders(await this.tdLists(), s.tdFired || {});
    if (!items.length) return;
    s.tdFired = tdMarkFired(s.tdFired || {}, items);
    this.saveSoon();
    for (const r of items) this.tdToast(box => {
      box.createDiv({ cls: 'ohd-td-notice-title', text: '⏰ Напоминание' });
      box.createDiv({ cls: 'ohd-td-notice-task', text: r.title });
      const meta = [r.list, tdShowRemind(r.remind)];
      if (r.due) meta.push('срок ' + tdShowDate(r.due));
      box.createDiv({ cls: 'ohd-td-notice-list', text: meta.join(' · ') });
    }, () => this.tdFocus(r.list, r.id));
  }

  // Уведомление в правом верхнем углу ГЛАВНОГО окна Obsidian (не всплывающего и не окна настроек).
  // Само исчезает через заданное в настройках время (или нажмите — закроется сразу)
  tdToast(build, onClick) {
    let box = document.body.querySelector(':scope > .ohd-td-toasts');
    if (!box) {
      box = document.body.createDiv({ cls: 'ohd-td-toasts' });
      this.register(() => box.remove());
    }
    while (box.children.length >= 4) box.firstElementChild.remove(); // не копить уведомления
    const el = box.createDiv({ cls: 'ohd-td-toast' });
    const inner = el.createDiv({ cls: 'ohd-td-notice' });
    build(inner);
    const x = el.createDiv({ cls: 'ohd-td-toast-x', text: '×' });
    x.title = 'Закрыть';
    x.addEventListener('click', e => { e.stopPropagation(); el.remove(); });
    el.addEventListener('click', () => { el.remove(); if (onClick) onClick(); });
    const s = this.settings;
    if (s.tdToastAuto !== false) window.setTimeout(() => el.remove(), Math.max(1, Number(s.tdToastSec) || 5) * 1000);
  }

  // Открыть списки на нужной задаче
  tdFocus(listName, id) {
    this.settings.todoList = listName;
    this.tdFocusId = { listName, id };
    this.openLists();
    if (this.tdView0 && this.tdView0.el) this.tdView0.focus(listName, id);
  }

  todoFolder() { return normalizePath(this.settings.todoFolder || 'ToDo').replace(/^\/|\/$/g, ''); }

  tdView(modal) {
    const env = {
      icon,
      notice: t => new Notice(t, 8000),
      prompt: (title, value) => new Promise(res => new PromptModal(this.app, title, value, res).open()),
      confirm: text => new Promise(res => new ConfirmModal(this.app, text, res).open()),
      scroller: () => modal.contentEl,
      opts: () => ({ starTop: this.settings.tdStarTop, exactMinutes: this.settings.tdExactMinutes })
    };
    const state = { listName: this.settings.todoList, onState: s => { this.settings.todoList = s.listName; this.saveSoon(); } };
    const view = this.tdView0 = new TodoView(this.tdStore(modal), env, state);
    if (this.tdFocusId) { view.openId = this.tdFocusId.id; this.tdFocusId = null; }
    return view;
  }

  tdStore(modal) {
    const vault = this.app.vault, dir = () => this.todoFolder();
    const path = name => `${dir()}/${name}.md`;
    const ensureDir = async () => { if (!vault.getAbstractFileByPath(dir())) await vault.createFolder(dir()); };
    const open = async p => {
      const f = vault.getAbstractFileByPath(p);
      if (!f) return;
      modal.close();
      await this.app.workspace.getLeaf(false).openFile(f);
    };
    return {
      async load() {
        const lists = [], conflicts = [];
        for (const f of vault.getMarkdownFiles()) {
          if (!f.parent || f.parent.path !== dir()) continue;
          if (/\.sync-conflict-/i.test(f.basename)) conflicts.push({ name: f.name });
          else lists.push({ name: f.basename, text: await vault.read(f) });
        }
        // lists.json — порядок, группы, цвета и значки; order.json — из первой версии
        let metaText = '';
        for (const n of ['lists.json', 'order.json']) {
          const p = `${dir()}/${n}`;
          if (await vault.adapter.exists(p)) { metaText = await vault.adapter.read(p); break; }
        }
        return { lists, conflicts, metaText };
      },
      async write(name, text) {
        const f = vault.getAbstractFileByPath(path(name));
        if (f) await vault.modify(f, text);
        else { await ensureDir(); await vault.create(path(name), text); }
      },
      async create(name) {
        if (vault.getAbstractFileByPath(path(name))) throw new Error(`список «${name}» уже есть`);
        await ensureDir();
        await vault.create(path(name), '');
      },
      rename: (from, to) => this.app.fileManager.renameFile(vault.getAbstractFileByPath(path(from)), path(to)),
      async remove(name) {
        const f = vault.getAbstractFileByPath(path(name));
        // корзина по настройкам Obsidian (системная или .trash)
        if (this.app.fileManager.trashFile) await this.app.fileManager.trashFile(f);
        else await vault.trash(f, false);
      },
      async writeMeta(text) { await ensureDir(); await vault.adapter.write(`${dir()}/lists.json`, text); },
      openList: name => open(path(name)),
      openConflict: name => open(`${dir()}/${name}`),
      onChange: cb => { this.tdListener = cb; }
    };
  }

  // Файл в папке To Do изменился — сообщаем открытой вкладке (она сама отличит свои сохранения)
  async tdChanged(f, any) {
    if (!this.tdListener || !f || !f.parent || f.parent.path !== this.todoFolder()) return;
    if (any) return this.tdListener('*');
    if (f.extension === 'md') this.tdListener(f.basename, await this.app.vault.read(f));
    else if (f.name === 'lists.json') this.tdListener('meta', await this.app.vault.read(f));
  }

  // Ежедневное уведомление: задачи со сроком на сегодня и число просроченных.
  // Показывается один раз в день, не раньше заданного времени; force — показать сейчас (команда, кнопка).
  async tdCheckDue(force) {
    const s = this.settings, today = tdToday();
    if (!force) {
      if (!s.tdNotify || s.tdNotified === today) return;
      const now = new Date(), [h, m] = String(s.tdNotifyTime || '').split(':').map(Number);
      if (now.getHours() * 60 + now.getMinutes() < (h || 0) * 60 + (m || 0)) return;
    }
    const lists = await this.tdLists();
    if (!force) { s.tdNotified = today; this.saveSoon(); }
    const d = tdDueDigest(lists);
    if (!d.today.length && !d.overdue.length) {
      if (force) this.tdToast(box => box.createDiv({ cls: 'ohd-td-notice-title', text: 'Задач со сроком на сегодня нет' }));
      return;
    }
    this.tdToast(box => {
      box.createDiv({ cls: 'ohd-td-notice-title', text: d.today.length
        ? `Сегодня ${d.today.length} ${tdPlural(d.today.length, 'задача', 'задачи', 'задач')}`
        : 'На сегодня задач нет' });
      const rows = (items, n) => {
        for (const t of items.slice(0, n)) {
          const r = box.createDiv({ cls: 'ohd-td-notice-row' });
          r.createSpan({ text: t.title });
          r.createSpan({ cls: 'ohd-td-notice-list', text: t.list });
        }
        if (items.length > n) box.createDiv({ cls: 'ohd-td-notice-more', text: `и ещё ${items.length - n}` });
      };
      const sep = () => box.createDiv({ cls: 'ohd-td-notice-sep' });
      if (d.today.length) { sep(); rows(d.today, 5); }
      if (d.overdue.length) {
        sep();
        box.createDiv({ cls: 'ohd-td-notice-late', text: `Просрочено: ${d.overdue.length}` });
        rows(d.overdue, 3);
      }
      sep();
      box.createDiv({ cls: 'ohd-td-notice-more', text: 'Нажмите, чтобы открыть списки' });
    }, () => this.openLists());
  }

  // Кнопка на боковой панели Obsidian. Её можно скрыть тумблером: ключ ribbon<Key> в настройках
  tdRibbon(key, iconId, title, cb) {
    (this.ribbons = this.ribbons || {})[key] = this.addRibbonIcon(iconId, title, cb);
    this.tdApplyRibbon();
  }
  tdApplyRibbon() {
    for (const [key, el] of Object.entries(this.ribbons || {}))
      el.style.display = this.settings['ribbon' + key] === false ? 'none' : '';
  }

  // Настройки «Моих списков» — в окне настроек плагина
  tdSettings(el) {
    const save = () => this.saveData(this.settings);
    new Setting(el).setName('Папка «Моих списков»')
      .setDesc('Путь относительно корня хранилища. Каждый .md файл в этой папке — отдельный список. Эту же папку выбирают в приложении To Do.')
      .addText(t => t.setValue(this.settings.todoFolder).onChange(async v => {
        this.settings.todoFolder = normalizePath(v.trim()).replace(/\/$/, '');
        this.tdApplyHide();
        this.tdRefresh();
        await save();
      }));
    new Setting(el).setName('Скрыть папку в проводнике')
      .setDesc('Папка списков не показывается в боковом меню файлов. В поиске и ссылках она остаётся.')
      .addToggle(t => t.setValue(this.settings.tdHideFolder).onChange(async v => {
        this.settings.tdHideFolder = v;
        this.tdApplyHide();
        await save();
      }));
    new Setting(el).setName('Уведомления о задачах на сегодня')
      .setDesc('Раз в день в правом верхнем углу главного окна: задачи со сроком на сегодня и число просроченных. Задачи со своим напоминанием на сегодня сюда не входят — о них придёт отдельное уведомление в заданное время. Нажатие открывает списки.')
      .addToggle(t => t.setValue(this.settings.tdNotify).onChange(async v => { this.settings.tdNotify = v; await save(); }));
    // Время — два выпадающих списка: поле <input type="time"> в Obsidian прокручивается слишком быстро
    const [h0, m0] = String(this.settings.tdNotifyTime || '09:00').split(':');
    let hh = h0.padStart(2, '0'), mm = (m0 || '00').padStart(2, '0');
    const saveTime = async () => {
      this.settings.tdNotifyTime = hh + ':' + mm;
      this.settings.tdNotified = ''; // новое время действует уже сегодня
      await save();
    };
    const pad = n => String(n).padStart(2, '0');
    let fillMins = () => {};
    new Setting(el).setName('Время уведомления')
      .setDesc('Не раньше этого времени. Если Obsidian открыт позже — уведомление появится при запуске.')
      .addDropdown(d => {
        for (let i = 0; i < 24; i++) d.addOption(pad(i), pad(i) + ' ч');
        d.setValue(hh).onChange(v => { hh = v; saveTime(); });
      })
      .addDropdown(d => {
        // Список минут перестраивается при смене «Точности до минуты»
        fillMins = () => {
          d.selectEl.empty();
          const mins = [];
          for (let i = 0; i < 60; i += this.settings.tdExactMinutes ? 1 : 5) mins.push(pad(i));
          if (!mins.includes(mm)) mins.push(mm), mins.sort(); // время, заданное раньше другим способом
          for (const m of mins) d.addOption(m, m + ' мин');
          d.setValue(mm);
        };
        fillMins();
        d.onChange(v => { mm = v; saveTime(); });
      });
    new Setting(el).setName('Точность до минуты')
      .setDesc('Минуты в напоминаниях задач и во времени уведомления выбираются любые, а не через 5.')
      .addToggle(t => t.setValue(!!this.settings.tdExactMinutes).onChange(async v => {
        this.settings.tdExactMinutes = v;
        await save();
        this.tdRefresh();
        fillMins();
      }));
    let secSetting;
    new Setting(el).setName('Скрывать уведомления автоматически')
      .setDesc('Если выключить — уведомление остаётся на экране, пока его не закроют (одновременно видно не больше 4).')
      .addToggle(t => t.setValue(this.settings.tdToastAuto !== false).onChange(async v => {
        this.settings.tdToastAuto = v;
        secSetting.settingEl.toggle(v);
        await save();
      }));
    secSetting = new Setting(el).setName('Время показа уведомления, секунд')
      .addDropdown(d => {
        for (const n of [3, 5, 7, 10, 15, 20, 30, 60]) d.addOption(String(n), String(n));
        d.setValue(String(this.settings.tdToastSec || 5)).onChange(async v => { this.settings.tdToastSec = Number(v); await save(); });
      });
    secSetting.settingEl.toggle(this.settings.tdToastAuto !== false);
    new Setting(el).setName('Избранные задачи вверху списка')
      .setDesc('Невыполненные задачи со звёздочкой показываются первыми. После выполнения задача уходит в «Выполненные» как обычно. Порядок в файле не меняется.')
      .addToggle(t => t.setValue(!!this.settings.tdStarTop).onChange(async v => {
        this.settings.tdStarTop = v;
        await save();
        this.tdRefresh();
      }));
    for (const [key, name] of [['Todo', 'Кнопка списков на боковой панели'], ['Today', 'Кнопка «Задачи на сегодня» на боковой панели']])
      new Setting(el).setName(name)
        .setDesc('Показывать значок на левой панели Obsidian.')
        .addToggle(t => t.setValue(this.settings['ribbon' + key] !== false).onChange(async v => {
          this.settings['ribbon' + key] = v;
          this.tdApplyRibbon();
          await save();
        }));
  }
}
// ===== TODO-OBSIDIAN END =====

// ===== Окно «Мои списки» =====
class ListsModal extends Modal {
  constructor(app, plugin) { super(app); this.plugin = plugin; }
  onOpen() {
    this.modalEl.addClass('ohd-modal');
    this.modalEl.addClass('ohd-todo-modal');
    this.render();
  }
  onClose() {
    if (this.view) this.view.flush(); // дописать набранный текст
    this.plugin.tdListener = null;
    this.contentEl.empty();
    this.plugin.modal = null;
  }
  async render() {
    const root = this.contentEl;
    root.empty();
    root.addClass('ohd-root');
    const top = root.createDiv({ cls: 'ohd-top' });
    const brand = top.createDiv({ cls: 'ohd-todo-brand' });
    brand.createEl('h1', { text: 'Мои списки' });
    brand.createDiv({ cls: 'ohd-subtitle', text: 'Свои списки, как в Microsoft To Do' });
    const refresh = top.createDiv({ cls: 'ohd-heat-right' }).createEl('button', { cls: 'ohd-refresh' });
    icon(refresh.createSpan(), 'refresh-cw', '↻');
    refresh.createSpan({ text: 'Обновить' });
    refresh.addEventListener('click', () => this.render());
    if (!this.view) this.view = this.plugin.tdView(this);
    await this.view.mount(root.createDiv());
  }
}

class TodoListsSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    this.containerEl.empty();
    this.plugin.tdSettings(this.containerEl);
  }
}

module.exports = class TodoLists extends TodoPlugin {
  async onload() {
    this.settings = Object.assign({}, TD_DEFAULTS, await this.loadData());
    this.modal = null;
    addIcon(TODO_ICON_ID, TODO_ICON_SVG);
    this.tdRibbon('Todo', TODO_ICON_ID, 'Открыть мои списки', () => this.openLists());
    this.addCommand({ id: 'open-my-lists', name: 'Открыть мои списки', callback: () => this.openLists() });
    this.tdInit();
    this.addSettingTab(new TodoListsSettings(this.app, this));
  }
  onunload() {
    window.clearTimeout(this.tdTimer);
    window.clearTimeout(this.saveTimer);
    if (this.modal) this.modal.close();
    this.saveData(this.settings);
  }
  openLists() {
    if (this.modal) { this.modal.render(); return; }
    this.modal = new ListsModal(this.app, this);
    this.modal.open();
  }
  tdRefresh() { if (this.modal) this.modal.render(); }
  saveSoon() {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => this.saveData(this.settings), 2000);
  }
};

