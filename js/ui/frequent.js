import * as store from '../store.js';
import { quickPicks } from '../stats.js';
import { formatNum } from '../money.js';
import { icon } from '../icons.js';
import { esc, chip, localISO, forDay } from './home.js';
import { toast } from './settings.js';

const RADIUS = 130; // px from the + button's centre up to the top item's centre
const LIT = 41; // px radius of a circle under the finger, with its ring (28 + 6, ×1.2 in styles.css)
const REACH = 48; // px around a circle's centre that still selects it while sliding
const TWICE = 48; // px between the taps of a double tap, or a longer burst, at most

let isOpen = false;

// Lifting a held finger can still fire a click at whatever is under it (the ×, the dim, a list
// row once the arc closes): swallow the one that follows. After a tap that closed a sheet, pass its
// click: then only clicks near it are swallowed, the rest of a double tap or a longer burst, until
// one lands elsewhere or none has come for 400 ms.
export function eatNextClick(tap) {
  const eat = (e) => {
    if (tap && Math.hypot(e.clientX - tap.clientX, e.clientY - tap.clientY) > TWICE) return;
    e.stopPropagation();
    e.preventDefault();
    if (tap) eatNextClick(tap);
  };
  document.addEventListener('click', eat, { capture: true, once: true });
  setTimeout(() => document.removeEventListener('click', eat, true), 400);
}

