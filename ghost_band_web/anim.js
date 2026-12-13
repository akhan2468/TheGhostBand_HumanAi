/* The Ghost Band - instrument animations, driven by the NOTES (not by pointing like in Unity).
   app.js sends a 'ghostband:note' event for every note while the band plays:
     { note: 62, start: 1.2, end: 1.7, strength: 0..1, range: [lowestNote, highestNote], instruments: ['saung', ...] }

   Saung Gauk:
     - if anim/saung/manifest.json exists -> plays the Unity frames (image sequence) on every note
     - otherwise -> a simple drawn saung whose string for that pitch is plucked (low note = long string)
*/
const GBAnim = (() => {
  const players = {};

  // ---------------------------------------------------------------- image sequence (frames exported from Unity)
  async function loadFrames(name) {
    try {
      const r = await fetch(`anim/${name}/manifest.json`, { cache: 'no-cache' });
      if (!r.ok) return null;
      const man = await r.json();                 // { "fps": 30, "idle": 0, "files": ["saung_000.png", ...] }
      const imgs = await Promise.all(man.files.map(f => new Promise((ok, bad) => {
        const im = new Image(); im.onload = () => ok(im); im.onerror = bad; im.src = `anim/${name}/${f}`; })));
      return { fps: man.fps || 30, idle: man.idle || 0, imgs };
    } catch (e) { return null; }
  }

  function framePlayer(canvas, seq) {
    let startT = -1;
    return {
      note() { startT = performance.now(); },            // every note restarts the pluck animation
      draw(g, W, H) {
        let k = seq.idle;
        if (startT >= 0) {
          k = Math.floor((performance.now() - startT) / 1000 * seq.fps);
          if (k >= seq.imgs.length) { k = seq.idle; startT = -1; }
        }
        const im = seq.imgs[k], s = Math.min(W / im.width, H / im.height);
        g.drawImage(im, (W - im.width * s) / 2, (H - im.height * s) / 2, im.width * s, im.height * s);
        return startT >= 0;
      },
    };
  }

  // ---------------------------------------------------------------- drawn saung (placeholder until the Unity frames arrive)
  function saungPlayer() {
    const N = 13, strings = Array.from({ length: N }, () => ({ amp: 0, t0: 0 }));
    const bez = (p0, p1, p2, u) => [(1 - u) ** 2 * p0[0] + 2 * (1 - u) * u * p1[0] + u * u * p2[0],
                                    (1 - u) ** 2 * p0[1] + 2 * (1 - u) * u * p1[1] + u * u * p2[1]];
    return {
      note(d) {
        const [lo, hi] = d.range, i = hi > lo ? Math.round((d.note - lo) / (hi - lo) * (N - 1)) : N >> 1;
        const s = strings[Math.max(0, Math.min(N - 1, i))];
        s.amp = 0.6 + 0.4 * d.strength; s.t0 = performance.now();
      },
      draw(g, W, H) {
        const now = performance.now();
        // proportions: keep the harp shape whatever the box size
        const w = Math.min(W, H * 2.1), ox = (W - w) / 2, X = u => ox + u * w, Y = v => v * H;
        // body (boat shape)
        const bodyL = [X(.10), Y(.80)], bodyR = [X(.86), Y(.74)];
        g.beginPath(); g.moveTo(...bodyL);
        g.quadraticCurveTo(X(.48), Y(1.02), ...bodyR);
        g.quadraticCurveTo(X(.48), Y(.84), ...bodyL);
        const bg = g.createLinearGradient(0, Y(.75), 0, Y(1)); bg.addColorStop(0, '#C35A1A'); bg.addColorStop(1, '#7A2E0B');
        g.fillStyle = bg; g.fill();
        // neck (the long curved arch)
        const n0 = [X(.84), Y(.76)], n1 = [X(.98), Y(-.06)], n2 = [X(.24), Y(.10)];
        g.lineCap = 'round'; g.strokeStyle = '#FFB45C'; g.lineWidth = Math.max(4, H * .035);
        g.beginPath(); g.moveTo(...n0); g.quadraticCurveTo(...n1, ...n2); g.stroke();
        g.beginPath(); g.arc(n2[0] - H * .03, n2[1] + H * .005, H * .03, 0, Math.PI * 2); g.fillStyle = '#FFB45C'; g.fill();
        // strings: from the body up to the neck; left = long = low notes
        let busy = false;
        for (let i = 0; i < N; i++) {
          const s = strings[i], u = i / (N - 1);
          const a = [X(.26 + .5 * u), Y(.835 - .05 * u)];
          const b = bez(n2, n1, n0, .06 + .62 * u);
          const t = (now - s.t0) / 1000, env = s.amp * Math.exp(-t / 0.55);
          if (env > .01) busy = true;
          const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy), nx = -dy / L, ny = dx / L;
          g.beginPath();
          for (let k = 0; k <= 24; k++) {
            const p = k / 24, off = env > .01 ? env * H * .045 * Math.sin(Math.PI * p) * Math.sin(t * (38 + 3 * (N - i)) * 2 * Math.PI / 6) : 0;
            const x = a[0] + dx * p + nx * off, y = a[1] + dy * p + ny * off;
            k ? g.lineTo(x, y) : g.moveTo(x, y);
          }
          const glow = Math.min(1, env * 1.4);
          g.strokeStyle = `rgba(${255},${217 - 37 * glow | 0},${163 - 71 * glow | 0},${.35 + .65 * glow})`;
          g.lineWidth = 1.2 + 1.6 * glow; g.shadowColor = '#F28B2C'; g.shadowBlur = 14 * glow;
          g.stroke(); g.shadowBlur = 0;
        }
        return busy;
      },
    };
  }

  // ---------------------------------------------------------------- mount + drive
  async function mount(name, box) {
    const cv = document.createElement('canvas'); box.appendChild(cv);
    const seq = name === 'saung' ? await loadFrames('saung') : null;
    const p = { cv, player: seq ? framePlayer(cv, seq) : saungPlayer(), dirty: true };
    players[name] = p; loop();
  }
  let looping = false;
  function loop() {
    if (looping) return; looping = true;
    const tick = () => {
      let busy = false;
      for (const p of Object.values(players)) {
        const cv = p.cv, dpr = devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
        if (!W || !H) continue;
        if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); p.dirty = true; }
        if (!p.dirty && !p.active) continue;
        const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
        p.active = p.player.draw(g, W, H); p.dirty = false; busy = busy || p.active;
      }
      if (busy) requestAnimationFrame(tick); else looping = false;
    };
    requestAnimationFrame(tick);
  }
  addEventListener('ghostband:note', e => {
    for (const name of e.detail.instruments) if (players[name]) { players[name].player.note(e.detail); players[name].active = true; }
    loop();
  });
  addEventListener('resize', () => { for (const p of Object.values(players)) p.dirty = true; loop(); });

  return { mount };
})();
