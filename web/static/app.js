'use strict';

// Search prefixes. Navigation happens in the browser; the server only supplies suggestions.
const ENGINES = {
  g:  { name: 'Google',     url: 'https://www.google.com/search?q=' },
  y:  { name: 'Яндекс',     url: 'https://yandex.ru/search/?text=' },
  d:  { name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=' },
  gh: { name: 'GitHub',     url: 'https://github.com/search?type=repositories&q=' },
  yt: { name: 'YouTube',    url: 'https://www.youtube.com/results?search_query=' },
  w:  { name: 'Википедия',  url: 'https://ru.wikipedia.org/w/index.php?search=' },
};

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

const state = { settings: { searchEngine: 'g', city: '' } };

// ---------- last-known data ----------
// Every new tab is this page, so it must open whole, not fill itself in block
// by block and push the rest down. Each widget's last answer is kept and drawn
// before any request; the fresh one replaces it only if it differs. The note is
// left out on purpose: an old copy in the textarea could be saved over a newer
// text. Logging out, or the session running out, forgets it all.
const LAST = 'startpage.last.';
const LAST_NAMES = ['meta', 'settings', 'weather', 'rates', 'markets', 'calendar', 'bookmarks', 'tasks', 'services'];
const drawn = {}; // widget → JSON of what it shows now

function recall(name) {
  try { return JSON.parse(localStorage.getItem(LAST + name)); } catch { return null; }
}

function remember(name, data) {
  try { localStorage.setItem(LAST + name, JSON.stringify(data)); } catch { /* not kept: the next tab loads as usual */ }
}

function forgetAll() {
  LAST_NAMES.forEach((name) => {
    delete drawn[name];
    try { localStorage.removeItem(LAST + name); } catch { /* nothing kept */ }
  });
}

// show draws a widget unless that exact data is on screen already: polls
// mostly bring the same answer, and redrawing it would reset the hover, an
// open tooltip and the favicons. A fresh answer is also kept for the next tab.
function show(name, data, render, { keep = true } = {}) {
  const key = JSON.stringify(data);
  if (drawn[name] === key) return;
  drawn[name] = key;
  if (keep) {
    try { localStorage.setItem(LAST + name, key); } catch { /* not kept */ }
  }
  render(data);
}

// After an error message replaced a widget, its next answer must be drawn.
const undrawn = (name) => { delete drawn[name]; };

// ---------- API ----------
class AuthError extends Error {}

// request only talks to the server; everything but the login goes through api().
async function request(path, { method = 'GET', body, signal, keepalive = false } = {}) {
  // keepalive lets a save started as the tab goes away outlive the page.
  const init = { method, signal, keepalive, credentials: 'same-origin', headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (data && data.error) msg = data.error;
    } catch { /* body was not JSON */ }
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

// Goes up at every logout and login this page sees. What was asked in one
// session may be answered, or fail, in the next, and then belongs to nobody:
// api() turns it into an AuthError. Otherwise private data would be drawn and
// kept after a logout, and a late 401 would throw out whoever has just logged in.
let session = 0;

async function api(path, options) {
  const asked = session;
  let data;
  try {
    data = await request(path, options);
  } catch (e) {
    if (session === asked) {
      if (e.status !== 401) throw e;
      showLogin();
    }
    throw new AuthError('unauthorized');
  }
  if (session !== asked) throw new AuthError('the session has changed');
  return data;
}

const ignorable = (e) => e instanceof AuthError || e.name === 'AbortError';

// ---------- undo ----------
// A delete waits a few seconds behind a «Вернуть» toast, so a finger that
// slipped onto a × costs nothing. One waits at a time: the next delete sends
// the one before on its way, and so does leaving the tab (keepalive, so it
// outlives the page). The wait pauses while the toast is pointed at or focused.
const UNDO_MS = 5000;
let undoing = null; // { commit(keepalive), undo() → element to focus, left, started, timer }
const undoHolds = new Set();

function armUndo(u) {
  u.started = Date.now();
  u.timer = setTimeout(() => { if (undoing === u) settleUndo(); }, u.left);
}

function closeToast() {
  const t = $('toast');
  if (t.contains(document.activeElement)) document.activeElement.blur();
  delete t.dataset.open;
  undoHolds.clear();
}

// takeUndo ends the wait, whatever comes of it, and returns what was waiting.
function takeUndo() {
  const u = undoing;
  if (!u) return null;
  undoing = null;
  clearTimeout(u.timer);
  closeToast();
  return u;
}

const committing = new Set(); // deletes on their way to the server

function settleUndo(keepalive = false) {
  const sent = takeUndo()?.commit(keepalive);
  if (!sent) return; // nothing waited, or it needed no request
  committing.add(sent);
  sent.finally(() => committing.delete(sent));
}

// Without a session nothing can be deleted any more. The items are back on
// their lists after the next login.
function dropUndo() {
  takeUndo();
  Object.values(removing).forEach((ids) => ids.clear());
}

function offerUndo(text, commit, undo) {
  settleUndo();
  undoing = { commit, undo, left: UNDO_MS };
  $('toast').dataset.open = '';
  $('toast-text').textContent = text;
  armUndo(undoing);
}

const takeBack = () => takeUndo()?.undo()?.focus();

function holdUndo(why, on) {
  if (on) undoHolds.add(why); else undoHolds.delete(why);
  const u = undoing;
  if (!u) return;
  if (undoHolds.size && !u.paused) {
    clearTimeout(u.timer);
    u.left = Math.max(1000, u.left - (Date.now() - u.started));
    u.paused = true;
  } else if (!undoHolds.size && u.paused) {
    u.paused = false;
    armUndo(u);
  }
}

$('toast-undo').addEventListener('click', takeBack);
// A real move onto it, not the toast popping up under a cursor left where the
// × was: that would pause it until the mouse happened to move again.
let undoPointer = null; // where the pointer was when the toast opened
document.addEventListener('pointerdown', (e) => { undoPointer = [e.clientX, e.clientY]; }, true);
$('toast').addEventListener('pointermove', (e) => {
  if (undoHolds.has('pointer')) return;
  if (!undoPointer || Math.hypot(e.clientX - undoPointer[0], e.clientY - undoPointer[1]) > 4) holdUndo('pointer', true);
});
$('toast').addEventListener('pointerleave', () => { undoPointer = [-1e4, -1e4]; holdUndo('pointer', false); });
$('toast').addEventListener('focusin', () => holdUndo('focus', true));
$('toast').addEventListener('focusout', () => holdUndo('focus', false));
const typingIn = (node) => node.matches('input:not([type="checkbox"]), textarea, select');
// ⌘Z / Ctrl+Z, outside a text field (which has its own undo).
document.addEventListener('keydown', (e) => {
  if (!undoing || e.key.toLowerCase() !== 'z' || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
  if (typingIn(e.target)) return;
  e.preventDefault();
  takeBack();
});
addEventListener('pagehide', () => settleUndo(true));
document.addEventListener('visibilitychange', () => { if (document.hidden) settleUndo(true); });

// Where the focus goes when the item holding it is taken off the list: the
// same control on the next item, else the previous one, else the fallback.
// Called before the list is redrawn; the function it returns, after.
function focusAfterRemoval(li, selector, fallback) {
  if (!li.contains(document.activeElement)) return () => {};
  const ul = li.parentNode;
  const near = [li.nextElementSibling, li.previousElementSibling].find((n) => n && n.dataset.id);
  return () => ((near && ul.querySelector(`[data-id="${near.dataset.id}"] ${selector}`)) || fallback).focus();
}

// ---------- URLs ----------
function safeUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch { return null; }
}

function looksLikeAddress(s) {
  if (/\s/.test(s)) return null;
  if (/^https?:\/\//i.test(s)) return safeUrl(s);
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/\S*)?$/i.test(s)) return safeUrl('http://' + s);
  if (/^[\w-]+(\.[\w-]+)*\.[a-zа-я]{2,}(:\d+)?([/?#]\S*)?$/i.test(s)) return safeUrl('https://' + s);
  return null;
}

function parsePrefix(s) {
  const m = s.match(/^(\S+)\s+(.*)$/);
  if (m && ENGINES[m[1].toLowerCase()]) return { prefix: m[1].toLowerCase(), text: m[2].trim() };
  return { prefix: '', text: s };
}

function resolveQuery(raw) {
  const s = raw.trim();
  if (!s) return null;
  const { prefix, text } = parsePrefix(s);
  if (prefix && text) {
    const e = ENGINES[prefix];
    return { url: e.url + encodeURIComponent(text), label: e.name };
  }
  const addr = looksLikeAddress(s);
  if (addr) return { url: addr, label: 'Открыть' };
  const e = ENGINES[state.settings.searchEngine] || ENGINES.g;
  return { url: e.url + encodeURIComponent(s), label: e.name };
}

// ---------- timers ----------
let timers = [];
const every = (fn, ms) => timers.push(setInterval(fn, ms));
const stopTimers = () => { timers.forEach(clearInterval); timers = []; };

// ---------- login ----------
function showLogin() {
  session++;
  stopTimers();
  dropUndo();
  clearArt(); // the painting comes from a private route; the login screen stays plain
  forgetAll(); // nor does the next person at this browser get the last page
  closeStream();
  $('app').hidden = true;
  $('login').hidden = false;
  $('keys').close(); // an open dialog would keep the login out of reach
  $('login-password').focus();
}

function showApp() {
  // restore() may have shown it already, and a second focus() would pull the
  // cursor out of whatever field the user went to in the meantime.
  if (!$('app').hidden) return;
  $('login').hidden = true;
  $('app').hidden = false;
  $('q').focus();
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('login-error');
  err.textContent = '';
  try {
    await request('/api/login', { method: 'POST', body: { password: $('login-password').value } });
    session++;
    $('login-form').reset();
    boot();
  } catch (ex) {
    err.textContent = ex.status === 401 ? 'Неверный пароль'
      : ex.status === 429 ? 'Слишком много попыток, подожди минуту'
      : 'Сервер недоступен: ' + ex.message;
  }
});

// Deletes need the session, so the logout lets them through first, but a
// stalled one mustn't keep the page open.
const LOGOUT_WAIT_MS = 3000;

async function logOut() {
  const status = $('set-status');
  status.textContent = '';
  const asked = session;
  settleUndo();
  if (committing.size) {
    await Promise.race([Promise.all(committing), new Promise((resolve) => { setTimeout(resolve, LOGOUT_WAIT_MS); })]);
    if (session !== asked) return; // ended meanwhile: a new one isn't ours to end
  }
  try {
    await api('/api/logout', { method: 'POST', body: {} });
  } catch (e) {
    if (ignorable(e)) return;
    // Only the server can clear the cookie, and it does so even in its own 500.
    // Without its answer (none at all, or a proxy's 502) the login screen would
    // be a lie: the next reload would open the page without a password.
    if (e.status !== 500) {
      status.textContent = 'Выйти не удалось, попробуй ещё раз: ' + e.message;
      return;
    }
  }
  showLogin();
}

$('logout').addEventListener('click', async (e) => {
  const button = e.currentTarget;
  button.disabled = true;
  await logOut();
  button.disabled = false;
});

// The other tabs share the cookie and the kept copy. showLogin() removes the
// copy, which they hear about, and they close too instead of writing it anew.
// If it is there again, either this tab has just written it or someone has
// logged in since; the server knows which, and its 401 closes the page.
addEventListener('storage', (e) => {
  if (e.key !== LAST + 'settings' || e.newValue !== null || $('app').hidden) return;
  if (recall('settings')) api('/api/settings').catch(() => {});
  else showLogin();
});

// ---------- clock ----------
let tickMinute = -1;

function tick() {
  const now = new Date();
  $('time').textContent = now.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  const d = now.toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });
  $('date').textContent = d.charAt(0).toUpperCase() + d.slice(1);
  if (now.getMinutes() !== tickMinute) {
    tickMinute = now.getMinutes();
    renderToday(); // "через 25 мин" moves on
  }
}

// ---------- today ----------
// One line under the date with what matters next: the event on now, or the
// next one today, and rain when it's likely. Made of what the calendar and the
// weather have already loaded, so it costs no request of its own.
let todayCalendar = null;
let todayWeather = null;

function nextEvent(c, now) {
  if (!c || !c.configured) return '';
  const today = isoDay(now);
  let allDay = null;
  // Sorted by start, so today's all-day events come before its timed ones.
  for (const e of c.events) {
    if (e.allDay) {
      if (!allDay && e.start <= today && today < e.end) allDay = e;
      continue;
    }
    const start = new Date(e.start);
    const end = new Date(e.end);
    if (end <= now) continue;
    if (start <= now) return `Сейчас: ${e.title}, до ${hhmm(end)}`;
    if (isoDay(start) !== today) break;
    const mins = Math.max(1, Math.ceil((start - now) / 60000));
    return mins <= 60 ? `Через ${mins} мин: ${e.title}` : `В ${hhmm(start)}: ${e.title}`;
  }
  return allDay ? `Сегодня: ${allDay.title}` : '';
}

function rainToday(w) {
  const p = w && w.days && w.days[0] && w.days[0].precipitation;
  return p >= 50 ? `💧 осадки ${p}%` : '';
}

function renderToday() {
  const parts = [nextEvent(todayCalendar, new Date()), rainToday(todayWeather)].filter(Boolean);
  const line = $('today');
  line.textContent = parts.join(' · ');
  line.title = line.textContent;
  line.hidden = !parts.length;
}

// ---------- weather ----------
const fmtTemp = (t) => { const r = Math.round(t); return (r > 0 ? '+' : '') + r + '°'; };

function renderWeather(w) {
  todayWeather = w;
  renderToday();
  $('weather-city').textContent = w.location;
  $('weather-value').textContent = `${w.icon} ${fmtTemp(w.temperature)} · ${Math.round(w.windMs)} м/с`;
  $('weather').title = `${w.description}, ощущается как ${fmtTemp(w.feelsLike)}` + (w.stale ? ' · данные устарели' : '');
  renderForecast(w.days || [], w.stale);
}

async function loadWeather() {
  try {
    show('weather', await api('/api/weather'), renderWeather);
  } catch (e) {
    if (ignorable(e)) return;
    undrawn('weather');
    todayWeather = null;
    renderToday();
    $('weather-city').textContent = state.settings.city || 'Погода';
    $('weather-value').textContent = '—';
    $('weather').title = 'Погода недоступна: ' + e.message;
    renderForecast([], false, 'Прогноз недоступен');
  }
}

// Days arrive as "YYYY-MM-DD" in the city's calendar. new Date("2026-11-10")
// would be UTC midnight, i.e. the 9th west of Greenwich, so build it from parts.
function dayLabel(iso, i) {
  if (i === 0) return 'Сегодня'; // the server already dropped days over in the city
  if (i === 1) return 'Завтра';
  const [y, m, d] = iso.split('-').map(Number);
  const s = new Date(y, m - 1, d).toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric' });
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const fmtDaylight = (min) => `${Math.floor(min / 60)} ч ${min % 60} мин`;

function renderForecast(days, stale, emptyText = 'Нет данных') {
  const ol = $('forecast');
  ol.textContent = '';
  ol.classList.toggle('stale', stale);
  const today = days[0];
  const sun = $('sun');
  sun.textContent = today && today.sunrise
    ? `↑ ${today.sunrise}  ↓ ${today.sunset} · ${fmtDaylight(today.daylightMinutes)}`
    : '';
  sun.title = sun.textContent ? 'Восход, закат и долгота дня' : '';
  if (!days.length) { ol.append(el('li', 'empty', emptyText)); return; }
  days.forEach((d, i) => {
    const li = el('li');
    // Below 10% it's noise; the empty slot keeps the cards the same height.
    const p = d.precipitation;
    li.append(
      el('span', 'day', dayLabel(d.date, i)),
      el('span', 'icon-lg', d.icon),
      el('span', 'temps', `${fmtTemp(d.max)} / ${fmtTemp(d.min)}`),
      el('span', 'precip', p != null && p >= 10 ? `💧 ${p}%` : ''),
    );
    const sunLine = d.sunrise ? `\nвосход ${d.sunrise}, закат ${d.sunset}` : '';
    li.title = (d.description || '') + (p != null ? `, осадки ${p}%` : '') + sunLine + (stale ? '\nданные устарели' : '');
    ol.append(li);
  });
}

// ---------- markets ----------
const RUB = ' ₽';

function fmtPrice(q) {
  // Big prices read better without kopecks/cents; small coins need them.
  const digits = q.price >= 1000 ? 0 : q.price >= 1 ? 2 : 4;
  const s = q.price.toLocaleString('ru-RU', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (q.currency === 'RUB') return s + RUB;
  if (q.currency === 'USDT') return '$' + s;
  return s; // an index, in points
}

function fmtChange(pct) {
  const r = Math.round(pct * 100) / 100;
  if (r === 0) return { text: '0,00%', cls: '' };
  return {
    text: (r > 0 ? '+' : '−') + Math.abs(r).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '%',
    cls: r > 0 ? 'pos' : 'neg',
  };
}

function marketBoard(title, b) {
  const box = el('div', 'market' + (b.stale ? ' stale' : ''));
  const head = el('div', 'market-head');
  const src = [b.source, b.delayMinutes ? `задержка ${b.delayMinutes} мин` : ''].filter(Boolean).join(' · ');
  head.append(el('span', null, title), el('span', 'src', src));
  const ul = el('ul', 'quotes');
  if (b.error || !b.quotes.length) ul.append(el('li', 'empty', b.error ? 'Биржа недоступна' : 'Нет котировок'));
  b.quotes.forEach((q) => {
    const li = el('li');
    const who = el('span', 'who');
    who.append(el('span', 'sym', q.symbol), el('span', 'name', q.name));
    const chg = fmtChange(q.change);
    li.append(who, el('span', 'price', fmtPrice(q)), el('span', 'chg ' + chg.cls, chg.text));
    const at = q.at ? new Date(q.at).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
    li.title = [q.name, at && 'цена на ' + at, b.stale && 'данные устарели'].filter(Boolean).join('\n');
    ul.append(li);
  });
  box.append(head, ul);
  // Named by the exchange: with Binance down, Bybit stands in and may lack a
  // coin, which is no typo; a halted pair is left out too. Either way the fix
  // is in the settings.
  if (b.missing && b.missing.length) {
    const miss = el('p', 'missing', `${b.source} не котирует: ${b.missing.join(', ')}`);
    miss.title = 'Опечатка в тикере, бумагу переименовали, или она не торгуется на этой бирже. Список — в настройках.';
    box.append(miss);
  }
  return box;
}

function renderMarkets(m) {
  const root = $('markets');
  root.textContent = '';
  if (!m.available) { root.append(el('p', 'note-line', m.reason || 'Котировки недоступны')); return; }
  if (m.crypto) root.append(marketBoard('Криптовалюты', m.crypto));
  if (m.stocks) root.append(marketBoard('Акции', m.stocks));
}

async function loadMarkets() {
  const root = $('markets');
  try {
    show('markets', await api('/api/markets'), renderMarkets);
  } catch (e) {
    if (ignorable(e)) return;
    undrawn('markets');
    root.textContent = '';
    root.append(el('p', 'note-line', 'Биржи недоступны: ' + e.message));
  }
}

// ---------- markets picker ----------
// Which coins and shares the panel shows, picked from what the exchanges list.
// Every change saves at once; the other board's list is left out of the save,
// so it is kept.
const BOARDS = [
  { key: 'crypto', title: 'Криптовалюты', source: 'Binance', placeholder: 'Найти: BTC, Solana…', re: /^[A-Z0-9]{2,10}$/ },
  { key: 'shares', title: 'Акции', source: 'Мосбиржа', placeholder: 'Найти: SBER, Яндекс…', re: /^[A-Z0-9]{1,12}$/ },
];
const MAX_TICKERS = 8;
const MAX_OPTIONS = 8;
let catalog = null; // { crypto: { items, error }, shares: {…} } once loaded
let catalogLoading = null;
let catalogFailed = false; // the last try to get the lists failed outright

// Kept once both lists came; a list the server couldn't get is asked for
// again the next time the picker opens.
async function loadCatalog() {
  if (catalog && !catalog.crypto?.error && !catalog.shares?.error) return catalog;
  if (!catalogLoading) {
    catalogLoading = api('/api/markets/catalog')
      .then((c) => { catalogFailed = false; if (c.available) catalog = c; return c; })
      .catch((e) => { if (!ignorable(e)) catalogFailed = true; throw e; })
      .finally(() => { catalogLoading = null; });
  }
  return catalogLoading;
}

const nameOf = (board, symbol) => {
  const hit = catalog && catalog[board] && catalog[board].items.find((i) => i.symbol === symbol);
  return hit && hit.name !== symbol ? hit.name : '';
};

// Best matches first: the ticker itself, ticker prefix, name prefix, then
// anywhere; within a rank, the exchange's own order (most traded first). So
// "T" typed in full is T, not the busier TATN.
function matches(board, query, taken) {
  const items = (catalog && catalog[board] && catalog[board].items) || [];
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const ranked = [[], [], [], [], []];
  for (const it of items) {
    if (taken.includes(it.symbol)) continue;
    const s = it.symbol.toLowerCase();
    const n = it.name.toLowerCase();
    if (s === q) ranked[0].push(it);
    else if (s.startsWith(q)) ranked[1].push(it);
    else if (n.startsWith(q) || n.includes(' ' + q)) ranked[2].push(it);
    else if (s.includes(q)) ranked[3].push(it);
    else if (n.includes(q)) ranked[4].push(it);
  }
  return ranked.flat().slice(0, MAX_OPTIONS);
}

let pickerError = null; // { board, text } of the last failed save, until the next change
const pickerSaves = { crypto: 0, shares: 0 };

// The chip shows at once and the save follows, with this board's list only:
// the server keeps whatever a save leaves out. A board's later save carries
// its earlier changes too, so only its latest answer counts; a failed one
// puts the list back and says why.
async function saveTickers(board, list) {
  const before = state.settings[board];
  const seq = ++pickerSaves[board];
  pickerError = null;
  state.settings = { ...state.settings, [board]: list };
  renderPicker();
  try {
    const saved = await api('/api/settings', { method: 'PUT', body: { [board]: list } });
    if (seq !== pickerSaves[board]) return;
    // The other board's list stays as shown: its own saves answer for it.
    const others = BOARDS.filter((x) => x.key !== board).map((x) => [x.key, state.settings[x.key]]);
    state.settings = { ...saved, ...Object.fromEntries(others) };
    remember('settings', state.settings);
    loadMarkets();
    // Already on screen as saved: a redraw would only reset the suggestions.
    if (JSON.stringify(saved[board]) === JSON.stringify(list)) return;
  } catch (e) {
    if (ignorable(e) || seq !== pickerSaves[board]) return;
    state.settings = { ...state.settings, [board]: before };
    pickerError = { board, text: 'Не сохранилось: ' + e.message };
  }
  renderPicker();
}

function pickBoard(b) {
  // Settings kept by a page from before the lists have none: unknown, not
  // empty, so nothing is offered until the server's settings arrive.
  const known = Array.isArray(state.settings[b.key]);
  const list = known ? state.settings[b.key] : [];
  const box = el('section', 'pick');
  const head = el('h3');
  head.append(el('span', null, b.title), el('span', null, `${list.length} из ${MAX_TICKERS} · ${b.source}`));
  const note = el('p', 'pick-note');

  const picked = el('ul', 'picked');
  if (!known) picked.append(el('li', 'empty', 'Загружаю…'));
  else if (!list.length) picked.append(el('li', 'empty', b.key === 'shares' ? 'Только индекс' : 'Не показывать'));
  list.forEach((sym) => {
    const li = el('li');
    const name = nameOf(b.key, sym);
    li.title = name || sym;
    li.append(el('span', 'sym', sym));
    if (name) li.append(el('span', 'name', name));
    const rm = el('button', null, '×');
    rm.type = 'button';
    rm.setAttribute('aria-label', 'Убрать ' + sym);
    rm.dataset.board = b.key;
    rm.addEventListener('click', () => {
      const at = list.indexOf(sym);
      saveTickers(b.key, list.filter((s) => s !== sym));
      offerUndo(`${sym} убран`, () => {}, () => {
        const now = state.settings[b.key] || [];
        if (now.includes(sym) || now.length >= MAX_TICKERS) return null;
        saveTickers(b.key, [...now.slice(0, at), sym, ...now.slice(at)]);
        return null;
      });
    });
    li.append(rm);
    picked.append(li);
  });

  const search = el('div', 'pick-search');
  const input = el('input');
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('autocapitalize', 'characters');
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');
  input.setAttribute('aria-label', b.title + ': добавить');
  input.dataset.board = b.key;
  const full = list.length >= MAX_TICKERS;
  input.disabled = full || !known;
  input.placeholder = !known ? 'Загружаю…' : full ? `Уже ${MAX_TICKERS}: уберите одну, чтобы добавить` : b.placeholder;
  const options = el('ul', 'pick-options');
  options.id = 'pick-options-' + b.key;
  options.setAttribute('role', 'listbox');
  options.hidden = true;
  input.setAttribute('aria-controls', options.id);
  search.append(input, options);

  const cat = catalog && catalog[b.key];
  if (pickerError && pickerError.board === b.key) {
    note.className = 'pick-note error';
    note.textContent = pickerError.text;
  } else if (cat && cat.error) {
    note.textContent = `Список ${b.source} недоступен: тикер можно вписать вручную и нажать Enter.`;
  } else if (!catalog && catalogFailed) {
    note.textContent = 'Списки бирж не загрузились: тикер можно вписать вручную и нажать Enter.';
  }

  let shown = [];
  let active = -1;
  const close = () => { options.hidden = true; input.setAttribute('aria-expanded', 'false'); active = -1; };
  const mark = (i) => {
    active = i;
    [...options.children].forEach((li, j) => li.setAttribute('aria-selected', String(j === i)));
    if (i >= 0) options.children[i].scrollIntoView({ block: 'nearest' });
  };
  const add = (sym) => {
    if (list.includes(sym) || list.length >= MAX_TICKERS) return;
    close();
    input.value = '';
    saveTickers(b.key, [...list, sym]);
  };
  const update = () => {
    shown = matches(b.key, input.value, list);
    options.textContent = '';
    shown.forEach((it, i) => {
      const li = el('li');
      li.setAttribute('role', 'option');
      li.append(el('span', 'sym', it.symbol));
      if (it.name !== it.symbol) li.append(el('span', 'name', it.name));
      // mousedown, not click: the input keeps focus and doesn't close the list first.
      li.addEventListener('mousedown', (e) => { e.preventDefault(); add(it.symbol); });
      li.addEventListener('mousemove', () => { if (active !== i) mark(i); });
      options.append(li);
    });
    options.hidden = !shown.length;
    input.setAttribute('aria-expanded', String(!!shown.length));
    mark(shown.length ? 0 : -1);
  };
  input.addEventListener('input', update);
  input.addEventListener('blur', close);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' && shown.length) { e.preventDefault(); mark((active + 1) % shown.length); }
    else if (e.key === 'ArrowUp' && shown.length) { e.preventDefault(); mark((active - 1 + shown.length) % shown.length); }
    else if (e.key === 'Escape') { close(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      if (active >= 0 && !options.hidden) { add(shown[active].symbol); return; }
      // Not in the list (or the list didn't load): take it as typed, the
      // board will say if the exchange doesn't know it.
      const raw = input.value.trim().toUpperCase();
      if (b.re.test(raw)) add(raw);
      else if (raw) { note.className = 'pick-note error'; note.textContent = `«${input.value.trim()}» не похоже на тикер`; }
    }
  });

  box.append(head, picked, search, note);
  return { box, input };
}

function renderPicker() {
  const root = $('markets-picker');
  if (root.hidden) return;
  // Redrawn after every change and once the lists arrive: the board being
  // edited keeps the focus, in its search field with what was typed there
  // (the lists may come in mid-word), or on its last chip once it's full.
  const active = root.contains(document.activeElement) ? document.activeElement : null;
  const focused = active && active.dataset.board;
  const typed = active && active.tagName === 'INPUT' ? active.value : '';
  root.textContent = '';
  BOARDS.forEach((b) => {
    const { box, input } = pickBoard(b);
    root.append(box);
    if (focused !== b.key) return;
    if (input.disabled) {
      box.querySelector('.picked li:last-child button')?.focus();
      return;
    }
    input.focus();
    if (typed) {
      input.value = typed;
      input.dispatchEvent(new Event('input')); // its suggestions, from the lists now here
    }
  });
}

$('markets-edit').addEventListener('click', async (e) => {
  const button = e.currentTarget;
  const root = $('markets-picker');
  root.hidden = !root.hidden;
  button.setAttribute('aria-pressed', String(!root.hidden));
  button.textContent = root.hidden ? 'Изменить' : 'Готово';
  if (root.hidden) return;
  renderPicker();
  root.querySelector('input:not(:disabled)')?.focus();
  try {
    await loadCatalog();
  } catch (err) {
    if (ignorable(err)) return;
  }
  renderPicker(); // names and suggestions, now that the lists are here
});

// ---------- calendar ----------
// The browser's zone: the server cuts the days in it and puts all-day and
// floating events into it, since it runs in a different zone than its user.
const TZ = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; }
})();