// Repeated expenses fanned out in an arc over the + button, opened by holding it. Keep the finger
// down, slide onto one and let go, or let go anywhere and tap one; a menu then asks for the day
// (Today, Yesterday or any date) and adds it. A toast offers Undo. × , the dim, Android back and Escape close it. pointerId is the holding
// pointer (none when opened from the keyboard).
export async function openFrequent({ plus, pointerId }) {
  if (isOpen) return;
  isOpen = true;
  // A finger lifted while the picks load leaves the arc open for tapping.
  let lifted = false;
  const early = (e) => {
    if (e.pointerId !== pointerId) return;
    lifted = true;
    eatNextClick();
  };
  if (pointerId != null) {
    document.addEventListener('pointerup', early);
    document.addEventListener('pointercancel', early);
  }
  const today = localISO();
  let cats;
  let picks;
  try {
    [cats, picks] = await Promise.all([store.liveCategories(), store.liveExpenses().then((all) => quickPicks(all, today, 8))]);
  } catch (e) {
    isOpen = false;
    throw e;
  } finally {
    document.removeEventListener('pointerup', early);
    document.removeEventListener('pointercancel', early);
  }
  if (lifted) pointerId = undefined;
  picks = picks.filter((p) => cats.some((c) => c.id === p.categoryId)).slice(0, 5);
  const label = (p) => p.note || cats.find((c) => c.id === p.categoryId).name;
  const tok = Date.now();
  const yesterday = (() => { const d = new Date(); d.setDate(d.getDate() - 1); return localISO(d); })();
  const weekday = (iso) => { const d = new Date(`${iso}T12:00`); return `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${d.getDate()}`; };
  const when = (iso, name, ic, day = weekday(iso)) => `<button type="button" role="menuitem" data-when="${iso}">
    <span class="ic">${icon(ic)}</span><span class="t1">${name}</span>${day ? `<span class="t2">${day}</span>` : ''}</button>`;
  // The tip names the pick under a sliding finger; at rest it shows only when there is nothing to pick.
  const hint = picks.length ? '' : 'Expenses you add more than once show up here.';

  // Fan in an arc over the + centre, the strongest habit straight above it and the rest alternating
  // outwards (left, right, ...). Each item has a column of its own, `gap` wide, so no circle covers
  // a neighbour's name; four or more spread out to the screen's sides for it.
  const box = plus.getBoundingClientRect();
  const cx = box.left + box.width / 2;
  const cy = box.top + box.height / 2;
  const reach = picks.length < 4 ? 113 : Math.min(cx - LIT - 1, 152);
  const gap = picks.length < 2 ? Infinity : (2 * reach) / (picks.length - 1);
  const slots = picks.map((_, i) => (picks.length < 2 ? 0 : i * gap - reach))
    .sort((a, b) => Math.abs(a) - Math.abs(b) || a - b);
  const at = (i) => [cx + slots[i], cy - RADIUS + (RADIUS / 2) * (slots[i] / reach) ** 2];
  // Widest label that stays clear of its neighbours, lit ones too, and on screen when lit itself.
  const wide = Math.min(2 * (gap - LIT), gap - 8, ((cx - reach) * 2) / 1.2 - 4, 100);

  const root = document.createElement('div');
  root.className = 'fq';
  root.style.setProperty('--w', `${wide}px`);
  root.innerHTML = `<div class="fq-dim" aria-hidden="true"></div>
  <div class="fq-tip" aria-live="polite" style="bottom:${innerHeight - cy + RADIUS + 72}px"${hint ? '' : ' hidden'}>${hint}</div>
  <div class="fq-menu" role="menu" aria-label="Add for" hidden></div>
  <input class="dt-input" type="date" max="${today}" tabindex="-1" aria-hidden="true">
  <div role="menu" aria-label="Frequent expenses">${picks.map((p, i) => {
    const [x, y] = at(i);
    return `<button class="fq-it" type="button" role="menuitem" data-pick="${i}" style="left:${x}px;top:${y}px;--d:${i * 25}ms"
      aria-label="${esc(label(p))}, Rp ${formatNum(p.amount)}">${chip(cats.find((c) => c.id === p.categoryId))}<span class="fq-l"><span class="t1">${esc(label(p))}</span><span class="num">${formatNum(p.amount)}</span></span></button>`;
  }).join('')}</div>
  <button class="fq-x" type="button" aria-label="Close" style="left:${cx}px;top:${cy}px">${icon('plus')}</button>`;
  const tip = root.querySelector('.fq-tip');
  const items = [...root.querySelectorAll('.fq-it')];
  const picker = root.querySelector('.dt-input');
  const menu = root.querySelector('.fq-menu');

  let active = null;
  let chosen = null; // the pick waiting for its date
  function select(el) {
    if (el === active || chosen) return;
    active?.classList.remove('on');
    active = el;
    el?.classList.add('on');
    if (el) navigator.vibrate?.(5);
    const p = el && picks[el.dataset.pick];
    tip.innerHTML = p ? `${esc(label(p))}<span class="num">Rp ${formatNum(p.amount)}</span>` : hint;
    tip.hidden = !tip.innerHTML;
  }
  // Keep the pick lit, blur the rest and open the day menu above it.
  function choose(el) {
    active?.classList.remove('on');
    active = el;
    el.classList.add('on');
    chosen = picks[el.dataset.pick];
    root.classList.add('choosing');
    menu.innerHTML = `<p class="fq-mh">${esc(label(chosen))}<span class="num">Rp ${formatNum(chosen.amount)}</span></p>
      ${when(today, 'Today', 'sun')}${when(yesterday, 'Yesterday', 'history')}${when('', 'Pick a date…', 'cal', '')}`;
    // Glide (.choosing transition) to the arc's top slot, centred under the menu, ~16px below it.
    el.style.left = `${innerWidth / 2}px`;
    el.style.top = `${cy - RADIUS}px`;
    menu.style.bottom = `${innerHeight - cy + RADIUS + 74}px`;
    menu.hidden = false;
    menu.querySelector('[data-when]').focus({ preventScroll: true });
  }
  const nearest = (x, y) => items.find((el) => Math.hypot(x - parseFloat(el.style.left), y - parseFloat(el.style.top)) <= REACH);

  async function add(p, date) {
    try {
      const saved = await store.saveExpense({
        amount: p.amount, categoryId: p.categoryId, note: p.note,
        date, time: new Date().toTimeString().slice(0, 5),
      });
      toast(` · Rp ${formatNum(p.amount)} added${forDay(date)}`, {
        label: 'Undo', run: () => store.deleteExpense(saved.id).catch((e) => console.error(e)),
      }, label(p));
    } catch (e) {
      console.error(e);
      toast(`Couldn't add: ${e.message ?? e}`);
    }
  }

  function close(fromPopstate) {
    if (!isOpen) return;
    isOpen = false;
    root.remove();
    removeEventListener('popstate', onPop);
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    document.removeEventListener('pointercancel', onUp);
    if (!fromPopstate && history.state?.freq === tok) history.back();
    plus.focus({ preventScroll: true });
  }
  const onPop = () => close(true);
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    close();
  };
  // The finger that opened the arc: slide to select, lift to choose it. Lifting on nothing leaves it open.
  const onMove = (e) => e.pointerId === pointerId && select(nearest(e.clientX, e.clientY));
  const onUp = (e) => {
    if (e.pointerId !== pointerId) return;
    pointerId = undefined;
    eatNextClick();
    const el = e.type === 'pointerup' && active;
    select(null);
    if (el) choose(el);
  };

  function addOn(date) {
    const p = chosen;
    close();
    add(p, date);
  }
  root.addEventListener('click', (ev) => {
    const when = ev.target.closest('[data-when]');
    if (when?.dataset.when) return addOn(when.dataset.when);
    if (when) {
      picker.value = today;
      try { picker.showPicker(); } catch { picker.focus(); picker.click(); }
      return;
    }
    if (ev.target.closest('.fq-menu')) return;
    const el = ev.target.closest('[data-pick]');
    if (el) return choose(el);
    close(); // × or the dim
  });
  picker.addEventListener('change', () => picker.value && addOn(picker.value));

  document.body.append(root);
  // An amount never gets cut: one too wide for its column (100 million and up, on a narrow phone) shrinks.
  for (const el of root.querySelectorAll('.fq-l .num')) {
    if (el.offsetWidth > wide) el.style.fontSize = `${(11 * wide) / el.offsetWidth}px`;
  }
  history.pushState({ freq: tok }, '');
  addEventListener('popstate', onPop);
  document.addEventListener('keydown', onKey, true);
  if (pointerId != null) {
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onUp);
  } else {
    (items[0] ?? root.querySelector('.fq-x')).focus({ preventScroll: true });
  }
}
