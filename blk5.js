
/* ===================== Account: email-code login + favorites sync across devices =====================
   Sign in with your email (a 6-digit code, no password). Favorites then sync through the Worker (/api/auth/*, /api/sync).
   The session token lives in localStorage ('pa_auth_v1'); favorites keep working offline and merge on the next sync. */
(function () {
  'use strict';
  const F = window.Favorites;
  if (!F || !F.sync) return;
  const AK = 'pa_auth_v1', SK = 'pa_sync_v1';
  const rd = (k) => { try { return JSON.parse(localStorage.getItem(k) || 'null') || {}; } catch (e) { return {}; } };
  const wr = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let auth = rd(AK);                         // {token, expires, user:{id,username}}
  let st = rd(SK);                           // {uid, cursor, dirty:{id:1}, hcursor, hdirty:{id:1}}  (h* = watch history)
  if (!st.dirty) st.dirty = {};
  if (!st.hdirty) st.hdirty = {};
  const signedIn = () => !!(auth.token && auth.user && auth.expires * 1000 > Date.now());

  async function api(path, body, withAuth) {
    const h = { 'Content-Type': 'application/json' };
    if (withAuth && auth.token) h.Authorization = 'Bearer ' + auth.token;
    let r;
    try { r = await fetch(API_BASE + path, { method: 'POST', headers: h, body: JSON.stringify(body || {}) }); }
    catch (e) { return { ok: false, status: 0, data: { error: 'No connection. Try again.' } }; }
    let data = {};
    try { data = await r.json(); } catch (e) {}
    return { ok: r.ok, status: r.status, data };
  }

  // ---------------------------------------------------------------- sync
  const MADE = 'pa_has_account_v1';          // set when this browser has signed up / signed in once
  const hasAccount = () => { try { return localStorage.getItem(MADE) === '1'; } catch (e) { return false; } };
  let running = false, again = false, timer = null, lastSync = 0, state = 'idle', isAdmin = false;
  function schedule(ms) { clearTimeout(timer); timer = setTimeout(sync, ms == null ? 1500 : ms); }
  function dropAuth() { auth = {}; isAdmin = false; try { localStorage.removeItem(AK); } catch (e) {} paintBtn(); if (open) render(); }

  // one sync round per kind of data: favorites ('fav') and the watch history ('history'); each has its own cursor + pending list
  const KINDS = [
    { kind: 'fav', cur: 'cursor', dirty: 'dirty', api: () => F.sync },
    { kind: 'history', cur: 'hcursor', dirty: 'hdirty', api: () => F.histSync },
  ];
  async function syncKind(K) {
    const A = K.api();
    if (!A) return true;
    for (let round = 0; round < 40; round++) {
      const ids = Object.keys(st[K.dirty]).slice(0, 400), sent = {}, changes = [];
      ids.forEach((id) => { const c = A.snapshot(id); if (c) { changes.push(c); sent[id] = c.ts; } else delete st[K.dirty][id]; });
      const r = await api('/api/sync', { kind: K.kind, cursor: st[K.cur] || 0, changes }, true);
      if (r.status === 401) { dropAuth(); F.toast('Session expired. Sign in again to keep syncing'); return false; }
      if (!r.ok) throw new Error((r.data && r.data.error) || 'sync failed');
      A.apply(r.data.changes || []);
      st[K.cur] = r.data.cursor || st[K.cur] || 0;
      ids.forEach((id) => { const c = A.snapshot(id); if (!c || c.ts === sent[id]) delete st[K.dirty][id]; });
      wr(SK, st);
      if (!r.data.more && !Object.keys(st[K.dirty]).length) break;
    }
    return true;
  }
  async function sync() {
    auth = rd(AK); st = rd(SK); if (!st.dirty) st.dirty = {}; if (!st.hdirty) st.hdirty = {};
    if (!signedIn()) return;
    if (running) { again = true; return; }
    running = true; setState('syncing');
    try {
      for (const K of KINDS) { if (!(await syncKind(K))) return; }
      lastSync = Date.now(); setState('ok');
    } catch (e) { setState('error'); }
    finally { running = false; if (again) { again = false; schedule(500); } }
  }

  F.onChange((id) => {                       // every heart tap = one pending change
    if (!signedIn()) return;
    st = rd(SK); if (!st.dirty) st.dirty = {};
    st.dirty[id] = 1; wr(SK, st);
    schedule(1500);
  });
  if (F.onHistChange) F.onHistChange((id) => {   // every watched / removed video = one pending change
    if (!signedIn()) return;
    st = rd(SK); if (!st.hdirty) st.hdirty = {};
    st.hdirty[id] = 1; wr(SK, st);
    schedule(4000);                              // a little longer than a heart tap: history changes come in bursts
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && signedIn() && Date.now() - lastSync > 30000) schedule(200); });
  window.addEventListener('online', () => schedule(500));
  setInterval(() => { if (!document.hidden && signedIn()) schedule(0); }, 5 * 60 * 1000);

  // ---------------------------------------------------------------- UI
  const btn = document.createElement('button');
  btn.id = 'acctBtn'; btn.type = 'button'; btn.className = 'action';
  btn.innerHTML = '<span class="a-dot"></span><span class="a-txt"></span>';
  const ov = document.createElement('div');
  ov.id = 'acctOv'; ov.hidden = true;
  ov.innerHTML = '<div class="acct-box" role="dialog" aria-modal="true" aria-label="Account"><button class="acct-x" type="button" aria-label="Close">&times;</button><div id="acctBody"></div></div>';
  document.body.appendChild(ov);
  const body = ov.querySelector('#acctBody');
  let open = false, mode = 'login';

  function setState(s) { state = s; paintBtn(); if (open && signedIn()) render(); }
  function paintBtn() {
    btn.classList.remove('ok', 'syncing', 'error');
    if (signedIn() && state !== 'idle') btn.classList.add(state);
    btn.querySelector('.a-txt').textContent = signedIn() ? auth.user.username : 'Sign in';
    btn.title = signedIn() ? 'Signed in as ' + auth.user.username + ' (favorites + history sync)' : 'Sign in to sync favorites and history across devices';
  }
  function mountBtn() {
    const row = document.querySelector('#favBar .fb-row');      // next to Favorites and History
    (row || document.body).appendChild(btn);
    paintBtn();
  }
  function openDlg() { open = true; mode = signedIn() ? 'account' : 'login'; ov.hidden = false; render(); }
  function closeDlg() { open = false; ov.hidden = true; }
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) closeDlg(); });
  ov.querySelector('.acct-x').addEventListener('click', closeDlg);
  document.addEventListener('keydown', (e) => { if (open && e.key === 'Escape') closeDlg(); });
  btn.addEventListener('click', openDlg);

  const $ = (sel) => body.querySelector(sel);
  const msg = (t, ok) => { const m = $('.acct-msg'); if (m) { m.textContent = t || ''; m.classList.toggle('ok', !!ok); } };
  const busy = (b, on) => { if (b) b.disabled = !!on; };