const pad2 = (n) => String(n).padStart(2, '0');
const isoDay = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
// A "YYYY-MM-DD" date at local midnight; new Date(iso) would be UTC midnight.
const localDay = (iso) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d); };
const shortDay = (d) => d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });

function agendaLabel(day, from) {
  // Rounded: a day with a DST change is 23 or 25 hours long.
  const n = Math.round((localDay(day) - localDay(from)) / 864e5);
  if (n === 0) return 'Сегодня';
  if (n === 1) return 'Завтра';
  const s = localDay(day).toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' });
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function agendaItem(e, day) {
  const li = el('li');
  const what = el('span', 'what', e.title);
  const tip = [e.title];
  if (e.allDay) {
    const when = el('span', 'when');
    when.append(el('span', 'day-mark'), el('span', 'sr-only', 'весь день'));
    li.append(when);
    const last = localDay(e.end);
    last.setDate(last.getDate() - 1); // the end date is exclusive
    if (isoDay(last) > day) what.append(el('span', 'where', 'до ' + shortDay(last)));
    tip.push(isoDay(last) > e.start ? `${shortDay(localDay(e.start))} – ${shortDay(last)}` : 'весь день');
  } else {
    const start = new Date(e.start);
    const end = new Date(e.end);
    const otherDay = (d) => (isoDay(d) !== day ? shortDay(d) + ' ' : '');
    // Begun on an earlier day: what's left of it is today's.
    const begun = isoDay(start) < day;
    li.append(el('span', 'when', begun ? '…' : hhmm(start)));
    if (begun) what.append(el('span', 'where', 'до ' + otherDay(end) + hhmm(end)));
    tip.push(`${otherDay(start)}${hhmm(start)} – ${otherDay(end)}${hhmm(end)}`);
  }
  if (e.location) {
    what.append(el('span', 'where', e.location));
    tip.push(e.location);
  }
  li.append(what);
  li.title = tip.join('\n');
  return li;
}

function renderCalendar(c) {
  todayCalendar = c;
  renderToday();
  $('calendar-board').hidden = !c.configured;
  const root = $('calendar');
  root.textContent = '';
  root.classList.toggle('stale', !!c.stale);
  if (!c.configured) return;
  // Events come sorted, so the days do too. One still running is today's.
  const days = new Map();
  c.events.forEach((e) => {
    let day = e.allDay ? e.start : isoDay(new Date(e.start));
    if (day < c.from) day = c.from;
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(e);
  });
  days.forEach((events, day) => {
    const card = el('section', 'agenda-day');
    const ul = el('ul');
    events.forEach((e) => ul.append(agendaItem(e, day)));
    card.append(el('h3', null, agendaLabel(day, c.from)), ul);
    root.append(card);
  });
  const notes = [];
  if (!c.events.length) notes.push('На неделю ничего не запланировано');
  if (c.failed) notes.push(c.failed === 1 ? 'Один из календарей не загрузился' : `Не загрузились календари: ${c.failed}`);
  if (c.skipped) notes.push(`Не удалось прочитать событий: ${c.skipped}`);
  if (notes.length) root.append(el('p', 'note-line', notes.join(' · ')));
}

async function loadCalendar() {
  try {
    show('calendar', await api('/api/calendar?tz=' + encodeURIComponent(TZ)), renderCalendar);
  } catch (e) {
    if (ignorable(e)) return;
    undrawn('calendar');
    todayCalendar = null;
    renderToday();
    // Only a saved link can fail to load; without one the panel stays away.
    $('calendar-board').hidden = !(state.settings.calendars > 0);
    const root = $('calendar');
    root.textContent = '';
    root.append(el('p', 'note-line', 'Календарь не загрузился: ' + e.message));
  }
}

// ---------- rates ----------
function renderRates(r) {
  const box = $('rates-value');
  box.textContent = '';
  [['$', r.usd], ['€', r.eur]].forEach(([sym, v], i) => {
    if (i) box.append(' ');
    box.append(`${sym} ${v.value.toFixed(2)}`);
    const diff = v.value - v.previous;
    if (Math.abs(diff) >= 0.005) box.append(el('span', diff > 0 ? 'up' : 'down', diff > 0 ? '▲' : '▼'));
  });
  $('rates').title = 'Курс ЦБ РФ на ' + new Date(r.date).toLocaleDateString('ru-RU') + (r.stale ? ' · данные устарели' : '');
}

async function loadRates() {
  try {
    show('rates', await api('/api/rates'), renderRates);
  } catch (e) {
    if (ignorable(e)) return;
    undrawn('rates');
    $('rates-value').textContent = '—';
    $('rates').title = 'Курсы недоступны: ' + e.message;
  }
}

// ---------- bookmarks ----------
function hue(str) {
  let h = 0;
  for (const ch of str) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}

function bookmarkTile(bm) {
  const url = safeUrl(bm.url);
  if (!url) return null;
  const host = new URL(url).hostname;
  const li = el('li');
  const a = el('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  const icon = el('span', 'icon', (bm.title || host).trim().charAt(0).toUpperCase());
  icon.style.background = `hsl(${hue(host)} 55% 50%)`;
  const img = el('img');
  img.alt = '';
  img.src = 'https://www.google.com/s2/favicons?sz=64&domain=' + encodeURIComponent(host);
  img.addEventListener('load', () => { icon.textContent = ''; icon.style.background = 'transparent'; icon.append(img); });
  a.append(icon, el('span', 'label', bm.title || host));
  const rm = el('button', 'remove', '×');
  rm.type = 'button';
  rm.title = 'Удалить';
  rm.setAttribute('aria-label', 'Удалить закладку: ' + (bm.title || host));
  rm.addEventListener('click', () => {
    const refocus = focusAfterRemoval(li, '.remove', $('bm-title'));
    removing.bookmarks.add(bm.id);
    renderBookmarks(bookmarks);
    refocus();
    offerUndo(`Закладка «${bm.title || host}» удалена`, async (keepalive) => {
      try {
        await api(`/api/bookmarks/${bm.id}`, { method: 'DELETE', keepalive });
      } catch (e) {
        if (!ignorable(e)) $('bm-error').textContent = e.message;
      }
      removing.bookmarks.delete(bm.id);
      if (!keepalive) loadBookmarks();
    }, () => {
      removing.bookmarks.delete(bm.id);
      renderBookmarks(bookmarks);
      return $('bookmarks').querySelector(`[data-id="${bm.id}"] a`);
    });
  });
  li.dataset.id = bm.id;
  li.append(a, rm);
  return li;
}

// Taken off the screen at once, deleted on the server once the toast is gone.
const removing = { bookmarks: new Set(), tasks: new Set() };
let bookmarks = [];

function renderBookmarks(items) {
  bookmarks = items;
  const ul = $('bookmarks');
  ul.textContent = '';
  items.forEach((bm) => {
    if (removing.bookmarks.has(bm.id)) return;
    const tile = bookmarkTile(bm);
    if (tile) ul.append(tile);
  });
}

async function loadBookmarks() {
  try {
    show('bookmarks', await api('/api/bookmarks'), renderBookmarks);
    $('bm-error').textContent = '';
  } catch (e) {
    if (!ignorable(e)) $('bm-error').textContent = 'Закладки не загрузились: ' + e.message;
  }
}

function toggleEditing(listId, formId, button, firstInputId) {
  const ul = $(listId);
  const on = !ul.classList.contains('editing');
  ul.classList.toggle('editing', on);
  $(formId).hidden = !on;
  button.setAttribute('aria-pressed', String(on));
  button.textContent = on ? 'Готово' : 'Изменить';
  if (on) $(firstInputId).focus();
}

$('edit-toggle').addEventListener('click', (e) => toggleEditing('bookmarks', 'add-bookmark', e.currentTarget, 'bm-title'));

// ---------- bookmark order ----------
// While editing, a tile is dragged to its place (mouse or finger), or moved
// with Alt+←/→ from the keyboard. The others make way with a short slide, so
// it's clear where things went. Links don't open while editing: a drag ends in
// a click, and it would.
const bmList = $('bookmarks');
const editingBookmarks = () => bmList.classList.contains('editing');

bmList.addEventListener('click', (e) => {
  if (editingBookmarks() && e.target.closest('a')) e.preventDefault();
});
// A link (and its icon) would start the browser's own drag, which cancels ours.
bmList.addEventListener('dragstart', (e) => { if (editingBookmarks()) e.preventDefault(); });

// Every tile's place before a move; after it, each slides from there to its new one.
function slideTiles(move) {
  const tiles = [...bmList.children];
  const before = new Map(tiles.map((li) => [li, li.getBoundingClientRect()]));
  move();
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  tiles.forEach((li) => {
    if (li.classList.contains('dragging')) return;
    const a = before.get(li);
    const b = li.getBoundingClientRect();
    const dx = a.left - b.left;
    const dy = a.top - b.top;
    if (!dx && !dy) return;
    li.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }],
      { duration: 200, easing: 'cubic-bezier(.23, 1, .32, 1)' });
  });
}

