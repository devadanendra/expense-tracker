import * as store from '../store.js';
import { createCalc } from '../calc.js';
import { formatNum } from '../money.js';
import { OTHER_ID } from '../categories.js';
import { NOTE_MAX } from '../csv.js';
import { icon } from '../icons.js';
import { esc, chip, localISO, shortDate } from './home.js';
import { eatNextClick } from './frequent.js';

const OP_LABELS = { AC: 'Clear', '÷': 'Divide', '×': 'Multiply', back: 'Backspace', '-': 'Minus', '+': 'Plus' };
const FACES = { back: icon('backspace'), '-': '−' };
const KEY_MAP = { Backspace: 'back', '*': '×', '/': '÷' };
const KEYBOARD_KEYS = /^([0-9+\-×÷]|back)$/;

const key = (k) => `<button class="k${OP_LABELS[k] ? ' op' : ''}" type="button" data-k="${k}"${
  OP_LABELS[k] ? ` aria-label="${OP_LABELS[k]}"` : ''}>${FACES[k] ?? k}</button>`;
// The save key spans rows 4-5 of the last column.
const PAD = ['AC', '×', '÷', 'back', '7', '8', '9', '-', '4', '5', '6', '+', '1', '2', '3'].map(key).join('')
  + `<button class="k go" type="button" data-act="save" aria-label="Save">${icon('check')}</button>`
  + ['0', '000'].map(key).join('');

const CLOSE_DRAG = 0.25; // share of the sheet's height a drag must pass to close it
const FLING = 0.5; // px/ms downward that closes it anyway

const nowHHMM = () => new Date().toTimeString().slice(0, 5);
const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return localISO(d); };

let isOpen = false;

