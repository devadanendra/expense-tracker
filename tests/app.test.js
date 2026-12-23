import { test } from 'node:test';
import assert from 'node:assert/strict';
import { render, state } from '../js/app.js';

test('render moves a page left open over a month change to the new month, before the view reads anything', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 31, 21) });
  t.mock.method(console, 'error', () => {}); // the stub storage below fails: only the month matters here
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

  await render();
  t.mock.timers.setTime(new Date(2027, 0, 1, 8).getTime());
  await render();
  state.ym = '2026-10'; // the owner stepped back
  t.mock.timers.setTime(new Date(2027, 1, 1, 8).getTime());
  await render();
  assert.deepEqual(seen, ['2026-12', '2027-01', '2026-10']);
});