const tileIds = () => [...bmList.children].map((li) => Number(li.dataset.id)).filter(Boolean);

async function saveOrder() {
  const ids = tileIds();
  // Tiles waiting behind «Вернуть» still exist on the server: keep them in the list.
  const order = [...ids, ...bookmarks.map((b) => b.id).filter((id) => !ids.includes(id))];
  if (order.join() === bookmarks.map((b) => b.id).join()) return;
  const byId = new Map(bookmarks.map((b) => [b.id, b]));
  const next = order.map((id) => byId.get(id));
  const before = bookmarks;
  bookmarks = next;
  try {
    await api('/api/bookmarks/order', { method: 'PUT', body: { ids: order } });
    show('bookmarks', next, () => {}); // kept and marked drawn: it's on screen already
    $('bm-error').textContent = '';
  } catch (e) {
    if (ignorable(e)) return;
    bookmarks = before;
    $('bm-error').textContent = e.status === 409
      ? 'Закладки изменились в другой вкладке: показываю как есть'
      : 'Порядок не сохранился: ' + e.message;
    undrawn('bookmarks');
    loadBookmarks();
  }
}

let drag = null; // { li, id, startX, startY, grabX, grabY, moved }

bmList.addEventListener('pointerdown', (e) => {
  const li = e.target.closest('li[data-id]');
  if (!editingBookmarks() || !li || e.target.closest('.remove') || e.button !== 0) return;
  const r = li.getBoundingClientRect();
  drag = { li, startX: e.clientX, startY: e.clientY, grabX: e.clientX - r.left, grabY: e.clientY - r.top, moved: false, pointer: e.pointerId };
});

