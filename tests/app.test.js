import { test } from 'node:test';
import assert from 'node:assert/strict';
import { render, state } from '../js/app.js';
import { bindMonth } from '../js/ui/home.js';

// Just enough page for the real render(). Storage fails, so every view ends in the error text: only
// the month matters here. Returns the month on show each time a view asked for its data.
function stubPage(t) {
  t.mock.method(console, 'error', () => {});
  const seen = [];
  const el = () => ({ firstChild: {}, contains: () => false, replaceChildren() {}, querySelector: () => null, querySelectorAll: () => [] });
  Object.assign(globalThis, {
    location: { hash: '#/' },
    scrollTo() {},
    document: { createElement: el, getElementById: el, querySelector: el, activeElement: null },
    indexedDB: {
      open() {
        seen.push(state.ym);
        const r = { error: new Error('no storage in this test') };
        queueMicrotask(() => r.onerror());
        return r;
      },
    },
  });
  t.after(() => { for (const k of ['location', 'scrollTo', 'document', 'indexedDB']) delete globalThis[k]; });
  return seen;
}

test('render moves a page left open over a month change to the new month, before the view reads anything', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 31, 21) });
  const seen = stubPage(t);
  Object.assign(state, { ym: '', realYm: '' });
  await render();
  t.mock.timers.setTime(new Date(2027, 0, 1, 8).getTime());
  await render();
  state.ym = '2026-10'; // the owner stepped back
  t.mock.timers.setTime(new Date(2027, 1, 1, 8).getTime());
  await render();
  assert.deepEqual(seen, ['2026-12', '2027-01', '2026-10']);
});

test('stepping onto the old current month just after midnight stays there', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2027, 0, 1, 0, 5) });
  stubPage(t);
  Object.assign(state, { ym: '2026-11', realYm: '2026-12' }); // November on show, last rendered in December
  let click;
  bindMonth({ querySelector: () => ({ addEventListener() {} }), addEventListener: (_, fn) => { click = fn; } }, state);
  click({ target: { closest: () => ({ dataset: { act: 'next' } }) } });
  await new Promise(setImmediate); // let the render it started finish
  assert.equal(state.ym, '2026-12');
});
