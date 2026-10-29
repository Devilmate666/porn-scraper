
/* Horizontal rows: (1) clicking / tabbing an item reveals it AND its previous + next neighbour,
   (2) mouse drag scrolls the row, (3) a row that is re-drawn keeps its scroll position (no jump back to the start). */
(function initHScrollers() {
  'use strict';
  const SC = '.site-actions, .mix-filter-row, .lib-chips, .lib-shelf, .studio-row';
  const scrollerOf = (n) => (n && n.closest ? n.closest(SC) : null);
  const scrolls = (b) => b && b.scrollWidth > b.clientWidth + 2;
  const itemOf = (bar, n) => { while (n && n.parentElement !== bar) n = n.parentElement; return n; };
  const reveal = (bar, it, tap, x) => { if (typeof hReveal === 'function') hReveal(bar, it, tap, x); };

  let keep = null;     // the row a tap happened in: restored if the page draws a new copy of it
  const remember = (bar, it) => {
    const all = [...document.querySelectorAll(SC)];
    keep = { idx: all.indexOf(bar), sel: SC, left: bar.scrollLeft, item: [...bar.children].indexOf(it), t: Date.now(), el: bar, done: false };
  };

  let suppress = false;
  document.addEventListener('click', (e) => {
    if (suppress) { e.preventDefault(); e.stopImmediatePropagation(); return; }
    const bar = scrollerOf(e.target);
    if (!scrolls(bar)) return;
    const it = itemOf(bar, e.target);
    if (!it) return;
    remember(bar, it);
    if (!bar.matches('.site-actions')) {                      // the top nav does its own (same) reveal
      reveal(bar, it, true, e.detail ? e.clientX : undefined);
      [180, 450].forEach(ms => setTimeout(() => { if (it.isConnected) reveal(bar, it); }, ms));   // chips can grow a moment later (heart buttons)
    }
  }, true);

  document.addEventListener('focusin', (e) => {              // keyboard Tab
    const bar = scrollerOf(e.target);
    if (!scrolls(bar)) return;
    let fv = true; try { fv = e.target.matches(':focus-visible'); } catch (_) {}
    if (!fv) return;
    const it = itemOf(bar, e.target);
    if (it) reveal(bar, it, true);
  });

  // ---- drag with the mouse
  let d = null;
  document.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    const bar = scrollerOf(e.target);
    if (!scrolls(bar) || (e.target.closest && e.target.closest('input, select, textarea'))) return;
    d = { bar, x: e.clientX, left: bar.scrollLeft, moved: false, id: e.pointerId };
  }, true);
  document.addEventListener('pointermove', (e) => {
    if (!d) return;
    const dx = e.clientX - d.x;
    if (!d.moved && Math.abs(dx) > 5) {
      d.moved = true; d.bar.classList.add('hs-dragging');
      try { d.bar.setPointerCapture(d.id); } catch (_) {}
    }
    if (d.moved) { d.bar.scrollLeft = d.left - dx; e.preventDefault(); }
  }, { passive: false });
  const endDrag = () => {
    if (!d) return;
    if (d.moved) {
      suppress = true; setTimeout(() => { suppress = false; }, 60);   // the click that ends a drag must not open the card under the mouse
      try { d.bar.releasePointerCapture(d.id); } catch (_) {}
      d.bar.classList.remove('hs-dragging');
    }
    d = null;
  };
  document.addEventListener('pointerup', endDrag, true);
  document.addEventListener('pointercancel', endDrag, true);
  document.addEventListener('selectstart', (e) => { if (d && d.moved) e.preventDefault(); });
  document.addEventListener('dragstart', (e) => {
    if (scrollerOf(e.target) && window.matchMedia && matchMedia('(pointer: fine)').matches) e.preventDefault();
  }, true);

  // ---- a re-drawn row keeps its position (and shows the neighbours of the tapped item)
  let raf = 0;
  const restore = () => {
    raf = 0;
    if (!keep || keep.done || Date.now() - keep.t > 700 || keep.idx < 0) return;
    const bar = document.querySelectorAll(SC)[keep.idx];
    if (!bar || bar === keep.el || bar.matches('.site-actions') || !scrolls(bar) || bar.classList.contains('hs-dragging')) return;   // same row still there = nothing was reset
    if (bar.scrollLeft < 2 && keep.left > 2) {
      keep.done = true;
      bar.scrollLeft = keep.left;
      const it = bar.children[keep.item];
      if (it) reveal(bar, it);
    }
  };
  new MutationObserver(() => { if (keep && !raf) raf = requestAnimationFrame(restore); })
    .observe(document.body, { childList: true, subtree: true });
})();