bmList.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.pointer) return;
  const { li } = drag;
  if (!drag.moved) {
    if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 5) return;
    drag.moved = true;
    li.classList.add('dragging');
    try { li.setPointerCapture(e.pointerId); } catch { /* moves still reach the list */ }
  }
  // The tile it's over takes it: judged by the grid slots, not by where the
  // tiles are drawn mid-slide, or two of them would swap back and forth.
  const over = [...bmList.children].find((t) => {
    if (t === li) return false;
    const r = slot(t);
    return e.clientX > r.left && e.clientX < r.right && e.clientY > r.top && e.clientY < r.bottom;
  });
  if (over) {
    const after = [...bmList.children].indexOf(over) > [...bmList.children].indexOf(li);
    slideTiles(() => bmList.insertBefore(li, after ? over.nextSibling : over));
  }
  // Follow the pointer from the slot the tile now has.
  const home = slot(li);
  li.style.transform = `translate(${e.clientX - drag.grabX - home.left}px, ${e.clientY - drag.grabY - home.top}px)`;
});

// A tile's place in the grid on screen, whatever transform it's drawn with:
// offsets are layout, counted from the list (positioned for that in the CSS),
// and the list itself is never moved.
function slot(t) {
  const list = bmList.getBoundingClientRect();
  const left = list.left + t.offsetLeft;
  const top = list.top + t.offsetTop;
  return { left, top, right: left + t.offsetWidth, bottom: top + t.offsetHeight };
}

