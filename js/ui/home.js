import * as store from '../store.js';
import { inMonth, total, byDay, dailyStrip, compareToLastMonth } from '../stats.js';
import { formatNum, formatRp } from '../money.js';
import { DEFAULT_CATEGORIES, OTHER_ID, emoji } from '../categories.js';
import { icon } from '../icons.js';
import { openEntry, startRestore, render } from '../app.js';
import { installCardVisible, dismissInstallCard } from '../install.js';
import { install, openPassphrase } from './settings.js';
import { bindRowHold } from './row-hold.js';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const FALLBACK_CAT = DEFAULT_CATEGORIES.find((c) => c.id === OTHER_ID);

const pad = (n) => String(n).padStart(2, '0');
const parts = (iso) => iso.split('-').map(Number);

// --- date helpers (local time; exported for tests) ---

export const localISO = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export function shiftMonth(ym, n) {
  const [y, m] = parts(ym);
  return localISO(new Date(y, m - 1 + n, 1)).slice(0, 7);
}

export const monthTitle = (ym) => `${MONTHS[parts(ym)[1] - 1]} ${parts(ym)[0]}`;

export function dayLabel(iso, todayISO, withYear = false) {
  const [y, m, d] = parts(iso);
  const day = `${DAYS[new Date(y, m - 1, d).getDay()]} ${d}`;
  if (iso === todayISO) return `Today · ${day}`;
  const [ty, tm, td] = parts(todayISO);
  if (iso === localISO(new Date(ty, tm - 1, td - 1))) return `Yesterday · ${day}`;
  return `${day} ${MONTHS[m - 1].slice(0, 3)}${withYear ? ` ${y}` : ''}`;
}

// Entry sheet date row: '2026-10-16' -> '16 Oct 2026'.
export const shortDate = (iso) => `${parts(iso)[2]} ${MONTHS[parts(iso)[1] - 1].slice(0, 3)} ${parts(iso)[0]}`;

// How a toast names the day an expense went to: nothing for today.
export function forDay(iso, todayISO = localISO()) {
  if (iso === todayISO) return '';
  const [y, m, d] = parts(todayISO);
  return iso === localISO(new Date(y, m - 1, d - 1)) ? ' for yesterday' : ` for ${shortDate(iso)}`;
}

