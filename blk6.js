
/* ===================== "Tags & Genres" page (its own section button) =====================
   One separate A-Z grid of thumbnail TILES for every TAG of all websites (FreeSexVideos, PornVideoBB = General; BDSMHole = BDSM).
   Anything that already exists in the Categories tab (Superporn / BDSMHole categories) is NOT repeated here: the category
   lists are loaded only to know which names to leave out.
   A tag that exists on several General websites is ONE entry (one badge per website) and opens ONE combined feed;
   its heart saves/unsaves the per-website category favorites (type "category").
   BDSMHole tags are never mixed with the General ones: they live under the BDSM filter (same as in Categories). */
(function () {
  'use strict';
  const SITE_NAMES = { superporn: 'Superporn', bdsmhole: 'BDSMHole', fullporno: 'FreeSexVideos', pornvideobb: 'PornVideoBB' };
  const HEART = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>';
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const F = () => window.Favorites;
  const SECKEY = 'pa_tg_sec_v1';
  const tg = { site: 'all', q: '', saved: false, sec: 'all' };          // sec: all | general | bdsm (BDSMHole)
  // Tags & Genres has no filter row of its own: it follows the site-wide General / BDSM / All chips (4K counts as General)
  const syncSec = () => { try { if (typeof groupFilter === 'function') tg.sec = groupFilter(); } catch (e) {} };
  syncSec();
  let data = null, raf = 0;
  // windowed rendering: only the first `shown` tiles are in the DOM, the rest are added as the page is scrolled
  const BATCH = 24;                                                 // one page of tiles = 24 thumbnails = one parallel round of requests
  const cur = { items: [], shown: BATCH, painted: 0, sig: '', keys: '', moreIO: null };

  // ---------------------------------------------------------------- data
  const letterOf = (name) => {
    const c = String(name || '?').normalize('NFD').replace(/[\u0300-\u036f]/g, '').charAt(0).toUpperCase();
    return /[A-Z]/.test(c) ? c : '#';
  };
  // one tag / genre per NORMALIZED name: "Big Tits" on Superporn + "big-tits" on BDSMHole = one entry with two sources
  const normKey = (name) => String(name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
  // plurals count as the same name ("Blondes" = "Blonde"), "ss" endings are kept ("Big Ass")
  const mergeKey = (name) => normKey(name).split(' ').map((w) => (w.length > 3 ? w.replace(/([^s])s$/, '$1') : w)).join(' ');
  const linkKey = (l) => String(l || '').split('#')[0].replace(/\/+$/, '').toLowerCase();
  // Superporn is the main category list: a Superporn category absorbs the same-named
  // FreeSexVideos / PornVideoBB categories (never BDSMHole) into ONE combined feed,
  // and those merged entries leave the Tags & Genres list
  const MERGE_INTO_SP = ['fullporno', 'pornvideobb'];
  const MERGE_CACHE_KEY = 'pa_sp_merge_v1', MERGE_CACHE_TTL = 24 * 3600000;
  let groupMap = new Map();
  const secOf = (sid) => (sid === 'bdsmhole' ? 'bdsm' : 'general');
  const SEC_NAMES = { general: 'General', bdsm: 'BDSM' };
  // true  = a General category also hides a same-named BDSMHole tag (and the other way round)
  // false = a name is only left out of the SAME filter (General vs BDSM) it already appears in on the Categories tab
  const DEDUPE_ACROSS_SECTIONS = false;
  const isCat = (it) => it.kind === 'cat';
  // a section's tags are shown once the category lists that filter them are loaded (cached / finished data = always ready)
  function secReady(sec) {
    if (!data || !data.loading) return true;
    const need = (data.catSids && data.catSids[sec]) || [];
    return need.every((sid) => data.doneBy && data.doneBy[sid]);
  }
  function buildGroups() {
    const map = new Map();
    const items = (data && data.items) || [];
    // names that live on the Categories tab -> never repeated as a tag
    const catKeys = { general: new Set(), bdsm: new Set(), any: new Set() };
    items.filter(isCat).forEach((it) => {
      const k = mergeKey(it.name); if (!k) return;
      catKeys[secOf(it.sid)].add(k); catKeys.any.add(k);
    });
    items.forEach((it) => {
      if (isCat(it)) return;                                          // categories stay on the Categories tab
      const sec = secOf(it.sid), mk = mergeKey(it.name);
      if (!secReady(sec)) return;                                     // wait for this section's category lists: no tile appears and vanishes again
      if (mk && (DEDUPE_ACROSS_SECTIONS ? catKeys.any : catKeys[sec]).has(mk)) return;   // already a category
      const k = sec + ':' + (mk || it.link);                          // BDSMHole never shares a tile with the other sites
      let g = map.get(k);
      if (!g) { g = { key: k, sec, name: it.name, letter: it.letter, members: [], sids: [] }; map.set(k, g); }
      g.members.push(it);
      if (!g.sids.includes(it.sid)) g.sids.push(it.sid);
    });
    groupMap = map;
    return [...map.values()];
  }
  // FreeSexVideos + PornVideoBB category lists (all a Superporn tile needs), from this load or the saved copy
  function mergeCandidates() {
    const d = data;
    if (d && d.mergeDone) return d.items.filter((it) => MERGE_INTO_SP.includes(it.sid));
    try {
      const c = JSON.parse(localStorage.getItem(MERGE_CACHE_KEY) || 'null');
      if (c && Date.now() - c.at < MERGE_CACHE_TTL && c.items && c.items.length) return c.items.map((x) => ({ name: x.n, link: x.l, sid: x.s }));
    } catch (e) {}
    return null;
  }
  function saveMergeCache(d) {
    const items = d.items.filter((it) => MERGE_INTO_SP.includes(it.sid));
    if (!MERGE_INTO_SP.every((sid) => items.some((it) => it.sid === sid))) return;   // a website failed: keep the older copy
    try { localStorage.setItem(MERGE_CACHE_KEY, JSON.stringify({ at: Date.now(), items: items.map((it) => ({ n: it.name, l: it.link, s: it.sid })) })); } catch (e) {}
  }
  // Superporn category tile -> combined feed with its merged FreeSexVideos / PornVideoBB categories
  window.tgOpenSuperporn = async function (link, name) {
    try {
      loadAll(false);
      let cands = mergeCandidates();
      if (!cands && data && data.mergeReady) {                  // first visit only: wait (briefly) for the two small lists
        const tab = activeTab, idx = navIdx;
        setStatus(`Loading "${name}"…`, true);
        await Promise.race([data.mergeReady, new Promise((r) => setTimeout(r, 4000))]);
        if (activeTab !== tab || navIdx !== idx || sectionMenuOpen) return;   // the user went somewhere else meanwhile
        cands = mergeCandidates() || (data ? data.items.filter((it) => MERGE_INTO_SP.includes(it.sid)) : []);
      }
      const k = mergeKey(name), seen = new Set([linkKey(link)]);
      const others = (cands || []).filter((c) => mergeKey(c.name) === k && !seen.has(linkKey(c.link)) && seen.add(linkKey(c.link)));
      if (others.length) {
        const members = [{ link, sid: 'superporn' }, ...others].map((x) => ({ link: x.link, sid: x.sid, label: SITE_NAMES[x.sid] || x.sid }));
        openTagMix(TAGMIX_PREFIX + 'sp-' + k.replace(/\s+/g, '-'), name, members);
        return;
      }
    } catch (e) { console.error('[tags&genres] superporn merge', e); }
    openCategoryFeed(link, name);
  };

  // Genre / tag clicked on a video: every same-named category OR tag of the websites in `scope` (all | general | bdsm).
  // Returns [{ link, sid, label }] with the clicked link first, or null when the lists are not available.
  const SCOPE_SIDS = { all: ['superporn', 'fullporno', 'pornvideobb', 'bdsmhole'], general: ['superporn', 'fullporno', 'pornvideobb'], bdsm: ['bdsmhole'] };
  const SID_ALIAS = { freesexvideos: 'fullporno' };
  window.tgMixMembers = async function (link, name, scope, clickedSid) {
    loadAll(false);
    if (data && data.allReady) await Promise.race([data.allReady, new Promise((r) => setTimeout(r, 7000))]);
    if (!data || !data.items.length) return null;
    const k = mergeKey(name); if (!k) return null;
    const allowed = SCOPE_SIDS[scope] || SCOPE_SIDS.all;
    const seen = new Set([linkKey(link)]);
    const sid0 = SID_ALIAS[clickedSid] || clickedSid || '';
    const members = [{ link, sid: clickedSid || sid0, label: SITE_NAMES[sid0] || clickedSid || '' }];
    data.items.forEach((it) => {
      if (!allowed.includes(it.sid) || mergeKey(it.name) !== k) return;
      const lk = linkKey(it.link); if (seen.has(lk)) return;
      seen.add(lk);
      members.push({ link: it.link, sid: it.sid, label: SITE_NAMES[it.sid] || it.sid });
    });
    members.key = k;
    return members;
  };

  const LKEY = 'pa_tg_list_v2', LTTL = 24 * 3600000;
  function cachedList() {
    try { const c = JSON.parse(localStorage.getItem(LKEY) || 'null'); if (c && Array.isArray(c.items) && c.items.length && Date.now() - c.at < LTTL) return c; } catch (e) {}
    return null;
  }
  function saveList(d) {
    try { localStorage.setItem(LKEY, JSON.stringify({ at: d.at, items: d.items.map(({ name, link, sid, thumb, kind }) => ({ name, link, sid, thumb, kind })) })); } catch (e) {}
  }
  async function loadAll(force) {
    if (!force && data && (data.loading || (data.done && data.items.length))) return;
    const c = !force && !data && cachedList();
    if (c) {                                                       // saved copy (24 h): the page shows at once
      data = { at: c.at, items: c.items.map((it) => ({ ...it, letter: letterOf(it.name) })), seen: new Set(), pending: 0, total: 0,
               loading: false, done: true, failed: 0, mergeDone: true, mergeReady: Promise.resolve(), allReady: Promise.resolve(), doneBy: {} };
      return;
    }
    const d = data = { at: Date.now(), items: [], seen: new Set(), pending: 0, total: 0, loading: true, done: false, failed: 0 };
    let markMergeReady;
    d.mergeReady = new Promise((r) => { markMergeReady = r; });
    let markAllReady;
    d.allReady = new Promise((r) => { markAllReady = r; });
    d.doneBy = {};
    const add = (list, sid, kind) => (list || []).forEach((c) => {
      // key = full link minus hash: some sites carry the tag identity in the
      // query string (pornvideobb /zone_video/?cat=<name>), the path alone would
      // collapse all of them into one entry
      const link = c && c.link || '', key = link.split('#')[0], name = c && c.name ? String(c.name).trim() : '';
      if (!key || !name || d.seen.has(key)) return;
      try { if (typeof isAllVideosLink === 'function' && isAllVideosLink(key)) return; } catch (e) {}
      d.seen.add(key);
      d.items.push({ name, link, sid, kind, thumb: c.thumbnail || '', letter: letterOf(name) });
    });
    const job = async (sid, startUrl, extra, kind) => {
      try {
        let url = startUrl; const visited = new Set();
        for (let i = 0; i < 40 && url && !visited.has(url); i++) {
          visited.add(url);
          const res = await fetch('/api/scrape-categories', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url, ...(extra || {}) }) });
          if (!res.ok) { if (!i) throw new Error('HTTP ' + res.status); break; }
          const j = await res.json();
          if (j.error) { if (!i) throw new Error(j.error); break; }
          const before = d.items.length;
          add(j.categories, sid, kind);
          if (i > 0 && d.items.length === before) break;           // a page with nothing new = the end
          schedule();
          url = j.next_page || (!extra && typeof guessNextUrl === 'function' ? guessNextUrl(url, i + 2) : '') || '';
        }
      } catch (e) { d.failed++; }
      d.doneBy[sid] = true;
      if (!d.mergeDone && MERGE_INTO_SP.every((x) => d.doneBy[x])) { d.mergeDone = true; saveMergeCache(d); markMergeReady(); }
      d.pending--;
      d.items.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) || a.sid.localeCompare(b.sid));
      if (d.pending <= 0) { d.loading = false; d.done = true; if (d.items.length && !d.failed) saveList(d); markAllReady(); }
      schedule();
    };
    const jobs = [];
    // category lists: loaded only so their names can be left out of the tags (kind 'cat')
    d.catSids = { general: [], bdsm: [] };
    (typeof COMBINED_CATEGORY_SOURCES !== 'undefined' ? COMBINED_CATEGORY_SOURCES : []).forEach((s) => { jobs.push([s.id, s.indexUrl, null, 'cat']); d.catSids[secOf(s.id)].push(s.id); });
    // tag lists (kind 'tag')
    if (typeof PORN_TAGS_URL !== 'undefined') jobs.push(['fullporno', PORN_TAGS_URL, { mode: 'tags' }, 'tag']);
    if (typeof PVB_TAGS_URL !== 'undefined') jobs.push(['pornvideobb', PVB_TAGS_URL, { mode: 'tags' }, 'tag']);
    if (typeof BDSM_TAGS_URL !== 'undefined') jobs.push(['bdsmhole', BDSM_TAGS_URL, { mode: 'tags' }, 'tag']);
    d.pending = d.total = jobs.length;
    jobs.forEach((j) => job(j[0], j[1], j[2], j[3]));
  }

  // ---------------------------------------------------------------- thumbnails: the first video of the tag's own feed
  const TKEY = 'pa_tg_thumbs_v2', TTTL = 7 * 86400000;
  const PIX = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
  let thumbs = {}, thumbsAt = Date.now(), saveT = 0, inflight = 0, io = null;
  try {
    let t = JSON.parse(localStorage.getItem(TKEY) || 'null');
    if (!t) {                                                      // keep the thumbnails saved before tiles were split into General / BDSM
      const o = JSON.parse(localStorage.getItem('pa_tg_thumbs_v1') || 'null');
      if (o && o.map) t = { at: o.at, map: Object.fromEntries(Object.entries(o.map).map(([k, u]) => ['general:' + k, u])) };
    }
    if (t && t.map && Date.now() - t.at < TTTL) { thumbs = t.map; thumbsAt = t.at; }
  } catch (e) {}
  // thumbnail pipeline: only tiles near the viewport are fetched, on-screen ones first, requests for tiles that were
  // scrolled past are dropped, tiles that already carry an image from their list are never fetched, and idle time
  // is used to warm the next batch so it is ready before the user scrolls to it
  const tried = new Set(), queue = [], pending = new Set(), near = new Set(), warm = new Set(), fails = {}, elOf = new Map();
  const CONC = 6, CHUNK = 4;
  const thumbOf = (g) => thumbs[g.key] || (g.members.find((m) => m.thumb) || {}).thumb || '';
  function saveThumbs() {
    clearTimeout(saveT);
    saveT = setTimeout(() => { try { localStorage.setItem(TKEY, JSON.stringify({ at: thumbsAt, map: thumbs })); } catch (e) {} }, 800);
  }
  window.addEventListener('pagehide', () => { try { localStorage.setItem(TKEY, JSON.stringify({ at: thumbsAt, map: thumbs })); } catch (e) {} });
  function setTileThumb(key, url) {
    const v = viewEl(); if (!v) return;
    v.querySelectorAll(`.tg-card[data-key="${CSS.escape(key)}"] img`).forEach((img) => {
      img.parentElement.classList.remove('tg-wait');
      if (url) {
        const pre = new Image(); pre.referrerPolicy = 'no-referrer';
        pre.onload = () => { img.style.opacity = ''; img.src = url; };   // swap only once the image is really loaded: no blank flash
        pre.onerror = () => { img.style.opacity = 0; };
        pre.src = url;
      }
    });
  }
  function need(k) { const g = groupMap.get(k); return !!g && !thumbs[k] && !thumbOf(g) && (fails[k] || 0) < 2; }
  function enqueue(k, isWarm) {
    if (pending.has(k)) return;
    if (!need(k)) { if (!thumbs[k]) setTileThumb(k, thumbOf(groupMap.get(k) || { key: k, members: [] })); return; }
    pending.add(k); queue.push(k); if (isWarm) warm.add(k);
  }
  // on-screen tiles first (closest to the middle of the screen), then the ones just outside it
  function rank(k) {
    const el = elOf.get(k);
    if (!el || !el.isConnected) return warm.has(k) ? 1e6 : 1e9;
    const r = el.getBoundingClientRect(), vh = window.innerHeight || 800;
    const on = r.bottom > 0 && r.top < vh;
    return (on ? 0 : 5e4) + Math.abs(r.top - vh / 3);
  }
  // one /api/scrape call for a few tags; resolves (never rejects) with the keys that should be tried again
  function fetchChunk(gs) {
    const retry = [];
    const miss = (g) => { fails[g.key] = (fails[g.key] || 0) + 1; if (fails[g.key] >= 2) { tried.add(g.key); setTileThumb(g.key, ''); } else retry.push(g.key); };
    const ctl = window.AbortController ? new AbortController() : null, to = setTimeout(() => { if (ctl) ctl.abort(); }, 9000);
    return fetch('/api/scrape', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctl ? ctl.signal : undefined, body: JSON.stringify({ urls: gs.map((g) => g.members[0].link) }) })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        const res = (j && j.results) || [];
        gs.forEach((g, i) => {
          const it = res[i] && (res[i].items || []).find((x) => x && x.thumbnail);
          if (it) { thumbs[g.key] = it.thumbnail; tried.add(g.key); setTileThumb(g.key, it.thumbnail); } else miss(g);
        });
        saveThumbs();
      })
      .catch(() => { gs.forEach((g) => { if (!retry.includes(g.key)) miss(g); }); })
      .then(() => { clearTimeout(to); return retry; });
  }
  function pump() {
    if (activeTab !== PORN_TAGS_TAB || document.hidden) return;       // only the section on screen may use the network
    for (let i = queue.length - 1; i >= 0; i--) {                    // forget what is no longer wanted
      const k = queue[i];
      if (!need(k) || (!near.has(k) && !warm.has(k))) { queue.splice(i, 1); pending.delete(k); warm.delete(k); }
    }
    while (inflight < CONC && queue.length) {
      queue.sort((x, y) => rank(x) - rank(y));
      const keys = queue.splice(0, CHUNK), gs = keys.map((k) => groupMap.get(k)).filter(Boolean);
      if (!gs.length) continue;
      inflight++;
      const done = () => { keys.forEach((k) => { pending.delete(k); warm.delete(k); }); inflight--; pump(); };
      fetchChunk(gs).then((retry) => retry.forEach((k) => queue.push(k))).finally(done);
    }
    if (!queue.length && !inflight) idleWarm();
  }
  let warmT = 0;
  function idleWarm() {                                              // quiet moment: fetch the thumbnails of the next batch ahead of the scroll
    clearTimeout(warmT);
    warmT = setTimeout(() => {
      if (queue.length || inflight || activeTab !== PORN_TAGS_TAB || document.hidden) return;
      const nextKeys = cur.items.slice(cur.shown, cur.shown + BATCH).map((g) => g.key).filter(need);
      if (!nextKeys.length) return;
      nextKeys.slice(0, 6).forEach((k) => enqueue(k, true));
      pump();
    }, 400);
  }
  function observeThumbs(nodes, reset) {
    if (!('IntersectionObserver' in window)) return;
    if (!io) io = new IntersectionObserver((entries) => {
      entries.forEach((e) => {
        const k = e.target.dataset.key; if (!k) return;
        if (e.isIntersecting) { near.add(k); enqueue(k, false); }
        else near.delete(k);                                         // scrolled past: its request is dropped if it did not start yet
      });
      pump();
    }, { rootMargin: '700px 0px' });
    if (reset) { io.disconnect(); near.clear(); elOf.clear(); }
    (nodes || []).forEach((t) => { elOf.set(t.dataset.key, t); io.observe(t); });
  }

  // ---------------------------------------------------------------- view
  const viewEl = () => document.getElementById('tgView');
  const isFav = (it) => !!(F() && F().hasCategory(it.link));
  const favCount = (g) => g.members.filter(isFav).length;
  const anyFav = (g) => favCount(g) > 0;
  const allFav = (g) => favCount(g) === g.members.length;
  function tileHtml(g) {
    const on = anyFav(g), th = thumbOf(g);
    return `<div class="tg-card${on ? ' is-fav' : ''}" role="link" tabindex="0" data-key="${esc(g.key)}" title="${esc(g.name)}">` +
      `<div class="thumb"><img src="${esc(th || PIX)}" decoding="async" alt="${esc(g.name)}" referrerpolicy="no-referrer" onerror="this.style.opacity=0">` +
      (tg.sec === 'all' ? `<span class="site-label s-${g.sec}">${SEC_NAMES[g.sec]}</span>` : '') +
      `<span class="tg-heart" role="button" tabindex="0" aria-pressed="${on}" aria-label="${on ? 'Remove from favorites' : 'Add to favorites'}">${HEART}</span></div>` +
      `<div class="info"><div class="title">${esc(g.name)}</div></div></div>`;
  }
  function build() {
    const feed = document.querySelector(`.feed[data-site="${PORN_TAGS_TAB}"]`);
    if (!feed || viewEl()) return;
    feed.querySelector('.feed-header').insertAdjacentHTML('afterend', `<div class="tg-view" id="tgView">
      <div class="tg-tools">
        <div class="badges tg-sec-bar" id="tgSecBar" hidden></div>
        <div class="tg-search-sticky"><input id="tgSearch" type="search" placeholder="Search tags & genres (e.g. milf, bondage)…" autocomplete="off" aria-label="Search tags and genres"></div>
        <div class="tg-chips" id="tgChips"></div>
      </div>
      <div class="tg-az" id="tgAz"></div>
      <div class="tg-status" id="tgStatus"></div>
      <div class="tg-list" id="tgList"></div>
      <div class="tg-tail" id="tgTail"></div>
    </div>`);
    // the page was rebuilt (user came back from another section): what was painted before is gone from the DOM,
    // so forget it - otherwise render() thinks the grid is already up to date and leaves it empty
    cur.keys = ''; cur.paintedSig = ''; cur.painted = 0; cur.waitKey = ''; cur.jump = '';
    if (cur.moreIO) { cur.moreIO.disconnect(); cur.moreIO = null; }
    if (io) { io.disconnect(); io = null; }
    near.clear(); elOf.clear();
    const v = viewEl(), s = v.querySelector('#tgSearch');
    s.value = tg.q;
    let t = 0;
    s.addEventListener('input', () => { tg.q = s.value; clearTimeout(t); t = setTimeout(render, 110); });
    s.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); s.value = ''; tg.q = ''; render(); } });
    v.querySelector('#tgChips').addEventListener('click', (e) => {
      const c = e.target.closest('[data-tgs]'); if (!c) return;
      if (c.dataset.tgs === 'saved') tg.saved = !tg.saved; else { tg.site = c.dataset.tgs; }
      render();
      listToTop();
    });
    v.querySelector('#tgSecBar').addEventListener('click', (e) => {
      const c = e.target.closest('[data-tgsec]'); if (!c || c.dataset.tgsec === tg.sec) return;
      if (typeof setGlobalFilter === 'function') { setGlobalFilter(c.dataset.tgsec); return; }   // one filter for the whole site
      tg.sec = c.dataset.tgsec;
      render();
      listToTop();
    });
    v.querySelector('#tgAz').addEventListener('click', (e) => {
      const b = e.target.closest('[data-l]'); if (!b) return;
      const L = b.dataset.l, idx = cur.items.findIndex((g) => g.letter === L);
      jumpTo(L);
    });
    v.querySelector('#tgStatus').addEventListener('click', (e) => { if (e.target.closest('[data-retry]')) { loadAll(true); cur.keys = ''; render(); } });
    const list = v.querySelector('#tgList');
    list.addEventListener('click', (e) => {
      const h = e.target.closest('.tg-heart');
      const p = e.target.closest('.tg-card'); if (!p) return;
      e.preventDefault();
      const g = groupMap.get(p.dataset.key); if (!g) return;
      if (h) {
        e.stopPropagation();
        const remove = allFav(g);                                   // all of its sources saved -> unsave them, otherwise save the missing ones
        g.members.forEach((m) => { if (remove ? isFav(m) : !isFav(m)) F().toggleCategory(m.link, g.name, SEC_NAMES[g.sec], m.thumb); });
        F().toast(!remove ? `♥ Added “${g.name}” to Tags & genres` : `Removed “${g.name}”`);
        paint(p);
        if (tg.saved) render(); else updateChips();
        return;
      }
      openGroup(g);
    });
    list.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const t = e.target.closest('.tg-heart') || (e.target.classList.contains('tg-card') ? e.target : null);
      if (t) { e.preventDefault(); t.click(); }
    });
  }
  // a new filter (General / BDSM / All, a website chip, Saved) starts the list again: show it from the TOP (phones keep the old scroll position otherwise)
  function listToTop() {
    const go = () => window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    go();
    requestAnimationFrame(go);
    setTimeout(go, 120);
    setTimeout(go, 400);                                            // after the new tiles have been laid out
  }
  function openGroup(g) {
    try {
      const first = g.members[0];
      if (first.sid && first.sid !== activeSourceId) { activeSourceId = first.sid; activeFeedId = feedOfSource(first.sid).id; renderSiteTabs(); }
      if (g.members.length === 1) { openCategoryFeed(first.link, g.name); return; }
      // shared tag: ONE combined feed from every website that has it
      openTagMix(TAGMIX_PREFIX + g.key.replace(/\s+/g, '-'), g.name, g.members.map((m) => ({ link: m.link, sid: m.sid, label: SITE_NAMES[m.sid] || m.sid })));
    } catch (e) { console.error('[tags&genres] open', e); }
  }
  function paint(p) {
    const g = groupMap.get(p.dataset.key); if (!g) return;
    const on = anyFav(g);
    p.classList.toggle('is-fav', on);
    const h = p.querySelector('.tg-heart');
    if (h) { h.setAttribute('aria-pressed', String(on)); h.setAttribute('aria-label', on ? 'Remove from favorites' : 'Add to favorites'); }
  }
  function updateChips() {
    syncSec();
    const v = viewEl(); if (!v || !data) return;
    const groups = buildGroups();
    const n = { all: groups.length, general: 0, bdsm: 0 };
    groups.forEach((g) => { n[g.sec]++; });
    const chip = (id, label) => {
      const state = tg.sec === id ? 'active' : (tg.sec === 'all' ? '' : 'dim');
      return `<span data-tgsec="${id}" role="tab" aria-selected="${tg.sec === id}" class="chip-btn ${id === 'all' ? '' : 'chip-' + id} ${state}">${label}${data.loading ? '' : `<span class="n">${n[id]}</span>`}</span>`;
    };
    v.querySelector('#tgSecBar').innerHTML = '';
    const saved = groups.filter((g) => (tg.sec === 'all' || g.sec === tg.sec) && anyFav(g)).length;
    v.querySelector('#tgChips').innerHTML = `<button type="button" class="tg-chip tg-chip-fav${tg.saved ? ' on' : ''}" data-tgs="saved">♥ Saved <span class="n">${saved}</span></button>`;
  }
  const SKEL = '<div class="tg-card tg-skel"><div class="thumb"></div><div class="info"><div class="title">&nbsp;</div></div></div>'.repeat(18);
  function sectionsHtml(items) {
    const out = []; let L = null, buf = [];
    const flush = () => { if (buf.length) out.push(`<div class="tg-sec" data-letter="${esc(L)}"><div class="tag-letter">${esc(L)}</div><div class="tg-grid">${buf.join('')}</div></div>`); buf = []; };
    items.forEach((g) => { if (g.letter !== L) { flush(); L = g.letter; } buf.push(tileHtml(g)); });
    flush();
    return out.join('');
  }
  function appendTiles(from, to) {
    const v = viewEl(), list = v && v.querySelector('#tgList'); if (!list) return;
    const part = cur.items.slice(from, to); if (!part.length) return;
    const last = list.lastElementChild;
    let first = part, rest = [];
    if (last && last.dataset.letter) {                              // continue the letter section that is already open
      let n = 0; while (n < part.length && part[n].letter === last.dataset.letter) n++;
      if (n) { last.querySelector('.tg-grid').insertAdjacentHTML('beforeend', part.slice(0, n).map(tileHtml).join('')); }
      rest = part.slice(n);
    } else rest = part;
    if (rest.length) list.insertAdjacentHTML('beforeend', sectionsHtml(rest));
    cur.keys = cur.items.slice(0, to).map((g) => g.key).join('|');
    const added = [...list.querySelectorAll('.tg-card')].slice(from);
    observeThumbs(added, false);
  }
  // How a tile appears (like any normal site): the page is revealed IN ORDER, one tile at a time, and a tile is drawn only
  // when its own thumbnail is completely loaded - no empty / shimmering cards. Every tile is fetched on its own (10 in
  // parallel), so the first ones show up after one request and a slow tile never holds back the whole page for long.
  // A tag whose thumbnail can't be found (2 tries) or that takes too long is drawn without image; it fades in later if it arrives.
  const ready = new Set();                                          // keys whose thumbnail is done (loaded or given up on)
  const ones = new Map();                                           // key -> promise of resolveOne
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const slots = { n: 0, q: [] }, SLOTS = 10;
  function slot(fn) {                                               // at most SLOTS requests at once, first come first served
    return new Promise((res) => {
      const run = () => {
        slots.n++;
        Promise.resolve().then(fn).catch(() => {}).then(() => { slots.n--; res(); const nx = slots.q.shift(); if (nx) nx(); });
      };
      if (slots.n < SLOTS) run(); else slots.q.push(run);
    });
  }
  function preloadImages(urls, limit) {
    urls = [...new Set(urls.filter(Boolean))];
    if (!urls.length) return Promise.resolve();
    return new Promise((resolve) => {
      let left = urls.length;
      const t = setTimeout(resolve, limit);
      const done = () => { if (--left <= 0) { clearTimeout(t); resolve(); } };
      urls.forEach((u) => {
        const im = new Image(); im.referrerPolicy = 'no-referrer';
        im.onload = () => { (im.decode ? im.decode().catch(() => {}) : Promise.resolve()).then(done); };
        im.onerror = done;
        im.src = u;
      });
    });
  }
  function resolveOne(g) {
    let p = ones.get(g.key); if (p) return p;
    p = (async () => {
      for (let t = 0; t < 2 && need(g.key); t++) {
        for (let w = 0; pending.has(g.key) && w < 70; w++) await sleep(120);   // the background pre-fetch may already be on it
        if (!need(g.key)) break;
        pending.add(g.key);
        let skipped = false;
        try { await slot(async () => { if (cur.want && !cur.want.has(g.key)) { skipped = true; return; } await fetchChunk([g]); }); }
        finally { pending.delete(g.key); }
        if (skipped) { ones.delete(g.key); return; }                // filter / search changed while it waited in line: not needed any more
      }
      await preloadImages([thumbOf(g)], 6000);
      ready.add(g.key);
    })();
    ones.set(g.key, p);
    return p;
  }
  // scrolled near the end: ask for the next page (render() reveals it tile by tile as the thumbnails arrive)
  function loadMore() {
    if (cur.shown >= cur.items.length || cur.painted < cur.shown) return;   // the previous page is still being revealed
    cur.shown = Math.min(cur.items.length, cur.shown + BATCH);
    render();
  }
  window.tgLoadMore = () => loadMore();
  // start on the next page while the user is still looking at the current one
  function prefetchAhead() { cur.items.slice(cur.shown, cur.shown + BATCH).forEach(resolveOne); }
  // tail under the grid: spinner + sentinel while tiles remain (or lists are still arriving), like the other sections
  function drawTail() {
    const v = viewEl(), tail = v && v.querySelector('#tgTail'); if (!tail) return;
    if (cur.moreIO) cur.moreIO.disconnect();
    const more = cur.painted < cur.items.length;
    if (!more && !(data && data.loading)) { tail.innerHTML = ''; return; }
    tail.innerHTML = `<div class="tg-status"><span class="tg-spin"></span><span>${more ? `${cur.painted} of ${cur.items.length} · loading more as you scroll` : 'Loading more tags & genres…'}</span></div>` + (more ? '<div class="tg-sentinel"></div>' : '');
    const sn = tail.querySelector('.tg-sentinel'); if (!sn) return;
    if (!('IntersectionObserver' in window)) { cur.shown = cur.items.length; render(); return; }
    if (!cur.moreIO) cur.moreIO = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) loadMore(); }, { rootMargin: '2200px 0px' });
    cur.moreIO.observe(sn);                                         // observing again re-reports: keeps loading while the sentinel is still near
  }
  async function jumpTo(L) {                                        // letter not on the page yet: reveal page after page until it is there, then scroll
    cur.jump = L; const sig = cur.sig;
    for (let n = 0; n < 3000 && cur.jump === L && sig === cur.sig; n++) {
      const i = cur.items.findIndex((g) => g.letter === L);
      if (i < 0 || cur.painted > i) break;
      if (cur.painted >= cur.shown) loadMore();
      await sleep(100);
    }
    goJump();
  }
  function goJump() {                                               // scroll to the pending A-Z letter once its tiles exist
    const v = viewEl(); if (!v || !cur.jump) return;
    const row = v.querySelector(`.tg-sec[data-letter="${CSS.escape(cur.jump)}"]`);
    if (row) { cur.jump = ''; row.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  }
  function render() {
    syncSec();
    const v = viewEl(); if (!v) return;
    if (!data) loadAll(false);
    if (!data) return;
    updateChips();                                                  // also rebuilds groupMap (only the tags that are ready)
    const st = v.querySelector('#tgStatus'), list = v.querySelector('#tgList');
    const q = tg.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    cur.items = [...groupMap.values()]
      .filter((g) => (tg.sec === 'all' || g.sec === tg.sec) && (!tg.saved || anyFav(g)) && q.every((w) => g.name.toLowerCase().includes(w)))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) || a.sec.localeCompare(b.sec));
    const items = cur.items;
    const sig = tg.sec + '|' + tg.saved + '|' + q.join(' ');
    if (sig !== cur.sig) { cur.sig = sig; cur.shown = BATCH; cur.keys = ''; cur.jump = ''; }   // new filter / search: start again from the first batch
    cur.shown = Math.min(Math.max(cur.shown, BATCH), items.length);
    cur.want = new Set(items.slice(0, cur.shown + BATCH).map((g) => g.key));   // what is worth fetching right now
    if (data.loading && !items.length) {                            // nothing ready yet: placeholders
      if (!list.querySelector('.tg-skel')) { list.innerHTML = `<div class="tg-sec"><div class="tg-grid">${SKEL}</div></div>`; v.querySelector('#tgAz').innerHTML = ''; cur.keys = ''; }
      v.querySelector('#tgTail').innerHTML = '';
      st.innerHTML = `<span class="tg-spin"></span><span>Loading tags &amp; genres… ${data.total - data.pending} of ${data.total} lists</span>`;
      return;
    }
    // reveal in order: the tiles of this page whose thumbnails are done (a prefix), the rest follow as they finish
    const target = items.slice(0, cur.shown);
    target.forEach(resolveOne);
    let n = 0; while (n < target.length && ready.has(target[n].key)) n++;
    cur.painted = n;
    if (n < target.length && cur.waitKey !== target[n].key) {       // come back as soon as the next tile in line is done
      const wk = target[n].key; cur.waitKey = wk;
      resolveOne(target[n]).then(() => { if (cur.waitKey === wk) cur.waitKey = ''; schedule(); });
    }
    const keys = target.slice(0, n).map((g) => g.key).join('|');
    const changed = keys !== cur.keys || !!list.querySelector('.tg-skel') || (n > 0 && !list.querySelector('.tg-card'));
    if (!n && target.length) {                                      // first tile of a new filter/search is still loading
      if (cur.paintedSig !== sig || list.querySelector('.tg-skel')) {
        list.innerHTML = ''; cur.keys = ''; cur.paintedSig = sig;
        v.querySelector('#tgAz').innerHTML = ''; v.querySelector('#tgTail').innerHTML = '';
        if (cur.moreIO) cur.moreIO.disconnect();
      }
      st.innerHTML = '<span class="tg-spin"></span><span>Loading…</span>';
      return;
    }
    if (changed) {                                                  // only touch the grid when what is visible really changed
      const prevN = cur.keys ? cur.keys.split('|').length : 0;
      if (prevN && prevN < n && cur.paintedSig === sig && keys.startsWith(cur.keys + '|')) {
        appendTiles(prevN, n);                                      // same tiles as before + new ones: add them BELOW, touch nothing else
      } else {
        const vh = window.innerHeight || 800;                       // new tags arrived in the middle (A-Z order): keep the viewport where it was
        const a = [...list.querySelectorAll('.tg-card')].find((c) => c.getBoundingClientRect().bottom > 0 && c.getBoundingClientRect().top < vh);
        const ak = a && a.dataset.key, at = a ? a.getBoundingClientRect().top : 0;
        list.innerHTML = sectionsHtml(items.slice(0, n));
        cur.keys = keys; cur.paintedSig = sig;
        observeThumbs([...list.querySelectorAll('.tg-card')], true);
        if (ak) { const t = list.querySelector(`.tg-card[data-key="${CSS.escape(ak)}"]`); if (t) { const d = t.getBoundingClientRect().top - at; if (Math.abs(d) > 1) window.scrollBy({ top: d, left: 0, behavior: 'instant' }); } }
      }
    }
    if (n >= target.length) prefetchAhead();
    const letters = [...new Set(items.map((g) => g.letter))].sort((a, b) => (a === '#' ? -1 : b === '#' ? 1 : a.localeCompare(b)));
    v.querySelector('#tgAz').innerHTML = letters.map((L) => `<button type="button" data-l="${esc(L)}">${esc(L)}</button>`).join('');
    drawTail();
    if (cur.jump) goJump();
    const what = tg.sec === 'all' ? '' : ` · ${SEC_NAMES[tg.sec]}`;
    if (data.loading) st.innerHTML = `<span class="tg-spin"></span><span>${items.length} ready · loading lists… ${data.total - data.pending} of ${data.total}</span>`;
    else if (!data.items.length) st.innerHTML = `<span>Could not load any tags or genres.</span> <button type="button" class="tg-retry" data-retry="1">Try again</button>`;
    else if (!items.length) st.innerHTML = `<span>${tg.saved && !q.length ? 'Nothing saved yet. Tap the ♥ on any tag.' : 'No matching tags or genres.'}</span>`;
    else st.innerHTML = `<span>${items.length} tag${items.length === 1 ? '' : 's'} &amp; genres${what}${data.failed ? ' · some lists could not load' : ''}</span>${data.failed ? ' <button type="button" class="tg-retry" data-retry="1">Retry</button>' : ''}`;
  }
  function schedule() { if (raf) return; raf = requestAnimationFrame(() => { raf = 0; render(); }); }

  // ---------------------------------------------------------------- page (🏷️ Tags & Genres button, see openPornTags)
  window.tgRenderPage = function (force) { build(); loadAll(!!force); render(); };
  window.tgRefresh = function () { syncSec(); render(); listToTop(); };   // called when General / BDSM / All is pressed on this page
  window.tgNames = function () { try { return buildGroups().map((g) => g.name); } catch (e) { return []; } };
  // a category / tag by its name (all websites that have it): { name, members: [{ link, sid, label }] } or null
  window.tgFindByName = async function (name) {
    try { loadAll(false); if (data && data.allReady) await Promise.race([data.allReady, new Promise((r) => setTimeout(r, 5000))]); } catch (e) {}
    const k = mergeKey(name);
    if (!k || !data) return null;
    const hits = (data.items || []).filter((it) => it.link && mergeKey(it.name) === k);
    if (!hits.length) return null;
    const general = hits.filter((h) => secOf(h.sid) === 'general');
    const pick = general.length ? general : hits;                   // BDSMHole is never mixed with the other websites
    const seen = new Set(), members = [];
    pick.forEach((m) => { const lk = linkKey(m.link); if (seen.has(lk)) return; seen.add(lk); members.push({ link: m.link, sid: m.sid, label: SITE_NAMES[m.sid] || m.sid }); });
    return { name: pick[0].name, members };
  };
  if (window.tgPendingRender && activeTab === PORN_TAGS_TAB) { window.tgPendingRender = false; window.tgRenderPage(false); }
  window.tgOnCategoriesRendered = function () { /* nothing: the tag / category lists load only when Tags & Genres is opened or a Superporn tile needs them (tgOpenSuperporn calls loadAll itself) */ };
  const wait = setInterval(() => { if (F() && F().onChange) { clearInterval(wait); F().onChange(() => { const v = viewEl(); if (v) { v.querySelectorAll('.tg-card').forEach(paint); updateChips(); } }); } }, 200);
})();