function endDrag() {
  if (!drag) return;
  const { li, moved } = drag;
  drag = null;
  if (!moved) return;
  li.classList.remove('dragging');
  const from = li.style.transform;
  li.style.transform = '';
  if (from && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    li.animate([{ transform: from }, { transform: 'none' }], { duration: 200, easing: 'cubic-bezier(.23, 1, .32, 1)' });
  }
  saveOrder();
}
bmList.addEventListener('pointerup', endDrag);
bmList.addEventListener('pointercancel', endDrag);

bmList.addEventListener('keydown', (e) => {
  if (!editingBookmarks() || !e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
  const li = e.target.closest('li[data-id]');
  if (!li) return;
  e.preventDefault();
  const sib = e.key === 'ArrowLeft' ? li.previousElementSibling : li.nextElementSibling;
  if (!sib) return;
  slideTiles(() => bmList.insertBefore(li, e.key === 'ArrowLeft' ? sib : sib.nextSibling));
  e.target.focus();
  saveOrder();
});

$('add-bookmark').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const err = $('bm-error');
  const raw = $('bm-url').value.trim();
  const url = safeUrl(raw) || looksLikeAddress(raw);
  if (!url) { err.textContent = 'Нужен адрес вида https://example.com'; return; }
  try {
    await api('/api/bookmarks', { method: 'POST', body: { title: $('bm-title').value, url } });
    err.textContent = '';
    form.reset();
    $('bm-title').focus();
    loadBookmarks();
  } catch (ex) {
    if (!ignorable(ex)) err.textContent = ex.message;
  }
});

// ---------- services ----------
// The demo's own health check answers in under a millisecond; "0 мс" would read as broken.
const fmtMs = (ms) => (ms < 1 ? '<1 мс' : `${ms} мс`);
const fmtPct = (p) => p.toFixed(Number.isInteger(p) ? 0 : 1);

function serviceMeta(s) {
  const c = s.lastCheck;
  if (!c) return 'ещё не проверялся';
  const latency = fmtMs(c.latencyMs);
  const head = c.ok ? latency : (c.statusCode ? `HTTP ${c.statusCode}` : 'недоступен');
  if (s.uptime == null) return head;
  return `${head} · ${fmtPct(s.uptime)}% за сутки`;
}

const hhmm = (d) => d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

// A day of hourly slots, oldest first, like a status page: green when every
// check passed, amber when some failed, red when none passed, grey when unchecked.
function historyBars(history, uptime) {
  const row = el('div', 'bars');
  row.setAttribute('role', 'img');
  // The same daily figure the row shows, not one recomputed over whole hours.
  row.setAttribute('aria-label', uptime != null
    ? `Аптайм по часам за сутки, всего ${fmtPct(uptime)}%`
    : 'Аптайм по часам за сутки: проверок не было');
  history.forEach((h) => {
    const start = new Date(h.start);
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    const cls = !h.total ? '' : h.ok === h.total ? 'ok' : h.ok === 0 ? 'down' : 'part';
    const bar = el('i', cls);
    const span = `${hhmm(start)}–${hhmm(end)}`;
    if (!h.total) {
      bar.title = `${span} · не проверялся`;
    } else {
      const pct = Math.round((h.ok / h.total) * 1000) / 10;
      bar.title = `${span} · ${pct}% (${h.ok} из ${h.total})` + (h.ok ? ` · ${fmtMs(h.latencyMs)}` : '');
    }
    row.append(bar);
  });
  return row;
}

// Folded to one line by default: most of the time it only says all is well.
// Opened, it stays open in this browser; editing always opens it.
const SERVICES_OPEN = 'startpage.servicesOpen';
let servicesOpen = (() => { try { return localStorage.getItem(SERVICES_OPEN) === '1'; } catch { return false; } })();
let servicesShown = 0; // services in the list; 0 also when it failed to load

function servicesSummary(items) {
  const down = items.filter((s) => s.lastCheck && !s.lastCheck.ok);
  if (down.length) {
    return ['fail', `${down.length === 1 ? 'Не отвечает' : 'Не отвечают'}: ${down.map((s) => s.name).join(', ')}`];
  }
  const ok = items.filter((s) => s.lastCheck).length;
  if (!ok) return ['', 'Проверяются…'];
  if (ok < items.length) return ['ok', `Работают ${ok} из ${items.length}, остальные проверяются`];
  return ['ok', items.length === 1 ? 'Работает' : `Все ${items.length} работают`];
}

