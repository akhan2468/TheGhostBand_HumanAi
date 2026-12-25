/* The Ghost Band - page-by-page scrolling.
   One wheel turn / swipe / arrow key moves a whole page (app screen <-> About),
   with a smooth, unhurried glide (DURATION ms). Turned off on phones held upright,
   where the layout is one long scrolling column. */
(function () {
  const DURATION = 1100;          // glide time in ms - bigger = slower
  const COOLDOWN = 450;           // ignore trackpad "flick" leftovers after a glide
  const about = document.getElementById('about');
  if (!about) return;
  const upright = matchMedia('(orientation: portrait) and (max-width: 700px)');

  let busy = false, lastEnd = 0;
  const top2 = () => about.offsetTop;
  const ease = t => t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

  function glide(to) {
    const from = scrollY, dist = to - from;
    if (Math.abs(dist) < 2) return;
    busy = true;
    const t0 = performance.now();
    (function step(now) {
      const k = Math.min(1, (now - t0) / DURATION);
      scrollTo(0, from + dist * ease(k));
      if (k < 1) requestAnimationFrame(step);
      else { busy = false; lastEnd = performance.now(); }
    })(t0);
  }

  // decide where a move in direction dir (+1 down, -1 up) should go; null = let the browser scroll
  function target(dir) {
    const y = scrollY, p2 = top2();
    if (y < p2 - 2) return dir > 0 ? p2 : 0;          // on (or between) page 1 -> snap
    if (dir < 0 && y <= p2 + 2) return 0;             // top of page 2, going up -> page 1
    return null;                                      // inside a tall page 2 (phone sideways): normal scroll
  }

  function move(dir, e) {
    if (upright.matches) return;
    if (busy || performance.now() - lastEnd < COOLDOWN) { const t = target(dir); if (t !== null || busy) e.preventDefault(); return; }
    const t = target(dir);
    if (t === null) return;
    e.preventDefault();
    glide(t);
  }

  addEventListener('wheel', e => {
    if (Math.abs(e.deltaY) < 4 || e.ctrlKey) return;        // tiny jitter / pinch-zoom
    if (e.target.closest && e.target.closest('input[type=range], select')) return;
    move(e.deltaY > 0 ? 1 : -1, e);
  }, { passive: false });

  let ty = null;
  addEventListener('touchstart', e => { ty = e.touches[0].clientY; }, { passive: true });
  addEventListener('touchmove', e => {
    if (ty === null || upright.matches) return;
    const dy = ty - e.touches[0].clientY;
    if (Math.abs(dy) < 30) { if (target(dy > 0 ? 1 : -1) !== null) e.preventDefault(); return; }
    move(dy > 0 ? 1 : -1, e); ty = null;
  }, { passive: false });
  addEventListener('touchend', () => { ty = null; });

  addEventListener('keydown', e => {
    if (/INPUT|SELECT|TEXTAREA|BUTTON/.test(document.activeElement.tagName)) return;
    const down = ['PageDown', 'ArrowDown', ' '].includes(e.key), up = ['PageUp', 'ArrowUp'].includes(e.key);
    if (down || up) move(down ? 1 : -1, e);
  });

  // "About the project" link glides instead of jumping
  document.querySelectorAll('a[href="#about"]').forEach(a => a.addEventListener('click', e => {
    if (upright.matches) return; e.preventDefault(); if (!busy) glide(top2());
  }));
})();
