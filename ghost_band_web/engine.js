/* The Ghost Band - browser engine.
   JavaScript port of the Python pipeline, so everything runs on the user's own device:
     hum_notes.py               -> Listener (CREPE tiny via onnxruntime-web) + findNotes()
     saung_play_midi_new.py     -> renderSaung()   (--auto_octave --sweet 0.5, silk baked into samples)
     pattala_play_midi_new.py   -> renderPattala() (--auto_octave, cleaning baked into samples)
     hum_to_band.py (mix)       -> mixTracks()
*/
const GB = (() => {
  const SR = 48000;          // render rate (same as Python)
  const CREPE_SR = 16000, HOP = 160, WIN = 1024;
  const MAJOR = [0, 2, 4, 5, 7, 9, 11];
  const NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

  // ------------------------------------------------------------------ small helpers
  const median = a => { const s = [...a].sort((x, y) => x - y), n = s.length;
    return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };
  const percentile = (a, p) => { const s = Float64Array.from(a).sort(), k = (s.length - 1) * p / 100,
    f = Math.floor(k), c = Math.min(f + 1, s.length - 1); return s[f] + (s[c] - s[f]) * (k - f); };
  const pyRound = x => { const r = Math.round(x); return (Math.abs(x % 1) === 0.5 && r % 2) ? r - 1 : r; }; // banker's, like Python
  function medianFilter(x, size) {          // scipy.ndimage.median_filter, mode='reflect'
    const n = x.length, h = size >> 1, out = new Float64Array(n), w = new Float64Array(size);
    const idx = i => i < 0 ? -i - 1 : (i >= n ? 2 * n - i - 1 : i);
    for (let i = 0; i < n; i++) {
      for (let k = -h; k <= h; k++) w[k + h] = x[idx(Math.min(Math.max(i + k, -n), 2 * n - 1))];
      w.sort(); out[i] = w[h];
    }
    return out;
  }
  function rng(seed) {                       // seeded random + normal (same "human feel" every time)
    let s = seed >>> 0;
    const u = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s;
      t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61);
      return ((t ^ t >>> 14) >>> 0) / 4294967296; };
    return { u, normal: (m, sd) => m + sd * Math.sqrt(-2 * Math.log(u() + 1e-12)) * Math.cos(2 * Math.PI * u()) };
  }

  // ------------------------------------------------------------------ CREPE listener (streaming)
  let session = null;
  const CENTS = i => 20 * i + 1997.3794084376191;
  const binOf = f => (1200 * Math.log2(f / 10) - 1997.3794084376191) / 20;
  const MINB = Math.floor(binOf(60)), MAXB = Math.ceil(binOf(1500));   // fmin=60, fmax=1500 like Python

  async function loadModel(url) {
    ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
    session = await ort.InferenceSession.create(url, { executionProviders: ['wasm'] });
  }

  class Listener {
    // feed 16 kHz audio with push(); frames are analysed as soon as they are complete
    constructor(onFrame) { this.buf = new Float32Array(CREPE_SR * 30); this.len = 0; this.done = 0;
      this.f0 = []; this.conf = []; this.onFrame = onFrame; this.busy = null; }
    push(x) {
      if (this.len + x.length > this.buf.length) { const b = new Float32Array((this.len + x.length) * 2); b.set(this.buf.subarray(0, this.len)); this.buf = b; }
      for (let i = 0; i < x.length; i++) this.buf[this.len + i] = Number.isFinite(x[i]) ? x[i] : 0;   // never let a bad value in
      this.len += x.length;
    }
    async process(final = false) {
      while (this.busy) await this.busy;
      this.busy = this._process(final); await this.busy; this.busy = null;
    }
    async _process(final) {
      if (!session) return;                                     // model still loading: keep the audio, analyse later
      const total = final ? 1 + Math.floor(this.len / HOP) : Math.max(0, Math.floor((this.len - WIN / 2) / HOP) + 1);
      while (this.done < total) {
        const nb = Math.min(128, total - this.done), data = new Float32Array(nb * WIN);
        for (let b = 0; b < nb; b++) {
          const c = (this.done + b) * HOP - WIN / 2;          // centred frame (torchcrepe pads 512)
          let mean = 0;
          for (let k = 0; k < WIN; k++) { const i = c + k, v = (i >= 0 && i < this.len) ? this.buf[i] : 0; data[b * WIN + k] = v; mean += v; }
          mean /= WIN; let sd = 0;
          for (let k = 0; k < WIN; k++) { data[b * WIN + k] -= mean; sd += data[b * WIN + k] ** 2; }
          sd = Math.max(1e-10, Math.sqrt(sd / (WIN - 1)));
          for (let k = 0; k < WIN; k++) data[b * WIN + k] /= sd;
        }
        const out = (await session.run({ frames: new ort.Tensor('float32', data, [nb, WIN]) })).probs.data;
        for (let b = 0; b < nb; b++) {
          const p = out.subarray(b * 360, b * 360 + 360);
          let best = MINB; for (let i = MINB; i < MAXB; i++) if (p[i] > p[best]) best = i;
          let ws = 0, cs = 0;
          for (let i = Math.max(MINB, best - 4); i < Math.min(MAXB, best + 5); i++) { ws += p[i]; cs += p[i] * CENTS(i); }
          const f = 10 * 2 ** ((cs / ws) / 1200);
          this.f0.push(f); this.conf.push(p[best]);
          if (this.onFrame) this.onFrame(this.done + b, f, p[best]);
        }
        this.done += nb;
        if (!final) await new Promise(r => setTimeout(r, 0));   // keep the page responsive
      }
    }
    loudnessDb() {      // librosa rms (2048 @48k = 683 @16k, hop 10 ms, centred, zero padded)
      const n = 1 + Math.floor(this.len / HOP), half = 341, db = new Float64Array(n);
      for (let k = 0; k < n; k++) {
        let s = 0; const c = k * HOP;
        for (let i = c - half; i <= c + half; i++) if (i >= 0 && i < this.len) s += this.buf[i] ** 2;
        db[k] = 20 * Math.log10(Math.sqrt(s / 683) + 1e-9);
      }
      return db;
    }
  }

  // ------------------------------------------------------------------ notes (port of hum_notes.py)
  function guessKey(ev) {
    const w = new Float64Array(12);
    for (const e of ev) w[((e.n % 12) + 12) % 12] += e.e - e.s;
    let best = 0, bestScore = -1;
    for (let r = 0; r < 12; r++) { const sc = MAJOR.reduce((a, i) => a + w[(r + i) % 12], 0); if (sc > bestScore) { bestScore = sc; best = r; } }
    return NAMES[best];
  }

  function clean(ev, key, minNote, mergeGap, log) {
    ev = ev.map(e => ({ ...e }));
    for (let k = 1; k < ev.length - 1; k++) {             // 1) octave glitches
      const prev = ev[k - 1].n, nxt = ev[k + 1].n;
      for (const o of [12, -12]) if (Math.abs(ev[k].n - o - prev) <= 2 && Math.abs(ev[k].n - o - nxt) <= 2) ev[k].n -= o;
    }
    let usedKey = null;
    if (key && key !== 'none') {                          // 2) snap to key
      usedKey = key === 'auto' ? guessKey(ev) : key;
      const root = NAMES.indexOf(usedKey), scale = new Set(MAJOR.map(i => (root + i) % 12));
      for (const e of ev) if (!scale.has(e.n % 12)) e.n += scale.has((e.n - 1) % 12) ? -1 : 1;
      if (key === 'auto' && log) log(`key guessed: ${usedKey} major (= ${NAMES[(root + 9) % 12]} minor)`);
    }
    const join = list => { const out = [];                // 3) join held notes, drop short, join again
      for (const e of list) { const L = out[out.length - 1];
        if (L && L.n === e.n && e.s - L.e < mergeGap && !e.att) { L.e = e.e; L.db = Math.max(L.db, e.db); continue; }
        out.push({ ...e }); }
      return out; };
    return { notes: join(join(ev).filter(e => e.e - e.s >= minNote)), key: usedKey };
  }

  // Which frames are the hum? A hum is a steady pitch that moves in small steps. Loud voices, claps and chatter are short or jump around,
  // so loudness alone must not decide. The hum's own level is measured on its long steady stretches.
  function findHum(f0, conf, db) {
    const n = f0.length, m = f0.map(f => 12 * Math.log2(Math.max(f, 1) / 440) + 69), wide = percentile(db, 95) - 35;
    const loose = m.map((_, i) => conf[i] > 0.5 && db[i] > wide), runs = [];
    for (let i = 0; i < n;) { if (conf[i] <= 0.45) { i++; continue; } let j = i + 1; while (j < n && conf[j] > 0.45 && Math.abs(m[j] - m[j - 1]) < 0.6) j++;
      if (j - i >= 18) { const a = m.slice(i, j).sort((x, y) => x - y), d = Array.from(db.slice(i, j)).sort((x, y) => x - y);
        if (a[Math.floor(a.length * .9)] - a[Math.floor(a.length * .1)] < 3) runs.push({ len: j - i, n: a[a.length >> 1], db: d[d.length >> 1] }); } i = j; }
    if (!runs.length) return loose;
    const wmed = k => { const q = [...runs].sort((a, b) => a[k] - b[k]), half = q.reduce((a, x) => a + x.len, 0) / 2; let c = 0; for (const x of q) if ((c += x.len) >= half) return x[k]; };
    const level = wmed('db'), centre = wmed('n');
    const strict = m.map((x, i) => conf[i] > 0.42 && db[i] > level - 14 && Math.abs(x - centre) < 11);
    // a noise can hide the hum for a moment: bridge up to 0.35 s if the pitch is the same on both sides
    for (let i = 1; i < n; i++) if (!strict[i] && strict[i - 1]) { let j = i; while (j < n && !strict[j] && j - i < 35) j++;
      if (j < n && strict[j] && Math.abs(m[j] - m[i - 1]) < 0.7 && db.slice(i, j).every(v => v > level - 14)) for (let k = i; k < j; k++) { strict[k] = true; f0[k] = f0[i - 1]; } i = j; }
    const count = a => a.reduce((c, v) => c + v, 0);
    return count(strict) < 0.55 * count(loose) ? loose : strict;             // never throw most of the melody away
  }
  // silence everything outside the notes we kept (x = audio, sr = its rate), so the Hne and "Your hum" do not play the room
  function muteOutside(x, sr, notes, pad = 0.09, fade = 0.04) {
    const g = new Float32Array(Math.ceil(x.length / sr * 100) + 2);
    for (const e of notes) for (let i = Math.max(0, Math.floor((e.s - pad - fade) * 100)); i < Math.min(g.length, (e.e + pad + fade) * 100); i++) {
      const t = i / 100; g[i] = Math.max(g[i], Math.min(1, Math.max(0, Math.min((t - (e.s - pad - fade)) / fade, (e.e + pad + fade - t) / fade)))); }
    for (let i = 0; i < x.length; i++) { const p = i / sr * 100, k = Math.floor(p); x[i] *= g[k] + (g[k + 1] - g[k]) * (p - k); }
  }
  // Fill the holes the noise filter (or a breath) leaves, so the band never stops in the middle of a tune:
  //   short hole = the note before it rings on; long hole = it rings on a little, then the harp and xylophone answer softly, in key.
  // Added notes carry fill: true. Returns { notes, holds } (holds = where the hummed note was made longer, for the Hne).
  // the Pattala fades fast: on long notes it strikes again, softly
  function restrike(notes, every = 0.42) {
    return notes.flatMap(e => { const L = e.e - e.s, c = Math.floor(L / every); if (L < 0.8) return [e];
      return Array.from({ length: c }, (_, k) => ({ ...e, s: e.s + k * L / c, e: e.s + (k + 1) * L / c, db: e.db - (k ? 5 + (k % 2) * 2 : 0) })); });
  }
  function fillGaps(src, key) {
    const out = [], holds = [], inKey = n => key == null || MAJOR.includes(((n - NAMES.indexOf(key)) % 12 + 12) % 12);
    if (src.length < 3) return { notes: src, holds };
    const step = Math.max(0.28, Math.min(0.6, median(src.map(e => e.e - e.s))));
    src.forEach((e, i) => {
      const nx = src[i + 1], c = { ...e }; out.push(c); if (!nx) return;
      const gap = nx.s - e.e; if (gap < 0.12) return;
      const hold = gap <= 1 ? gap - 0.05 : 0.55; c.e = e.e + hold; holds.push({ n: e.n, a: e.e, b: c.e, s: e.s });
      let t = c.e + 0.03; const room = nx.s - 0.05 - t, cnt = Math.min(24, Math.floor(room / step)); if (gap <= 1 || cnt < 1) return;
      const d = room / cnt, vol = Math.min(e.db, nx.db) - 5;
      const back = src.slice(Math.max(0, i - 7), i + 1), echo = cnt > 3 && back.length > 3;      // long hole: echo what was just hummed
      for (let k = 0; k < cnt; k++, t += d) {
        let n = echo ? back[k % back.length].n : Math.round(e.n + (nx.n - e.n) * (k + 1) / (cnt + 1));
        if (!echo && nx.n === e.n) n += k % 2 ? 0 : 2;                                          // same note on both sides: a little turn
        if (k === cnt - 1 && Math.abs(n - nx.n) > 5) n = nx.n + (n > nx.n ? 2 : -2);             // lead back into the tune
        while (!inKey(n)) n--;
        out.push({ ...e, n, s: t, e: t + d * 0.95, db: vol - (k % 2 ? 2 : 0), fill: true }); }
    });
    return { notes: out, holds };
  }
  // let the hum itself ring on in those places, so the Hne model keeps singing there
  function holdHum(L, holds) {
    for (const h of holds) {
      const a = Math.floor(h.a * CREPE_SR), b = Math.min(L.len, Math.floor(h.b * CREPE_SR)), r0 = Math.floor(h.s * CREPE_SR); let p = 0;
      for (let i = r0; i < a; i++) p += L.buf[i] ** 2; const amp = Math.sqrt(p / Math.max(1, a - r0)) * 1.1, f = 440 * 2 ** ((h.n - 69) / 12), F = 0.07 * CREPE_SR;
      const at = t => f * 2 ** (0.2 / 12 * Math.sin(2 * Math.PI * 5.2 * t)); let ph = 0;
      for (let i = Math.max(0, a - 400); i < b; i++) { ph += 2 * Math.PI * at((i - a) / CREPE_SR) / CREPE_SR; const g = Math.max(0, Math.min(1, (i - a + 400) / F, (b - i) / F));
        L.buf[i] = L.buf[i] * (1 - g) + g * amp * (Math.sin(ph) + 0.5 * Math.sin(2 * ph) + 0.25 * Math.sin(3 * ph)); }
      for (let k = Math.floor(h.a * 100) - 2; k < h.b * 100 && k < L.f0.length; k++) if (k >= 0) { L.f0[k] = at(k / 100 - h.a); L.conf[k] = 0.95; }
    }
  }
  function findNotes(listener, { key = 'auto', minNote = 0.12, mergeGap = 0.15, attackDb = 4, log = null } = {}) {
    const dbAll = listener.loudnessDb();
    const n = Math.min(listener.f0.length, dbAll.length);
    const f0 = listener.f0.slice(0, n), conf = listener.conf.slice(0, n), db = dbAll.subarray(0, n);
    const voiced = findHum(f0, conf, db);
    if (!voiced.some(v => v)) return { notes: [], key: null };
    let m = Float64Array.from(f0, f => 12 * Math.log2(Math.max(f, 1) / 440) + 69);
    // tuning fix (librosa.pitch_tuning: most common offset from the nearest note)
    const vm = [...m].filter((_, i) => voiced[i]);
    if (vm.length > 20) {
      const hist = new Float64Array(100);
      for (const x of vm) { const r = x - Math.round(x); hist[Math.min(99, Math.floor((r + 0.5) * 100))]++; }
      let b = 0; for (let i = 1; i < 100; i++) if (hist[i] > hist[b]) b = i;
      const tune = (b + 0.5) / 100 - 0.5;
      if (Math.abs(tune) > 0.05 && log) log(`humming is ${tune > 0 ? '+' : ''}${Math.round(tune * 100)} cents off -> corrected`);
      m = m.map(x => x - tune);
    }
    m = medianFilter(m, 9);
    let note = medianFilter(Float64Array.from(m, (x, i) => voiced[i] ? Math.round(x) : -1), 7);
    // new attack = loudness jumps up (a new "mm" / pluck) -> may split a held pitch
    const rise = i => { let mx = -1e9, mn = 1e9;
      for (let k = i; k < Math.min(n, i + 6); k++) mx = Math.max(mx, db[k]);
      for (let k = Math.max(0, i - 6); k <= i; k++) mn = Math.min(mn, db[k]); return mx - mn; };
    const onset = new Uint8Array(n); let last = -99;
    for (let i = 1; i < n - 1; i++) { const r = rise(i);
      if (r > attackDb && r >= rise(i - 1) && r > rise(i + 1) && i - last >= 8) { onset[i] = 1; last = i; } }
    const ev = []; let i = 0;
    while (i < n) {
      if (note[i] < 0) { i++; continue; }
      let j = i + 1;
      while (j < n && note[j] === note[i] && !onset[j]) j++;
      if (j - i >= 8) {
        let mx = -1e9; for (let k = i; k < j; k++) mx = Math.max(mx, db[k]);
        ev.push({ s: i / 100, e: j / 100, n: note[i], db: mx, att: i > 0 ? rise(i) > attackDb : true });
      }
      i = j;
    }
    // short, quiet, far from the notes around it = somebody else in the room
    const longs = ev.filter(e => e.e - e.s > 0.25), ref = longs.length ? median(longs.map(e => e.db)) : -99;
    const own = ev.filter((e, k) => { const L = e.e - e.s, a = ev[k - 1], b = ev[k + 1]; if (L > 0.3 || e.db > ref - 5) return true;
      return Math.min(a ? Math.abs(a.n - e.n) : 99, b ? Math.abs(b.n - e.n) : 99) <= 2 && e.db > ref - 11; });
    const res = clean(own.length ? own : ev, key, minNote, mergeGap, log);
    if (log) log(`melody: ${ev.length} -> ${res.notes.length} notes`);
    return res;
  }

  // ------------------------------------------------------------------ instruments
  const lib = { saung: null, pattala: null };
  async function loadSamples(base, onProgress) {
    const man = await (await fetch(base + 'manifest.json')).json();
    const dec = new OfflineAudioContext(1, 1, SR);
    let done = 0; const total = man.saung.notes.length + man.pattala.notes.length;
    for (const name of ['saung', 'pattala']) {
      lib[name] = await Promise.all(man[name].notes.map(async s => {
        const buf = await dec.decodeAudioData(await (await fetch(base + s.file)).arrayBuffer());
        if (onProgress) onProgress(++done / total);
        return { note: s.note, cents: s.cents, buf };
      }));
      lib[name].sort((a, b) => a.note - b.note);
    }
  }
  const nearest = (L, tgt) => L.reduce((b, s) => Math.abs(s.note - tgt) < Math.abs(b.note - tgt) ? s : b, L[0]);
  const octaveShift = (L, notes) => 12 * pyRound((median(L.map(s => s.note)) - median(notes.map(e => e.n))) / 12);

  function makeIR(sec, tau, seed) {             // decaying noise "room", like the Python scripts
    const r = rng(seed), T = Math.floor(sec * SR), ir = new Float32Array(T);
    for (let i = 0; i < T; i++) ir[i] = r.normal(0, 1) * Math.exp(-i / (tau * SR));
    return ir;
  }
  async function convolve(x, ir, lp) {           // wet = lowpass(IR) * x, done by Web Audio
    const ctx = new OfflineAudioContext(1, x.length, SR);
    const irb = ctx.createBuffer(1, ir.length, SR); irb.copyToChannel(ir, 0);
    const xb = ctx.createBuffer(1, x.length, SR); xb.copyToChannel(x, 0);
    const src = ctx.createBufferSource(); src.buffer = xb;
    const conv = ctx.createConvolver(); conv.normalize = false; conv.buffer = irb;
    const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = lp;
    src.connect(f).connect(conv).connect(ctx.destination); src.start();
    return (await ctx.startRendering()).getChannelData(0);
  }
  const peak = x => { let p = 0; for (let i = 0; i < x.length; i++) p = Math.max(p, Math.abs(x[i])); return p; };
  function addRoom(dry, wet, amount) {
    const pd = peak(dry), pw = peak(wet) + 1e-9, out = new Float32Array(dry.length);
    for (let i = 0; i < dry.length; i++) out[i] = dry[i] + amount * wet[i] / pw * pd;
    return normalize(out, 0.9);
  }
  function normalize(x, to) { const p = peak(x) + 1e-9; for (let i = 0; i < x.length; i++) x[i] = x[i] / p * to; return x; }

  async function renderSaung(notes, humSec, { sweet = 0.5, transpose = 0 } = {}) {
    const L = lib.saung, shift = transpose + octaveShift(L, notes);
    const ring = Math.max(0.3, 0.3 + 0.9 * sweet), r = rng(7);
    const len = Math.ceil((humSec + 2) * SR);
    const ctx = new OfflineAudioContext(1, len, SR);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 9000 - 4500 * sweet;
    lp.connect(ctx.destination);
    const pk = Math.max(...notes.map(e => e.db));
    notes.forEach((e, k) => {
      const tgt = e.n + shift, s0 = nearest(L, tgt);
      const rate = 2 ** ((tgt - s0.note - s0.cents / 100) / 12);
      const nxt = k + 1 < notes.length ? notes[k + 1].s : e.s + 3;
      const dur = Math.min(s0.buf.duration / rate, nxt - e.s + ring);
      let gain = 10 ** ((e.db - pk) / 40) * 10 ** (r.normal(0, 1.5 * sweet) / 20);   // louder hum -> stronger pluck, human variation
      const t = Math.max(0, e.s + r.normal(0, 0.008 * sweet));
      const src = ctx.createBufferSource(); src.buffer = s0.buf; src.playbackRate.value = rate;
      const g = ctx.createGain(), att = 0.002 + 0.008 * sweet, fo = Math.min(dur, 0.08);
      g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(gain, t + att);
      g.gain.setValueAtTime(gain, t + dur - fo); g.gain.linearRampToValueAtTime(0, t + dur);
      src.connect(g).connect(lp); src.start(t); src.stop(t + dur + 0.01);
    });
    const dry = (await ctx.startRendering()).getChannelData(0);
    const wet = await convolve(dry, makeIR(1.6, 0.35, 7), 5000);
    return addRoom(dry, wet, 0.25 * sweet);
  }

  async function renderPattala(notes, { room = 0.15, decay = 0.35, transpose = 0 } = {}) {
    const L = lib.pattala, shift = transpose + octaveShift(L, notes);
    const pk = Math.max(...notes.map(e => e.db));
    const len = Math.ceil((notes[notes.length - 1].s + decay * 5 + 2) * SR);
    const ctx = new OfflineAudioContext(1, len, SR);
    for (const e of notes) {
      const tgt = e.n + shift, s0 = nearest(L, tgt);
      const vel = Math.max(127 * 10 ** ((e.db - pk) / 60), 40);          // one hit per note, louder hum -> harder hit
      const src = ctx.createBufferSource(); src.buffer = s0.buf;
      src.playbackRate.value = 2 ** ((tgt - s0.note - s0.cents / 100) / 12);
      const g = ctx.createGain(); g.gain.value = (vel / 127) ** 1.5;
      src.connect(g).connect(ctx.destination); src.start(e.s);
    }
    const dry = (await ctx.startRendering()).getChannelData(0);
    if (room <= 0) return normalize(dry, 0.9);
    const wet = await convolve(dry, makeIR(0.8, 0.18, 7), 6000);
    return addRoom(dry, wet, room);
  }

  // band mix: every track to equal loudness, then weights (same as hum_to_band.py)
  function mixTracks(tracks) {    // tracks: [{data: Float32Array, weight}]
    const n = Math.max(...tracks.map(t => t.data.length)), out = new Float32Array(n);
    for (const t of tracks) {
      if (!t.weight) continue;
      let s = 0; for (let i = 0; i < t.data.length; i++) s += t.data[i] ** 2;
      const g = t.weight / (Math.sqrt(s / t.data.length) + 1e-9);
      for (let i = 0; i < t.data.length; i++) out[i] += g * t.data[i];
    }
    return normalize(out, 0.9);
  }
  const rmsGain = x => { let s = 0; for (let i = 0; i < x.length; i++) s += x[i] ** 2; return 1 / (Math.sqrt(s / x.length) + 1e-9); };

  function wavBlob(x, sr = SR) {
    const n = x.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const w = (o, s) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
    w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    w(36, 'data'); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x[i])) * 0x7fff, true);
    return new Blob([buf], { type: 'audio/wav' });
  }

  function midiBlob(notes) {      // notes heard -> .mid (open in MuseScore)
    const tpq = 480, us = 500000, ticks = s => Math.round(s * 1e6 / us * tpq);
    const pk = Math.max(...notes.map(e => e.db)), evs = [];
    for (const e of notes) { const vel = Math.max(40, Math.min(127, Math.round(127 * 10 ** ((e.db - pk) / 40))));
      evs.push([ticks(e.s), 0x90, e.n, vel], [ticks(e.e), 0x80, e.n, 0]); }
    evs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const bytes = [0x00, 0xFF, 0x51, 0x03, us >> 16 & 255, us >> 8 & 255, us & 255, 0x00, 0xC0, 46];
    const vlq = x => { const o = [x & 127]; while ((x >>= 7)) o.unshift((x & 127) | 128); return o; };
    let t = 0; for (const [tk, st, nn, vel] of evs) { bytes.push(...vlq(tk - t), st, nn, vel); t = tk; }
    bytes.push(0x00, 0xFF, 0x2F, 0x00);
    const hdr = [77, 84, 104, 100, 0, 0, 0, 6, 0, 0, 0, 1, tpq >> 8, tpq & 255, 77, 84, 114, 107,
      bytes.length >>> 24, bytes.length >> 16 & 255, bytes.length >> 8 & 255, bytes.length & 255];
    return new Blob([new Uint8Array([...hdr, ...bytes])], { type: 'audio/midi' });
  }

  return { SR, CREPE_SR, loadModel, loadSamples, Listener, findNotes, muteOutside, fillGaps, holdHum, restrike, renderSaung, renderPattala,
           mixTracks, rmsGain, wavBlob, midiBlob, NAMES };
})();