function foldServices() {
  const list = $('services');
  const button = $('services-summary');
  const editing = list.classList.contains('editing');
  button.hidden = !servicesShown || editing;
  list.hidden = !(servicesOpen || editing || !servicesShown);
  button.setAttribute('aria-expanded', String(!list.hidden));
}

$('services-summary').addEventListener('click', () => {
  servicesOpen = !servicesOpen;
  try { localStorage.setItem(SERVICES_OPEN, servicesOpen ? '1' : '0'); } catch { /* open for this tab only */ }
  foldServices();
});

function renderServices(items) {
  const ul = $('services');
  ul.textContent = '';
  servicesShown = items.length;
  const [cls, text] = servicesSummary(items);
  const button = $('services-summary');
  button.textContent = '';
  button.append(el('span', 'dot ' + cls), el('span', 'name', text));
  foldServices();
  if (!items.length) {
    ul.append(el('li', 'empty', 'Пока пусто. Нажми «Изменить» и добавь адрес /health бота.'));
    return;
  }
  items.forEach((s) => {
    const li = el('li');
    const status = s.lastCheck ? (s.lastCheck.ok ? 'ok' : 'fail') : '';
    li.append(el('span', 'dot ' + status), el('span', 'name', s.name), el('span', 'meta', serviceMeta(s)));
    if (s.lastCheck) {
      const at = new Date(s.lastCheck.checkedAt).toLocaleTimeString('ru-RU');
      li.title = `${s.url}\nпроверен в ${at}` + (s.lastCheck.error ? `\n${s.lastCheck.error}` : '');
    } else {
      li.title = s.url;
    }
    const rm = el('button', 'remove-inline', '×');
    rm.type = 'button';
    rm.title = 'Удалить';
    rm.addEventListener('click', async () => {
      try {
        await api(`/api/services/${s.id}`, { method: 'DELETE' });
        loadServices();
      } catch (e) {
        if (!ignorable(e)) $('svc-error').textContent = e.message;
      }
    });
    li.append(rm);
    if (s.history && s.history.length) li.append(historyBars(s.history, s.uptime));
    ul.append(li);
  });
}

let servicesAsked = 0; // requests for the list so far; only the last one's answer counts

async function loadServices() {
  const asked = ++servicesAsked;
  try {
    const items = await api('/api/services');
    if (asked === servicesAsked) show('services', items, renderServices);
  } catch (e) {
    if (ignorable(e) || asked !== servicesAsked) return;
    undrawn('services'); // the message replaced the list: draw it again next time
    servicesShown = 0;
    foldServices();
    $('services').textContent = 'Статусы не загрузились: ' + e.message;
  }
}

// The server says when the monitor has finished a round or the list has changed.
// Only a tab in view listens: over HTTP/1.1 a browser opens six connections to a
// server at most, and a few forgotten start pages would use them all up.
const STREAM_SILENCE_MS = 60 * 1000; // the server sends a ping every 25 s
let stream = null;
let streamHeard = 0;

// A connection can die without a word, say while the laptop sleeps, and still
// count as open. The pings tell.
const streaming = () => stream?.readyState === EventSource.OPEN && Date.now() - streamHeard < STREAM_SILENCE_MS;

function openStream() {
  if (stream || document.hidden) return;
  stream = new EventSource('/api/events');
  const heard = () => { streamHeard = Date.now(); };
  stream.addEventListener('ping', heard);
  // On opening too: what happened before it was not announced here.
  ['open', 'services'].forEach((name) => stream.addEventListener(name, () => { heard(); loadServices(); }));
}

function closeStream() {
  stream?.close();
  stream = null;
}

// Stands in for the stream while there is none, and opens a new one unless the
// browser is reconnecting by itself. A list that failed to load is asked for again.
function pollServices() {
  if (document.hidden || (streaming() && drawn.services)) return;
  loadServices();
  if (streaming() || stream?.readyState === EventSource.CONNECTING) return;
  closeStream();
  openStream();
}

$('services-edit').addEventListener('click', (e) => {
  toggleEditing('services', 'add-service', e.currentTarget, 'svc-name');
  foldServices();
});

$('add-service').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const err = $('svc-error');
  const raw = $('svc-url').value.trim();
  const url = safeUrl(raw) || looksLikeAddress(raw);
  if (!url) { err.textContent = 'Нужен адрес вида https://example.com/health'; return; }
  try {
    await api('/api/services', { method: 'POST', body: { name: $('svc-name').value, url } });
    err.textContent = '';
    form.reset();
    loadServices();
    // The server probes a new service right away, and the stream tells when it
    // is done. Without one, pick the result up shortly.
    if (!streaming()) setTimeout(loadServices, 2000);
  } catch (ex) {
    if (!ignorable(ex)) err.textContent = ex.message;
  }
});

// ---------- settings ----------
Object.entries(ENGINES).forEach(([key, e]) => {
  const o = el('option', null, `${e.name} (${key})`);
  o.value = key;
  $('set-engine').append(o);
});

function toggleSettings(open) {
  const form = $('settings');
  form.hidden = !open;
  $('settings-toggle').setAttribute('aria-expanded', String(open));
  if (!open) return;
  $('set-engine').value = state.settings.searchEngine;
  $('set-city').value = state.settings.city;
  $('set-calendars-label').hidden = typeof state.settings.calendars !== 'number';
  $('set-calendars').value = '';
  calendarsHint();
  $('set-status').textContent = '';
  $('set-engine').focus();
}

$('settings-toggle').addEventListener('click', () => toggleSettings($('settings').hidden));
// Esc closes them from anywhere inside, back to the gear that opened them.
$('settings').addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  toggleSettings(false);
  $('settings-toggle').focus();
});

// Saved links never come back from the server, so the form says how many
// there are, or how to get one.
function calendarsHint() {
  const n = state.settings.calendars;
  const hint = $('set-calendars-hint');
  hint.hidden = typeof n !== 'number';
  $('set-calendars-off').hidden = !(n > 0);
  hint.textContent = n > 0
    ? `Подключено: ${n}. Сохранённые ссылки не показываются: это доступ к календарю. Чтобы заменить, вставьте их заново. `
      + 'Отключение убирает их отсюда; закрыть доступ по ссылке можно только на iPhone, выключив публичный календарь.'
    : 'На iPhone: Календарь → Календари → ⓘ у календаря iCloud → включите «Публичный календарь» и поделитесь ссылкой. '
      + 'Кто знает ссылку, видит этот календарь; выключите переключатель, чтобы закрыть доступ.';
}

$('set-calendars-off').addEventListener('click', async () => {
  const status = $('set-status');
  try {
    state.settings = await api('/api/settings', { method: 'PUT', body: { calendars: [] } });
    remember('settings', state.settings);
    calendarsHint();
    loadCalendar();
    status.textContent = 'Календари отключены';
  } catch (ex) {
    if (!ignorable(ex)) status.textContent = ex.message;
  }
});

$('settings').addEventListener('submit', async (e) => {
  e.preventDefault();
  const status = $('set-status');
  try {
    const cityChanged = $('set-city').value.trim() !== state.settings.city;
    const body = { searchEngine: $('set-engine').value, city: $('set-city').value };
    // Left out when empty, which keeps the saved links.
    const links = $('set-calendars').value.split(/\s+/).filter(Boolean);
    if (!$('set-calendars-label').hidden && links.length) body.calendars = links;
    state.settings = await api('/api/settings', { method: 'PUT', body });
    remember('settings', state.settings);
    updateHint();
    if (cityChanged) loadWeather();
    if (body.calendars) {
      $('set-calendars').value = '';
      loadCalendar();
    }
    calendarsHint();
    status.textContent = 'Сохранено';
  } catch (ex) {
    if (!ignorable(ex)) status.textContent = ex.message;
  }
});

// ---------- search & suggestions ----------
const q = $('q');
const sugList = $('suggestions');
let suggestTimer = null;
let suggestCtrl = null;
let active = -1;

function updateHint() {
  const r = resolveQuery(q.value);
  // "y " is Яндекс already, before the query is typed.
  const { prefix } = parsePrefix(q.value.trimStart());
  $('engine-hint').textContent = prefix ? ENGINES[prefix].name
    : r ? r.label : (ENGINES[state.settings.searchEngine] || ENGINES.g).name;
}

// Where the query goes, named on the right of the field; a click on it lists
// the prefixes, so they no longer need spelling out in the placeholder (which
// a phone cut off mid-letter). A prefix picked there is put before the query.
const prefixes = $('prefixes');
const hintButton = $('engine-hint');

function closePrefixes() {
  prefixes.hidden = true;
  hintButton.setAttribute('aria-expanded', 'false');
}

