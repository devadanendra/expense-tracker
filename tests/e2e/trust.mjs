// Drives saving, deleting with Undo, and stopping a restore in headless Chromium against a fake
// Sheet, checking the stored data as well as the screen. Prints a line per check, exits 1 on a failure.
// Usage: NODE_PATH=$(npm root -g) node tests/e2e/trust.mjs [baseUrl], with the repo root served
// (e.g. python3 -m http.server 8765). require, unlike import, honors NODE_PATH.
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');

const BASE = process.argv[2] ?? 'http://localhost:8765/';
const URL_ = 'https://script.google.com/macros/s/AKfyTEST_123-x/exec';
const SIZE = { width: 412, height: 915 };
const STRAY = 450; // a toast button ignores its first 400 ms

let bad = 0;
const check = (name, ok, got) => {
  if (!ok) bad++;
  console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok ? '' : `  got ${JSON.stringify(got)}`}`);
};
const same = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), got);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const now = new Date();
const today = iso(now);
const yesterday = iso(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
const lastMonth = `${iso(new Date(now.getFullYear(), now.getMonth() - 1, 1)).slice(0, 7)}-10`;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const title = (day) => `${MONTHS[day.slice(5, 7) - 1]} ${day.slice(0, 4)}`;
const short = (day) => `${Number(day.slice(8))} ${MONTHS[day.slice(5, 7) - 1].slice(0, 3)} ${day.slice(0, 4)}`;

const expense = (id, date, extra = {}) => ({
  id, amount: 12000, categoryId: 'cat-food', date, time: '10:00', note: id, createdAt: 1, updatedAt: 1000, deleted: false, ...extra,
});

const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });

// Runs in the page before the app: logs every toast, and gives the checks a way in at exact moments.
function inPage() {
  window.__toasts = [];
  let last = '';
  new MutationObserver(() => {
    const text = document.querySelector('.toast')?.textContent ?? '';
    if (text && text !== last) window.__toasts.push(text);
    last = text;
  }).observe(document, { childList: true, subtree: true, characterData: true });
  const { json } = Response.prototype;
  Response.prototype.json = async function () { // __onReply: the reply is in hand, the app has not seen it
    const data = await json.call(this);
    window.__onReply?.();
    return data;
  };
  const { timeout } = AbortSignal;
  AbortSignal.timeout = (ms) => timeout.call(AbortSignal, window.__timeoutMs ?? ms);
  const { put } = IDBObjectStore.prototype;
  IDBObjectStore.prototype.put = function (...a) {
    if (window.__failPut === this.name) throw new Error('disk full');
    return put.apply(this, a);
  };
  const openDB = () => new Promise((ok, no) => {
    const r = indexedDB.open('expense-tracker');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
  window.__read = async () => {
    const db = await openDB();
    const tx = db.transaction(['expenses', 'categories', 'meta', 'outbox']);
    const all = (s) => new Promise((ok) => { const r = tx.objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const [expenses, categories, [meta], outbox] = await Promise.all(['expenses', 'categories', 'meta', 'outbox'].map(all));
    db.close();
    return { expenses, categories, meta, outbox };
  };
  window.__seed = async (recs) => {
    const db = await openDB();
    const tx = db.transaction('expenses', 'readwrite');
    for (const r of recs) tx.objectStore('expenses').put(r);
    await new Promise((ok) => { tx.oncomplete = ok; });
    db.close();
  };
  // Holds the outbox store, so a restore stands still between its first write and its last.
  window.__lock = async () => {
    const db = await openDB();
    const os = db.transaction('outbox', 'readwrite').objectStore('outbox');
    window.__locked = true;
    const spin = () => { if (window.__locked) os.get('x').onsuccess = spin; else db.close(); };
    spin();
  };
}

// A phone with these expenses, and its Sheet: { recs, ops, wait: a promise replies wait for }.
async function phone({ local = [], recs = [], size = SIZE } = {}) {
  const ctx = await browser.newContext({ viewport: size, hasTouch: true, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => { errors.push(`dialog: ${d.message()}`); d.dismiss(); });
  await page.route((u) => !u.href.startsWith(BASE) && u.hostname !== 'script.google.com', (r) => r.abort()); // fonts
  const sheet = { recs: new Map(recs.map((r) => [r.id, r])), ops: [], wait: null };
  await page.route('https://script.google.com/**', async (route) => {
    const body = JSON.parse(route.request().postData());
    sheet.ops.push(body.op);
    await sheet.wait;
    const list = [...sheet.recs.values()];
    let out = { ok: true };
    if (body.pass !== 'secret') out = { ok: false, error: 'auth' };
    else if (body.op === 'count') out.expenses = list.filter((e) => !e.deleted).length;
    else if (body.op === 'pull') Object.assign(out, { expenses: list, categories: [] });
    else for (const e of body.expenses) if (e.updatedAt > (sheet.recs.get(e.id)?.updatedAt ?? 0)) sheet.recs.set(e.id, e);
    // A stopped request has nobody to answer.
    await route.fulfill({ json: out, headers: { 'access-control-allow-origin': '*' } }).catch(() => {});
  });
  await page.addInitScript(inPage);
  await page.goto(BASE);
  await page.waitForSelector('.view');
  if (local.length) {
    await page.evaluate((r) => window.__seed(r), local);
    await page.reload();
    await page.waitForSelector('.view .row');
  }
  const p = {
    page, sheet, errors,
    read: () => page.evaluate(() => window.__read()),
    toasts: () => page.evaluate(() => window.__toasts),
    toast: () => page.locator('.toast').textContent({ timeout: 200 }).catch(() => ''),
    month: () => page.locator('.mo-title').textContent(),
    seen: (text) => page.waitForFunction((t) => window.__toasts.some((x) => x.startsWith(t)), text, { timeout: 3000 }).then(() => true, () => false),
    type: async (keys) => { for (const k of keys) await page.locator(`.es [data-k="${k}"]`).click(); },
    save: async () => { await page.locator('.es [data-act=save]').click(); },
    add: async () => { await page.locator('.nav .p').click(); await page.waitForSelector('.es .sheet'); await sleep(260); },
    edit: async (id) => { await page.locator(`.row[data-id="${id}"]`).click(); await page.waitForSelector('.es .sheet'); await sleep(260); },
    setDate: (d) => page.locator('.es .dt-input').evaluate((el, v) => { el.value = v; el.dispatchEvent(new Event('change')); }, d),
    mid: async (sel) => { const b = await page.locator(sel).first().boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; },
    tap: (at) => page.touchscreen.tap(...at),
    closed: () => page.waitForFunction(() => !document.querySelector('.es')),
    toastButton: async () => { await sleep(STRAY); await page.locator('.toast button').click({ timeout: 2000 }); },
    end: async (name) => {
      same(`${name}: history is clean and no page error or browser dialog`, [await page.evaluate(() => history.state), errors], [null, []]);
      await ctx.close();
    },
  };
  return p;
}

// --- 1. Every save says so ---

{
  const p = await phone({ local: [expense('old', lastMonth), expense('now', today)] });
  await p.add();
  await p.type(['2', '5', '000']);
  await p.save();
  check('add, month on show: toast', await p.seen('Rp 25.000 added'), await p.toasts());
  same('add, month on show: no day, no View', await p.toast(), 'Rp 25.000 added');
  same('add: stored once', (await p.read()).expenses.filter((e) => e.amount === 25000).length, 1);

  await p.add();
  await p.type(['7', '000']);
  await p.page.locator('.es .lnk').click();
  await p.save();
  const elsewhere = yesterday.slice(0, 7) !== today.slice(0, 7);
  check('add for yesterday: toast names it', await p.seen(`Rp 7.000 added for yesterday${elsewhere ? 'View' : ''}`), await p.toasts());

  await p.page.locator('#mo-prev').click();
  await p.page.waitForFunction((t) => document.querySelector('.mo-title').textContent === t, title(lastMonth));
  await p.add();
  await p.type(['3', '1', '000']);
  await p.page.locator('.es [data-act=save]').dblclick();
  check('add from another month: toast with View', await p.seen('Rp 31.000 addedView'), await p.toasts());
  await sleep(300);
  same('double tap on Save: one expense, View not pressed', [(await p.read()).expenses.filter((e) => e.amount === 31000).length, await p.month()], [1, title(lastMonth)]);
  await p.add();
  await p.type(['9', '000']);
  await p.save();
  await p.page.waitForFunction(() => document.querySelector('body > .toast button') && !document.querySelector('.es'));
  await p.page.locator('.toast button').click();
  same('a tap on View the moment it appears does nothing', [await p.month(), await p.toast()], [title(lastMonth), 'Rp 9.000 addedView']);
  await p.toastButton();
  await sleep(150);
  same('View goes to the month of the expense, toast gone', [await p.month(), await p.toast()], [title(today), '']);
  check('View shows the expense', await p.page.locator('.row .amt', { hasText: '31.000' }).isVisible());

  await p.edit('now');
  await p.setDate(lastMonth);
  await p.save();
  check('edit that moves month: toast names the day, with View', await p.seen(`Rp 12.000 saved for ${short(lastMonth)}View`), await p.toasts());
  await p.toastButton();
  await sleep(150);
  same('edit that moves month: View goes there', await p.month(), title(lastMonth));
  check('edit that moves month: the row is there', await p.page.locator('.row[data-id=now]').isVisible());

  await p.edit('now');
  await p.save();
  check('edit in the month on show: no View', await p.seen(`Rp 12.000 saved for ${short(lastMonth)}`), await p.toasts());
  same('edit in the month on show: no View button', await p.page.locator('.toast button').count(), 0);

  await p.page.locator('.nav a[href="#/reports"]').click();
  await p.page.waitForSelector('.rp');
  await p.add();
  await p.type(['4', '000']);
  await p.save();
  await p.seen('Rp 4.000 addedView');
  await p.toastButton();
  await sleep(150);
  same('Reports: View stays on Reports and goes to the month', [await p.month(), await p.page.evaluate(() => location.hash)], [title(today), '#/reports']);
  await p.page.locator('.nav a[href="#/"]').click();
  await sleep(400);
  await p.end('saves');
}
{
  const p = await phone({ local: [expense('old', lastMonth), expense('now', today)] });
  await p.edit('now');
  await p.setDate(lastMonth);
  await p.save();
  await p.seen('Rp 12.000 saved');
  await p.page.locator('a[href="#/settings"]').click();
  await p.page.waitForSelector('.set');
  await p.toastButton();
  await sleep(500);
  same('View after leaving for Settings: back on Transactions, at the month', [await p.month(), await p.page.evaluate(() => location.hash || '#/')], [title(lastMonth), '#/']);
  await p.end('View from Settings');
}
{
  const p = await phone({ local: [expense('a', today), expense('b', today)] });
  await p.edit('a');
  await p.setDate(lastMonth);
  await p.save();
  await p.seen('Rp 12.000 saved');
  await p.page.locator('.row[data-id=b]').click({ button: 'right' });
  await p.page.waitForSelector('.selbar');
  await p.toastButton();
  await sleep(300);
  same('View while selecting: the selection ends', [await p.month(), await p.page.locator('.selbar').count()], [title(lastMonth), 0]);
  await p.end('View while selecting');
}
{
  const p = await phone({ local: [expense('now', today)] });
  await p.add();
  await p.type(['5', '000']);
  await p.page.evaluate(() => { window.__failPut = 'expenses'; });
  await p.save();
  await sleep(300);
  same('failed save: the sheet stays and says why, no toast',
    [await p.page.locator('.es .es-err').textContent(), await p.toasts(), (await p.read()).expenses.length], ["Couldn't save: disk full", [], 1]);
  await p.page.evaluate(() => { window.__failPut = null; });
  await p.save();
  check('failed save: saving again works', await p.seen('Rp 5.000 added'), await p.toasts());
  same('failed save: stored once', (await p.read()).expenses.length, 2);
  await sleep(100);
  await p.end('failed save');
}

// --- 2. Cancel stops a restore or connect ---

const sheetRecs = Array.from({ length: 60 }, (_, i) => expense(`s${i}`, today));

// By touch: a mouse drag ends in a click on the dialog, which closes it at once instead of after 200 ms.
async function dragDown(page, { release = true } = {}) {
  const box = await page.locator('dialog .sh h2').boundingBox();
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x: box.x + 20, y: box.y + y }] });
  await touch('touchStart', 5);
  for (const y of [40, 100, 200, 320]) await touch('touchMove', y);
  const letGo = () => touch('touchEnd');
  if (release) await letGo();
  return letGo;
}
const CLOSE = {
  Cancel: (page) => page.locator('dialog .btn[data-act=close]').click(),
  X: (page) => page.locator('dialog .x').click(),
  backdrop: (page) => page.mouse.click(200, 60),
  Escape: (page) => page.keyboard.press('Escape'),
  drag: (page) => dragDown(page),
};

async function openForm(p, act = 'restore') {
  await p.page.locator(`[data-act=${act}]`).first().click();
  await p.page.waitForSelector('dialog[open]');
  await sleep(280);
  await p.page.locator('dialog [name=username]').fill(URL_);
  await p.page.locator('dialog [name=password]').fill('secret');
}
const button = (p) => p.page.locator('dialog [type=submit]').evaluate((b) => [b.textContent, b.getAttribute('aria-busy')]);
const submit = (p) => p.page.locator('dialog [type=submit]').click();
const asked = async (p) => {
  await p.page.waitForSelector('dialog .ask');
  await sleep(STRAY); // the first moment of the question takes no answer
};
async function untouched(p, name) {
  const { expenses, meta, outbox } = await p.read();
  same(`${name}: nothing written, not linked, no toast, form gone`,
    [expenses.length, !!meta.linked, meta.passphrase, outbox.length, await p.toasts(), await p.page.locator('dialog').count()], [0, false, null, 0, [], 0]);
}
async function restoreNow(p, name) {
  await openForm(p);
  await submit(p);
  await asked(p);
  await submit(p);
  check(`${name}: restoring afterwards works`, await p.seen('Restored 60 records'), await p.toasts());
  const { expenses, meta } = await p.read();
  same(`${name}: all there and linked, one toast`, [expenses.length, meta.linked, (await p.toasts()).length], [60, true, 1]);
}

for (const [how, close] of Object.entries(CLOSE)) {
  for (const stage of ['check', 'read']) {
    const p = await phone({ recs: sheetRecs });
    await openForm(p);
    let go;
    if (stage === 'read') {
      await submit(p);
      await asked(p);
    }
    p.sheet.wait = new Promise((r) => { go = r; });
    await submit(p);
    same(`${how} during the ${stage}: the button says so`, await button(p), [stage === 'check' ? 'Checking…' : 'Restoring…', 'true']);
    await submit(p); // a second tap starts nothing
    await close(p.page);
    await sleep(30);
    go();
    p.sheet.wait = null;
    await sleep(450);
    await untouched(p, `${how} during the ${stage}`);
    same(`${how} during the ${stage}: one request per step`, p.sheet.ops, stage === 'check' ? ['count'] : ['count', 'pull']);
    await restoreNow(p, `${how} during the ${stage}`);
    await p.end(`${how} during the ${stage}`);
  }
}
{
  const p = await phone({ recs: sheetRecs });
  await p.page.locator('[data-act=fresh]').click();
  await p.page.locator('a[href="#/settings"]').click();
  await p.page.waitForSelector('.set');
  await openForm(p, 'connect');
  let go;
  p.sheet.wait = new Promise((r) => { go = r; });
  await submit(p);
  same('connect: the button says so', await button(p), ['Connecting…', 'true']);
  await CLOSE.Cancel(p.page);
  go();
  await sleep(300);
  await untouched(p, 'Cancel a connect');
  p.sheet.wait = null;
  await openForm(p, 'connect');
  await p.page.locator('dialog [name=password]').fill('wrong');
  await submit(p);
  await p.page.waitForSelector('dialog .es-err:not([hidden])');
  same('wrong passphrase: said in the form, button back to normal', [await p.page.locator('dialog .es-err').textContent(), await button(p)], ['Wrong passphrase', ['Connect', 'false']]);
  await p.page.evaluate(() => { window.__timeoutMs = 300; });
  p.sheet.wait = new Promise((r) => { go = r; });
  await submit(p);
  await sleep(600);
  same('a real timeout: said in the form, button back to normal', [await p.page.locator('dialog .es-err:not([hidden])').textContent(), await button(p), await p.toasts()], ["Can't reach Google", ['Connect', 'false'], []]);
  go();
  p.sheet.wait = null;
  await p.page.evaluate(() => { window.__timeoutMs = undefined; });
  await p.page.locator('dialog [name=password]').fill('secret');
  await submit(p);
  check('connect after an error works', await p.seen('Restored 60 records'), await p.toasts());
  await p.page.locator('a[aria-label=Back]').click();
  await sleep(400);
  await p.end('connect');
}
// The reply is in hand, and the owner taps Cancel before the app gets to it.
for (const [stage, how] of [['check', 'click'], ['read', 'click'], ['read', 'escape']]) {
  const p = await phone({ recs: sheetRecs });
  await openForm(p);
  if (stage === 'read') {
    await submit(p);
    await asked(p);
  }
  await p.page.evaluate((h) => {
    window.__onReply = () => {
      window.__onReply = null;
      const dlg = document.querySelector('dialog');
      if (h === 'click') dlg.querySelector('.btn[data-act=close]').click();
      else dlg.requestClose();
    };
  }, how);
  await submit(p);
  await sleep(400);
  await untouched(p, `reply in hand at ${how} during the ${stage}`);
  await p.end(`reply in hand at ${how} during the ${stage}`);
}
// The reply lands while the sheet slides away, in the 200 ms between letting go and closing.
{
  const p = await phone({ recs: sheetRecs });
  await openForm(p);
  await submit(p);
  await asked(p);
  let go;
  p.sheet.wait = new Promise((r) => { go = r; });
  await submit(p);
  await p.page.evaluate(() => { // logged in the page: the 200 ms are too short to look in from here
    const dlg = document.querySelector('dialog');
    window.__log = [];
    dlg.addEventListener('pointerup', () => window.__log.push('let go'));
    dlg.addEventListener('close', () => window.__log.push('closed'));
    document.addEventListener('answer', () => window.__log.push('answered'));
  });
  const letGo = await dragDown(p.page, { release: false });
  await letGo();
  go();
  await p.page.evaluate(() => document.dispatchEvent(new Event('answer')));
  await sleep(400);
  same('drag: the form is still sliding when the reply lands', await p.page.evaluate(() => window.__log), ['let go', 'answered', 'closed']);
  await untouched(p, 'reply during the drag close');
  await p.end('reply during the drag close');
}
// An impatient second tap, or Enter, that lands just after the reply must not answer the question.
for (const how of ['tap', 'Enter']) {
  const p = await phone({ recs: sheetRecs });
  await openForm(p);
  const at = await p.mid('dialog [type=submit]');
  const go = () => (how === 'tap' ? p.tap(at) : p.page.keyboard.press('Enter'));
  await go();
  await p.page.waitForSelector('dialog .ask');
  await go();
  await sleep(STRAY);
  same(`${how} right after the question appears: still asking, nothing read`,
    [p.sheet.ops, await p.page.locator('dialog .ask').allTextContents()], [['count'], ['Your Sheet has 60 expenses. Restore them?']]);
  if (await p.page.locator('dialog').count()) await go();
  check(`${how} once it can be read: restores`, await p.seen('Restored 60 records'), await p.toasts());
  await sleep(100);
  await p.end(`${how} right after the question appears`);
}
// Once writing has begun every way of closing is refused, and a forced one still gets its toast.
{
  const p = await phone({ recs: sheetRecs });
  await openForm(p);
  await submit(p);
  await asked(p);
  await p.page.evaluate(() => window.__lock());
  await submit(p);
  await p.page.waitForFunction(() => document.querySelector('dialog .x').disabled);
  same('writing: Cancel is off, the button still says so', [await p.page.locator('dialog .btn[data-act=close]').isDisabled(), await button(p)], [true, ['Restoring…', 'true']]);
  await CLOSE.backdrop(p.page);
  await p.page.mouse.click(...(await p.page.locator('dialog .btn[data-act=close]').boundingBox().then((b) => [b.x + 9, b.y + 9])));
  await dragDown(p.page);
  await sleep(300);
  await CLOSE.Escape(p.page);
  await sleep(50);
  same('writing: Cancel, backdrop, drag and Escape leave the form open', await p.page.locator('dialog[open]').count(), 1);
  await CLOSE.Escape(p.page);
  await CLOSE.Escape(p.page);
  await sleep(100);
  same('writing: Chrome forces it closed on another Escape, no toast yet', [await p.page.locator('dialog[open]').count(), await p.toasts()], [0, []]);
  // A second restore, started now, waits for the first.
  await openForm(p);
  await submit(p);
  await sleep(200);
  same('writing: a second restore waits', p.sheet.ops, ['count', 'pull']);
  await p.page.evaluate(() => { window.__locked = false; });
  check('forced closed while writing: the outcome is a toast', await p.seen('Restored 60 records'), await p.toasts());
  await asked(p);
  const { expenses, meta } = await p.read();
  same('forced closed while writing: written as a whole', [expenses.length, meta.linked], [60, true]);
  await CLOSE.Cancel(p.page);
  await sleep(100);
  await p.end('writing');
}

// --- 3. Undo after a delete in the entry sheet ---

const plain = ({ updatedAt, ...rest }) => rest;
for (const synced of [false, true]) {
  const name = `delete, ${synced ? 'already in the Sheet' : 'not synced yet'}`;
  const rec = expense('x', today, { note: 'Kopi & “susu”', amount: 23500 });
  const p = await phone({ recs: [rec, expense('y', today)] });
  await openForm(p);
  await submit(p);
  await asked(p);
  await submit(p);
  await p.seen('Restored 2 records');
  await p.page.waitForSelector('.row[data-id=x]');
  await sleep(2500); // the default categories go up
  await p.edit('x');
  await p.page.locator('.es [data-act=delete]').click();
  check(`${name}: toast with Undo, no question`, await p.seen('1 expense deletedUndo'), await p.toasts());
  await sleep(100);
  same(`${name}: the row is gone`, await p.page.locator('.row[data-id=x]').count(), 0);
  if (synced) {
    await sleep(2300);
    same(`${name}: the Sheet has the delete`, [p.sheet.recs.get('x').deleted, (await p.read()).outbox.length], [true, 0]);
  }
  await p.toastButton();
  await p.page.waitForSelector('.row[data-id=x]');
  same(`${name}: Undo brings it back unchanged`, plain((await p.read()).expenses.find((e) => e.id === 'x')), plain(rec));
  await sleep(2500);
  same(`${name}: and in the Sheet`, [plain(p.sheet.recs.get('x')), (await p.read()).outbox.length], [plain(rec), 0]);
  await p.end(name);
}
{
  const p = await phone({ local: [expense('x', today), expense('y', today)] });
  await p.edit('x');
  await p.page.locator('.es [data-act=delete]').click();
  await p.seen('1 expense deleted');
  await p.page.evaluate(() => { window.__failPut = 'expenses'; });
  await p.toastButton();
  check('an undo that fails says so', await p.seen("Couldn't undo: disk full"), await p.toasts());
  await p.page.evaluate(() => { window.__failPut = null; });
  // The same toast from holding a row.
  await p.page.locator('.row[data-id=y]').click({ button: 'right' });
  await p.page.locator('.selbar .del').click();
  check('delete by holding a row: same toast', await p.seen('1 expense deletedUndo'), await p.toasts());
  await p.toastButton();
  await p.page.waitForSelector('.row[data-id=y]');
  await p.page.evaluate(() => { window.__failPut = 'expenses'; });
  await p.edit('y');
  await p.page.locator('.es [data-act=delete]').click();
  await sleep(200);
  same('a delete that fails says so in the sheet', await p.page.locator('.es .es-err').textContent(), "Couldn't delete: disk full");
  await p.page.keyboard.press('Escape');
  await sleep(200);
  await p.end('undo errors');
}
// + straight after a delete, then the 3 key: a digit, not Undo.
for (const height of [915, 640]) {
  const p = await phone({ local: [expense('x', today), expense('y', today)] });
  await p.page.setViewportSize({ width: height === 640 ? 360 : 412, height });
  await p.edit('x');
  await p.page.locator('.es [data-act=delete]').click();
  await p.seen('1 expense deleted');
  await p.add();
  await sleep(STRAY);
  const at = await p.page.locator('.es [data-k="3"]').boundingBox();
  await p.page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
  same(`${height}px: + after a delete, 3 types a 3 and Undo stays`, [await p.page.locator('.es .amtIn .v').textContent(), await p.toast()], ['3', '1 expense deletedUndo']);
  const [toast, head] = await Promise.all(['.toast', '.es h2'].map((s) => p.page.locator(s).boundingBox()));
  check(`${height}px: the toast is clear of the title`, toast.y >= 0 && toast.y + toast.height <= head.y, [toast, head]);
  await p.page.locator('.toast button').click();
  await sleep(150);
  same(`${height}px: Undo works from up there, the sheet stays`, [(await p.read()).expenses.find((e) => e.id === 'x').deleted, await p.page.locator('.es').count()], [false, 1]);
  await p.page.keyboard.press('Escape');
  await sleep(200);
  await p.end(`${height}px: + after a delete`);
}

// --- 4. Fingers in a hurry ---

const long = Array.from({ length: 40 }, (_, i) => expense(`e${pad(i)}`, today, { time: `10:${59 - i}` }));
const gone = async (p) => (await p.read()).expenses.filter((e) => e.deleted).map((e) => e.id);
const titles = (p) => p.page.locator('.es h2').allTextContents();
const notes = (p) => p.page.locator('.es .es-note').evaluateAll((els) => els.map((el) => el.value));
// Scrolled down, so there are rows from top to bottom: under Delete and under Save.
async function longList(size) {
  const p = await phone({ local: long, size });
  await p.page.evaluate(() => scrollTo(0, 700));
  await p.edit('e15');
  return p;
}
const rowAt = (p, at) => p.page.evaluate(([x, y]) => !!document.elementFromPoint(x, y).closest('.row'), at);
for (const size of [SIZE, { width: 360, height: 640 }]) {
  for (const gap of [60, 150, 280]) {
    const name = `${size.height}px, ${gap} ms apart`;
    let p = await longList(size);
    const del = await p.mid('.es [data-act=delete]');
    await p.tap(del);
    await sleep(gap);
    await p.tap(del);
    await sleep(500);
    same(`double tap on Delete, ${name}: one deleted, nothing opened, Undo there`, [await gone(p), await titles(p), await p.toast()], [['e15'], [], '1 expense deletedUndo']);
    check(`double tap on Delete, ${name}: there was a row to open`, await rowAt(p, del));
    await p.tap(await p.mid('.toast button'));
    await sleep(150);
    same(`double tap on Delete, ${name}: Undo works`, await gone(p), []);
    await p.end(`double tap on Delete, ${name}`);

    p = await longList(size);
    const [x, y] = await p.mid('.es [data-act=save]');
    await p.tap([x, y]);
    await sleep(gap);
    await p.tap([x - 10, y + 10]);
    await sleep(500);
    same(`double tap on Save, ${name}: nothing opened`, [await titles(p), await p.toast()], [[], 'Rp 12.000 saved']);
    await p.end(`double tap on Save, ${name}`);
  }
}
// More than two: every tap of the burst is part of it, however long it goes on.
const burst = async (p, at, taps, gap) => {
  for (let i = 0; i < taps; i++) {
    if (i) await sleep(gap);
    await p.tap(at);
  }
};
for (const taps of [3, 4]) {
  for (const gap of [80, 150, 250]) {
    const name = `${taps} taps on Delete, ${gap} ms apart`;
    const p = await longList(SIZE);
    const del = await p.mid('.es [data-act=delete]');
    await burst(p, del, taps, gap);
    await sleep(500);
    same(`${name}: one deleted, nothing opened, one toast`, [await gone(p), await titles(p), await p.toasts()], [['e15'], [], ['1 expense deletedUndo']]);
    if (await p.page.locator('.es').count() === 0) {
      check(`${name}: there was a row to open`, await rowAt(p, del));
      await p.toastButton();
      await sleep(150);
      same(`${name}: Undo brings it back`, await gone(p), []);
      await p.tap(del);
      await sleep(200);
      same(`${name}: a later tap there opens the row`, await titles(p), ['Edit expense']);
    }
    await p.page.keyboard.press('Escape');
    await sleep(200);
    await p.end(name);
  }
}
{
  const name = '4 taps on Save, 250 ms apart';
  const p = await longList(SIZE);
  const go = await p.mid('.es [data-act=save]');
  await burst(p, go, 4, 250);
  await sleep(500);
  const written = (await p.read()).expenses.filter((e) => e.updatedAt !== 1000).map((e) => e.id);
  same(`${name}: one written, nothing opened, one toast`, [written, await titles(p), await p.toasts()], [['e15'], [], ['Rp 12.000 saved']]);
  check(`${name}: there was a row to open`, await rowAt(p, go));
  await p.page.keyboard.press('Escape');
  await sleep(200);
  await p.end(name);
}
// Taps that mean something else must work, however soon after.
for (const act of ['save', 'delete']) {
  const p = await longList(SIZE);
  const [at, plus] = [await p.mid(`.es [data-act=${act}]`), await p.mid('.nav .p')];
  await p.tap(at);
  await p.closed();
  await p.tap(plus);
  await sleep(200);
  same(`+ straight after a ${act} opens the sheet`, await titles(p), ['New expense']);
  await p.page.keyboard.press('Escape');
  await sleep(200);
  await p.end(`+ straight after a ${act}`);
}
for (const [what, sel, want] of [['+', '.nav .p', [['e15'], ['New expense'], ['']]], ['Undo', '.toast button', [[], [], []]], ['a far row', '.row[data-id=e10]', [['e15'], ['Edit expense'], ['e10']]]]) {
  const p = await longList(SIZE);
  await burst(p, await p.mid('.es [data-act=delete]'), 3, 250);
  await p.tap(await p.mid(sel));
  await sleep(200);
  same(`${what} straight after 3 taps on Delete works`, [await gone(p), await titles(p), await notes(p)], want);
  await p.page.keyboard.press('Escape');
  await sleep(200);
  await p.end(`${what} after 3 taps on Delete`);
}
{
  const p = await longList(SIZE);
  const del = await p.mid('.es [data-act=delete]');
  await p.tap(del);
  await p.closed();
  await sleep(450);
  await p.tap(del);
  await sleep(200);
  same('a tap where Delete was, half a second later, opens the row', await titles(p), ['Edit expense']);
  await p.page.locator('.es [data-act=delete]').focus();
  await p.page.keyboard.press('Enter');
  await p.closed();
  await p.tap(del);
  await sleep(200);
  same('a tap there straight after a delete by keyboard opens the row', await titles(p), ['Edit expense']);
  same('both deletes went through', (await gone(p)).length, 2);
  await p.page.locator('.es [data-act=save]').focus();
  await p.page.keyboard.press('Enter');
  await p.closed();
  await p.page.locator('.nav .p').focus();
  await p.page.keyboard.press('Enter');
  await sleep(200);
  same('+ by keyboard straight after a save by keyboard opens the sheet', await titles(p), ['New expense']);
  await p.page.keyboard.press('Escape');
  await sleep(200);
  await p.end('later and keyboard');
}

// --- 5. The longest note in the toast of a hold-+ add ---

for (const size of [SIZE, { width: 360, height: 640 }]) {
  const note = 'Makan siang bareng tim kantor dekat stasiun, '.repeat(3).slice(0, 120).trim();
  const p = await phone({ local: [expense('a', today, { note }), expense('b', today, { note })], size });
  await p.page.locator('.nav .p').click({ button: 'right' });
  await p.page.locator('.fq-it').click();
  await p.page.locator('.fq [data-when]').nth(1).click();
  check(`long note, ${size.height}px: the toast has it all for a screen reader`, await p.seen(`${note} · Rp 12.000 added for yesterdayUndo`), await p.toasts());
  await p.add();
  const [toast, name, undo, head] = await Promise.all(['.toast', '.toast span', '.toast button', '.es h2'].map((s) => p.page.locator(s).boundingBox({ timeout: 1000 }).catch(() => null)));
  check(`long note, ${size.height}px: the toast is clear of the title`, toast.y >= 0 && toast.y + toast.height <= head.y, [toast, head]);
  // Only the note is cut: it keeps to its own line, and what follows it stays inside the toast.
  check(`long note, ${size.height}px: amount, day and Undo are below it, uncut`, name && name.height < 25 && undo.y + undo.height <= toast.y + toast.height + 1 && undo.x + undo.width <= toast.x + toast.width, [toast, name, undo]);
  await sleep(STRAY);
  await p.tap(await p.mid('.toast button'));
  await sleep(150);
  same(`long note, ${size.height}px: Undo works`, (await gone(p)).length, 1);
  await p.page.keyboard.press('Escape');
  await sleep(200);
  await p.end(`long note, ${size.height}px`);
}

await browser.close();
console.log(bad ? `${bad} failed` : 'all passed');
process.exit(bad ? 1 : 0);