export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// A synced category color goes into style=""; anything but a hex color could smuggle extra CSS (url() beacons).
export const safeColor = (c) => (/^#[0-9a-f]{3,8}$/i.test(c) ? c : '#8a8178');

// Category emoji on a pastel tint of its color (.chip in styles.css). Hidden from screen
// readers: the category name sits next to it.
export const chip = (c) => `<span class="chip" style="--c:${safeColor(c.color)}" aria-hidden="true">${emoji(c.icon)}</span>`;

// --- pieces ---

function compareLine(expenses, ym, today) {
  if (ym !== today.slice(0, 7)) return '';
  const { diff } = compareToLastMonth(expenses, today);
  if (diff < 0) return `<b class="good">↓ ${formatRp(-diff)}</b> vs last month`;
  if (diff > 0) return `↑ ${formatRp(diff)} vs last month`;
  return '';
}

function strip(expenses, ym, today) {
  const days = dailyStrip(expenses, ym);
  const max = Math.max(...days);
  const bars = days.map((v, i) => {
    const iso = `${ym}-${pad(i + 1)}`;
    if (iso > today) return '<i class="f"></i>';
    const h = v ? Math.max(18, Math.round((v / max) * 100)) : 6; // small days stay visibly above zero
    return `<i${iso === today ? ' class="t"' : ''} style="height:${h}%"></i>`;
  }).join('');

  // Scale: month start and end, plus "Today" under today's bar (replacing an edge label it would hit).
  const mon = MONTHS[parts(ym)[1] - 1].slice(0, 3);
  const n = days.length;
  const d = ym === today.slice(0, 7) ? parts(today)[2] : 0;
  const nearStart = d && d <= 4;
  const nearEnd = d && d > n - 4;
  let todayTag = '';
  if (d) {
    const pos = nearStart ? 'left:0' : nearEnd ? 'right:0' : `left:${(((d - 0.5) / n) * 100).toFixed(2)}%;transform:translateX(-50%)`;
    todayTag = `<span class="sc-today" style="${pos}">Today</span>`;
  }
  return `<div class="strip" aria-hidden="true">${bars}</div>
    <div class="sc" aria-hidden="true"><span>${nearStart ? '' : `${mon} 1`}</span>${todayTag}<span>${nearEnd ? '' : `${mon} ${n}`}</span></div>`;
}

export const catOf = (cats, id) => cats.get(id) ?? FALLBACK_CAT;

// sub replaces the category line under the note (largest-first adds the day to it).
function row(e, cats, sub = e.note ? esc(catOf(cats, e.categoryId).name) : '') {
  const c = catOf(cats, e.categoryId);
  return `<button class="row" type="button" data-id="${esc(e.id)}">
    ${chip(c)}
    <span class="mid"><span class="t1">${esc(e.note || c.name)}</span>${sub ? `<span class="t2">${sub}</span>` : ''}</span>
    <span class="amt num">${formatNum(e.amount)}</span>
  </button>`;
}

const restoreCard = () => `<div class="card restore">
    <div class="ring">${icon('cloud')}</div>
    <h2>Restore your data</h2>
    <p>Have a Google Sheet backup? Restore it in two taps.</p>
    <div class="btns">
      <button class="btn primary" type="button" data-act="restore">Restore</button>
      <button class="btn" type="button" data-act="fresh">Start fresh</button>
    </div>
  </div>`;

// What home says about a backup that is not working, or null. A wrong passphrase needs the owner, so
// it shows at once. Anything else retries by itself and shows only once attempts a day apart failed
// with no success between them: offline spells, or a failure right before days of not opening the
// app, stay quiet.
const DAY = 86400000;
export function backupTrouble(meta, now = Date.now()) {
  if (!meta.linked) return { text: 'Not backed up', action: 'Turn on', connect: true };
  if (meta.lastError === 'auth') return { text: 'Backup stopped: wrong passphrase', action: 'Fix', connect: true };
  if (!meta.lastError || !meta.failingSince || meta.failedAt - meta.failingSince < DAY) return null;
  const days = Math.max(1, Math.floor((now - meta.failingSince) / DAY));
  return { text: `Backup failing for ${days} day${days === 1 ? '' : 's'}`, action: 'Check', connect: false };
}

// Connecting has its own form; for the rest the sync row in Settings says why and retries.
function backupWarning({ text, action, connect }) {
  const inner = `${icon('cloud')}<span>${text}</span><b>${action}</b>`;
  return connect ? `<button class="bk" type="button" data-act="connect">${inner}</button>` : `<a class="bk" href="#/settings">${inner}</a>`;
}

const installCard = () => `<div class="card install">
    <h2>Install Expense Tracker</h2>
    <p>One tap from your home screen, and your data stays protected.</p>
    <div class="btns">
      <button class="btn primary" type="button" data-act="install">Install</button>
      <button class="btn" type="button" data-act="later">Not now</button>
    </div>
  </div>`;

// Expenses grouped by day, newest first, as home lists them. label(date) names each day.
export const dayGroups = (expenses, cats, label) => byDay(expenses).map((g) => `<h2 class="dh"><span>${label(g.date)}</span><span class="num">${formatRp(g.total)}</span></h2>
      <div class="lst">${g.items.map((e) => row(e, cats)).join('')}</div>`).join('');

// Expenses by amount, largest first (smallest with asc); ties newest first either way.
export const byAmount = (expenses, asc = false) => [...expenses]
  .sort((a, b) => (asc ? a.amount - b.amount : b.amount - a.amount) || `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`));

// One list by amount, each row naming its day: Today, Yesterday, Sun 11 Oct.
const ranked = (expenses, cats, today, asc) => `<div class="lst">${byAmount(expenses, asc).map((e) => row(e, cats,
  [e.note && esc(catOf(cats, e.categoryId).name), dayLabel(e.date, today).split(' · ')[0]].filter(Boolean).join(' · '))).join('')}</div>`;

// Sort row atop the list: the order on show, and a tap steps newest -> largest -> smallest -> newest.
const SORTS = {
  date: { next: 'desc', icon: 'sort', label: 'Newest first' },
  desc: { next: 'asc', icon: 'sort-desc', label: 'Largest first' },
  asc: { next: 'date', icon: 'sort-asc', label: 'Smallest first' },
};
const sortRow = (sort) => `<button class="srt" type="button" data-act="sort" aria-label="${SORTS[sort].label}. Tap for ${SORTS[SORTS[sort].next].label.toLowerCase()}"${sort === 'date' ? '' : ' aria-pressed="true"'}>
    <span>${SORTS[sort].label}</span><span class="srt-i">${icon(SORTS[sort].icon)}</span>
  </button>`;

export const emptyMonth = () => `<div class="empty">
    <div class="ring">${icon('inbox')}</div>
    <h2>No expenses yet</h2>
    <p>Tap + to log your first one.</p>
  </div>`;

