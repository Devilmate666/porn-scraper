
/* One shared, frame-aligned resize/rotation dispatcher: handlers run at most once per frame, never once per event. */
function onResizeFrame(fn) {
  let r = 0;
  const run = () => { r = 0; try { fn(); } catch (_) {} };
  const go = () => { if (!r) r = requestAnimationFrame(run); };
  window.addEventListener('resize', go, { passive: true });
  window.addEventListener('orientationchange', go, { passive: true });
}

  /* Capture the install prompt as early as possible (Chrome, Edge, Opera, Samsung Internet, Brave). */
  window.__pwaInstallPrompt = null;
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    window.__pwaInstallPrompt = e;
    window.dispatchEvent(new Event('pwa-install-available'));
  });
