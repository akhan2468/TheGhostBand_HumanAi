/* The Ghost Band - instrument animations, driven by the NOTES (not by pointing like in Unity).
   app.js sends a 'ghostband:note' event for every note while the band plays:
     { note: 62, start: 1.2, end: 1.7, strength: 0..1, range: [lowestNote, highestNote], instruments: ['saung', ...] }

   Hne: art in anim/hne/ (pipe, bell, tassels); the bell buzzes like HneBell.cs while a Hne note plays.
   Saung Gauk: Han's Unity art (anim/saung/body.png, strings.png, front.png) with the Unity shaders
     ported to WebGL - each note plucks the string for its pitch, tassels sway while the band plays.
     Fallbacks: frames from anim/saung/manifest.json, then a simple drawn saung.
   Pattala: art in anim/pattala/ (body.png + keys.png); each note lights up the bar for its pitch.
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

  // ---------------------------------------------------------------- Saung Gauk from the Unity art + shaders
  // Port of StringVibration.cs + UIStringVibrate.shader and BreezeSway.cs + UIBreezeSway.shader.
  // Same numbers as in Unity. Only the trigger changed: a NOTE plucks the string for its pitch (Unity: pointing).
  const SAUNG = {
    amplitude: 10, vibrateHz: 7, decay: 3.5, glow: 0.25, ghost: 0.35, maxMoving: 3, calm: 0.7,   // StringVibration
    breezeAmp: 8, breezeSpeed: 0.8,   /* tassels: bigger, livelier sway than in Unity (was 2.5, 0.6) */ fadeSpeed: 1.5, regionMinX: 0.75, topY: 0.4, bottomY: 0.0,    // BreezeSway
    strings: [   // start x,y  end x,y (0-1, y up) measured from Saung_Strings.png; [0] = longest = lowest
      [0.1905, 0.1817, 0.8926, 0.5261], [0.1978, 0.1731, 0.8913, 0.5133], [0.2133, 0.1608, 0.8898, 0.5048],
      [0.2267, 0.1533, 0.8859, 0.4889], [0.2398, 0.1464, 0.8793, 0.4674], [0.2583, 0.1405, 0.8737, 0.4535],
      [0.2729, 0.1346, 0.8699, 0.4401], [0.2914, 0.1274, 0.8620, 0.4245], [0.3166, 0.1226, 0.8568, 0.4110],
      [0.3470, 0.1210, 0.8501, 0.3927], [0.3787, 0.1183, 0.8407, 0.3713], [0.4038, 0.1169, 0.8341, 0.3571],
      [0.4382, 0.1183, 0.8263, 0.3408], [0.4897, 0.1242, 0.8213, 0.3316], [0.5395, 0.1336, 0.8132, 0.3147],
      [0.5768, 0.1418, 0.8103, 0.3050]],
  };
  const VS = `attribute vec2 p; attribute vec2 t; varying vec2 uv; void main(){ uv=t; gl_Position=vec4(p,0.,1.); }`;
  const FS_PLAIN = `precision mediump float; varying vec2 uv; uniform sampler2D tex; void main(){ gl_FragColor=texture2D(tex,uv); }`;
  const FS_STRINGS = `precision highp float; varying vec2 uv; uniform sampler2D tex; uniform vec4 texel;
    uniform float amp, glowAmt, ghostAmt, count; uniform vec4 line[24]; uniform vec4 state[24];
    void main(){
      vec2 size = texel.zw, px = uv * size; float best = 1e9, swing = 0., amt = 0.; vec2 nrm = vec2(0.);
      for (int j = 0; j < 24; j++) {
        if (float(j) < count) {
          vec2 a = line[j].xy * size, b = line[j].zw * size, ab = b - a; float len = max(length(ab), .001);
          vec2 d = ab / len, n = vec2(-d.y, d.x); float u = dot(px - a, d) / len, dist = abs(dot(px - a, n));
          if (u > -.03 && u < 1.03 && dist < best) { best = dist; nrm = n; float env = sin(3.14159 * clamp(u, 0., 1.));
            swing = state[j].y * state[j].x * env; amt = state[j].x * env; }
        }
      }
      vec2 o = nrm * swing * amp * texel.xy;
      vec4 c1 = texture2D(tex, uv - o), c2 = texture2D(tex, uv + o);
      vec4 p1 = vec4(c1.rgb * c1.a, c1.a), p2 = vec4(c2.rgb * c2.a, c2.a);
      vec4 p = mix(p1, max(p1, p2), ghostAmt * clamp(amt * 2., 0., 1.));
      vec4 c = vec4(p.rgb / max(p.a, .001), p.a); c.rgb = clamp(c.rgb * (1. + glowAmt * amt), 0., 1.);
      gl_FragColor = c;
    }`;
  const FS_BREEZE = `precision highp float; varying vec2 uv; uniform sampler2D tex; uniform vec4 texel;
    uniform float amount, amp, phase, minX, topY, bottomY;
    void main(){
      vec2 q = uv; float hang = clamp((topY - q.y) / max(.001, topY - bottomY), 0., 1.); hang *= hang;
      float region = smoothstep(minX - .03, minX, q.x), t = phase * 6.28318;
      float wave = sin(t + q.y * 9. + q.x * 14.) * .7 + sin(t * .53 + q.x * 25.) * .3;
      float dx = wave * amp * hang * region * amount;
      q.x -= dx * texel.x; q.y += abs(dx) * .15 * texel.y;
      gl_FragColor = texture2D(tex, q);
    }`;

  async function saungGL(canvas) {
    const load = f => new Promise((ok, bad) => { const im = new Image(); im.onload = () => ok(im); im.onerror = bad; im.src = 'anim/saung/' + f; });
    const [body, strings, front] = await Promise.all(['body.png', 'strings.png', 'front.png'].map(load));
    const gl = canvas.getContext('webgl', { premultipliedAlpha: false, alpha: true, antialias: true });
    if (!gl) throw new Error('no WebGL');
    const prog = fs => { const p = gl.createProgram();
      for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, fs]]) {
        const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); gl.attachShader(p, s); }
      gl.linkProgram(p); return p; };
    const P = { plain: prog(FS_PLAIN), strings: prog(FS_STRINGS), breeze: prog(FS_BREEZE) };
    const tex = im => { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
      // power-of-two copy so the GPU can make smooth smaller versions (mipmaps): thin strings stay
      // clean lines when the picture is shown small. uv 0-1 still means the whole picture.
      const c = document.createElement('canvas'); c.width = c.height = 1024;
      c.getContext('2d').drawImage(im, 0, 0, 1024, 1024);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);                       // uv y up, like Unity
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
      gl.generateMipmap(gl.TEXTURE_2D);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]])
        gl.texParameteri(gl.TEXTURE_2D, k, v);
      return t; };
    const T = { body: tex(body), strings: tex(strings), front: tex(front) };
    const IW = body.width, IH = body.height, buf = gl.createBuffer();
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    const N = SAUNG.strings.length, amt = new Float32Array(24), phase = new Float32Array(24),
          pluckT = new Float32Array(24), muted = new Uint8Array(24), state = new Float32Array(96),
          lines = new Float32Array(96);
    SAUNG.strings.forEach((s, i) => lines.set(s, i * 4));
    let breeze = 0, bPhase = 0, playing = false, last = performance.now();

    function pluck(i) {                         // same "at most 3 moving" rule as StringVibration.Pluck
      const limit = Math.max(1, SAUNG.maxMoving) - 1;
      for (;;) { let count = 0, oldest = -1;
        for (let k = 0; k < 24; k++) { if (k === i || muted[k] || amt[k] < .05) continue; count++;
          if (oldest < 0 || pluckT[k] < pluckT[oldest]) oldest = k; }
        if (count <= limit || oldest < 0) break; muted[oldest] = 1; }
      amt[i] = 1; phase[i] = .25; muted[i] = 0; pluckT[i] = performance.now();
    }
    return {
      note(d) {   // pitch -> string: low = long string; a narrow melody stays in the middle of the harp
        const [lo, hi] = d.range, spread = Math.min((N - 1) / Math.max(1, hi - lo), 1.2);
        const i = Math.round((N - 1) / 2 + (d.note - (lo + hi) / 2) * spread);
        pluck(Math.max(0, Math.min(N - 1, i)));
      },
      setPlaying(on) { playing = on; },
      draw(_, W, H) {
        const now = performance.now(), dt = Math.min(.1, (now - last) / 1000); last = now;
        let moving = false;
        for (let i = 0; i < 24; i++) {
          amt[i] *= Math.exp(-(muted[i] ? SAUNG.decay * 8 : SAUNG.decay) * dt);
          phase[i] += dt * SAUNG.vibrateHz * SAUNG.calm * (1 + .04 * i);
          state[i * 4] = amt[i]; state[i * 4 + 1] = Math.sin(phase[i] * 6.28318);
          if (amt[i] > .003) moving = true;
        }
        breeze += ((playing ? 1 : 0) - breeze) * (1 - Math.exp(-SAUNG.fadeSpeed * dt));
        bPhase = (bPhase + dt * SAUNG.breezeSpeed) % 1000;
        // fit the picture in the box
        const dpr = devicePixelRatio || 1; gl.viewport(0, 0, W * dpr, H * dpr);
        gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
        const s = Math.min(W / IW, H / IH), qx = IW * s / W, qy = IH * s / H;
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-qx, -qy, 0, 0, qx, -qy, 1, 0, -qx, qy, 0, 1, qx, qy, 1, 1]), gl.STREAM_DRAW);
        const layer = (p, t, set) => {
          gl.useProgram(p);
          const ap = gl.getAttribLocation(p, 'p'), at = gl.getAttribLocation(p, 't');
          gl.enableVertexAttribArray(ap); gl.vertexAttribPointer(ap, 2, gl.FLOAT, false, 16, 0);
          gl.enableVertexAttribArray(at); gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 16, 8);
          gl.bindTexture(gl.TEXTURE_2D, t); const u = n => gl.getUniformLocation(p, n);
          gl.uniform4f(u('texel'), 1 / IW, 1 / IH, IW, IH); if (set) set(u);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        };
        layer(P.plain, T.body);
        layer(P.strings, T.strings, u => { gl.uniform1f(u('amp'), SAUNG.amplitude); gl.uniform1f(u('glowAmt'), SAUNG.glow);
          gl.uniform1f(u('ghostAmt'), SAUNG.ghost); gl.uniform1f(u('count'), N);
          gl.uniform4fv(u('line'), lines); gl.uniform4fv(u('state'), state); });
        layer(P.breeze, T.front, u => { gl.uniform1f(u('amount'), breeze); gl.uniform1f(u('amp'), SAUNG.breezeAmp);
          gl.uniform1f(u('phase'), bPhase); gl.uniform1f(u('minX'), SAUNG.regionMinX);
          gl.uniform1f(u('topY'), SAUNG.topY); gl.uniform1f(u('bottomY'), SAUNG.bottomY); });
        last = now;
        return moving || playing || breeze > .002;        // keep animating while anything moves
      },
    };
  }


  // ---------------------------------------------------------------- Hne (Canvas 2D)
  // The bell part is a port of HneBell.cs (Unity): while a Hne note is held, the bell buzzes and breathes
  // around the joint where it meets the pipe. The two tassels swing like small pendulums: a kick on every
  // note, a soft breeze while the band plays. Art: anim/hne/pipe.png, bell.png, tassels.png (same canvas).
  const HNE = {
    size: 709,                          // canvas size the numbers below were measured on
    view: [200, 70, 650, 560],          // part of the picture that holds the instrument (x0, y0, x1, y1), y down
    joint: [440.8, 338.1],              // bell meets pipe = Unity joint (0.6217, 0.5232) with y flipped
    shake: 0.8, pulse: 0.012, breathHz: 0.8, fadeSpeed: 4,
    buzzHz: 11,                         // Unity used 16; lower so it still looks smooth at 30 fps (phones)
    bob: 0.5,                           // degrees the whole Hne sways with the breath while it plays
    tassels: [{ box: [218, 139, 304, 313], anchor: [248.2, 145], on: 'pipe' },
              { box: [339, 366, 436, 509], anchor: [413.7, 372], on: 'bell' }],
  };
  async function hnePlayer(cv) {
    const load = f => new Promise((ok, bad) => { const im = new Image(); im.onload = () => ok(im); im.onerror = bad; im.src = 'anim/hne/' + f; });
    const [bell, pipe, tas] = await Promise.all(['bell.png', 'pipe.png', 'tassels.png'].map(load));
    const sc = tas.width / HNE.size, S = v => v * sc;          // works if the art is re-exported at another size
    const parts = HNE.tassels.map(t => {
      const [x0, y0, x1, y1] = t.box.map(S), c = document.createElement('canvas');
      c.width = Math.round(x1 - x0); c.height = Math.round(y1 - y0);
      c.getContext('2d').drawImage(tas, x0, y0, c.width, c.height, 0, 0, c.width, c.height);
      return { on: t.on, img: c, x0, y0, ax: S(t.anchor[0]), ay: S(t.anchor[1]), th: 0, w: 0 };
    });
    const ctx = cv.getContext('2d');
    let amount = 0, strength = 0.7, holdUntil = 0, playing = false, breeze = 0, last = performance.now(), t = 0;
    return {
      note(d) {                                   // a Hne note starts: hold for its length, kick the tassels
        holdUntil = Math.max(holdUntil, performance.now() + (d.end - d.start) * 1000);
        strength = 0.5 + 0.5 * d.strength;
        for (const p of parts) p.w += (p.on === 'bell' ? -1 : 1) * (0.3 + 0.4 * d.strength);
      },
      setPlaying(on) { playing = on; if (!on) holdUntil = 0; },
      draw(_, W, H) {
        const now = performance.now(), dt = Math.min(0.05, (now - last) / 1000); last = now; t += dt;
        const want = now < holdUntil ? 1 : 0;
        amount += Math.sign(want - amount) * Math.min(Math.abs(want - amount), dt * HNE.fadeSpeed);
        breeze += ((playing ? 1 : 0) - breeze) * Math.min(1, dt * 1.5);
        const dpr = devicePixelRatio || 1; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
        const [vx0, vy0, vx1, vy1] = HNE.view.map(S), cx = (vx0 + vx1) / 2, cy = (vy0 + vy1) / 2;
        const k = Math.min(W / (vx1 - vx0), H / (vy1 - vy0)) * 0.95;
        ctx.translate(W / 2, H / 2); ctx.scale(k, k); ctx.translate(-cx, -cy);
        // breath and buzz, as in HneBell.cs
        const breath = 0.7 + 0.3 * Math.sin(t * HNE.breathHz * 6.28318) * Math.sin(t * HNE.breathHz * 2.3);
        const kk = amount * breath * strength;
        ctx.translate(cx, cy); ctx.rotate(HNE.bob * Math.PI / 180 * kk * Math.sin(t * 1.3)); ctx.translate(-cx, -cy);
        const buzz = Math.sin(t * HNE.buzzHz * 6.28318) * 0.7 + Math.sin(t * HNE.buzzHz * 1.37 * 6.28318) * 0.3;
        const ang = HNE.shake * Math.PI / 180 * buzz * kk;
        const s = 1 + HNE.pulse * kk * (0.5 + 0.5 * Math.sin(t * HNE.buzzHz * 0.5 * 6.28318));
        const [jx, jy] = HNE.joint.map(S);
        const bellT = () => { ctx.translate(jx, jy); ctx.rotate(ang); ctx.scale(s, s); ctx.translate(-jx, -jy); };
        ctx.save(); bellT(); ctx.drawImage(bell, 0, 0); ctx.restore();
        ctx.drawImage(pipe, 0, 0);
        // tassels: damped pendulums pulled towards a soft wind angle, bending a little when they move
        for (const p of parts) {
          const wind = breeze * 0.05 * Math.sin(t * 1.1 + p.ax * 0.01) + kk * 0.06 * Math.sin(t * 2.7 + p.ay * 0.02);
          p.w += (-28 * (p.th - wind) - 3.2 * p.w) * dt; p.th += p.w * dt;
          ctx.save(); if (p.on === 'bell') bellT();
          ctx.translate(p.ax, p.ay); ctx.rotate(p.th); ctx.transform(1, 0, -p.w * 0.04, 1, 0, 0); ctx.translate(-p.ax, -p.ay);
          ctx.drawImage(p.img, p.x0, p.y0); ctx.restore();
        }
        return amount > 0.001 || breeze > 0.01 || parts.some(p => Math.abs(p.th) > 0.002 || Math.abs(p.w) > 0.002);
      },
    };
  }


  // ---------------------------------------------------------------- Pattala: art in anim/pattala/
  // body.png = whole xylophone (709 x 709), keys.png = the 26 bars cut out side by side.
  // Each note lights up the bar for its pitch (key 1 = longest bar, right side = lowest note).
  const PATTALA = {
    size: 709,
    view: [14, 112, 694, 496],          // part of body.png that holds the instrument (x0, y0, x1, y1)
    decay: 0.35,                        // seconds for a lit bar to fade
    press: 1.5,                         // px a bar dips when hit
    light: '#fff7d6', glow: 'rgba(255,170,70,0.95)', glowBlur: 14,
    // [x in keys.png, x, y, w, h on the 709 canvas] for keys 1..26
    keys: [[0,534,196,141,60],[143,519,207,139,61],[284,506,219,132,60],[418,489,229,131,59],[551,475,237,123,57],
      [676,458,248,128,55],[806,441,257,126,54],[934,421,265,124,55],[1060,421,272,101,48],[1163,407,272,115,54],
      [1280,390,278,114,56],[1396,373,286,109,55],[1507,354,291,107,56],[1616,336,299,102,52],[1720,317,301,97,51],
      [1819,297,304,93,49],[1914,279,304,87,49],[2003,258,304,82,48],[2087,234,300,82,51],[2171,214,297,75,50],
      [2248,198,299,68,41],[2318,176,294,67,46],[2387,153,289,63,44],[2452,134,284,59,44],[2513,111,272,57,48],
      [2572,88,269,55,41]],
  };
  async function pattalaPlayer(cv) {
    const load = f => new Promise((ok, bad) => { const im = new Image(); im.onload = () => ok(im); im.onerror = bad; im.src = 'anim/pattala/' + f; });
    const [body, strip] = await Promise.all(['body.png', 'keys.png'].map(load));
    const sc = body.width / PATTALA.size, S = v => v * sc, P = PATTALA.glowBlur;
    // pre-draw every bar once: lit colour + soft glow around it
    const bars = PATTALA.keys.map(([sx, x, y, w, h]) => {
      const c = document.createElement('canvas'); c.width = w + 2 * P; c.height = h + 2 * P;
      const g = c.getContext('2d');
      g.drawImage(strip, sx, 0, w, h, P, P, w, h);
      g.globalCompositeOperation = 'source-in'; g.fillStyle = PATTALA.light; g.fillRect(0, 0, c.width, c.height);
      const o = document.createElement('canvas'); o.width = c.width; o.height = c.height;
      const go = o.getContext('2d'); go.shadowColor = PATTALA.glow; go.shadowBlur = P;
      go.drawImage(c, 0, 0); go.shadowBlur = 0; go.drawImage(c, 0, 0);
      return { img: o, x: S(x) - P * sc, y: S(y) - P * sc, w: o.width * sc, h: o.height * sc };
    });
    const N = bars.length, lit = new Float32Array(N), ctx = cv.getContext('2d');
    let last = performance.now();
    return {
      note(d) {   // pitch -> bar: low = long bar; a narrow melody stays in the middle of the xylophone
        const [lo, hi] = d.range, spread = Math.min((N - 1) / Math.max(1, hi - lo), 1.5);
        const i = Math.round((N - 1) / 2 + (d.note - (lo + hi) / 2) * spread);
        lit[Math.max(0, Math.min(N - 1, i))] = 0.6 + 0.4 * (d.strength ?? 1);
      },
      setPlaying() {},
      draw(_, W, H) {
        const now = performance.now(), dt = Math.min(0.1, (now - last) / 1000); last = now;
        const dpr = devicePixelRatio || 1; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
        const [vx0, vy0, vx1, vy1] = PATTALA.view.map(S), k = Math.min(W / (vx1 - vx0), H / (vy1 - vy0)) * 0.95;
        ctx.translate(W / 2, H / 2); ctx.scale(k, k); ctx.translate(-(vx0 + vx1) / 2, -(vy0 + vy1) / 2);
        ctx.drawImage(body, 0, 0);
        let busy = false;
        for (let i = 0; i < N; i++) {
          if (lit[i] < 0.01) { lit[i] = 0; continue; }
          const b = bars[i]; ctx.globalAlpha = Math.min(1, lit[i]);
          ctx.drawImage(b.img, b.x, b.y + S(PATTALA.press) * lit[i], b.w, b.h);
          lit[i] *= Math.exp(-dt / PATTALA.decay); busy = true;
        }
        ctx.globalAlpha = 1;
        return busy;
      },
    };
  }

  // ---------------------------------------------------------------- mount + drive
  async function mount(name, box) {
    const cv = document.createElement('canvas'); box.appendChild(cv);
    let player = null;
    if (name === 'saung') {
      try { player = await saungGL(cv); } catch (e) { console.warn('Saung art/WebGL not available, using the simple drawing', e); }
      if (!player) { const seq = await loadFrames('saung'); if (seq) player = framePlayer(cv, seq); }
      if (!player) { cv.remove(); const c2 = document.createElement('canvas'); box.appendChild(c2); players[name] = { cv: c2, player: saungPlayer(), dirty: true }; loop(); return; }
    }
    if (name === 'hne') {
      try { player = await hnePlayer(cv); } catch (e) { console.warn('Hne art not available', e); cv.remove(); return; }
    }
    if (name === 'pattala') {
      try { player = await pattalaPlayer(cv); } catch (e) { console.warn('Pattala art not available', e); cv.remove(); return; }
    }
    players[name] = { cv, player, dirty: true }; loop();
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
        let g = null; if (!p.player.setPlaying) { g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H); }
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
  // play / pause from app.js (the tassels sway while the band plays)
  addEventListener('ghostband:play', () => { for (const p of Object.values(players)) if (p.player.setPlaying) { p.player.setPlaying(true); p.active = true; } loop(); });
  addEventListener('ghostband:pause', () => { for (const p of Object.values(players)) if (p.player.setPlaying) p.player.setPlaying(false); loop(); });
  addEventListener('resize', () => { for (const p of Object.values(players)) p.dirty = true; loop(); });

  return { mount };
})();
