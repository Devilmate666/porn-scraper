
/* ===== PWA install ==========================================================================
   Chromium (Chrome, Edge, Opera, Brave, Samsung): the button opens the browser's native
   install window directly. Firefox / Safari / iOS / embedded browsers have no install API,
   so they get a short, browser-specific instruction sheet instead.                        */
(function () {
  'use strict';

  var installBtn = document.getElementById('installAppBtn');
  var modal = document.getElementById('pwaInstallModal');
  if (!installBtn) return;

  var stepsEl = document.getElementById('pwaModalSteps');
  var subEl = document.getElementById('pwaModalSub');
  var noteEl = document.getElementById('pwaModalNote');
  var okBtn = document.getElementById('pwaModalOk');
  var lastFocus = null;
  var INSTALLED_KEY = 'pa_pwa_installed';
  var accepted = false;
  try { accepted = localStorage.getItem(INSTALLED_KEY) === '1'; } catch (e) { /* storage blocked */ }

  var banner = document.getElementById('installBanner');
  var bannerBtn = document.getElementById('installBannerBtn');
  var bannerClose = document.getElementById('installBannerClose');
  var bannerTimer = 0;
  var BANNER_KEY = 'pa_install_banner_dismissed';
  var BANNER_DAYS = 7;

  var ua = navigator.userAgent || '';
  var isIOS = /iPad|iPhone|iPod/.test(ua) ||
              (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1);
  var isAndroid = /Android/i.test(ua);
  var isFirefox = /Firefox|FxiOS/i.test(ua);
  var isSafari = isIOS
    ? !/CriOS|FxiOS|EdgiOS|OPiOS|GSA/i.test(ua)
    : /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|Android|Edg|OPR|Opera|Firefox|FxiOS/i.test(ua);
  var isEdge = /EdgA|EdgiOS|Edg\//i.test(ua);
  var isOpera = /OPR\/|Opera|OPiOS/i.test(ua);
  var isSamsung = /SamsungBrowser/i.test(ua);
  var isChromium = (/Chrome|Chromium|CriOS/i.test(ua) || isEdge || isOpera) && !isFirefox;
  var isChrome = isChromium && !isEdge && !isOpera && !isSamsung;
  var isElectron = /Electron\/|OpenCode\//i.test(ua);
  var inApp = /FBAN|FBAV|FB_IAB|Instagram|Line\/|WhatsApp|Twitter|Snapchat|Pinterest|TikTok|musical_ly/i.test(ua);

  function isStandalone() {
    try {
      return (window.matchMedia && (
        matchMedia('(display-mode: standalone)').matches ||
        matchMedia('(display-mode: fullscreen)').matches ||
        matchMedia('(display-mode: minimal-ui)').matches ||
        matchMedia('(display-mode: window-controls-overlay)').matches
      )) || navigator.standalone === true;
    } catch (e) {
      return navigator.standalone === true;
    }
  }

  /* ---------- PWA navigation helper (base target) ---------- */
  function applyPwaNav() {
    /* Base target: _self in the installed app so links stay in the app; _blank in a browser tab. */
    var base = document.querySelector('base');
    if (base) base.target = isStandalone() ? '_self' : '_blank';
  }

  function refresh() {
    var standalone = isStandalone();
    if (standalone && !accepted) {
      accepted = true;
      try { localStorage.setItem(INSTALLED_KEY, '1'); } catch (e) { /* storage blocked */ }
    }
    var installed = accepted || standalone;
    installBtn.hidden = installed;
    installBtn.classList.toggle('ready', !!window.__pwaInstallPrompt && !installed);
    if (installed) hideBanner(false);
    applyPwaNav();
  }

  /* ---------- install banner ---------- */
  function bannerDismissed() {
    try {
      var t = parseInt(localStorage.getItem(BANNER_KEY) || '0', 10);
      return t > 0 && Date.now() - t < BANNER_DAYS * 24 * 60 * 60 * 1000;
    } catch (e) { return false; }
  }

  function hideBanner(remember) {
    clearTimeout(bannerTimer);
    if (!banner) return;
    banner.classList.remove('show');
    banner.setAttribute('aria-hidden', 'true');
    if (remember) {
      try { localStorage.setItem(BANNER_KEY, String(Date.now())); } catch (e) { /* storage blocked */ }
    }
  }

  function showBanner() {
    if (!banner || accepted || isStandalone() || bannerDismissed()) return;
    banner.classList.add('show');
    banner.setAttribute('aria-hidden', 'false');
  }

  function scheduleBanner() {
    clearTimeout(bannerTimer);
    if (!banner || accepted || isStandalone() || bannerDismissed()) return;
    /* show immediately when the native prompt is ready, otherwise nudge after a few seconds */
    if (window.__pwaInstallPrompt) { showBanner(); return; }
    bannerTimer = setTimeout(showBanner, 4000);
  }

  function runPrompt(prompt) {
    window.__pwaInstallPrompt = null;       /* a prompt can only be used once */
    installBtn.classList.remove('ready');
    try {
      prompt.prompt();                      /* opens the native install window */
      if (prompt.userChoice && prompt.userChoice.then) {
        prompt.userChoice.then(function (choice) {
          if (choice && choice.outcome === 'accepted') {
            accepted = true;
            try { localStorage.setItem(INSTALLED_KEY, '1'); } catch (e) { /* storage blocked */ }
          }
          refresh();
        }).catch(refresh);
      } else {
        refresh();
      }
    } catch (e) {
      refresh();
      openModal();
    }
  }

  /* If a click beats the browser's install event, wait a moment for it, then use it. */
  function waitForPrompt(ms) {
    return new Promise(function (resolve) {
      if (window.__pwaInstallPrompt) { resolve(window.__pwaInstallPrompt); return; }
      var timer = 0;
      function finish(value) {
        window.removeEventListener('pwa-install-available', onAvailable);
        clearTimeout(timer);
        resolve(value);
      }
      function onAvailable() { finish(window.__pwaInstallPrompt); }
      window.addEventListener('pwa-install-available', onAvailable);
      timer = setTimeout(function () { finish(null); }, ms);
    });
  }

  /* ---------- detailed instructions, tuned per browser ---------- */
  function helpContent() {
    var sub = 'Add the site to your home screen or dock, then open it like a normal app.';
    var steps;
    var note = '';

    if (isElectron) {
      sub = 'This preview window is not a full browser, so it cannot install web apps.';
      steps = [
        'Open the site in <b>Google Chrome</b> or <b>Microsoft Edge</b>.',
        'Click the <b>Install</b> button there — the install window opens directly.'
      ];
    } else if (inApp) {
      sub = 'This page is open inside another app, and in-app browsers cannot install web apps.';
      steps = [
        'Open the menu (<b>&#8942;</b> or <b>&hellip;</b>) and choose <b>Open in browser</b>.',
        'Tap the <b>Install</b> button again on this page.'
      ];
      if (isIOS) steps.push('On iPhone and iPad use <b>Safari</b> — only Safari can add apps to the home screen.');
    } else if (isIOS) {
      if (!isSafari) {
        sub = 'On iPhone and iPad only Safari can install web apps.';
        steps = [
          'Tap <b>&#8942;</b> and choose <b>Open in Safari</b> (or long-press the address bar to copy the link, then paste it in Safari).',
          'Tap the <b>Share</b> button (square with an arrow).',
          'Scroll down and tap <b>Add to Home Screen</b>.',
          'Tap <b>Add</b> in the top-right corner.'
        ];
      } else {
        steps = [
          'Tap the <b>Share</b> button (square with an arrow).',
          'Scroll down and tap <b>Add to Home Screen</b> — if you do not see it, scroll the share sheet to the very bottom.',
          'Edit the name if you want, then tap <b>Add</b> in the top-right corner.',
          'Open <b>Porn Archives</b> from your home screen.'
        ];
      }
    } else if (isAndroid) {
      if (isFirefox) {
        sub = 'Firefox on Android adds a home-screen shortcut (not a full app).';
        steps = [
          'Open the Firefox menu (<b>&#8942;</b>).',
          'Tap <b>Add to Home screen</b>.',
          'If the option is missing or nothing happens, allow shortcuts for Firefox: Android <b>Settings &#8594; Apps &#8594; Firefox &#8594; Permissions</b> (or <b>Advanced</b>) &#8594; enable <b>Home screen shortcuts</b> — some devices call it <b>Install shortcuts</b>. Then try again.',
          'Tap <b>Add</b> to confirm. For a full standalone app, open the page in <b>Chrome</b> or <b>Samsung Internet</b> and tap <b>Install</b>.'
        ];
      } else {
        sub = 'Add the site to your home screen from the browser menu.';
        steps = [
          'Open the browser menu (<b>&#8942;</b> in Chrome, <b>&#9776;</b> in Samsung Internet).',
          'Chrome: tap <b>Install app</b> (older versions: <b>Add to Home screen</b>). Samsung Internet: <b>Add page to &#8594; Home screen</b>.',
          'Tap <b>Install</b> / <b>Add</b> to confirm.',
          'The app then opens from your home screen without the browser bar.'
        ];
        note = '💡 Tip: when the install icon appears in the address bar you can tap it directly.';
      }
    } else if (isEdge) {
      sub = 'Install from the Edge menu.';
      steps = [
        'Click <b>&hellip;</b> at the top-right to open the menu.',
        'Choose <b>Apps</b> &#8594; <b>Install this site as an app</b>.',
        'Click <b>Install</b> — the app then opens in its own window.'
      ];
      note = '💡 Tip: an install icon can also appear at the right end of the address bar.';
    } else if (isOpera) {
      sub = 'Install from the Opera menu.';
      steps = [
        'Click the <b>O</b> menu at the top-left.',
        'Choose <b>Apps</b> &#8594; <b>Install</b>.',
        'Click <b>Install</b> to confirm.'
      ];
      note = '💡 Tip: an install icon can also appear at the right end of the address bar.';
    } else if (isChrome) {
      sub = 'Install from the Chrome menu.';
      steps = [
        'Click the Chrome menu (<b>&#8942;</b>) at the top-right.',
        'Choose <b>Cast, save and share</b>.',
        'Click <b>Install page as app</b> (older Chrome: <b>More tools &#8594; Install page as app</b>).',
        'Click <b>Install</b> — the app then opens in its own window.'
      ];
      note = '💡 Tip: an install icon can also appear at the right end of the address bar.';
    } else if (isFirefox) {
      sub = 'Firefox on desktop cannot install web apps.';
      steps = [
        'Copy this page\'s address.',
        'Open <b>Chrome</b>, <b>Edge</b>, <b>Opera</b>, <b>Brave</b>, or <b>Safari 17+</b> and paste it.',
        'Click the <b>Install</b> button there — the install window opens directly.'
      ];
      note = 'Firefox on Android can at least add a home-screen shortcut: menu &#8942; &#8594; Add to Home screen.';
    } else if (isSafari) {
      sub = 'Safari 17 or newer can add the site to your Dock.';
      steps = [
        'In the menu bar choose <b>File</b>.',
        'Choose <b>Add to Dock</b>.',
        'Confirm with <b>Add</b>.',
        'Open it any time from your Dock or Launchpad.'
      ];
      note = 'On older Safari versions, use Chrome or Edge to install the app.';
    } else {
      steps = [
        'Open your browser menu.',
        'Choose <b>Install app</b> or <b>Add to Home screen</b>.',
        'Confirm with <b>Install</b> / <b>Add</b>.'
      ];
    }

    return { sub: sub, steps: steps, note: note };
  }

  function setSteps(list) {
    stepsEl.textContent = '';
    list.forEach(function (html, i) {
      var li = document.createElement('li');
      var num = document.createElement('span');
      num.className = 'pwa-num';
      num.textContent = String(i + 1);
      var body = document.createElement('span');
      body.innerHTML = html;   /* static strings only, no page input */
      li.appendChild(num);
      li.appendChild(body);
      stepsEl.appendChild(li);
    });
  }

  function openModal() {
    if (!modal) return;
    hideBanner(false);
    var help = helpContent();
    subEl.textContent = help.sub;
    setSteps(help.steps);
    noteEl.textContent = help.note || '';
    noteEl.hidden = !help.note;
    lastFocus = document.activeElement;
    modal.hidden = false;
    document.documentElement.style.overflow = 'hidden';
    if (okBtn) okBtn.focus();
  }

  function closeModal() {
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    document.documentElement.style.overflow = '';
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  function startInstall() {
    hideBanner(false);
    if (accepted || isStandalone()) { refresh(); return; }

    var prompt = window.__pwaInstallPrompt;
    if (prompt && typeof prompt.prompt === 'function') { runPrompt(prompt); return; }

    /* No prompt yet: Chromium may still be preparing it; anything without the API goes straight to help. */
    if ('onbeforeinstallprompt' in window && !isElectron && !inApp) {
      installBtn.classList.add('waiting');
      installBtn.setAttribute('aria-busy', 'true');
      waitForPrompt(3000).then(function (ready) {
        installBtn.classList.remove('waiting');
        installBtn.removeAttribute('aria-busy');
        if (ready && typeof ready.prompt === 'function') runPrompt(ready);
        else openModal();
      });
      return;
    }

    openModal();
  }

  installBtn.addEventListener('click', startInstall);
  if (bannerBtn) bannerBtn.addEventListener('click', startInstall);
  if (bannerClose) bannerClose.addEventListener('click', function () { hideBanner(true); });

  if (modal) {
    modal.addEventListener('click', function (e) {
      if (e.target && e.target.closest && e.target.closest('[data-pwa-close]')) closeModal();
    });
  }
  if (okBtn) okBtn.addEventListener('click', closeModal);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && modal && !modal.hidden) closeModal();
  });

  window.addEventListener('pwa-install-available', function () { refresh(); showBanner(); });
  window.addEventListener('appinstalled', function () {
    accepted = true;
    try { localStorage.setItem(INSTALLED_KEY, '1'); } catch (e) { /* storage blocked */ }
    window.__pwaInstallPrompt = null;
    refresh();
    hideBanner(false);
    closeModal();
  });
  window.addEventListener('pageshow', refresh);
  window.addEventListener('load', refresh);

  try {
    var mq = window.matchMedia && matchMedia('(display-mode: standalone)');
    if (mq && mq.addEventListener) mq.addEventListener('change', refresh);
    else if (mq && mq.addListener) mq.addListener(refresh);
  } catch (e) { /* older browsers */ }

  refresh();
  scheduleBanner();

  /* The service worker is what makes the site installable in Chromium browsers. */
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function () {});
    });
  }
})();
