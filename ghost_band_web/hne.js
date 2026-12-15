/* The Ghost Band - Hne (Burmese oboe) player.
   Plays the hum with the DDSP model we trained (hne_ddsp.py), exported by export_hne_for_web.py:
     hne/hne.onnx   pitch + loudness in -> 60 harmonic amplitudes + 65 noise bands out (per 10 ms)
     hne/hne.json   numbers from training (sample rate, pitch and loudness of the training data)
     hne/reverb.bin the room the model learned
   JavaScript port of cmd_render + DDSP.synth in hne_ddsp.py. Everything runs in the browser.

   Adds to GB:  GB.loadHne(base)  and  GB.renderHne(listener, humSec, notes, opts) -> Float32Array at 48 kHz
*/
(function (root) {
  const H = { session: null, info: null, ir: null };
  // engine.js makes GB with `const`, so it is a global name but not window.GB
  const band = () => (typeof GB !== 'undefined' ? GB : root.GB);

  // ------------------------------------------------------------------ small maths helpers
  const percentile = (a, p) => { const s = Float64Array.from(a).sort(), k = (s.length - 1) * p / 100,
    f = Math.floor(k), c = Math.min(f + 1, s.length - 1); return s.length ? s[f] + (s[c] - s[f]) * (k - f) : NaN; };
  const median = a => percentile(a, 50);
  const pyRound = x => { const r = Math.round(x); return (Math.abs(x % 1) === 0.5 && r % 2) ? r - 1 : r; };
  const toMidi = f => 12 * Math.log2(Math.max(f, 1) / 440) + 69;
  function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s;
    t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

  function fftInPlace(re, im) {                    // radix-2, length = power of two
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit;
      if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const a = i + k, b = a + len / 2, tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
          const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
        }
      }
    }
  }

  // librosa.A_weighting (dB), min_db = -80
  function aWeight(f) {
    const c = [12194.217 ** 2, 20.598997 ** 2, 107.65265 ** 2, 737.86223 ** 2], fs = f * f;
    const w = 2 + 20 * (Math.log10(c[0]) + 2 * Math.log10(fs) - Math.log10(fs + c[0]) - Math.log10(fs + c[1])
      - 0.5 * Math.log10(fs + c[2]) - 0.5 * Math.log10(fs + c[3]));
    return Math.max(-80, Number.isFinite(w) ? w : -80);
  }

  // a_weighted_loudness in hne_ddsp.py, on the 16 kHz hum (n_fft 512, hop 160 = 10 ms, centred, Hann).
  // A fixed offset against the 32 kHz training version does not matter: it is removed by the p95 match.
  function loudness(x, len, sr = 16000, nfft = 512, hop = 160) {
    const n = 1 + Math.floor(len / hop), out = new Float64Array(n), bins = nfft / 2 + 1;
    const win = Float64Array.from({ length: nfft }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / nfft));
    const aw = Float64Array.from({ length: bins }, (_, k) => 10 ** (aWeight(k * sr / nfft) / 10));
    const re = new Float64Array(nfft), im = new Float64Array(nfft);
    for (let f = 0; f < n; f++) {
      const c = f * hop - nfft / 2;
      for (let i = 0; i < nfft; i++) { const j = c + i; re[i] = (j >= 0 && j < len ? x[j] : 0) * win[i]; im[i] = 0; }
      fftInPlace(re, im);
      let s = 0; for (let k = 0; k < bins; k++) s += (re[k] * re[k] + im[k] * im[k]) * aw[k];
      out[f] = 10 * Math.log10(s / bins + 1e-10);
    }
    return out;
  }

  function median3(a) {                            // torchcrepe.filter.median(f0, 3)
    const n = a.length, o = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const x = a[Math.max(0, i - 1)], y = a[i], z = a[Math.min(n - 1, i + 1)];
      o[i] = Math.max(Math.min(x, y), Math.min(Math.max(x, y), z));
    }
    return o;
  }

  // amp_to_ir(noise_frame, 320) in hne_ddsp.py: zero-phase filter from 65 band amplitudes
  const NFILT = 128, HANN128 = Float64Array.from({ length: NFILT }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / NFILT));
  function noiseIR(mags, hop) {                    // returns { head: 64 taps at 0.., tail: 64 taps at hop-64.. }
    const B = mags.length, x = new Float64Array(NFILT);     // irfft of real, zero-phase spectrum (B = 65)
    for (let t = 0; t < NFILT; t++) {
      let s = mags[0] + mags[B - 1] * (t % 2 ? -1 : 1);
      for (let k = 1; k < B - 1; k++) s += 2 * mags[k] * Math.cos(2 * Math.PI * k * t / NFILT);
      x[t] = s / NFILT;
    }
    const y = new Float64Array(NFILT);                       // roll by 64, window
    for (let t = 0; t < NFILT; t++) y[t] = x[(t - NFILT / 2 + NFILT) % NFILT] * HANN128[t];
    const ir = new Float64Array(hop);                        // pad to hop, roll by -64
    for (let t = 0; t < NFILT / 2; t++) { ir[t] = y[t + NFILT / 2]; ir[hop - NFILT / 2 + t] = y[t]; }
    return ir;
  }

  // DDSP.synth: harmonics + filtered noise, 320 samples per frame (dry, no room)
  function synth(f0, harm, noise, { sr = 32000, hop = 320, nh = 60, nn = 65, noiseGain = 1, seed = 1, rand = null } = {}) {
    const T = f0.length, N = T * hop, out = new Float32Array(N);
    // harmonics: linear upsampling like torch interpolate(align_corners=False), phase in float64
    let phase = 0;
    for (let j = 0; j < N; j++) {
      let x = (j + 0.5) / hop - 0.5; if (x < 0) x = 0;
      const i0 = Math.min(Math.floor(x), T - 1), i1 = Math.min(i0 + 1, T - 1), w = x - i0;
      phase += 2 * Math.PI * (f0[i0] + (f0[i1] - f0[i0]) * w) / sr;
      const ph = phase % (2 * Math.PI), s1 = Math.sin(ph), c2 = 2 * Math.cos(ph);
      let sPrev = 0, sCur = s1, acc = 0;
      const a = i0 * nh, b = i1 * nh;
      for (let k = 0; k < nh; k++) {
        acc += sCur * (harm[a + k] + (harm[b + k] - harm[a + k]) * w);
        const sNext = c2 * sCur - sPrev; sPrev = sCur; sCur = sNext;
      }
      out[j] = acc;
    }
    // noise: per frame, uniform noise in [-1, 1] through that frame's filter (causal, cut to the frame)
    if (noiseGain > 0) {
      const r = rand || rng(seed), buf = new Float64Array(hop), half = NFILT / 2;
      for (let t = 0; t < T; t++) {
        const ir = noiseIR(noise.subarray(t * nn, t * nn + nn), hop);
        for (let i = 0; i < hop; i++) buf[i] = r() * 2 - 1;
        for (let p = 0; p < hop; p++) {
          let s = 0;
          for (let q = 0; q < half && q <= p; q++) s += buf[p - q] * ir[q];
          for (let q = hop - half; q <= p; q++) s += buf[p - q] * ir[q];
          out[t * hop + p] += noiseGain * s;
        }
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ loading
  async function loadHne(base = 'hne/') {
    H.info = await (await fetch(base + 'hne.json')).json();
    H.ir = new Float32Array(await (await fetch(base + 'reverb.bin')).arrayBuffer());
    H.session = await ort.InferenceSession.create(base + 'hne.onnx', { executionProviders: ['wasm'] });
    return true;
  }

  // pitch per frame (MIDI), pulled onto the notes the band plays, so the Hne is in tune with Saung and Pattala.
  // Inside each note the hum's own slides and vibrato are kept; only the centre moves to the note.
  function pitchOnNotes(midi, voiced, notes, strength) {
    const n = midi.length, off = new Float64Array(n).fill(NaN);
    for (const e of notes) {
      const a = Math.max(0, Math.floor(e.s * 100)), b = Math.min(n, Math.ceil(e.e * 100));
      const seg = []; for (let i = a; i < b; i++) if (voiced[i]) seg.push(midi[i]);
      if (!seg.length) continue;
      const o = e.n - median(seg); for (let i = a; i < b; i++) off[i] = o;
    }
    // between notes: slide from one offset to the next
    let last = -1;
    for (let i = 0; i < n; i++) {
      if (Number.isNaN(off[i])) continue;
      if (last < 0) for (let k = 0; k < i; k++) off[k] = off[i];
      else for (let k = last + 1; k < i; k++) off[k] = off[last] + (off[i] - off[last]) * (k - last) / (i - last);
      last = i;
    }
    if (last < 0) return midi;
    for (let k = last + 1; k < n; k++) off[k] = off[last];
    return Float64Array.from(midi, (m, i) => m + strength * off[i]);
  }

  // ------------------------------------------------------------------ render (cmd_render in hne_ddsp.py)
  // notes = the notes the band plays (after key snapping and the "Play in" move); pass [] to keep the raw hum.
  async function renderHne(listener, humSec, notes = [], { tune = 1, gainDb = null, noiseDb = null, dry = false } = {}) {
    const I = H.info, sr = I.sr, hop = I.hop;
    const loudAll = loudness(listener.buf, listener.len);
    const T = Math.min(listener.f0.length, loudAll.length);
    const outLen = Math.ceil(humSec * (band() ? band().SR : 48000));
    if (T < 2) return new Float32Array(outLen);
    const f0 = median3(listener.f0.slice(0, T)), conf = listener.conf.slice(0, T), loud = loudAll.slice(0, T);

    // 1) pitch: follow the band's notes, then whole octaves towards the model's best range (--auto_octave)
    const p95 = percentile(loud, 95), voiced = Array.from(f0, (_, i) => conf[i] > 0.6 && loud[i] > p95 - 30);
    let midi = Float64Array.from(f0, toMidi);
    if (notes.length && tune > 0) midi = pitchOnNotes(midi, voiced, notes, tune);
    const vm = midi.filter((_, i) => voiced[i]);
    if (!vm.length) return new Float32Array(outLen);
    const oct = 12 * pyRound((I.train_median_midi - median(vm)) / 12);
    const f0In = Float32Array.from(midi, m => 440 * 2 ** ((m + oct - 69) / 12));

    // 2) loudness: match the training level; unsure frames go quiet
    const lift = I.train_loud_p95 - p95 + (gainDb ?? I.gain_db ?? 0);
    const loudIn = Float32Array.from(loud, (v, i) => conf[i] < I.min_conf ? Math.min(v + lift, I.train_loud_min) : v + lift);

    // 3) the trained network
    const res = await H.session.run({ f0: new ort.Tensor('float32', f0In, [1, T, 1]),
                                      loud: new ort.Tensor('float32', loudIn, [1, T, 1]) });
    // 4) the synthesizer
    let y = synth(f0In, res.harm.data, res.noise.data,
                  { sr, hop, nh: I.n_harm, nn: I.n_noise, noiseGain: 10 ** ((noiseDb ?? I.noise_db ?? 0) / 20) });
    // 5) the learned room, then normalise and go to 48 kHz
    if (!dry) y = await offline(sr, y, H.ir);
    let pk = 0; for (let i = 0; i < y.length; i++) pk = Math.max(pk, Math.abs(y[i]));
    const g = 0.9 / (pk + 1e-6); for (let i = 0; i < y.length; i++) y[i] *= g;
    const y48 = await offline(sr, y, null, band() ? band().SR : 48000);
    const out = new Float32Array(outLen); out.set(y48.subarray(0, outLen));
    return out;
  }

  // convolve with an impulse response (ir) and/or change the sample rate, using Web Audio
  async function offline(sr, x, ir, toSr = sr) {
    const len = Math.ceil(x.length * toSr / sr), ctx = new OfflineAudioContext(1, len, toSr);
    const xb = ctx.createBuffer(1, x.length, sr); xb.copyToChannel(x, 0);
    const src = ctx.createBufferSource(); src.buffer = xb;
    if (ir) { const conv = ctx.createConvolver(); conv.normalize = false;
      const irb = ctx.createBuffer(1, ir.length, sr); irb.copyToChannel(ir, 0); conv.buffer = irb;
      src.connect(conv).connect(ctx.destination); }
    else src.connect(ctx.destination);
    src.start();
    return (await ctx.startRendering()).getChannelData(0);
  }

  const api = { loadHne, renderHne, _test: { loudness, median3, noiseIR, synth, aWeight, pitchOnNotes } };
  root.GBHne = api;
  if (band()) { band().loadHne = loadHne; band().renderHne = renderHne; }
})(typeof window !== 'undefined' ? window : globalThis);