// Month title + picker, month total and prev/next: top of the home and reports headers.
// Wire it with bindMonth().
export function monthHeader(ym, amount, actions = '') {
  const current = ym === localISO().slice(0, 7);
  const title = monthTitle(ym);
  return `<div class="top">
      <div class="mo">
        <h1><button class="mo-title" type="button" data-act="now"${current ? '' : ` aria-label="${title}, go to current month"`}>${title}</button></h1>
        <button class="mo-pick" type="button" data-act="pick" aria-label="Choose month">${icon('chevron-down')}</button>
        <input class="mo-input" type="month" value="${ym}" tabindex="-1" aria-hidden="true">
      </div>
      ${actions}
    </div>
    <div class="sum">
      <div>
        <p class="lbl">${current ? 'Spent this month' : `Spent in ${MONTHS[parts(ym)[1] - 1]}`}</p>
        <p class="big num"><span class="rp">Rp</span>${formatNum(amount)}</p>
      </div>
      <div class="step">
        <button class="ib" id="mo-prev" type="button" data-act="prev" aria-label="Previous month">${icon('chevron-left')}</button>
        <button class="ib" id="mo-next" type="button" data-act="next" aria-label="Next month">${icon('chevron-right')}</button>
      </div>
    </div>`;
}

// On a new month, take a page still on the old current month along; any other month was picked by
// the owner and stays. Runs before every render and every pick, so a pick is never mistaken for it.
export function rollMonth(state, now = localISO().slice(0, 7)) {
  if (state.ym === state.realYm) state.ym = now;
  state.realYm = now;
}

export function bindMonth(root, state) {
  const go = (next) => { rollMonth(state); state.ym = next; render(); };
  const picker = root.querySelector('.mo-input');
  picker.addEventListener('change', () => { if (picker.value) go(picker.value); });
  root.addEventListener('click', (ev) => {
    switch (ev.target.closest('[data-act]')?.dataset.act) {
      case 'now': return go(localISO().slice(0, 7));
      case 'prev': return go(shiftMonth(state.ym, -1));
      case 'next': return go(shiftMonth(state.ym, 1));
      case 'pick': try { picker.showPicker(); } catch { picker.focus(); picker.click(); }
    }
  });
}

// --- view ---

export async function renderHome(root, state) {
  const [all, categories, meta] = await Promise.all([
    store.liveExpenses(), store.liveCategories(), store.getMeta(),
  ]);
  const today = localISO();
  const { ym } = state;
  const month = inMonth(all, ym);
  const cats = new Map(categories.map((c) => [c.id, c]));

  // Shown until linked, even with entries: says on home that nothing is backed up.
  const restore = !meta.linked && !state.restoreDismissed ? restoreCard() : '';
  const nudge = !restore && installCardVisible() ? installCard() : ''; // the restore card wins
  const card = restore || nudge;
  // Unlinked, only once the restore card is dismissed ("Start fresh") and there is something to lose.
  const trouble = meta.linked || (!restore && all.length) ? backupTrouble(meta) : null;
  const warn = trouble ? backupWarning(trouble) : '';
  const list = state.homeSort === 'date' ? dayGroups(month, cats, (d) => dayLabel(d, today)) : ranked(month, cats, today, state.homeSort === 'asc');
  const body = warn + (month.length ? card + sortRow(state.homeSort) + list : restore || nudge + emptyMonth());

  root.innerHTML = `<header class="hd">
    ${monthHeader(ym, total(month), `<div class="acts">
        <a class="ib" href="#/search" aria-label="Search">${icon('search')}</a>
        <a class="ib" href="#/settings" aria-label="Settings">${icon('gear')}</a>
      </div>`)}
    <p class="vs">${compareLine(all, ym, today) || '&nbsp;'}</p>
    ${strip(all, ym, today)}
  </header>
  <section class="body">${body}</section>`;

  bindMonth(root, state);
  bindRowHold(root, (id) => month.find((e) => e.id === id));
  root.addEventListener('click', (ev) => {
    const el = ev.target.closest('[data-act], [data-id]');
    if (!el) return;
    if (el.dataset.id) return openEntry(month.find((e) => e.id === el.dataset.id));
    switch (el.dataset.act) {
      case 'sort': state.homeSort = SORTS[state.homeSort].next; return render();
      case 'restore': return startRestore();
      case 'fresh': state.restoreDismissed = true; return render();
      case 'connect': return openPassphrase('connect');
      case 'install': return install();
      case 'later': dismissInstallCard(); return render();
    }
  });
}