function render() {
    if (mode === 'account' && !signedIn()) mode = 'login';
    if (mode === 'register' && hasAccount()) mode = 'login';
    if (mode === 'login') {
      body.innerHTML = '<h3>Sign in to sync your favorites and history</h3><p>' + (hasAccount() ? 'Sign in with your username and password.' : 'Create an account or sign in with your username and password.') + ' Your favorites and watch history sync across devices.</p>' +
        '<input id="acUser" type="text" autocomplete="username" placeholder="Username">' +
        '<input id="acPass" type="password" autocomplete="current-password" placeholder="Password">' +
        '<div class="acct-msg"></div>' +
        '<button class="pri" id="acPrimary" type="button">Sign in</button>' +
        (hasAccount() ? '' : '<button class="sec" id="acToggle" type="button" style="margin-top:.5rem">Create an account</button>');
      const u = $('#acUser'); u.focus();
      const go = async () => {
        const username = u.value.trim();
        const p = $('#acPass').value;
        if (!username) return msg('Enter a username');
        if (!p) return msg('Enter a password');
        busy($('#acPrimary'), true); msg('');
        const r = await api('/api/auth/login', { username, password: p });
        busy($('#acPrimary'), false);
        if (!r.ok) return msg((r.data && r.data.error) || 'Could not sign in');
        signedInNow(r.data);
      };
      $('#acPrimary').addEventListener('click', go);
      u.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
      $('#acPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
      if ($('#acToggle')) $('#acToggle').addEventListener('click', () => { mode = 'register'; render(); });
    } else if (mode === 'register') {
      body.innerHTML = '<h3>Create an account</h3><p>Your favorites will sync across devices. You can sign in later from any device.</p>' +
        '<input id="acUser" type="text" autocomplete="username" placeholder="Username (3-32 letters, numbers, _)" autofocus>' +
        '<input id="acPass" type="password" autocomplete="new-password" placeholder="Password (at least 6 characters)">' +
        '<div class="acct-msg"></div>' +
        '<button class="pri" id="acPrimary" type="button">Create account</button>' +
        '<button class="sec" id="acToggle" type="button" style="margin-top:.5rem">Back to sign in</button>';
      const u = $('#acUser'); u.focus();
      const go = async () => {
        const username = u.value.trim();
        const p = $('#acPass').value;
        if (username.length < 3 || username.length > 32 || !/^[a-zA-Z0-9_]+$/.test(username)) return msg('Username must be 3-32 letters, numbers or underscores');
        if (p.length < 6) return msg('Password must be at least 6 characters');
        busy($('#acPrimary'), true); msg('');
        const r = await api('/api/auth/register', { username, password: p });
        busy($('#acPrimary'), false);
        if (!r.ok) return msg((r.data && r.data.error) || 'Could not create the account');
        signedInNow(r.data);
      };
      $('#acPrimary').addEventListener('click', go);
      u.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
      $('#acPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
      $('#acToggle').addEventListener('click', () => { mode = 'login'; render(); });
    } else {
      const n = F.all().length;
      const when = lastSync ? 'Synced ' + (Date.now() - lastSync < 60000 ? 'just now' : Math.round((Date.now() - lastSync) / 60000) + ' min ago') : (state === 'syncing' ? 'Syncing…' : 'Not synced yet');
      body.innerHTML = '<h3>Your account</h3><p>Signed in as <span class="acct-who">' + esc(auth.user.username) + '</span><br>' + esc(when) + ' &middot; ' + n + ' favorite' + (n === 1 ? '' : 's') + ' &middot; ' + F.history().length + ' in history' +
        (state === 'error' ? '<br><span style="color:#ff8a9b">Last sync failed, it retries automatically.</span>' : '') + '</p><div class="acct-msg"></div>' +
        '<button class="sec" id="acOut" type="button">Sign out</button>' +
        '<button class="sec" id="acOutAll" type="button">Sign out on all devices</button>' +
        (isAdmin ? '<button class="sec" id="acAdmin" type="button" style="border-color:#ffc857;color:#ffc857">Admin panel</button>' : '') +
        '<button class="dng" id="acDel" type="button">Delete account and synced data</button>';
      $('#acOut').addEventListener('click', () => signOut(false));
      $('#acOutAll').addEventListener('click', () => signOut(true));
      $('#acDel').addEventListener('click', deleteAccount);
      if (isAdmin) $('#acAdmin').addEventListener('click', () => { window.open('admin.html', '_blank', 'noopener'); });
    }
  }

  // only the admin account gets the button (the server decides; everybody else just gets a 403 and sees nothing)
  async function probeAdmin() {
    if (!signedIn()) { isAdmin = false; return; }
    const r = await api('/api/admin/me', {}, true);
    isAdmin = !!(r.ok && r.data && r.data.admin);
    if (open && mode === 'account') render();
  }

  // ---------------------------------------------------------------- session changes
  function signedInNow(res) {
    auth = { token: res.token, expires: res.expires, user: res.user }; wr(AK, auth);
    try { localStorage.setItem(MADE, '1'); } catch (e) {}
    st = rd(SK); if (!st.dirty) st.dirty = {}; if (!st.hdirty) st.hdirty = {};
    if (st.uid && st.uid !== res.user.id) { F.sync.clear(); st = { dirty: {}, hdirty: {}, cursor: 0, hcursor: 0 }; }   // another account used this browser before (favorites AND history are cleared)
    st.uid = res.user.id; st.cursor = st.cursor || 0; st.hcursor = st.hcursor || 0;
    F.sync.all().forEach((id) => { st.dirty[id] = 1; });      // favorites saved before signing in are merged into the account
    if (F.histSync) F.histSync.all().forEach((id) => { st.hdirty[id] = 1; });   // ... and so is the watch history
    wr(SK, st);
    mode = 'account'; paintBtn(); render(); F.toast('Signed in. Syncing favorites…');
    sync(); probeAdmin();
  }
  function wipeLocal() {
    F.sync.clear(); auth = {}; isAdmin = false; st = { dirty: {}, hdirty: {}, cursor: 0, hcursor: 0 }; lastSync = 0; state = 'idle';
    try { localStorage.removeItem(AK); localStorage.removeItem(SK); } catch (e) {}
    paintBtn();
  }
  async function signOut(all) {
    const pending = () => Object.keys(rd(SK).dirty || {}).length + Object.keys(rd(SK).hdirty || {}).length;
    if (pending()) await sync();            // push the last changes first
    const left = pending();
    const ask = left
      ? left + ' recent change(s) could not be synced yet and will be lost on this device. Sign out anyway?'
      : 'Sign out? Your favorites and watch history stay in your account; this device\'s copy is cleared.';
    if (!confirm(ask)) return;
    await api('/api/auth/logout', { all: !!all }, true);
    wipeLocal(); closeDlg();
  }
  async function deleteAccount() {
    const typed = prompt('This permanently deletes your account and the favorites stored in it.\nType your username to confirm:');
    if (typed == null) return;
    const r = await api('/api/auth/delete', { confirm: typed.trim() }, true);
    if (!r.ok) return msg((r.data && r.data.error) || 'Could not delete the account');
    wipeLocal(); try { localStorage.removeItem(MADE); } catch (e) {} closeDlg(); F.toast('Account deleted');
  }

  // ---------------------------------------------------------------- visitor counter (admin panel > Visitors): one ping per browser session
  try {
    if (!sessionStorage.getItem('pa_hit_v1')) {
      sessionStorage.setItem('pa_hit_v1', '1');
      fetch(API_BASE + '/api/hit', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}', keepalive: true }).catch(() => {});
    }
  } catch (e) {}

  // ---------------------------------------------------------------- boot: only show the button when the server has login configured
  (async function boot() {
    let enabled = false;
    try { const r = await api('/api/auth/config', {}); enabled = !!(r.ok && r.data && r.data.enabled); } catch (e) {}
    if (!enabled && !signedIn()) return;
    mountBtn();
    if (signedIn()) { sync(); probeAdmin(); }
  })();
})();