// Bottom sheet to add (no expense) or edit/delete an expense. Mounted on <body>, outside the
// view root, so store re-renders of the page underneath leave it alone. Closes by scrim tap,
// drag down, Android back, Escape or the screen-reader Close button; no visible X.
// onDone(saved expense | undefined after delete) runs after a successful write.
export async function openEntrySheet({ expense, onDone } = {}) {
  if (isOpen) return;
  isOpen = true; // blocks a second tap while categories load
  let cats;
  try {
    cats = await store.liveCategories();
  } finally {
    isOpen = false; // set again at mount, so a throw below never leaves the + button dead
  }

  const calc = createCalc();
  if (expense) calc.load(expense.amount);
  const today = localISO();
  const yesterday = daysAgo(1);
  let date = expense?.date ?? today;
  let categoryId = !expense ? cats[0].id
    : cats.some((c) => c.id === expense.categoryId) ? expense.categoryId : OTHER_ID;
  let shown = 0;
  let busy = false;
  let closed = false;
  const opener = document.activeElement;
  // Marks this open's history entries: a {sheet} entry left by a reload or tab restore is not ours.
  const tok = Date.now();
  const behind = [document.getElementById('app'), document.querySelector('.nav')];

  const root = document.createElement('div');
  root.className = 'es';
  root.innerHTML = `<div class="scrim" data-act="close" aria-hidden="true"></div>
  <section class="sheet" role="dialog" aria-modal="true" aria-labelledby="es-title" tabindex="-1">
    <button class="vh" type="button" data-act="close">Close</button>
    <div class="es-head">
      <div class="grab" aria-hidden="true"></div>
      <h2 id="es-title">${expense ? 'Edit expense' : 'New expense'}</h2>
      ${expense ? '<button class="del" type="button" data-act="delete">Delete</button>' : ''}
    </div>
    <div class="es-amt">
      <p class="amtIn num" aria-live="polite"><span class="rp">Rp</span><span class="v"></span></p>
      <p class="expr num"></p>
    </div>
    <div class="es-mid">
      <div class="es-cat">
        <button class="pill" type="button" data-act="cats" aria-expanded="false"><span></span>${icon('chevron-down')}</button>
        <div class="es-cs" role="group" aria-label="Category">${cats.map((c) =>
          `<button type="button" data-cat="${esc(c.id)}" aria-label="${esc(c.name)}">${chip(c)}</button>`).join('')}</div>
      </div>
      <div class="fld">${icon('cal')}<button class="dt" type="button" data-act="cal"></button>
        <input class="dt-input" type="date" max="${today}" tabindex="-1" aria-hidden="true">
        <button class="lnk" type="button" data-date=""></button>
      </div>
      <label class="fld">${icon('note')}<input class="es-note" type="text" maxlength="${NOTE_MAX}" placeholder="Add a note…" aria-label="Note" autocomplete="off"></label>
      <p class="es-err" role="alert" hidden></p>
    </div>
    <div class="pad num">${PAD}</div>
    <div class="cp" hidden>
      <div class="cp-card" role="group" aria-labelledby="cp-title">
        <div class="grab" aria-hidden="true"></div>
        <h3 id="cp-title">Category</h3>
        <div class="cp-grid">${cats.map((c) =>
          `<button class="gc" type="button" data-cat="${esc(c.id)}">${chip(c)}<span class="gl">${esc(c.name)}</span></button>`).join('')}</div>
      </div>
    </div>
  </section>`;

  const $ = (s) => root.querySelector(s);
  const scrim = $('.scrim');
  const sheet = $('.sheet');
  const note = $('.es-note');
  const picker = $('.dt-input');
  const err = $('.es-err');
  const pill = $('.pill');
  const strip = $('.es-cs');
  const panel = $('.cp');
  note.value = expense?.note ?? '';

  function update() {
    const expr = calc.expression();
    const v = calc.value();
    if (v !== null || !expr) shown = v ?? 0; // trailing operator or ÷ 0: keep the last good total
    const text = formatNum(shown);
    const hasOp = /[-+×÷]/.test(expr);
    // Digits are tappable spans (data-pos) so a tap puts the caret there; see the pointerup below.
    const cells = calc.chars();
    const at = calc.caret();
    const mark = (cs) => (at === 0 ? '<i class="cr"></i>' : '') + cs.map((c) => `<span class="ch${c.op ? ' op' : ''}" data-pos="${c.pos}">${esc(c.ch)}</span>${!c.sep && c.pos === at ? '<i class="cr"></i>' : ''}`).join('');
    const editable = !hasOp && cells.length > 0;
    const len = editable ? cells.length : text.length; // an edit's leading zeros take room too
    $('.amtIn .v').innerHTML = editable ? mark(cells) : esc(text);
    $('.amtIn .v').style.fontSize = len > 13 ? '32px' : len > 9 ? '40px' : '';
    $('.expr').innerHTML = hasOp ? mark(cells) : '';
    $('[data-act=save]').disabled = busy || !calc.canSave();
    if (expense) $('[data-act=delete]').disabled = busy;
    for (const b of root.querySelectorAll('[data-cat]')) b.setAttribute('aria-pressed', b.dataset.cat === categoryId);
    const name = cats.find((c) => c.id === categoryId)?.name ?? '';
    $('.pill span').textContent = name;
    pill.setAttribute('aria-label', `Category: ${name}. All categories`);
    $('.dt').textContent = shortDate(date);
    $('.dt').setAttribute('aria-label', `Date: ${shortDate(date)}. Change date`);
    const lnk = $('.lnk');
    lnk.dataset.date = date === today ? yesterday : today;
    lnk.textContent = date === today ? 'Yesterday?' : 'Today?';
  }

  // Scroll the strip so the selected circle sits mid-row.
  function reveal() {
    const b = strip.querySelector('[aria-pressed="true"]');
    if (b) strip.scrollLeft = b.offsetLeft - (strip.clientWidth - b.offsetWidth) / 2;
  }

  const press = (k) => { calc.press(k); update(); };

  async function run(fn, verb, tap) {
    busy = true;
    err.hidden = true;
    update();
    let out;
    try {
      out = await fn();
    } catch (e) {
      console.error(e);
      busy = false;
      err.textContent = `Couldn't ${verb}: ${e.message ?? e}`;
      err.hidden = false;
      return update();
    }
    close();
    // The rest of a burst of taps on Save or Delete must not open the row that was under the sheet.
    if (tap?.detail) eatNextClick(tap);
    onDone?.(out);
  }

  // tap: the click that asked for it; none from the Enter key.
  function save(tap) {
    if (busy || !calc.canSave()) return;
    run(() => store.saveExpense({
      ...(expense && { id: expense.id }),
      amount: calc.value(),
      categoryId,
      date,
      time: expense?.time ?? nowHHMM(),
      note: note.value.trim(),
    }), 'save', tap);
  }

  function remove(tap) {
    if (busy) return;
    run(() => store.deleteExpense(expense.id), 'delete', tap);
  }

  // Category panel: its own history entry, so Android back closes the panel, not the sheet.
  function showPanel(on) {
    if (panel.hidden === !on) return;
    panel.hidden = !on;
    pill.setAttribute('aria-expanded', on);
    for (const el of sheet.children) if (el !== panel) el.inert = on;
    (on ? panel.querySelector('[aria-pressed="true"]') : pill).focus();
  }
  function openPanel() {
    showPanel(true);
    history.pushState({ sheet: tok, panel: 1 }, '');
  }
  function closePanel() {
    showPanel(false);
    if (history.state?.sheet === tok && history.state.panel) history.back();
  }

  function close(fromPopstate) {
    if (closed) return;
    closed = true;
    isOpen = false;
    root.remove();
    removeEventListener('popstate', onPop);
    document.removeEventListener('keydown', onKey);
    for (const el of behind) el.inert = false;
    if (!fromPopstate && history.state?.sheet === tok) history.go(history.state.panel ? -2 : -1);
    if (opener?.isConnected) opener.focus();
  }

  // Back from the panel's entry lands on the sheet's own: only the panel closes.
  const onPop = () => (history.state?.sheet === tok ? showPanel(false) : close(true));

  function onKey(e) {
    if (e.target === note || e.target === picker || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (panel.hidden) close();
      else closePanel();
    } else if (!panel.hidden) {
      return; // the category panel covers the keypad
    } else if (e.key === 'Enter') {
      if (e.target.closest?.('button')) return; // keyboard users activating a focused button
      e.preventDefault();
      save();
    } else {
      const k = KEY_MAP[e.key] ?? e.key;
      if (!KEYBOARD_KEYS.test(k)) return;
      e.preventDefault();
      press(k);
    }
  }

  root.addEventListener('click', (ev) => {
    if (ev.target === panel) return closePanel(); // dimmed sheet around the category card
    const el = ev.target.closest('[data-act], [data-k], [data-cat], [data-date]');
    if (!el || el.disabled) return;
    // A tap or mouse click hands focus back to the sheet, so physical keys (Enter) keep working.
    if (ev.detail) sheet.focus({ preventScroll: true });
    const { act, k, cat, date: d } = el.dataset;
    if (k) return press(k);
    if (cat) {
      categoryId = cat;
      update();
      if (!panel.hidden) closePanel();
      return reveal();
    }
    if (d) date = d;
    switch (act) {
      case 'close': return close();
      case 'save': return save(ev);
      case 'delete': return remove(ev);
      case 'cats': return openPanel();
      case 'cal':
        picker.value = date;
        try { picker.showPicker(); } catch { picker.focus(); picker.click(); }
        return;
    }
    update();
  });
  picker.addEventListener('change', () => {
    if (!picker.value) return;
    date = picker.value;
    update();
  });

  // Drag down to close, from the grabber, title and amount only (never the keypad, strip or
  // inputs). The sheet follows the finger and the scrim fades with it; on release it closes
  // past CLOSE_DRAG of its height or on a downward fling, else springs back (CSS transition;
  // prefers-reduced-motion makes both instant).
  let drag = null;
  function follow(dy) {
    sheet.style.transform = dy ? `translateY(${dy}px)` : '';
    scrim.style.opacity = dy ? Math.max(0, 1 - dy / sheet.offsetHeight) : '';
  }
  sheet.addEventListener('pointerdown', (e) => {
    if (drag || busy || !e.isPrimary || e.button > 0 || !e.target.closest('.es-head, .es-amt') || e.target.closest('button')) return;
    drag = { amt: !!e.target.closest('.es-amt'), id: e.pointerId, x0: e.clientX, y0: e.clientY, y: e.clientY, t: e.timeStamp, v: 0 };
    sheet.setPointerCapture(e.pointerId);
    root.classList.add('drag');
  });
  // Only the dragging pointer counts: a second finger tapping a key must not end the drag.
  sheet.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (e.timeStamp > drag.t) drag.v = (e.clientY - drag.y) / (e.timeStamp - drag.t);
    drag.y = e.clientY;
    drag.t = e.timeStamp;
    follow(Math.max(0, e.clientY - drag.y0));
  });
  function release(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const dy = Math.max(0, e.clientY - drag.y0);
    // A fling needs a recent fast move and some distance, so a tap's jitter never closes.
    const fling = drag.v > FLING && e.timeStamp - drag.t < 100 && dy > 16;
    const tap = drag.amt && e.type === 'pointerup' && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 10;
    drag = null;
    root.classList.remove('drag');
    // A tap on the amount (the pointer is captured, so no click reaches the digit): put the caret
    // after the tapped digit, so Backspace removes it. A tap on the empty area goes back to the end.
    if (tap) {
      const hit = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-pos]');
      calc.setCaret(hit ? Number(hit.dataset.pos) : Infinity);
      return update();
    }
    if (e.type === 'pointerup' && (dy > sheet.offsetHeight * CLOSE_DRAG || fling)) {
      follow(sheet.offsetHeight);
      setTimeout(close, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 200);
    } else {
      follow(0);
    }
  }
  sheet.addEventListener('pointerup', release);
  sheet.addEventListener('pointercancel', release);

  update();
  isOpen = true;
  document.body.append(root);
  for (const el of behind) el.inert = true;
  history.pushState({ sheet: tok }, '');
  addEventListener('popstate', onPop);
  document.addEventListener('keydown', onKey);
  reveal();
  sheet.focus();
}
