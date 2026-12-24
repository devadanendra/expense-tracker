import { mergeRecords } from './merge.js';
import { validDate, validTime } from './csv.js';

const KINDS = [
  ['expense', 'allExpenses', 'expenses'],
  ['category', 'allCategories', 'categories'],
];
// Sheet cells are free text: a pulled record a hand edit broke is skipped, not stored to crash a view.
const VALID = {
  expenses: (e) => validDate(e.date) && validTime(e.time) && Number.isSafeInteger(e.amount) && e.amount > 0
    && typeof e.categoryId === 'string' && typeof e.note === 'string',
  categories: (c) => typeof c.name === 'string',
};
// Every sync error field in meta, cleared once the backup works. failingSince is the first failure
// since then, failedAt the latest.
const NO_ERROR = { lastError: null, lastErrorDetail: null, failingSince: null, failedAt: null };
const CHUNK = 200; // records per upsert: a big outbox (after link) never makes one request slow enough to time out
// detail, on network/server failures only, says why for the sync row:
// offline | timeout | network | http <status> | bad-reply | script.
const fail = (error, detail) => ({ ok: false, error, ...(detail && { detail }) });

// The web app URL is a second secret next to the passphrase: it is typed in once per phone and
// kept in meta, never in the public code. Only an Apps Script web app gets the passphrase.
export const validUrl = (u) => /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(u);

// One-way push to the owner's Sheet (Apps Script web app) plus link/restore.
// The passphrase only ever travels in the POST body, never the URL, and is never logged.
export function createSync({ fetch, store }) {
  let inflight = null;
  // Bumped when link() saves a Sheet: a push begun before that carries the old URL and passphrase,
  // so whatever it hears back says nothing about the outbox or errors of the new link.
  let linkGen = 0;

  // post(), but 'cancelled' once the owner aborted signal, even with the reply already in hand.
  async function call(url, payload, signal) {
    const r = await post(url, payload, signal);
    return signal?.aborted ? fail('cancelled') : r;
  }

  // POST one op. Resolves {ok:true, data} or {ok:false, error, detail?}; never rejects.
  async function post(url, payload, signal) {
    const timeout = AbortSignal.timeout(60000); // a hung request must not block every later push (single flight)
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // simple request: no CORS preflight
        body: JSON.stringify(payload),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      return fail('network', globalThis.navigator?.onLine === false ? 'offline'
        : e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : 'network');
    }
    if (!res.ok) return fail('server', `http ${res.status}`);
    let data;
    try {
      data = await res.json();
    } catch {
      return fail('server', 'bad-reply');
    }
    if (data?.ok === true) return { ok: true, data };
    return data?.error === 'auth' ? fail('auth') : fail('server', 'script');
  }

  // One pass over the outbox. Stops without a trace once a link superseded it.
  async function pushOnce(gen) {
    const meta = await store.getMeta();
    if (!meta.linked) return fail('unlinked');
    if (!validUrl(meta.url)) return fail('nourl');

    const outbox = await store.getOutbox();
    const gone = []; // entries whose record no longer exists: nothing to send
    const sent = []; // [{ kind, id, updatedAt } as sent, record]
    for (const entry of outbox) {
      const rec = await store.getRecord(entry.kind, entry.id);
      if (!rec) { gone.push(entry); continue; }
      sent.push([{ kind: entry.kind, id: entry.id, updatedAt: rec.updatedAt }, rec]);
    }
    if (gone.length) await store.clearOutbox(gone);
    // Nothing left to send: an error saved by an earlier attempt no longer applies.
    if (!sent.length && meta.lastError && meta.lastError !== 'auth') await store.setMeta(NO_ERROR);

    let { lastError, failingSince } = meta;
    // Categories first (stable sort), so the Sheet never holds an expense before its category.
    // Chunks go one at a time; a failed one stops the push and leaves it and the rest queued.
    sent.sort((a, b) => (a[0].kind === 'expense') - (b[0].kind === 'expense'));
    for (let i = 0; i < sent.length; i += CHUNK) {
      const chunk = sent.slice(i, i + CHUNK);
      const body = { op: 'upsert', pass: meta.passphrase, expenses: [], categories: [] };
      for (const [{ kind }, rec] of chunk) body[kind === 'expense' ? 'expenses' : 'categories'].push(rec);
      const r = await call(meta.url, body);
      if (gen !== linkGen) return r;
      if (!r.ok) {
        const now = Date.now();
        // A wrong passphrase stays wrong until the script answers past its passphrase check: being
        // offline since says nothing about it.
        const stillAuth = lastError === 'auth' && r.detail !== 'script';
        await store.setMeta({
          ...(stillAuth ? { lastError: 'auth', lastErrorDetail: null } : { lastError: r.error, lastErrorDetail: r.detail ?? null }),
          failingSince: failingSince ?? now,
          failedAt: now,
        });
        return r;
      }
      // The store clears an entry only if its record is still at the sent updatedAt, atomically,
      // so a record re-edited mid-flight stays queued.
      await store.clearOutbox(chunk.map(([entry]) => entry));
      if (gen !== linkGen) return r;
      await store.setMeta({ ...NO_ERROR, lastSyncAt: Date.now() });
      lastError = failingSince = null;
    }
    return { ok: true, pushed: sent.length };
  }

  // A push superseded by a link starts over for the new Sheet, so its callers get that result.
  async function doPush() {
    for (;;) {
      const gen = linkGen;
      const r = await pushOnce(gen);
      if (gen === linkGen) return r;
    }
  }

  function push() {
    if (!inflight) inflight = doPush().finally(() => { inflight = null; });
    return inflight;
  }

  // Merges the Sheet into the phone, saves the link and queues what the Sheet lacks or has older.
  // Uploading that is left to the caller's next push, so a slow upload never holds up a restore.
  // Aborting signal stops it with nothing written, until onWrite(); from there it runs to the end.
  async function link(pass, url, { signal, onWrite } = {}) {
    if (!validUrl(url)) return fail('nourl');
    const r = await call(url, { op: 'pull', pass }, signal);
    if (!r.ok) return r;
    const { data } = r;
    if (!Array.isArray(data.expenses) || !Array.isArray(data.categories)) return fail('server', 'bad-reply');

    let pulled = 0;
    const queue = [];
    const writes = [];
    for (const [kind, readLocal, key] of KINDS) {
      const local = await store[readLocal]();
      const remote = data[key].filter(VALID[key]);
      const { changed } = mergeRecords(local, remote);
      if (changed.length) writes.push([kind, changed]);
      pulled += changed.length;
      for (const { id } of mergeRecords(remote, local).changed) queue.push({ kind, id });
    }
    // Every read is done, so nothing comes between this last look at signal and the first write.
    if (signal?.aborted) return fail('cancelled');
    onWrite?.();
    for (const [kind, recs] of writes) await store.putMany(kind, recs);
    linkGen++;
    await store.saveLink({ ...NO_ERROR, passphrase: pass, linked: true, url, lastSyncAt: Date.now() }, queue);
    return { ok: true, pulled };
  }

  async function remoteCount(pass, url, { signal } = {}) {
    if (!validUrl(url)) return fail('nourl');
    const r = await call(url, { op: 'count', pass }, signal);
    if (!r.ok) return r;
    return typeof r.data.expenses === 'number' ? { ok: true, count: r.data.expenses } : fail('server', 'bad-reply');
  }

  return { push, link, remoteCount };
}