function openPrefixes() {
  hideSuggestions();
  prefixes.textContent = '';
  prefixes.append(el('p', 'prefix-note', 'Префикс перед запросом ищет там: «y погода»'));
  const { text } = parsePrefix(q.value.trim());
  Object.entries(ENGINES).forEach(([key, e]) => {
    const b = el('button');
    b.type = 'button';
    b.append(el('kbd', null, key), el('span', null, e.name));
    if (key === state.settings.searchEngine) b.append(el('span', 'muted', 'по умолчанию'));
    b.addEventListener('click', () => {
      q.value = `${key} ${text}`;
      closePrefixes();
      q.focus();
      updateHint();
      if (text) fetchSuggestions();
    });
    prefixes.append(b);
  });
  prefixes.append(el('p', 'prefix-note keys-hint', 'Esc, затем ? — горячие клавиши'));
  prefixes.hidden = false;
  hintButton.setAttribute('aria-expanded', 'true');
}

hintButton.addEventListener('click', () => (prefixes.hidden ? openPrefixes() : closePrefixes()));
$('search').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !prefixes.hidden) { closePrefixes(); hintButton.focus(); }
});
document.addEventListener('pointerdown', (e) => {
  if (!prefixes.hidden && !prefixes.contains(e.target) && !hintButton.contains(e.target)) closePrefixes();
});
$('search').addEventListener('focusout', (e) => {
  if (!$('search').contains(e.relatedTarget)) closePrefixes();
});

// Calls off the suggestions still on their way, which would open the list again.
function stopSuggesting() {
  clearTimeout(suggestTimer);
  suggestCtrl?.abort();
}

function hideSuggestions() {
  sugList.hidden = true;
  sugList.textContent = '';
  active = -1;
  q.setAttribute('aria-expanded', 'false');
  q.removeAttribute('aria-activedescendant');
}

function renderSuggestions(items, prefix) {
  sugList.textContent = '';
  active = -1;
  if (!items.length) { hideSuggestions(); return; }
  items.forEach((text, i) => {
    const li = el('li', null, text);
    li.id = 'sug-' + i;
    li.setAttribute('role', 'option');
    li.dataset.value = prefix ? `${prefix} ${text}` : text;
    // mousedown, not click: it fires before the input's blur hides the list.
    li.addEventListener('mousedown', (e) => {
      e.preventDefault();
      q.value = li.dataset.value;
      go();
    });
    sugList.append(li);
  });
  sugList.hidden = false;
  q.setAttribute('aria-expanded', 'true');
}

function highlight(i) {
  const items = sugList.children;
  if (!items.length) return;
  active = (i + items.length) % items.length;
  [...items].forEach((li, j) => li.setAttribute('aria-selected', String(j === active)));
  q.value = items[active].dataset.value;
  q.setAttribute('aria-activedescendant', items[active].id);
  updateHint();
}

async function fetchSuggestions() {
  const raw = q.value.trim();
  const { prefix, text } = parsePrefix(raw);
  if (!text || looksLikeAddress(raw)) { hideSuggestions(); return; }
  if (suggestCtrl) suggestCtrl.abort();
  suggestCtrl = new AbortController();
  try {
    const r = await api('/api/suggest?q=' + encodeURIComponent(text), { signal: suggestCtrl.signal });
    if (q.value.trim() !== raw) return; // the user kept typing while we waited
    renderSuggestions(r.suggestions, prefix);
  } catch (e) {
    if (!ignorable(e)) hideSuggestions();
  }
}

// Opens in a new tab, as the bookmarks do. This page stays, so suggestions still
// on their way are called off, and the query is selected: typing replaces it.
function go() {
  const r = resolveQuery(q.value);
  stopSuggesting();
  hideSuggestions();
  if (!r) return;
  updateHint();
  q.select();
  window.open(r.url, '_blank', 'noopener,noreferrer');
}

q.addEventListener('input', () => {
  closePrefixes();
  updateHint();
  clearTimeout(suggestTimer);
  suggestTimer = setTimeout(fetchSuggestions, 150);
});

q.addEventListener('keydown', (e) => {
  if (sugList.hidden) {
    // The page opens with the cursor here: Esc leaves the field, and then the shortcuts work.
    if (e.key === 'Escape' && prefixes.hidden && !e.isComposing) q.blur();
    return;
  }
  if (e.key === 'ArrowDown') { e.preventDefault(); highlight(active + 1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); highlight(active - 1); }
  else if (e.key === 'Escape') { stopSuggesting(); hideSuggestions(); }
});

q.addEventListener('blur', () => {
  stopSuggesting();
  setTimeout(hideSuggestions, 100);
});

$('search').addEventListener('submit', (e) => {
  e.preventDefault();
  go();
});

// ---------- keyboard shortcuts ----------
// Single keys, so only while nothing is being typed. They go by the character,
// which is where it says on any Latin keyboard; on the Russian one the same
// keys type something else and are told by their place.
const RUSSIAN_KEYS = { 'Slash .': '/', 'Slash ,': '?', 'KeyN т': 'n' };

function shortcutKey(e) {
  const key = e.key.toLowerCase();
  return RUSSIAN_KEYS[`${e.code} ${key}`] || key;
}

let held = ''; // the key that has just worked as a shortcut

document.addEventListener('keydown', (e) => {
  if (e.repeat) {
    if (e.code === held) e.preventDefault(); // or it would be typed into the field it led to
    return;
  }
  held = '';
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if ($('app').hidden || $('keys').open || typingIn(e.target)) return;
  const key = shortcutKey(e);
  if (key === '/') { q.focus(); q.select(); }
  else if (key === 'n') noteEl.focus();
  else if (key === '?') $('keys').showModal();
  else if (/^[1-9]$/.test(key)) $('bookmarks').querySelectorAll('a')[key - 1]?.click();
  else return;
  held = e.code;
  e.preventDefault(); // or the character lands in the field just focused
});

// ---------- tasks ----------
const isDemo = () => document.body.classList.contains('demo');

let tasks = [];       // as listed on screen
let tasksSorted = []; // as the server lists them now

// moveTask puts a task that changed where the server now lists it: open tasks
// oldest first, then done ones, the one done last at the top.
function moveTask(list, saved) {
  const rest = list.filter((t) => t.id !== saved.id);
  const open = rest.filter((t) => !t.done);
  const done = rest.filter((t) => t.done);
  return saved.done
    ? [...open, saved, ...done]
    : [...[...open, saved].sort((a, b) => a.id - b.id), ...done];
}

function updateTasksClear() {
  const done = tasks.filter((t) => t.done && !removing.tasks.has(t.id)).length;
  $('tasks-clear').hidden = done === 0;
  $('tasks-clear').textContent = `Убрать выполненные (${done})`;
}

// A checked task stays where it is, under the cursor, just crossed out: moving
// it to the done ones at once would make the list jump on every click. The list
// takes the server's order on its next load, e.g. when the tab is shown again.
function taskDone(li, saved) {
  li.classList.toggle('done', saved.done);
  tasks = tasks.map((t) => (t.id === saved.id ? saved : t));
  drawn.tasks = JSON.stringify(tasks); // so the next load, sorted, differs and is drawn
  tasksSorted = moveTask(tasksSorted, saved);
  remember('tasks', tasksSorted); // a new tab opens in the server's order straight away
  updateTasksClear();
}

function taskItem(t) {
  const li = el('li', t.done ? 'done' : '');
  const label = el('label');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = t.done;
  box.disabled = isDemo();
  box.addEventListener('change', async () => {
    box.disabled = true;
    try {
      const saved = await api(`/api/tasks/${t.id}`, { method: 'PATCH', body: { done: box.checked } });
      $('tasks-error').textContent = '';
      box.checked = saved.done;
      box.disabled = false;
      taskDone(li, saved);
    } catch (e) {
      box.checked = !box.checked;
      box.disabled = false;
      if (!ignorable(e)) $('tasks-error').textContent = e.message;
    }
  });
  label.append(box, el('span', 'title', t.title));
  const rm = el('button', 'del edit-only', '×');
  rm.type = 'button';
  rm.title = 'Удалить';
  rm.setAttribute('aria-label', 'Удалить задачу: ' + t.title);
  rm.addEventListener('click', () => {
    const refocus = focusAfterRemoval(li, '.del', $('task-title'));
    removing.tasks.add(t.id);
    drawTasks();
    refocus();
    offerUndo(`Задача «${t.title}» удалена`, async (keepalive) => {
      try {
        await api(`/api/tasks/${t.id}`, { method: 'DELETE', keepalive });
      } catch (e) {
        if (!ignorable(e)) $('tasks-error').textContent = e.message;
      }
      removing.tasks.delete(t.id);
      if (!keepalive) loadTasks();
    }, () => {
      removing.tasks.delete(t.id);
      drawTasks();
      return $('tasks').querySelector(`[data-id="${t.id}"] input`);
    });
  });
  li.dataset.id = t.id;
  li.append(label, rm);
  return li;
}

function renderTasks(list) {
  tasks = list;
  tasksSorted = list; // both the server and the kept copy send them sorted
  drawTasks();
}

// The list as it stands, less the tasks waiting to be deleted.
function drawTasks() {
  const ul = $('tasks');
  ul.textContent = '';
  const shown = tasks.filter((t) => !removing.tasks.has(t.id));
  if (!shown.length) ul.append(el('li', 'empty', 'Задач нет'));
  shown.forEach((t) => ul.append(taskItem(t)));
  updateTasksClear();
}

