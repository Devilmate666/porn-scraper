
// Backend base URL. Injected at deploy time by GitHub Actions (repo variable API_URL).
// Empty string = same origin (local Flask server).
const API_BASE = (function () {
  const v = 'https://porn-archive-api.satanhisham.workers.dev';
  if (v.indexOf('__API') !== 0) return v.replace(/\/$/, '');   // baked in at deploy time
  const isLocal = /^(localhost|127\.|10\.|192\.168\.)/.test(location.hostname) ||
                  location.hostname.endsWith('.trycloudflare.com');
  if (isLocal) return '';                                       // page is served by Flask itself
  try {
    const q = new URLSearchParams(location.search).get('api');
    if (q) { localStorage.setItem('api_base', q.replace(/\/$/, '')); history.replaceState(null, '', location.pathname); }
    let saved = localStorage.getItem('api_base');
    if (!saved) {
      saved = (prompt('Paste your backend link (https://xxxx.trycloudflare.com):') || '').trim().replace(/\/$/, '');
      if (saved) localStorage.setItem('api_base', saved);
    }
    return saved || '';
  } catch (e) { return ''; }
})();
window.resetBackend = function () { try { localStorage.removeItem('api_base'); } catch (e) {} location.reload(); };
(function () {
  const _fetch = window.fetch.bind(window);

  /* =====================================================================================================
     DEVICE CACHE + REQUEST SCHEDULER  (every /api data call goes through here)

     1. Device cache (IndexedDB): an answer that was scraped once is saved on this device. Reopening the site,
        reloading, or coming back to a section reads it from the device: no request, no scraping.
        fresh  = served with ZERO network.
        stale  = (feeds / lists / metadata / search only) served instantly, then refreshed quietly in the
                 background for the NEXT visit - only for the request the user just made, never extra pages.
        Errors, "not cached yet" answers and empty answers are never saved.
        Refresh on purpose: Shift + click on a section button (or the logo), or any call with {force:true}.
     2. Scheduler: at most 6 requests at once, and only 3 of them may belong to an older interaction. A tap on a
        section / card / filter starts a new "interaction"; its requests jump the queue, so the section the user
        is using gets the bandwidth and leftovers of the section they left only use what is spare.
        Identical requests in flight at the same time are merged into one.
     ===================================================================================================== */
  const MIN = 6e4, HOUR = 36e5, DAY = 864e5;
  const POLICY = {
    '/api/scrape':            { fresh: 6 * HOUR, hard: 14 * DAY, swr: true  },   // feeds, category / tag / star / series pages
    '/api/scrape-categories': { fresh: 3 * DAY,  hard: 30 * DAY, swr: true  },   // lists: categories, tags, stars, series, networks
    '/api/metadata':          { fresh: 30 * DAY, hard: 60 * DAY, swr: true  },   // one video's details: practically never changes
    '/api/search':            { fresh: 0,        hard: 0,        swr: false, noFallback: true },   // searches always ask the server (no saved copy replayed)
    '/api/resolve':           { fresh: 3 * MIN,  hard: 3 * MIN,  swr: false, noFallback: true }, // direct links: reuse only briefly
    '/api/channels':          { fresh: 30 * MIN, hard: 30 * MIN, swr: false, offline: 12 * HOUR },   // live: never shown stale ...
    '/api/livecams':          { fresh: 10 * MIN, hard: 10 * MIN, swr: false, offline: 6 * HOUR },    // ... except when offline / backend down
  };
  const PARTIAL_TTL = 15 * MIN;                 // an answer where only some of the requested pages had data
  const MAX_BYTES = 60e6, MAX_ENTRIES = 600, MAX_AGE = 60 * DAY;

  /* ---------- IndexedDB (two stores: 'v' = the JSON text, 'm' = small metadata used for pruning) ---------- */
  let dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise((resolve) => {
      try {
        const rq = indexedDB.open('pa_cache_v1', 1);
        rq.onupgradeneeded = () => { const d = rq.result; d.createObjectStore('v', { keyPath: 'k' }); d.createObjectStore('m', { keyPath: 'k' }); };
        rq.onsuccess = () => resolve(rq.result);
        rq.onerror = rq.onblocked = () => resolve(null);
      } catch (e) { resolve(null); }
    });
    return dbp;
  }
  const rp = (rq) => new Promise((res) => { rq.onsuccess = () => res(rq.result); rq.onerror = () => res(undefined); });
  const mem = new Map();                         // this visit: parsed lookups without a second IndexedDB round trip
  async function getEntry(k) {
    if (mem.has(k)) return mem.get(k);
    const d = await db(); if (!d) return null;
    try {
      const tx = d.transaction(['v', 'm'], 'readonly');
      const [v, m] = await Promise.all([rp(tx.objectStore('v').get(k)), rp(tx.objectStore('m').get(k))]);
      if (!v || !m) return null;
      const ent = { text: v.text, t: m.t, part: !!m.x };
      if (mem.size > 60) mem.delete(mem.keys().next().value);
      mem.set(k, ent);
      return ent;
    } catch (e) { return null; }
  }
  let writes = 0;
  async function putEntry(k, text, partial) {
    const ent = { text, t: Date.now(), part: !!partial };
    if (mem.size > 60) mem.delete(mem.keys().next().value);
    mem.set(k, ent);
    const d = await db(); if (!d) return;
    try {
      const tx = d.transaction(['v', 'm'], 'readwrite');
      tx.objectStore('v').put({ k, text });
      tx.objectStore('m').put({ k, t: ent.t, s: text.length, x: partial ? 1 : 0 });
    } catch (e) { /* quota / private mode: the site just works without the device cache */ }
    if (++writes % 20 === 1) setTimeout(prune, 3000);
  }
  async function prune() {
    const d = await db(); if (!d) return;
    try {
      const tx = d.transaction(['v', 'm'], 'readwrite');
      const ms = tx.objectStore('m'), vs = tx.objectStore('v');
      const all = (await rp(ms.getAll())) || [];
      let total = all.reduce((a, x) => a + (x.s || 0), 0), n = all.length;
      all.sort((a, b) => a.t - b.t);                                    // oldest first
      const cutoff = Date.now() - MAX_AGE;
      for (const m of all) {
        if (m.t < cutoff || total > MAX_BYTES || n > MAX_ENTRIES) { ms.delete(m.k); vs.delete(m.k); mem.delete(m.k); total -= m.s || 0; n--; } else break;
      }
    } catch (e) { /* ignore */ }
  }
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* the browser may ask or refuse: fine */ }

  /* ---------- request key ---------- */
  const stable = (o) => Array.isArray(o) ? '[' + o.map(stable).join(',') + ']'
    : (o && typeof o === 'object') ? '{' + Object.keys(o).sort().map((k) => JSON.stringify(k) + ':' + stable(o[k])).join(',') + '}'
    : JSON.stringify(o);
  function keyOf(path, init) {
    if (!init || String(init.method || 'GET').toUpperCase() !== 'POST' || typeof init.body !== 'string') return null;
    let b; try { b = JSON.parse(init.body); } catch (e) { return null; }
    // fresh:true means "do not replay the saved answer" (used by the player's retry loop).
    // It shares the same device-cache key as a normal request, so the fresh answer replaces the old one.
    const force = !!(b && typeof b === 'object' && (b.force || b.fresh));
    if (b && typeof b === 'object') { delete b.force; delete b.fresh; }
    return { key: API_BASE + '|' + path + '|' + stable(b), force };
  }

  /* ---------- is an answer worth keeping? 0 = no, 1 = partly, 2 = yes ---------- */
  const hasData = (d) => !!(d && typeof d === 'object' && ((d.items || []).length || (d.categories || []).length || (d.sections || []).length ||
    (d.models || []).length || (d.groups || []).length || (d.combined || []).length || (d.videos || []).length || d.video || d.title || d.duration));
  function quality(j) {
    if (!j || typeof j !== 'object' || j.error) return 0;
    if (Array.isArray(j.results)) {
      if (!j.results.length) return 0;
      const n = j.results.filter((r) => r && !r.error && hasData(r)).length;
      return n === j.results.length ? 2 : (n ? 1 : 0);
    }
    return hasData(j) ? 2 : 0;
  }

  /* ---------- scheduler: the newest interaction gets the bandwidth ---------- */
  let epoch = 0, bypassEpoch = -1, bypassUntil = 0, seq = 0, active = 0;
  const MAX_NEW = 6, MAX_OLD = 3, Q = [];
  const abortErr = () => { try { return new DOMException('Aborted', 'AbortError'); } catch (e) { const x = new Error('Aborted'); x.name = 'AbortError'; return x; } };
  document.addEventListener('click', (e) => {                       // every tap = a new interaction
    epoch++;
    try { if (e.shiftKey && e.target && e.target.closest && e.target.closest('#siteActions, #homeBtn, .brand')) { bypassEpoch = epoch; bypassUntil = Date.now() + 10000; } } catch (_) {}
  }, true);
  window.addEventListener('popstate', () => { epoch++; });
  function governed(task, ep, signal) {
    return new Promise((resolve, reject) => {
      const job = { task, ep, resolve, reject, n: ++seq };
      if (signal) {
        if (signal.aborted) return reject(abortErr());
        signal.addEventListener('abort', () => { const i = Q.indexOf(job); if (i >= 0) { Q.splice(i, 1); reject(abortErr()); } }, { once: true });
      }
      Q.push(job); pump();
    });
  }
  function pump() {
    for (;;) {
      let bi = -1;
      for (let i = 0; i < Q.length; i++) {
        const j = Q[i], cap = j.ep >= epoch ? MAX_NEW : MAX_OLD;     // leftovers of an older interaction never fill every slot
        if (active >= cap) continue;
        if (bi < 0 || j.ep > Q[bi].ep || (j.ep === Q[bi].ep && j.n < Q[bi].n)) bi = i;
      }
      if (bi < 0) return;
      const j = Q.splice(bi, 1)[0];
      active++;
      Promise.resolve().then(j.task).then(j.resolve, j.reject).finally(() => { active--; pump(); });
    }
  }

  /* ---------- network (merged + scheduled + saved) ---------- */
  const inflight = new Map();
  function viaNetwork(ck, net, ep, signal) {
    let job = inflight.get(ck);
    if (job && job.ac.signal.aborted) { inflight.delete(ck); job = null; }
    if (!job) {
      const ac = new AbortController();
      job = { ac, waiters: 0, ep, path: String(ck).split('|')[1] || '' };
      job.p = governed(async () => {
        const res = await net(ac.signal);
        const text = await res.text();
        let q = 0;
        if (res.ok) { try { q = quality(JSON.parse(text)); } catch (e) { q = 0; } }
        if (q) putEntry(ck, text, q === 1);
        return { status: res.status, statusText: res.statusText, text, q, ct: res.headers.get('content-type') || 'application/json' };
      }, ep, ac.signal);
      job.p.then(() => inflight.delete(ck), () => inflight.delete(ck));
      inflight.set(ck, job);
    }
    job.waiters++;
    return new Promise((resolve, reject) => {
      const me = job;
      const onAbort = () => { if (--me.waiters <= 0) me.ac.abort(); reject(abortErr()); };
      if (signal) { if (signal.aborted) return onAbort(); signal.addEventListener('abort', onAbort, { once: true }); }
      me.p.then(resolve, reject);
    });
  }
  const mk = (text, how, status, statusText, ct) => new Response(text, { status: status || 200, statusText: statusText || '', headers: { 'Content-Type': ct || 'application/json', 'X-Pa-Cache': how || 'network' } });

  async function cachedFetch(path, init, net) {
    const pol = POLICY[path], k = keyOf(path, init), signal = init && init.signal, ep = epoch;
    if (!k) return governed(() => net(signal), ep, signal);
    const skipRead = k.force || (init && (init.cache === 'reload' || init.cache === 'no-store')) || (ep === bypassEpoch && Date.now() < bypassUntil);
    const ent = skipRead ? null : await getEntry(k.key);
    if (ent) {
      const age = Date.now() - ent.t, fresh = ent.part ? PARTIAL_TTL : pol.fresh, hard = ent.part ? PARTIAL_TTL : pol.hard;
      if (age < fresh) return mk(ent.text, 'device');
      if (pol.swr && age < hard) {                                    // instant now, new copy for the next visit (lowest priority)
        if (!document.hidden && navigator.onLine !== false && !inflight.has(k.key)) viaNetwork(k.key, net, -1, null).catch(() => {});
        return mk(ent.text, 'device-stale');
      }
    }
    const old = ent || (skipRead ? await getEntry(k.key) : null);
    // A forced/fresh retry must never quietly replay the old answer: that is exactly the dead link
    // the retry is trying to replace.
    const offlineOk = old && !(k.force && pol.noFallback) && (Date.now() - old.t) < (pol.offline || pol.hard);
    try {
      const r = await viaNetwork(k.key, net, ep, signal);
      if (r.q === 0 && offlineOk && (r.status >= 500 || r.status === 0 || /"error"/.test(r.text.slice(0, 300)))) return mk(old.text, 'device-fallback');
      return mk(r.text, 'network', r.status, r.statusText, r.ct);
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      if (offlineOk) return mk(old.text, 'device-offline');          // offline / backend down: an older saved copy beats an error screen
      throw e;
    }
  }
  window.PaCache = {
    clear: async () => { mem.clear(); const d = await db(); if (!d) return; try { const tx = d.transaction(['v', 'm'], 'readwrite'); tx.objectStore('v').clear(); tx.objectStore('m').clear(); } catch (e) {} },
    stats: async () => { const d = await db(); if (!d) return null; const all = (await rp(d.transaction('m', 'readonly').objectStore('m').getAll())) || []; return { entries: all.length, kb: Math.round(all.reduce((a, x) => a + (x.s || 0), 0) / 1024) }; },
    refreshNext: () => { bypassEpoch = epoch; bypassUntil = Date.now() + 10000; },
    /* A section chip was pressed while another section was still loading: stop every queued / running request that belongs
       to an older tap (never the quiet background refreshes or the card details) so the new section gets the slots at once. */
    cancelOlder: () => { for (const j of [...inflight.values()]) { if (j.ep >= 0 && j.ep < epoch && j.path !== '/api/metadata') { try { j.ac.abort(); } catch (e) {} } } },
  };

  /* ---------- the original wrapper (listing pages are not videos: dropped from every feed answer) ---------- */
  function legacyFetch(input, init, isFeed) {
    const p = _fetch(input, init);
    if (!isFeed) return p;
    const PAGE_LINK = /^\/videos(\/(page\/)?\d+)?\/?$/i;
    const bad = (it) => { try { return !!(it && it.link) && PAGE_LINK.test(new URL(it.link, 'https://x.invalid').pathname); } catch (e) { return false; } };
    const strip = (o, d) => {
      if (!o || typeof o !== 'object' || d > 3) return;
      if (Array.isArray(o.items)) o.items = o.items.filter(it => !bad(it));
      for (const v of Object.values(o)) if (v && typeof v === 'object') strip(v, d + 1);
    };
    return p.then(async (res) => {
      try {
        const data = await res.clone().json();
        strip(data, 0);
        const headers = new Headers(res.headers); headers.delete('content-length'); headers.delete('content-encoding');
        return new Response(JSON.stringify(data), { status: res.status, statusText: res.statusText, headers });
      } catch (e) { return res; }
    });
  }
  window.fetch = function (input, init) {
    let api = null, isFeed = false;
    if (typeof input === 'string' && input.startsWith('/api/')) {
      api = input.split('?')[0];
      isFeed = /^\/api\/(scrape|search)(\?|$)/.test(input);
      input = API_BASE + input;
    }
    if (!api || !POLICY[api]) return legacyFetch(input, init, isFeed);
    return cachedFetch(api, init, (signal) => legacyFetch(input, signal ? { ...(init || {}), signal } : init, isFeed));
  };
})();
