
/* ===================== Favorites (hearts + sticky bar + categorized panel) =====================
   Self-contained: decorates cards as they are rendered (MutationObserver), so no card builder had to change.
   Stored on this device in localStorage ('pa_favorites_v1'); Export / Import in the panel moves them between devices. */
(function () {
  'use strict';
  const KEY = 'pa_favorites_v1';
  const TYPES = {
    video:    { icon: '🎬', label: 'Videos',           one: 'Video' },
    cam:      { icon: '📹', label: 'Cams',             one: 'Cam' },
    camnet:   { icon: '📡', label: 'Cam networks',     one: 'Cam network' },
    channel:  { icon: '📺', label: 'Live channels',    one: 'Live channel' },
    star:     { icon: '⭐', label: 'Stars',            one: 'Star' },
    category: { icon: '🏷️', label: 'Categories',       one: 'Category' },
    series:   { icon: '🎞️', label: 'Series & studios', one: 'Series' },
    network:  { icon: '🌐', label: 'Networks',         one: 'Network' },
  };
  const ORDER = Object.keys(TYPES);
  const HEART = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>';

  // ---- app globals (declared by the main script); guarded so this file can never break the page
  const gTab = () => (typeof activeTab !== 'undefined' ? activeTab : null);
  const gItems = () => (typeof cardItemByLink !== 'undefined' ? cardItemByLink : new Map());
  const gInfo = () => (typeof mainPlayerInfo !== 'undefined' ? mainPlayerInfo : null);
  const tabIs = (which) => {
    const t = gTab();
    if (!t) return false;
    try {
      if (which === 'networks') return t === NETWORKS_TAB;
      if (which === 'series') return t === PORN_SITES_TAB;
      if (which === 'stars') return t === PORNSTARS_TAB;
    } catch (e) {}
    return false;
  };

  // ---- store
  let db = { items: {} };
  /* removed favorites are remembered as {id: time} ("tombstones") so a deletion can sync to other devices */
  const TKEY = 'pa_fav_tomb_v1';
  let tomb = {};
  const listeners = [];
  function load() {
    try {
      const o = JSON.parse(localStorage.getItem(KEY) || 'null');
      db = o && o.items && typeof o.items === 'object' ? o : { items: {} };
    } catch (e) { db = { items: {} }; }
    try {
      const t = JSON.parse(localStorage.getItem(TKEY) || 'null');
      tomb = t && typeof t === 'object' ? t : {};
      const old = Date.now() - 90 * 864e5;
      for (const k of Object.keys(tomb)) if (!(tomb[k] > old)) delete tomb[k];
    } catch (e) { tomb = {}; }
  }
  function saveTomb() { try { localStorage.setItem(TKEY, JSON.stringify(tomb)); } catch (e) {} }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(db)); return true; }
    catch (e) { toast('Could not save favorites (browser storage is full or blocked)'); return false; }
  }
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  /** canonical form of a link; videos ignore the ?query (like the app's own de-duplication), cams / pages keep it */
  const normLink = (u, keepQuery = true) => {
    try { const x = new URL(u); x.hash = ''; return x.origin + x.pathname.replace(/\/+$/, '') + (keepQuery ? x.search : ''); }
    catch (e) { const b = String(u || '').split('#')[0]; return (keepQuery ? b : b.split('?')[0]).replace(/\/+$/, ''); }
  };
  const idOf = (type, key) => type + '|' + key;
  const has = (id) => !!db.items[id];
  const count = () => Object.keys(db.items).length;

  function toggle(rec) {
    const id = idOf(rec.type, rec.key);
    let added;
    if (db.items[id]) { delete db.items[id]; tomb[id] = Date.now(); added = false; }
    else { db.items[id] = { ...rec, id, ts: Date.now() }; delete tomb[id]; added = true; }
    save();
    saveTomb();
    changed();
    listeners.forEach((f) => { try { f(id); } catch (e) {} });      // the account module syncs this
    return added;
  }
  function changed() { refreshHearts(); }

  // ---- describe: turn a rendered element into a favorite record
  const posterOf = (root) => {
    const im = root && root.querySelector('img');
    if (!im) return null;
    const v = im.getAttribute('data-poster') || im.getAttribute('src') || '';
    return v && !/^data:/i.test(v) ? v : null;
  };
  const siteLabel = (el) => ((el.querySelector('.site-label') || {}).textContent || '').trim();
  const slim = (o) => { try { return JSON.parse(JSON.stringify(o)); } catch (e) { return null; } };
  const chipName = (el) => {
    const n = el.firstChild;
    return ((n && n.nodeType === 3 ? n.data : el.textContent) || '').trim();
  };
  const studioType = () => (tabIs('networks') ? 'network' : 'series');

  function describe(el) {
    if (!el || !el.matches) return null;
    // live cam / live TV channel cards
    if (el.matches('a.cam-card')) {
      const link = el.getAttribute('data-cam-link');
      if (!link || link === '#') return null;
      const chan = el.classList.contains('chan-card');
      const img = el.querySelector('img.cam-img');
      let thumbs = [];
      try { thumbs = JSON.parse((img && img.dataset.thumbs) || '[]'); } catch (e) {}
      const item = gItems().get(link);
      return { type: chan ? 'channel' : 'cam', key: normLink(link), link, name: el.getAttribute('data-title') || 'Live',
        sub: chan ? ((el.querySelector('.cam-sub') || {}).textContent || '').trim()
                  : ((item && item._camProvider) || (el.querySelector('.cam-provider') || {}).title || ''),
        thumbs: thumbs.slice(0, 4), item: item ? slim(item) : null };
    }
    // videos
    if (el.matches('a.card[data-detail]')) {
      const link = el.getAttribute('data-detail');
      if (!link) return null;
      const it = gItems().get(link) || {};
      const cm = (typeof cardMetaOf === 'function') ? cardMetaOf(link) : null;     // network + stars shown on the card
      return { type: 'video', key: normLink(link, false), link, name: el.getAttribute('data-title') || 'Video',
        sub: (cm && cm.network && cm.network.name) || '', thumbs: [posterOf(el)].filter(Boolean),
        extra: { duration: it.duration || ((el.querySelector('.dur-badge') || {}).textContent || '') || null, views: it.views || null, rating: it.rating || null,
                 network: (cm && cm.network) || null, stars: cm ? cm.stars.map((x) => x.name) : [] } };
    }
    // category / pornstar / studio tiles
    if (el.matches('a.category-card[data-link]')) {
      const link = el.getAttribute('data-link');
      const star = el.classList.contains('portrait') || tabIs('stars');
      const type = star ? 'star' : tabIs('networks') ? 'network' : tabIs('series') ? 'series' : 'category';
      return { type, key: normLink(link), link, name: el.getAttribute('data-name') || 'Untitled', sub: siteLabel(el), thumbs: [posterOf(el)].filter(Boolean) };
    }
    // standalone series card (image + title + "See all")
    if (el.matches('a.series-card[data-link]')) {
      const link = el.getAttribute('data-link');
      return { type: studioType(), key: normLink(link), link, name: el.getAttribute('data-name') || 'Untitled', sub: el.getAttribute('data-group') || '', thumbs: [posterOf(el)].filter(Boolean) };
    }
    // studio row header (name + "See all videos")
    if (el.matches('.studio-section-head')) {
      const more = el.querySelector('.studio-more[data-link]');
      const link = more && more.getAttribute('data-link');
      if (!link) return null;
      const sec = el.closest('.studio-section');
      return { type: studioType(), key: normLink(link), link, name: more.getAttribute('data-name') || 'Untitled',
        sub: (sec && sec.getAttribute('data-group')) || '', thumbs: [posterOf(sec && sec.querySelector('.studio-row'))].filter(Boolean) };
    }
    // chips under the player: stars, genres, series, uploaders, tags, cam platform
    if (el.matches('.tag-chip')) {
      const link = el.getAttribute('data-meta-link');
      if (link) {
        const type = el.classList.contains('tag-pornstar') ? 'star'
          : (el.classList.contains('tag-series') || el.classList.contains('tag-uploader')) ? 'series' : 'category';
        return { type, key: normLink(link), link, name: el.getAttribute('data-meta-name') || chipName(el), sub: '', thumbs: [] };
      }
      const cur = gInfo() && gItems().get(gInfo().detail);
      if (el.classList.contains('tag-studio') && cur && cur._cam) {
        const name = chipName(el);
        return name ? { type: 'camnet', key: name.toLowerCase(), link: '', name, sub: 'Cam network', thumbs: [] } : null;
      }
    }
    return null;
  }

  // ---- hearts on the page
  const elId = new WeakMap();
  const SEL = 'a.card[data-detail], a.category-card[data-link], a.series-card[data-link], .studio-section-head, a.cam-card, #mainPlayerMeta .tag-chip';
  function mountOf(el) {
    if (el.matches('a.cam-card')) return { host: el.querySelector('.cam-thumb'), cls: '' };
    if (el.matches('a.series-card')) return { host: el.querySelector('.series-thumb'), cls: '' };
    if (el.matches('a.card, a.category-card')) return { host: el.querySelector('.thumb'), cls: '' };
    if (el.matches('.studio-section-head')) return { host: el, cls: 'fav-inline', after: el.querySelector('.studio-name') };
    return { host: el, cls: 'fav-chip' };            // chips: the heart sits inside the chip
  }
  function decorate(el) {
    const m = mountOf(el);
    if (!m.host) return;
    if (m.host.querySelector(':scope > .fav-btn, :scope > .fav-btn-wrap')) return;
    if (m.cls === 'fav-chip' && el.querySelector(':scope > .fav-btn')) return;
    const rec = describe(el);
    if (!rec) return;
    const b = document.createElement('span');
    b.className = 'fav-btn' + (m.cls ? ' ' + m.cls : '');
    b.setAttribute('role', 'button');
    b.tabIndex = 0;
    b.setAttribute('data-fav', '1');
    b.dataset.favId = idOf(rec.type, rec.key);
    elId.set(el, b.dataset.favId);
    b._host = el;
    b.innerHTML = HEART;
    if (m.after && m.after.parentNode === m.host) m.after.after(b); else m.host.appendChild(b);
    paint(b);
  }
  function paint(b) {
    const on = has(b.dataset.favId);
    b.classList.toggle('is-fav', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.title = on ? 'Remove from favorites' : 'Add to favorites';
  }
  let cardMetaT = 0;                                   // a saved video's network / stars finished loading: redraw the panel
  window.addEventListener('cardmeta', () => { clearTimeout(cardMetaT); cardMetaT = setTimeout(() => { try { if (favPanelOpen) renderFavoritesPanel(); } catch (e) {} }, 400); });
  function refreshHearts() {
    document.querySelectorAll('.fav-btn[data-fav]').forEach(paint);
    syncPlayerBtn();
    updateBar();
    if (favPanelOpen) renderFavoritesPanel();
    applyFilter();
  }
  function scan(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.closest && (root.closest('#favBar') || (root.closest('#favPanel') && !root.closest('.mix-grid')))) return;
    if (root.matches(SEL)) decorate(root);
    root.querySelectorAll(SEL).forEach(decorate);
  }

  // one handler for every heart (capture phase: runs before the cards' own click handlers)
  function onHeart(e) {
    const b = e.target.closest && e.target.closest('.fav-btn[data-fav]');
    if (!b) return false;
    e.preventDefault();
    e.stopPropagation();
    const rec = b._host && describe(b._host);
    if (!rec) return true;
    const added = toggle(rec);
    toast(added ? `♥ Added to ${TYPES[rec.type].label}` : `Removed from ${TYPES[rec.type].label}`);
    return true;
  }
  document.addEventListener('click', onHeart, true);
  document.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.closest && e.target.closest('.fav-btn[data-fav]')) onHeart(e);
  }, true);

  // ---- heart in the player header (the video / cam / channel being watched)
  const actions = document.querySelector('.main-player-actions');
  let playerBtn = null;
  if (actions) {
    playerBtn = document.createElement('button');
    playerBtn.type = 'button';
    playerBtn.id = 'favPlayerBtn';
    playerBtn.className = 'main-player-close fav-player';
    playerBtn.innerHTML = HEART + '<span>Favorite</span>';
    actions.insertBefore(playerBtn, actions.firstChild);
    playerBtn.addEventListener('click', () => {
      const rec = playerRec();
      if (!rec) return;
      const added = toggle(rec);
      toast(added ? `♥ Added to ${TYPES[rec.type].label}` : `Removed from ${TYPES[rec.type].label}`);
    });
  }
  function playerRec() {
    const info = gInfo();
    if (!info || !info.detail) return null;
    const it = gItems().get(info.detail) || {};
    const type = it._cam ? 'cam' : it._chan ? 'channel' : 'video';
    let thumbs = (it._thumbs || []).slice(0, 4);
    if (!thumbs.length && it.thumbnail) thumbs = [it.thumbnail];
    if (!thumbs.length) { const s = document.getElementById('stillImg'); if (s && s.src && !/^data:/i.test(s.src)) thumbs = [s.src]; }
    return { type, key: normLink(info.detail, type !== 'video'), link: info.detail, name: info.title || it.title || 'Video',
      sub: it._camProvider || '', thumbs, item: type === 'video' ? null : slim(it),
      extra: type === 'video' ? { duration: it.duration || null, views: it.views || null, rating: it.rating || null } : undefined };
  }
  function syncPlayerBtn() {
    if (!playerBtn) return;
    const rec = playerRec();
    const on = !!rec && has(idOf(rec.type, rec.key));
    const label = on ? 'Favorited' : 'Favorite';
    const span = playerBtn.querySelector('span');
    // only touch the DOM when something changed: this button lives inside the node the observer below watches
    if (playerBtn.classList.contains('is-fav') !== on) playerBtn.classList.toggle('is-fav', on);
    if (span.textContent !== label) span.textContent = label;
    if (playerBtn.disabled !== !rec) playerBtn.disabled = !rec;
  }

  // ---- toast
  const toastEl = document.createElement('div');
  toastEl.id = 'favToast';
  toastEl.setAttribute('role', 'status');
  document.body.appendChild(toastEl);
  let toastTimer = 0;
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 1800);
  }


  // =====================================================================================
  //  Bottom bar (same look as the top bar): Favorites filter + Watch history
  // =====================================================================================
  let filterOn = false;
  const ITEM_SEL = 'a.card[data-detail], a.category-card[data-link], a.series-card[data-link], a.cam-card';
  const playerActive = () => { const m = document.getElementById('mainPlayer'); return !!(m && m.classList.contains('active')); };
  const idFor = (el) => {
    let id = elId.get(el);
    if (!id) { const r = describe(el); id = r ? idOf(r.type, r.key) : null; if (id) elId.set(el, id); }
    return id;
  };
  const headOf = (sec) => sec.querySelector(':scope > .studio-section-head');
  const headIsFav = (sec) => { const h = headOf(sec); const id = h && idFor(h); return !!id && has(id); };
  /** a card counts as a favorite when it is saved itself, sits in a saved studio / network row, or is a cam on a saved cam network */
  function isFavEl(el) {
    const id = idFor(el);
    if (id && has(id)) return true;
    if (el.matches('a.cam-card:not(.chan-card)')) {
      const it = gItems().get(el.getAttribute('data-cam-link')) || {};
      const prov = String(it._camProvider || (el.querySelector('.cam-provider') || {}).title || '').toLowerCase();
      if (prov && has(idOf('camnet', prov))) return true;
    }
    const sec = el.closest('.studio-section');
    return !!(sec && sec !== el && headOf(sec) && headIsFav(sec));
  }
  function applyFilter() {
    const items = document.querySelectorAll(ITEM_SEL);
    items.forEach((el) => el.classList.toggle('fav-hidden', filterOn && !el.closest('#histPanel') && !isFavEl(el)));
    document.querySelectorAll('.studio-section').forEach((sec) => {        // rows (header + cards): hidden when nothing in them is a favorite
      if (!headOf(sec)) return;
      const any = headIsFav(sec) || [...sec.querySelectorAll(ITEM_SEL)].some((c) => !c.classList.contains('fav-hidden'));
      sec.classList.toggle('fav-hidden', filterOn && !any);
    });
    updateStatus(items);
  }

  // ---- the bar
  const bar = document.createElement('nav');
  bar.id = 'favBar';
  bar.setAttribute('aria-label', 'Library and history');
  bar.innerHTML = `<div class="fb-row">
      <button type="button" class="action" id="favFilterBtn" aria-pressed="false" title="Your library: everything you saved">${HEART}<span class="fb-label">Library</span><span class="fav-count">0</span></button>
      <button type="button" class="action" id="mixBtn" aria-pressed="false" title="A shuffled mix of videos from everything you saved"><span aria-hidden="true">🔀</span><span class="fb-label">My Mix</span></button>
      <button type="button" class="action" id="histBtn" aria-pressed="false" title="Videos you watched recently"><span aria-hidden="true">🕘</span><span class="fb-label">History</span></button>
    </div>`;
  document.body.appendChild(bar);
  const favBtn = bar.querySelector('#favFilterBtn'), histBtn = bar.querySelector('#histBtn'), mixBtn = bar.querySelector('#mixBtn');
  const status = document.createElement('div');
  status.id = 'favStatus';
  status.setAttribute('role', 'status');
  status.hidden = true;
  document.body.appendChild(status);
  const setBarHeight = () => { const h = bar.offsetHeight; if (h > 0) document.documentElement.style.setProperty('--favbar-h', h + 'px'); };
  onResizeFrame(setBarHeight);

  function updateBar() {
    const favOn = filterOn || (favPanelOpen && libMode === 'library');
    const mixOn = favPanelOpen && libMode === 'mix';
    mixBtn.classList.toggle('active', mixOn);
    mixBtn.setAttribute('aria-pressed', mixOn ? 'true' : 'false');
    favBtn.querySelector('.fav-count').textContent = String(count());
    favBtn.classList.toggle('active', favOn);
    favBtn.setAttribute('aria-pressed', favOn ? 'true' : 'false');
    favBtn.querySelector('.fb-label').textContent = filterOn ? 'Favorites only' : 'Library';
    favBtn.querySelector('svg').classList.toggle('on', favOn);
    histBtn.classList.toggle('active', histOpen);
    histBtn.setAttribute('aria-pressed', histOpen ? 'true' : 'false');
  }
  function updateStatus(items) {
    status.hidden = !filterOn;
    if (!filterOn) return;
    let shown = 0;
    (items || document.querySelectorAll(ITEM_SEL)).forEach((el) => { if (!el.closest('.fav-hidden')) shown++; });
    status.textContent = shown
      ? `♥ Showing favorites only · ${shown} here`
      : count() ? 'No favorites in this view. Try another tab, or turn the filter off.' : 'No favorites yet. Tap ♥ on anything to add it.';
    status.classList.toggle('empty', !shown);
  }
  function setFilter(on) {
    if (on && !count()) { toast('No favorites yet. Tap ♥ on anything to add it'); return; }
    if (on && histOpen) closeHistory();
    filterOn = on;
    document.body.classList.toggle('fav-filter', on);       // CSS also stops the endless-scroll loader while filtering
    updateBar();
    applyFilter();
    if (on) window.scrollTo(0, 0);
  }
  favBtn.addEventListener('click', () => { if (favPanelOpen && libMode === 'library') dismissPanel('fav'); else openLibrary('library'); });
  mixBtn.addEventListener('click', () => { if (favPanelOpen && libMode === 'mix') dismissPanel('fav'); else openLibrary('mix'); });
  histBtn.addEventListener('click', () => (histOpen ? dismissPanel('hist') : openHistory()));

  // =====================================================================================
  //  Watch history (videos only: cams and live channels are not logged)
  // =====================================================================================
  const HKEY = 'pa_history_v1', HMAX = 200;
  let hist = [], histOpen = false, lastLogged = null, lastPlayerChange = 0;
  const loadHist = () => { try { const a = JSON.parse(localStorage.getItem(HKEY) || '[]'); hist = Array.isArray(a) ? a.filter((h) => h && h.link) : []; } catch (e) { hist = []; } };
  const saveHist = () => { try { localStorage.setItem(HKEY, JSON.stringify(hist)); } catch (e) { hist.length = Math.min(hist.length, 60); try { localStorage.setItem(HKEY, JSON.stringify(hist)); } catch (e2) {} } };

  /* ---- account sync of the history (see the Account script): one item per video, id 'h|<link>', timestamp = when it was watched.
     Removing a video / clearing the list leaves a deletion record (tombstone) so it also disappears on the other devices. ---- */
  const HTKEY = 'pa_hist_tomb_v1', HTOMB_MAX = 500;
  let htomb = {};
  const histListeners = [];
  const histIdOf = (link) => 'h|' + normLink(link, false).slice(0, 380);
  const loadHTomb = () => { try { const t = JSON.parse(localStorage.getItem(HTKEY) || 'null'); htomb = t && typeof t === 'object' ? t : {}; } catch (e) { htomb = {}; } };
  function saveHTomb() {
    const ids = Object.keys(htomb);
    if (ids.length > HTOMB_MAX) { ids.sort((a, b) => htomb[b] - htomb[a]).slice(HTOMB_MAX).forEach((id) => delete htomb[id]); }
    try { localStorage.setItem(HTKEY, JSON.stringify(htomb)); } catch (e) {}
  }
  const emitHist = (id) => histListeners.forEach((f) => { try { f(id); } catch (e) {} });
  function tombHist(link) {                                    // this video was removed by the user
    const id = histIdOf(link);
    htomb[id] = Math.max(Date.now(), (htomb[id] || 0) + 1);
    saveHTomb(); emitHist(id);
  }

  function addHistory(rec) {
    const k = normLink(rec.link, false);
    hist = hist.filter((h) => normLink(h.link, false) !== k);   // watching it again moves it back to the top
    hist.unshift(rec);
    if (hist.length > HMAX) hist.length = HMAX;
    saveHist();
    const id = histIdOf(rec.link);
    if (htomb[id]) { delete htomb[id]; saveHTomb(); }          // watched again after a removal: it is back
    emitHist(id);
    if (histOpen) renderHistory();
  }
  /** called whenever the player changes: logs the video being opened */
  function trackWatch() {
    if (!playerActive()) { lastLogged = null; return; }
    const info = gInfo();
    if (!info || !info.detail || info.detail === lastLogged) return;
    lastLogged = info.detail;
    const it = gItems().get(info.detail) || {};
    if (it._cam || it._chan) return;
    let thumb = null;
    try { thumb = (typeof cardPosterFor === 'function' && cardPosterFor(info.detail)) || it.thumbnail || null; } catch (e) { thumb = it.thumbnail || null; }
    if (!thumb) { const s = document.getElementById('stillImg'); if (s && s.src && !/^data:/i.test(s.src)) thumb = s.src; }
    addHistory({ link: info.detail, title: info.title || it.title || 'Video', thumb, duration: it.duration || null, views: it.views || null, rating: it.rating || null,
      host: hostOfLink(info.detail), ts: Date.now() });
  }
  const hostOfLink = (u) => { try { return new URL(u).hostname; } catch (e) { return ''; } };

  const hp = document.createElement('div');
  hp.id = 'histPanel';
  hp.hidden = true;
  hp.setAttribute('role', 'dialog');
  hp.setAttribute('aria-label', 'Watch history');
  hp.innerHTML = `<div class="hp-head"><div class="hp-title">🕘 Recently watched <small id="hpCount"></small></div>
      <div class="hp-actions"><button type="button" class="action" id="hpClear">🗑 Clear</button><button type="button" class="action" id="hpClose">✕ Close</button></div></div>
    <div class="hp-scroll" id="hpScroll"><div id="hpBody"></div></div>`;
  document.body.appendChild(hp);

  const dayStart = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
  function groupLabel(ts, today) {
    const d = dayStart(ts);
    if (d >= today) return 'Today';
    if (d >= today - 864e5) return 'Yesterday';
    if (d >= today - 6 * 864e5) return 'Last 7 days';
    return 'Older';
  }
  function histCard(h, i) {
    const item = { link: h.link, title: h.title, thumbnail: h.thumb, duration: h.duration, views: h.views, rating: h.rating, _host: h.host };
    return typeof cardHtml === 'function' ? cardHtml(item, 'hist-' + i)
      : `<a class="card" href="#" data-detail="${esc(h.link)}" data-title="${esc(h.title)}"><div class="thumb"><img src="${esc(h.thumb || '')}" alt=""></div><div class="info"><div class="title">${esc(h.title)}</div></div></a>`;
  }
  function renderHistory() {
    const scroll = hp.querySelector('#hpScroll'), y = scroll.scrollTop;
    hp.querySelector('#hpCount').textContent = hist.length ? `· ${hist.length}` : '';
    hp.querySelector('#hpClear').hidden = !hist.length;
    const body = hp.querySelector('#hpBody');
    if (!hist.length) {
      body.innerHTML = '<div class="hp-empty"><b>Nothing watched yet</b>Videos you open show up here, newest first.</div>';
      return;
    }
    const today = dayStart(Date.now());
    const groups = [];
    hist.slice().sort((x, y) => (y.ts || 0) - (x.ts || 0)).forEach((h, i) => {     // always newest first, whatever order the entries arrived in
      const label = groupLabel(h.ts || 0, today);
      let g = groups.find((x) => x.label === label);
      if (!g) groups.push((g = { label, html: [], n: 0 }));
      g.html.push(histCard(h, i));
      g.n++;
    });
    body.innerHTML = groups.map((g) => `<div class="hp-h">${g.label} <small>${g.n}</small></div><div class="videos hp-grid">${g.html.join('')}</div>`).join('');
    body.querySelectorAll('a.card').forEach((a, i) => {          // a small ✕ on each card removes it from the history
      const x = document.createElement('span');
      x.className = 'hist-x';
      x.setAttribute('role', 'button');
      x.tabIndex = 0;
      x.title = 'Remove from history';
      x.setAttribute('aria-label', 'Remove from history');
      x.textContent = '✕';
      const th = a.querySelector('.thumb');
      if (th) th.appendChild(x);
    });
    scroll.scrollTop = y;
  }
  function openHistory() {
    if (filterOn) setFilter(false);
    if (favPanelOpen) { closeFavoritesPanel(); replacePanelEntry('hist'); }   // swap the live Favorites entry → History entry (same Back slot)
    else { pushPanelEntry('hist'); }                                          // own a fresh Back entry
    histOpen = true;
    hp.hidden = false;
    document.body.classList.add('hist-open');
    renderHistory();
    hp.querySelector('#hpScroll').scrollTop = 0;
    updateBar();
  }
  function closeHistory() {                                  // visual only: keeps the entry so Back returns here
    if (!histOpen) return;
    histOpen = false;
    hp.hidden = true;
    document.body.classList.remove('hist-open');
    updateBar();
  }
  hp.querySelector('#hpClose').addEventListener('click', () => dismissPanel('hist'));
  hp.querySelector('#hpClear').addEventListener('click', () => {
    if (!hist.length || !confirm(`Clear your watch history (${hist.length} video${hist.length === 1 ? '' : 's'})?`)) return;
    const gone = hist.slice();
    hist = [];
    saveHist();
    gone.forEach((h) => tombHist(h.link));                      // every removed video is remembered, so other devices clear them too
    renderHistory();
    toast('History cleared');
  });
  function histAct(e) {
    const x = e.target.closest('.hist-x');
    if (x) {
      e.preventDefault(); e.stopPropagation();
      const a = x.closest('a.card');
      const k = a && normLink(a.getAttribute('data-detail'), false);
      const gone = hist.find((h) => normLink(h.link, false) === k);
      hist = hist.filter((h) => normLink(h.link, false) !== k);
      saveHist();
      if (gone) tombHist(gone.link);
      renderHistory();
      return;
    }
    if (e.type !== 'click') return;
    const a = e.target.closest('a.card');                         // hearts are handled earlier (capture phase)
    if (!a) return;
    e.preventDefault();
    const detail = a.getAttribute('data-detail');
    if (detail) {
      closeHistory();                                            // visual close: keeps the history entry for Back
      try { playInMainPlayer(detail, a.getAttribute('data-title') || 'Video'); } catch (err) { console.error('[history]', err); }
    }
  }
  hp.querySelector('#hpBody').addEventListener('click', histAct);
  hp.querySelector('#hpBody').addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.closest('.hist-x')) histAct(e); });

  // =====================================================================================
  //  Favorites panel: a categorized overlay (Networks-style horizontal cards) opened from
  //  the Favorites bar button. Replaces the old "toggle page filter on click" behavior.
  // =====================================================================================
  let favPanelOpen = false, panelScrollTop = 0;
  /* ---- History API integration for overlays ----
     Opening an overlay pushes one `panel`-tagged entry onto the Back stack (same URL,
     so it's invisible to the address bar). Selecting an item pushes another entry on top,
     so Back returns to the open overlay, and Back again leaves it. Esc / ✕ / backdrop
     Back-out the entry; popstate (below) closes/opens the overlay on the way. */
  function pushPanelEntry(type) {
    const base = history.state || {};
    try { history.pushState({ ...base, panel: type, panelScrollY: window.scrollY, ts: Date.now() }, '', location.href); return true; }
    catch (_) { return false; }
  }
  function replacePanelEntry(type) {                          // swap one overlay for another in the same Back slot (no new entry)
    const st = history.state || {};
    if (st && st.panel) try { history.replaceState({ ...st, panel: type, panelScrollY: window.scrollY, ts: Date.now() }, '', location.href); } catch (_) {}
  }
  function dismissPanel(type) {                               // UI close (Esc / ✕ / backdrop): Back-pops the entry; popstate hides the panel
    const st = history.state || {};
    if (st.panel === type) { try { history.back(); } catch (_) { if (type === 'fav') closeFavoritesPanel(); else closeHistory(); } }
    else if (type === 'fav') closeFavoritesPanel();
    else closeHistory();
  }
  function showFavoritesPanel() {                             // visual reveal only (a Back entry is already live on the stack)
    if (favPanelOpen) return;
    favPanelOpen = true;
    panel.setAttribute('aria-hidden', 'false'); panel.classList.add('show');
    document.body.classList.add('fav-panel-open');
    renderFavoritesPanel();
    if (panelBody) panelBody.scrollTop = panelScrollTop;
    updateBar();
  }
  function showHistoryPanel() {                               // visual reveal only (a Back entry is already live on the stack)
    if (histOpen) return;
    histOpen = true;
    hp.hidden = false; document.body.classList.add('hist-open');
    renderHistory(); hp.querySelector('#hpScroll').scrollTop = 0;
    updateBar();
  }
  const IC = {
    search: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
    grid: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
    list: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>',
    check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 13l4 4L19 7"/></svg>',
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
    trash: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>',
    shuffle: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/></svg>',
    refresh: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/></svg>',
    select: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M8 12l3 3 5-6"/></svg>',
  };
  const SORTS = { recent: 'Recently added', oldest: 'Oldest first', az: 'Name A–Z', za: 'Name Z–A' };
  const PKEY = 'pa_library_prefs_v1';
  let prefs = { filter: 'all', sort: 'recent', view: 'grid' };
  try { const p = JSON.parse(localStorage.getItem(PKEY) || 'null'); if (p && typeof p === 'object') prefs = { ...prefs, ...p }; } catch (e) {}
  if (!SORTS[prefs.sort]) prefs.sort = 'recent';
  if (prefs.view !== 'list') prefs.view = 'grid';
  const savePrefs = () => { try { localStorage.setItem(PKEY, JSON.stringify(prefs)); } catch (e) {} };

  let libMode = 'library', libQuery = '', selecting = false, suppressClick = false, undoRecs = null, undoTimer = 0;
  const sel = new Set();

  const panel = document.createElement('div');
  panel.id = 'favPanel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', 'My Library');
  panel.setAttribute('aria-hidden', 'true');
  panel.innerHTML = `
    <div class="fav-panel-head">
      <div class="lib-title"><span class="lib-ico">${HEART}</span><div><h2 class="fav-panel-title">My Library</h2><span class="lib-sub" id="libSub"></span></div></div>
      <div class="fav-panel-actions">
        <button type="button" class="lib-btn pri" id="mixShuffle" title="Shuffle the mix again" hidden>${IC.shuffle}<span class="t">Reshuffle</span></button>
        <button type="button" class="lib-btn" id="mixRefresh" title="Fetch fresh videos from everything you saved" hidden>${IC.refresh}<span class="t">Refresh</span></button>
        <button type="button" class="lib-btn" id="favSelect" title="Select several items">${IC.select}<span class="t">Select</span></button>
        <button type="button" class="lib-btn danger" id="favClear" title="Remove everything from your library">${IC.trash}<span class="t">Clear all</span></button>
        <button type="button" class="fav-close" id="favPanelClose" title="Close (Esc)" aria-label="Close">✕</button>
      </div>
    </div>
    <div class="lib-modes" id="libModes" role="tablist" aria-label="View">
      <button type="button" role="tab" data-mode="library" class="on" aria-selected="true">♥ Library</button>
      <button type="button" role="tab" data-mode="mix" aria-selected="false">🔀 My Mix</button>
    </div>
    <div class="lib-tools" id="libTools">
      <label class="lib-search">${IC.search}<input id="libSearch" type="search" placeholder="Search your library" autocomplete="off" enterkeyhint="search" aria-label="Search your library"><button type="button" class="lib-sx" id="libSx" aria-label="Clear search" hidden>✕</button></label>
      <select class="lib-sort" id="libSort" aria-label="Sort by">${Object.keys(SORTS).map((k) => `<option value="${k}">${SORTS[k]}</option>`).join('')}</select>
      <div class="lib-view" role="group" aria-label="Layout"><button type="button" data-view="grid" title="Grid" aria-label="Grid view">${IC.grid}</button><button type="button" data-view="list" title="List" aria-label="List view">${IC.list}</button></div>
    </div>
    <div class="lib-chips" id="libChips" role="tablist" aria-label="Filter by type"></div>
    <div class="fav-panel-body" id="favPanelBody"></div>
    <div class="lib-float" id="libSelBar" role="toolbar" aria-label="Selection">
      <span class="cnt" id="libSelCnt">Select items</span>
      <button type="button" class="lib-btn" id="libSelAll">Select all</button>
      <button type="button" class="lib-btn danger" id="libSelRemove" disabled>${IC.trash}<span class="t">Remove</span></button>
      <button type="button" class="lib-btn pri" id="libSelDone">Done</button>
    </div>
    <div class="lib-float" id="libUndo" role="status" aria-live="polite">
      <span class="cnt" id="libUndoTxt"></span>
      <button type="button" class="lib-btn pri" id="libUndoBtn">Undo</button>
    </div>`;
  document.body.appendChild(panel);
  const $p = (s) => panel.querySelector(s);
  const panelBody = $p('#favPanelBody'), panelClose = $p('#favPanelClose'), favClear = $p('#favClear');
  const selBtn = $p('#favSelect'), subEl = $p('#libSub'), toolsEl = $p('#libTools'), chipsEl = $p('#libChips');
  const searchEl = $p('#libSearch'), searchX = $p('#libSx'), sortEl = $p('#libSort');
  const selBar = $p('#libSelBar'), selCnt = $p('#libSelCnt'), selAllBtn = $p('#libSelAll'), selRemoveBtn = $p('#libSelRemove');
  const undoBar = $p('#libUndo'), undoTxt = $p('#libUndoTxt');
  const titleEl = $p('.fav-panel-title'), icoEl = $p('.lib-ico'), mixShuffleBtn = $p('#mixShuffle'), mixRefreshBtn = $p('#mixRefresh');
  sortEl.value = prefs.sort;

  // ---- helpers
  const ago = (ts) => {
    if (!ts) return '';
    const s = (Date.now() - ts) / 1000;
    if (s < 60) return 'just now';
    const m = s / 60; if (m < 60) return Math.floor(m) + 'm ago';
    const h = m / 60; if (h < 24) return Math.floor(h) + 'h ago';
    const d = h / 24; if (d < 30) return Math.floor(d) + 'd ago';
    if (d < 365) return Math.floor(d / 30) + 'mo ago';
    return Math.floor(d / 365) + 'y ago';
  };
  const fmtDur = (d) => {
    if (typeof d === 'number' && isFinite(d) && d > 0) {
      const s = Math.round(d), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60, p = (n) => String(n).padStart(2, '0');
      return h ? h + ':' + p(m) + ':' + p(x) : m + ':' + p(x);
    }
    return d ? String(d).trim() : '';
  };
  const recId = (r) => idOf(r.type, r.key);
  const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');

  // ---- cam status: a saved cam is "live" only if it is in the current live-cams list
  let liveSet = null, liveTriedAt = 0, liveLoading = false;
  const camKeys = (link, name, prov) => ['l:' + normLink(link || ''), 'n:' + String(name || '').toLowerCase() + '|' + String(prov || '').toLowerCase()];
  function buildLive(items) {
    const set = new Set();
    items.forEach((c) => {
      if (!c) return;
      camKeys(c.link, c.username, c.provider_name || c.provider).forEach((k) => set.add(k));
      if (c.provider && c.provider_name) camKeys(c.link, c.username, c.provider).forEach((k) => set.add(k));
    });
    liveSet = set;
  }
  function camStatus(rec) {                                   // 'live' | 'off' | null (unknown: list not loaded yet)
    if (!liveSet) return null;
    const ks = camKeys(rec.link, rec.name, rec.sub);
    return liveSet.has(ks[0]) || liveSet.has(ks[1]) ? 'live' : 'off';
  }
  function loadLiveStatus() {
    if (!Object.values(db.items).some((r) => r.type === 'cam')) return;
    try { if (typeof liveCamsData !== 'undefined' && liveCamsData && liveCamsData.items && liveCamsData.items.length) { buildLive(liveCamsData.items); return; } } catch (e) {}
    if (liveLoading || Date.now() - liveTriedAt < 300000) return;
    liveLoading = true; liveTriedAt = Date.now();
    fetch('/api/livecams', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force: false }) })
      .then((r) => r.json())
      .then((j) => { if (j && Array.isArray(j.items) && j.items.length) buildLive(j.items); })
      .catch(() => {})
      .finally(() => { liveLoading = false; if (favPanelOpen) renderFavoritesPanel(); });
  }

  function favCardHtml(rec) {
    const id = recId(rec);
    const t = TYPES[rec.type] || { icon: '★', one: '' };
    const thumb = (rec.thumbs && rec.thumbs[0]) || '';
    const ph = (rec.type === 'star' || rec.type === 'category') ? esc((rec.name || '').charAt(0) || '★') : t.icon;
    const img = thumb && !/^data:/i.test(thumb)
      ? `<img class="fav-card-img" src="${esc(thumb)}" alt="" loading="lazy" decoding="async">`
      : `<span class="fav-card-ph">${ph}</span>`;
    const bgStyle = (thumb && !/^data:/i.test(thumb) && (rec.type === 'star' || rec.type === 'category'))
      ? ` style="--bg:url(&quot;${esc(thumb)}&quot;)"` : '';
    let badge = '';
    let off = false, subTxt = rec.sub || t.one;
    if (rec.type === 'channel') badge = '<span class="lib-badge live">LIVE</span>';
    else if (rec.type === 'cam') {
      const st = camStatus(rec);
      if (st === 'live') badge = '<span class="lib-badge live">LIVE</span>';
      else if (st === 'off') { badge = '<span class="lib-badge off">OFFLINE</span>'; off = true; subTxt = 'Not live now' + (rec.sub ? ' · ' + rec.sub : ''); }
    }
    else if (rec.type === 'video') { const d = fmtDur(rec.extra && rec.extra.duration); if (d) badge = `<span class="lib-badge">${esc(d)}</span>`; }
    let starsLine = '';
    if (rec.type === 'video') {                       // saved videos: network tag + star names (other saved items keep their own tag)
      const cm = (typeof cardMetaOf === 'function') ? cardMetaOf(rec.link) : null, ex = rec.extra || {};
      const net = (ex.network && ex.network.name) || (cm && cm.network && cm.network.name) || '';
      const stars = (ex.stars && ex.stars.length) ? ex.stars : (cm ? cm.stars.map((x) => x.name) : []);
      if (!net && !stars.length && !(cm && cm.done) && typeof ensureCardMeta === 'function') ensureCardMeta(rec.link);
      subTxt = net || t.one;
      starsLine = stars.length ? `<span class="lib-stars">⭐ ${esc(stars.slice(0, 4).join(', '))}</span>` : '';
    }
    const name = rec.name || t.one || 'Open';
    const added = ago(rec.ts);
    const on = sel.has(id);
    return `<a href="#" class="fav-card lib-card t-${esc(rec.type)}${off ? ' is-off' : ''}${on ? ' sel' : ''}" data-favid="${esc(id)}" title="${esc(name)}" aria-label="${esc(name)}"${selecting ? ` aria-pressed="${on}"` : ''}>` +
      `<span class="lib-thumb"${bgStyle}>${img}${badge}<span class="lib-check">${IC.check}</span><span class="lib-play">${IC.play}</span></span>` +
      `<span class="lib-meta"><span class="fav-card-name">${esc(name)}</span><span class="lib-subtxt">${esc(subTxt)}</span>${starsLine}${added ? `<span class="lib-added">Added ${esc(added)}</span>` : ''}</span>` +
      `<span class="fav-x" role="button" tabindex="0" title="Remove from library" aria-label="Remove ${esc(name)} from library">${HEART}</span></a>`;
  }
  function navigateFav(rec) {
    const link = (rec && rec.link) || '';
    const name = rec.name || '';
    try {
      switch (rec.type) {
        case 'video':
        case 'cam':
        case 'channel':
          if (link && typeof playInMainPlayer === 'function') playInMainPlayer(link, name); break;
        case 'star':
          if (link && name && typeof openMixedStar === 'function') { openMixedStar(link, name, true); break; }   // all websites
          if (link && typeof openMetaLink === 'function') openMetaLink(link, name);
          else if (link && typeof openCategoryFeed === 'function') openCategoryFeed(link, name);
          break;
        case 'category':
          if (link && name && typeof openMixedGenre === 'function' && !link.startsWith('chan-cat:')) { openMixedGenre(link, name, true); break; }   // all websites
          if (link && typeof openMetaLink === 'function') openMetaLink(link, name);
          else if (link && typeof openCategoryFeed === 'function') openCategoryFeed(link, name);
          break;
        case 'series':
        case 'network':
          if (link && name && typeof openMixedNetwork === 'function') { openMixedNetwork(link, name); break; }       // all websites
          if (link && typeof openMetaLink === 'function') openMetaLink(link, name);          // internal feed; handles source resolution + chan-cat
          else if (link && typeof openCategoryFeed === 'function') openCategoryFeed(link, name);
          else if (link) toast('Open this link in the browser');
          break;
        case 'camnet':
          if (typeof openLiveCams === 'function') openLiveCams();                           // show the live cams
          break;
      }
    } catch (e) { console.error('[favPanel] navigate', e); }
    closeFavoritesPanel();
  }

  // ---- data: filter + sort
  function visibleItems() {
    const q = libQuery.trim().toLowerCase();
    let arr = Object.values(db.items).filter((r) => TYPES[r.type]);
    if (prefs.filter !== 'all') arr = arr.filter((r) => r.type === prefs.filter);
    if (q) arr = arr.filter((r) => ((r.name || '') + ' ' + (r.sub || '') + ' ' + TYPES[r.type].one).toLowerCase().includes(q));
    const byName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' });
    const cmp = { recent: (a, b) => (b.ts || 0) - (a.ts || 0), oldest: (a, b) => (a.ts || 0) - (b.ts || 0), az: byName, za: (a, b) => byName(b, a) }[prefs.sort];
    return arr.sort(cmp);
  }
  function renderChips(all) {
    const counts = {};
    all.forEach((r) => { counts[r.type] = (counts[r.type] || 0) + 1; });
    if (prefs.filter !== 'all' && !counts[prefs.filter]) prefs.filter = 'all';
    let h = `<button type="button" role="tab" class="lib-chip${prefs.filter === 'all' ? ' on' : ''}" data-f="all" aria-selected="${prefs.filter === 'all'}">All <span class="n">${all.length}</span></button>`;
    ORDER.forEach((t) => {
      if (!counts[t]) return;
      const on = prefs.filter === t;
      h += `<button type="button" role="tab" class="lib-chip${on ? ' on' : ''}" data-f="${t}" aria-selected="${on}">${TYPES[t].icon} ${TYPES[t].label} <span class="n">${counts[t]}</span></button>`;
    });
    chipsEl.innerHTML = h;
  }
  function emptyHtml(kind) {
    if (kind === 'none') {
      return `<div class="lib-empty"><div class="big">${HEART}</div><h3>Your library is empty</h3>
        <p>Tap the ♥ on any video, cam, star, category or studio and it will be saved here, so you can find it again in one tap.</p>
        <button type="button" class="lib-btn pri" data-act="close">Start browsing</button></div>`;
    }
    return `<div class="lib-empty"><div class="big">${IC.search}</div><h3>No matches</h3>
      <p>Nothing in your library matches “${esc(libQuery.trim())}”.</p>
      <button type="button" class="lib-btn pri" data-act="clearq">Clear search</button></div>`;
  }

  function renderFavoritesPanel() {
    if (!panelBody) return;
    applyMode();
    if (libMode === 'mix') renderMixMeta(); else renderLibrary();
  }
  function renderLibrary() {
    if (!panelBody) return;
    const all = Object.values(db.items).filter((r) => TYPES[r.type]);
    [...sel].forEach((id) => { if (!db.items[id]) sel.delete(id); });
    favClear.hidden = selBtn.hidden = !all.length;
    toolsEl.hidden = chipsEl.hidden = !all.length;
    subEl.textContent = all.length ? plural(all.length, 'saved item') : 'Nothing saved yet';
    if (!all.length) {
      if (selecting) { selecting = false; sel.clear(); panel.classList.remove('selecting'); selBtn.classList.remove('on'); }
      panelBody.innerHTML = emptyHtml('none');
      updateSelBar();
      return;
    }
    loadLiveStatus();
    renderChips(all);
    sortEl.value = prefs.sort;
    panel.querySelectorAll('.lib-view button').forEach((b) => b.classList.toggle('on', b.dataset.view === prefs.view));
    searchX.hidden = !libQuery;
    const y = panelBody.scrollTop;
    const items = visibleItems();
    if (!items.length) { panelBody.innerHTML = emptyHtml('nomatch'); updateSelBar(); return; }

    const grouped = prefs.filter === 'all';
    const secs = grouped ? ORDER.map((t) => [t, items.filter((r) => r.type === t)]).filter((s) => s[1].length) : [[prefs.filter, items]];
    const shelves = grouped && !libQuery.trim() && prefs.view === 'grid';
    let html = '';
    secs.forEach(([t, arr]) => {
      const w = (t === 'star' || t === 'category') ? 'w-round' : 'w-wide';
      const cards = arr.map(favCardHtml).join('');
      let inner;
      if (prefs.view === 'list') inner = `<div class="lib-list">${cards}</div>`;
      else if (shelves) inner = `<div class="lib-shelf-wrap"><button type="button" class="lib-arrow l" data-act="scroll" data-dir="-1" aria-label="Scroll left" tabindex="-1">‹</button><div class="lib-shelf ${w}">${cards}</div><button type="button" class="lib-arrow r" data-act="scroll" data-dir="1" aria-label="Scroll right" tabindex="-1">›</button></div>`;
      else inner = `<div class="lib-grid ${w}">${cards}</div>`;
      const head = grouped
        ? `<div class="lib-sec-head"><h3 class="lib-sec-title">${TYPES[t].icon} ${TYPES[t].label} <span class="n">${arr.length}</span></h3>${shelves && arr.length > 2 ? `<button type="button" class="lib-see" data-act="see" data-type="${t}">See all</button>` : ''}</div>`
        : '';
      html += `<section class="lib-sec" data-type="${t}">${head}${inner}</section>`;
    });
    panelBody.innerHTML = html;
    panelBody.scrollTop = y;
    updateSelBar();
  }

  // ---- removal (with undo) — also tells the account sync about every change
  function removeIds(ids) {
    const done = [];
    ids.forEach((id) => { const r = db.items[id]; if (r) { done.push([id, r]); delete db.items[id]; tomb[id] = Date.now(); } });
    if (!done.length) return [];
    save(); saveTomb(); changed();
    done.forEach(([id]) => listeners.forEach((f) => { try { f(id); } catch (e) {} }));
    return done.map((d) => d[1]);
  }
  function restoreRecs(recs) {
    const now = Date.now();
    recs.forEach((r, i) => { const id = recId(r); db.items[id] = { ...r, id, ts: now - i }; delete tomb[id]; });   // fresh timestamp so the restore also wins on synced devices
    save(); saveTomb(); changed();
    recs.forEach((r) => listeners.forEach((f) => { try { f(recId(r)); } catch (e) {} }));
  }
  function hideUndo() { clearTimeout(undoTimer); undoRecs = null; undoBar.classList.remove('show'); }
  function removeWithUndo(ids, label) {
    const recs = removeIds(ids);
    if (!recs.length) return;
    undoRecs = recs;
    undoTxt.textContent = label || (recs.length === 1 ? `Removed “${(recs[0].name || TYPES[recs[0].type].one).slice(0, 34)}”` : `Removed ${recs.length} items`);
    undoBar.classList.add('show');
    clearTimeout(undoTimer);
    undoTimer = setTimeout(hideUndo, 6500);
  }
  $p('#libUndoBtn').addEventListener('click', () => {
    if (!undoRecs) return;
    const n = undoRecs.length; restoreRecs(undoRecs); hideUndo(); toast(n === 1 ? 'Restored' : `Restored ${n} items`);
  });

  // ---- selection mode
  function visibleIds() { return visibleItems().map(recId); }
  function updateSelBar() {
    const n = sel.size;
    selBar.classList.toggle('show', selecting);
    if (selecting) undoBar.classList.remove('show');
    selCnt.textContent = n ? `${n} selected` : 'Select items';
    selRemoveBtn.disabled = !n;
    const total = visibleIds().length;
    selAllBtn.textContent = n && n >= total ? 'Select none' : 'Select all';
  }
  function setSelecting(on) {
    selecting = !!on;
    if (!selecting) sel.clear();
    panel.classList.toggle('selecting', selecting);
    selBtn.classList.toggle('on', selecting);
    selBtn.querySelector('.t').textContent = selecting ? 'Cancel' : 'Select';
    panelBody.querySelectorAll('.fav-card').forEach((c) => {
      c.classList.remove('sel');
      if (selecting) c.setAttribute('aria-pressed', 'false'); else c.removeAttribute('aria-pressed');
    });
    updateSelBar();
  }
  function toggleSel(id, a) {
    if (sel.has(id)) sel.delete(id); else sel.add(id);
    const on = sel.has(id);
    a.classList.toggle('sel', on); a.setAttribute('aria-pressed', String(on));
    updateSelBar();
  }
  selBtn.addEventListener('click', () => setSelecting(!selecting));
  $p('#libSelDone').addEventListener('click', () => setSelecting(false));
  selAllBtn.addEventListener('click', () => {
    const ids = visibleIds();
    if (sel.size >= ids.length) sel.clear(); else ids.forEach((id) => sel.add(id));
    panelBody.querySelectorAll('.fav-card').forEach((c) => {
      const on = sel.has(c.getAttribute('data-favid')); c.classList.toggle('sel', on); c.setAttribute('aria-pressed', String(on));
    });
    updateSelBar();
  });
  selRemoveBtn.addEventListener('click', () => {
    const ids = [...sel]; if (!ids.length) return;
    setSelecting(false);
    removeWithUndo(ids);
  });

  // ---- toolbar: search / sort / view / type chips
  let searchT = 0;
  searchEl.addEventListener('input', () => {
    libQuery = searchEl.value; searchX.hidden = !libQuery;
    clearTimeout(searchT); searchT = setTimeout(() => { panelBody.scrollTop = 0; renderFavoritesPanel(); }, 120);
  });
  searchEl.addEventListener('keydown', (e) => { if (e.key === 'Escape' && libQuery) { e.stopPropagation(); e.preventDefault(); searchEl.value = ''; libQuery = ''; renderFavoritesPanel(); } });
  searchX.addEventListener('click', () => { searchEl.value = ''; libQuery = ''; renderFavoritesPanel(); searchEl.focus(); });
  sortEl.addEventListener('change', () => { prefs.sort = sortEl.value; savePrefs(); renderFavoritesPanel(); });
  panel.querySelector('.lib-view').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]'); if (!b) return;
    prefs.view = b.dataset.view; savePrefs(); renderFavoritesPanel();
  });
  function setFilterType(t) {
    prefs.filter = t; savePrefs(); panelBody.scrollTop = 0; renderFavoritesPanel();
    const on = chipsEl.querySelector('.lib-chip.on'); if (on && on.scrollIntoView) on.scrollIntoView({ block: 'nearest', inline: 'center' });
  }
  chipsEl.addEventListener('click', (e) => { const c = e.target.closest('.lib-chip'); if (!c) return; if (libMode === 'mix') setMixFilter(c.dataset.mf); else setFilterType(c.dataset.f); });

  // ---- clicks inside the list: open / remove / select / section actions
  panelBody.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]');
    if (act) {
      const a = act.dataset.act;
      if (a === 'see') setFilterType(act.dataset.type);
      else if (a === 'scroll') { const sh = act.parentElement.querySelector('.lib-shelf'); if (sh) sh.scrollBy({ left: Number(act.dataset.dir) * sh.clientWidth * 0.85, behavior: 'smooth' }); }
      else if (a === 'clearq') { searchEl.value = ''; libQuery = ''; renderFavoritesPanel(); }
      else if (a === 'close') dismissPanel('fav');
      else if (a === 'mixretry') { startMix(true); renderMixFull(); }
      return;
    }
    if (libMode === 'mix') {                                              // video cards of the mix
      const vc = e.target.closest('a.card');
      if (vc) {
        e.preventDefault();
        const d = vc.getAttribute('data-detail');
        if (d) { closeFavoritesPanel(); try { playInMainPlayer(d, vc.getAttribute('data-title') || 'Video'); } catch (err) { console.error('[mix]', err); } }
      }
      return;
    }
    const x = e.target.closest('.fav-x');
    if (x) {
      e.preventDefault(); e.stopPropagation();
      const a = x.closest('a.fav-card');
      if (a) removeWithUndo([a.getAttribute('data-favid')]);
      return;
    }
    const a = e.target.closest('a.fav-card');
    if (!a) return;
    e.preventDefault();
    if (suppressClick) { suppressClick = false; return; }
    const id = a.getAttribute('data-favid');
    if (selecting) { toggleSel(id, a); return; }
    const rec = db.items[id];
    if (rec) navigateFav(rec);
  });
  panelBody.addEventListener('keydown', (e) => {
    const x = e.target.closest && e.target.closest('.fav-x');
    if (x && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); x.click(); return; }
    const a = e.target.closest && e.target.closest('a.fav-card');
    if (a && !selecting && (e.key === 'Delete' || e.key === 'Backspace')) { e.preventDefault(); removeWithUndo([a.getAttribute('data-favid')]); }
  });
  // thumbnails that fail to load fall back to the type icon
  panelBody.addEventListener('error', (e) => {
    const im = e.target;
    if (!im || im.tagName !== 'IMG' || !im.classList.contains('fav-card-img')) return;
    const card = im.closest('.fav-card'); const rec = card && db.items[card.getAttribute('data-favid')];
    const ph = document.createElement('span'); ph.className = 'fav-card-ph';
    ph.textContent = rec && (rec.type === 'star' || rec.type === 'category') ? ((rec.name || '').charAt(0) || '★') : (rec && TYPES[rec.type] ? TYPES[rec.type].icon : '★');
    im.replaceWith(ph);
  }, true);
  // long-press on touch screens starts multi-select
  let lpTimer = 0, lpStart = null;
  const cancelLP = () => { clearTimeout(lpTimer); lpTimer = 0; };
  panelBody.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || e.button > 0) return;
    const a = e.target.closest('a.fav-card');
    if (!a || e.target.closest('.fav-x')) return;
    lpStart = { x: e.clientX, y: e.clientY };
    cancelLP();
    lpTimer = setTimeout(() => {
      lpTimer = 0; suppressClick = true;
      if (!selecting) setSelecting(true);
      sel.add(a.getAttribute('data-favid')); a.classList.add('sel'); a.setAttribute('aria-pressed', 'true'); updateSelBar();
      try { if (navigator.vibrate) navigator.vibrate(12); } catch (_) {}
    }, 480);
  });
  panelBody.addEventListener('pointermove', (e) => { if (lpTimer && lpStart && Math.hypot(e.clientX - lpStart.x, e.clientY - lpStart.y) > 8) cancelLP(); });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((t) => panelBody.addEventListener(t, () => { cancelLP(); if (suppressClick) setTimeout(() => { suppressClick = false; }, 350); }));
  panelBody.addEventListener('contextmenu', (e) => { if (e.target.closest('a.fav-card') && (suppressClick || lpTimer)) e.preventDefault(); });

  favClear.addEventListener('click', () => {
    const n = count();
    if (!n || !confirm(`Remove all ${n} item${n === 1 ? '' : 's'} from your library?`)) return;
    setSelecting(false);
    removeWithUndo(Object.keys(db.items), `Cleared ${plural(n, 'item')}`);
  });


  // =====================================================================================
  //  My Mix: videos from every saved star / network / series / category (+ saved videos),
  //  fetched from their pages and shuffled into one long list that loads as you scroll.
  // =====================================================================================
  const MIX_PAGE = 36;
  const MIX_TYPES = { video: ['🎬', 'Saved videos'], star: ['⭐', 'Stars'], network: ['🌐', 'Networks'], series: ['🎞️', 'Series'], category: ['🏷️', 'Tags & genres'] };
  const MIX_SRC = ['star', 'network', 'series', 'category'];
  let mix = null, mixToken = 0, mixIO = null;
  const mixSources = () => Object.values(db.items).filter((r) => MIX_SRC.includes(r.type) && /^https?:/i.test(r.link || ''));
  const mixVideos = () => Object.values(db.items).filter((r) => r.type === 'video' && r.link);
  const mixSig = () => mixSources().map(recId).sort().join(',') + '#' + mixVideos().map(recId).sort().join(',');
  const shuf = (a) => (typeof shuffleArray === 'function' ? shuffleArray(a) : a.slice().sort(() => Math.random() - 0.5));
  /* Better randomness (crypto when the browser has it) + a FAIR shuffle: every saved star / network / series / tag gets its turn in
     every round, so the first screen already holds videos of ALL your favourites instead of whichever one happened to have most videos. */
  const rnd = () => { try { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] / 4294967296; } catch (e) { return Math.random(); } };
  const rShuf = (arr) => { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  function mixInterleave(items) {
    const groups = new Map();
    items.forEach((it) => { const k = it._src || ''; (groups.get(k) || groups.set(k, []).get(k)).push(it); });
    const lists = [...groups.values()].map(rShuf);
    const out = [];
    let round = 0;
    while (lists.some((l) => l.length)) {
      const live = lists.filter((l) => l.length);
      const avg = live.reduce((n, l) => n + l.length, 0) / live.length;
      const order = rShuf(live), picks = [], extras = [];
      for (const l of order) {
        if (round > 0 && rnd() < 0.25) continue;                          // round 1 = every favourite exactly once; later rounds a favourite sometimes sits one out ...
        picks.push(l.pop());
        if (round > 0 && l.length > avg * 2.5 && rnd() < 0.35) extras.push(l.pop());   // ... and a favourite with far more videos sometimes gets a second one
      }
      if (!picks.length) picks.push(order[0].pop());                      // (never an empty round)
      extras.forEach((x) => {                                             // a second video of the same favourite never sits right next to its first
        for (let t = 0; t < 6; t++) {
          const at = Math.floor(rnd() * (picks.length + 1));
          if ((!picks[at - 1] || picks[at - 1]._src !== x._src) && (!picks[at] || picks[at]._src !== x._src)) { picks.splice(at, 0, x); return; }
        }
        picks.push(x);
      });
      const last = out[out.length - 1];
      if (last && picks[0]._src === last._src) {                          // nor across the border of two rounds
        const k = picks.findIndex((x) => x._src !== last._src);
        if (k > 0) { const t = picks[0]; picks[0] = picks[k]; picks[k] = t; }
      }
      out.push(...picks);
      round++;
    }
    return out;
  }
  const siteTagOf = (r) => {                                  // the website the video is from (what the normal cards show)
    if (r.sub) return r.sub;
    try { const src = typeof sourceForUrl === 'function' ? sourceForUrl(r.link) : null; if (src && src.name) return src.name; } catch (e) {}
    return hostOfLink(r.link).replace(/^www\./, '');
  };
  const videoToItem = (r) => ({ link: r.link, _label: siteTagOf(r), title: r.name, thumbnail: (r.thumbs && r.thumbs[0]) || '', duration: r.extra && r.extra.duration, views: r.extra && r.extra.views, rating: r.extra && r.extra.rating });

  function addToMix(m, items, origin) {
    const fresh = [];
    items.forEach((it) => {
      if (!it || !it.link) return;
      const k = normLink(it.link, false), ex = m.map.get(k);
      const mainOf = (origin.type === 'star' || origin.type === 'category') && origin.name ? { kind: origin.type, name: origin.name, link: origin.link || '' } : null;
      if (ex) {
        if (!ex._o.includes(origin.type)) ex._o.push(origin.type);
        if (mainOf && (!ex._main || (mainOf.kind === 'star' && ex._main.kind !== 'star'))) ex._main = mainOf;     // a star beats a tag
        return;
      }
      let src = null; try { src = typeof sourceForUrl === 'function' ? sourceForUrl(it.link) : null; } catch (e) {}
      const item = { ...it, _label: it._label || origin.name, _o: [origin.type], _src: origin.link || (origin.type + ':' + (origin.name || '')), _host: hostOfLink(it.link), _sourceId: src ? src.id : '', _main: mainOf };
      m.map.set(k, item); fresh.push(item);
    });
    if (!fresh.length) return;
    if (!m.ready) { m.pool.push(...fresh); return; }          // before the first screen: just collect - everything is interleaved once ALL favourites answered
    const lo = m.tail || 0, win = MIX_PAGE * 2;               // a late favourite: its first videos land in the next screens, the rest anywhere BELOW what is on screen
    rShuf(fresh).forEach((it, i) => {
      const hi = i < 6 ? Math.min(m.pool.length, lo + win) : m.pool.length;
      m.pool.splice(lo + Math.floor(rnd() * (hi - lo + 1)), 0, it);
    });
  }
  async function fetchMixSource(r) {
    const run = async () => {
      if (typeof fetchPagesBatch === 'function') {            // the app's own page loader: 2 pages per source in one request
        const pages = await fetchPagesBatch(r.link, 1, 2), out = [];
        pages.forEach((p) => { if (p && p.data && !p.data.error) out.push(...(p.data.items || [])); });
        return out;
      }
      const res = await fetch('/api/scrape', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ urls: [r.link] }) });
      const j = await res.json(), d = (j.results || [])[0];
      return d && !d.error ? (d.items || []) : [];
    };
    return Promise.race([run(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 45000))]);
  }
  /** A saved star / tag / genre / network / series is fetched from EVERY website that has it (same name on all sources),
   *  not only the site it was saved from. */
  async function fetchMixStar(r, fetched) {
    let members = null;
    try {
      const src = typeof sourceForUrl === 'function' ? sourceForUrl(r.link) : null, sid = src ? src.id : '';
      if (r.name && r.type === 'star' && typeof starMembersFor === 'function') members = await starMembersFor(r.link, r.name, 'all', sid);
      else if (r.name && r.type === 'category' && typeof window.tgMixMembers === 'function' && !String(r.link).startsWith('chan-cat:')) members = await window.tgMixMembers(r.link, r.name, 'all', sid);
      else if (r.name && (r.type === 'network' || r.type === 'series') && typeof networkMembersFor === 'function') members = await networkMembersFor(r.link, r.name, sid);
    } catch (e) { console.error('[mix source]', e); }
    const links = (members && members.length ? members.map((m) => m.link) : [r.link]).filter(Boolean);
    const out = [];
    await Promise.all(links.map(async (link) => {
      const k = normLink(link, false);
      if (fetched.has(k)) return;                      // another saved star already pulled this page
      fetched.add(k);
      try { out.push(...(await fetchMixSource({ link }))); } catch (e) {}
    }));
    return out;
  }
  /** (re)build the mix when what you saved changed or it is older than 15 min; returns true if it started over */
  function startMix(force) {
    const sig = mixSig();
    if (!force && mix && mix.sig === sig && Date.now() - mix.at < 15 * 60000) return false;
    const srcs = mixSources(), vids = mixVideos(), token = ++mixToken;
    const m = mix = { sig, pool: [], map: new Map(), limit: MIX_PAGE, rendered: 0, tail: 0, total: srcs.length, done: 0, failed: 0,
      loading: srcs.length > 0, ready: !srcs.length, filter: mix ? mix.filter : 'all', at: Date.now() };
    addToMix(m, vids.map(videoToItem), { type: 'video', name: '♥ Saved' });
    const queue = shuf(srcs);
    const fetchedLinks = new Set();
    const worker = async () => {
      while (queue.length && token === mixToken) {
        const r = queue.shift();
        try { const its = await fetchMixStar(r, fetchedLinks); if (token !== mixToken) return; addToMix(m, its, r); if (!its.length) m.failed++; }
        catch (e) { if (token !== mixToken) return; m.failed++; }
        m.done++;
        checkReady();
        if (libMode === 'mix') appendMixCards();
      }
    };
    // The first screen waits until EVERY saved favourite answered (at most ~6 s, and at least 4 sources), so the top results hold videos of all of them.
    const checkReady = () => {
      if (m.ready || token !== mixToken) return;
      if (m.done >= m.total || (Date.now() - m.at > 6000 && m.done >= Math.min(m.total, 4))) {
        m.pool = mixInterleave(m.pool); m.ready = true;
        if (libMode === 'mix') appendMixCards();
      }
    };
    setTimeout(checkReady, 6100);
    Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]).then(() => {
      if (token !== mixToken) return;
      if (!m.ready) m.pool = mixInterleave(m.pool);
      m.loading = false; m.ready = true;
      if (libMode === 'mix') appendMixCards();
    });
    return true;
  }
  const mixFiltered = () => (!mix ? [] : mix.filter === 'all' ? mix.pool : mix.pool.filter((it) => it._o.includes(mix.filter)));

  function renderMixMeta() {
    if (!mix) return;
    const counts = {};
    mix.pool.forEach((it) => it._o.forEach((t) => { counts[t] = (counts[t] || 0) + 1; }));
    if (mix.filter !== 'all' && !counts[mix.filter] && !mix.loading) mix.filter = 'all';
    const n = mix.pool.length;
    subEl.textContent = (n ? plural(n, 'video') : 'No videos yet') + (mix.total ? ' · ' + plural(mix.total, 'source') : '') + (mix.loading ? ' · mixing…' : '');
    let h = `<button type="button" role="tab" class="lib-chip${mix.filter === 'all' ? ' on' : ''}" data-mf="all" aria-selected="${mix.filter === 'all'}">🔀 All <span class="n">${n}</span></button>`;
    Object.keys(MIX_TYPES).forEach((t) => {
      if (!counts[t]) return;
      const on = mix.filter === t;
      h += `<button type="button" role="tab" class="lib-chip${on ? ' on' : ''}" data-mf="${t}" aria-selected="${on}">${MIX_TYPES[t][0]} ${MIX_TYPES[t][1]} <span class="n">${counts[t]}</span></button>`;
    });
    chipsEl.innerHTML = h;
    chipsEl.hidden = !(mixSources().length || mixVideos().length);
  }
  function updateMixStatus() {
    const b = $p('#mixBanner'), note = $p('#mixNote'), more = $p('#mixMore');
    if (!b || !mix) return;
    if (mix.loading) { b.hidden = false; b.innerHTML = `<span class="mix-spin"></span><span>Mixing your favourites… ${mix.done} / ${mix.total} sources · ${plural(mix.pool.length, 'video')}</span>`; }
    else if (mix.failed) { b.hidden = false; b.innerHTML = `<span>${plural(mix.failed, 'source')} returned nothing or could not load.</span><button type="button" class="lib-see" data-act="mixretry">Try again</button>`; }
    else b.hidden = true;
    const empty = !mixFiltered().length;
    const state = empty ? (mix.loading ? 'load' : 'none') : 'ok';
    if (note.dataset.state !== state) {
      note.dataset.state = state;
      note.innerHTML = state === 'load' ? '<div class="lib-empty"><div class="big">🔀</div><h3>Gathering videos…</h3><p>Pulling the latest videos from everything you saved. The first ones show up in a moment.</p></div>'
        : state === 'none' ? '<div class="lib-empty"><div class="big">🔀</div><h3>No videos found</h3><p>None of your saved sources returned videos right now.</p><button type="button" class="lib-btn pri" data-act="mixretry">Try again</button></div>' : '';
    }
    if (more) more.hidden = mix.rendered >= mixFiltered().length;
    renderMixMeta();
  }
  let mixAppending = false;
  function appendMixCards() {
    if (mixAppending) return;
    mixAppending = true;
    const grid = $p('#mixGrid');
    if (!mix || !grid) { mixAppending = false; return; }
    const list = mixFiltered(), target = mix.ready ? Math.min(list.length, mix.limit) : 0;
    if (target > mix.rendered) {
      grid.insertAdjacentHTML('beforeend', list.slice(mix.rendered, target).map((it, i) => cardHtml(it, 'mix-' + (mix.rendered + i))).join(''));
      mix.rendered = target;
    }
    mix.tail = target ? mix.pool.indexOf(list[target - 1]) + 1 : 0;
    updateMixStatus();
    observeMixMore();
    mixAppending = false;
  }
  function observeMixMore() {
    if (mixIO) { mixIO.disconnect(); mixIO = null; }
    const more = $p('#mixMore');
    if (!more || !('IntersectionObserver' in window) || !mix || mix.rendered >= mixFiltered().length) return;
    mixIO = new IntersectionObserver((es) => {
      if (!es.some((e) => e.isIntersecting) || !mix || libMode !== 'mix' || !favPanelOpen) return;
      if (mix.rendered < mixFiltered().length) { mix.limit += MIX_PAGE; appendMixCards(); }
    }, { root: panelBody, rootMargin: '200px 0px' });
    mixIO.observe(more);
  }
  // after a batch is released: the next one starts only if the user is at the bottom of the My Mix list
  window.mixLoadMore = () => {
    if (!mix || libMode !== 'mix' || !favPanelOpen) return false;
    const more = $p('#mixMore');
    if (more && !more.hidden && mix.rendered < mixFiltered().length) {
      const r = more.getBoundingClientRect(), pr = panelBody.getBoundingClientRect();
      if (r.top - pr.bottom < 700) { mix.limit += MIX_PAGE; appendMixCards(); }
    }
    return true;
  };
  function resetMixGrid() {
    const grid = $p('#mixGrid');
    if (grid) grid.innerHTML = '';
    mix.rendered = 0; mix.tail = 0; mix.limit = MIX_PAGE;
    panelBody.scrollTop = 0;
    appendMixCards();
  }
  function setMixFilter(f) { if (!mix || !f) return; mix.filter = f; resetMixGrid(); }
  function renderMixFull() {
    applyMode();
    if (mixIO) { mixIO.disconnect(); mixIO = null; }
    if (!mixSources().length && !mixVideos().length) {
      chipsEl.hidden = true; subEl.textContent = 'Nothing saved yet';
      panelBody.innerHTML = `<div class="lib-empty"><div class="big">🔀</div><h3>Your mix is empty</h3>
        <p>Tap the ♥ on stars, networks, series, categories or videos. My Mix pulls videos from all of them into one shuffled list.</p>
        <button type="button" class="lib-btn pri" data-act="close">Start browsing</button></div>`;
      return;
    }
    if (!mix) startMix(false);
    panelBody.innerHTML = '<div class="mix-banner" id="mixBanner" hidden></div><div id="mixNote"></div><div class="videos mix-grid" id="mixGrid"></div><div class="mix-more" id="mixMore"></div>';
    mix.rendered = 0; mix.tail = 0; mix.limit = MIX_PAGE;
    appendMixCards();
  }
  mixShuffleBtn.addEventListener('click', () => { if (!mix) return; mix.pool = mixInterleave(mix.pool); resetMixGrid(); toast('Shuffled'); });
  mixRefreshBtn.addEventListener('click', () => { startMix(true); renderMixFull(); });

  // ---- Library | My Mix
  function applyMode() {
    const on = libMode === 'mix';
    panel.classList.toggle('is-mix', on);
    panel.querySelectorAll('#libModes button').forEach((b) => { const a = b.dataset.mode === libMode; b.classList.toggle('on', a); b.setAttribute('aria-selected', String(a)); });
    titleEl.textContent = on ? 'My Mix' : 'My Library';
    panel.setAttribute('aria-label', on ? 'My Mix' : 'My Library');
    icoEl.classList.toggle('mix', on);
    icoEl.innerHTML = on ? IC.shuffle.replace('class="ic" ', '') : HEART;
    mixShuffleBtn.hidden = mixRefreshBtn.hidden = !on;
    if (on) { selBtn.hidden = favClear.hidden = true; toolsEl.hidden = true; }
  }
  function setMode(m) {
    if (m === libMode) { if (m === 'mix') { const changed = startMix(false); if (changed || !panelBody.querySelector('#mixGrid')) renderMixFull(); } return; }
    if (selecting) setSelecting(false);
    hideUndo();
    libMode = m;
    panelBody.scrollTop = 0; panelScrollTop = 0;
    if (m === 'mix') { startMix(false); renderMixFull(); } else { applyMode(); renderLibrary(); }
    updateBar();
  }
  function openLibrary(m) { if (!favPanelOpen) openFavoritesPanel(); setMode(m); }
  panel.querySelector('#libModes').addEventListener('click', (e) => { const b = e.target.closest('button[data-mode]'); if (b) setMode(b.dataset.mode); });

  function openFavoritesPanel() {
    if (favPanelOpen) return;
    if (histOpen) { closeHistory(); replacePanelEntry('fav'); }   // swap the live History entry → Favorites entry
    else { pushPanelEntry('fav'); }                                  // own a fresh Back entry
    showFavoritesPanel();
  }
  function closeFavoritesPanel() {                                 // visual only: keeps the entry so Back returns here
    if (!favPanelOpen) return;
    panelScrollTop = panelBody ? panelBody.scrollTop : 0;
    if (selecting) setSelecting(false);
    hideUndo();
    favPanelOpen = false;
    panel.setAttribute('aria-hidden', 'true');
    panel.classList.remove('show');
    document.body.classList.remove('fav-panel-open');
    updateBar();
  }
  panelClose.addEventListener('click', () => dismissPanel('fav'));
  panel.addEventListener('click', (e) => { if (e.target === panel) dismissPanel('fav'); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && favPanelOpen && !playerActive()) {
      e.stopPropagation();
      if (selecting) { setSelecting(false); return; }
      if (libMode === 'library' && libQuery) { searchEl.value = ''; libQuery = ''; renderFavoritesPanel(); return; }
      dismissPanel('fav');
    }
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && histOpen && !playerActive()) { e.stopPropagation(); dismissPanel('hist'); }
  }, true);

  // ---- Back handlers for the Favorites & History overlays (two listeners) ----
  // Capture (runs BEFORE the app's main popstate handler):
  //   When Back/Forward leaves an open overlay's entry — the page underneath is already on
  //   screen, so just close the overlay and stop here. This keeps dismissing a panel from
  //   the Home page from accidentally tripping the "Where to?" guard.
  window.addEventListener('popstate', (e) => {
    if (!favPanelOpen && !histOpen) return;               // nothing overlay-open to close here
    const mode = (e.state || {}).panel;
    if (mode) return;                                    // landing ON an overlay entry is handled by the reopen listener below
    if (typeof (e.state || {}).idx === 'number' && typeof window.__setNavIdx === 'function') window.__setNavIdx(e.state.idx);
    e.stopImmediatePropagation();
    if (favPanelOpen) closeFavoritesPanel(); else closeHistory();
  }, true);

  // Bubble (runs AFTER the app's main popstate handler):
  //   When Back/Forward lands ON an overlay entry, the main handler has already restored the
  //   underlying page (or re-rendered it), so (re)open the overlay on top.
  window.addEventListener('popstate', (e) => {
    const mode = (e.state || {}).panel;
    if (!mode || favPanelOpen || histOpen) return;        // plain page, or overlay already open: nothing to do
    if (mode === 'fav') showFavoritesPanel();
    else if (mode === 'hist') showHistoryPanel();
  });


  // ---- boot
  load();
  loadHist();
  loadHTomb();
  updateBar();
  setBarHeight();
  scan(document.body);
  let pending = new Set(), scheduled = false;
  new MutationObserver((muts) => {
    for (const m of muts) m.addedNodes.forEach((n) => { if (n.nodeType === 1) pending.add(n); });
    if (scheduled || !pending.size) return;
    scheduled = true;
    requestAnimationFrame(() => {
      const batch = pending; pending = new Set(); scheduled = false;
      batch.forEach(scan);
      if (filterOn) applyFilter();                          // cards rendered later (new tab, scrolling) obey the filter too
    });
  }).observe(document.body, { childList: true, subtree: true });
  const mp = document.getElementById('mainPlayer');
  if (mp) {
    let wasActive = playerActive();
    new MutationObserver(() => {
      const now = playerActive();
      if (now !== wasActive) { wasActive = now; lastPlayerChange = Date.now(); }
      syncPlayerBtn();
      trackWatch();
    }).observe(mp, { attributes: true, attributeFilter: ['class'], childList: true, subtree: true, characterData: true });
  }
  window.addEventListener('storage', (e) => {
    if (e.key === KEY || e.key === TKEY) { load(); refreshHearts(); }
    if (e.key === HKEY || e.key === HTKEY) { loadHist(); loadHTomb(); if (histOpen) renderHistory(); }
  });
  /* ---- account sync API (used by the Account script below) ---- */
  const syncApi = {
    /** every id that has local state (favorite or tombstone) */
    all: () => Object.keys(db.items).concat(Object.keys(tomb).filter((k) => !db.items[k])),
    /** one change record: {id, ts, data} (data = null means "removed") */
    snapshot: (id) => db.items[id] ? { id, ts: db.items[id].ts || 0, data: db.items[id] } : (tomb[id] ? { id, ts: tomb[id], data: null } : null),
    /** apply changes from the server, newest timestamp wins; returns how many changed */
    apply(list) {
      let n = 0;
      for (const c of list || []) {
        if (!c || typeof c.id !== 'string') continue;
        const ts = Number(c.ts) || 0;
        const cur = db.items[c.id] ? (db.items[c.id].ts || 0) : (tomb[c.id] || 0);
        if (ts <= cur) continue;
        if (c.data === null) { delete db.items[c.id]; tomb[c.id] = ts; n++; }
        else if (c.data && typeof c.data === 'object') { db.items[c.id] = { ...c.data, id: c.id, ts }; delete tomb[c.id]; n++; }
      }
      if (n) { save(); saveTomb(); refreshHearts(); }
      return n;
    },
    /** forget everything on this device (sign out) */
    clear() {
      db = { items: {} }; tomb = {};
      try { localStorage.removeItem(KEY); localStorage.removeItem(TKEY); } catch (e) {}
      histSyncApi.clear();
      refreshHearts();
    },
  };
  /** the watch history, in the same shape as syncApi (kind 'history') */
  const histSyncApi = {
    all: () => hist.map((h) => histIdOf(h.link)).concat(Object.keys(htomb)),
    snapshot(id) {
      const h = hist.find((x) => histIdOf(x.link) === id);
      if (h) return { id, ts: h.ts || 0, data: h };
      return htomb[id] ? { id, ts: htomb[id], data: null } : null;
    },
    apply(list) {
      let n = 0;
      const byId = new Map(hist.map((h) => [histIdOf(h.link), h]));
      for (const c of list || []) {
        if (!c || typeof c.id !== 'string') continue;
        const ts = Number(c.ts) || 0;
        const have = byId.get(c.id);
        const cur = have ? (have.ts || 0) : (htomb[c.id] || 0);
        if (ts <= cur) continue;
        if (c.data === null) { byId.delete(c.id); htomb[c.id] = ts; n++; }
        else if (c.data && typeof c.data === 'object' && c.data.link) { byId.set(c.id, { ...c.data, ts }); delete htomb[c.id]; n++; }
      }
      if (n) {
        hist = [...byId.values()].sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, HMAX);
        saveHist(); saveHTomb();
        if (histOpen) renderHistory();
      }
      return n;
    },
    clear() {
      hist = []; htomb = {};
      try { localStorage.removeItem(HKEY); localStorage.removeItem(HTKEY); } catch (e) {}
      if (histOpen) renderHistory();
    },
  };
   window.Favorites = { toggle, filter: setFilter, all: () => Object.values(db.items), history: () => hist.slice(), openHistory, closeHistory, openFavoritesPanel, openMix: () => openLibrary('mix'),
     hasCategory: (link) => has(idOf('category', normLink(link))),
     toggleCategory: (link, name, sub, thumb) => toggle({ type: 'category', key: normLink(link), link, name: name || 'Untitled', sub: sub || '', thumbs: thumb ? [thumb] : [] }), closeFavoritesPanel, dismissPanel, renderFavoritesPanel, isPanelOpen: () => favPanelOpen, count, toast, onChange: (f) => listeners.push(f), sync: syncApi, histSync: histSyncApi, onHistChange: (f) => histListeners.push(f) };
})();