async function loadTasks() {
  try {
    show('tasks', await api('/api/tasks'), renderTasks);
  } catch (e) {
    if (!ignorable(e)) $('tasks-error').textContent = 'Задачи не загрузились: ' + e.message;
  }
}

$('add-task').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('task-title');
  const title = input.value.trim();
  if (!title) return;
  input.disabled = true;
  try {
    await api('/api/tasks', { method: 'POST', body: { title } });
    $('tasks-error').textContent = '';
    input.value = '';
    loadTasks();
  } catch (ex) {
    if (!ignorable(ex)) $('tasks-error').textContent = ex.message;
  } finally {
    input.disabled = false;
    input.focus();
  }
});

$('tasks-clear').addEventListener('click', async () => {
  try {
    await api('/api/tasks/completed', { method: 'DELETE' });
    loadTasks();
  } catch (e) {
    if (!ignorable(e)) $('tasks-error').textContent = e.message;
  }
});

// ---------- note ----------
// Saves itself as you type. Every new tab is a start page, so several copies
// are often open: the note is re-read when a tab comes back, and the last save
// wins. Two rules keep typed text safe:
// - one save in flight at a time, so an older save can't land after a newer one;
// - text from the server never replaces the textarea while there are edits it
//   hasn't seen, which would also move the cursor.
const noteEl = $('note');
const note = { edits: 0, savedEdits: 0, inFlight: false, again: false, timer: 0, loaded: false };
// Read-only until the server's text is in: the rest of the page opens from the
// kept copy at once, and typing into the still empty field would save that
// empty draft over the real note.
noteEl.readOnly = true;

function fmtSaved(iso) {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
}

const noteStatus = (text) => { $('note-status').textContent = text; };
const noteDirty = () => note.edits !== note.savedEdits || note.inFlight;

async function loadNote() {
  const before = note.edits;
  try {
    const n = await api('/api/note');
    if (note.edits !== before || noteDirty()) return; // typed meanwhile: keep the local text
    if (noteEl.value !== n.text) noteEl.value = n.text;
    note.loaded = true;
    noteEl.readOnly = isDemo();
    noteStatus(n.text ? 'сохранено ' + fmtSaved(n.updatedAt) : '');
  } catch (e) {
    if (!ignorable(e)) noteStatus('не загрузилась: ' + e.message);
  }
}

async function saveNote({ keepalive = false } = {}) {
  clearTimeout(note.timer);
  if (note.inFlight) { note.again = true; return; }
  if (note.edits === note.savedEdits) return;
  const edits = note.edits;
  note.inFlight = true;
  // A save takes some tens of milliseconds: saying so would only flash a word.
  // Only a slow one gets a status, so the user knows it is still going.
  const slow = setTimeout(() => noteStatus('сохраняю…'), 400);
  let ok = false;
  try {
    const saved = await api('/api/note', { method: 'PUT', body: { text: noteEl.value }, keepalive });
    note.savedEdits = edits;
    ok = true;
    if (note.edits === edits) noteStatus('сохранено ' + fmtSaved(saved.updatedAt));
  } catch (e) {
    if (!ignorable(e)) noteStatus('не сохранилось: ' + e.message);
    // A network or server error may pass; a rejected text won't, so don't loop on it.
    if (!(e instanceof AuthError) && !(e.status >= 400 && e.status < 500)) {
      note.timer = setTimeout(saveNote, 5000);
    }
  } finally {
    clearTimeout(slow);
    note.inFlight = false;
  }
  const again = note.again;
  note.again = false;
  if (ok && (again || note.edits !== note.savedEdits)) saveNote();
}

noteEl.addEventListener('input', () => {
  note.edits++;
  noteStatus('');
  clearTimeout(note.timer);
  note.timer = setTimeout(saveNote, 700);
});
noteEl.addEventListener('blur', () => saveNote());
noteEl.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.isComposing) noteEl.blur(); });

document.addEventListener('visibilitychange', () => {
  if ($('app').hidden) return;
  if (document.visibilityState === 'hidden') {
    saveNote({ keepalive: true });
    closeStream();
  } else {
    // Another tab may have changed these while this one was in the background.
    loadNote();
    loadTasks();
    loadMarkets();
    loadServices();
    openStream();
  }
});

// ---------- background ----------
// Painting of the day. The server proxies the image, so the page still talks
// only to its own origin. Any failure keeps the plain background.
//
// A new tab must open looking right, not plain and then repainted: the last
// painting is remembered and shown at once (the browser has its image cached
// for the day), and /api/art is then asked whether a new one is due.
const ART_KEY = 'startpage.art';

function showArt(art, { instant }) {
  const img = $('art-img');
  img.parentElement.classList.toggle('instant', instant);
  img.onload = () => img.classList.add('shown');
  img.src = art.image;
  const caption = $('art-caption');
  const work = [art.title, art.date].filter(Boolean).join(', ');
  caption.textContent = [art.artist, work].filter(Boolean).join(' — ');
  const href = art.url && safeUrl(art.url);
  if (href) caption.href = href; else caption.removeAttribute('href');
  // Long titles are cut off in the corner; the tooltip has them in full.
  caption.title = caption.textContent + '\nCleveland Museum of Art, Open Access (CC0)';
  caption.hidden = false;
  document.body.classList.add('has-art');
}

function restoreArt() {
  let art = null;
  try { art = JSON.parse(localStorage.getItem(ART_KEY)); } catch { /* no storage: load as usual */ }
  if (art && typeof art.image === 'string' && art.image.startsWith('/api/art/image?v=')) {
    showArt(art, { instant: true });
  }
}

async function loadArt() {
  const asked = session;
  try {
    const art = await api('/api/art');
    if ($('art-img').getAttribute('src') === art.image) return;
    // Decode off-screen first: a failed download must not replace a good painting.
    const next = new Image();
    next.src = art.image;
    await next.decode();
    if (session !== asked) return;
    // Fade in only the very first painting; replacing one is a plain swap.
    showArt(art, { instant: document.body.classList.contains('has-art') });
    const { image, title, artist, date, url } = art;
    try { localStorage.setItem(ART_KEY, JSON.stringify({ image, title, artist, date, url })); } catch { /* not remembered */ }
  } catch { /* plain background */ }
}

function clearArt() {
  document.body.classList.remove('has-art');
  $('art-caption').hidden = true;
  const img = $('art-img');
  img.classList.remove('shown');
  img.removeAttribute('src');
  try { localStorage.removeItem(ART_KEY); } catch { /* nothing stored */ }
}

// ---------- boot ----------
// Demo mode hides edit controls; the server refuses writes either way.
function applyMeta(meta) {
  document.body.classList.toggle('demo', meta.demo);
  $('demo-banner').hidden = !meta.demo;
  noteEl.readOnly = meta.demo || !note.loaded;
}

async function loadMeta() {
  try {
    const meta = await api('/api/meta');
    applyMeta(meta);
    remember('meta', meta);
  } catch { /* unknown mode: show the normal UI; a demo server still refuses writes */ }
}

// restore draws the last page this browser saw, before any request, so a new
// tab opens whole and boot() then only corrects what changed. Settings are kept
// only once they were loaded with a valid session, so a browser that never
// logged in, or logged out, gets the login screen as before.
const WIDGETS = {
  weather: renderWeather, rates: renderRates, markets: renderMarkets, calendar: renderCalendar,
  bookmarks: renderBookmarks, tasks: renderTasks, services: renderServices,
};

function restore() {
  const settings = recall('settings');
  if (!settings) return;
  state.settings = settings;
  const meta = recall('meta');
  if (meta) applyMeta(meta);
  Object.entries(WIDGETS).forEach(([name, render]) => {
    const data = recall(name);
    if (data == null) return;
    try {
      show(name, data, render, { keep: false });
    } catch {
      // Kept by an older version of the page in another shape: let boot() draw it.
      undrawn(name);
      try { localStorage.removeItem(LAST + name); } catch { /* nothing kept */ }
    }
  });
  showApp();
  updateHint();
}

async function boot() {
  await loadMeta();
  try {
    state.settings = await api('/api/settings');
    remember('settings', state.settings);
    renderPicker(); // opened on the kept copy: now with the lists as stored
  } catch (e) {
    if (e instanceof AuthError) return;
    // The API failed but the page itself loaded: show it with defaults.
  }
  showApp();
  updateHint();
  loadWeather();
  loadRates();
  loadMarkets();
  loadCalendar();
  loadBookmarks();
  loadTasks();
  loadNote();
  loadServices();
  loadArt();
  stopTimers();
  every(loadArt, 60 * 60 * 1000); // a tab left open overnight gets the next day's painting
  every(loadWeather, 10 * 60 * 1000);
  every(loadRates, 60 * 60 * 1000);
  // Prices move by the minute, but a tab in the background needn't keep asking.
  every(() => { if (document.visibilityState === 'visible') loadMarkets(); }, 60 * 1000);
  openStream();
  every(pollServices, 30 * 1000);
  // The server keeps each feed 10 minutes; this also turns the page over at midnight.
  every(() => { if (document.visibilityState === 'visible') loadCalendar(); }, 5 * 60 * 1000);
}

tick();
setInterval(tick, 1000);
restoreArt(); // before boot's API calls, so the first paint already has the painting
restore();
boot();
